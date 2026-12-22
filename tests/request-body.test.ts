// deno-lint-ignore-file no-explicit-any
/** DS-09: no request may load more than its limit into memory. */
import { expect } from "expect";
import { Application } from "oak";
import { errorHandler } from "@Core/middlewares/errorHandler.ts";
import { readBodyBytes } from "@Core/common/requestBody.ts";
import { DefaultBodyBytes, KB, MB, readJson } from "@Helpers/health-api.ts";

/** A body of `megabytes` that counts how much of it was actually pulled. */
const countedBody = (megabytes: number) => {
  const Chunk = new Uint8Array(64 * KB).fill(97);
  const Count = { bytes: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (Count.bytes >= megabytes * MB) return controller.close();
      Count.bytes += Chunk.byteLength;
      controller.enqueue(Chunk);
    },
  }, { highWaterMark: 0 });
  return { stream, Count };
};

const request = (stream: ReadableStream<Uint8Array>, length?: number): any => ({
  headers: new Headers(length ? { "content-length": String(length) } : {}),
  hasBody: true,
  body: { stream },
});

Deno.test("body: a larger declared size is refused without reading", async () => {
  const { stream, Count } = countedBody(20);
  expect(await readBodyBytes(request(stream, 20 * MB), 16 * KB)).toBeNull();
  expect(Count.bytes).toBe(0);
});

Deno.test("body: without a declared size, reading stops at the limit", async () => {
  const { stream, Count } = countedBody(20);
  expect(await readBodyBytes(request(stream), 1 * MB)).toBeNull();
  expect(Count.bytes).toBeLessThan(2 * MB);
});

Deno.test("body: a body of exactly the limit is accepted", async () => {
  const { stream } = countedBody(1);
  expect((await readBodyBytes(request(stream), 1 * MB))?.byteLength).toBe(MB);
});

Deno.test("body: over HTTP, 413 comes back before the body is read", async () => {
  const App = new Application();
  App.use(errorHandler());
  App.use(async (ctx) => {
    const Body = await readJson({ router: ctx });
    ctx.response.body = { keys: Object.keys(Body) };
  });

  const Stop = new AbortController();
  const Port = await new Promise<number>((resolve) => {
    App.addEventListener("listen", (event) => resolve(event.port));
    App.listen({ hostname: "127.0.0.1", port: 0, signal: Stop.signal });
  });

  try {
    // Only the headers are sent: an answer proves nothing waited for the body.
    const Socket = await Deno.connect({ hostname: "127.0.0.1", port: Port });
    await Socket.write(new TextEncoder().encode(
      `POST / HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${DefaultBodyBytes + 1}\r\n\r\n`,
    ));
    const Answer = new Uint8Array(1024);
    const Timer = setTimeout(() => Socket.close(), 5000);
    const Read = await Socket.read(Answer).catch(() => null);
    clearTimeout(Timer);
    expect(new TextDecoder().decode(Answer.subarray(0, Read ?? 0)))
      .toContain("HTTP/1.1 413");
    try {
      Socket.close();
    } catch { /* already closed */ }

    const Url = `http://127.0.0.1:${Port}/`;
    const Good = await fetch(Url, { method: "POST", body: '{"a":1}' });
    expect(await Good.json()).toEqual({ keys: ["a"] });

    const Bad = await fetch(Url, { method: "POST", body: "{" });
    expect(Bad.status).toBe(400);
    await Bad.body?.cancel();
  } finally {
    Stop.abort();
  }
});

Deno.test("body: no code reads a request body without a limit", async () => {
  const Unlimited =
    /request\s*\.body\s*\.(json|text|arrayBuffer|blob|formData|form|init|stream)\b/;
  const Found: string[] = [];

  const scan = async (folder: string) => {
    for await (const Entry of Deno.readDir(folder)) {
      const Path = `${folder}/${Entry.name}`;
      if (Entry.isDirectory) await scan(Path);
      else if (
        Path.endsWith(".ts") && !Path.endsWith("core/common/requestBody.ts") &&
        Unlimited.test(await Deno.readTextFile(Path))
      ) Found.push(Path);
    }
  };
  for (
    const Folder of ["core", "controllers", "helpers", "hooks", "middlewares"]
  ) {
    await scan(Folder);
  }

  expect(Found).toEqual([]);
});

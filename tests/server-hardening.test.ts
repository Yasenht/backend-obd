// deno-lint-ignore-file no-explicit-any
import { Application } from "oak";
import { expect } from "expect";
import { Env } from "@Core/common/env.ts";
import { errorHandler } from "@Core/middlewares/errorHandler.ts";
import { rateLimiter } from "@Core/middlewares/rateLimiter.ts";
import { requestId } from "@Core/middlewares/requestId.ts";
import { securityHeaders } from "@Core/middlewares/securityHeaders.ts";

const App = (...use: any[]) => {
  Env.configuration = { ...Env.getAll(), CORS_ORIGINS: "https://ok.example" };
  const app = new Application();
  app.use(securityHeaders());
  app.use(errorHandler());
  for (const item of use) app.use(item);
  app.use((ctx) => {
    if (ctx.request.url.pathname === "/boom") throw new Error("secret detail");
    ctx.response.body = "ok";
  });
  return (path: string, init: RequestInit = {}) =>
    app.handle(new Request(`http://localhost${path}`, init));
};

Deno.test("production hides the text of unexpected errors", async () => {
  const Before = Deno.env.get("ENV_TYPE");
  Deno.env.set("ENV_TYPE", "production");
  try {
    const Answer = await App(requestId())("/boom");
    const Text = await Answer!.text();
    expect(Answer!.status).toBe(500);
    expect(Text).not.toContain("secret detail");
    expect(Answer!.headers.get("x-request-id")).toBeTruthy();
    expect(Answer!.headers.get("x-content-type-options")).toBe("nosniff");
  } finally {
    Deno.env.set("ENV_TYPE", Before ?? "test");
  }
});

Deno.test("only listed origins are allowed", async () => {
  const send = App();
  const ask = async (origin: string, init: RequestInit = {}) =>
    (await send("/", { ...init, headers: { origin, ...init.headers } }))!;

  const Listed = await ask("https://ok.example");
  expect(Listed.headers.get("access-control-allow-origin"))
    .toBe("https://ok.example");
  expect(Listed.headers.get("access-control-allow-credentials")).toBeNull();

  const Other = await ask("https://other.example");
  expect(Other.headers.get("access-control-allow-origin")).toBeNull();

  const Preflight = await ask("https://ok.example", {
    method: "OPTIONS",
    headers: { "access-control-request-method": "POST" },
  });
  expect(Preflight.status).toBe(204);
});

Deno.test("a forged X-Forwarded-For does not reset the limit", async () => {
  const send = App(rateLimiter({ limit: 3, windowMs: 60_000 }));
  const Codes: number[] = [];
  for (let i = 0; i < 4; i++) {
    const Answer = await send("/", {
      headers: { "x-forwarded-for": `10.0.0.${i}, 203.0.113.77` },
    });
    Codes.push(Answer!.status);
  }
  expect(Codes[0]).toBe(200);
  expect(Codes[3]).toBe(429);
});

Deno.test("proxy chain: logged once, positions only, never an address", async () => {
  const { proxyChainProbe } = await import("@Core/middlewares/proxyChain.ts");
  const Lines: string[] = [];
  const RealInfo = console.info;
  console.info = (...args: unknown[]) => Lines.push(args.map(String).join(" "));
  try {
    const Probe = proxyChainProbe();
    const ctx = (headers: Record<string, string>) =>
      ({ request: { headers: new Headers(headers) } }) as any;
    const Request = {
      "x-forwarded-for": "203.0.113.7, 198.51.100.2, 10.0.0.1",
      "cf-connecting-ip": "203.0.113.7",
    };
    await Probe(ctx({}), () => Promise.resolve());
    await Probe(ctx(Request), () => Promise.resolve());
    await Probe(ctx(Request), () => Promise.resolve());
    expect(Lines.length).toBe(1);
    expect(JSON.parse(Lines[0])).toMatchObject({
      event: "proxy.chain",
      length: 3,
      cfIndex: 0,
    });
    expect(Lines[0]).not.toMatch(/203\.0|198\.51|10\.0\.0/);
  } finally {
    console.info = RealInfo;
  }
});

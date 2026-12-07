/**
 * Throwaway MongoDB for integration tests.
 *
 * `externalUrl` (from an env var) is used with a random database name when
 * set; otherwise a `mongod` is started on a random port in a temporary
 * directory. Tests should be ignored when `!externalUrl && !hasMongod`.
 */
export const hasMongod = (() => {
  try {
    return new Deno.Command("mongod", {
      args: ["--version"],
      stdout: "null",
      stderr: "null",
    }).outputSync().success;
  } catch {
    return false;
  }
})();

export const startMongo = async (
  externalUrl: string | undefined,
  prefix: string,
) => {
  if (externalUrl) {
    const Url = new URL(externalUrl);
    Url.pathname = `/${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
    return { url: Url.toString(), stop: async () => {} };
  }

  const Dir = await Deno.makeTempDir({ prefix: `${prefix}-mongo-` });
  const Port = 27900 + Math.floor(Math.random() * 800);
  const Process = new Deno.Command("mongod", {
    args: [
      "--dbpath",
      Dir,
      "--port",
      String(Port),
      "--bind_ip",
      "127.0.0.1",
      "--quiet",
    ],
    stdout: "null",
    stderr: "null",
  }).spawn();

  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      (await Deno.connect({ hostname: "127.0.0.1", port: Port })).close();
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  return {
    url: `mongodb://127.0.0.1:${Port}/${prefix}`,
    stop: async () => {
      try {
        Process.kill("SIGTERM");
        await Process.status;
      } catch {
        // already stopped
      }
      await Deno.remove(Dir, { recursive: true }).catch(() => {});
    },
  };
};

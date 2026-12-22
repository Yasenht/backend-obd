// deno-lint-ignore-file no-explicit-any
/**
 * Daily AI limits (helpers/ai-limits.ts) over the real HTTP server and a
 * throwaway MongoDB. Gemini is a stand-in: nothing leaves the machine.
 */
import "../index.d.ts";
import { expect } from "expect";
import { Env, Loader } from "@Core/common/mod.ts";
import { createAppServer } from "@Core/server.ts";
import { RateCounterModel } from "@Models/account.ts";
import { hasMongod, startMongo } from "./fixtures/mongo.ts";
import { createSignedIn } from "./fixtures/accounts.ts";

const setLimits = (user: string, server: string) => {
  Env.configuration = {
    ...Env.getAll(),
    AI_USER_ANALYSES_PER_DAY: user,
    AI_SERVER_CALLS_PER_DAY: server,
  };
};

Deno.test({
  name: "AI limits: per user and for the whole server",
  ignore: !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo(undefined, "ai_limits", {
      replicaSet: true,
    });
    Env.configuration = {
      ...Env.getAll(),
      DATABASE_CONNECTION_STRING: Mongo.url,
      JWT_SECRET: "ai-limits-secret-0123456789abcdefghijkl",
      GEMINI_API_KEY: "test-key",
      GEMINI_MODEL: "test-model",
      RATE_LIMITER_ENABLED: "0",
    };

    const RealFetch = globalThis.fetch;
    let ModelCalls = 0;
    globalThis.fetch = ((input: any, init?: any) => {
      const Url = String(input?.url ?? input);
      if (!Url.includes("generativelanguage.googleapis.com")) {
        return RealFetch(input, init);
      }
      ModelCalls++;
      return Promise.resolve(Response.json({
        candidates: [{
          finishReason: "STOP",
          content: {
            parts: [{
              text: JSON.stringify({
                status: "normal",
                severity: "low",
                title: "ok",
                explanation: "ok",
                problem: "none",
                recommendation: "none",
                values: {},
                dtcs: [],
                confidence: 0.5,
              }),
            }],
          },
        }],
      }));
    }) as typeof fetch;

    await Loader.load({ excludeTypes: ["templates", "models"] });
    const Server = createAppServer();
    const { port } = await Server.start();

    const Ali = (await createSignedIn("ali.limits")).token;
    const Sara = (await createSignedIn("sara.limits")).token;
    const post = async (token: string, path: string, body: unknown) => {
      const Answer = await fetch(`http://localhost:${port}/api${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      const Json: any = await Answer.json();
      return {
        status: Answer.status,
        code: Json?.messages?.[0]?.code,
        retryAfter: Number(Answer.headers.get("retry-after")),
      };
    };
    const obd = (token: string) =>
      post(token, "/sendcoomend/", { command: "010C", response: "410C1AF8" });
    const dtc = (token: string) =>
      post(token, "/analyze/dtc/", { codes: ["P0420"] });

    try {
      await t.step("a user is refused after the daily limit", async () => {
        setLimits("2", "100");
        expect((await obd(Ali)).status).toBe(200);
        expect((await obd(Ali)).status).toBe(200);

        const Before = ModelCalls;
        const Refused = await obd(Ali);
        expect(Refused.status).toBe(429);
        expect(Refused.code).toBe("RATE_LIMITED");
        expect(Refused.retryAfter).toBeGreaterThan(0);
        expect(Refused.retryAfter).toBeLessThanOrEqual(24 * 60 * 60);
        expect(ModelCalls).toBe(Before);
      });

      await t.step("the limit is shared by the analysis routes", async () => {
        expect((await dtc(Ali)).status).toBe(429);
      });

      await t.step("another user is not affected", async () => {
        expect((await obd(Sara)).status).toBe(200);
      });

      await t.step("the server ceiling stops provider requests", async () => {
        await RateCounterModel.collection.deleteMany({});
        setLimits("100", "1");
        expect((await obd(Ali)).status).toBe(200);

        const Before = ModelCalls;
        const Refused = await dtc(Sara);
        expect(Refused.status).toBe(503);
        expect(Refused.code).toBe("ANALYSIS_UNAVAILABLE");
        expect((await obd(Sara)).status).toBe(503);
        expect(ModelCalls).toBe(Before);
      });

      await t.step("0 switches the analyses off", async () => {
        await RateCounterModel.collection.deleteMany({});
        setLimits("0", "100");
        expect((await obd(Ali)).status).toBe(429);
      });
    } finally {
      globalThis.fetch = RealFetch;
      await Server.end();
      await Mongo.stop();
    }
  },
});

Deno.test("AI limits: every provider request is counted first", async () => {
  let Found = 0;
  for await (const Entry of Deno.readDir("jobs")) {
    if (!Entry.name.endsWith(".ts")) continue;
    const Source = await Deno.readTextFile(`jobs/${Entry.name}`);
    const Requests = Source.match(/\.generateContent(Stream)?\(/g) ?? [];
    const Counted = Source.match(/await takeModelCall\(\)/g) ?? [];
    expect([Entry.name, Counted.length]).toEqual([Entry.name, Requests.length]);
    Found += Requests.length;
  }
  expect(Found).toBeGreaterThan(0);
});

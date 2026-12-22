// deno-lint-ignore-file no-explicit-any
/**
 * TASK-008: `GET /api/ai/usage` over the real HTTP server and a throwaway
 * MongoDB, and the assistant's daily limits counted from 00:00 UTC. Gemini is
 * a stand-in: nothing leaves the machine.
 */
import "../index.d.ts";
import { expect } from "expect";
import { ObjectId } from "mongo";
import { Env, Loader } from "@Core/common/mod.ts";
import { createAppServer } from "@Core/server.ts";
import { RateCounterModel } from "@Models/account.ts";
import { AssistantRequestModel } from "@Models/assistant.ts";
import { InputAnalyzeDtcSchema } from "@Models/analyze-dtc.ts";
import { dtcCacheInput, normalizeDtcRequest } from "@Helpers/dtc-output.ts";
import { DtcPromptVersion } from "@Helpers/dtc-prompts.ts";
import { hashBody } from "@Helpers/health-api.ts";
import {
  assertMessageQuota,
  startOfUtcDay,
} from "@Helpers/assistant-access.ts";
import { MongoDtcCache } from "@Jobs/dtc-analysis.service.ts";
import { hasMongod, startMongo } from "./fixtures/mongo.ts";
import { createSignedIn } from "./fixtures/accounts.ts";

const DayMs = 24 * 60 * 60 * 1000;

Deno.test({
  name: "AI usage: what each person has used today",
  ignore: !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo(undefined, "ai_usage", {
      replicaSet: true,
    });
    const Settings = {
      DATABASE_CONNECTION_STRING: Mongo.url,
      JWT_SECRET: "ai-usage-secret-0123456789abcdefghijklmn",
      GEMINI_API_KEY: "test-key",
      GEMINI_MODEL: "test-model",
      RATE_LIMITER_ENABLED: "0",
      AI_USER_ANALYSES_PER_DAY: "3",
      AI_SERVER_CALLS_PER_DAY: "100",
      ASSISTANT_USER_MESSAGES_PER_DAY: "5",
      ASSISTANT_FLEET_MESSAGES_PER_DAY: "2",
    };
    const configure = (values: Record<string, string> = {}) => {
      Env.configuration = { ...Env.getAll(), ...Settings, ...values };
    };
    configure();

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
    const Base = `http://localhost:${port}/api`;

    const Ali = await createSignedIn("ali.usage");
    const Sara = await createSignedIn("sara.usage");

    const usage = async (token: string | null, path = "/ai/usage") => {
      const Answer = await fetch(`${Base}${path}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const Json: any = await Answer.json();
      return {
        status: Answer.status,
        data: Json?.data,
        code: Json?.messages?.[0]?.code,
        headers: Answer.headers,
        text: JSON.stringify(Json),
      };
    };
    const post = async (token: string, path: string, body: unknown) => {
      const Answer = await fetch(`${Base}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      await Answer.body?.cancel();
      return Answer.status;
    };
    const obd = (token: string) =>
      post(token, "/sendcoomend/", { command: "010C", response: "410C1AF8" });

    /** Assistant requests stored as the server stores them. */
    const messages = async (
      accountId: ObjectId,
      count: number,
      options: { at?: number; fleet?: boolean } = {},
    ) => {
      for (let index = 0; index < count; index++) {
        await AssistantRequestModel.collection.insertOne({
          requestId: crypto.randomUUID(),
          vehicleKey: options.fleet ? `fleet:${new ObjectId()}` : "vehicle:x",
          account: accountId,
          ownerKey: `account:${accountId.toHexString()}`,
          kind: "message",
          status: "completed",
          createdAt: new Date(options.at ?? Date.now()),
          updatedAt: new Date(),
        } as any);
      }
    };
    const NextDay = new Date(startOfUtcDay() + DayMs).toISOString();
    /** Yesterday (UTC), but within the last 24 hours. */
    const Yesterday = startOfUtcDay() - 60_000;

    try {
      await t.step("without signing in: 401", async () => {
        expect((await usage(null)).status).toBe(401);
      });

      await t.step("a new account has used nothing", async () => {
        const Answer = await usage(Ali.token);
        expect(Answer.status).toBe(200);
        expect(Answer.headers.get("cache-control")).toBe("no-store");
        expect(Answer.data).toEqual({
          analyses: { limit: 3, used: 0, remaining: 3, resetsAt: NextDay },
          assistant: { limit: 5, used: 0, remaining: 5, resetsAt: NextDay },
          fleetAssistant: {
            limit: 2,
            used: 0,
            remaining: 2,
            resetsAt: NextDay,
          },
          available: true,
        });
        // The trailing slash the app uses elsewhere works too.
        expect((await usage(Ali.token, "/ai/usage/")).data).toEqual(
          Answer.data,
        );
      });

      await t.step("reading counts nothing", async () => {
        const Counters = await RateCounterModel.collection.countDocuments({});
        const Requests = await AssistantRequestModel.collection
          .countDocuments({});
        const Calls = ModelCalls;
        const First = (await usage(Ali.token)).data;
        for (let index = 0; index < 10; index++) {
          expect((await usage(Ali.token)).data).toEqual(First);
        }
        expect(await RateCounterModel.collection.countDocuments({})).toBe(
          Counters,
        );
        expect(await AssistantRequestModel.collection.countDocuments({}))
          .toBe(Requests);
        expect(ModelCalls).toBe(Calls);
      });

      await t.step("an analysis counts; a stored answer does not", async () => {
        expect(await obd(Ali.token)).toBe(200);
        expect((await usage(Ali.token)).data.analyses.used).toBe(1);

        // A manual lookup already answered: served from the cache.
        const Body = {
          codes: ["P0171"],
          trigger: "manual_lookup",
          vehicle: { make: "Toyota", model: "Camry", year: 2015 },
        };
        const { input } = dtcCacheInput(
          normalizeDtcRequest(
            await InputAnalyzeDtcSchema.validate(Body, {
              name: "body",
              deepOptions: { allowUnexpectedProps: true },
            }),
          ),
          { promptVersion: DtcPromptVersion, model: "test-model" },
        )!;
        await MongoDtcCache.set(await hashBody(input), {
          data: { success: true },
          vehicleId: null,
          codes: ["P0171"],
          ttlMs: 60_000,
        });
        const Calls = ModelCalls;
        expect(await post(Ali.token, "/analyze/dtc/", Body)).toBe(200);
        expect(ModelCalls).toBe(Calls);
        expect((await usage(Ali.token)).data.analyses.used).toBe(1);
      });

      await t.step("past the limit: used is the limit, 0 left", async () => {
        expect(await obd(Ali.token)).toBe(200);
        expect(await obd(Ali.token)).toBe(200);
        expect(await obd(Ali.token)).toBe(429);
        expect(await obd(Ali.token)).toBe(429);
        expect((await usage(Ali.token)).data.analyses).toEqual({
          limit: 3,
          used: 3,
          remaining: 0,
          resetsAt: NextDay,
        });
      });

      await t.step("one person's use is not another's", async () => {
        const Other = (await usage(Sara.token)).data;
        expect(Other.analyses.used).toBe(0);
        expect(Other.assistant.used).toBe(0);
      });

      await t.step("assistant and fleet messages, from 00:00 UTC", async () => {
        await messages(Ali.id, 2, { at: Yesterday });
        await messages(Ali.id, 1, { at: Yesterday, fleet: true });
        let Data = (await usage(Ali.token)).data;
        expect(Data.assistant.used).toBe(0);
        expect(Data.fleetAssistant.used).toBe(0);

        await messages(Ali.id, 1);
        await messages(Ali.id, 1, { fleet: true });
        Data = (await usage(Ali.token)).data;
        // A fleet message counts towards both limits.
        expect(Data.assistant).toMatchObject({ used: 2, remaining: 3 });
        expect(Data.fleetAssistant).toMatchObject({ used: 1, remaining: 1 });

        await messages(Ali.id, 3);
        Data = (await usage(Ali.token)).data;
        expect(Data.assistant).toMatchObject({ used: 5, remaining: 0 });
        // Its own limit has 1 left, but the shared one has none.
        expect(Data.fleetAssistant).toMatchObject({ used: 1, remaining: 0 });

        await messages(Ali.id, 4);
        expect((await usage(Ali.token)).data.assistant).toMatchObject({
          used: 5,
          remaining: 0,
        });
      });

      await t.step(
        "the limit renews at 00:00 UTC, not 24 h later",
        async () => {
          const Access: any = {
            ownerKey: `account:${Sara.id.toHexString()}`,
            vehicleKey: "vehicle:x",
            account: Sara.id,
          };
          // Five yesterday, within the last 24 hours: not counted any more.
          await messages(Sara.id, 5, { at: Yesterday });
          await assertMessageQuota(Access, "en");

          await messages(Sara.id, 5);
          const Refused: any = await assertMessageQuota(Access, "en").then(
            () => null,
            (error) => error,
          );
          expect(Refused?.getStatusCode?.()).toBe(429);
          const Wait = Number(Refused.getHeaders().get("Retry-After"));
          const Expected = (startOfUtcDay() + DayMs - Date.now()) / 1000;
          expect(Math.abs(Wait - Expected)).toBeLessThan(5);
        },
      );

      await t.step("limits come from the settings", async () => {
        configure({
          AI_USER_ANALYSES_PER_DAY: "10",
          ASSISTANT_USER_MESSAGES_PER_DAY: "50",
        });
        const Data = (await usage(Ali.token)).data;
        // 3 analyses and 2 refused attempts were counted.
        expect(Data.analyses).toMatchObject({
          limit: 10,
          used: 5,
          remaining: 5,
        });
        expect(Data.assistant).toMatchObject({ limit: 50, used: 9 });
        configure();
      });

      await t.step(
        "ceiling reached: unavailable, no number shown",
        async () => {
          configure({ AI_SERVER_CALLS_PER_DAY: "3" });
          // The server made 3 provider calls today (one per analysis).
          const Answer = await usage(Sara.token);
          expect(Answer.data.available).toBe(false);
          expect(Answer.text).not.toMatch(/ceiling|server|1500/i);
          expect(Object.keys(Answer.data).sort()).toEqual([
            "analyses",
            "assistant",
            "available",
            "fleetAssistant",
          ]);

          configure({ AI_SERVER_CALLS_PER_DAY: "0" });
          expect((await usage(Sara.token)).data.available).toBe(false);
          configure();
          expect((await usage(Sara.token)).data.available).toBe(true);
        },
      );

      await t.step("no provider key: unavailable", async () => {
        configure({ GEMINI_API_KEY: "" });
        expect((await usage(Sara.token)).data.available).toBe(false);
        configure();
      });
    } finally {
      globalThis.fetch = RealFetch;
      await Server.end();
      await Mongo.stop();
    }
  },
});

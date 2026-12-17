// deno-lint-ignore-file no-explicit-any
/**
 * AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md §25 against the
 * real HTTP server and a throwaway MongoDB replica set (transactions). Emails
 * go to an in-memory outbox; nothing is sent.
 */
import "../index.d.ts";
import { expect } from "expect";
import { Env, Loader } from "@Core/common/mod.ts";
import { createAppServer } from "@Core/server.ts";
import { hasMongod, startMongo } from "./fixtures/mongo.ts";

let Host = "";

const call = async (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => {
  const Answer = await fetch(`${Host}/api${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const Text = await Answer.text();
  let Json: any = null;
  try {
    Json = Text ? JSON.parse(Text) : null;
  } catch {
    Json = null;
  }
  return {
    status: Answer.status,
    body: Json,
    data: Json?.data,
    code: Json?.messages?.[0]?.code,
    headers: Answer.headers,
  };
};

Deno.test({
  name: "accounts, ownership and fleets against MongoDB",
  ignore: !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo(undefined, "auth_fleet", {
      replicaSet: true,
    });

    Env.configuration = {
      ...Env.getAll(),
      DATABASE_CONNECTION_STRING: Mongo.url,
      JWT_SECRET: "auth-fleet-integration-secret-0123456789abcdef",
      GEMINI_API_KEY: "",
      RATE_LIMITER_ENABLED: "0",
    };

    await Loader.load({ excludeTypes: ["templates", "models"] });
    const Server = createAppServer();
    const { port } = await Server.start();
    Host = `http://localhost:${port}`;

    try {
      await t.step("phase 0: nobody can list vehicles or records", async () => {
        const Created = await call("POST", "/vehicles/", {
          vin: "1HGCM82633A004352",
          vehicle_name: "Leaky car",
        });
        expect(Created.status).toBe(201);

        for (
          const Query of ["search=Leaky", "vehicle_name=Leaky", "q=1HGCM"]
        ) {
          const List = await call("GET", `/vehicles/search/?${Query}`);
          expect(List.status).toBe(200);
          expect(List.data.results).toEqual([]);
        }
        expect((await call("GET", "/vehicles/?search=Leaky")).data.results)
          .toEqual([]);

        // A complete VIN still finds an ownerless vehicle.
        const ByVin = await call(
          "GET",
          "/vehicles/search/?vin=1HGCM82633A004352",
        );
        expect(ByVin.data.results.length).toBe(1);

        expect((await call("GET", "/health/vehicles/profiles")).status)
          .toBe(401);
        expect((await call("GET", "/health/sync")).status).toBe(401);
      });
    } finally {
      await Server.end();
      await Mongo.stop();
    }
  },
});

// deno-lint-ignore-file no-explicit-any
/**
 * VEHICLE_CATALOG_BACKEND_REQUIREMENTS.md C1–C4.
 *
 * Unit tests cover the `specs` validator; the integration test runs the real
 * HTTP server against MongoDB (`CATALOG_TEST_DATABASE_URL`, or a throwaway
 * `mongod`; skipped when neither is available).
 */
import "../index.d.ts";
import { expect } from "expect";
import { ObjectId } from "mongo";
import { Env, Loader } from "@Core/common/mod.ts";
import { createAppServer } from "@Core/server.ts";
import {
  normalizeVehicleSpecs,
  presentVehicleSpecs,
  specsForModel,
} from "@Helpers/vehicle-specs.ts";
import { loadVehicleFacts } from "@Helpers/assistant-access.ts";
import { loadVehicleProfile } from "@Helpers/assistant-retrieval.ts";
import { vehicleDataVersion } from "@Helpers/assistant-context.ts";
import { sanitizeForModel } from "@Jobs/multi-session-analysis.service.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { hasMongod, startMongo } from "./fixtures/mongo.ts";

const FullSpecs = {
  manufacturerId: "toyota",
  modelId: "toyota/land-cruiser",
  generationId: "toyota/land-cruiser/j200",
  generation: "J200",
  trim: "GXR",
  engineId: "toyota/land-cruiser/j200/4_0-petrol-1gr-fe",
  engineCode: "1GR-FE",
  displacementL: 4.0,
  cylinders: 6,
  powerKw: 202,
  fuelType: "petrol",
  transmission: "AT",
  bodyType: "suv",
  driveType: "4WD",
  productionMarket: "gcc",
  customManufacturer: false,
  customModel: false,
  source: "vin",
  vinDecodeSources: ["offline"],
  catalogVersion: "2026.12.07",
  updatedAt: "2026-12-07T10:15:00.000Z",
};

const Now = new Date("2026-12-07T12:00:00.000Z");
const strict = (raw: unknown) =>
  normalizeVehicleSpecs(raw, { unknownKeys: "reject", now: Now });

/* -------------------------------------------------------------------------- */
/* Unit                                                                       */
/* -------------------------------------------------------------------------- */

Deno.test("specs: the §7.1 example is accepted unchanged", () => {
  const { specs, issues } = strict(FullSpecs);
  expect(issues).toEqual([]);
  expect(presentVehicleSpecs(specs)).toEqual(FullSpecs);
});

Deno.test("specs: strings trimmed, control characters stripped, 1 decimal", () => {
  const { specs, issues } = strict({
    trim: "  GX\u0007R \n",
    engineCode: "\u00851GR-FE",
    displacementL: 3.956,
    generation: "   ",
    vinDecodeSources: ["nhtsa", "offline", "nhtsa"],
  });
  expect(issues).toEqual([]);
  expect(specs).toEqual({
    trim: "GXR",
    engineCode: "1GR-FE",
    displacementL: 4,
    vinDecodeSources: ["offline", "nhtsa"],
  });
});

Deno.test("specs: null and empty values mean unknown", () => {
  const { specs, issues } = strict({
    trim: null,
    fuelType: null,
    vinDecodeSources: [],
    catalogVersion: "",
  });
  expect(issues).toEqual([]);
  expect(specs).toEqual({});
  expect(presentVehicleSpecs(specs)).toBeNull();
});

Deno.test("specs: unknown keys are named (C1) or ignored (C3)", () => {
  const Raw = { trim: "GXR", colour: "white", vin: "x" };
  const Strict = strict(Raw);
  expect(Strict.issues.map((issue) => issue.field)).toEqual([
    "specs.colour",
    "specs.vin",
  ]);
  const Lenient = normalizeVehicleSpecs(Raw, { unknownKeys: "ignore" });
  expect(Lenient.issues).toEqual([]);
  expect(Lenient.specs).toEqual({ trim: "GXR" });
});

Deno.test("specs: every invalid value is reported, never stored", () => {
  const { specs, issues } = strict({
    manufacturerId: "Toyota",
    modelId: "toyota",
    generationId: "toyota/LC",
    engineId: "x".repeat(161),
    generation: "x".repeat(31),
    engineCode: "x".repeat(25),
    displacementL: 0.41,
    cylinders: 6.5,
    powerKw: 9,
    fuelType: "gasoline",
    transmission: "at",
    bodyType: "SUV",
    driveType: "4x4",
    productionMarket: "us",
    customManufacturer: "true",
    source: "dealer",
    vinDecodeSources: ["offline", "vpic"],
    catalogVersion: "x".repeat(21),
    updatedAt: "2026-12-07 10:15",
  });
  expect(specs).toEqual({});
  expect(issues.map((issue) => issue.field).sort()).toEqual(
    [
      "manufacturerId",
      "modelId",
      "generationId",
      "engineId",
      "generation",
      "engineCode",
      "displacementL",
      "cylinders",
      "powerKw",
      "fuelType",
      "transmission",
      "bodyType",
      "driveType",
      "productionMarket",
      "customManufacturer",
      "source",
      "vinDecodeSources",
      "catalogVersion",
      "updatedAt",
    ].map((field) => `specs.${field}`).sort(),
  );
});

Deno.test("specs: number bounds and the 24 h future limit", () => {
  expect(strict({ displacementL: 16.1, cylinders: 16, powerKw: 1500 }).issues)
    .toEqual([]);
  expect(strict({ displacementL: 20 }).issues.length).toBe(1);
  expect(strict({ displacementL: "4.0" }).issues.length).toBe(1);
  expect(strict({ cylinders: 0 }).issues.length).toBe(1);
  expect(strict({ updatedAt: "2026-12-08T11:59:00Z" }).issues).toEqual([]);
  expect(strict({ updatedAt: "2026-12-08T12:01:00Z" }).issues[0].message)
    .toContain("24 hours");
  // An explicit offset is normalised to UTC.
  expect(
    (strict({ updatedAt: "2026-12-07T12:15:00+02:00" }).specs.updatedAt as Date)
      .toISOString(),
  ).toBe("2026-12-07T10:15:00.000Z");
});

Deno.test("specs: non-object specs are rejected", () => {
  for (const Raw of [null, [], "petrol", 4]) {
    expect(strict(Raw).issues[0].field).toBe("specs");
  }
});

Deno.test("specs: model context says unknown, omits ids", () => {
  expect(specsForModel(null)).toBeNull();
  const Context = specsForModel({ fuelType: "diesel", manufacturerId: "x" });
  expect(Context!.fuelType).toBe("diesel");
  expect(Context!.transmission).toBe("unknown");
  expect("manufacturerId" in Context!).toBe(false);
  expect("updatedAt" in Context!).toBe(false);
});

/* -------------------------------------------------------------------------- */
/* Integration                                                                */
/* -------------------------------------------------------------------------- */

const ExternalUrl = Deno.env.get("CATALOG_TEST_DATABASE_URL");
let Host = "";

const call = async (
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> => {
  const Response = await fetch(`${Host}/api${path}`, {
    method,
    headers: {
      accept: "application/json",
      ...(body === undefined
        ? {}
        : { "content-type": "application/json; charset=utf-8" }),
    },
    ...(body === undefined
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const Text = await Response.text();
  return { status: Response.status, body: Text ? JSON.parse(Text) : null };
};

Deno.test({
  name: "Vehicle catalog specs API (C1–C4) against MongoDB",
  ignore: !ExternalUrl && !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo(ExternalUrl, "catalog_it");

    Env.configuration = {
      ...Env.getAll(),
      DATABASE_CONNECTION_STRING: Mongo.url,
      JWT_SECRET: "catalog-integration-secret-0123456789abcdef",
      // This suite also covers requests without an account.
      ENFORCE_AUTH: "0",
      GEMINI_API_KEY: "",
    };

    await Loader.load({ excludeTypes: ["templates", "models"] });
    const Server = createAppServer();
    const { port } = await Server.start();
    Host = `http://localhost:${port}`;

    try {
      // A non-North-American VIN without a valid check digit (§4 rule 1).
      const Created = await call("POST", "/vehicles/", {
        vin: "JTMHV05J604123456",
        vehicle_name: "لاندكروزر العائلة",
        make: "Toyota",
        model: "Land Cruiser",
        year: 2015,
      });
      const Vehicle = Created.body.data;
      const MongoId = String(Vehicle._id);
      const SpecsPath = `/vehicles/${MongoId}/specs/`;

      await t.step("registration without specs is unchanged", () => {
        expect(Created.status).toBe(201);
        expect("specs" in Vehicle).toBe(false);
      });

      await t.step("C1 stores specs; C2 reads them back at once", async () => {
        const Put = await call("PUT", SpecsPath, { specs: FullSpecs });
        expect(Put.status).toBe(200);
        expect(Put.body.status).toBe(true);
        expect(Put.body.data.vehicle).toBe(MongoId);
        expect(Put.body.data.applied).toBe(true);
        expect(Put.body.data.specs).toEqual(FullSpecs);

        // By Mongo `_id` and by public id.
        for (const Id of [MongoId, Vehicle.id]) {
          const Get = await call("GET", `/vehicles/${Id}/`);
          expect(Get.status).toBe(200);
          expect(Get.body.data.vehicle.specs).toEqual(FullSpecs);
          expect(Get.body.data.vehicle.make).toBe("Toyota");
        }

        const Search = await call(
          "GET",
          "/vehicles/search/?vin=JTMHV05J604123456",
        );
        expect(Search.body.data.results[0].specs).toEqual(FullSpecs);
      });

      await t.step("C1 is idempotent", async () => {
        const Again = await call("PUT", SpecsPath, { specs: FullSpecs });
        expect(Again.status).toBe(200);
        expect(Again.body.data.applied).toBe(true);
        expect(Again.body.data.specs).toEqual(FullSpecs);
      });

      await t.step(
        "C1 is a full replace; absent fields are removed",
        async () => {
          const Partial = {
            generation: "J200",
            trim: null,
            fuelType: "diesel",
            updatedAt: "2026-12-07T11:00:00.000Z",
          };
          const Put = await call("PUT", SpecsPath, { specs: Partial });
          expect(Put.body.data.specs).toEqual({
            generation: "J200",
            fuelType: "diesel",
            updatedAt: "2026-12-07T11:00:00.000Z",
          });
          const Stored = await VehicleModel.findOne({ id: Vehicle.id });
          expect(Object.keys(Stored!.specs).sort()).toEqual(
            ["fuelType", "generation", "updatedAt"],
          );
        },
      );

      await t.step(
        "C1 last write wins: an older replay keeps the newer specs",
        async () => {
          const Older = await call("PUT", SpecsPath, { specs: FullSpecs });
          expect(Older.status).toBe(200);
          expect(Older.body.data.applied).toBe(false);
          expect(Older.body.data.specs.fuelType).toBe("diesel");
          expect(
            (await call("GET", `/vehicles/${MongoId}/`)).body.data.vehicle
              .specs.fuelType,
          ).toBe("diesel");
        },
      );

      await t.step(
        "C1 validation errors are 400 and change nothing",
        async () => {
          const Unknown = await call("PUT", SpecsPath, {
            specs: {
              trim: "GXR",
              colour: "white",
              updatedAt: FullSpecs.updatedAt,
            },
            extra: 1,
          });
          expect(Unknown.status).toBe(400);
          expect(Unknown.body.status).toBe(false);
          expect(
            Unknown.body.messages.map((message: any) => message.field).sort(),
          ).toEqual(["extra", "specs.colour"]);

          const BadEnum = await call("PUT", SpecsPath, {
            specs: { fuelType: "gasoline" },
          });
          expect(BadEnum.status).toBe(400);
          expect(BadEnum.body.messages[0].code).toBe("VALIDATION");

          const Future = await call("PUT", SpecsPath, {
            specs: {
              trim: "GXR",
              updatedAt: new Date(Date.now() + 25 * 3600_000).toISOString(),
            },
          });
          expect(Future.status).toBe(400);

          expect((await call("PUT", SpecsPath, {})).status).toBe(400);
          expect((await call("PUT", SpecsPath, { specs: null })).status).toBe(
            400,
          );
          expect((await call("PUT", SpecsPath, "{not json")).status).toBe(400);

          const Large = await call("PUT", SpecsPath, {
            specs: { trim: "x".repeat(5000) },
          });
          expect(Large.status).toBe(413);

          expect(
            (await call("GET", `/vehicles/${MongoId}/`)).body.data.vehicle
              .specs.fuelType,
          ).toBe("diesel");
        },
      );

      await t.step("C1 unknown vehicle is 404 VEHICLE_NOT_FOUND", async () => {
        for (const Id of [new ObjectId().toHexString(), "veh_missing"]) {
          const Missing = await call("PUT", `/vehicles/${Id}/specs/`, {
            specs: FullSpecs,
          });
          expect(Missing.status).toBe(404);
          expect(Missing.body.messages[0].code).toBe("VEHICLE_NOT_FOUND");
        }
      });

      await t.step(
        "C1 follows GET ownership: an owned vehicle is hidden from anonymous callers",
        async () => {
          const Owned = (await call("POST", "/vehicles/", {
            vin: "WVWZZZ1KZAW000001",
            vehicle_name: "Owned",
          })).body.data;
          await VehicleModel.updateOne({ id: Owned.id }, {
            $set: { account: new ObjectId() },
          });
          const Get = await call("GET", `/vehicles/${Owned.id}/`);
          const Put = await call("PUT", `/vehicles/${Owned.id}/specs/`, {
            specs: { trim: "x" },
          });
          expect(Get.status).toBe(404);
          expect(Put.status).toBe(404);
          expect((await VehicleModel.findOne({ id: Owned.id }))!.specs)
            .toBeUndefined();
        },
      );

      await t.step("C1 with empty specs clears them", async () => {
        const Other = (await call("POST", "/vehicles/", {
          vin: "VF1RFB00X12345678",
          vehicle_name: "Clio",
        })).body.data;
        const Path = `/vehicles/${Other.id}/specs/`;
        await call("PUT", Path, { specs: { trim: "RS" } });
        const Cleared = await call("PUT", Path, { specs: {} });
        expect(Cleared.status).toBe(200);
        expect(Cleared.body.data.specs).toBeNull();
        expect(
          "specs" in (await call("GET", `/vehicles/${Other.id}/`)).body.data
            .vehicle,
        ).toBe(false);
      });

      await t.step(
        "C3 registration accepts specs and ignores unknown keys inside",
        async () => {
          const Registered = await call("POST", "/vehicles/", {
            vin: "SALLAAA146A000001",
            vehicle_name: "Defender",
            make: "Land Rover",
            model: "Defender",
            year: 2021,
            specs: {
              manufacturerId: "land-rover",
              fuelType: "diesel",
              futureField: { nested: true },
            },
          });
          expect(Registered.status).toBe(201);
          expect(Registered.body.data.specs).toEqual({
            manufacturerId: "land-rover",
            fuelType: "diesel",
          });

          const Invalid = await call("POST", "/vehicles/", {
            vin: "SALLAAA146A000002",
            vehicle_name: "Defender 2",
            specs: { fuelType: "gasoline" },
          });
          expect(Invalid.status).toBe(400);
          expect(
            await VehicleModel.countDocuments({ vin: "SALLAAA146A000002" }),
          )
            .toBe(0);
        },
      );

      await t.step(
        "C4 the assistant and analysis receive specs, unknown fields marked",
        async () => {
          const Key = `vehicle:${Vehicle.id}`;
          const Facts = await loadVehicleFacts(Key);
          expect((Facts.vehicle.specs as any).fuelType).toBe("diesel");

          // `vehicle:<mongo _id>` keys resolve to the same record.
          expect(
            ((await loadVehicleFacts(`vehicle:${MongoId}`)).vehicle
              .specs as any)
              .generation,
          ).toBe("J200");

          const Profile = await loadVehicleProfile(Key, Facts.vehicle);
          const Block = Profile.blocks[0].data as any;
          expect(Block.specs.fuelType).toBe("diesel");
          expect(Block.specs.transmission).toBe("unknown");
          expect(JSON.stringify(Block)).not.toContain("JTMHV05J604123456");

          const Prompt = sanitizeForModel(
            { vehicle: { make: "Toyota" } },
            Facts.vehicle.specs,
          );
          expect(Prompt.vehicle.specs!.generation).toBe("J200");
          expect(Prompt.vehicle.specs!.driveType).toBe("unknown");
          expect(sanitizeForModel({ vehicle: {} }).vehicle.specs).toBeNull();

          const Before = await vehicleDataVersion(Key);
          await new Promise((resolve) => setTimeout(resolve, 5));
          await call("PUT", SpecsPath, {
            specs: { fuelType: "petrol", updatedAt: new Date().toISOString() },
          });
          expect(await vehicleDataVersion(Key)).not.toBe(Before);
        },
      );
    } finally {
      await Server.end().catch(() => {});
      await Mongo.stop();
    }
  },
});

// deno-lint-ignore-file no-explicit-any
/**
 * SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md against the real HTTP server
 * and a throwaway MongoDB replica set. vPIC and Gemini are replaced by
 * stand-ins: nothing leaves the machine.
 */
import "../index.d.ts";
import { expect } from "expect";
import { ObjectId } from "mongo";
import { Env, Loader, Store } from "@Core/common/mod.ts";
import { createAppServer } from "@Core/server.ts";
import { hasMongod, startMongo } from "./fixtures/mongo.ts";
import { createSignedIn } from "./fixtures/accounts.ts";
import { MembershipModel } from "@Models/fleet.ts";
import { RateCounterModel } from "@Models/account.ts";
import { FleetPartItemModel, VpicDecodeModel } from "@Models/parts.ts";
import { setVisionProvider } from "@Helpers/parts-recognize.ts";
import {
  historyPartId,
  isValidGtin,
  normalizePartNumber,
} from "@Helpers/parts-common.ts";
import { Permissions } from "@Helpers/permissions.ts";

let Host = "";
const Tokens: Record<string, Record<string, string>> = {};

const call = async (
  who: string | null,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => {
  // The photo limit is under test; every other counter starts again.
  await RateCounterModel.collection.deleteMany({
    key: { $not: /^parts:recognize:/ },
  } as any);
  (Store as any).map?.clear?.();
  const Answer = await fetch(`${Host}/api${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(who ? Tokens[who] : {}),
      ...headers,
    },
    body: body === undefined
      ? undefined
      : typeof body === "string"
      ? body
      : JSON.stringify(body),
  });
  const Text = await Answer.text();
  let Json: any = null;
  try {
    Json = JSON.parse(Text);
  } catch {
    Json = null;
  }
  return {
    status: Answer.status,
    body: Json,
    data: Json?.data,
    code: Json?.messages?.[0]?.code,
    field: Json?.messages?.[0]?.field,
  };
};

const VinBoss = "1HGCM82633A004352";
const VpicRow = {
  Make: "HONDA",
  Model: "Accord",
  ModelYear: "2003",
  DisplacementL: "2.354554",
  EngineCylinders: "4",
  EngineKW: "",
  EngineHP: "160",
  EngineModel: "K24A4",
  FuelTypePrimary: "Gasoline",
  Turbo: "Not Applicable",
  WheelSizeFront: "",
  ErrorCode: "0",
};

Deno.test({
  name: "smart vehicle parts against MongoDB",
  ignore: !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo(undefined, "parts", { replicaSet: true });
    Env.configuration = {
      ...Env.getAll(),
      DATABASE_CONNECTION_STRING: Mongo.url,
      JWT_SECRET: "parts-integration-secret-0123456789abcdef0123456789",
      GEMINI_API_KEY: "",
      FLEET_STATUS_CACHE_SECONDS: "0",
    };

    // Requests to vPIC are answered here; everything else is real.
    const RealFetch = globalThis.fetch;
    const VpicCalls: string[] = [];
    let VpicStatus = 200;
    globalThis.fetch = ((url: string, init: any) => {
      if (String(url).startsWith("https://vpic.nhtsa.dot.gov/")) {
        VpicCalls.push(String(url));
        return Promise.resolve(
          new Response(JSON.stringify({ Results: [VpicRow] }), {
            status: VpicStatus,
          }),
        );
      }
      return RealFetch(url, init);
    }) as typeof fetch;

    const Logs: string[] = [];
    const RealWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      Logs.push(args.map(String).join(" "));
    };

    await Loader.load({ excludeTypes: ["templates", "models"] });
    const Server = createAppServer();
    const { port } = await Server.start();
    Host = `http://localhost:${port}`;

    const People: Record<string, ObjectId> = {};
    const signIn = async (name: string) => {
      const Created = await createSignedIn(name);
      People[name] = Created.id;
      Tokens[name] = { Authorization: `Bearer ${Created.token}` };
    };
    let Fleet = "";
    let Car = "";
    let Other = "";
    let OwnCar = "";

    try {
      await t.step("set-up: a fleet, two cars, members", async () => {
        for (const Name of ["boss", "rival", "mona", "viewer", "stranger"]) {
          await signIn(Name);
        }
        const Created = await call("boss", "POST", "/fleets/", {
          name: "Parts Fleet",
          businessType: "delivery",
        });
        expect(Created.status).toBe(201);
        Fleet = Created.data.id;
        await call("rival", "POST", "/fleets/", { name: "Rival" });

        const register = async (vin: string, name: string) =>
          (await call("boss", "POST", "/vehicles/", {
            vin,
            vehicle_name: name,
          })).data._id;
        Car = await register(VinBoss, "Van 1");
        Other = await register("2HGCM82633A004353", "Van 2");
        for (const Id of [Car, Other]) {
          expect(
            (await call("boss", "PUT", `/fleets/${Fleet}/vehicles/${Id}`, {}))
              .status,
          ).toBe(200);
        }
        OwnCar = (await call("stranger", "POST", "/vehicles/", {
          vin: "3HGCM82633A004354",
          vehicle_name: "Private car",
        })).data._id;

        // Mona manages Van 1 only; the viewer may read maintenance.
        const member = (name: string, role: string, permissions: string[]) =>
          MembershipModel.collection.insertOne({
            fleetId: new ObjectId(Fleet),
            accountId: People[name],
            role,
            permissions,
            allVehicles: role === "viewer",
            vehicleIds: role === "manager" ? [new ObjectId(Car)] : [],
            status: "active",
            assignmentRevision: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
          } as any);
        await member("mona", "manager", [
          "vehicle.view",
          "maintenance.view",
          "maintenance.create",
        ]);
        await member("viewer", "viewer", ["vehicle.view", "maintenance.view"]);
        expect(Permissions).toContain("maintenance.create");

        const Saved = await call(
          "boss",
          "PUT",
          `/health/vehicles/vehicle%3A${Car}/maintenance/m-1`,
          {
            type: "partReplacement",
            title: "Oil service",
            performedAt: "2026-11-02T09:00:00.000Z",
            odometerKm: 120000,
            partsReplaced: ["Oil filter MANN W 712/75", "Drain plug seal"],
          },
        );
        expect([200, 201]).toContain(Saved.status);
      });

      await t.step("numbers and barcodes", () => {
        expect(normalizePartNumber(" w 712/75-a.b_c ")).toBe("W71275ABC");
        expect(isValidGtin("4011558041205")).toBe(true);
        expect(isValidGtin("4011558041206")).toBe(false);
        expect(isValidGtin("96385074")).toBe(true);
      });

      const stock = `/fleets/${"FLEET"}/parts-inventory`;
      const inventory = (rest = "") => stock.replace("FLEET", Fleet) + rest;
      let FilterItem: any;

      await t.step("stock: create once, list, low stock", async () => {
        const Body = {
          productName: "Oil filter W 712/75",
          partNumber: { value: "W 712/75", kind: "mpn" },
          brand: "MANN-FILTER",
          category: "oil_filter",
          stock: 3,
          minimumStock: 4,
          purchasePrice: 18.5,
          currency: "LYD",
          compatibleVehicleIds: [`vehicle:${Car}`, Other],
          operations: ["oil_service"],
        };
        const Key = { "Idempotency-Key": "item-1" };
        const Created = await call("boss", "POST", inventory("/"), Body, Key);
        expect(Created.status).toBe(201);
        FilterItem = Created.data;
        expect(FilterItem).toMatchObject({
          productName: "Oil filter W 712/75",
          partNumber: { value: "W 712/75", kind: "mpn" },
          stock: 3,
          lowStock: true,
          version: 1,
          compatibleVehicleIds: [`vehicle:${Car}`, `vehicle:${Other}`],
        });
        // The same key: the same item.
        expect((await call("boss", "POST", inventory("/"), Body, Key)).data.id)
          .toBe(FilterItem.id);

        await call("boss", "POST", inventory("/"), {
          productName: "Spark plug",
          category: "spark_plug",
          stock: 10,
          minimumStock: 2,
        });
        const All = (await call("viewer", "GET", inventory("/"))).data;
        expect(All.totalCount).toBe(2);
        const Low = (await call("viewer", "GET", inventory("/?lowStock=true")))
          .data;
        expect(Low.results.map((item: any) => item.productName))
          .toEqual(["Oil filter W 712/75"]);

        // Mona sees only her car among the item's vehicles.
        const Hers = (await call("mona", "GET", inventory("/"))).data.results
          .find((item: any) => item.id === FilterItem.id);
        expect(Hers.compatibleVehicleIds).toEqual([`vehicle:${Car}`]);

        const refused = async (body: any) => {
          const Answer = await call("boss", "POST", inventory("/"), body);
          return [Answer.status, Answer.code, Answer.field];
        };
        expect(await refused({})).toEqual([
          422,
          "VALIDATION_ERROR",
          "productName",
        ]);
        expect(
          await refused({
            productName: "x",
            partNumber: { value: "4011558041206", kind: "gtin" },
          }),
        ).toEqual([422, "INVALID_GTIN", "partNumber.value"]);
        expect(await refused({ productName: "x", purchasePrice: -1 }))
          .toEqual([422, "VALIDATION_ERROR", "purchasePrice"]);
        expect(await refused({ productName: "x", currency: "lyd" }))
          .toEqual([422, "VALIDATION_ERROR", "currency"]);
        expect(
          await refused({
            productName: "x",
            compatibleVehicleIds: [OwnCar],
          }),
        ).toEqual([404, "VEHICLE_NOT_FOUND", undefined]);
      });

      await t.step("stock: movements never go below zero", async () => {
        const path = inventory(`/${FilterItem.id}/movements/`);
        const Used = await call("mona", "POST", path, {
          delta: -1,
          reason: "oil service",
          vehicleId: `vehicle:${Car}`,
        });
        expect(Used.status).toBe(201);
        expect(Used.data.item.stock).toBe(2);
        expect(Used.data.movement).toMatchObject({
          delta: -1,
          balance: 2,
          vehicleId: `vehicle:${Car}`,
        });
        // Mona cannot name a car she does not manage.
        expect(
          (await call("mona", "POST", path, { delta: -1, vehicleId: Other }))
            .code,
        ).toBe("VEHICLE_NOT_FOUND");

        // Five at once with 2 in stock: exactly two succeed.
        const Results = await Promise.all(
          Array.from(
            { length: 5 },
            () =>
              fetch(`${Host}/api${path}`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...Tokens.boss },
                body: JSON.stringify({ delta: -1 }),
              }).then(async (answer) => {
                await answer.body?.cancel();
                return answer.status;
              }),
          ),
        );
        expect(Results.filter((status) => status === 201).length).toBe(2);
        expect(Results.filter((status) => status === 409).length).toBe(3);
        const Item: any = await FleetPartItemModel.collection.findOne({
          _id: new ObjectId(FilterItem.id),
        });
        expect(Item.stock).toBe(0);

        const History = (await call("viewer", "GET", path)).data;
        expect(History.totalCount).toBe(4);
        expect(History.results.map((row: any) => row.balance))
          .toEqual([0, 1, 2, 3]);
        expect(History.results.at(-1).reason).toBe("initial stock");
        expect((await call("boss", "POST", path, { delta: 0 })).field)
          .toBe("delta");
        await call("boss", "POST", path, { delta: 6, reason: "delivery" });
      });

      await t.step("stock: edits need the stored version", async () => {
        const path = inventory(`/${FilterItem.id}/`);
        const Current = (await call("boss", "GET", inventory("/"))).data
          .results.find((item: any) => item.id === FilterItem.id);
        // Mona edits the vehicles; Van 2, which she cannot see, stays.
        const Edited = await call("mona", "PATCH", path, {
          version: Current.version,
          minimumStock: 2,
          compatibleVehicleIds: [],
        });
        expect(Edited.status).toBe(200);
        const Stored: any = await FleetPartItemModel.collection.findOne({
          _id: new ObjectId(FilterItem.id),
        });
        expect(Stored.compatibleVehicleIds.map(String)).toEqual([Other]);
        expect(
          (await call("boss", "PATCH", path, {
            version: Current.version,
            minimumStock: 1,
          })).code,
        ).toBe("VERSION_CONFLICT");
        expect(
          (await call("boss", "PATCH", path, {
            version: Edited.data.version,
            stock: 50,
          })).field,
        ).toBe("stock");
      });

      await t.step("stock: permissions and other fleets", async () => {
        expect((await call("viewer", "POST", inventory("/"), {})).code)
          .toBe("FORBIDDEN");
        expect((await call("rival", "GET", inventory("/"))).code)
          .toBe("FLEET_NOT_FOUND");
        expect((await call(null, "GET", inventory("/"))).status).toBe(401);
        const Rival = (await call("rival", "GET", "/auth/me")).data
          .memberships[0].fleetId;
        expect(
          (await call(
            "rival",
            "GET",
            `/fleets/${Rival}/parts-inventory/${FilterItem.id}/movements/`,
          )).code,
        ).toBe("NOT_FOUND");
      });

      const vehicle = (id: string) => ({ vehicleId: `vehicle:${id}` });

      await t.step("search: stock and history, never fitment", async () => {
        const ByCategory = await call("mona", "POST", "/parts/search/", {
          vehicle: { ...vehicle(Car), make: "Lies", vin: VinBoss },
          category: "oil_filter",
        });
        expect(ByCategory.status).toBe(200);
        expect(ByCategory.data.parts.map((part: any) => part.id))
          .toEqual([`inventory:${FilterItem.id}`]);
        const Part = ByCategory.data.parts[0];
        expect(Part).toMatchObject({
          category: "oil_filter",
          nameEn: "Oil filter W 712/75",
          numbers: [{ value: "W 712/75", kind: "mpn", brand: "MANN-FILTER" }],
          fitments: [],
          prices: [{ amount: 18.5, currency: "LYD" }],
        });
        expect(Part.sources[0]).toMatchObject({
          id: "fleet_inventory",
          kind: "user",
          cacheAllowed: true,
        });
        expect(ByCategory.data.providers).toEqual([
          { providerId: "fleet_inventory", state: "ok", message: null },
          expect.objectContaining({
            providerId: "licensed_catalog",
            state: "not_configured",
          }),
        ]);

        // Text finds the history line too; separators do not matter.
        const ByText = await call("boss", "POST", "/parts/search/", {
          vehicle: vehicle(Car),
          query: "w71275",
          limit: 1,
        });
        expect(ByText.data.parts.length).toBe(1);
        expect(ByText.data.nextCursor).not.toBeNull();
        const Next = await call("boss", "POST", "/parts/search/", {
          vehicle: vehicle(Car),
          query: "w71275",
          limit: 1,
          cursor: ByText.data.nextCursor,
        });
        const History = Next.data.parts[0];
        expect(History).toMatchObject({
          id: historyPartId(new ObjectId(Car), "m-1", 0),
          category: "other",
          nameAr: "Oil filter MANN W 712/75",
          numbers: [],
          fitments: [],
          updatedAt: "2026-11-02T09:00:00.000Z",
        });
        expect(Next.data.nextCursor).toBeNull();

        // Details, for those who may still see them.
        const one = (who: string, id: string) =>
          call(who, "GET", `/parts/${encodeURIComponent(id)}/`);
        expect((await one("viewer", History.id)).data.part.id).toBe(History.id);
        expect((await one("rival", History.id)).code).toBe("PART_NOT_FOUND");
        expect((await one("rival", Part.id)).code).toBe("PART_NOT_FOUND");
        expect((await one("boss", "inventory:x")).code).toBe("PART_NOT_FOUND");

        // A private car has no fleet stock.
        const Private = await call("stranger", "POST", "/parts/search/", {
          vehicle: vehicle(OwnCar),
          category: "oil_filter",
        });
        expect(Private.data).toEqual({
          parts: [],
          providers: [expect.objectContaining({
            providerId: "licensed_catalog",
          })],
          nextCursor: null,
        });
      });

      await t.step("lookup by number", async () => {
        const Found = (await call(
          "viewer",
          "GET",
          `/parts/lookup/?number=w-712.75&vehicleId=vehicle%3A${Car}`,
        )).data;
        expect(Found.parts.map((part: any) => part.id).toSorted()).toEqual([
          historyPartId(new ObjectId(Car), "m-1", 0),
          `inventory:${FilterItem.id}`,
        ].toSorted());
        // Without a vehicle: the stock of the caller's fleets.
        expect(
          (await call("mona", "GET", "/parts/lookup/?number=W71275&kind=mpn"))
            .data.parts.map((part: any) => part.id),
        ).toEqual([`inventory:${FilterItem.id}`]);
        expect(
          (await call("rival", "GET", "/parts/lookup/?number=W71275")).data
            .parts,
        ).toEqual([]);
        expect(
          (await call(
            "boss",
            "GET",
            "/parts/lookup/?number=4011558041206&kind=gtin",
          ))
            .code,
        ).toBe("INVALID_GTIN");
        expect((await call("boss", "GET", "/parts/lookup/?number=1")).field)
          .toBe("number");
      });

      await t.step("every vehicle route refuses a foreign car", async () => {
        for (const Path of ["search", "fluids", "specifications"]) {
          const Answer = await call("rival", "POST", `/parts/${Path}/`, {
            vehicle: vehicle(Car),
            category: "oil_filter",
          });
          expect([Path, Answer.status, Answer.code])
            .toEqual([Path, 404, "VEHICLE_NOT_FOUND"]);
          expect((await call(null, "POST", `/parts/${Path}/`, {})).status)
            .toBe(401);
        }
        expect(
          (await call(
            "rival",
            "GET",
            `/parts/lookup/?number=W71275&vehicleId=${Car}`,
          ))
            .code,
        ).toBe("VEHICLE_NOT_FOUND");

        const refused = async (body: any) => {
          const Answer = await call("boss", "POST", "/parts/search/", body);
          return [Answer.status, Answer.code, Answer.field];
        };
        expect(await refused({ vehicle: vehicle(Car) }))
          .toEqual([422, "VALIDATION_ERROR", "category"]);
        expect(await refused({ vehicle: {}, category: "oil_filter" }))
          .toEqual([422, "VALIDATION_ERROR", "vehicle.vehicleId"]);
        expect(
          await refused({
            vehicle: { ...vehicle(Car), vin: "123" },
            category: "oil_filter",
          }),
        ).toEqual([422, "VALIDATION_ERROR", "vehicle.vin"]);
        expect(
          await refused({ vehicle: vehicle(Car), query: "x", limit: 51 }),
        ).toEqual([422, "VALIDATION_ERROR", "limit"]);
        expect(
          await refused({ vehicle: vehicle(Car), query: "x".repeat(121) }),
        ).toEqual([422, "VALIDATION_ERROR", "query"]);
      });

      await t.step("fluids: none without a licensed source", async () => {
        const Answer = await call("viewer", "POST", "/parts/fluids/", {
          vehicle: vehicle(Car),
        });
        expect(Answer.data).toEqual({
          fluids: [],
          providers: [expect.objectContaining({
            providerId: "licensed_catalog",
            state: "not_configured",
          })],
        });
      });

      await t.step("specifications: vPIC once, then the cache", async () => {
        const Answer = await call("boss", "POST", "/parts/specifications/", {
          vehicle: vehicle(Car),
        });
        expect(Answer.status).toBe(200);
        const Keys = Answer.data.specifications.map((item: any) => item.key);
        // Empty and "Not Applicable" values are left out.
        expect(Keys).toEqual([
          "engine.displacement_l",
          "engine.cylinders",
          "engine.model",
          "engine.power_hp",
          "engine.fuel_primary",
        ]);
        expect(Answer.data.specifications[0]).toMatchObject({
          group: "engine",
          value: "2.4",
          unit: "L",
          applicability: "2003 HONDA Accord",
          source: {
            id: "nhtsa_vpic",
            kind: "official",
            url: "https://vpic.nhtsa.dot.gov/",
          },
        });
        expect(Answer.data.providers[0]).toEqual({
          providerId: "nhtsa_vpic",
          state: "ok",
          message: null,
        });
        expect(VpicCalls).toEqual([
          `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/${VinBoss}?format=json`,
        ]);

        await call("viewer", "POST", "/parts/specifications/", {
          vehicle: vehicle(Car),
        });
        expect(VpicCalls.length).toBe(1);
        const Stored = JSON.stringify(
          await VpicDecodeModel.collection.find({}).toArray(),
        );
        expect(Stored).not.toContain(VinBoss);

        // vPIC refuses: an honest report, not an error.
        VpicStatus = 429;
        const Limited = await call("boss", "POST", "/parts/specifications/", {
          vehicle: vehicle(Other),
        });
        expect(Limited.status).toBe(200);
        expect(Limited.data.specifications).toEqual([]);
        expect(Limited.data.providers[0].state).toBe("rate_limited");
        VpicStatus = 200;
        expect(Logs.join("\n")).not.toContain("2HGCM82633A004353");
      });

      await t.step("recognize: only what is on the label", async () => {
        const Jpeg = btoa(
          String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(1)),
        );
        const Seen: any[] = [];
        setVisionProvider({
          read: (request) => {
            Seen.push(request);
            return Promise.resolve(JSON.stringify({
              labelText: "MANN-FILTER\nW 712/75\n4011558041205\nACEA C3",
              componentType: "oil_filter",
              brand: "MANN-FILTER",
              partNumbers: ["W 712/75", "W 719/30"],
              barcodes: ["4011558041205", "4011558041206"],
              oilViscosity: "5W-30",
              oilSpecifications: ["ACEA C3", "VW 504 00"],
            }));
          },
        });
        Env.configuration = { ...Env.getAll(), PARTS_RECOGNIZE_PER_DAY: "2" };
        const send = (body: any) =>
          call("boss", "POST", "/parts/recognize/", body);
        const Body = {
          image: Jpeg,
          mimeType: "image/jpeg",
          purpose: "filter_box",
          vehicleId: `vehicle:${Car}`,
        };

        const Read = await send(Body);
        expect(Read.status).toBe(200);
        expect(Read.data).toEqual({
          componentType: "oil_filter",
          brand: "MANN-FILTER",
          partNumbers: ["W 712/75"],
          barcodes: ["4011558041205"],
          labelText: "MANN-FILTER\nW 712/75\n4011558041205\nACEA C3",
          oilViscosity: null,
          oilSpecifications: ["ACEA C3"],
        });
        expect(Seen[0].image.length).toBe(68);

        expect((await send({ ...Body, mimeType: "image/png" })).status)
          .toBe(415);
        expect((await send({ ...Body, mimeType: "image/gif" })).code)
          .toBe("UNSUPPORTED_MEDIA_TYPE");
        expect((await send({ ...Body, purpose: "x" })).field).toBe("purpose");
        expect(
          (await send({ ...Body, vehicleId: `vehicle:${OwnCar}` })).code,
        ).toBe("VEHICLE_NOT_FOUND");
        const Big = btoa(
          String.fromCharCode(0xff, 0xd8, 0xff) + "a".repeat(4 * 1024 * 1024),
        );
        expect((await send({ ...Body, image: Big })).code)
          .toBe("IMAGE_TOO_LARGE");

        // The daily limit counts photos that were read.
        expect((await send(Body)).status).toBe(200);
        expect((await send(Body)).code).toBe("RATE_LIMITED");

        // No Gemini key: unavailable, without details.
        setVisionProvider(null);
        await RateCounterModel.collection.deleteMany({});
        expect((await send(Body)).code).toBe("SERVICE_UNAVAILABLE");
      });
    } finally {
      setVisionProvider(null);
      console.warn = RealWarn;
      globalThis.fetch = RealFetch;
      await Server.end();
      await Mongo.stop();
    }
  },
});

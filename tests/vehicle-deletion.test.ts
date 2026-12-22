// deno-lint-ignore-file no-explicit-any
/**
 * TASK-009: `DELETE /api/vehicles/:id` and `GET /api/vehicles/?owned=true`
 * against the real server and a throwaway replica set.
 */
import "../index.d.ts";
import { expect } from "expect";
import { ObjectId } from "mongo";
import { Env, Loader, Store } from "@Core/common/mod.ts";
import { createAppServer } from "@Core/server.ts";
import { hashPassword } from "@Helpers/credentials.ts";
import { Permissions } from "@Helpers/permissions.ts";
import { VehicleScopedModels } from "@Helpers/vehicle-claims.ts";
import { finishVehicleDeletions } from "@Helpers/vehicle-deletion.ts";
import { AccountModel, RateCounterModel } from "@Models/account.ts";
import { AssignmentModel } from "@Models/fleet.ts";
import { FleetLocationModel, FleetSnapshotModel } from "@Models/fleet-live.ts";
import { DiagnosticScanModel, VehicleProfileModel } from "@Models/health.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { VehicleTelemetryModel } from "@Models/vehicle-telemetry.ts";
import { hasMongod, startMongo } from "./fixtures/mongo.ts";

const Password = "Correct-Horse-9!";
let Host = "";

const call = async (
  method: string,
  path: string,
  body?: unknown,
  token?: string,
) => {
  (Store as any).map?.clear();
  const Answer = await fetch(`${Host}/api${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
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
    data: Json?.data,
    code: Json?.messages?.[0]?.code,
    text: Text,
  };
};

/** An active personal account, stored directly, and signed in. */
const person = async (username: string) => {
  await RateCounterModel.collection.deleteMany({});
  const Id = new ObjectId();
  await AccountModel.collection.insertOne({
    _id: Id,
    username,
    accountType: "personal",
    status: "active",
    email: `${username}@example.test`,
    emailVerified: true,
    phone: "+218911111111",
    displayName: `Name of ${username}`,
    passwordHash: await hashPassword(Password),
    mustChangePassword: false,
    consent: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any);
  const Login = await call("POST", "/auth/login", {
    username,
    password: Password,
  });
  expect(Login.status).toBe(200);
  return { id: Id, token: Login.data.accessToken as string };
};

const addCar = async (token: string, vin: string) => {
  const Created = await call("POST", "/vehicles/", {
    vin,
    vehicle_name: `Car ${vin.slice(-2)}`,
  }, token);
  expect(Created.status).toBe(201);
  return Created.data as { _id: string; id: string; vin: string };
};

const keysOf = (car: { _id: string; id: string }) => [
  `vehicle:${car._id}`,
  `vehicle:${car.id}`,
];

/** Every record stored for a car: scans, readings, profile, live data… */
const recordsOf = async (car: { _id: string; id: string }) => {
  let Count = 0;
  for (const Key of keysOf(car)) {
    for (const Key2 of [Key, `quarantine:${Key}`]) {
      for (const Model of VehicleScopedModels) {
        Count += await Model.collection.countDocuments({ vehicleKey: Key2 });
      }
      Count += await VehicleProfileModel.collection.countDocuments({
        key: Key2,
      });
    }
  }
  const Id = new ObjectId(car._id);
  Count += await VehicleTelemetryModel.collection.countDocuments({
    vehicle: Id,
  } as any);
  for (const Model of [FleetSnapshotModel, FleetLocationModel] as any[]) {
    Count += await Model.collection.countDocuments({ vehicleId: Id });
  }
  return Count;
};

/** Records of every kind the deletion must reach. */
const fillRecords = async (car: { _id: string; id: string }, owner: any) => {
  const [ByMongoId, ByPublicId] = keysOf(car);
  const Id = new ObjectId(car._id);
  await DiagnosticScanModel.collection.insertMany([
    { vehicleKey: ByMongoId, scanId: `a-${car.id}`, account: owner },
    { vehicleKey: ByPublicId, scanId: `b-${car.id}` },
    { vehicleKey: `quarantine:${ByMongoId}`, scanId: `c-${car.id}` },
  ] as any);
  await VehicleTelemetryModel.collection.insertOne(
    { vehicle: Id, recordedAt: new Date() } as any,
  );
  await FleetSnapshotModel.collection.insertOne(
    { vehicleId: Id, at: new Date() } as any,
  );
};

Deno.test({
  name: "deleting a vehicle",
  ignore: !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo(undefined, "vehicle_deletion", {
      replicaSet: true,
    });
    const Settings = {
      DATABASE_CONNECTION_STRING: Mongo.url,
      JWT_SECRET: "vehicle-deletion-test-secret-0123456789abcdef",
      ENFORCE_AUTH: "1",
      GEMINI_API_KEY: "",
      RATE_LIMITER_ENABLED: "0",
      ROUTE_ENCRYPTION_KEY: btoa("0123456789abcdef0123456789abcdef"),
    };
    const configure = (values: Record<string, string> = {}) => {
      Env.configuration = { ...Env.getAll(), ...Settings, ...values };
    };
    configure();
    await Loader.load({ excludeTypes: ["templates", "models"] });
    const Server = createAppServer();
    const { port } = await Server.start();
    Host = `http://localhost:${port}`;

    const Mona = await person("mona");
    const Other = await person("other");
    const Boss = await person("boss");
    let First: Awaited<ReturnType<typeof addCar>>;

    try {
      await t.step(
        "the owner deletes a car, with all its records",
        async () => {
          First = await addCar(Mona.token, "JTDBR32E720000011");
          const Kept = await addCar(Mona.token, "JTDBR32E720000012");
          const SameVin = await addCar(Other.token, "JTDBR32E720000011");
          for (const Car of [First, Kept, SameVin]) {
            await fillRecords(Car, Car === SameVin ? Other.id : Mona.id);
          }
          expect(await recordsOf(First)).toBeGreaterThan(4);
          const KeptBefore = await recordsOf(Kept);
          const OtherBefore = await recordsOf(SameVin);

          const Answer = await call(
            "DELETE",
            `/vehicles/${First._id}/`,
            undefined,
            Mona.token,
          );
          expect(Answer.status).toBe(204);
          expect(Answer.text).toBe("");
          expect(
            (await call(
              "GET",
              `/vehicles/${First._id}/`,
              undefined,
              Mona.token,
            ))
              .status,
          ).toBe(404);

          expect(await recordsOf(First)).toBe(0);
          expect(
            await VehicleModel.collection.countDocuments({
              _id: new ObjectId(First._id),
            }),
          ).toBe(0);
          // Her other car and another person's car with the same VIN: intact.
          expect(await recordsOf(Kept)).toBe(KeptBefore);
          expect(await recordsOf(SameVin)).toBe(OtherBefore);
        },
      );

      await t.step(
        "a repeat is 404 VEHICLE_NOT_FOUND, with the code",
        async () => {
          const Again = await call(
            "DELETE",
            `/vehicles/${First._id}`,
            undefined,
            Mona.token,
          );
          expect([Again.status, Again.code]).toEqual([
            404,
            "VEHICLE_NOT_FOUND",
          ]);
          // By the public id, without a trailing slash, as well.
          const ByPublic = await call(
            "DELETE",
            `/vehicles/${First.id}`,
            undefined,
            Mona.token,
          );
          expect([ByPublic.status, ByPublic.code]).toEqual([
            404,
            "VEHICLE_NOT_FOUND",
          ]);
        },
      );

      let Fleet: { id: string; car: Awaited<ReturnType<typeof addCar>> };

      await t.step("only the owner: 404, 403 and 401", async () => {
        const Car = await addCar(Mona.token, "JTDBR32E720000013");
        const path = `/vehicles/${Car._id}/`;

        const Stranger = await call("DELETE", path, undefined, Other.token);
        expect([Stranger.status, Stranger.code]).toEqual([
          404,
          "VEHICLE_NOT_FOUND",
        ]);
        const Anonymous = await call("DELETE", path);
        expect([Anonymous.status, Anonymous.code]).toEqual([
          401,
          "UNAUTHENTICATED",
        ]);

        // Without login enforcement, a car without an owner is still safe.
        configure({ ENFORCE_AUTH: "0" });
        const Ownerless = new ObjectId();
        await VehicleModel.collection.insertOne({
          _id: Ownerless,
          id: "veh_ownerless_1",
          vin: "JTDBR32E720000099",
          vehicle_name: "Old",
          createdAt: new Date(),
          updatedAt: new Date(),
        } as any);
        const NoOwner = await call("DELETE", `/vehicles/${Ownerless}/`);
        expect([NoOwner.status, NoOwner.code]).toEqual([
          401,
          "UNAUTHENTICATED",
        ]);
        expect(await VehicleModel.collection.countDocuments({ _id: Ownerless }))
          .toBe(1);
        configure();

        // A fleet manager with every permission does not own the car.
        const Created = await call("POST", "/fleets/", {
          name: "Fleet",
          organization: null,
          description: null,
          contactEmail: null,
          contactPhone: "+218910000000",
          businessType: "delivery",
        }, Boss.token);
        expect(Created.status).toBe(201);
        const BossCar = await addCar(Boss.token, "JTDBR32E720000021");
        expect(
          (await call(
            "PUT",
            `/fleets/${Created.data.id}/vehicles/${BossCar._id}`,
            { plate: "5-1", color: null, notes: null },
            Boss.token,
          )).status,
        ).toBe(200);
        Fleet = { id: Created.data.id, car: BossCar };

        const Member = await call("POST", `/fleets/${Fleet.id}/members`, {
          displayName: "Manager Sami",
          username: "manager.sami",
          temporaryPassword: "k7qm-4txp-9wzd",
          phone: "+218922222222",
          role: "manager",
          permissions: [...Permissions],
          allVehicles: true,
          vehicleIds: [],
        }, Boss.token);
        expect(Member.status).toBe(201);
        await AccountModel.collection.updateOne(
          { username: "manager.sami" } as any,
          {
            $set: {
              mustChangePassword: false,
              temporaryPasswordExpiresAt: null,
            },
          } as any,
        );
        const Login = await call("POST", "/auth/login", {
          username: "manager.sami",
          password: "k7qm-4txp-9wzd",
        });
        expect(Login.status).toBe(200);
        const Manager = await call(
          "DELETE",
          `/vehicles/${BossCar._id}/`,
          undefined,
          Login.data.accessToken,
        );
        expect([Manager.status, Manager.code]).toEqual([403, "FORBIDDEN"]);
      });

      await t.step("in a fleet: 409, then 204 once removed", async () => {
        const path = `/vehicles/${Fleet.car._id}/`;
        const InFleet = await call("DELETE", path, undefined, Boss.token);
        expect([InFleet.status, InFleet.code]).toEqual([
          409,
          "VEHICLE_IN_FLEET",
        ]);
        expect((await call("GET", path, undefined, Boss.token)).status)
          .toBe(200);

        // A driver assigned to the car: the assignment belongs to the fleet.
        const Driver = await call("POST", `/fleets/${Fleet.id}/members`, {
          displayName: "Driver Omar",
          username: "driver.omar",
          temporaryPassword: "k7qm-4txp-9wzd",
          phone: "+218922222223",
          role: "driver",
          permissions: ["vehicle.view", "trips.record"],
          allVehicles: false,
          vehicleIds: [Fleet.car._id],
        }, Boss.token);
        expect(Driver.status).toBe(201);
        expect(
          await AssignmentModel.collection.countDocuments({
            vehicleId: new ObjectId(Fleet.car._id),
          } as any),
        ).toBe(1);

        expect(
          (await call(
            "DELETE",
            `/fleets/${Fleet.id}/vehicles/${Fleet.car._id}`,
            undefined,
            Boss.token,
          )).status,
        ).toBe(200);
        expect((await call("DELETE", path, undefined, Boss.token)).status)
          .toBe(204);

        // The fleet keeps working without the car, and keeps its history.
        expect(
          await AssignmentModel.collection.countDocuments({
            vehicleId: new ObjectId(Fleet.car._id),
          } as any),
        ).toBe(1);
        for (
          const Path of [
            "vehicles",
            "assignments?status=ended",
            `reports/summary?from=${
              new Date(Date.now() - 30 * 86400_000).toISOString()
            }&to=${new Date().toISOString()}`,
            "audit",
          ]
        ) {
          const Answer = await call(
            "GET",
            `/fleets/${Fleet.id}/${Path}`,
            undefined,
            Boss.token,
          );
          expect([Path, Answer.status]).toEqual([Path, 200]);
        }
      });

      await t.step(
        "being deleted: gone everywhere, then finished",
        async () => {
          const Car = await addCar(Mona.token, "JTDBR32E720000014");
          await fillRecords(Car, Mona.id);
          await VehicleModel.collection.updateOne(
            { _id: new ObjectId(Car._id) },
            {
              $set: { deletionStartedAt: new Date(Date.now() - 11 * 60_000) },
            } as any,
          );
          const Key = encodeURIComponent(`vehicle:${Car.id}`);

          for (
            const [Method, Path, Body] of [
              ["GET", `/vehicles/${Car._id}/`],
              ["GET", `/vehicles/${Car.id}/`],
              ["DELETE", `/vehicles/${Car._id}/`],
              ["GET", `/health/vehicles/${Key}/scans`],
              ["POST", `/health/vehicles/${Key}/scans`, { scanId: "late" }],
              ["POST", `/health/vehicles/${Key}/trips`, { tripId: "late" }],
              ["POST", `/health/vehicles/${Key}/sensors`, { readings: [] }],
            ] as Array<[string, string, unknown?]>
          ) {
            const Answer = await call(Method, Path, Body, Mona.token);
            expect([Method, Path, Answer.status, Answer.code]).toEqual([
              Method,
              Path,
              404,
              "VEHICLE_NOT_FOUND",
            ]);
          }
          // A vehicle being deleted cannot join a fleet either.
          const Joined = await call(
            "PUT",
            `/fleets/${Fleet.id}/vehicles/${Car._id}`,
            { plate: "x", color: null, notes: null },
            Boss.token,
          );
          expect(Joined.status).toBe(404);

          // Not listed: own list, search, and health profiles.
          const Owned = await call(
            "GET",
            "/vehicles/?owned=true&limit=100",
            undefined,
            Mona.token,
          );
          expect(Owned.data.results.map((item: any) => item._id))
            .not.toContain(Car._id);
          const Found = await call(
            "GET",
            `/vehicles/?vin=${Car.vin}`,
            undefined,
            Mona.token,
          );
          expect(Found.data.results).toEqual([]);
          const Profiles = await call(
            "GET",
            "/health/vehicles/profiles",
            undefined,
            Mona.token,
          );
          expect(Profiles.status).toBe(200);
          expect(JSON.stringify(Profiles.data)).not.toContain(Car.id);

          // Nothing late was stored, and the job finishes the deletion.
          expect(
            await DiagnosticScanModel.collection.countDocuments({
              scanId: "late",
            }),
          ).toBe(0);
          expect(await recordsOf(Car)).toBeGreaterThan(0);
          await finishVehicleDeletions();
          expect(await recordsOf(Car)).toBe(0);
          expect(
            await VehicleModel.collection.countDocuments({
              _id: new ObjectId(Car._id),
            }),
          ).toBe(0);
        },
      );

      await t.step(
        "the same VIN again: a new car, no old records",
        async () => {
          // After a finished deletion.
          const Again = await addCar(Mona.token, First.vin);
          expect(Again._id).not.toBe(First._id);
          expect(Again.id).not.toBe(First.id);
          expect(
            await DiagnosticScanModel.collection.countDocuments({
              vehicleKey: { $in: keysOf(Again) },
            }),
          ).toBe(0);

          // During an unfinished one: it is finished first.
          const Old = await addCar(Mona.token, "JTDBR32E720000015");
          await fillRecords(Old, Mona.id);
          await VehicleModel.collection.updateOne(
            { _id: new ObjectId(Old._id) },
            { $set: { deletionStartedAt: new Date() } } as any,
          );
          const Fresh = await addCar(Mona.token, "JTDBR32E720000015");
          expect(Fresh._id).not.toBe(Old._id);
          expect(await recordsOf(Old)).toBe(0);
          expect(
            await DiagnosticScanModel.collection.countDocuments({
              vehicleKey: { $in: keysOf(Fresh) },
            }),
          ).toBe(0);
        },
      );

      await t.step("owned=true: only one's own cars, in pages", async () => {
        const All = await call(
          "GET",
          "/vehicles/?owned=true&limit=100",
          undefined,
          Mona.token,
        );
        expect(All.status).toBe(200);
        const Mine = await VehicleModel.collection.find(
          { account: Mona.id, deletionStartedAt: null } as any,
        ).sort({ createdAt: -1, _id: -1 }).toArray();
        expect(All.data.results.map((item: any) => item._id)).toEqual(
          Mine.map((item: any) => item._id.toHexString()),
        );
        expect(All.data.totalCount).toBe(Mine.length);
        expect(Mine.length).toBeGreaterThan(2);

        const Page = await call(
          "GET",
          "/vehicles/?owned=true&offset=1&limit=1",
          undefined,
          Mona.token,
        );
        expect(Page.data.results.map((item: any) => item._id)).toEqual([
          Mine[1]._id.toHexString(),
        ]);
        expect(Page.data.totalCount).toBe(Mine.length);

        // The boss's fleet cars are not hers to delete, so not listed.
        const Boss2 = await call(
          "GET",
          "/vehicles/?owned=true",
          undefined,
          Other.token,
        );
        expect(
          Boss2.data.results.every((item: any) =>
            item.account === Other.id.toHexString()
          ),
        ).toBe(true);

        expect((await call("GET", "/vehicles/?owned=true")).status).toBe(401);
        configure({ ENFORCE_AUTH: "0" });
        const Anonymous = await call("GET", "/vehicles/?owned=true");
        expect([Anonymous.status, Anonymous.code]).toEqual([
          401,
          "UNAUTHENTICATED",
        ]);
        configure();

        // Without `owned`, an empty search is still refused.
        expect((await call("GET", "/vehicles/", undefined, Mona.token)).status)
          .toBe(400);
      });

      await t.step("with task 5: a deletion frees a place", async () => {
        const Count = await VehicleModel.collection.countDocuments(
          { account: Mona.id, deletionStartedAt: null } as any,
        );
        configure({ VEHICLE_LIMIT_PER_ACCOUNT: String(Count) });
        const Refused = await call("POST", "/vehicles/", {
          vin: "JTDBR32E720000016",
          vehicle_name: "One more",
        }, Mona.token);
        expect([Refused.status, Refused.code]).toEqual([
          403,
          "VEHICLE_LIMIT_REACHED",
        ]);

        const Oldest: any = await VehicleModel.collection.findOne(
          { account: Mona.id, deletionStartedAt: null } as any,
          { sort: { createdAt: 1 } },
        );
        expect(
          (await call(
            "DELETE",
            `/vehicles/${Oldest._id}/`,
            undefined,
            Mona.token,
          )).status,
        ).toBe(204);
        await addCar(Mona.token, "JTDBR32E720000016");
        configure();
      });
    } finally {
      await Server.end();
      await Mongo.stop();
    }
  },
});

// deno-lint-ignore-file no-explicit-any
/** `DELETE auth/me` against the real server and a throwaway replica set. */
import "../index.d.ts";
import { expect } from "expect";
import { MongoClient, ObjectId } from "mongo";
import { Env, Loader, Store } from "@Core/common/mod.ts";
import { createAppServer } from "@Core/server.ts";
import {
  closeAccount,
  eraseAccount,
  finishDeletions,
} from "@Helpers/account-deletion.ts";
import { hashPassword } from "@Helpers/credentials.ts";
import { emailsSettled, setEmailTransport } from "@Helpers/email.ts";
import { AccountModel, RateCounterModel } from "@Models/account.ts";
import {
  AssignmentModel,
  FleetAuditModel,
  FleetVehicleModel,
  MembershipModel,
} from "@Models/fleet.ts";
import { DiagnosticScanModel, SensorReadingModel } from "@Models/health.ts";
import { TripModel } from "@Models/health-extended.ts";
import { AssistantConversationModel } from "@Models/assistant.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { hasMongod, startMongo } from "./fixtures/mongo.ts";

const Password = "Correct-Horse-9!";
const Outbox: Array<{ to: string; subject: string }> = [];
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
  const Json: any = await Answer.json().catch(() => null);
  return {
    status: Answer.status,
    data: Json?.data,
    code: Json?.messages?.[0]?.code,
  };
};

const remove = (token: string, password = Password) =>
  call("DELETE", "/auth/me", { password }, token);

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
  return {
    id: Id,
    token: Login.data.accessToken as string,
    refresh: Login.data.refreshToken as string,
  };
};

const addCar = async (token: string, vin: string) => {
  const Created = await call("POST", "/vehicles/", {
    vin,
    vehicle_name: `Car ${vin.slice(-2)}`,
  }, token);
  expect(Created.status).toBe(201);
  return Created.data as { _id: string; id: string };
};

const addFleet = async (token: string, vin: string) => {
  const Fleet = await call("POST", "/fleets/", {
    name: "Fleet",
    organization: null,
    description: null,
    contactEmail: null,
    contactPhone: "+218910000000",
    businessType: "delivery",
  }, token);
  expect(Fleet.status).toBe(201);
  const Car = await addCar(token, vin);
  const Linked = await call(
    "PUT",
    `/fleets/${Fleet.data.id}/vehicles/${Car._id}`,
    { plate: "5-1", color: null, notes: null },
    token,
  );
  expect(Linked.status).toBe(200);
  return { id: new ObjectId(Fleet.data.id as string), car: Car };
};

Deno.test({
  name: "deleting an account",
  ignore: !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo(undefined, "account_deletion", {
      replicaSet: true,
    });
    Env.configuration = {
      ...Env.getAll(),
      DATABASE_CONNECTION_STRING: Mongo.url,
      JWT_SECRET: "account-deletion-test-secret-0123456789abcdef",
      ENFORCE_AUTH: "1",
      GEMINI_API_KEY: "",
      RATE_LIMITER_ENABLED: "0",
      ROUTE_ENCRYPTION_KEY: btoa("0123456789abcdef0123456789abcdef"),
    };
    setEmailTransport((email) => {
      Outbox.push(email);
      return Promise.resolve();
    });
    await Loader.load({ excludeTypes: ["templates", "models"] });
    const Server = createAppServer();
    const { port } = await Server.start();
    Host = `http://localhost:${port}`;
    const Client = await new MongoClient(Mongo.url).connect();

    /** Collections that still mention any of `needles`. */
    const mentions = async (...needles: string[]) => {
      const Found: string[] = [];
      for (const { name } of await Client.db().listCollections().toArray()) {
        // Ids only; both delete themselves after a while.
        if (["securityEvents", "rateCounters"].includes(name)) continue;
        const Text = JSON.stringify(
          await Client.db().collection(name).find().toArray(),
        );
        if (needles.some((needle) => Text.includes(needle))) Found.push(name);
      }
      return Found;
    };
    const scans = (vehicleKey: string) =>
      DiagnosticScanModel.collection.countDocuments({ vehicleKey });

    try {
      await t.step("needs the password, five attempts", async () => {
        const Ali = await person("ali");
        expect(
          (await call("DELETE", "/auth/me", { password: Password })).status,
        )
          .toBe(401);
        for (let i = 0; i < 5; i++) {
          const Answer = await remove(Ali.token, "Wrong-Horse-9!");
          expect([Answer.status, Answer.code]).toEqual([422, "WRONG_PASSWORD"]);
        }
        expect((await remove(Ali.token)).status).toBe(429);
        expect((await call("GET", "/auth/me", undefined, Ali.token)).status)
          .toBe(200);
      });

      await t.step("erases everything, and nothing of others", async () => {
        const Mona = await person("mona");
        const Other = await person("other");
        const Car = await addCar(Mona.token, "JTDBR32E720000001");
        const Same = await addCar(Other.token, "JTDBR32E720000001");
        const Keys = [`vehicle:${Car._id}`, `vehicle:${Car.id}`];
        const OtherKey = `vehicle:${Same._id}`;
        // The second one is old: it does not name its account.
        await DiagnosticScanModel.collection.insertMany([
          { vehicleKey: Keys[0], scanId: "a", account: Mona.id },
          { vehicleKey: Keys[1], scanId: "b" },
          { vehicleKey: `quarantine:${Keys[0]}`, scanId: "c" },
          { vehicleKey: OtherKey, scanId: "d", account: Other.id },
        ] as any);
        await SensorReadingModel.collection.insertOne(
          { vehicleKey: Keys[0], recordedAt: new Date() } as any,
        );
        await AssistantConversationModel.collection.insertOne(
          { vehicleKey: Keys[0], account: Mona.id, title: "x" } as any,
        );
        expect(await mentions(Mona.id.toHexString())).toContain("vehicles");

        await RateCounterModel.collection.deleteMany({});
        expect((await remove(Mona.token)).status).toBe(200);
        expect(
          await mentions(
            Mona.id.toHexString(),
            "mona@example.test",
            "Name of mona",
            Car._id,
            Car.id,
          ),
        ).toEqual([]);
        expect(await scans(OtherKey)).toBe(1);
        expect(
          await VehicleModel.collection.countDocuments({ account: Other.id }),
        )
          .toBe(1);

        // Every old token is refused, and the name is free again.
        expect((await call("GET", "/auth/me", undefined, Mona.token)).status)
          .toBe(401);
        expect(
          (await call("POST", "/auth/refresh", { refreshToken: Mona.refresh }))
            .code,
        ).toBe("REFRESH_INVALID");
        expect(
          (await call("POST", "/auth/login", {
            username: "mona",
            password: Password,
          })).code,
        ).toBe("INVALID_CREDENTIALS");
        const Again = await person("mona");
        const Fresh = await addCar(Again.token, "JTDBR32E720000001");
        expect(Fresh._id).not.toBe(Car._id);

        await emailsSettled();
        expect(Outbox.map((item) => item.to)).toEqual(["mona@example.test"]);
      });

      let Boss: Awaited<ReturnType<typeof person>>;
      let Fleet: Awaited<ReturnType<typeof addFleet>>;

      await t.step("a fleet owner is refused, nothing changes", async () => {
        Boss = await person("boss");
        Fleet = await addFleet(Boss.token, "JTDBR32E720000002");
        const Answer = await remove(Boss.token);
        expect([Answer.status, Answer.code])
          .toEqual([409, "ACCOUNT_OWNS_FLEET"]);
        expect((await call("GET", "/auth/me", undefined, Boss.token)).status)
          .toBe(200);
      });

      await t.step("a driver: records stay, the name goes", async () => {
        const Driver = await call("POST", `/fleets/${Fleet.id}/members`, {
          displayName: "Driver Omar",
          username: "driver.omar",
          temporaryPassword: "k7qm-4txp-9wzd",
          phone: "+218922222222",
          role: "driver",
          permissions: ["vehicle.view", "trips.record"],
          allVehicles: false,
          vehicleIds: [Fleet.car._id],
        }, Boss.token);
        expect(Driver.status).toBe(201);
        const Account: any = await AccountModel.collection.findOne({
          username: "driver.omar",
        });
        await TripModel.collection.insertOne({
          vehicleKey: `vehicle:${Fleet.car._id}`,
          tripId: "t1",
          account: Boss.id,
          recordedByAccountId: Account._id,
        } as any);
        const Row: any = await AssignmentModel.collection.findOne({
          vehicleId: new ObjectId(Fleet.car._id),
        });
        const Ended = await call(
          "POST",
          `/fleets/${Fleet.id}/assignments/${Row._id}/end`,
          {},
          Boss.token,
        );
        expect(Ended.status).toBe(200);

        // Also with the temporary password still in use.
        const Login = await call("POST", "/auth/login", {
          username: "driver.omar",
          password: "k7qm-4txp-9wzd",
        });
        expect((await remove(Login.data.accessToken, "k7qm-4txp-9wzd")).status)
          .toBe(200);

        expect(
          await mentions(
            Account._id.toHexString(),
            "Driver Omar",
            "driver.omar",
            "+218922222222",
          ),
        ).toEqual([]);
        expect(await TripModel.collection.countDocuments({ tripId: "t1" }))
          .toBe(1);
        expect(
          await AssignmentModel.collection.countDocuments({
            vehicleId: new ObjectId(Fleet.car._id),
            endedAt: null,
          }),
        ).toBe(0);
        const Names = (await FleetAuditModel.collection.find({}).toArray())
          .map((row: any) => row.targetName);
        expect(Names).toContain("Car 02 — عضو سابق");
        for (const path of ["members", "assignments?status=ended", "audit"]) {
          const List = await call(
            "GET",
            `/fleets/${Fleet.id}/${path}`,
            undefined,
            Boss.token,
          );
          expect(List.status).toBe(200);
        }
      });

      await t.step("an open invitation goes with the account", async () => {
        const Invited = await call("POST", `/fleets/${Fleet.id}/members`, {
          displayName: "Invited",
          username: "invited",
          phone: "+218922222222",
          role: "viewer",
          permissions: ["vehicle.view"],
          allVehicles: true,
          vehicleIds: [],
        }, Boss.token);
        expect(Invited.status).toBe(201);
        const { _id }: any = await AccountModel.collection.findOne({
          username: "invited",
        });
        expect(await mentions(_id.toHexString())).toContain(
          "accountInvitations",
        );
        await closeAccount(_id);
        await eraseAccount(_id);
        expect(await mentions(_id.toHexString())).toEqual([]);
      });

      const linkCar = async (owner: ObjectId, vehicleId: string) => {
        await MembershipModel.collection.insertOne({
          fleetId: Fleet.id,
          accountId: owner,
          role: "manager",
          permissions: ["vehicle.view"],
          allVehicles: true,
          vehicleIds: [],
          status: "active",
          assignmentRevision: 0,
        } as any);
        await FleetVehicleModel.collection.insertOne({
          fleetId: Fleet.id,
          vehicleId: new ObjectId(vehicleId),
          operationalStatus: "in_service",
          active: true,
          addedAt: new Date(),
        } as any);
      };

      await t.step("a car in another's fleet goes to its owner", async () => {
        const Huda = await person("huda");
        const Car = await addCar(Huda.token, "JTDBR32E720000003");
        await linkCar(Huda.id, Car._id);
        const Key = `vehicle:${Car._id}`;
        await DiagnosticScanModel.collection.insertOne(
          { vehicleKey: Key, scanId: "h", account: Huda.id } as any,
        );

        expect((await remove(Huda.token)).status).toBe(200);
        const Kept: any = await VehicleModel.collection.findOne({
          _id: new ObjectId(Car._id),
        });
        expect(Kept.account.equals(Boss.id)).toBe(true);
        expect(await scans(Key)).toBe(1);
        expect(await mentions(Huda.id.toHexString())).toEqual([]);
      });

      await t.step("refused when that owner has the same car", async () => {
        const Sara = await person("sara");
        const Car = await addCar(Sara.token, "JTDBR32E720000002");
        await linkCar(Sara.id, Car._id);
        const Answer = await remove(Sara.token);
        expect([Answer.status, Answer.code]).toEqual([409, "VEHICLE_IN_FLEET"]);
        expect((await call("GET", "/auth/me", undefined, Sara.token)).status)
          .toBe(200);
      });

      await t.step("an interrupted deletion is finished later", async () => {
        const Nour = await person("nour");
        const Car = await addCar(Nour.token, "JTDBR32E720000004");
        await DiagnosticScanModel.collection.insertOne(
          { vehicleKey: `vehicle:${Car._id}`, scanId: "n" } as any,
        );
        const Real = SensorReadingModel.collection.deleteMany;
        const Broken = Object.getPrototypeOf(SensorReadingModel.collection);
        Broken.deleteMany = function (this: any, ...args: any[]) {
          if (this.collectionName.startsWith("sensorReading")) {
            throw new Error("connection lost");
          }
          return Real.apply(this, args as any);
        };
        try {
          expect((await remove(Nour.token)).status).toBe(200);
        } finally {
          Broken.deleteMany = Real;
        }
        // Closed at once, although data is left.
        expect((await call("GET", "/auth/me", undefined, Nour.token)).status)
          .toBe(403);
        expect(await mentions(Nour.id.toHexString())).toContain("accounts");

        await finishDeletions();
        expect(await mentions(Nour.id.toHexString())).toContain("accounts");
        await finishDeletions(new Date(Date.now() + 11 * 60 * 1000));
        expect(await mentions(Nour.id.toHexString(), Car._id)).toEqual([]);
      });
    } finally {
      setEmailTransport(null);
      await Client.close();
      await Server.end();
      await Mongo.stop();
    }
  },
});

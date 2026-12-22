// deno-lint-ignore-file no-explicit-any
import { expect } from "expect";
import { ObjectId } from "mongo";
import { Env } from "@Core/common/env.ts";
import { Database } from "@Database";
import { FleetModel } from "@Models/fleet.ts";
import {
  HealthNotificationModel,
  LiveRecordingModel,
} from "@Models/health-extended.ts";
import { RawUploadModel, SensorReadingModel } from "@Models/health.ts";
import { VehicleTelemetryModel } from "@Models/vehicle-telemetry.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { reachedVehicleLimit } from "@Helpers/vehicle-limit.ts";
import { hasMongod, startMongo } from "./fixtures/mongo.ts";

Deno.test({
  name: "vehicle limit and automatic deletion",
  ignore: !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo(undefined, "retention");
    Env.configuration = {
      ...Env.getAll(),
      DATABASE_CONNECTION_STRING: Mongo.url,
    };
    try {
      await Database.connect();
      const Owner = new ObjectId();
      const add = (count: number, from: number) =>
        VehicleModel.collection.insertMany(
          Array.from({ length: count }, (_, i) => ({
            account: Owner,
            vin: `VIN${from + i}`,
          })) as any,
        );

      await t.step("20 vehicles, 500 for the owner of a fleet", async () => {
        await add(19, 0);
        expect(await reachedVehicleLimit(Owner)).toBe(false);
        await add(1, 19);
        expect(await reachedVehicleLimit(Owner)).toBe(true);
        expect(await reachedVehicleLimit(new ObjectId())).toBe(false);
        // TASK-009: a vehicle being deleted frees its place at once.
        await VehicleModel.collection.updateOne(
          { account: Owner, vin: "VIN0" } as any,
          { $set: { deletionStartedAt: new Date() } } as any,
        );
        expect(await reachedVehicleLimit(Owner)).toBe(false);
        await add(1, 20);
        expect(await reachedVehicleLimit(Owner)).toBe(true);

        await FleetModel.collection.insertOne({ ownerAccountId: Owner } as any);
        expect(await reachedVehicleLimit(Owner)).toBe(false);

        // The limits come from the settings (owner decision B).
        const Before = Env.configuration;
        Env.configuration = {
          ...Env.getAll(),
          VEHICLE_LIMIT_PER_ACCOUNT: "25",
          VEHICLE_LIMIT_FLEET_OWNER: "20",
        };
        expect(await reachedVehicleLimit(Owner)).toBe(true);
        expect(await reachedVehicleLimit(new ObjectId())).toBe(false);
        Env.configuration = { ...Env.getAll(), VEHICLE_LIMIT_FLEET_OWNER: "0" };
        expect(await reachedVehicleLimit(Owner)).toBe(true);
        Env.configuration = Before;
      });

      await t.step("the database deletes old records itself", async () => {
        const Expected: Array<[any, string, number]> = [
          [VehicleTelemetryModel, "vehicle_telemetry_ttl", 90],
          [SensorReadingModel, "reading_ttl", 400],
          [RawUploadModel, "raw_upload_ttl", 30],
          [LiveRecordingModel, "live_recording_ttl", 180],
          [HealthNotificationModel, "notification_ttl", 365],
        ];
        for (const [Model, name, days] of Expected) {
          let Found: any;
          for (let i = 0; i < 50 && !Found; i++) {
            Found = (await Model.collection.indexes().catch(() => []))
              .find((index: any) => index.name === name);
            if (!Found) await new Promise((r) => setTimeout(r, 100));
          }
          expect([name, Found?.expireAfterSeconds])
            .toEqual([name, days * 86400]);
        }
      });
    } finally {
      await Database.disconnect();
      await Mongo.stop();
    }
  },
});

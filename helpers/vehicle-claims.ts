// deno-lint-ignore-file no-explicit-any
/**
 * Claiming a vehicle that was stored before accounts existed
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT §23).
 *
 * Its VIN was visible to anyone, so knowing it is weak proof. The new owner
 * gets the same vehicle `_id`, while the older records move to a quarantine
 * key that no route can address. Nothing is deleted: `releaseQuarantine`
 * gives them back after the claim was checked by hand.
 */
import { ObjectId } from "mongo";
import { VehicleModel } from "@Models/vehicle.ts";
import {
  DiagnosticScanModel,
  DtcObservationModel,
  DtcRecordModel,
  HealthAssessmentModel,
  HealthPredictionModel,
  HealthReportModel,
  HealthTombstoneModel,
  MaintenanceRecordModel,
  PredictionFeedbackModel,
  RawUploadModel,
  SensorReadingModel,
  VehicleProfileModel,
} from "@Models/health.ts";
import { DtcAnalysisCacheModel } from "@Models/analyze-dtc.ts";
import {
  ExtendedVehicleModels,
  TripRoutePartModel,
} from "@Models/health-extended.ts";
import { vehicleKeysOf } from "@Helpers/access.ts";

/** Every model whose records belong to one vehicle, by `vehicleKey`. */
export const VehicleScopedModels: any[] = [
  DiagnosticScanModel,
  DtcObservationModel,
  DtcRecordModel,
  SensorReadingModel,
  MaintenanceRecordModel,
  HealthAssessmentModel,
  HealthReportModel,
  RawUploadModel,
  HealthPredictionModel,
  PredictionFeedbackModel,
  HealthTombstoneModel,
  DtcAnalysisCacheModel,
  TripRoutePartModel,
  ...ExtendedVehicleModels,
];

/** A claim interrupted by a restart may be taken over after a minute. */
const StaleClaimMs = 60_000;

export const quarantineKey = (key: string) => `quarantine:${key}`;

const moveKey = async (from: string, to: string, account?: ObjectId) => {
  const Set = { vehicleKey: to, ...(account ? { account } : {}) };
  for (const Model of VehicleScopedModels) {
    await Model.collection.updateMany({ vehicleKey: from }, { $set: Set });
  }
  await VehicleProfileModel.collection.updateOne({ key: from }, {
    $set: { key: to, id: to, ...(account ? { account } : {}) },
  });
};

/**
 * Gives an ownerless vehicle to `owner`. False when someone else was faster.
 * The records move before the owner is set, so there is no moment in which
 * the new owner could read them.
 */
export const claimVehicle = async (vehicle: any, owner: ObjectId) => {
  const Now = new Date();
  const Locked = await VehicleModel.collection.findOneAndUpdate(
    {
      _id: vehicle._id,
      account: null,
      $or: [
        { claimStartedAt: null },
        { claimStartedAt: { $lt: new Date(Now.getTime() - StaleClaimMs) } },
      ],
    } as any,
    { $set: { claimStartedAt: Now } } as any,
  );
  if (!Locked) return false;

  for (const Key of vehicleKeysOf(vehicle)) {
    await moveKey(Key, quarantineKey(Key));
  }

  const Claimed = await VehicleModel.collection.findOneAndUpdate(
    { _id: vehicle._id, account: null, claimStartedAt: Now } as any,
    {
      $set: { account: owner, claimedAt: Now, updatedAt: new Date() },
      $unset: { claimStartedAt: "" },
    } as any,
  );
  return !!Claimed;
};

/**
 * For the operator, after checking the claim by hand. Newer records of the
 * owner stay; an older one with the same unique id stays in quarantine.
 */
export const releaseQuarantine = async (vehicle: any) => {
  let Released = 0;
  let Kept = 0;
  for (const Key of vehicleKeysOf(vehicle)) {
    for (const Model of VehicleScopedModels) {
      const Old = await Model.collection.find({
        vehicleKey: quarantineKey(Key),
      }, { projection: { _id: 1 } }).toArray();
      for (const Item of Old) {
        try {
          await Model.collection.updateOne({ _id: Item._id }, {
            $set: { vehicleKey: Key, account: vehicle.account },
          });
          Released++;
        } catch (error) {
          if ((error as any)?.code !== 11000) throw error;
          Kept++;
        }
      }
    }
  }
  return { released: Released, kept: Kept };
};

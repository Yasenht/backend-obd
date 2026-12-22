import { ObjectId } from "mongo";
import { FleetModel } from "@Models/fleet.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { numberEnv } from "@Helpers/assistant-config.ts";

/**
 * How many vehicles one account may register (TASK-004, owner decision B).
 * Read from the settings, so they can be raised without a code change. A
 * fleet's vehicles belong to its owner, who therefore needs more. 0 stops new
 * registrations.
 */
export const vehicleLimits = () => ({
  perAccount: numberEnv("VEHICLE_LIMIT_PER_ACCOUNT", 20),
  fleetOwner: numberEnv("VEHICLE_LIMIT_FLEET_OWNER", 500),
});

export const reachedVehicleLimit = async (owner: ObjectId) => {
  const Limits = vehicleLimits();
  // A vehicle being deleted no longer counts (TASK-009).
  const Count = await VehicleModel.countDocuments(
    { account: owner, deletionStartedAt: null } as never,
  );
  if (Count < Math.min(Limits.perAccount, Limits.fleetOwner)) return false;
  const OwnsFleet = await FleetModel.collection.findOne({
    ownerAccountId: owner,
  });
  return Count >= (OwnsFleet ? Limits.fleetOwner : Limits.perAccount);
};

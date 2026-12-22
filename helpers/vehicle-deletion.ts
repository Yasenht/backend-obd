// deno-lint-ignore-file no-explicit-any
/**
 * Deleting one vehicle for good (TASK-009). See `account-deletion.ts` for
 * accounts, whose `eraseVehicle` does the erasing.
 *
 * `closeVehicle` is quick and atomic: from then on every route treats the
 * vehicle as gone (`locateVehicle`). Erasing may be repeated after an
 * interruption; the vehicle document goes last, so an unfinished deletion is
 * always found again.
 */
import { ObjectId } from "mongo";
import { FleetVehicleModel } from "@Models/fleet.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { eraseVehicle, logEraseFailure } from "@Helpers/account-deletion.ts";
import { problem } from "@Helpers/envelope.ts";
import { inTransaction } from "@Helpers/transactions.ts";

/** A deletion older than this was interrupted. */
const InterruptedMs = 10 * 60 * 1000;

/**
 * Hides the vehicle at once, unless a fleet uses it. Adding the vehicle to a
 * fleet writes the vehicle document in its own transaction, so the two cannot
 * both succeed.
 */
const closeVehicle = (vehicleId: ObjectId) =>
  inTransaction(async (session) => {
    const Link = await FleetVehicleModel.collection.findOne(
      { vehicleId, active: true } as any,
      { session, projection: { _id: 1 } },
    );
    if (Link) throw problem(409, "VEHICLE_IN_FLEET");
    const { matchedCount } = await VehicleModel.collection.updateOne(
      { _id: vehicleId, deletionStartedAt: null } as any,
      { $set: { deletionStartedAt: new Date() } } as any,
      { session },
    );
    // Deleted meanwhile by a parallel request.
    if (!matchedCount) throw problem(404, "VEHICLE_NOT_FOUND");
  });

/** Answered as done even if erasing stops: the periodic job finishes it. */
export const deleteVehicle = async (vehicle: any) => {
  await closeVehicle(vehicle._id);
  try {
    await eraseVehicle(vehicle);
  } catch (error) {
    logEraseFailure(error);
  }
};

/** For the periodic job: finishes deletions a restart interrupted. */
export const finishVehicleDeletions = async (now = new Date()) => {
  const Pending: any[] = await VehicleModel.collection.find(
    {
      deletionStartedAt: { $lt: new Date(now.getTime() - InterruptedMs) },
    } as any,
  ).limit(20).toArray();
  for (const Vehicle of Pending) {
    try {
      await eraseVehicle(Vehicle);
    } catch (error) {
      logEraseFailure(error);
    }
  }
};

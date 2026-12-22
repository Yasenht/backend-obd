// deno-lint-ignore-file no-explicit-any
/**
 * Deleting an account and its data for good.
 *
 * `closeAccount` is quick and atomic: nobody is signed in afterwards.
 * `eraseAccount` removes the data and may be repeated after an interruption;
 * the account document goes last, so an unfinished deletion is always found.
 */
import { ObjectId } from "mongo";
import {
  AccountModel,
  ChallengeModel,
  InvitationModel,
  RefreshTokenModel,
  ResetTokenModel,
  SessionModel,
} from "@Models/account.ts";
import {
  AlertStateModel,
  AssignmentModel,
  FleetAuditModel,
  FleetIdempotencyModel,
  FleetModel,
  FleetVehicleModel,
  MembershipModel,
} from "@Models/fleet.ts";
import { FleetLocationModel, FleetSnapshotModel } from "@Models/fleet-live.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { VehicleTelemetryModel } from "@Models/vehicle-telemetry.ts";
import { NotificationPreferencesModel } from "@Models/vehicle-monitoring.ts";
import { DiagnosticScanModel, VehicleProfileModel } from "@Models/health.ts";
import { TripModel } from "@Models/health-extended.ts";
import { AssistantVehicleModels } from "@Models/assistant.ts";
import { AnalyzeDtcModel } from "@Models/analyze-dtc.ts";
import { AnalyzeObdModel } from "@Models/AnalyzeObd.ts";
import { SendcoomendModel } from "@Models/sendcoomend.ts";
import { vehicleKeysOf } from "@Helpers/access.ts";
import { revokeSessions } from "@Helpers/auth.ts";
import { problem } from "@Helpers/envelope.ts";
import { endAssignments } from "@Helpers/fleet-service.ts";
import { inTransaction } from "@Helpers/transactions.ts";
import { quarantineKey, VehicleScopedModels } from "@Helpers/vehicle-claims.ts";

const FormerMember = "عضو سابق";

/** A deletion older than this was interrupted. */
const InterruptedMs = 10 * 60 * 1000;

/** The owner of the fleet a vehicle is in now, or null. */
const fleetOwnerOf = async (vehicleId: ObjectId, session?: any) => {
  const Link: any = await FleetVehicleModel.collection.findOne(
    { vehicleId, active: true } as any,
    { session },
  );
  const Fleet: any = Link &&
    await FleetModel.collection.findOne({ _id: Link.fleetId }, { session });
  return (Fleet?.ownerAccountId ?? null) as ObjectId | null;
};

/** The fleet owner cannot receive a car they have registered themselves. */
const assertCanHandOver = async (accountId: ObjectId, session: any) => {
  const Vehicles: any[] = await VehicleModel.collection.find(
    { account: accountId } as any,
    { session },
  ).toArray();
  for (const Vehicle of Vehicles) {
    const Owner = await fleetOwnerOf(Vehicle._id, session);
    if (!Owner) continue;
    const Same = { account: Owner, vin: Vehicle.vin } as any;
    if (
      await VehicleModel.collection.findOne(Same, { session }) ||
      await VehicleProfileModel.collection.findOne(Same, { session })
    ) throw problem(409, "VEHICLE_IN_FLEET");
  }
};

/** Takes one member out of a fleet. The fleet's log keeps no name. */
const removeMembership = async (
  member: any,
  accountId: ObjectId,
  session: any,
) => {
  const Ended = await endAssignments(
    { memberId: member._id },
    accountId,
    session,
  );
  // The last position of a car this person was driving.
  await FleetLocationModel.collection.deleteMany(
    { vehicleId: { $in: Ended.map((item) => item.vehicleId) } } as any,
    { session },
  );

  const MemberId = member._id.toHexString();
  const Assignments = await AssignmentModel.collection.find(
    { memberId: member._id } as any,
    { session, projection: { _id: 1 } },
  ).toArray();
  await FleetAuditModel.collection.updateMany(
    { fleetId: member.fleetId, targetId: MemberId } as any,
    { $set: { targetName: FormerMember } } as any,
    { session },
  );
  // Stored as "<vehicle> — <person>".
  await FleetAuditModel.collection.updateMany(
    {
      fleetId: member.fleetId,
      targetId: { $in: Assignments.map((item) => item._id.toHexString()) },
      targetName: { $type: "string" },
    } as any,
    [{
      $set: {
        targetName: {
          $concat: [
            { $arrayElemAt: [{ $split: ["$targetName", " — "] }, 0] },
            ` — ${FormerMember}`,
          ],
        },
      },
    }] as any,
    { session },
  );
  // Stored answers of "add member" hold the email address and the phone.
  await FleetIdempotencyModel.collection.deleteMany(
    { "data.memberId": MemberId } as any,
    { session },
  );
};

/** Ends every sign-in and membership at once. */
export const closeAccount = (accountId: ObjectId) =>
  inTransaction(async (session) => {
    if (
      await FleetModel.collection.findOne(
        { ownerAccountId: accountId } as any,
        { session, projection: { _id: 1 } },
      )
    ) throw problem(409, "ACCOUNT_OWNS_FLEET");
    await assertCanHandOver(accountId, session);

    const Now = new Date();
    await AccountModel.collection.updateOne({ _id: accountId }, {
      $set: { status: "disabled", deletionStartedAt: Now, updatedAt: Now },
    } as any, { session });
    await revokeSessions({ accountId }, "account_deleted", session);

    const Members: any[] = await MembershipModel.collection.find(
      { accountId } as any,
      { session },
    ).toArray();
    for (const Member of Members) {
      await removeMembership(Member, accountId, session);
    }
    await MembershipModel.collection.deleteMany(
      { accountId } as any,
      { session },
    );
  });

/** Everything stored under one vehicle key, and the older quarantined part. */
const eraseKey = async (key: string) => {
  for (const Key of [key, quarantineKey(key)]) {
    for (const Model of VehicleScopedModels) {
      await Model.collection.deleteMany({ vehicleKey: Key });
    }
    await VehicleProfileModel.collection.deleteOne({ key: Key } as any);
  }
  // Members' own preferences are stored under `<key>#<account>`.
  await NotificationPreferencesModel.collection.deleteMany({
    vehicleKey: { $gte: `${key}#`, $lt: `${key}$` },
  } as any);
};

/** Removes one vehicle and every record of it. Safe to repeat. */
export const eraseVehicle = async (vehicle: any) => {
  for (const Key of vehicleKeysOf(vehicle)) await eraseKey(Key);
  await VehicleTelemetryModel.collection.deleteMany(
    { vehicle: vehicle._id } as any,
  );
  for (const Model of [FleetSnapshotModel, FleetLocationModel] as any[]) {
    await Model.collection.deleteMany({ vehicleId: vehicle._id });
  }
  // Last: after an interruption the next run finds the vehicle again.
  await VehicleModel.collection.deleteOne({ _id: vehicle._id });
};

/** A car in someone else's fleet stays there, with its records. */
const handOver = async (vehicle: any, owner: ObjectId) => {
  const Set = { $set: { account: owner } } as any;
  for (const Key of vehicleKeysOf(vehicle)) {
    for (const Model of VehicleScopedModels) {
      await Model.collection.updateMany(
        { vehicleKey: Key, account: vehicle.account },
        Set,
      );
    }
    await VehicleProfileModel.collection.updateOne({ key: Key } as any, Set);
  }
  await VehicleModel.collection.updateOne(
    { _id: vehicle._id },
    { $set: { account: owner, updatedAt: new Date() } } as any,
  );
};

/** Safe to repeat. */
export const eraseAccount = async (accountId: ObjectId) => {
  // Before the vehicles, so that no conversation is handed over with one.
  for (const Model of AssistantVehicleModels as any[]) {
    await Model.collection.deleteMany({ account: accountId });
  }
  await NotificationPreferencesModel.collection.deleteMany({
    vehicleKey: { $regex: `#${accountId.toHexString()}$` },
  } as any);

  const Vehicles: any[] = await VehicleModel.collection.find(
    { account: accountId } as any,
  ).toArray();
  for (const Vehicle of Vehicles) {
    const Owner = await fleetOwnerOf(Vehicle._id);
    if (Owner) await handOver(Vehicle, Owner);
    else await eraseVehicle(Vehicle);
  }

  // Profiles and records from before the vehicle was registered.
  const Profiles: any[] = await VehicleProfileModel.collection.find(
    { account: accountId } as any,
  ).toArray();
  for (const Profile of Profiles) await eraseKey(Profile.key);
  for (const Model of VehicleScopedModels) {
    await Model.collection.deleteMany({ account: accountId });
  }

  for (
    const Model of [AnalyzeDtcModel, AnalyzeObdModel, SendcoomendModel] as any[]
  ) {
    await Model.collection.deleteMany({
      $or: [{ account: accountId }, { createdBy: accountId }],
    });
  }

  // Records of other people's vehicles stay, without this person.
  for (const Model of [TripModel, DiagnosticScanModel] as any[]) {
    await Model.collection.updateMany(
      { recordedByAccountId: accountId },
      { $unset: { recordedByAccountId: "" } },
    );
  }
  await FleetAuditModel.collection.updateMany(
    { actorAccountId: accountId } as any,
    {
      $set: { actorAccountId: null, actorName: FormerMember, sessionId: null },
    } as any,
  );
  for (const Field of ["createdBy", "endedBy"]) {
    await AssignmentModel.collection.updateMany(
      { [Field]: accountId } as any,
      { $set: { [Field]: null } } as any,
    );
  }

  await AlertStateModel.collection.deleteMany({ accountId } as any);
  const Sessions = await SessionModel.collection.distinct(
    "_id",
    { accountId } as any,
  );
  await RefreshTokenModel.collection.deleteMany(
    { sessionId: { $in: Sessions } } as any,
  );
  for (
    const Model of [
      ChallengeModel,
      InvitationModel,
      ResetTokenModel,
      SessionModel,
    ] as any[]
  ) {
    await Model.collection.deleteMany({ accountId });
  }
  await AccountModel.collection.deleteOne({ _id: accountId });
};

/** The kind of failure only: messages may hold data. */
export const logEraseFailure = (error: unknown) =>
  console.error(JSON.stringify({
    event: "account.erase_incomplete",
    error: (error as any)?.codeName ?? (error as Error)?.name,
  }));

/** For the periodic job: finishes deletions a restart interrupted. */
export const finishDeletions = async (now = new Date()) => {
  const Pending = await AccountModel.collection.find(
    {
      deletionStartedAt: { $lt: new Date(now.getTime() - InterruptedMs) },
    } as any,
    { projection: { _id: 1 } },
  ).limit(20).toArray();
  for (const { _id } of Pending) {
    try {
      await eraseAccount(_id as ObjectId);
    } catch (error) {
      logEraseFailure(error);
    }
  }
};

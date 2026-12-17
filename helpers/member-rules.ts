// deno-lint-ignore-file no-explicit-any
/**
 * What a fleet member may see or change on routes shared with personal
 * vehicles (AUTHENTICATION_AND_FLEET_MANAGEMENT §4.2, §10.5, §10.9, §10.10).
 * A vehicle owner, and an anonymous caller of an ownerless vehicle, pass all.
 */
import { ObjectId } from "mongo";
import { RawResponse } from "@Core/common/mod.ts";
import { can, type VehicleGrant } from "@Helpers/access.ts";
import { callerOf, grantOf } from "@Helpers/access-guard.ts";
import { problem, problemBody } from "@Helpers/envelope.ts";
import { wasAssigned } from "@Helpers/fleet-access.ts";
import type { Permission } from "@Helpers/permissions.ts";

const refuse = (ctx: any, status: number, code: string): never => {
  throw RawResponse.statusCode(status).body(
    problemBody(ctx, problem(status, code)),
    "application/json",
  );
};

export const isFull = (ctx: any) => grantOf(ctx)?.full ?? true;

export const may = (ctx: any, permission: Permission) => {
  const Grant = grantOf(ctx);
  return !Grant || can(Grant, permission);
};

export const requirePermission = (ctx: any, permission: Permission) => {
  if (!may(ctx, permission)) refuse(ctx, 403, "FORBIDDEN");
};

/** §10.10: only an upload after the assignment ended; answers carry no data. */
export const isLateUpload = (ctx: any) => !!grantOf(ctx)?.late;

/** A late record must have been made while the driver had the vehicle. */
export const assertRecordedInTime = (ctx: any, at: Date) => {
  const Late = grantOf(ctx)?.late;
  if (Late && !Late.some((item) => at >= item.from && at <= item.to)) {
    refuse(ctx, 404, "VEHICLE_NOT_FOUND");
  }
};

const callerId = (ctx: any): ObjectId | null =>
  callerOf(ctx)?.account._id ?? null;

/** Was this record made by the caller? */
export const isOwnRecord = (ctx: any, record: any) => {
  const Id = callerId(ctx);
  return !!Id && !!record?.recordedByAccountId?.equals?.(Id);
};

export const refuseForeignRecord = (ctx: any) => refuse(ctx, 403, "FORBIDDEN");

/**
 * §10.9: who recorded a trip. The driver is named only when the trip came
 * from that driver's own session and began inside one of their assignments;
 * otherwise it stays unknown and is never guessed.
 */
export const recordedBy = async (ctx: any, startedAt: Date) => {
  const Id = callerId(ctx);
  if (!Id) return {};
  const Grant = grantOf(ctx)!;
  const Driver = Grant.role === "driver" && Grant.memberId && Grant.vehicle &&
    await wasAssigned(Grant.memberId, Grant.vehicle._id, startedAt);
  return {
    recordedByAccountId: Id,
    driverMemberId: Driver ? Grant.memberId : null,
  };
};

/** Sees trips of other people, from when the vehicle joined the fleet. */
const seesOthersTrips = (grant: VehicleGrant) =>
  grant.role !== "driver" && can(grant, "health.history");

/** Filter for the trips the caller may list; `{}` for the owner. */
export const tripScope = (ctx: any): Record<string, unknown> => {
  const Grant = grantOf(ctx);
  if (!Grant || Grant.full) return {};
  const Own = { recordedByAccountId: callerId(ctx) };
  return seesOthersTrips(Grant)
    ? { $or: [Own, { startedAt: { $gte: Grant.joinedAt ?? new Date() } }] }
    : Own;
};

export const seesTrip = (ctx: any, trip: any) => {
  const Grant = grantOf(ctx);
  if (!Grant || Grant.full || isOwnRecord(ctx, trip)) return true;
  return seesOthersTrips(Grant) && !!Grant.joinedAt &&
    new Date(trip.startedAt) >= Grant.joinedAt;
};

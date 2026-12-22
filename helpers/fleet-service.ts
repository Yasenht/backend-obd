// deno-lint-ignore-file no-explicit-any
/**
 * Shared rules of the fleet routes: audit, idempotency, and who may give what
 * to whom (AUTHENTICATION_AND_FLEET_MANAGEMENT §3.6, §10.6, §10.8, §17).
 */
import { ObjectId } from "mongo";
import {
  AssignmentModel,
  type AuditAction,
  FleetAuditModel,
  FleetIdempotencyModel,
  FleetVehicleModel,
  MembershipModel,
} from "@Models/fleet.ts";
import { isDuplicateKeyError } from "@Helpers/health.ts";
import { stableStringify } from "@Helpers/health-api.ts";
import { hmacHex } from "@Helpers/server-keys.ts";
import { ok, problem } from "@Helpers/envelope.ts";
import type { SignedIn } from "@Helpers/auth.ts";
import {
  activeAt,
  type FleetContext,
  reachableLinks,
} from "@Helpers/fleet-access.ts";
import {
  type FleetRole,
  isPermission,
  type Permission,
  Permissions,
  RoleCeilings,
} from "@Helpers/permissions.ts";
import { toObjectId } from "@Helpers/fleet-status.ts";

const DayMs = 24 * 60 * 60 * 1000;

/** Fleet actions are kept 12 months (§17.3). */
const AuditKeepMs = 365 * DayMs;
const IdempotencyKeepMs = DayMs;
const StalePendingMs = 60_000;

/* Audit (§17) -------------------------------------------------------------- */

export interface AuditEntry {
  action: AuditAction;
  result?: "success" | "denied" | "failed";
  targetType?: string;
  targetId?: ObjectId | string | null;
  targetName?: string | null;
  /** Codes and ids only: never passwords, tokens, VINs or coordinates. */
  changes?: Record<string, unknown> | null;
}

const nameOf = (account: any) =>
  (account?.displayName || account?.username || null) as string | null;

/** Written in the same transaction as the change it describes. */
export const writeAudit = async (
  ctx: any,
  fleetId: ObjectId,
  caller: SignedIn,
  entry: AuditEntry,
  session?: any,
) => {
  const Now = new Date();
  await FleetAuditModel.collection.insertOne({
    fleetId,
    at: Now,
    action: entry.action,
    result: entry.result ?? "success",
    actorAccountId: caller.account._id,
    actorName: nameOf(caller.account),
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ? String(entry.targetId) : null,
    targetName: entry.targetName?.slice(0, 200) ?? null,
    changes: entry.changes ?? null,
    sessionId: caller.session._id,
    requestId: ctx?.router?.state?._requestId ?? ctx?.state?._requestId ?? null,
    purgeAt: new Date(Now.getTime() + AuditKeepMs),
    createdAt: Now,
    updatedAt: Now,
  } as any, { session });
};

/* Idempotency (§3.6) ------------------------------------------------------- */

/**
 * Runs `work` once per `Idempotency-Key`. Only an HMAC of the body is stored:
 * a new member's body contains a temporary password.
 */
export const onceOnly = async (
  ctx: any,
  caller: SignedIn,
  route: string,
  body: unknown,
  work: () => Promise<{ status: number; data: unknown }>,
  /** Adds what must not be stored, to the first answer and to a repeat. */
  finish: (data: any) => Promise<unknown> = (data) => Promise.resolve(data),
) => {
  const Header = ctx.router.request.headers.get("idempotency-key")?.trim();
  if (!Header) {
    const Result = await work();
    return ok(await finish(Result.data), Result.status);
  }
  if (Header.length > 200) throw problem(400, "INVALID_REQUEST");

  const Key = await hmacHex(
    "idempotency",
    `${caller.account._id}|${route}|${Header}`,
  );
  const BodyHmac = await hmacHex("idempotency", stableStringify(body));
  const Records = FleetIdempotencyModel.collection;
  const Now = new Date();

  // Expired or abandoned entries do not block; the TTL index is slower.
  await Records.deleteOne({
    key: Key,
    $or: [
      { expiresAt: { $lte: Now } },
      {
        state: "pending",
        createdAt: { $lt: new Date(Now.getTime() - StalePendingMs) },
      },
    ],
  } as any);

  try {
    await Records.insertOne({
      key: Key,
      bodyHmac: BodyHmac,
      state: "pending",
      status: 0,
      expiresAt: new Date(Now.getTime() + IdempotencyKeepMs),
      createdAt: Now,
      updatedAt: Now,
    } as any);
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;

    const Found: any = await Records.findOne({ key: Key });
    if (Found && Found.bodyHmac !== BodyHmac) {
      throw problem(409, "IDEMPOTENCY_KEY_REUSED");
    }
    if (Found?.state === "completed") {
      return ok(await finish(Found.data), Found.status);
    }
    // The app repeats a 503, not a 409.
    throw problem(503, "SERVICE_UNAVAILABLE", { retryAfter: 2 });
  }

  let Result;
  try {
    Result = await work();
  } catch (error) {
    await Records.deleteOne({ key: Key });
    throw error;
  }
  await Records.updateOne({ key: Key }, {
    $set: {
      state: "completed",
      status: Result.status,
      data: Result.data,
      updatedAt: new Date(),
    },
  } as any);
  return ok(await finish(Result.data), Result.status);
};

/* Requested access of a member (§10.2, §10.8) ------------------------------ */

export interface WantedAccess {
  role: Exclude<FleetRole, "owner">;
  permissions: Permission[];
  allVehicles: boolean;
  vehicleIds: ObjectId[];
}

const MaxVehicleIds = 200;

/** Types and role rules that do not depend on the caller. */
export const readWantedAccess = (
  body: Record<string, unknown>,
): WantedAccess => {
  const { role, permissions, allVehicles, vehicleIds } = body;

  if (typeof role !== "string" || typeof allVehicles !== "boolean") {
    throw problem(400, "INVALID_REQUEST");
  }
  if (
    !Array.isArray(permissions) ||
    permissions.some((item) => typeof item !== "string")
  ) throw problem(400, "INVALID_REQUEST");

  const Ids = vehicleIds ?? [];
  if (!Array.isArray(Ids) || Ids.some((item) => typeof item !== "string")) {
    throw problem(400, "INVALID_REQUEST");
  }

  // The owner role cannot be given through the API (§10.1).
  if (role === "owner") throw problem(403, "FORBIDDEN");
  if (!["manager", "driver", "viewer"].includes(role)) {
    throw problem(422, "INVALID_REQUEST");
  }
  const Role = role as WantedAccess["role"];

  const Codes = Array.from(new Set(permissions as string[]));
  if (
    Codes.some((code) => !isPermission(code) || !RoleCeilings[Role].has(code))
  ) throw problem(422, "INVALID_PERMISSIONS");

  if (Role === "driver" && allVehicles) {
    throw problem(422, "DRIVER_NEEDS_VEHICLES");
  }
  if (Ids.length > MaxVehicleIds) throw problem(422, "INVALID_REQUEST");

  return {
    role: Role,
    permissions: Permissions.filter((code) => Codes.includes(code)),
    allVehicles,
    // A list next to "all vehicles" has no meaning.
    vehicleIds: allVehicles
      ? []
      : Array.from(new Set(Ids as string[])).map((id) => {
        const Id = toObjectId(id);
        if (!Id) throw problem(404, "VEHICLE_NOT_FOUND");
        return Id;
      }),
  };
};

/** Owners manage everyone else; managers only drivers and viewers (§10.1). */
export const assertMayManage = (
  context: FleetContext,
  target: { _id: ObjectId; role: FleetRole } | null,
  newRole?: FleetRole,
) => {
  if (target?._id.equals(context.membership._id)) {
    throw problem(403, "FORBIDDEN");
  }
  if (target?.role === "owner") throw problem(403, "FORBIDDEN");
  if (
    !context.isOwner && (target?.role === "manager" || newRole === "manager")
  ) throw problem(403, "FORBIDDEN");
};

/**
 * Nobody gives more than they hold. Only additions are compared: a permission
 * or vehicle the member already has may stay (§10.8).
 */
export const assertMayGrant = async (
  context: FleetContext,
  wanted: WantedAccess,
  current: { permissions: readonly string[]; allVehicles: boolean },
  currentVehicleIds: ObjectId[],
) => {
  const Added = wanted.permissions.filter((code) =>
    !current.permissions.includes(code) && !context.permissions.has(code)
  );
  if (Added.length) throw problem(403, "PERMISSION_EXCEEDS_OWN");

  if (
    wanted.allVehicles && !current.allVehicles &&
    !(context.isOwner || context.membership.allVehicles)
  ) throw problem(403, "PERMISSION_EXCEEDS_OWN");

  const Reachable = new Set(
    (await reachableLinks(context)).map((link) => link.vehicleId.toHexString()),
  );
  const Has = new Set(currentVehicleIds.map((id) => id.toHexString()));
  for (const Id of wanted.vehicleIds) {
    const Hex = Id.toHexString();
    if (!Reachable.has(Hex) && !Has.has(Hex)) {
      throw problem(404, "VEHICLE_NOT_FOUND");
    }
  }
  return Reachable;
};

/* Assignments (§10.6) ------------------------------------------------------ */

/**
 * Makes two changes to one driver's assignments wait for each other, so that
 * parallel requests cannot both pass the overlap check.
 */
export const lockAssignments = (memberId: ObjectId, session: any) =>
  MembershipModel.collection.updateOne(
    { _id: memberId },
    { $inc: { assignmentRevision: 1 }, $set: { updatedAt: new Date() } } as any,
    { session },
  );

export const overlappingAssignment = (
  memberId: ObjectId,
  vehicleId: ObjectId,
  startsAt: Date,
  endsAt: Date | null,
  session: any,
) =>
  AssignmentModel.collection.findOne({
    memberId,
    vehicleId,
    endedAt: null,
    ...(endsAt ? { startsAt: { $lt: endsAt } } : {}),
    $or: [{ endsAt: null }, { endsAt: { $gt: startsAt } }],
  } as any, { session, sort: { startsAt: 1 } });

export const insertAssignment = async (
  value: {
    fleetId: ObjectId;
    vehicleId: ObjectId;
    memberId: ObjectId;
    startsAt: Date;
    endsAt: Date | null;
    createdBy: ObjectId;
  },
  session: any,
) => {
  const Now = new Date();
  const Created = {
    _id: new ObjectId(),
    ...value,
    endedAt: null,
    endedBy: null,
    createdAt: Now,
    updatedAt: Now,
  };
  await AssignmentModel.collection.insertOne(Created as any, { session });
  return Created;
};

/** Ends assignments now; returns the ones that were open. */
export const endAssignments = async (
  filter: Record<string, unknown>,
  endedBy: ObjectId,
  session: any,
): Promise<any[]> => {
  const Now = new Date();
  const Open = await AssignmentModel.collection.find({
    ...filter,
    endedAt: null,
    // One that already ran out keeps its planned end.
    $or: [{ endsAt: null }, { endsAt: { $gt: Now } }],
  } as any, { session }).toArray();
  if (Open.length) {
    await AssignmentModel.collection.updateMany(
      { _id: { $in: Open.map((item) => item._id) }, endedAt: null } as any,
      { $set: { endedAt: Now, endedBy, updatedAt: Now } } as any,
      { session },
    );
  }
  return Open;
};

/** Vehicle ids a member has now: assignments for drivers, else the list. */
export const memberVehicleIds = async (
  members: any[],
): Promise<Map<string, ObjectId[]>> => {
  const Out = new Map<string, ObjectId[]>();
  const Drivers = members.filter((member) => member.role === "driver");
  for (const Member of members) {
    Out.set(
      Member._id.toHexString(),
      Member.role === "driver" ? [] : Member.vehicleIds ?? [],
    );
  }

  if (Drivers.length) {
    const Rows: any[] = await AssignmentModel.collection.find({
      memberId: { $in: Drivers.map((member) => member._id) },
      ...activeAt(new Date()),
    } as any).toArray();
    for (const Row of Rows) {
      const Ids = Out.get(Row.memberId.toHexString())!;
      if (!Ids.some((id) => id.equals(Row.vehicleId))) Ids.push(Row.vehicleId);
    }
  }
  return Out;
};

/** The active link of a vehicle in this fleet, if the caller reaches it. */
export const findLink = async (context: FleetContext, rawId: unknown) => {
  const Id = toObjectId(rawId);
  const Link = Id &&
    (await reachableLinks(context)).find((link) => link.vehicleId.equals(Id));
  if (!Link) throw problem(404, "VEHICLE_NOT_FOUND");
  return Link;
};

export const wasEverInFleet = (fleetId: ObjectId, vehicleId: ObjectId) =>
  FleetVehicleModel.collection.findOne({ fleetId, vehicleId });

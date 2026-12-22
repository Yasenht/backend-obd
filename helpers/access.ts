// deno-lint-ignore-file no-explicit-any
/**
 * Who may do what on a vehicle
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT §3.5, §10.4–§10.10).
 *
 * One decision, used by every route through `guard()` (access-guard.ts). An
 * unknown vehicle and one the caller cannot reach answer the same 404; a
 * missing permission on a reachable vehicle answers 403.
 */
import { ObjectId } from "mongo";
import { registeredVehicleFilter, VehicleModel } from "@Models/vehicle.ts";
import { VehicleProfileModel } from "@Models/health.ts";
import { normalizeVehicleKey } from "@Helpers/health.ts";
import { problem } from "@Helpers/envelope.ts";
import type { SignedIn } from "@Helpers/auth.ts";
import type { FleetRole, Permission } from "@Helpers/permissions.ts";
import {
  lateUploadWindows,
  reachThroughFleet,
  type TimeWindow,
} from "@Helpers/fleet-access.ts";

/** A permission, any or all of several, or the owner only. */
export type Need =
  | Permission
  | "owner"
  | { any: Permission[] }
  | { all: Permission[] };

/** Do these permissions meet the need? "owner" is never met by permissions. */
export const meets = (permissions: ReadonlySet<string>, need: Need) => {
  if (need === "owner") return false;
  if (typeof need === "string") return permissions.has(need);
  return "any" in need
    ? need.any.some((code) => permissions.has(code))
    : need.all.every((code) => permissions.has(code));
};

export interface VehicleGrant {
  /** The key health records are stored under, as the caller addressed it. */
  key: string;
  /** The registered vehicle, or null for a health profile without one. */
  vehicle: any | null;
  /** Null: nobody owns it; reachable only without a token. */
  ownerId: ObjectId | null;
  caller: SignedIn | null;
  /** The vehicle owner, or an anonymous caller of an ownerless vehicle. */
  full: boolean;
  role: FleetRole | null;
  permissions: ReadonlySet<string>;
  fleetId: ObjectId | null;
  memberId: ObjectId | null;
  /** When the vehicle joined the fleet: earlier trips stay private (§10.5). */
  joinedAt: Date | null;
  /** Set when only records of these periods may be uploaded (§10.10). */
  late: TimeWindow[] | null;
}

const NoPermissions: ReadonlySet<string> = new Set();

export const can = (grant: VehicleGrant, permission: Permission) =>
  grant.full || grant.permissions.has(permission);

export const satisfies = (grant: VehicleGrant, need: Need) =>
  grant.full || meets(grant.permissions, need);

/**
 * Both ids of one car, `vehicle:<_id>` and `vehicle:veh_…`, lead to the same
 * vehicle and therefore to the same decision.
 */
export const locateVehicle = async (rawId: string) => {
  const Key = await normalizeVehicleKey(rawId);
  if (!Key) return null;

  const Vehicle: any = Key.startsWith("vehicle:")
    ? await VehicleModel.findOne(registeredVehicleFilter(Key.slice(8)))
    : null;
  // Being deleted (TASK-009): gone for every route. The profile may still
  // exist and must not give access again.
  if (Vehicle?.deletionStartedAt) return null;
  const Profile: any = await VehicleProfileModel.findOne({ key: Key });

  // A registered vehicle decides alone; a profile only when there is none.
  const Owner = Vehicle ? Vehicle.account : Profile?.account;
  return {
    key: Key,
    vehicle: Vehicle,
    ownerId: (Owner as ObjectId | undefined) ?? null,
  };
};

/** Storage keys of a registered vehicle, for queries over all its records. */
export const vehicleKeysOf = (vehicle: { _id: ObjectId; id?: string }) => [
  `vehicle:${vehicle._id.toHexString()}`,
  ...(vehicle.id ? [`vehicle:${vehicle.id}`] : []),
];

/**
 * Decides whether `caller` reaches the vehicle, without a permission check.
 * Null means "answer 404". `late` also accepts a driver whose assignment
 * ended within the last 7 days, for uploads only.
 */
export const reachVehicle = async (
  caller: SignedIn | null,
  rawId: string,
  options: { late?: boolean } = {},
): Promise<VehicleGrant | null> => {
  const Located = await locateVehicle(rawId);
  if (!Located) return null;

  const Base = {
    ...Located,
    caller,
    full: false,
    role: null,
    permissions: NoPermissions,
    fleetId: null,
    memberId: null,
    joinedAt: null,
    late: null,
  };

  // Without a token: only ownerless vehicles (owner decision F5). With one:
  // ownerless vehicles are invisible until the caller registers them (§23).
  if (!caller) return Located.ownerId ? null : { ...Base, full: true };
  if (!Located.ownerId) return null;
  if (Located.ownerId.equals(caller.account._id)) {
    return { ...Base, full: true };
  }
  if (!Located.vehicle) return null;

  const Reach = await reachThroughFleet(caller, Located.vehicle._id);
  if (Reach) {
    return {
      ...Base,
      role: Reach.context.role,
      permissions: Reach.context.permissions,
      fleetId: Reach.context.fleet._id,
      memberId: Reach.context.membership._id,
      joinedAt: Reach.link.addedAt,
    };
  }

  const Late = options.late
    ? await lateUploadWindows(caller, Located.vehicle._id)
    : null;
  return Late && {
    ...Base,
    role: "driver",
    permissions: Late.permissions,
    fleetId: Late.member.fleetId,
    memberId: Late.member._id,
    late: Late.windows,
  };
};

export const requireVehicle = async (
  caller: SignedIn | null,
  rawId: string,
  need: Need,
  options: { late?: boolean } = {},
): Promise<VehicleGrant> => {
  const Grant = await reachVehicle(caller, rawId, options);
  if (!Grant) throw problem(404, "VEHICLE_NOT_FOUND");
  if (!satisfies(Grant, need)) throw problem(403, "FORBIDDEN");
  return Grant;
};

// deno-lint-ignore-file no-explicit-any
/**
 * Who may do what on a vehicle
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT §3.5, §10.4–§10.7).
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

/** A permission, any of several, or the vehicle's owner only. */
export type Need = Permission | "owner" | { any: Permission[] };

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
}

const NoPermissions: ReadonlySet<string> = new Set();

export const can = (grant: VehicleGrant, permission: Permission) =>
  grant.full || grant.permissions.has(permission);

export const satisfies = (grant: VehicleGrant, need: Need) =>
  grant.full ||
  (need === "owner"
    ? false
    : typeof need === "string"
    ? grant.permissions.has(need)
    : need.any.some((code) => grant.permissions.has(code)));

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
 * Null means "answer 404".
 */
export const reachVehicle = async (
  caller: SignedIn | null,
  rawId: string,
): Promise<VehicleGrant | null> => {
  const Located = await locateVehicle(rawId);
  if (!Located) return null;

  const Base = {
    ...Located,
    caller,
    role: null,
    permissions: NoPermissions,
    fleetId: null,
    memberId: null,
  };

  // Without a token: only ownerless vehicles (owner decision F5). With one:
  // ownerless vehicles are invisible until the caller registers them (§23).
  if (!caller) return Located.ownerId ? null : { ...Base, full: true };
  if (!Located.ownerId) return null;
  if (Located.ownerId.equals(caller.account._id)) {
    return { ...Base, full: true };
  }
  return null;
};

export const requireVehicle = async (
  caller: SignedIn | null,
  rawId: string,
  need: Need,
): Promise<VehicleGrant> => {
  const Grant = await reachVehicle(caller, rawId);
  if (!Grant) throw problem(404, "VEHICLE_NOT_FOUND");
  if (!satisfies(Grant, need)) throw problem(403, "FORBIDDEN");
  return Grant;
};

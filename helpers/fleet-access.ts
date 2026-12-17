// deno-lint-ignore-file no-explicit-any
/**
 * Memberships and assignments (AUTHENTICATION_AND_FLEET_MANAGEMENT
 * §10.3–§10.10). Everything is read on each request and compared with the
 * server's clock, so an ended assignment closes a vehicle without any job.
 */
import { ObjectId } from "mongo";
import {
  AssignmentModel,
  FleetModel,
  FleetVehicleModel,
  MembershipModel,
} from "@Models/fleet.ts";
import {
  effectivePermissions,
  type FleetRole,
  type Permission,
} from "@Helpers/permissions.ts";
import type { SignedIn } from "@Helpers/auth.ts";

/** §10.10: records of a past assignment are accepted for 7 days. */
const LateUploadMs = 7 * 24 * 60 * 60 * 1000;

/** Assignments that are active at `at` (§10.6). */
export const activeAt = (at: Date) => ({
  endedAt: null,
  startsAt: { $lte: at },
  $or: [{ endsAt: null }, { endsAt: { $gt: at } }],
});

export interface FleetContext {
  fleet: any;
  membership: any;
  caller: SignedIn;
  role: FleetRole;
  isOwner: boolean;
  permissions: ReadonlySet<Permission>;
}

const contextOf = (
  fleet: any,
  membership: any,
  caller: SignedIn,
): FleetContext => ({
  fleet,
  membership,
  caller,
  role: membership.role,
  isOwner: membership.role === "owner",
  permissions: new Set(
    effectivePermissions(membership.role, membership.permissions),
  ),
});

/** The caller's active membership in an active fleet, or null (→ 404). */
export const fleetContext = async (
  caller: SignedIn,
  fleetId: ObjectId,
): Promise<FleetContext | null> => {
  const [Fleet, Membership]: any[] = await Promise.all([
    FleetModel.collection.findOne({ _id: fleetId, status: "active" }),
    MembershipModel.collection.findOne({
      fleetId,
      accountId: caller.account._id,
      status: "active",
    }),
  ]);
  return Fleet && Membership ? contextOf(Fleet, Membership, caller) : null;
};

const sameId = (id: ObjectId) => (other: ObjectId) => other.equals(id);

/** Vehicles of a driver's active assignments. */
export const assignedVehicleIds = async (
  memberId: ObjectId,
  at = new Date(),
): Promise<ObjectId[]> => {
  const Rows = await AssignmentModel.collection.find({
    memberId,
    ...activeAt(at),
  } as any, { projection: { vehicleId: 1 } }).toArray();
  const Ids = new Map(
    Rows.map((row: any) => [row.vehicleId.toHexString(), row.vehicleId]),
  );
  return Array.from(Ids.values());
};

/** True when the member sees every vehicle, now and later. */
export const seesAllVehicles = (membership: any) =>
  membership.role === "owner" ||
  (membership.role !== "driver" && membership.allVehicles === true);

/** The fleet's current vehicles that the member can reach (§10.5). */
export const reachableLinks = async (context: FleetContext): Promise<any[]> => {
  const { fleet, membership } = context;
  const Links: any[] = await FleetVehicleModel.collection.find({
    fleetId: fleet._id,
    active: true,
  } as any).toArray();
  if (seesAllVehicles(membership)) return Links;

  const Allowed = membership.role === "driver"
    ? await assignedVehicleIds(membership._id)
    : membership.vehicleIds ?? [];
  const Set_ = new Set(Allowed.map((id: ObjectId) => id.toHexString()));
  return Links.filter((link) => Set_.has(link.vehicleId.toHexString()));
};

export interface FleetReach {
  context: FleetContext;
  link: any;
}

/** How the caller reaches a vehicle through its fleet, or null. */
export const reachThroughFleet = async (
  caller: SignedIn,
  vehicleId: ObjectId,
): Promise<FleetReach | null> => {
  const Link: any = await FleetVehicleModel.collection.findOne({
    vehicleId,
    active: true,
  });
  if (!Link) return null;

  const Context = await fleetContext(caller, Link.fleetId);
  if (!Context) return null;

  const { membership: Member } = Context;
  const Reaches = seesAllVehicles(Member) ||
    (Member.role === "driver"
      ? !!await AssignmentModel.collection.findOne({
        memberId: Member._id,
        vehicleId,
        ...activeAt(new Date()),
      } as any)
      : (Member.vehicleIds ?? []).some(sameId(vehicleId)));

  return Reaches ? { context: Context, link: Link } : null;
};

export interface TimeWindow {
  from: Date;
  to: Date;
}

/**
 * §10.10: a driver's past assignments to a vehicle that ended at most 7 days
 * ago. Records made inside them are still accepted, write-only.
 */
export const lateUploadWindows = async (
  caller: SignedIn,
  vehicleId: ObjectId,
) => {
  const Members: any[] = await MembershipModel.collection.find({
    accountId: caller.account._id,
    status: "active",
    role: "driver",
  } as any).toArray();

  for (const Member of Members) {
    const Now = new Date();
    const Rows: any[] = await AssignmentModel.collection.find({
      memberId: Member._id,
      vehicleId,
      startsAt: { $lte: Now },
    } as any).toArray();

    const Windows: TimeWindow[] = Rows.map((row) => ({
      from: new Date(row.startsAt),
      to: new Date(
        Math.min(
          row.endedAt ? row.endedAt.getTime() : Infinity,
          row.endsAt ? row.endsAt.getTime() : Infinity,
          Now.getTime(),
        ),
      ),
    })).filter((item) =>
      item.to > item.from &&
      item.to.getTime() >= Now.getTime() - LateUploadMs
    );

    if (Windows.length) {
      return {
        member: Member,
        windows: Windows,
        permissions: new Set<string>(
          effectivePermissions(Member.role, Member.permissions),
        ),
      };
    }
  }
  return null;
};

/** §10.9: was `at` inside an assignment of this driver to this vehicle? */
export const wasAssigned = async (
  memberId: ObjectId,
  vehicleId: ObjectId,
  at: Date,
) =>
  !!await AssignmentModel.collection.findOne({
    memberId,
    vehicleId,
    startsAt: { $lte: at },
    $and: [
      { $or: [{ endsAt: null }, { endsAt: { $gt: at } }] },
      { $or: [{ endedAt: null }, { endedAt: { $gt: at } }] },
    ],
  } as any);

/** Every registered vehicle the caller may see: owned, or through fleets. */
export const visibleVehicleIds = async (
  caller: SignedIn,
): Promise<ObjectId[]> => {
  const Members: any[] = await MembershipModel.collection.find({
    accountId: caller.account._id,
    status: "active",
  } as any).toArray();

  const Ids: ObjectId[] = [];
  for (const Member of Members) {
    const Context = await fleetContext(caller, Member.fleetId);
    if (!Context?.permissions.has("vehicle.view")) continue;
    Ids.push(...(await reachableLinks(Context)).map((link) => link.vehicleId));
  }
  return Ids;
};

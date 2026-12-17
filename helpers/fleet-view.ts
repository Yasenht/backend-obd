// deno-lint-ignore-file no-explicit-any
/**
 * Answers of the fleet routes (AUTHENTICATION_AND_FLEET_MANAGEMENT §11).
 * Fields without permission are null; nothing is dropped silently.
 */
import { ObjectId } from "mongo";
import { AccountModel, SessionModel } from "@Models/account.ts";
import { AssignmentModel, MembershipModel } from "@Models/fleet.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { presentVehicleSpecs } from "@Helpers/vehicle-specs.ts";
import {
  activeAt,
  type FleetContext,
  reachableLinks,
  seesAllVehicles,
} from "@Helpers/fleet-access.ts";
import { effectivePermissions } from "@Helpers/permissions.ts";
import { type RecordStatus, recordStatuses } from "@Helpers/fleet-status.ts";
import { memberVehicleIds } from "@Helpers/fleet-service.ts";
import { type LiveState, loadLiveStates } from "@Helpers/fleet-live.ts";

const iso = (value: unknown) =>
  value ? new Date(value as any).toISOString() : null;

export const presentFleet = (fleet: any, owner: any) => ({
  id: fleet._id.toHexString(),
  name: fleet.name,
  organization: fleet.organization ?? null,
  description: fleet.description ?? null,
  contactEmail: fleet.contactEmail ?? null,
  contactPhone: fleet.contactPhone ?? null,
  businessType: fleet.businessType ?? null,
  logoUrl: fleet.logoUrl ?? null,
  // No contact data of the person (§11.1).
  owner: owner ? { displayName: owner.displayName || owner.username } : null,
  status: fleet.status,
  version: fleet.version,
});

export const loadAccounts = async (ids: ObjectId[]) => {
  const Rows: any[] = await AccountModel.collection.find(
    { _id: { $in: ids } } as any,
    {
      projection: {
        username: 1,
        displayName: 1,
        email: 1,
        emailVerified: 1,
        phone: 1,
        accountType: 1,
        status: 1,
        mustChangePassword: 1,
        managedByFleetId: 1,
      },
    },
  ).toArray();
  return new Map(Rows.map((row) => [row._id.toHexString(), row]));
};

export const accountName = (account: any): string =>
  account?.displayName || account?.username || "";

/* Vehicles (§11.2) --------------------------------------------------------- */

export interface FleetCard {
  link: any;
  vehicle: any;
  status: RecordStatus;
  live: LiveState | null;
  drivers: Array<{ memberId: string; displayName: string }>;
}

const currentDrivers = async (vehicleIds: ObjectId[]) => {
  const Rows: any[] = await AssignmentModel.collection.find({
    vehicleId: { $in: vehicleIds },
    ...activeAt(new Date()),
  } as any).sort({ startsAt: 1, _id: 1 }).toArray();
  const Members: any[] = await MembershipModel.collection.find({
    _id: { $in: Rows.map((row) => row.memberId) },
  } as any).toArray();
  const Accounts = await loadAccounts(
    Members.map((member) => member.accountId),
  );
  const Names = new Map(Members.map((member) => [
    member._id.toHexString(),
    accountName(Accounts.get(member.accountId.toHexString())),
  ]));

  const Out = new Map<string, FleetCard["drivers"]>();
  for (const Row of Rows) {
    const Vehicle = Row.vehicleId.toHexString();
    const Member = Row.memberId.toHexString();
    const List = Out.get(Vehicle) ?? [];
    if (!List.some((item) => item.memberId === Member)) {
      List.push({ memberId: Member, displayName: Names.get(Member) ?? "" });
    }
    Out.set(Vehicle, List);
  }
  return Out;
};

export const loadCards = async (
  context: FleetContext,
  links?: any[],
): Promise<FleetCard[]> => {
  const Links = links ?? await reachableLinks(context);
  if (!Links.length) return [];

  const Ids = Links.map((link) => link.vehicleId);
  const Vehicles: any[] = await VehicleModel.collection.find(
    { _id: { $in: Ids } } as any,
  ).toArray();
  const [Statuses, Drivers, Live] = await Promise.all([
    recordStatuses(Vehicles),
    currentDrivers(Ids),
    loadLiveStates(context.fleet._id, Ids),
  ]);
  const ById = new Map(
    Vehicles.map((vehicle) => [vehicle._id.toHexString(), vehicle]),
  );

  return Links.flatMap((link) => {
    const Id = link.vehicleId.toHexString();
    const Vehicle = ById.get(Id);
    if (!Vehicle) return [];
    const All = Drivers.get(Id) ?? [];
    return [{
      link,
      vehicle: Vehicle,
      status: Statuses.get(Id)!,
      live: Live.get(Id) ?? null,
      // A driver sees only themselves (§11.2).
      drivers: context.role === "driver"
        ? All.filter((item) =>
          item.memberId === context.membership._id.toHexString()
        )
        : All,
    }];
  });
};

/**
 * The newer of the last scan and the last sample (§11.4). A sample has only a
 * count: with faults and no known severity, "critical" is unknown, not zero.
 */
const faultsOf = (status: RecordStatus, live: LiveState | null) => {
  const Sample = live?.activeFaults;
  if (
    !Sample ||
    (status.faultsAt && new Date(Sample.at) <= new Date(status.faultsAt))
  ) {
    return { active: status.activeFaults, critical: status.criticalFaults };
  }
  return {
    active: Sample.value,
    critical: Sample.value === 0
      ? 0
      // A known critical fault stays critical; the same faults as in the
      // scan keep their known severity.
      : (status.criticalFaults ?? 0) > 0 ||
          Sample.value === status.activeFaults
      ? status.criticalFaults
      : null,
  };
};

export const presentCard = (context: FleetContext, card: FleetCard) => {
  const { link: Link, vehicle: Vehicle, status: Status, live: Live } = card;
  const Faults = faultsOf(Status, Live);
  const Place = Live?.location;
  const may = (code: any) => context.permissions.has(code);

  return {
    vehicle: {
      _id: Vehicle._id.toHexString(),
      vin: Vehicle.vin,
      vehicle_name: Vehicle.vehicle_name,
      make: Vehicle.make ?? null,
      model: Vehicle.model ?? null,
      year: Vehicle.year ?? null,
      specs: presentVehicleSpecs(Vehicle.specs ?? null),
      createdAt: iso(Vehicle.createdAt),
      updatedAt: iso(Vehicle.updatedAt),
    },
    plate: Link.plate ?? null,
    color: Link.color ?? null,
    notes: Link.notes ?? null,
    drivers: card.drivers,
    operationalStatus: Link.operationalStatus,
    obdDeviceId: null,
    odometerKm: Status.odometerKm,
    fuelPercent: may("fuel.view") ? Live?.fuelPercent ?? null : null,
    healthScore: may("health.history") ? Status.healthScore : null,
    healthAt: may("health.history") ? iso(Status.healthAt) : null,
    // The counts decide the card's state, so every member sees them.
    activeFaults: Faults.active,
    criticalFaults: Faults.critical,
    overdueMaintenance: Status.overdueMaintenance,
    dueMaintenance: Status.dueMaintenance,
    nextMaintenance: may("maintenance.view") ? Status.nextMaintenance : null,
    motion: Live?.motion ?? "unknown",
    lastDataAt: iso(Live?.lastDataAt),
    // Needs `routes.view`, whoever asks (§15.5).
    location: Place && may("routes.view")
      ? {
        lat: Place.lat,
        lng: Place.lng,
        at: iso(Place.at),
        speedKmh: Live?.speedKmh ?? null,
        heading: Place.heading,
      }
      : null,
  };
};

/* Members (§11.5) ---------------------------------------------------------- */

/** `pending_activation`: the temporary password is still in use. */
export const memberStatus = (member: any, account: any) =>
  member.status === "active" && account?.mustChangePassword
    ? "pending_activation"
    : member.status;

export const presentMembers = async (
  context: FleetContext,
  members: any[],
) => {
  const Accounts = await loadAccounts(members.map((item) => item.accountId));
  const VehicleIds = await memberVehicleIds(members);
  const Visible = new Set(
    (await reachableLinks(context)).map((link) => link.vehicleId.toHexString()),
  );
  const Activity: any[] = await SessionModel.collection.aggregate([
    { $match: { accountId: { $in: members.map((item) => item.accountId) } } },
    { $group: { _id: "$accountId", at: { $max: "$lastActiveAt" } } },
  ]).toArray();
  const LastActive = new Map(
    Activity.map((row) => [row._id.toHexString(), row.at]),
  );
  const Contact = context.permissions.has("fleet.users.manage");

  return members.map((member) => {
    const Account = Accounts.get(member.accountId.toHexString());
    return {
      memberId: member._id.toHexString(),
      username: Account?.username ?? "",
      displayName: accountName(Account),
      role: member.role,
      status: memberStatus(member, Account),
      permissions: effectivePermissions(member.role, member.permissions),
      allVehicles: seesAllVehicles(member),
      // Only ids the caller may see (§10.8).
      vehicleIds: seesAllVehicles(member)
        ? []
        : VehicleIds.get(member._id.toHexString())!
          .map((id) => id.toHexString()).filter((id) => Visible.has(id)),
      email: Contact ? Account?.email ?? null : null,
      emailVerified: !!Account?.emailVerified,
      phone: Contact ? Account?.phone ?? null : null,
      lastActiveAt: iso(LastActive.get(member.accountId.toHexString())),
    };
  });
};

/* Assignments (§11.6) ------------------------------------------------------ */

export const presentAssignments = async (rows: any[]) => {
  const [Vehicles, Members]: any[][] = await Promise.all([
    VehicleModel.collection.find(
      { _id: { $in: rows.map((row) => row.vehicleId) } } as any,
      { projection: { vehicle_name: 1 } },
    ).toArray(),
    MembershipModel.collection.find(
      { _id: { $in: rows.map((row) => row.memberId) } } as any,
      { projection: { accountId: 1 } },
    ).toArray(),
  ]);
  const Accounts = await loadAccounts(Members.map((item) => item.accountId));
  const VehicleNames = new Map(
    Vehicles.map((item) => [item._id.toHexString(), item.vehicle_name]),
  );
  const MemberNames = new Map(Members.map((item) => [
    item._id.toHexString(),
    accountName(Accounts.get(item.accountId.toHexString())),
  ]));
  const Now = Date.now();

  return rows.map((row) => {
    // One that ran out by itself ended at its planned end (§12.14).
    const RanOut = !row.endedAt && row.endsAt &&
      new Date(row.endsAt).getTime() <= Now;
    return {
      id: row._id.toHexString(),
      vehicleId: row.vehicleId.toHexString(),
      vehicleName: VehicleNames.get(row.vehicleId.toHexString()) ?? null,
      memberId: row.memberId.toHexString(),
      memberName: MemberNames.get(row.memberId.toHexString()) ?? "",
      startsAt: iso(row.startsAt),
      endsAt: iso(row.endsAt),
      endedAt: iso(RanOut ? row.endsAt : row.endedAt),
    };
  });
};

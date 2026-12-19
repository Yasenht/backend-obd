// deno-lint-ignore-file no-explicit-any
/**
 * Where parts come from while only free sources are allowed
 * (SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md, owner decisions P1, P2):
 *
 *  - the fleet's parts stock, for members who may see maintenance;
 *  - the parts named in the vehicle's own maintenance records.
 *
 * Both are entered by people, so they never decide compatibility. Every
 * answer also says that no licensed catalog is connected.
 */
import { ObjectId } from "mongo";
import { VehicleModel } from "@Models/vehicle.ts";
import { MaintenanceRecordModel } from "@Models/health.ts";
import { FleetVehicleModel, MembershipModel } from "@Models/fleet.ts";
import { FleetPartItemModel } from "@Models/parts.ts";
import {
  can,
  requireVehicle,
  type VehicleGrant,
  vehicleKeysOf,
} from "@Helpers/access.ts";
import type { SignedIn } from "@Helpers/auth.ts";
import { Problem } from "@Helpers/envelope.ts";
import { type FleetContext, fleetContext } from "@Helpers/fleet-access.ts";
import {
  LicensedCatalog,
  normalizePartNumber,
  partFromHistory,
  partFromItem,
  type PartRef,
  type ProviderStatus,
  type VehiclePart,
  vehicleRef,
} from "@Helpers/parts-common.ts";

/** Enough for a phone screen; more would only slow the answer down. */
const MaxCollected = 500;

export interface VehicleReach {
  grant: VehicleGrant;
  vehicleId: ObjectId | null;
  keys: string[];
}

/** The vehicle as the caller may see it, or `404 VEHICLE_NOT_FOUND`. */
export const reachForParts = async (
  caller: SignedIn,
  rawId: unknown,
): Promise<VehicleReach> => {
  const Grant = await requireVehicle(
    caller,
    typeof rawId === "string" ? rawId : "",
    "vehicle.view",
  );
  return {
    grant: Grant,
    vehicleId: Grant.vehicle?._id ?? null,
    keys: Grant.vehicle ? vehicleKeysOf(Grant.vehicle) : [Grant.key],
  };
};

const seesMaintenance = (context: FleetContext) =>
  context.isOwner || context.permissions.has("maintenance.view");

/** The fleet whose stock serves this vehicle, if the caller may read it. */
const stockFleetOf = async (caller: SignedIn, vehicleId: ObjectId | null) => {
  if (!vehicleId) return null;
  const Link: any = await FleetVehicleModel.collection.findOne({
    vehicleId,
    active: true,
  });
  const Context = Link && await fleetContext(caller, Link.fleetId);
  return Context && seesMaintenance(Context) ? Context : null;
};

/** Every fleet whose stock the caller may read (lookup without a vehicle). */
const stockFleetsOf = async (caller: SignedIn) => {
  const Members: any[] = await MembershipModel.collection.find({
    accountId: caller.account._id,
    status: "active",
  } as any).toArray();
  const Out: FleetContext[] = [];
  for (const Member of Members) {
    const Context = await fleetContext(caller, Member.fleetId);
    if (Context && seesMaintenance(Context)) Out.push(Context);
  }
  return Out;
};

const textMatches = (query: string | null, ...values: unknown[]) => {
  if (!query) return true;
  const Lower = query.toLowerCase();
  const Key = normalizePartNumber(query);
  return values.some((value) =>
    typeof value === "string" &&
    (value.toLowerCase().includes(Lower) ||
      (Key.length >= 2 && normalizePartNumber(value).includes(Key)))
  );
};

const report = (providerId: string, found: number): ProviderStatus => ({
  providerId,
  state: found ? "ok" : "no_results",
  message: null,
});

/** History lines of one vehicle, newest record first. */
const historyLines = async (
  reach: VehicleReach,
  keep: (text: string) => boolean,
) => {
  if (!reach.vehicleId) return [];
  const Records: any[] = await MaintenanceRecordModel.collection.find({
    vehicleKey: { $in: reach.keys },
    "partsReplaced.0": { $exists: true },
  } as any).sort({ performedAt: -1, _id: -1 }).limit(MaxCollected).toArray();

  const Parts: VehiclePart[] = [];
  for (const Record of Records) {
    (Record.partsReplaced as string[]).forEach((text, index) => {
      if (String(text).trim() && keep(String(text))) {
        Parts.push(partFromHistory(reach.vehicleId!, Record, index));
      }
    });
  }
  return Parts.slice(0, MaxCollected);
};

/** §5.1: parts for a vehicle, by category and/or free text. */
export const searchParts = async (
  caller: SignedIn,
  reach: VehicleReach,
  input: { category: string | null; query: string | null },
) => {
  const Providers: ProviderStatus[] = [];
  const Parts: VehiclePart[] = [];

  const Fleet = await stockFleetOf(caller, reach.vehicleId);
  if (Fleet) {
    const Items: any[] = await FleetPartItemModel.collection.find({
      fleetId: Fleet.fleet._id,
      ...(input.category ? { category: input.category } : {}),
    } as any).sort({ productName: 1, _id: 1 }).limit(MaxCollected).toArray();
    const Matching = Items.filter((item) =>
      textMatches(
        input.query,
        item.productName,
        item.brand,
        item.partNumber?.value,
      )
    );
    // Items someone listed for this vehicle come first; still no fitment.
    const ForThis = (item: any) =>
      (item.compatibleVehicleIds ?? []).some((id: ObjectId) =>
        id.equals(reach.vehicleId!)
      );
    Matching.sort((a, b) => Number(ForThis(b)) - Number(ForThis(a)));
    Parts.push(...Matching.map((item) => partFromItem(item)));
    Providers.push(report("fleet_inventory", Matching.length));
  }

  // History has no categories: it can only answer a text search.
  if (can(reach.grant, "maintenance.view") && input.query) {
    const Lines = await historyLines(
      reach,
      (text) => textMatches(input.query, text),
    );
    Parts.push(...Lines);
    Providers.push(report("maintenance_history", Lines.length));
  }

  Providers.push(LicensedCatalog);
  return { parts: Parts, providers: Providers };
};

/** §5.2: one part number, in the stock and in the maintenance history. */
export const lookupParts = async (
  caller: SignedIn,
  reach: VehicleReach | null,
  input: { key: string; kind: string | null },
) => {
  const Fleets = reach
    ? [await stockFleetOf(caller, reach.vehicleId)].filter((item) => !!item)
    : await stockFleetsOf(caller);

  const Providers: ProviderStatus[] = [];
  const Parts: VehiclePart[] = [];

  if (Fleets.length) {
    const Items: any[] = await FleetPartItemModel.collection.find({
      fleetId: { $in: Fleets.map((item) => item!.fleet._id) },
      numberKey: input.key,
      ...(input.kind ? { "partNumber.kind": input.kind } : {}),
    } as any).limit(50).toArray();
    Parts.push(...Items.map((item) => partFromItem(item)));
    Providers.push(report("fleet_inventory", Items.length));
  }

  const Reaches = reach ? [reach] : await ownVehicles(caller);
  if (Reaches.some((item) => can(item.grant, "maintenance.view"))) {
    let Found = 0;
    for (const Item of Reaches) {
      if (!can(Item.grant, "maintenance.view")) continue;
      const Lines = await historyLines(
        Item,
        (text) => normalizePartNumber(text).includes(input.key),
      );
      Found += Lines.length;
      Parts.push(...Lines);
    }
    Providers.push(report("maintenance_history", Found));
  }

  Providers.push(LicensedCatalog);
  return { parts: Parts.slice(0, 50), providers: Providers };
};

/** The caller's own vehicles, as full grants. */
const ownVehicles = async (caller: SignedIn): Promise<VehicleReach[]> => {
  const Rows: any[] = await VehicleModel.collection.find(
    { account: caller.account._id } as any,
  ).limit(50).toArray();
  return Rows.map((vehicle) => ({
    grant: { full: true, permissions: new Set() } as any as VehicleGrant,
    vehicleId: vehicle._id,
    keys: vehicleKeysOf(vehicle),
  }));
};

/** §5.3: one part, only if the caller may still see where it comes from. */
export const findPart = async (
  caller: SignedIn,
  ref: PartRef,
): Promise<VehiclePart | null> => {
  if (ref.type === "inventory") {
    const Item: any = await FleetPartItemModel.collection.findOne({
      _id: ref.itemId,
    });
    if (!Item) return null;
    const Context = await fleetContext(caller, Item.fleetId);
    return Context && seesMaintenance(Context) ? partFromItem(Item) : null;
  }

  let Grant: VehicleGrant;
  try {
    Grant = await requireVehicle(
      caller,
      vehicleRef(ref.vehicleId),
      "maintenance.view",
    );
  } catch (error) {
    if (error instanceof Problem) return null;
    throw error;
  }
  const Record: any = await MaintenanceRecordModel.collection.findOne({
    vehicleKey: { $in: vehicleKeysOf(Grant.vehicle) },
    recordId: ref.recordId,
  } as any);
  const Text = Record?.partsReplaced?.[ref.index];
  return typeof Text === "string" && Text.trim()
    ? partFromHistory(ref.vehicleId, Record, ref.index)
    : null;
};

// deno-lint-ignore-file no-explicit-any
/**
 * Fleet parts stock and the vPIC cache
 * (SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md §5.7, §7, owner decision P6).
 *
 * The stock is entered by people: it is never a claim of compatibility. The
 * balance lives on the item and changes only through movements, which are
 * kept as its history.
 */
import e from "validator";
import { Mongo, ObjectId } from "mongo";

const IdField = () => e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const RefField = () => e.instanceOf(ObjectId, { instantiate: true });
const Timestamps = () => ({
  createdAt: e.optional(e.date()).default(() => new Date()),
  updatedAt: e.optional(e.date()).default(() => new Date()),
});

export const PartNumberKinds = [
  "oem",
  "oe",
  "mpn",
  "sku",
  "gtin",
  "internal",
] as const;
export type PartNumberKind = typeof PartNumberKinds[number];

export const FleetPartItemSchema = e.object({
  _id: IdField(),
  fleetId: RefField(),
  productName: e.string().max(120),
  partNumber: e.optional(e.any()),
  /** `partNumber.value` without separators, for lookups. */
  numberKey: e.optional(e.or([e.null(), e.string().max(40)])),
  brand: e.optional(e.or([e.null(), e.string().max(80)])),
  category: e.optional(e.or([e.null(), e.string().max(60)])),
  stock: e.number(),
  minimumStock: e.number(),
  purchasePrice: e.optional(e.or([e.null(), e.number()])),
  currency: e.optional(e.or([e.null(), e.string().max(3)])),
  compatibleVehicleIds: e.optional(e.array(RefField())),
  operations: e.optional(e.array(e.string().max(60))),
  version: e.number(),
  createdByAccountId: RefField(),
  ...Timestamps(),
});
export const FleetPartItemModel = Mongo.model(
  "fleetPartItem",
  FleetPartItemSchema,
);

export const FleetPartMovementSchema = e.object({
  _id: IdField(),
  fleetId: RefField(),
  itemId: RefField(),
  delta: e.number(),
  balance: e.number(),
  reason: e.optional(e.or([e.null(), e.string().max(200)])),
  vehicleId: e.optional(e.or([e.null(), RefField()])),
  accountId: RefField(),
  at: e.date(),
  ...Timestamps(),
});
export const FleetPartMovementModel = Mongo.model(
  "fleetPartMovement",
  FleetPartMovementSchema,
);

/**
 * Public vPIC data, kept 30 days so a car is not decoded on every visit
 * (P3). Stored under a keyed hash: the VIN itself is not stored again.
 */
export const VpicDecodeSchema = e.object({
  _id: IdField(),
  vinHash: e.string().max(64),
  values: e.optional(e.any()),
  retrievedAt: e.date(),
  expiresAt: e.date(),
  ...Timestamps(),
});
export const VpicDecodeModel = Mongo.model("vpicDecode", VpicDecodeSchema);

const IndexSpecs: Array<[any, any[]]> = [
  [FleetPartItemModel, [
    { key: { fleetId: 1, productName: 1, _id: 1 }, name: "fleet_part_list" },
    { key: { fleetId: 1, numberKey: 1 }, name: "fleet_part_number" },
  ]],
  [FleetPartMovementModel, [
    { key: { itemId: 1, at: -1, _id: -1 }, name: "fleet_part_movements" },
  ]],
  [VpicDecodeModel, [
    { key: { vinHash: 1 }, name: "vpic_decode_vin", unique: true },
    { key: { expiresAt: 1 }, name: "vpic_decode_ttl", expireAfterSeconds: 0 },
  ]],
];

let Ensured: Promise<void> | null = null;

export const ensurePartsIndexes = (): Promise<void> =>
  Ensured ??= (async () => {
    for (const [Model, Specs] of IndexSpecs) {
      await Model.collection.createIndexes(Specs);
    }
  })().catch((error) => {
    Ensured = null;
    throw error;
  });

import e, { inferInput, inferOutput } from "validator";
import { InputDocument, Mongo, ObjectId, OutputDocument } from "mongo";

const VinPattern = /^[A-HJ-NPR-Z0-9]{17}$/i;

export const normalizeVin = (vin: string) => vin.trim().toUpperCase();

/**
 * Filter for a registered vehicle addressed by its server id: the public
 * `veh_*` id, or the Mongo `_id` hex string the app may use in
 * `vehicle:<id>` keys (VEHICLE_CATALOG_BACKEND_REQUIREMENTS.md §3).
 */
export const registeredVehicleFilter = (serverId: string) => ({
  $or: [
    { id: serverId },
    ...(/^[0-9a-f]{24}$/i.test(serverId)
      ? [{ _id: new ObjectId(serverId) }]
      : []),
  ],
});

export const normalizeVehicleName = (vehicleName: string) => vehicleName.trim();

export const normalizeVehicleFields = <
  T extends {
    vin?: unknown;
    vehicle_name?: unknown;
    make?: unknown;
    model?: unknown;
  },
>(data: T) => ({
  ...data,

  vin: typeof data.vin === "string" ? normalizeVin(data.vin) : data.vin,

  vehicle_name: typeof data.vehicle_name === "string"
    ? normalizeVehicleName(data.vehicle_name)
    : data.vehicle_name,

  make: typeof data.make === "string" ? data.make.trim() : data.make,
  model: typeof data.model === "string" ? data.model.trim() : data.model,
});

export const InputVehicleSchema = e.object({
  vin: e.string().min(1).max(17).matches(VinPattern).describe(
    "Vehicle Identification Number (17 characters, excluding I, O, and Q)",
  ),

  vehicle_name: e.string().min(1).max(120).describe(
    "The display name of the vehicle",
  ),

  make: e.optional(e.string().min(1).max(120)),
  model: e.optional(e.string().min(1).max(120)),
  year: e.optional(e.number().int().min(1886).max(3000)),
});

export const VehicleSchema = e.object({
  _id: e.optional(e.instanceOf(ObjectId, { instantiate: true })),

  // Stable public identifier used by the mobile client and health endpoints.
  // Mongo's _id remains an internal persistence detail.
  id: e.optional(e.string().min(5).max(80)).default(() =>
    `veh_${crypto.randomUUID().replaceAll("-", "")}`
  ),

  // The owner (`ownerAccountId` in AUTHENTICATION_AND_FLEET_MANAGEMENT
  // §10.4). Missing: stored before accounts existed, nobody owns it.
  account: e.optional(e.instanceOf(ObjectId, { instantiate: true })),

  // Set when an ownerless vehicle was claimed (§23).
  claimedAt: e.optional(e.date()),
  claimStartedAt: e.optional(e.date()),

  // Set while the vehicle is being deleted (TASK-009). Every route treats it
  // as gone; `helpers/vehicle-deletion.ts` erases it.
  deletionStartedAt: e.optional(e.date()),

  // Extended catalog specifications (VEHICLE_CATALOG_BACKEND_REQUIREMENTS.md
  // §2). Validated and normalised by `@Helpers/vehicle-specs.ts`; absent
  // means no specs were ever stored. `make`, `model` and `year` stay above.
  specs: e.optional(e.or([e.null(), e.any()])),

  createdAt: e.optional(e.date()).default(() => new Date()),

  updatedAt: e.optional(e.date()).default(() => new Date()),
}).extends(InputVehicleSchema);

export type TVehicleInput = InputDocument<
  inferInput<typeof VehicleSchema>
>;

export type TVehicleOutput = OutputDocument<
  inferOutput<typeof VehicleSchema>
>;

export const VehicleModel = Mongo.model(
  "vehicle",
  VehicleSchema,
);

VehicleModel.pre("create", ({ data }) => normalizeVehicleFields(data));

VehicleModel.pre("update", (details) => {
  details.updates.$set = {
    ...details.updates.$set,
    updatedAt: new Date(),
  };
});

// A VIN may be registered by different accounts, but never twice by the same
// account. Legacy unowned records remain readable only through migration.
VehicleModel.createIndex({
  key: { account: 1, vin: 1 },
  name: "vehicle_account_vin_unique",
  unique: true,
  partialFilterExpression: {
    account: { $type: "objectId" },
    vin: { $type: "string" },
  },
});

VehicleModel.createIndex({
  key: { id: 1 },
  name: "vehicle_public_id_unique",
  unique: true,
  partialFilterExpression: { id: { $type: "string" } },
});

// For the job that finishes interrupted deletions (TASK-009).
VehicleModel.createIndex({
  key: { deletionStartedAt: 1 },
  name: "vehicle_deletion_started",
  partialFilterExpression: { deletionStartedAt: { $type: "date" } },
});

// Supports searching vehicles by their display name.
VehicleModel.createIndex({
  key: { vehicle_name: 1 },
  name: "vehicle_name",
});

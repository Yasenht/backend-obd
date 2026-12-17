// deno-lint-ignore-file no-explicit-any
/**
 * Latest state of a fleet vehicle (AUTHENTICATION_AND_FLEET_MANAGEMENT
 * §15.4): one document per vehicle, overwritten by each sample. There is no
 * history of samples on purpose: nobody needs one, and it would record the
 * movements of people.
 */
import e from "validator";
import { Mongo, ObjectId } from "mongo";

const IdField = () => e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const RefField = () => e.instanceOf(ObjectId, { instantiate: true });
const Timestamps = () => ({
  createdAt: e.optional(e.date()).default(() => new Date()),
  updatedAt: e.optional(e.date()).default(() => new Date()),
});

export const FleetSnapshotSchema = e.object({
  _id: IdField(),
  vehicleId: RefField(),
  fleetId: RefField(),
  sessionId: RefField(),
  sampleId: e.string().max(120),
  // Server arrival time: phone clocks can be wrong (§15.3).
  lastDataAt: e.date(),
  // The phone's own time; only orders samples of one session.
  reportedAt: e.date(),
  firstDataAt: e.date(),
  motion: e.in(["moving", "stationary", "unknown"] as const),
  // `{ value, at }` per measurement: a missing value keeps the old one with
  // its own time, so yesterday's fuel level is never shown as current.
  values: e.optional(e.any()),
  ...Timestamps(),
});
export const FleetSnapshotModel = Mongo.model(
  "fleetSnapshot",
  FleetSnapshotSchema,
);

/** Apart from the snapshot, so that MongoDB deletes it after 30 days. */
export const FleetLocationSchema = e.object({
  _id: IdField(),
  vehicleId: RefField(),
  fleetId: RefField(),
  lat: e.number(),
  lng: e.number(),
  heading: e.optional(e.or([e.number(), e.null()])),
  at: e.date(),
  expiresAt: e.date(),
  ...Timestamps(),
});
export const FleetLocationModel = Mongo.model(
  "fleetLocation",
  FleetLocationSchema,
);

/** One server runs the periodic checks at a time. */
export const FleetJobSchema = e.object({
  _id: IdField(),
  name: e.string().max(60),
  nextRunAt: e.date(),
  ...Timestamps(),
});
export const FleetJobModel = Mongo.model("fleetJob", FleetJobSchema);

const IndexSpecs: Array<[any, any[]]> = [
  [FleetSnapshotModel, [
    { key: { vehicleId: 1 }, name: "fleet_snapshot_vehicle", unique: true },
    { key: { motion: 1, lastDataAt: 1 }, name: "fleet_snapshot_silent" },
  ]],
  [FleetLocationModel, [
    { key: { vehicleId: 1 }, name: "fleet_location_vehicle", unique: true },
    {
      key: { expiresAt: 1 },
      name: "fleet_location_ttl",
      expireAfterSeconds: 0,
    },
  ]],
  [FleetJobModel, [
    { key: { name: 1 }, name: "fleet_job_name", unique: true },
  ]],
];

let Ensured: Promise<void> | null = null;

export const ensureFleetLiveIndexes = (): Promise<void> =>
  Ensured ??= (async () => {
    for (const [Model, Specs] of IndexSpecs) {
      await Model.collection.createIndexes(Specs);
    }
  })().catch((error) => {
    Ensured = null;
    throw error;
  });

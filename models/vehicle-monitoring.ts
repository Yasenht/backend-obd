// deno-lint-ignore-file no-explicit-any
import e from "validator";
import { Mongo, ObjectId } from "mongo";

/**
 * Storage for VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md (VM6–VM12) and
 * LIVE_DATA_MONITORING_BACKEND_REQUIREMENTS.md (LM1–LM3).
 *
 * Every document carries `vehicleKey` (`vehicle:<serverId>`) and an optional
 * `account`, like the other health collections, so vehicle deletion (H7) and
 * identity migration (H6) cover them through `ExtendedVehicleModels`.
 */

const IdField = e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const AccountField = e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const NullableDate = () => e.optional(e.or([e.date(), e.null()]));
const NullableString = () => e.optional(e.or([e.string(), e.null()]));

const TimestampFields = {
  createdAt: e.optional(e.date()).default(() => new Date()),
  updatedAt: e.optional(e.date()).default(() => new Date()),
};

const touchUpdatedAt = (model: { pre: (...args: any[]) => unknown }) =>
  model.pre("update", (details: any) => {
    details.updates.$set = {
      ...details.updates.$set,
      updatedAt: new Date(),
    };
  });

/** Index specs per model, so they can be awaited (see below). */
const IndexSpecs: Array<[any, any[]]> = [];

const indexed = (model: any, ...specs: any[]) => {
  IndexSpecs.push([model, specs]);
  model.createIndex(...specs);
};

/* -------------------------------------------------------------------------- */
/* VM6/VM7 Notification preferences                                           */
/* -------------------------------------------------------------------------- */

export const NotificationPreferencesSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  // Validated §4.2 object (vehicleId excluded), stored as received.
  preferences: e.any(),
  // The client's `updatedAt`, used for last-writer-wins.
  clientUpdatedAt: e.date(),
  ...TimestampFields,
});

export const NotificationPreferencesModel = Mongo.model(
  "notificationPreferences",
  NotificationPreferencesSchema,
);
touchUpdatedAt(NotificationPreferencesModel);

indexed(NotificationPreferencesModel, {
  key: { vehicleKey: 1 },
  name: "notification_preferences_vehicle_unique",
  unique: true,
});

/* -------------------------------------------------------------------------- */
/* VM8/VM9 Alert thresholds (+ LM3 AI suggestion)                             */
/* -------------------------------------------------------------------------- */

export const AlertThresholdsSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  // Only values backed by a documented source; never guessed. There is no
  // public write endpoint: operators fill these from a documented source.
  manufacturerThresholds: e.optional(e.or([e.null(), e.any()])),
  manufacturerSource: NullableString(),
  userThresholds: e.optional(e.or([e.null(), e.any()])),
  userUpdatedAt: NullableDate(),
  // Validated LM3 result. Never shown as manufacturer data.
  aiSuggested: e.optional(e.or([e.null(), e.any()])),
  ...TimestampFields,
});

export const AlertThresholdsModel = Mongo.model(
  "alertThresholds",
  AlertThresholdsSchema,
);
touchUpdatedAt(AlertThresholdsModel);

indexed(AlertThresholdsModel, {
  key: { vehicleKey: 1 },
  name: "alert_thresholds_vehicle_unique",
  unique: true,
});

/* -------------------------------------------------------------------------- */
/* VM10–VM12 Custom vehicle images                                            */
/* -------------------------------------------------------------------------- */

/**
 * One document per uploaded version. Exactly one may be `current` per
 * vehicle. Replaced and deleted versions keep their bytes for 24 h
 * (`expiresAt`, TTL index), then MongoDB removes them. The bytes live in a
 * private collection and are only served through a signed, short-lived URL
 * or an authorised request; `imageId` is random and never derived from user
 * input.
 */
export const VehicleImageSchema = e.object({
  _id: IdField,
  imageId: e.string().min(1).max(80),
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  current: e.boolean(),
  version: e.string().min(1).max(40),
  sha256: e.string().min(64).max(64),
  contentType: e.string().min(1).max(40),
  sizeBytes: e.number().int().min(1),
  width: e.number().int().min(1),
  height: e.number().int().min(1),
  // Base64 of the stored (metadata-stripped) JPEG bytes.
  bytes: e.string(),
  // Idempotency-Key of the upload that created this version.
  uploadKey: e.string().min(1).max(300),
  replacedAt: NullableDate(),
  deletedAt: NullableDate(),
  expiresAt: NullableDate(),
  ...TimestampFields,
});

export const VehicleImageModel = Mongo.model(
  "vehicleImage",
  VehicleImageSchema,
);
touchUpdatedAt(VehicleImageModel);

indexed(
  VehicleImageModel,
  {
    key: { imageId: 1 },
    name: "vehicle_image_id_unique",
    unique: true,
  },
  {
    key: { vehicleKey: 1, current: 1 },
    name: "vehicle_image_current_unique",
    unique: true,
    partialFilterExpression: { current: { $eq: true } },
  },
  {
    key: { vehicleKey: 1, updatedAt: -1 },
    name: "vehicle_image_vehicle_time",
  },
  {
    key: { expiresAt: 1 },
    name: "vehicle_image_ttl",
    expireAfterSeconds: 0,
  },
);

/* -------------------------------------------------------------------------- */
/* LM1/LM2 Sensor anomaly episodes                                            */
/* -------------------------------------------------------------------------- */

export const AnomalyStatuses = [
  "potential",
  "confirmed",
  "persistent",
  "escalated",
  "recovered",
] as const;

export const OpenAnomalyStatuses = [
  "potential",
  "confirmed",
  "persistent",
  "escalated",
] as const;

export const SensorAnomalySchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  anomalyId: e.string().min(1).max(200),
  status: e.in([...AnomalyStatuses]),
  sensorKey: e.string().min(1).max(64),
  anomalyType: e.string().min(1).max(40),
  severity: e.string().min(1).max(20),
  maxSeverity: e.string().min(1).max(20),
  firstDetectedAt: e.date(),
  lastDetectedAt: e.date(),
  recoveredAt: NullableDate(),
  // The validated §4.1 record as last written (latest write wins).
  record: e.any(),
  ...TimestampFields,
});

export const SensorAnomalyModel = Mongo.model(
  "sensorAnomaly",
  SensorAnomalySchema,
);
touchUpdatedAt(SensorAnomalyModel);

indexed(
  SensorAnomalyModel,
  {
    key: { vehicleKey: 1, anomalyId: 1 },
    name: "sensor_anomaly_vehicle_id_unique",
    unique: true,
  },
  {
    key: { vehicleKey: 1, firstDetectedAt: -1 },
    name: "sensor_anomaly_vehicle_first",
  },
  {
    key: { vehicleKey: 1, lastDetectedAt: -1 },
    name: "sensor_anomaly_vehicle_last",
  },
);

/* -------------------------------------------------------------------------- */
/* Index readiness                                                            */
/* -------------------------------------------------------------------------- */

let IndexesEnsured: Promise<void> | null = null;

/**
 * Await the monitoring indexes once per process before the first request
 * (SECURITY_REVIEW.md F-04): `@oridune/mongo` creates indexes asynchronously
 * after connecting, so uniqueness would otherwise not be enforced right after
 * start-up. `extra` adds indexes of shared collections, and `drop` removes
 * legacy indexes first (missing indexes are ignored).
 */
export const ensureMonitoringIndexes = (
  extra: Array<[any, any[]]> = [],
  drop: Array<[any, string]> = [],
): Promise<void> =>
  IndexesEnsured ??= (async () => {
    for (const [Model, Name] of drop) {
      try {
        await Model.collection.dropIndex(Name);
      } catch {
        // Already dropped or never created.
      }
    }

    for (const [Model, Specs] of [...IndexSpecs, ...extra]) {
      try {
        await Model.collection.createIndexes(Specs);
      } catch (error) {
        // Logged, not thrown: a conflicting legacy index must not take the
        // API down; it is reported for the operator to resolve.
        console.error(JSON.stringify({
          event: "monitoring.index_failed",
          collection: Model.name,
          error: (error as any)?.codeName ?? (error as Error)?.name,
        }));
      }
    }
  })();

/** Collections keyed by `vehicleKey` (H6 migration, H7 deletion). */
export const MonitoringVehicleModels = [
  NotificationPreferencesModel,
  AlertThresholdsModel,
  VehicleImageModel,
  SensorAnomalyModel,
];

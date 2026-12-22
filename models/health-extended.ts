// deno-lint-ignore-file no-explicit-any
import e from "validator";
import { Mongo, ObjectId } from "mongo";
import { AssistantVehicleModels } from "@Models/assistant.ts";
import { MonitoringVehicleModels } from "@Models/vehicle-monitoring.ts";

/**
 * Storage for the resources added by BACKEND_API_REQUIREMENTS.md §5
 * (HealthBackendApi) and the DTC lifecycle additions of §4 (H9/H10).
 *
 * Every document carries `vehicleKey` (the health identity, e.g.
 * `vehicle:veh_123`) and an optional `account` for future ownership checks.
 */

const IdField = e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const AccountField = e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const NullableDate = () => e.optional(e.or([e.date(), e.null()]));
const NullableNumber = () => e.optional(e.or([e.number(), e.null()]));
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

/* -------------------------------------------------------------------------- */
/* DTC reads (one per scan) and manual clear events                           */
/* -------------------------------------------------------------------------- */

export const DtcReadEntrySchema = e.object({
  code: e.string().min(3).max(16),
  state: e.string().min(1).max(40),
  ecu: e.optional(e.string().max(80)).default(""),
  freezeFrame: e.optional(e.boolean()).default(false),
});

/**
 * One code read of one scan. `(vehicleKey, scanId)` is unique, so replaying an
 * observation can never be counted twice. The DTC lifecycle is rebuilt from
 * these documents in chronological order (see helpers/dtc-lifecycle.ts).
 */
export const DtcReadSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  scanId: e.string().min(1).max(120),
  observedAt: e.date(),
  // false = codes were not actually read (failed or live-only session), so
  // the absence of a code in this read is not evidence that it cleared.
  codesObserved: e.boolean(),
  entries: e.optional(e.array(DtcReadEntrySchema).max(1000)).default([]),
  source: e.optional(e.string().max(40)).default("ecu"),
  ecu: e.optional(e.string().max(80)).default(""),
  protocol: e.optional(e.string().max(80)).default(""),
  raw: e.optional(e.string().max(65536)).default(""),
  odometerKm: NullableNumber(),
  // "observation" (explicit H9 call) takes precedence over "scan" (derived
  // from an H3 scan body).
  origin: e.in(["scan", "observation"] as const),
  ...TimestampFields,
});

export const DtcReadModel = Mongo.model("dtcRead", DtcReadSchema);
touchUpdatedAt(DtcReadModel);

DtcReadModel.createIndex(
  {
    key: { vehicleKey: 1, scanId: 1 },
    name: "dtc_read_vehicle_scan_unique",
    unique: true,
  },
  {
    key: { vehicleKey: 1, observedAt: 1 },
    name: "dtc_read_vehicle_time",
  },
);

export const DtcClearOriginSchema = e.in(
  ["user_via_app", "workshop", "unknown"] as const,
);

export const DtcClearEventSchema = e.object({
  _id: IdField,
  eventId: e.string().min(1).max(120),
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  clearedAt: e.date(),
  origin: DtcClearOriginSchema,
  ...TimestampFields,
});

export const DtcClearEventModel = Mongo.model(
  "dtcClearEvent",
  DtcClearEventSchema,
);

DtcClearEventModel.createIndex(
  {
    key: { vehicleKey: 1, clearedAt: 1, origin: 1 },
    name: "dtc_clear_unique",
    unique: true,
  },
);

/* -------------------------------------------------------------------------- */
/* Idempotency keys                                                           */
/* -------------------------------------------------------------------------- */

export const IdempotencyRecordSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  scope: e.string().min(1).max(80),
  key: e.string().min(1).max(200),
  bodyHash: e.string().min(1).max(128),
  state: e.in(["pending", "completed"] as const),
  statusCode: e.optional(e.number().int()).default(0),
  response: e.optional(e.any()),
  expiresAt: e.date(),
  ...TimestampFields,
});

export const IdempotencyRecordModel = Mongo.model(
  "idempotencyRecord",
  IdempotencyRecordSchema,
);
touchUpdatedAt(IdempotencyRecordModel);

export const IdempotencyIndexes = [
  {
    key: { vehicleKey: 1, scope: 1, key: 1 },
    name: "idempotency_unique",
    unique: true,
  },
  {
    key: { expiresAt: 1 },
    name: "idempotency_ttl",
    expireAfterSeconds: 0,
  },
];

IdempotencyRecordModel.createIndex(...IdempotencyIndexes);

/* -------------------------------------------------------------------------- */
/* Multi-session analyses (N1–N3)                                             */
/* -------------------------------------------------------------------------- */

export const MultiSessionAnalysisSchema = e.object({
  _id: IdField,
  analysisId: e.string().min(1).max(120),
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  requestId: e.string().min(1).max(200),
  bodyHash: e.string().min(1).max(128),
  status: e.in(["pending", "processing", "completed", "failed"] as const),
  language: e.optional(e.string().max(35)).default("ar"),
  sessionIds: e.optional(e.array(e.string().max(120)).max(20)).default([]),
  // Validated §6.14 sections (summary, relatedFaults, …) once completed.
  result: e.optional(e.any()),
  error: NullableString(),
  generatedAt: NullableDate(),
  modelName: NullableString(),
  promptVersion: e.optional(e.string().max(40)).default(""),
  attempts: e.optional(e.number().int().min(0)).default(0),
  // The stored request, needed to (re)run the model.
  request: e.optional(e.any()),
  ...TimestampFields,
});

export const MultiSessionAnalysisModel = Mongo.model(
  "multiSessionAnalysis",
  MultiSessionAnalysisSchema,
);
touchUpdatedAt(MultiSessionAnalysisModel);

MultiSessionAnalysisModel.createIndex(
  {
    key: { analysisId: 1 },
    name: "analysis_id_unique",
    unique: true,
  },
  {
    key: { vehicleKey: 1, requestId: 1 },
    name: "analysis_request_unique",
    unique: true,
  },
  {
    key: { vehicleKey: 1, generatedAt: -1, createdAt: -1 },
    name: "analysis_vehicle_time",
  },
);

/* -------------------------------------------------------------------------- */
/* Health scores (N4–N6)                                                      */
/* -------------------------------------------------------------------------- */

export const HealthScoreSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  requestId: NullableString(),
  overallScore: e.optional(e.or([e.number().min(0).max(100), e.null()])),
  status: e.string().min(1).max(40),
  confidence: e.number().min(0).max(1),
  coverage: e.number().min(0).max(1),
  systems: e.optional(e.array(e.any())).default([]),
  factors: e.optional(e.array(e.any())).default([]),
  recommendations: e.optional(e.array(e.string().max(2000))).default([]),
  limitations: e.optional(e.array(e.string().max(2000))).default([]),
  generatedAt: e.date(),
  basedOnScanId: NullableString(),
  insufficientData: e.boolean(),
  methodVersion: e.string().min(1).max(40),
  ...TimestampFields,
});

export const HealthScoreModel = Mongo.model("healthScore", HealthScoreSchema);

HealthScoreModel.createIndex(
  {
    key: { vehicleKey: 1, generatedAt: -1 },
    name: "health_score_vehicle_time",
  },
);

/* -------------------------------------------------------------------------- */
/* Baseline collections and versions (N7–N8)                                  */
/* -------------------------------------------------------------------------- */

export const BaselineCollectionSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  collectionId: e.string().min(1).max(200),
  windowStartedAt: e.date(),
  generatedAt: e.date(),
  // The submitted BaselineCollectionBatch (§6.7) as received.
  payload: e.any(),
  // Baseline version produced by this collection, if any.
  baselineVersion: NullableNumber(),
  outcome: e.optional(e.string().max(40)).default("stored"),
  ...TimestampFields,
});

export const BaselineCollectionModel = Mongo.model(
  "baselineCollection",
  BaselineCollectionSchema,
);

BaselineCollectionModel.createIndex(
  {
    key: { vehicleKey: 1, collectionId: 1 },
    name: "baseline_collection_unique",
    unique: true,
  },
  {
    key: { vehicleKey: 1, windowStartedAt: -1 },
    name: "baseline_collection_time",
  },
);

export const BaselineReferenceEntrySchema = e.object({
  sensorKey: e.string().min(1).max(80),
  unit: e.optional(e.string().max(40)).default(""),
  condition: e.string().min(1).max(40),
  ambient: e.string().min(1).max(20),
  count: e.number().int().min(0),
  mean: NullableNumber(),
  m2: e.number().min(0),
  min: NullableNumber(),
  max: NullableNumber(),
  dayKeys: e.optional(e.array(e.string().max(10)).max(400)).default([]),
});

/**
 * Immutable baseline versions. A new version is written whenever the
 * reference changes; previous versions are never edited in place.
 */
export const BaselineVersionSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  version: e.number().int().min(1),
  status: e.in(["establishing", "established"] as const),
  reference: e.optional(e.array(BaselineReferenceEntrySchema).max(2000))
    .default([]),
  completeness: e.number().min(0).max(1),
  confidence: e.number().min(0).max(1),
  reason: e.string().min(1).max(500),
  collectionIds: e.optional(e.array(e.string().max(200)).max(5000)).default(
    [],
  ),
  ...TimestampFields,
});

export const BaselineVersionModel = Mongo.model(
  "baselineVersion",
  BaselineVersionSchema,
);

BaselineVersionModel.createIndex(
  {
    key: { vehicleKey: 1, version: 1 },
    name: "baseline_version_unique",
    unique: true,
  },
);

/* -------------------------------------------------------------------------- */
/* Maintenance plan (N9–N10) and odometer (N11)                               */
/* -------------------------------------------------------------------------- */

export const MaintenancePlanSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  schema: e.string().min(1).max(60),
  vehicleId: e.string().min(1).max(300),
  generatedAt: NullableDate(),
  items: e.optional(e.array(e.any()).max(200)).default([]),
  odometerHistory: e.optional(e.array(e.any()).max(5000)).default([]),
  version: e.number().int().min(1),
  ...TimestampFields,
});

export const MaintenancePlanModel = Mongo.model(
  "maintenancePlan",
  MaintenancePlanSchema,
);
touchUpdatedAt(MaintenancePlanModel);

MaintenancePlanModel.createIndex(
  {
    key: { vehicleKey: 1 },
    name: "maintenance_plan_vehicle_unique",
    unique: true,
  },
);

export const OdometerReadingSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  km: e.number().min(0).max(2000000),
  source: e.in(["ecu", "manual", "estimated"] as const),
  recordedAt: e.date(),
  note: NullableString(),
  warning: NullableString(),
  ...TimestampFields,
});

export const OdometerReadingModel = Mongo.model(
  "odometerReading",
  OdometerReadingSchema,
);

OdometerReadingModel.createIndex(
  {
    key: { vehicleKey: 1, recordedAt: 1, km: 1, source: 1 },
    name: "odometer_reading_unique",
    unique: true,
  },
  {
    key: { vehicleKey: 1, recordedAt: -1 },
    name: "odometer_reading_time",
  },
);

/* -------------------------------------------------------------------------- */
/* Trips (N12–N13) and live recordings (N14)                                  */
/* -------------------------------------------------------------------------- */

export const TripSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  tripId: e.string().min(1).max(200),
  startedAt: e.date(),
  completeness: e.in(["complete", "partial", "insufficient"] as const),
  // trip_summary_v1 payload (§6.9) as received.
  payload: e.any(),
  receivedAt: e.date(),
  // Who uploaded it, and the driver when that is certain
  // (AUTHENTICATION_AND_FLEET_MANAGEMENT §10.9).
  recordedByAccountId: AccountField,
  driverMemberId: e.optional(
    // `null` first: the id validator would turn null into a new random id.
    e.or([e.null(), e.instanceOf(ObjectId, { instantiate: true })]),
  ),
  // Tombstone (NO1): set when the user deletes the trip; never cleared.
  deletedAt: NullableDate(),
  ...TimestampFields,
});

export const TripModel = Mongo.model("trip", TripSchema);
touchUpdatedAt(TripModel);

TripModel.createIndex(
  {
    key: { vehicleKey: 1, tripId: 1 },
    name: "trip_vehicle_unique",
    unique: true,
  },
  {
    key: { vehicleKey: 1, startedAt: -1 },
    name: "trip_vehicle_time",
  },
  {
    key: { driverMemberId: 1, startedAt: 1 },
    name: "trip_driver_time",
  },
  {
    // N13 `since` reads and the NO2 version (latest receivedAt).
    key: { vehicleKey: 1, receivedAt: 1 },
    name: "trip_vehicle_received",
  },
);

export const LiveRecordingSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  recordingId: NullableString(),
  startedAt: NullableDate(),
  endedAt: NullableDate(),
  sampleCount: e.number().int().min(0),
  payload: e.any(),
  ...TimestampFields,
});

export const LiveRecordingModel = Mongo.model(
  "liveRecording",
  LiveRecordingSchema,
);
touchUpdatedAt(LiveRecordingModel);

LiveRecordingModel.createIndex(
  {
    key: { vehicleKey: 1, recordingId: 1 },
    name: "live_recording_unique",
    unique: true,
    partialFilterExpression: { recordingId: { $type: "string" } },
  },
  {
    key: { vehicleKey: 1, startedAt: -1 },
    name: "live_recording_time",
  },
  {
    key: { createdAt: 1 },
    name: "live_recording_ttl",
    expireAfterSeconds: 180 * 86400,
  },
);

/* -------------------------------------------------------------------------- */
/* Notifications (N15–N16)                                                    */
/* -------------------------------------------------------------------------- */

export const NotificationTypes = [
  "newFault",
  "recurringFault",
  "criticalFault",
  "faultStatusChanged",
  "highCoolantTemp",
  "highOilTemp",
  "lowBatteryVoltage",
  "highBatteryVoltage",
  "chargingSystemSuspected",
  "lowFuel",
  "abnormalReading",
  "maintenanceUpcoming",
  "maintenanceOverdue",
  "deviceDisconnected",
  "vehicleCommunicationLost",
  "healthScoreDropped",
  "baselineDeviation",
  // Server only, for fleet vehicles (AUTHENTICATION_AND_FLEET_MANAGEMENT
  // §14.2).
  "tripCompleted",
] as const;

export const NotificationSeverities = [
  "critical",
  "high",
  "medium",
  "low",
  "info",
] as const;

export const NotificationOrigins = ["local", "backend"] as const;

export const HealthNotificationSchema = e.object({
  _id: IdField,
  // Unique per vehicle (VM3: `(vehicleId, id)`), not globally.
  notificationId: e.string().min(1).max(200),
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  type: e.in([...NotificationTypes]),
  severity: e.in([...NotificationSeverities]),
  title: e.string().min(1).max(300),
  body: e.optional(e.string().max(3000)).default(""),
  read: e.optional(e.boolean()).default(false),
  // Server-generated alerts only: unique per vehicle (one alert per event).
  dedupeKey: NullableString(),
  // Locally detected alerts (VM3): the app's condition key. It repeats after
  // a cooldown, so it is stored outside the unique `dedupeKey` index.
  clientDedupeKey: NullableString(),
  // Missing on documents written before VM3 = "backend".
  origin: e.optional(e.in([...NotificationOrigins])),
  link: e.optional(e.or([
    e.null(),
    e.object({ kind: e.string().max(40), ref: e.string().max(300) }),
  ])),
  conditionKey: NullableString(),
  dtcCode: NullableString(),
  system: NullableString(),
  recommendation: NullableString(),
  sensorValue: NullableNumber(),
  sensorUnit: NullableString(),
  odometerKm: NullableNumber(),
  acknowledgedAt: NullableDate(),
  resolvedAt: NullableDate(),
  resolutionNote: NullableString(),
  // LIVE_DATA_MONITORING §3.2: stored and returned as-is.
  anomaly: e.optional(e.or([e.null(), e.any()])),
  relatedConditionKeys: e.optional(e.array(e.string().max(100)).max(20)),
  // Last read/acknowledged/resolved change, for `GET …/notifications?since=`.
  stateChangedAt: NullableDate(),
  ...TimestampFields,
});

export const HealthNotificationModel = Mongo.model(
  "healthNotification",
  HealthNotificationSchema,
);
touchUpdatedAt(HealthNotificationModel);

/**
 * The legacy global `notification_id_unique` index is dropped by
 * `ensureMonitoringIndexes` (controllers/health-monitoring.ts): ids are
 * client-generated since VM3 and only unique per vehicle.
 */
export const LegacyNotificationIndexes = ["notification_id_unique"];

export const NotificationIndexes: any[] = [
  {
    key: { vehicleKey: 1, notificationId: 1 },
    name: "notification_vehicle_id_unique",
    unique: true,
  },
  {
    key: { vehicleKey: 1, dedupeKey: 1 },
    name: "notification_dedupe_unique",
    unique: true,
    partialFilterExpression: { dedupeKey: { $type: "string" } },
  },
  {
    key: { vehicleKey: 1, createdAt: -1 },
    name: "notification_vehicle_time",
  },
  {
    key: { vehicleKey: 1, stateChangedAt: -1 },
    name: "notification_vehicle_state_time",
  },
  {
    key: { createdAt: 1 },
    name: "notification_ttl",
    expireAfterSeconds: 365 * 86400,
  },
];

HealthNotificationModel.createIndex(...NotificationIndexes);

/* -------------------------------------------------------------------------- */
/* Capability snapshots (N17)                                                 */
/* -------------------------------------------------------------------------- */

export const CapabilitySnapshotSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  version: e.number().int().min(1),
  reportedAt: e.date(),
  scanId: NullableString(),
  // §6.17 payload as received.
  payload: e.any(),
  ...TimestampFields,
});

export const CapabilitySnapshotModel = Mongo.model(
  "capabilitySnapshot",
  CapabilitySnapshotSchema,
);

CapabilitySnapshotModel.createIndex(
  {
    key: { vehicleKey: 1, version: 1 },
    name: "capability_version_unique",
    unique: true,
  },
);

/* -------------------------------------------------------------------------- */
/* Trip routes (TRIP_ROUTE_AND_TELEMETRY_BACKEND_REQUIREMENTS.md NR1–NR4)     */
/* -------------------------------------------------------------------------- */

/**
 * One uploaded part of a trip's route. Points are stored gzip-compressed and
 * encrypted (AES-256-GCM, `iv` + `data`); only the part's time range and
 * point count are stored in the clear, for ordering checks.
 *
 * Deliberately NOT in `ExtendedVehicleModels`: identity migration (H6) does
 * not require a token, so routes are never moved to another vehicle key.
 * Vehicle deletion (H7) deletes them explicitly.
 */
export const TripRoutePartSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  tripId: e.string().min(1).max(200),
  part: e.number().int().min(0).max(999),
  source: e.string().min(1).max(60),
  last: e.boolean(),
  pointCount: e.number().int().min(1).max(1000),
  firstAt: e.date(),
  lastAt: e.date(),
  iv: e.string().min(1).max(64),
  data: e.string().min(1).max(2_000_000),
  ...TimestampFields,
});

export const TripRoutePartModel = Mongo.model(
  "tripRoutePart",
  TripRoutePartSchema,
);
touchUpdatedAt(TripRoutePartModel);

TripRoutePartModel.createIndex(
  {
    key: { vehicleKey: 1, tripId: 1, part: 1 },
    name: "trip_route_part_unique",
    unique: true,
  },
);

/**
 * Every collection above that is keyed by `vehicleKey`; used by vehicle
 * deletion (H7) and identity migration (H6).
 */
export const ExtendedVehicleModels = [
  DtcReadModel,
  DtcClearEventModel,
  IdempotencyRecordModel,
  MultiSessionAnalysisModel,
  HealthScoreModel,
  BaselineCollectionModel,
  BaselineVersionModel,
  MaintenancePlanModel,
  OdometerReadingModel,
  TripModel,
  LiveRecordingModel,
  HealthNotificationModel,
  CapabilitySnapshotModel,
  // AI Vehicle Assistant conversations, messages, requests and feedback.
  ...AssistantVehicleModels,
  // Notification preferences, alert thresholds, vehicle images and sensor
  // anomaly episodes (vehicle and live-data monitoring).
  ...MonitoringVehicleModels,
];

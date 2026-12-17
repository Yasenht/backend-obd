// deno-lint-ignore-file no-explicit-any
/**
 * Validation of the HealthBackendApi payloads (BACKEND_API_REQUIREMENTS.md
 * §6.7, §6.9–§6.11, §6.13, §6.16, §6.17). Every function throws the standard
 * error envelope (`422 INVALID_FIELD` unless stated) and never writes.
 *
 * Unknown extra fields are ignored (forward compatibility, §2.11); unknown
 * enum values on write endpoints are rejected (§11).
 */
import {
  isFiniteNumber,
  isPlainObject,
  optionalTimestamp,
  reject,
  requireTimestamp,
} from "@Helpers/health-api.ts";
import { SensorKeys } from "@Models/health.ts";
import { AmbientBands, OperatingConditions } from "@Helpers/baseline.ts";

const invalid = (field: string, message: string): never =>
  reject(422, "INVALID_FIELD", `${field} ${message}.`, field);

export const requireString = (
  value: unknown,
  field: string,
  max: number,
): string => {
  if (typeof value !== "string" || !value.trim()) {
    return invalid(field, "is required");
  }

  if (value.length > max) {
    return invalid(field, `cannot exceed ${max} characters`);
  }

  return value.trim();
};

export const optionalString = (
  value: unknown,
  field: string,
  max: number,
): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return invalid(field, "must be a string");
  if (value.length > max) {
    return invalid(field, `cannot exceed ${max} characters`);
  }

  return value;
};

export const requireEnum = <T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): T => {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    return invalid(field, `must be one of: ${allowed.join(", ")}`);
  }

  return value as T;
};

export const optionalEnum = <T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): T | null =>
  value === undefined || value === null
    ? null
    : requireEnum(value, field, allowed);

/** A finite number within bounds, or null/undefined (→ null, i.e. unknown). */
export const optionalNumber = (
  value: unknown,
  field: string,
  bounds: { min?: number; max?: number; int?: boolean; exclusiveMin?: number } =
    {},
): number | null => {
  if (value === undefined || value === null) return null;

  if (!isFiniteNumber(value)) return invalid(field, "must be a finite number");
  if (bounds.int && !Number.isInteger(value)) {
    return invalid(field, "must be an integer");
  }
  if (bounds.min !== undefined && value < bounds.min) {
    return invalid(field, `must be >= ${bounds.min}`);
  }
  if (bounds.exclusiveMin !== undefined && value <= bounds.exclusiveMin) {
    return invalid(field, `must be > ${bounds.exclusiveMin}`);
  }
  if (bounds.max !== undefined && value > bounds.max) {
    return invalid(field, `must be <= ${bounds.max}`);
  }

  return value;
};

export const requireNumber = (
  value: unknown,
  field: string,
  bounds: Parameters<typeof optionalNumber>[2] = {},
): number => {
  if (value === undefined || value === null) {
    return invalid(field, "is required");
  }

  return optionalNumber(value, field, bounds) as number;
};

const optionalRatio = (value: unknown, field: string) =>
  optionalNumber(value, field, { min: 0, max: 1 });

const stringArray = (
  value: unknown,
  field: string,
  options: { max: number; itemMax: number; required?: boolean },
): string[] => {
  if (value === undefined || value === null) {
    return options.required ? invalid(field, "is required") : [];
  }

  if (!Array.isArray(value)) return invalid(field, "must be an array");
  if (value.length > options.max) {
    return invalid(field, `cannot contain more than ${options.max} items`);
  }

  return value.map((item, index) =>
    requireString(item, `${field}[${index}]`, options.itemMax)
  );
};

const optionalObject = (value: unknown, field: string) => {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) return invalid(field, "must be an object");
  return value;
};

export const OdometerSources = ["ecu", "manual", "estimated"] as const;

/* -------------------------------------------------------------------------- */
/* §6.13 Multi-session analysis request                                       */
/* -------------------------------------------------------------------------- */

export const ScanModes = [
  "firstConnection",
  "dtcScan",
  "freezeFrame",
  "liveSnapshot",
  "manual",
  "comprehensive",
] as const;

export const validateMultiSessionRequest = (raw: Record<string, any>) => {
  if (raw.schema !== "multi_session_analysis_request.v1") {
    reject(
      422,
      "UNSUPPORTED_SCHEMA",
      "schema must be 'multi_session_analysis_request.v1'.",
      "schema",
    );
  }

  const RequestId = requireString(raw.requestId, "requestId", 200);
  requireString(raw.vehicleId, "vehicleId", 300);
  const Language = optionalString(raw.language, "language", 35) || "ar";

  if (!Array.isArray(raw.sessions)) {
    return invalid("sessions", "must be an array");
  }

  if (raw.sessions.length > 20) {
    return invalid("sessions", "cannot contain more than 20 sessions");
  }

  const Ids = new Set<string>();

  raw.sessions.forEach((session: any, index: number) => {
    const Field = `sessions[${index}]`;

    if (!isPlainObject(session)) invalid(Field, "must be an object");

    const Id = requireString(session.id, `${Field}.id`, 120);

    if (Ids.has(Id)) {
      reject(
        422,
        "DUPLICATE_SESSION_ID",
        `Session id '${Id}' appears more than once.`,
        `${Field}.id`,
      );
    }

    Ids.add(Id);
    requireEnum(
      session.status,
      `${Field}.status`,
      [
        "completed",
        "partial",
        "failed",
      ] as const,
    );
    requireTimestamp(session.startedAt, `${Field}.startedAt`);
    optionalTimestamp(session.completedAt, `${Field}.completedAt`);
  });

  const Usable = raw.sessions.filter((session: any) =>
    session.status !== "failed"
  );

  if (raw.sessions.length < 2 || Usable.length < 2) {
    reject(
      422,
      "INSUFFICIENT_SESSIONS",
      "At least two sessions that did not fail are required.",
      "sessions",
    );
  }

  return {
    requestId: RequestId,
    language: Language,
    sessionIds: raw.sessions.map((session: any) => String(session.id).trim()),
  };
};

/* -------------------------------------------------------------------------- */
/* §6.7 Baseline collection                                                   */
/* -------------------------------------------------------------------------- */

const validateStats = (stats: any, field: string) => {
  if (!isPlainObject(stats)) invalid(field, "must be an object");

  requireEnum(stats.sensorKey, `${field}.sensorKey`, SensorKeys);
  optionalString(stats.unit, `${field}.unit`, 40);
  requireEnum(stats.condition, `${field}.condition`, OperatingConditions);
  requireEnum(stats.ambient, `${field}.ambient`, AmbientBands);

  const Count = requireNumber(stats.count, `${field}.count`, {
    min: 0,
    int: true,
  });
  const Mean = optionalNumber(stats.mean, `${field}.mean`);
  const M2 = requireNumber(stats.m2, `${field}.m2`, { min: 0 });
  const Min = optionalNumber(stats.min, `${field}.min`);
  const Max = optionalNumber(stats.max, `${field}.max`);

  optionalNumber(stats.variance, `${field}.variance`, { min: 0 });
  optionalNumber(stats.stdDev, `${field}.stdDev`, { min: 0 });
  optionalTimestamp(stats.firstAt, `${field}.firstAt`);
  optionalTimestamp(stats.lastAt, `${field}.lastAt`);
  stringArray(stats.sessionIds, `${field}.sessionIds`, {
    max: 50,
    itemMax: 200,
  });

  const DayKeys = stringArray(stats.dayKeys, `${field}.dayKeys`, {
    max: 60,
    itemMax: 10,
  });

  DayKeys.forEach((day, index) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      invalid(`${field}.dayKeys[${index}]`, "must be YYYY-MM-DD");
    }
  });

  const Inconsistent = (message: string) =>
    reject(422, "INCONSISTENT_STATISTICS", `${field}: ${message}.`, field);

  if (Count === 0) {
    if (Mean !== null) Inconsistent("mean must be null when count is 0");
    if (M2 !== 0) Inconsistent("m2 must be 0 when count is 0");
    return;
  }

  if (Mean === null) Inconsistent("mean is required when count > 0");
  if (Min !== null && Max !== null && Min > Max) {
    Inconsistent("min cannot exceed max");
  }
  if (Min !== null && (Mean as number) < Min - 1e-9) {
    Inconsistent("mean cannot be below min");
  }
  if (Max !== null && (Mean as number) > Max + 1e-9) {
    Inconsistent("mean cannot exceed max");
  }
};

export const validateBaselineBatch = (raw: Record<string, any>) => {
  if (raw.schemaVersion !== 1) {
    reject(
      422,
      "UNSUPPORTED_SCHEMA",
      "schemaVersion must be 1.",
      "schemaVersion",
    );
  }

  const CollectionId = requireString(raw.collectionId, "collectionId", 200);
  requireString(raw.vehicleId, "vehicleId", 300);

  const WindowStartedAt = requireTimestamp(
    raw.windowStartedAt,
    "windowStartedAt",
  );
  const GeneratedAt = requireTimestamp(raw.generatedAt, "generatedAt");
  const From = optionalTimestamp(raw.collectedFrom, "collectedFrom");
  const To = optionalTimestamp(raw.collectedTo, "collectedTo");

  if (From && To && From > To) {
    invalid("collectedTo", "cannot be before collectedFrom");
  }

  optionalNumber(raw.odometerKm, "odometerKm", { min: 0, max: 2_000_000 });
  optionalEnum(raw.odometerSource, "odometerSource", OdometerSources);
  optionalTimestamp(raw.odometerRecordedAt, "odometerRecordedAt");
  optionalString(raw.appVersion, "appVersion", 60);

  for (const Field of ["aggregates", "faultContextAggregates"]) {
    const Value = raw[Field] ?? [];

    if (!Array.isArray(Value)) invalid(Field, "must be an array");
    if (Value.length > 2000) {
      invalid(Field, "cannot contain more than 2000 items");
    }

    Value.forEach((stats: any, index: number) =>
      validateStats(stats, `${Field}[${index}]`)
    );
  }

  for (
    const Field of [
      "excludedInvalidCount",
      "excludedDuringFaultCount",
      "excludedIneligibleConditionCount",
      "acceptedSampleCount",
    ]
  ) {
    optionalNumber(raw[Field], Field, { min: 0, int: true });
  }

  stringArray(raw.activeFaultCodes, "activeFaultCodes", {
    max: 500,
    itemMax: 16,
  });
  stringArray(raw.faultCodesSeenInWindow, "faultCodesSeenInWindow", {
    max: 500,
    itemMax: 16,
  });
  optionalNumber(raw.localCompleteness, "localCompleteness", {
    min: 0,
    max: 1,
  });
  optionalEnum(
    raw.localStatus,
    "localStatus",
    [
      "notStarted",
      "collecting",
      "provisional",
      "sufficientForSubmission",
    ] as const,
  );

  const Targets = optionalObject(raw.collectionTargets, "collectionTargets");

  if (Targets) {
    for (
      const Field of ["targetSamples", "targetDays", "minReferenceSamples"]
    ) {
      optionalNumber(Targets[Field], `collectionTargets.${Field}`, {
        min: 1,
        int: true,
      });
    }
  }

  return {
    collectionId: CollectionId,
    windowStartedAt: WindowStartedAt,
    generatedAt: GeneratedAt,
  };
};

/* -------------------------------------------------------------------------- */
/* §6.10 Maintenance plan                                                     */
/* -------------------------------------------------------------------------- */

export const MaintenanceCategories = [
  "engineOil",
  "oilFilter",
  "airFilter",
  "fuelFilter",
  "cabinAirFilter",
  "transmissionFluid",
  "sparkPlugs",
  "coolant",
  "brakeFluid",
  "brakeService",
  "battery",
  "tireReplacement",
  "tireRotation",
  "belts",
  "custom",
] as const;

export const validateOdometerEntry = (entry: any, field: string) => {
  if (!isPlainObject(entry)) invalid(field, "must be an object");

  return {
    km: requireNumber(entry.km, `${field}.km`, { min: 0, max: 2_000_000 }),
    source: requireEnum(entry.source, `${field}.source`, OdometerSources),
    recordedAt: requireTimestamp(entry.recordedAt, `${field}.recordedAt`),
  };
};

export const validateMaintenancePlan = (raw: Record<string, any>) => {
  if (raw.schema !== "maintenance_plan.v1") {
    reject(
      422,
      "UNSUPPORTED_SCHEMA",
      "schema must be 'maintenance_plan.v1'.",
      "schema",
    );
  }

  requireString(raw.vehicleId, "vehicleId", 300);
  const GeneratedAt = optionalTimestamp(raw.generatedAt, "generatedAt");

  if (!Array.isArray(raw.items)) invalid("items", "must be an array");
  if (raw.items.length > 200) {
    invalid("items", "cannot contain more than 200 items");
  }

  const Ids = new Set<string>();

  const Items = raw.items.map((item: any, index: number) => {
    const Field = `items[${index}]`;
    if (!isPlainObject(item)) invalid(Field, "must be an object");

    const Id = requireString(item.id, `${Field}.id`, 120);
    if (Ids.has(Id)) {
      reject(
        422,
        "DUPLICATE_ITEM_ID",
        `Plan item id '${Id}' appears more than once.`,
        `${Field}.id`,
      );
    }
    Ids.add(Id);

    const LastServiceAt = optionalTimestamp(
      item.lastServiceAt,
      `${Field}.lastServiceAt`,
    );

    if (typeof item.enabled !== "boolean") {
      invalid(`${Field}.enabled`, "must be a boolean");
    }

    const Notes = optionalString(item.notes, `${Field}.notes`, 2000);
    const CustomTitle = optionalString(
      item.customTitle,
      `${Field}.customTitle`,
      200,
    );

    return {
      id: Id,
      ...(item.vehicleId !== undefined ? { vehicleId: item.vehicleId } : {}),
      category: requireEnum(
        item.category,
        `${Field}.category`,
        MaintenanceCategories,
      ),
      ...(CustomTitle ? { customTitle: CustomTitle } : {}),
      intervalKm: optionalNumber(item.intervalKm, `${Field}.intervalKm`, {
        exclusiveMin: 0,
        max: 2_000_000,
      }),
      intervalMonths: optionalNumber(
        item.intervalMonths,
        `${Field}.intervalMonths`,
        { exclusiveMin: 0, max: 600, int: true },
      ),
      lastServiceKm: optionalNumber(
        item.lastServiceKm,
        `${Field}.lastServiceKm`,
        { min: 0, max: 2_000_000 },
      ),
      lastServiceAt: LastServiceAt ? LastServiceAt.toISOString() : null,
      lastServiceOdometerSource: optionalEnum(
        item.lastServiceOdometerSource,
        `${Field}.lastServiceOdometerSource`,
        OdometerSources,
      ),
      ...(Notes ? { notes: Notes } : {}),
      enabled: item.enabled as boolean,
    };
  });

  const History = raw.odometerHistory ?? [];
  if (!Array.isArray(History)) invalid("odometerHistory", "must be an array");
  if (History.length > 5000) {
    invalid("odometerHistory", "cannot contain more than 5000 readings");
  }

  return {
    generatedAt: GeneratedAt,
    items: Items,
    odometerHistory: History.map((entry: any, index: number) =>
      validateOdometerEntry(entry, `odometerHistory[${index}]`)
    ),
  };
};

/** Dedupe by `recordedAt + km + source`; never drops server history. */
export const mergeOdometerHistory = (
  existing: Array<{ km: number; source: string; recordedAt: string | Date }>,
  incoming: Array<{ km: number; source: string; recordedAt: Date }>,
) => {
  const ByKey = new Map<
    string,
    { km: number; source: string; recordedAt: string }
  >();

  for (const Entry of [...existing, ...incoming]) {
    const RecordedAt = new Date(Entry.recordedAt).toISOString();
    ByKey.set(`${RecordedAt}|${Entry.km}|${Entry.source}`, {
      km: Entry.km,
      source: Entry.source,
      recordedAt: RecordedAt,
    });
  }

  return Array.from(ByKey.values())
    .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))
    .slice(-5000);
};

/* -------------------------------------------------------------------------- */
/* §6.11 Odometer reading                                                     */
/* -------------------------------------------------------------------------- */

export const validateOdometerReading = (raw: Record<string, any>) => ({
  ...validateOdometerEntry(raw, "body"),
  note: optionalString(raw.note, "note", 500),
});

/* -------------------------------------------------------------------------- */
/* §6.9 Trip                                                                  */
/* -------------------------------------------------------------------------- */

export const validateTrip = (raw: Record<string, any>) => {
  if (raw.schema !== "trip_summary_v1") {
    reject(
      422,
      "UNSUPPORTED_SCHEMA",
      "schema must be 'trip_summary_v1'.",
      "schema",
    );
  }

  const TripId = requireString(raw.trip_id, "trip_id", 200);
  requireString(raw.vehicle_id, "vehicle_id", 300);

  const StartedAt = requireTimestamp(raw.started_at, "started_at");
  const EndedAt = optionalTimestamp(raw.ended_at, "ended_at");

  if (EndedAt && EndedAt < StartedAt) {
    invalid("ended_at", "cannot be before started_at");
  }

  // Known values: userStopped, engineOff, connectionLost, appClosed, unknown,
  // deviceDisconnected, ecuConnectionLost. Newer app values are kept as text
  // (TRIP_ROUTE_AND_TELEMETRY_BACKEND_REQUIREMENTS.md §3).
  requireString(raw.end_reason, "end_reason", 40);
  requireNumber(raw.duration_s, "duration_s", { min: 0, int: true });

  const Completeness = requireEnum(
    raw.completeness,
    "completeness",
    [
      "complete",
      "partial",
      "insufficient",
    ] as const,
  );

  stringArray(raw.completeness_reasons, "completeness_reasons", {
    max: 50,
    itemMax: 500,
  });

  const Distance = optionalObject(raw.distance, "distance");
  if (Distance) {
    optionalNumber(Distance.km, "distance.km", { min: 0 });
    optionalRatio(Distance.coverage_ratio, "distance.coverage_ratio");
    optionalString(Distance.method, "distance.method", 60);
  }

  const Speed = optionalObject(raw.speed, "speed");
  if (Speed) {
    optionalNumber(Speed.average_kph, "speed.average_kph", { min: 0 });
    optionalNumber(Speed.max_kph, "speed.max_kph", { min: 0 });
  }

  const Time = optionalObject(raw.time, "time");
  if (Time) {
    for (const Field of ["moving_s", "idle_s", "engine_run_s"]) {
      optionalNumber(Time[Field], `time.${Field}`, { min: 0, int: true });
    }
  }

  const Coolant = optionalObject(raw.coolant, "coolant");
  if (Coolant) {
    optionalNumber(Coolant.max_c, "coolant.max_c");
    optionalNumber(Coolant.avg_c, "coolant.avg_c");
  }

  const Fuel = optionalObject(raw.fuel, "fuel");
  if (Fuel) {
    optionalNumber(Fuel.used_l, "fuel.used_l", { min: 0 });
    optionalNumber(Fuel.estimate_l, "fuel.estimate_l", { min: 0 });
    optionalRatio(Fuel.coverage_ratio, "fuel.coverage_ratio");
    optionalString(Fuel.used_method, "fuel.used_method", 60);
    optionalString(Fuel.type, "fuel.type", 40);
    for (const Field of ["start_level_pct", "end_level_pct"]) {
      optionalNumber(Fuel[Field], `fuel.${Field}`, { min: 0, max: 100 });
    }
    optionalBoolean(Fuel.refuel_detected, "fuel.refuel_detected");
  }

  const Quality = optionalObject(raw.data_quality, "data_quality");
  if (Quality) {
    optionalNumber(Quality.sample_count, "data_quality.sample_count", {
      min: 0,
      int: true,
    });
    optionalNumber(Quality.gap_count, "data_quality.gap_count", {
      min: 0,
      int: true,
    });
    optionalRatio(Quality.coverage_ratio, "data_quality.coverage_ratio");
  }

  stringArray(raw.dtc_codes, "dtc_codes", { max: 500, itemMax: 16 });
  stringArray(raw.abnormal_readings, "abnormal_readings", {
    max: 500,
    itemMax: 500,
  });

  const Conditions = optionalObject(raw.condition_seconds, "condition_seconds");
  if (Conditions) {
    for (const [Key, Value] of Object.entries(Conditions)) {
      requireEnum(Key, `condition_seconds.${Key}`, OperatingConditions);
      optionalNumber(Value, `condition_seconds.${Key}`, { min: 0 });
    }
  }

  const Odometer = optionalObject(raw.odometer, "odometer");
  if (Odometer) {
    optionalNumber(Odometer.start_km, "odometer.start_km", {
      min: 0,
      max: 2_000_000,
    });
    optionalNumber(Odometer.end_km, "odometer.end_km", {
      min: 0,
      max: 2_000_000,
    });
    optionalEnum(
      Odometer.start_source,
      "odometer.start_source",
      OdometerSources,
    );
    optionalEnum(Odometer.end_source, "odometer.end_source", OdometerSources);
  }

  // Summary only: coordinates are uploaded through the route endpoints.
  const Gps = optionalObject(raw.gps, "gps");
  if (Gps) {
    optionalBoolean(Gps.available, "gps.available");
    optionalString(Gps.note, "gps.note", 500);
    optionalString(Gps.source, "gps.source", 60);
    for (const Field of ["point_count", "gap_count"]) {
      optionalNumber(Gps[Field], `gps.${Field}`, { min: 0, int: true });
    }
  }

  return { tripId: TripId, startedAt: StartedAt, completeness: Completeness };
};

/** A boolean, or null/undefined (→ null, i.e. unknown). */
const optionalBoolean = (value: unknown, field: string): boolean | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") invalid(field, "must be a boolean");
  return value as boolean;
};

/**
 * §3: `odometer.start_km` (and its source) never changes after it was first
 * saved with a value. A later version of the trip keeps the stored one.
 */
export const keepTripOdometerStart = (
  stored: Record<string, any> | null | undefined,
  incoming: Record<string, any>,
) => {
  const Start = stored?.odometer?.start_km;
  if (Start === undefined || Start === null) return incoming;

  return {
    ...incoming,
    odometer: {
      ...(isPlainObject(incoming.odometer) ? incoming.odometer : {}),
      start_km: Start,
      start_source: stored!.odometer.start_source ?? null,
    },
  };
};

/* -------------------------------------------------------------------------- */
/* §6.16 Live recording                                                       */
/* -------------------------------------------------------------------------- */

export const MaxLiveSamples = 20_000;

export const validateLiveRecording = (raw: Record<string, any>) => {
  const RecordingId = optionalString(
    raw.recordingId ?? raw.id,
    "recordingId",
    200,
  );
  requireString(raw.vehicleId, "vehicleId", 300);

  const StartedAt = requireTimestamp(raw.startedAt, "startedAt");
  const EndedAt = optionalTimestamp(raw.endedAt, "endedAt");

  if (EndedAt && EndedAt < StartedAt) {
    invalid("endedAt", "cannot be before startedAt");
  }

  const SampleCount = requireNumber(raw.sampleCount, "sampleCount", {
    min: 0,
    int: true,
  });

  optionalString(raw.firmware, "firmware", 200);
  optionalNumber(raw.downsampleStep, "downsampleStep", { min: 1, int: true });

  const Summary = optionalObject(raw.summary, "summary");
  if (Summary) {
    for (const [Key, Value] of Object.entries(Summary)) {
      if (!isPlainObject(Value)) invalid(`summary.${Key}`, "must be an object");
      for (const Field of ["min", "max", "avg"]) {
        optionalNumber((Value as any)[Field], `summary.${Key}.${Field}`);
      }
      optionalNumber((Value as any).count, `summary.${Key}.count`, {
        min: 0,
        int: true,
      });
    }
  }

  const Samples = raw.samples ?? [];
  if (!Array.isArray(Samples)) invalid("samples", "must be an array");

  if (Samples.length > MaxLiveSamples) {
    reject(
      413,
      "TOO_MANY_SAMPLES",
      `A recording cannot contain more than ${MaxLiveSamples} samples.`,
      "samples",
    );
  }

  Samples.forEach((sample: any, index: number) => {
    const Field = `samples[${index}]`;
    if (!isPlainObject(sample)) invalid(Field, "must be an object");

    requireTimestamp(sample.at, `${Field}.at`);

    if (!isPlainObject(sample.values)) {
      invalid(`${Field}.values`, "must be an object");
    }

    for (const [Key, Value] of Object.entries(sample.values)) {
      // Only values actually read are present; each must be a real number.
      if (!isFiniteNumber(Value)) {
        invalid(`${Field}.values.${Key}`, "must be a finite number");
      }
    }
  });

  return {
    recordingId: RecordingId,
    startedAt: StartedAt,
    endedAt: EndedAt,
    sampleCount: SampleCount,
  };
};

/* -------------------------------------------------------------------------- */
/* §6.17 Capabilities                                                         */
/* -------------------------------------------------------------------------- */

export const VehicleSystemIds = [
  "engine",
  "fuel",
  "ignition",
  "emissions",
  "cooling",
  "transmission",
  "electrical",
  "abs",
  "srs",
  "stability",
  "steering",
  "tpms",
  "body",
  "network",
  "hybrid",
] as const;

export const SystemScanStates = [
  "noFaults",
  "faultDetected",
  "inspectionRequired",
  "unsupported",
  "communicationFailed",
  "notScanned",
] as const;

export const validateCapabilities = (raw: Record<string, any>) => {
  requireString(raw.vehicleId, "vehicleId", 300);

  const ReportedAt = requireTimestamp(
    raw.updatedAt ?? raw.reportedAt,
    "updatedAt",
  );

  const Firmware = optionalObject(raw.firmware, "firmware");
  if (Firmware) {
    optionalNumber(Firmware.protocolVersion, "firmware.protocolVersion", {
      min: 0,
      int: true,
    });
    optionalObject(Firmware.capabilities, "firmware.capabilities");
  }

  if (
    raw.legacyFirmware !== undefined && typeof raw.legacyFirmware !== "boolean"
  ) {
    invalid("legacyFirmware", "must be a boolean");
  }

  optionalString(raw.protocol, "protocol", 200);

  const Pids = raw.supportedPids ?? [];
  if (!Array.isArray(Pids) || Pids.length > 512) {
    invalid("supportedPids", "must be an array of at most 512 PIDs");
  }
  Pids.forEach((pid: unknown, index: number) =>
    requireNumber(pid, `supportedPids[${index}]`, {
      min: 0,
      max: 0xffff,
      int: true,
    })
  );

  const Ecus = raw.ecus ?? [];
  if (!Array.isArray(Ecus) || Ecus.length > 64) {
    invalid("ecus", "must be an array of at most 64 ECUs");
  }
  Ecus.forEach((ecu: any, index: number) => {
    if (!isPlainObject(ecu)) invalid(`ecus[${index}]`, "must be an object");
    requireString(ecu.id, `ecus[${index}].id`, 40);
  });

  const Systems = raw.systems ?? [];
  if (!Array.isArray(Systems) || Systems.length > 64) {
    invalid("systems", "must be an array of at most 64 systems");
  }
  Systems.forEach((system: any, index: number) => {
    if (!isPlainObject(system)) {
      invalid(`systems[${index}]`, "must be an object");
    }
    requireEnum(system.system, `systems[${index}].system`, VehicleSystemIds);
    requireEnum(system.state, `systems[${index}].state`, SystemScanStates);
  });

  return {
    reportedAt: ReportedAt,
    scanId: optionalString(raw.scanId, "scanId", 120),
  };
};

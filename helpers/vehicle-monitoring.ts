// deno-lint-ignore-file no-explicit-any
/**
 * Validation and presentation for VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md
 * (VM2–VM9) and LIVE_DATA_MONITORING_BACKEND_REQUIREMENTS.md (LM1–LM3).
 *
 * Every validator works on a parsed JSON body and either returns a clean
 * value or throws the standard error envelope:
 *  - `400 VALIDATION`  malformed shape, wrong type, unknown enum (VM)
 *  - `422 …`           semantic rules (timestamps, ranges, ordering, origin)
 */
import { Store } from "@Core/common/store.ts";
import { fail, getAccountId } from "@Helpers/health.ts";
import {
  isFiniteNumber,
  isPlainObject,
  jsonByteLength,
  parseIsoTimestamp,
  reject,
} from "@Helpers/health-api.ts";
import {
  NotificationSeverities,
  NotificationTypes,
} from "@Models/health-extended.ts";
import {
  AnomalyStatuses,
  OpenAnomalyStatuses,
} from "@Models/vehicle-monitoring.ts";

export const DtcCodePattern = /^[PCBU][0-9A-F]{4}$/;
const SensorKeyPattern = /^[a-z][a-z0-9_]{0,63}$/;
const Sha256Pattern = /^[0-9a-f]{64}$/;

/* -------------------------------------------------------------------------- */
/* Primitive checks                                                           */
/* -------------------------------------------------------------------------- */

export const invalid = (
  field: string,
  message: string,
  status = 400,
  code = "VALIDATION",
): never => reject(status, code, `${field} ${message}.`, field);

export const requireString = (
  value: unknown,
  field: string,
  max: number,
  options: { min?: number } = {},
): string => {
  if (typeof value !== "string") return invalid(field, "must be a string");
  const Value = value.trim();
  if (Value.length < (options.min ?? 1)) {
    return invalid(field, "is required");
  }
  if (Value.length > max) {
    return invalid(field, `cannot exceed ${max} characters`);
  }
  return Value;
};

export const optionalString = (
  value: unknown,
  field: string,
  max: number,
): string | null =>
  value === undefined || value === null
    ? null
    : requireString(value, field, max, { min: 0 }) || null;

export const requireBool = (value: unknown, field: string): boolean =>
  typeof value === "boolean" ? value : invalid(field, "must be a boolean");

export const optionalNumber = (
  value: unknown,
  field: string,
  options: { min?: number; max?: number; integer?: boolean } = {},
): number | null => {
  if (value === undefined || value === null) return null;
  return requireNumber(value, field, options);
};

export const requireNumber = (
  value: unknown,
  field: string,
  options: { min?: number; max?: number; integer?: boolean } = {},
): number => {
  if (!isFiniteNumber(value)) return invalid(field, "must be a finite number");
  if (options.integer && !Number.isInteger(value)) {
    return invalid(field, "must be an integer");
  }
  if (options.min !== undefined && value < options.min) {
    return invalid(field, `must be ≥ ${options.min}`, 422);
  }
  if (options.max !== undefined && value > options.max) {
    return invalid(field, `must be ≤ ${options.max}`, 422);
  }
  return value;
};

export const requireEnum = <T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  status = 400,
): T =>
  typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? value as T
    : invalid(field, `must be one of: ${allowed.join(", ")}`, status);

/** ISO-8601 with an offset, at most 5 minutes in the future (422). */
export const requireIso = (value: unknown, field: string): Date => {
  const Result = parseIsoTimestamp(value);
  if (!Result.ok) {
    return reject(422, Result.code, `${field} ${Result.message}.`, field);
  }
  return Result.date;
};

export const optionalIso = (value: unknown, field: string): Date | null =>
  value === undefined || value === null ? null : requireIso(value, field);

export const stringArray = (
  value: unknown,
  field: string,
  options: { maxItems: number; maxLength: number; pattern?: RegExp },
): string[] => {
  if (!Array.isArray(value)) return invalid(field, "must be an array");
  if (value.length > options.maxItems) {
    return invalid(field, `cannot contain more than ${options.maxItems} items`);
  }
  return value.map((item, index) => {
    const Item = requireString(item, `${field}[${index}]`, options.maxLength);
    if (options.pattern && !options.pattern.test(Item)) {
      invalid(`${field}[${index}]`, "has an invalid format");
    }
    return Item;
  });
};

const iso = (value: unknown) =>
  value instanceof Date
    ? value.toISOString()
    : value
    ? new Date(String(value)).toISOString()
    : null;

/* -------------------------------------------------------------------------- */
/* Rate limiting (VM §7, LM §10)                                              */
/* -------------------------------------------------------------------------- */

/**
 * Fixed-window limit per user (or anonymous caller) and vehicle. Responds
 * `429 RATE_LIMITED` with `Retry-After` in seconds.
 */
export const assertRateLimit = async (
  ctx: any,
  vehicleKey: string,
  scope: string,
  limit: number,
  windowMs: number,
) => {
  const Owner = getAccountId(ctx)?.toHexString() ?? "anonymous";
  const Window = Math.floor(Date.now() / windowMs);
  const Count = await Store.incr(
    `monitoring:rate:${scope}:${Owner}:${vehicleKey}:${Window}`,
    { expiresInMs: windowMs * 2 },
  );

  if (Count > limit) {
    const RetryAfter = Math.max(
      1,
      Math.ceil(((Window + 1) * windowMs - Date.now()) / 1000),
    );

    throw fail(
      429,
      "RATE_LIMITED",
      "تم تجاوز عدد الطلبات المسموح به لهذه المركبة. حاول لاحقاً.",
    ).header("Retry-After", String(RetryAfter));
  }
};

/* -------------------------------------------------------------------------- */
/* Vehicle notifications (VM §4.1, LM §3.2)                                   */
/* -------------------------------------------------------------------------- */

export const NotificationLinkKinds = [
  "fault",
  "sensor",
  "session",
  "maintenance",
  "device",
  "baseline",
  "healthScore",
] as const;

export const AnomalyTypes = [
  "aboveRange",
  "belowRange",
  "fluctuation",
  "rapidIncrease",
  "rapidDecrease",
  "relationship",
  "frozen",
  "invalid",
  "baselineDeviation",
  "gradualChange",
] as const;

export const RangeSources = [
  "user",
  "manufacturer",
  "ai",
  "baseline",
  "generic",
] as const;

/** §4.2 `SensorAnomalyDetails`: checked for shape, stored as received. */
const validateAnomalyDetails = (value: unknown, field: string) => {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) return invalid(field, "must be an object");
  if (jsonByteLength(value) > 4096) {
    return invalid(field, "cannot exceed 4 KB", 413, "PAYLOAD_TOO_LARGE");
  }

  requireString(value.sensorKey, `${field}.sensorKey`, 64);
  requireEnum(value.type, AnomalyTypes, `${field}.type`);
  optionalNumber(value.pid, `${field}.pid`, {
    min: 0,
    max: 255,
    integer: true,
  });

  for (
    const Key of [
      "expectedMin",
      "expectedMax",
      "previousValue",
      "baselineValue",
      "deviation",
    ]
  ) {
    optionalNumber(value[Key], `${field}.${Key}`);
  }

  optionalString(value.operatingCondition, `${field}.operatingCondition`, 100);
  optionalString(value.anomalyId, `${field}.anomalyId`, 200);

  if (value.relatedDtcs !== undefined && value.relatedDtcs !== null) {
    stringArray(value.relatedDtcs, `${field}.relatedDtcs`, {
      maxItems: 20,
      maxLength: 5,
      pattern: DtcCodePattern,
    });
  }

  if (value.rangeSource !== undefined && value.rangeSource !== null) {
    requireEnum(value.rangeSource, RangeSources, `${field}.rangeSource`);
  }

  return value;
};

export interface LocalNotification {
  id: string;
  doc: Record<string, unknown>;
}

/** VM3 body: a locally detected alert (`origin: "local"`). */
export const validateLocalNotification = (
  raw: Record<string, any>,
): LocalNotification => {
  if (raw.origin === "backend") {
    reject(
      422,
      "INVALID_ORIGIN",
      'origin must be "local" for alerts sent by the app.',
      "origin",
    );
  }

  requireEnum(raw.origin, ["local"] as const, "origin");

  const Id = requireString(raw.id, "id", 200);
  requireString(raw.vehicleId, "vehicleId", 300);

  let Link: { kind: string; ref: string } | null = null;

  if (raw.link !== undefined && raw.link !== null) {
    if (!isPlainObject(raw.link)) invalid("link", "must be an object");
    Link = {
      kind: requireEnum(raw.link.kind, NotificationLinkKinds, "link.kind"),
      ref: requireString(raw.link.ref, "link.ref", 300),
    };
  }

  const DtcCode = optionalString(raw.dtcCode, "dtcCode", 5)?.toUpperCase() ??
    null;
  if (DtcCode && !DtcCodePattern.test(DtcCode)) {
    invalid("dtcCode", "must match ^[PCBU][0-9A-F]{4}$");
  }

  const Read = raw.read === undefined || raw.read === null
    ? false
    : requireBool(raw.read, "read");

  const AcknowledgedAt = optionalIso(raw.acknowledgedAt, "acknowledgedAt");
  const ResolvedAt = optionalIso(raw.resolvedAt, "resolvedAt");

  return {
    id: Id,
    doc: {
      notificationId: Id,
      type: requireEnum(raw.type, NotificationTypes, "type"),
      severity: requireEnum(raw.severity, NotificationSeverities, "severity"),
      title: requireString(raw.title, "title", 200),
      body: requireString(raw.body, "body", 2000, { min: 0 }),
      createdAt: requireIso(raw.createdAt, "createdAt"),
      read: Read,
      clientDedupeKey: requireString(raw.dedupeKey, "dedupeKey", 200),
      origin: "local",
      link: Link,
      conditionKey: optionalString(raw.conditionKey, "conditionKey", 200),
      dtcCode: DtcCode,
      system: optionalString(raw.system, "system", 100),
      recommendation: optionalString(raw.recommendation, "recommendation", 500),
      sensorValue: optionalNumber(raw.sensorValue, "sensorValue"),
      sensorUnit: optionalString(raw.sensorUnit, "sensorUnit", 16),
      odometerKm: optionalNumber(raw.odometerKm, "odometerKm", { min: 0 }),
      acknowledgedAt: AcknowledgedAt,
      resolvedAt: ResolvedAt,
      resolutionNote: optionalString(raw.resolutionNote, "resolutionNote", 300),
      anomaly: validateAnomalyDetails(raw.anomaly, "anomaly"),
      relatedConditionKeys: raw.relatedConditionKeys === undefined ||
          raw.relatedConditionKeys === null
        ? []
        : stringArray(raw.relatedConditionKeys, "relatedConditionKeys", {
          maxItems: 20,
          maxLength: 100,
        }),
      stateChangedAt: AcknowledgedAt || ResolvedAt || Read ? new Date() : null,
    },
  };
};

export interface StateUpdate {
  read?: true;
  acknowledgedAt?: Date;
  resolvedAt?: Date;
}

/** VM4 body / one VM5 item. At least one field is required. */
export const validateStateUpdate = (
  raw: Record<string, any>,
  field = "",
): StateUpdate => {
  const Prefix = field ? `${field}.` : "";
  const Update: StateUpdate & { read?: boolean } = {};

  if (raw.read !== undefined && raw.read !== null) {
    // Fields only move forward: read=false is accepted and ignored.
    if (requireBool(raw.read, `${Prefix}read`)) Update.read = true;
  }

  const Acknowledged = optionalIso(
    raw.acknowledgedAt,
    `${Prefix}acknowledgedAt`,
  );
  const Resolved = optionalIso(raw.resolvedAt, `${Prefix}resolvedAt`);

  if (Acknowledged) Update.acknowledgedAt = Acknowledged;
  if (Resolved) Update.resolvedAt = Resolved;

  if (
    raw.read === undefined && raw.acknowledgedAt === undefined &&
    raw.resolvedAt === undefined
  ) {
    invalid(
      field || "body",
      "needs at least one of read, acknowledgedAt, resolvedAt",
    );
  }

  return Update as StateUpdate;
};

/**
 * Forward-only merge (VM4 rules): `read` false → true; each timestamp is set
 * once and the earliest value wins. Returns the `$set` to apply, or null when
 * nothing changes.
 */
export const mergeState = (existing: any, update: StateUpdate) => {
  const Set: Record<string, unknown> = {};

  if (update.read && !existing.read) Set.read = true;

  for (const Field of ["acknowledgedAt", "resolvedAt"] as const) {
    const Next = update[Field];
    if (!Next) continue;
    const Current = existing[Field] ? new Date(existing[Field]) : null;
    if (!Current || Next.getTime() < Current.getTime()) Set[Field] = Next;
  }

  if (!Object.keys(Set).length) return null;

  Set.stateChangedAt = new Date();
  return Set;
};

/* -------------------------------------------------------------------------- */
/* Notification preferences (VM §4.2)                                         */
/* -------------------------------------------------------------------------- */

export const ReminderMinutes = [5, 10, 15, 30] as const;

export const validatePreferences = (raw: Record<string, any>) => {
  requireString(raw.vehicleId, "vehicleId", 300);

  if (!isPlainObject(raw.enabledTypes)) {
    invalid("enabledTypes", "must be an object");
  }

  const Types = Object.entries(raw.enabledTypes as Record<string, unknown>);
  if (Types.length > 100) {
    invalid("enabledTypes", "cannot contain more than 100 keys");
  }

  // Unknown keys are kept as-is (§4.2); values must be booleans.
  const EnabledTypes: Record<string, boolean> = {};
  for (const [Key, Value] of Types) {
    if (!Key || Key.length > 64 || !/^[A-Za-z0-9_]+$/.test(Key)) {
      invalid(`enabledTypes.${Key.slice(0, 64)}`, "is not a valid type key");
    }
    EnabledTypes[Key] = requireBool(Value, `enabledTypes.${Key}`);
  }

  if (!isPlainObject(raw.delivery)) invalid("delivery", "must be an object");
  const Delivery = raw.delivery;

  if (
    Delivery.reminderMinutes !== null &&
    !(ReminderMinutes as readonly unknown[]).includes(Delivery.reminderMinutes)
  ) {
    invalid("delivery.reminderMinutes", "must be null, 5, 10, 15 or 30");
  }

  const UpdatedAt = requireIso(raw.updatedAt, "updatedAt");

  return {
    updatedAt: UpdatedAt,
    preferences: {
      enabledTypes: EnabledTypes,
      autoDtcScan: requireBool(raw.autoDtcScan, "autoDtcScan"),
      sensorMonitoring: requireBool(raw.sensorMonitoring, "sensorMonitoring"),
      backgroundMonitoring: requireBool(
        raw.backgroundMonitoring,
        "backgroundMonitoring",
      ),
      delivery: {
        systemNotifications: requireBool(
          Delivery.systemNotifications,
          "delivery.systemNotifications",
        ),
        sound: requireBool(Delivery.sound, "delivery.sound"),
        vibration: requireBool(Delivery.vibration, "delivery.vibration"),
        minSystemSeverity: requireEnum(
          Delivery.minSystemSeverity,
          NotificationSeverities,
          "delivery.minSystemSeverity",
        ),
        reminderMinutes: Delivery.reminderMinutes as number | null,
      },
    },
  };
};

export const presentPreferences = (doc: any) =>
  doc
    ? {
      vehicleId: doc.vehicleKey,
      ...doc.preferences,
      updatedAt: iso(doc.clientUpdatedAt),
    }
    : null;

/* -------------------------------------------------------------------------- */
/* Alert thresholds (VM §4.3)                                                 */
/* -------------------------------------------------------------------------- */

export const ThresholdRanges = {
  coolantWarnC: { min: 90, max: 125, generic: 105 },
  coolantHighC: { min: 95, max: 130, generic: 112 },
  coolantCriticalC: { min: 100, max: 140, generic: 120 },
  lowBatteryRestingV: { min: 10.5, max: 12.6, generic: 11.8 },
  criticalBatteryRestingV: { min: 9.5, max: 12.2, generic: 11.0 },
  chargingLowRunningV: { min: 12.0, max: 13.8, generic: 13.0 },
  highVoltageV: { min: 14.4, max: 16.5, generic: 15.2 },
  lowFuelPct: { min: 3, max: 40, generic: 15 },
  criticalFuelPct: { min: 1, max: 25, generic: 7 },
  oilTempHighC: { min: 100, max: 160, generic: 135 },
  oilTempCriticalC: { min: 110, max: 180, generic: 150 },
  overRevRpm: { min: 3000, max: 10000, generic: 6500 },
} as const;

export type ThresholdKey = keyof typeof ThresholdRanges;
export type Thresholds = Partial<Record<ThresholdKey, number>>;

const ThresholdKeys = Object.keys(ThresholdRanges) as ThresholdKey[];

/** Each group must be strictly increasing (§4.3 ordering rules). */
export const ThresholdOrderGroups: ThresholdKey[][] = [
  ["coolantWarnC", "coolantHighC", "coolantCriticalC"],
  ["criticalFuelPct", "lowFuelPct"],
  ["oilTempHighC", "oilTempCriticalC"],
  ["criticalBatteryRestingV", "lowBatteryRestingV"],
  ["chargingLowRunningV", "highVoltageV"],
];

const orderViolation = (values: Thresholds, group: ThresholdKey[]) => {
  const Present = group.filter((key) => values[key] !== undefined);
  for (let index = 1; index < Present.length; index++) {
    if (values[Present[index - 1]]! >= values[Present[index]]!) {
      return `${Present[index - 1]} must be lower than ${Present[index]}`;
    }
  }
  return null;
};

/**
 * A user threshold object (VM9). Unknown keys → 400; outside the allowed
 * range → 422 THRESHOLD_RANGE; ordering → 422 THRESHOLD_ORDER. Missing keys
 * mean "use the next source".
 */
export const validateThresholdObject = (
  value: unknown,
  field: string,
): Thresholds => {
  if (!isPlainObject(value)) return invalid(field, "must be an object or null");

  const Out: Thresholds = {};

  for (const [Key, Raw] of Object.entries(value)) {
    if (!(Key in ThresholdRanges)) {
      invalid(`${field}.${Key.slice(0, 64)}`, "is not a known threshold");
    }
    if (Raw === null || Raw === undefined) continue;
    if (!isFiniteNumber(Raw)) invalid(`${field}.${Key}`, "must be a number");

    const Range = ThresholdRanges[Key as ThresholdKey];
    if ((Raw as number) < Range.min || (Raw as number) > Range.max) {
      reject(
        422,
        "THRESHOLD_RANGE",
        `${field}.${Key} must be between ${Range.min} and ${Range.max}.`,
        `${field}.${Key}`,
      );
    }
    Out[Key as ThresholdKey] = Raw as number;
  }

  for (const Group of ThresholdOrderGroups) {
    const Violation = orderViolation(Out, Group);
    if (Violation) {
      reject(422, "THRESHOLD_ORDER", `${Violation}.`, `${field}.${Group[0]}`);
    }
  }

  return Out;
};

export const validateThresholdsPut = (raw: Record<string, any>) => {
  requireString(raw.vehicleId, "vehicleId", 300);

  if (!("userThresholds" in raw)) {
    invalid("userThresholds", "is required (an object or null)");
  }

  return {
    userThresholds: raw.userThresholds === null
      ? null
      : validateThresholdObject(raw.userThresholds, "userThresholds"),
    updatedAt: requireIso(raw.updatedAt, "updatedAt"),
  };
};

export const presentThresholds = (doc: any) =>
  doc
    ? {
      vehicleId: doc.vehicleKey,
      manufacturerThresholds: doc.manufacturerThresholds ?? null,
      manufacturerSource: doc.manufacturerSource ?? null,
      userThresholds: doc.userThresholds ?? null,
      ...(doc.aiSuggested ? { aiSuggested: doc.aiSuggested } : {}),
      updatedAt: iso(doc.updatedAt),
    }
    : null;

/* -------------------------------------------------------------------------- */
/* AI-suggested reference ranges (LM3, LM §4.3)                               */
/* -------------------------------------------------------------------------- */

/** The app's unit for a live-data key, derived from its suffix. */
export const unitForSensor = (sensorKey: string): string | null => {
  if (sensorKey === "rpm") return "rpm";
  if (sensorKey === "lambda") return "λ";
  const Suffixes: Array<[string, string]> = [
    ["_c", "°C"],
    ["_kpa", "kPa"],
    ["_v", "V"],
    ["_pct", "%"],
    ["_gps", "g/s"],
    ["_kph", "km/h"],
    ["_lph", "L/h"],
    ["_deg", "°"],
    ["_km", "km"],
    ["_s", "s"],
  ];
  for (const [Suffix, Unit] of Suffixes) {
    if (sensorKey.endsWith(Suffix)) return Unit;
  }
  return null;
};

const UnitAliases: Record<string, string> = {
  "c": "°C",
  "°c": "°C",
  "degc": "°C",
  "kpa": "kPa",
  "v": "V",
  "%": "%",
  "rpm": "rpm",
  "g/s": "g/s",
  "km/h": "km/h",
  "kph": "km/h",
  "l/h": "L/h",
  "°": "°",
  "deg": "°",
  "s": "s",
  "km": "km",
  "λ": "λ",
  "lambda": "λ",
};

/** Single-line text without control characters or angle brackets. */
const cleanText = (value: unknown, max: number) =>
  typeof value === "string" && value.trim()
    ? Array.from(value, (char) => {
      const Code = char.charCodeAt(0);
      return Code < 0x20 || Code === 0x7F || char === "<" || char === ">"
        ? " "
        : char;
    }).join("").replace(/\s+/g, " ").trim().slice(0, max)
    : null;

/** Supported sensors in an LM3 request. */
export const validateSuggestRequest = (raw: Record<string, any>) => {
  requireString(raw.vehicleId, "vehicleId", 300);

  const Sensors = stringArray(raw.supportedSensors, "supportedSensors", {
    maxItems: 64,
    maxLength: 64,
    pattern: SensorKeyPattern,
  });

  if (!Sensors.length) invalid("supportedSensors", "cannot be empty");

  return {
    supportedSensors: Array.from(new Set(Sensors)),
    protocol: optionalString(raw.protocol, "protocol", 40),
  };
};

/**
 * Server-side validation of a model suggestion (LM3 step 3). Invalid
 * values are dropped, never repaired:
 *  - thresholds: known keys only, no fuel keys, inside §4.3 ranges; a group
 *    whose ordering is violated is dropped as a whole;
 *  - ranges: supported sensors only, finite, normalMin ≤ normalMax, the
 *    app's unit (a different unit is dropped), confidence clamped to 0–1.
 * Returns null when nothing usable remains.
 */
export const sanitizeSuggestion = (
  output: unknown,
  options: {
    vehicleKey: string;
    supportedSensors: string[];
    model: string;
    generatedAt: Date;
  },
) => {
  if (!isPlainObject(output)) return null;

  const Thresholds: Thresholds = {};
  const RawThresholds = isPlainObject(output.thresholds)
    ? output.thresholds
    : {};

  for (const Key of ThresholdKeys) {
    if (Key === "lowFuelPct" || Key === "criticalFuelPct") continue;
    const Value = RawThresholds[Key];
    const Range = ThresholdRanges[Key];
    if (isFiniteNumber(Value) && Value >= Range.min && Value <= Range.max) {
      Thresholds[Key] = Math.round(Value * 10) / 10;
    }
  }

  for (const Group of ThresholdOrderGroups) {
    if (orderViolation(Thresholds, Group)) {
      for (const Key of Group) delete Thresholds[Key];
    }
  }

  const Supported = new Set(options.supportedSensors);
  const Seen = new Set<string>();
  const Ranges: Record<string, unknown>[] = [];

  for (const Item of Array.isArray(output.ranges) ? output.ranges : []) {
    if (!isPlainObject(Item) || Ranges.length >= 40) continue;

    const Key = typeof Item.sensorKey === "string" ? Item.sensorKey : "";
    if (!Supported.has(Key) || !SensorKeyPattern.test(Key)) continue;

    const Min = isFiniteNumber(Item.normalMin) ? Item.normalMin : null;
    const Max = isFiniteNumber(Item.normalMax) ? Item.normalMax : null;
    if (Min === null && Max === null) continue;
    if (Min !== null && Max !== null && Min > Max) continue;

    const Expected = unitForSensor(Key);
    const Given = typeof Item.unit === "string" && Item.unit.trim()
      ? UnitAliases[Item.unit.trim().toLowerCase()] ?? Item.unit.trim()
      : null;
    if (Given && Expected && Given !== Expected) continue;

    const Condition = cleanText(Item.condition, 40);
    const Dedupe = `${Key}|${Condition ?? ""}`;
    if (Seen.has(Dedupe)) continue;
    Seen.add(Dedupe);

    Ranges.push({
      sensorKey: Key,
      ...(Min !== null ? { normalMin: Min } : {}),
      ...(Max !== null ? { normalMax: Max } : {}),
      ...(Expected ?? Given ? { unit: Expected ?? Given } : {}),
      ...(Condition ? { condition: Condition } : {}),
      ...(isFiniteNumber(Item.confidence)
        ? { confidence: Math.min(1, Math.max(0, Item.confidence)) }
        : {}),
      ...(cleanText(Item.note, 200) ? { note: cleanText(Item.note, 200) } : {}),
    });
  }

  if (!Object.keys(Thresholds).length && !Ranges.length) return null;

  return {
    vehicleId: options.vehicleKey,
    thresholds: Thresholds,
    ranges: Ranges,
    model: options.model,
    generatedAt: options.generatedAt.toISOString(),
  };
};

/* -------------------------------------------------------------------------- */
/* Sensor anomaly episodes (LM §4.1)                                          */
/* -------------------------------------------------------------------------- */

const SeverityRank: Record<string, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

/** `persistent` and `escalated` share a rank: either may follow the other. */
const StatusRank: Record<string, number> = {
  potential: 0,
  confirmed: 1,
  persistent: 2,
  escalated: 2,
  recovered: 3,
};

export const isStatusRegression = (from: string, to: string) =>
  (StatusRank[to] ?? 0) < (StatusRank[from] ?? 0);

export interface AnomalyRecord {
  id: string;
  vehicleId: string;
  sensorKey: string;
  pid?: number;
  conditionKey: string;
  anomalyType: string;
  severity: string;
  maxSeverity: string;
  status: string;
  firstDetectedAt: string;
  lastDetectedAt: string;
  recoveredAt?: string;
  durationSeconds: number;
  [key: string]: unknown;
}

/**
 * LM1 body. Enum values outside §4.1 return 422 (the client drops them too).
 * Fields the contract does not list are not stored.
 */
export const validateAnomalyRecord = (
  raw: Record<string, any>,
  vehicleKey: string,
) => {
  const Id = requireString(raw.id, "id", 200);
  requireString(raw.vehicleId, "vehicleId", 300);

  const SensorKey = requireString(raw.sensorKey, "sensorKey", 64);
  if (!SensorKeyPattern.test(SensorKey)) {
    invalid("sensorKey", "must be a live-data key such as coolant_c");
  }

  const Status = requireEnum(raw.status, AnomalyStatuses, "status", 422);
  const Severity = requireEnum(
    raw.severity,
    NotificationSeverities,
    "severity",
    422,
  );
  const MaxSeverity = requireEnum(
    raw.maxSeverity,
    NotificationSeverities,
    "maxSeverity",
    422,
  );

  if (SeverityRank[MaxSeverity] < SeverityRank[Severity]) {
    invalid("maxSeverity", "cannot be lower than severity", 422);
  }

  const First = requireIso(raw.firstDetectedAt, "firstDetectedAt");
  const Last = requireIso(raw.lastDetectedAt, "lastDetectedAt");
  const Recovered = optionalIso(raw.recoveredAt, "recoveredAt");

  if (Last < First) {
    invalid("lastDetectedAt", "cannot be before firstDetectedAt", 422);
  }

  if (Status === "recovered" && !Recovered) {
    invalid("recoveredAt", "is required when status is recovered", 422);
  }

  if (Status !== "recovered" && Recovered) {
    invalid("recoveredAt", "is only allowed when status is recovered", 422);
  }

  if (Recovered && Recovered < First) {
    invalid("recoveredAt", "cannot be before firstDetectedAt", 422);
  }

  const MinValue = optionalNumber(raw.minValue, "minValue");
  const MaxValue = optionalNumber(raw.maxValue, "maxValue");
  if (MinValue !== null && MaxValue !== null && MinValue > MaxValue) {
    invalid("minValue", "cannot be greater than maxValue", 422);
  }

  const Pid = optionalNumber(raw.pid, "pid", {
    min: 0,
    max: 255,
    integer: true,
  });

  const Record = {
    id: Id,
    vehicleId: vehicleKey,
    sensorKey: SensorKey,
    ...(Pid !== null ? { pid: Pid } : {}),
    conditionKey: requireString(raw.conditionKey, "conditionKey", 100),
    anomalyType: requireEnum(raw.anomalyType, AnomalyTypes, "anomalyType", 422),
    severity: Severity,
    maxSeverity: MaxSeverity,
    status: Status,
    firstDetectedAt: First.toISOString(),
    lastDetectedAt: Last.toISOString(),
    ...(Recovered ? { recoveredAt: Recovered.toISOString() } : {}),
    durationSeconds: requireNumber(raw.durationSeconds, "durationSeconds", {
      min: 0,
      integer: true,
    }),
    unit: optionalString(raw.unit, "unit", 16),
    minValue: MinValue,
    maxValue: MaxValue,
    averageValue: optionalNumber(raw.averageValue, "averageValue"),
    valueCount: requireNumber(raw.valueCount, "valueCount", {
      min: 0,
      integer: true,
    }),
    maxDeviation: optionalNumber(raw.maxDeviation, "maxDeviation"),
    operatingCondition: optionalString(
      raw.operatingCondition,
      "operatingCondition",
      100,
    ),
    relatedDtcs: stringArray(raw.relatedDtcs, "relatedDtcs", {
      maxItems: 20,
      maxLength: 5,
      pattern: DtcCodePattern,
    }),
    relatedScanId: optionalString(raw.relatedScanId, "relatedScanId", 120),
    notificationIds: stringArray(raw.notificationIds, "notificationIds", {
      maxItems: 50,
      maxLength: 200,
    }),
    occurrences: requireNumber(raw.occurrences, "occurrences", {
      min: 1,
      integer: true,
    }),
    title: optionalString(raw.title, "title", 200),
    dedupeKey: optionalString(raw.dedupeKey, "dedupeKey", 200),
  };

  // Absent optional values are omitted rather than stored as null.
  const Clean = Object.fromEntries(
    Object.entries(Record).filter(([, value]) => value !== null),
  ) as AnomalyRecord;

  return {
    record: Clean,
    dates: { first: First, last: Last, recovered: Recovered },
  };
};

export const AnomalyStatusFilters = ["open", ...AnomalyStatuses] as const;

export const anomalyStatusFilter = (status: string | null) => {
  if (!status) return {};
  const Value = requireEnum(status, AnomalyStatusFilters, "status");
  return Value === "open"
    ? { status: { $in: [...OpenAnomalyStatuses] } }
    : { status: Value };
};

export const presentAnomaly = (doc: any) => ({
  ...doc.record,
  vehicleId: doc.vehicleKey,
});

export const isSha256 = (value: unknown): value is string =>
  typeof value === "string" && Sha256Pattern.test(value);

/* -------------------------------------------------------------------------- */
/* VM1 automatic diagnostic sessions                                          */
/* -------------------------------------------------------------------------- */

export const DtcLifecycleStates = [
  "stored",
  "pending",
  "confirmed",
  "permanent",
  "intermittent",
  "historical",
  "unknown",
] as const;

const AutomaticModes = ["03", "07", "0A"] as const;

/**
 * `details` of an automatic session (`details.trigger = "automatic"`).
 * Other sessions keep the free-form `details` of H3.
 */
export const validateAutomaticDetails = (details: Record<string, any>) => {
  requireNumber(details.intervalSeconds, "details.intervalSeconds", {
    min: 1,
    max: 3600,
    integer: true,
  });

  const Modes = stringArray(details.modes, "details.modes", {
    maxItems: 3,
    maxLength: 2,
  });
  if (!Modes.length) invalid("details.modes", "cannot be empty");
  Modes.forEach((mode, index) =>
    requireEnum(mode, AutomaticModes, `details.modes[${index}]`)
  );

  if (!isPlainObject(details.changes)) {
    invalid("details.changes", "must be an object");
  }

  for (const Field of ["appeared", "resolved"] as const) {
    stringArray(details.changes[Field], `details.changes.${Field}`, {
      maxItems: 500,
      maxLength: 5,
      pattern: DtcCodePattern,
    });
  }

  const StatusChanges = details.changes.statusChanges;
  if (!Array.isArray(StatusChanges) || StatusChanges.length > 500) {
    invalid("details.changes.statusChanges", "must be an array (≤ 500)");
  }
  StatusChanges.forEach((item: any, index: number) => {
    const Field = `details.changes.statusChanges[${index}]`;
    if (!isPlainObject(item)) invalid(Field, "must be an object");
    requireString(item.code, `${Field}.code`, 5);
    if (!DtcCodePattern.test(item.code)) {
      invalid(`${Field}.code`, "is not a DTC");
    }
    requireEnum(item.from, DtcLifecycleStates, `${Field}.from`);
    requireEnum(item.to, DtcLifecycleStates, `${Field}.to`);
  });

  if (!Array.isArray(details.dtcs) || details.dtcs.length > 1000) {
    invalid("details.dtcs", "must be an array (≤ 1000)");
  }
  details.dtcs.forEach((item: any, index: number) => {
    const Field = `details.dtcs[${index}]`;
    if (!isPlainObject(item)) invalid(Field, "must be an object");
    requireString(item.code, `${Field}.code`, 5);
    if (!DtcCodePattern.test(item.code)) {
      invalid(`${Field}.code`, "is not a DTC");
    }
    requireEnum(item.state, DtcLifecycleStates, `${Field}.state`);
    requireEnum(item.sourceMode, AutomaticModes, `${Field}.sourceMode`);
    optionalString(item.ecuId, `${Field}.ecuId`, 80);
  });
};

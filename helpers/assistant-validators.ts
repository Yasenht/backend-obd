// deno-lint-ignore-file no-explicit-any
/**
 * Request validation for the AI Vehicle Assistant endpoints
 * (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md §6.8, §7, §17).
 *
 * Pure functions: they either return a normalised value or throw the
 * standard error envelope through `reject`. All free text is treated as
 * untrusted and cleaned with `cleanUserText`.
 */
import {
  isFiniteNumber,
  isPlainObject,
  jsonByteLength,
  parseIsoTimestamp,
  reject,
} from "@Helpers/health-api.ts";
import {
  AssistantFeedbackTypes,
  AssistantLanguages,
} from "@Models/assistant.ts";
import {
  type AssistantLanguage,
  AssistantLimits,
  type AssistantResponseMode,
  AssistantResponseModes,
  charLength,
  cleanUserText,
  DtcCodePattern,
  ReferenceIdPattern,
  SensorKeyPattern,
  truncate,
} from "@Helpers/assistant-config.ts";

const invalid = (field: string, message: string): never =>
  reject(422, "INVALID_FIELD", `${field} ${message}.`, field);

/* -------------------------------------------------------------------------- */
/* Primitives                                                                 */
/* -------------------------------------------------------------------------- */

export const validateLanguage = (value: unknown, field = "language") => {
  if (!AssistantLanguages.includes(value as AssistantLanguage)) {
    reject(
      422,
      "UNSUPPORTED_LANGUAGE",
      `${field} must be one of: ${AssistantLanguages.join(", ")}.`,
      field,
    );
  }

  return value as AssistantLanguage;
};

/** AI_DIAGNOSTICS §5.1: optional; missing means `concise`. */
export const validateResponseMode = (value: unknown): AssistantResponseMode => {
  if (value === undefined || value === null) return "concise";

  if (!AssistantResponseModes.includes(value as AssistantResponseMode)) {
    invalid(
      "responseMode",
      `must be one of: ${AssistantResponseModes.join(", ")}`,
    );
  }

  return value as AssistantResponseMode;
};

export const validateRequestId = (value: unknown, field = "requestId") => {
  if (
    typeof value !== "string" || !value.trim() ||
    value.length > AssistantLimits.requestIdChars ||
    !/^[\x21-\x7E]+$/.test(value)
  ) {
    invalid(field, "must be 1–200 printable ASCII characters");
  }

  return value as string;
};

export const validateReferenceId = (value: unknown, field: string) => {
  if (typeof value !== "string" || !ReferenceIdPattern.test(value)) {
    invalid(field, "must be a record id of 1–200 printable characters");
  }

  return value as string;
};

const optionalText = (value: unknown, field: string, max: number) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalid(field, "must be a string");

  const Text = cleanUserText(value as string, { singleLine: true });
  return Text ? truncate(Text, max, "") : null;
};

/** Title: trimmed, single line, control characters removed, 1–120 chars. */
export const validateTitle = (value: unknown, field = "title") => {
  if (typeof value !== "string") invalid(field, "must be a string");

  const Title = cleanUserText(value as string, { singleLine: true });

  if (!Title || charLength(Title) > AssistantLimits.titleChars) {
    invalid(field, `must be 1–${AssistantLimits.titleChars} characters`);
  }

  return Title;
};

/** Default title: the first line of the question, ≤60 chars + "…". */
export const titleFromMessage = (message: string) =>
  truncate(
    cleanUserText(message.split("\n")[0] ?? message, { singleLine: true }),
    AssistantLimits.autoTitleChars + 1,
  );

/* -------------------------------------------------------------------------- */
/* A1 create conversation                                                     */
/* -------------------------------------------------------------------------- */

export const validateCreateConversation = (raw: Record<string, any>) => {
  const RequestId = validateRequestId(raw.requestId);
  const Language = validateLanguage(raw.language);

  if (typeof raw.vehicleId !== "string" || !raw.vehicleId.trim()) {
    invalid("vehicleId", "is required");
  }

  const Title = raw.title === undefined || raw.title === null ||
      (typeof raw.title === "string" && !raw.title.trim())
    ? null
    : validateTitle(raw.title);

  return {
    requestId: RequestId,
    language: Language,
    title: Title,
    source: optionalText(raw.source, "source", 60),
  };
};

/* -------------------------------------------------------------------------- */
/* A7/A8 MessageRequest (§6.8)                                                */
/* -------------------------------------------------------------------------- */

export const LocalRecordTypes = [
  "diagnosticSession",
  "dtc",
  "freezeFrame",
  "sensor",
  "liveRecording",
  "maintenanceRecord",
  "maintenancePlanItem",
  "baselineReport",
  "trip",
  "diagnosticReport",
  "healthScore",
  "notification",
] as const;

export type LocalRecordType = typeof LocalRecordTypes[number];

const IdListFields = [
  "diagnosticSessionIds",
  "maintenanceRecordIds",
  "maintenancePlanItemIds",
  "liveRecordingIds",
  "tripIds",
  "analysisIds",
  "notificationIds",
  "reportIds",
] as const;

export type IdListField = typeof IdListFields[number];

export interface AssistantContextInput {
  source: string | null;
  diagnosticSessionIds: string[];
  maintenanceRecordIds: string[];
  maintenancePlanItemIds: string[];
  liveRecordingIds: string[];
  tripIds: string[];
  analysisIds: string[];
  notificationIds: string[];
  reportIds: string[];
  faultReferences: Array<
    { code: string; sessionId?: string; recordId?: string; state?: string }
  >;
  freezeFrameReferences: Array<{ id: string; sessionId?: string }>;
  sensorReferences: Array<{ key: string; label?: string }>;
  includeBaseline: boolean;
  includeHealthScore: boolean;
  localRecords: Array<{
    type: LocalRecordType;
    id: string;
    collectedAt: string | null;
    syncStatus: "pending" | "local_only" | "unknown";
    data: Record<string, any>;
  }>;
}

export interface LiveReading {
  parameter: string;
  label: string;
  value: number;
  unit: string;
  unitLabel: string;
  source: "obd" | "adapter";
  sampledAt: string;
  pid?: number;
  min?: number;
  max?: number;
  avg?: number;
  count?: number;
}

export type LiveDataInput =
  | { available: false; reason: string | null }
  | {
    available: true;
    mode: "instant" | "session";
    isLive: true;
    capturedAt: string;
    windowStart: string | null;
    windowEnd: string | null;
    operatingCondition: string | null;
    excludedStale: string[];
    readings: LiveReading[];
  };

export interface AssistantMessageInput {
  requestId: string;
  conversationId: string;
  message: string;
  language: AssistantLanguage;
  responseMode: AssistantResponseMode;
  context: AssistantContextInput;
  liveData: LiveDataInput;
}

const idList = (value: unknown, field: string) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid(field, "must be an array");

  return Array.from(
    new Set(
      (value as unknown[]).map((item, index) =>
        validateReferenceId(item, `${field}[${index}]`)
      ),
    ),
  );
};

const objectList = <T>(
  value: unknown,
  field: string,
  map: (item: Record<string, any>, itemField: string) => T,
) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid(field, "must be an array");

  return (value as unknown[]).map((item, index) => {
    const ItemField = `${field}[${index}]`;
    if (!isPlainObject(item)) invalid(ItemField, "must be an object");
    return map(item as Record<string, any>, ItemField);
  });
};

const optionalRef = (value: unknown, field: string) =>
  value === undefined || value === null || value === ""
    ? undefined
    : validateReferenceId(value, field);

const dtcCode = (value: unknown, field: string) => {
  const Code = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!DtcCodePattern.test(Code)) {
    invalid(field, "must be a DTC code such as P0171");
  }
  return Code;
};

const timestampOrNull = (value: unknown, field: string) => {
  if (value === undefined || value === null) return null;

  const Parsed = parseIsoTimestamp(value, { allowFutureSkewMinutes: 10 });

  if (!Parsed.ok) {
    return reject(422, Parsed.code, `${field} ${Parsed.message}.`, field);
  }

  return Parsed.date.toISOString();
};

const validateContext = (raw: unknown): AssistantContextInput => {
  if (!isPlainObject(raw)) return invalid("context", "must be an object");

  const Context: AssistantContextInput = {
    source: optionalText(raw.source, "context.source", 60),
    diagnosticSessionIds: [],
    maintenanceRecordIds: [],
    maintenancePlanItemIds: [],
    liveRecordingIds: [],
    tripIds: [],
    analysisIds: [],
    notificationIds: [],
    reportIds: [],
    faultReferences: [],
    freezeFrameReferences: [],
    sensorReferences: [],
    includeBaseline: raw.includeBaseline === true,
    includeHealthScore: raw.includeHealthScore === true,
    localRecords: [],
  };

  for (const Field of IdListFields) {
    Context[Field] = idList(raw[Field], `context.${Field}`);
  }

  Context.faultReferences = objectList(
    raw.faultReferences,
    "context.faultReferences",
    (item, field) => ({
      code: dtcCode(item.code, `${field}.code`),
      sessionId: optionalRef(item.sessionId, `${field}.sessionId`),
      recordId: optionalRef(item.recordId, `${field}.recordId`),
      state: optionalText(item.state, `${field}.state`, 40) ?? undefined,
    }),
  );

  Context.freezeFrameReferences = objectList(
    raw.freezeFrameReferences,
    "context.freezeFrameReferences",
    (item, field) => ({
      id: validateReferenceId(item.id, `${field}.id`),
      sessionId: optionalRef(item.sessionId, `${field}.sessionId`),
    }),
  );

  Context.sensorReferences = objectList(
    raw.sensorReferences,
    "context.sensorReferences",
    (item, field) => {
      if (typeof item.key !== "string" || !SensorKeyPattern.test(item.key)) {
        invalid(`${field}.key`, "must match ^[a-z0-9_]{1,40}$");
      }
      return {
        key: item.key as string,
        label: optionalText(item.label, `${field}.label`, 80) ?? undefined,
      };
    },
  );

  const References = IdListFields.reduce(
    (total, field) => total + Context[field].length,
    0,
  ) + Context.faultReferences.length +
    Context.freezeFrameReferences.length + Context.sensorReferences.length;

  if (References > AssistantLimits.maxReferences) {
    reject(
      422,
      "TOO_MANY_REFERENCES",
      `A message can reference at most ${AssistantLimits.maxReferences} records.`,
      "context",
    );
  }

  const Locals = raw.localRecords ?? [];

  if (!Array.isArray(Locals)) {
    invalid("context.localRecords", "must be an array");
  }

  if (Locals.length > AssistantLimits.maxLocalRecords) {
    reject(
      422,
      "TOO_MANY_REFERENCES",
      `context.localRecords cannot contain more than ${AssistantLimits.maxLocalRecords} records.`,
      "context.localRecords",
    );
  }

  Context.localRecords = objectList(
    Locals,
    "context.localRecords",
    (item, field) => {
      if (jsonByteLength(item) > AssistantLimits.localRecordBytes) {
        reject(
          413,
          "PAYLOAD_TOO_LARGE",
          `${field} cannot exceed 64 KB.`,
          field,
        );
      }

      if (!LocalRecordTypes.includes(item.type)) {
        invalid(`${field}.type`, "is not a supported record type");
      }

      if (item.source !== undefined && item.source !== "app") {
        invalid(`${field}.source`, "must be 'app'");
      }

      if (!["pending", "local_only", "unknown"].includes(item.syncStatus)) {
        invalid(
          `${field}.syncStatus`,
          "must be one of: pending, local_only, unknown",
        );
      }

      if (!isPlainObject(item.data)) {
        invalid(`${field}.data`, "must be an object");
      }

      return {
        type: item.type as LocalRecordType,
        id: validateReferenceId(item.id, `${field}.id`),
        collectedAt: timestampOrNull(item.collectedAt, `${field}.collectedAt`),
        syncStatus: item.syncStatus,
        data: item.data,
      };
    },
  );

  return Context;
};

const OperatingConditions = [
  "engineOff",
  "coldStart",
  "warmUp",
  "idle",
  "cruise",
  "acceleration",
  "deceleration",
  "highLoad",
];

const optionalFinite = (value: unknown, field: string) => {
  if (value === undefined || value === null) return undefined;
  if (!isFiniteNumber(value)) invalid(field, "must be a finite number");
  return value as number;
};

export const validateLiveData = (raw: unknown): LiveDataInput => {
  if (!isPlainObject(raw)) return invalid("liveData", "must be an object");

  if (raw.available !== true) {
    if (raw.available !== false) {
      invalid("liveData.available", "must be a boolean");
    }

    return {
      available: false,
      reason: optionalText(raw.reason, "liveData.reason", 200),
    };
  }

  if (!["instant", "session"].includes(raw.mode)) {
    invalid("liveData.mode", "must be 'instant' or 'session'");
  }

  const CapturedAt = timestampOrNull(raw.capturedAt, "liveData.capturedAt");
  if (!CapturedAt) invalid("liveData.capturedAt", "is required");

  if (!Array.isArray(raw.readings)) {
    invalid("liveData.readings", "must be an array");
  }

  if (raw.readings.length > AssistantLimits.liveReadings) {
    invalid(
      "liveData.readings",
      `cannot contain more than ${AssistantLimits.liveReadings} readings`,
    );
  }

  const Readings = objectList(
    raw.readings,
    "liveData.readings",
    (item, field): LiveReading => {
      if (
        typeof item.parameter !== "string" ||
        !SensorKeyPattern.test(item.parameter)
      ) {
        invalid(`${field}.parameter`, "must match ^[a-z0-9_]{1,40}$");
      }

      if (!isFiniteNumber(item.value)) {
        invalid(`${field}.value`, "must be a finite number");
      }

      if (!["obd", "adapter"].includes(item.source)) {
        invalid(`${field}.source`, "must be 'obd' or 'adapter'");
      }

      const SampledAt = timestampOrNull(item.sampledAt, `${field}.sampledAt`);
      if (!SampledAt) invalid(`${field}.sampledAt`, "is required");

      const Pid = item.pid;
      if (
        Pid !== undefined && Pid !== null &&
        (!Number.isInteger(Pid) || Pid < 0 || Pid > 0xFFFF)
      ) {
        invalid(`${field}.pid`, "must be an integer PID");
      }

      const Count = item.count;
      if (
        Count !== undefined && Count !== null &&
        (!Number.isInteger(Count) || Count < 0)
      ) {
        invalid(`${field}.count`, "must be a non-negative integer");
      }

      return {
        parameter: item.parameter,
        label: optionalText(item.label, `${field}.label`, 80) ?? item.parameter,
        value: item.value,
        unit: optionalText(item.unit, `${field}.unit`, 20) ?? "",
        unitLabel: optionalText(item.unitLabel, `${field}.unitLabel`, 20) ?? "",
        source: item.source,
        sampledAt: SampledAt!,
        ...(typeof Pid === "number" ? { pid: Pid } : {}),
        ...(optionalFinite(item.min, `${field}.min`) !== undefined
          ? { min: item.min }
          : {}),
        ...(optionalFinite(item.max, `${field}.max`) !== undefined
          ? { max: item.max }
          : {}),
        ...(optionalFinite(item.avg, `${field}.avg`) !== undefined
          ? { avg: item.avg }
          : {}),
        ...(typeof Count === "number" ? { count: Count } : {}),
      };
    },
  );

  const Excluded = raw.excludedStale ?? [];
  if (!Array.isArray(Excluded)) {
    invalid("liveData.excludedStale", "must be an array");
  }

  return {
    available: true,
    mode: raw.mode,
    isLive: true,
    capturedAt: CapturedAt!,
    windowStart: timestampOrNull(raw.windowStart, "liveData.windowStart"),
    windowEnd: timestampOrNull(raw.windowEnd, "liveData.windowEnd"),
    operatingCondition: OperatingConditions.includes(raw.operatingCondition)
      ? raw.operatingCondition
      : null,
    excludedStale: (Excluded as unknown[])
      .filter((key): key is string =>
        typeof key === "string" && SensorKeyPattern.test(key)
      )
      .slice(0, 40),
    readings: Readings,
  };
};

/** §6.8. `vehicleId` is checked against the path by the caller (R-AUTH-5). */
export const validateMessageRequest = (
  raw: Record<string, any>,
  pathConversationId: string,
): AssistantMessageInput => {
  if (typeof raw.vehicleId !== "string" || !raw.vehicleId.trim()) {
    invalid("vehicleId", "is required");
  }

  if (raw.conversationId !== pathConversationId) {
    invalid("conversationId", "must equal the conversation in the URL");
  }

  const RequestId = validateRequestId(raw.requestId);
  const Language = validateLanguage(raw.language);

  if (typeof raw.message !== "string") invalid("message", "must be a string");

  const Message = cleanUserText(raw.message);

  if (!Message) invalid("message", "cannot be empty");

  if (charLength(Message) > AssistantLimits.messageChars) {
    reject(
      422,
      "MESSAGE_TOO_LONG",
      `message cannot exceed ${AssistantLimits.messageChars} characters.`,
      "message",
    );
  }

  if (raw.liveData === undefined) invalid("liveData", "is required");

  return {
    requestId: RequestId,
    conversationId: pathConversationId,
    message: Message,
    language: Language,
    responseMode: validateResponseMode(raw.responseMode),
    context: validateContext(raw.context ?? {}),
    liveData: validateLiveData(raw.liveData),
  };
};

/* -------------------------------------------------------------------------- */
/* A9 regenerate, A11 feedback, A14 cancel                                    */
/* -------------------------------------------------------------------------- */

export const validateRegenerateRequest = (raw: Record<string, any>) => {
  if (typeof raw.vehicleId !== "string" || !raw.vehicleId.trim()) {
    invalid("vehicleId", "is required");
  }

  return {
    requestId: validateRequestId(raw.requestId),
    conversationId: validateReferenceId(raw.conversationId, "conversationId"),
    language: validateLanguage(raw.language),
  };
};

export const validateFeedback = (
  raw: Record<string, any>,
  pathMessageId: string,
) => {
  if (typeof raw.vehicleId !== "string" || !raw.vehicleId.trim()) {
    invalid("vehicleId", "is required");
  }

  if (raw.messageId !== undefined && raw.messageId !== pathMessageId) {
    invalid("messageId", "must equal the message in the URL");
  }

  if (!AssistantFeedbackTypes.includes(raw.feedbackType)) {
    invalid(
      "feedbackType",
      `must be one of: ${AssistantFeedbackTypes.join(", ")}`,
    );
  }

  let Comment: string | null = null;

  if (raw.comment !== undefined && raw.comment !== null) {
    if (typeof raw.comment !== "string") invalid("comment", "must be a string");

    Comment = cleanUserText(raw.comment) || null;

    if (Comment && charLength(Comment) > AssistantLimits.commentChars) {
      invalid(
        "comment",
        `cannot exceed ${AssistantLimits.commentChars} characters`,
      );
    }
  }

  return {
    conversationId: validateReferenceId(raw.conversationId, "conversationId"),
    feedbackType: raw.feedbackType as typeof AssistantFeedbackTypes[number],
    comment: Comment,
  };
};

export const validateSearch = (value: string | null) => {
  if (value === null) return null;

  const Query = cleanUserText(value, { singleLine: true });

  if (charLength(Query) > AssistantLimits.searchChars) {
    reject(
      400,
      "INVALID_FIELD",
      `q cannot exceed ${AssistantLimits.searchChars} characters.`,
      "q",
    );
  }

  return Query || null;
};

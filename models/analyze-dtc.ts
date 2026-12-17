import e, { inferInput, inferOutput } from "validator";
import { InputDocument, Mongo, ObjectId, OutputDocument } from "mongo";

const DtcObservationStatuses = [
  "stored",
  "pending",
  "confirmed",
  "permanent",
  "intermittent",
  "historical",
  "unknown",
] as const;

const OptionalText = (max: number) => e.optional(e.string().max(max));
const ReadingValue = () =>
  e.optional(e.or([e.number(), e.string().max(80), e.boolean(), e.null()]));

/**
 * AI_DIAGNOSTICS_AND_ASSISTANT_BACKEND_REQUIREMENTS.md §3: every field but
 * `codes` is optional, and the route validates with `allowUnexpectedProps`
 * so that unknown fields are ignored instead of rejected.
 */
export const InputAnalyzeDtcSchema = e.object({
  codes: e.array(
    e.string().max(100),
  ).min(0).max(100),

  schemaVersion: e.optional(e.number().int().min(1)),

  responseStyle: e.optional(e.in(["concise", "detailed"] as const)),

  language: e.optional(e.in(["ar", "en"] as const)),

  vehicleId: e.optional(e.string().max(128).matches(/^vehicle:.+/)),

  trigger: OptionalText(40),

  vehicle: e.optional(e.object({
    make: OptionalText(60),
    model: OptionalText(60),
    year: e.optional(e.number().int().min(1950).max(2100)),
    engineCode: OptionalText(40),
    displacementL: e.optional(e.number().min(0)),
    cylinders: e.optional(e.number().int().min(1).max(16)),
    fuelType: OptionalText(40),
    transmission: OptionalText(40),
    odometerKm: e.optional(e.number().min(0)),
  })),

  observations: e.optional(
    e.array(e.object({
      observationId: e.string().min(1).max(80),
      code: e.string().max(100),
      module: OptionalText(40),
      moduleName: OptionalText(80),
      statuses: e.array(e.in([...DtcObservationStatuses])).max(7),
      failureTypes: e.optional(e.array(e.number().int()).max(20)),
    })).max(200),
  ),

  freezeFrames: e.optional(
    e.array(e.object({
      frame: e.optional(e.number().int().min(0)),
      ecuId: OptionalText(40),
      triggerDtc: OptionalText(100),
      values: e.optional(
        e.array(e.object({
          pid: e.optional(e.or([e.number(), e.string().max(20)])),
          label: OptionalText(120),
          value: ReadingValue(),
          unit: OptionalText(40),
          key: OptionalText(80),
        })).max(100),
      ),
    })).max(50),
  ),

  liveReadings: e.optional(
    e.array(e.object({
      parameter: OptionalText(80),
      label: OptionalText(120),
      value: ReadingValue(),
      unit: OptionalText(40),
      sampledAt: OptionalText(40),
    })).max(12),
  ),

  history: e.optional(
    e.array(e.object({
      code: e.string().max(100),
      firstSeenAt: OptionalText(40),
      lastSeenAt: OptionalText(40),
      occurrenceCount: e.optional(e.number().int().min(0)),
      reappearanceCount: e.optional(e.number().int().min(0)),
      returnedAfterClear: e.optional(e.boolean()),
    })).max(100),
  ),
});

export const DtcFaultSchema = e.object({
  code: e.string(),

  success: e.optional(e.boolean()).default(true),

  category: e.string(),

  type: e.string(),

  nameEn: e.string(),

  title: e.string(),

  description: e.string(),

  system: e.string(),

  meaning: e.string(),

  severity: e.string(),

  severityPercentage: e.number(),

  severityExplanation: e.string(),

  possibleCauses: e.array(e.string()),

  possibleSymptoms: e.array(e.string()),

  diagnosticSteps: e.array(e.string()),

  solutions: e.array(e.string()),

  status: e.string(),

  confidence: e.number(),
});

export const DtcFaultFailureSchema = e.object({
  code: e.string(),
  success: e.boolean(),
  error: e.string(),
});

// Schema الخاص بالنتيجة النهائية
export const AnalyzeDtcSchema = e.object({
  _id: e.optional(
    e.instanceOf(ObjectId, { instantiate: true }),
  ),

  createdAt: e.optional(e.date()).default(() => new Date()),

  updatedAt: e.optional(e.date()).default(() => new Date()),

  createdBy: e.optional(e.instanceOf(ObjectId, { instantiate: true })),

  account: e.optional(e.instanceOf(ObjectId, { instantiate: true })),

  success: e.boolean(),

  status: e.string(),

  title: e.string(),

  description: e.string(),

  totalFaults: e.number(),

  faults: e.array(e.or([DtcFaultSchema, DtcFaultFailureSchema])),
}).extends(InputAnalyzeDtcSchema);

export type TAnalyzeDtcInput = InputDocument<
  inferInput<typeof AnalyzeDtcSchema>
>;

export type TAnalyzeDtcOutput = OutputDocument<
  inferOutput<typeof AnalyzeDtcSchema>
>;

// Mongo Model
export const AnalyzeDtcModel = Mongo.model(
  "analyzeDtc",
  AnalyzeDtcSchema,
);

AnalyzeDtcModel.pre("update", (details) => {
  details.updates.$set = {
    ...details.updates.$set,
    updatedAt: new Date(),
  };
});

/**
 * §10 cache of complete `/analyze/dtc` answers (owner decision E4-A). Kept
 * 24 h (30 days for a manual lookup shared by make/model/year/code); MongoDB
 * deletes expired entries. `vehicleKey` lets the assistant reuse the stored
 * analysis of a code for the same car (E6-A); it is null for shared entries.
 */
export const DtcAnalysisCacheSchema = e.object({
  _id: e.optional(e.instanceOf(ObjectId, { instantiate: true })),
  key: e.string().min(1).max(64),
  vehicleKey: e.optional(e.or([e.string().max(300), e.null()])),
  codes: e.array(e.string().max(16)).max(100),
  promptVersion: e.string().max(60),
  response: e.any(),
  expiresAt: e.date(),
  createdAt: e.optional(e.date()).default(() => new Date()),
  updatedAt: e.optional(e.date()).default(() => new Date()),
});

export const DtcAnalysisCacheModel = Mongo.model(
  "dtcAnalysisCache",
  DtcAnalysisCacheSchema,
);

DtcAnalysisCacheModel.pre("update", (details) => {
  details.updates.$set = {
    ...details.updates.$set,
    updatedAt: new Date(),
  };
});

DtcAnalysisCacheModel.createIndex(
  { key: { key: 1 }, name: "dtc_analysis_cache_key", unique: true },
  {
    key: { expiresAt: 1 },
    name: "dtc_analysis_cache_ttl",
    expireAfterSeconds: 0,
  },
  {
    key: { vehicleKey: 1, codes: 1, updatedAt: -1 },
    name: "dtc_analysis_cache_vehicle_code",
  },
);

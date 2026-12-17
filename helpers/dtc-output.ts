// deno-lint-ignore-file no-explicit-any
/**
 * AI_DIAGNOSTICS_AND_ASSISTANT_BACKEND_REQUIREMENTS.md §3, §4, §7, §9 —
 * request normalisation and validation of Gemini's DTC output. Pure: no
 * model and no database, so every rule is unit-testable.
 */
import { stableStringify } from "@Helpers/health-api.ts";

/* -------------------------------------------------------------------------- */
/* Request                                                                    */
/* -------------------------------------------------------------------------- */

export const DtcStatuses = [
  "stored",
  "pending",
  "confirmed",
  "permanent",
  "intermittent",
  "historical",
  "unknown",
] as const;

/** SAE J2012: letter, digit 0–3, three hex digits (§3.3). */
export const DtcCodePattern = /^[PCBU][0-3][0-9A-F]{3}$/;

/** §6.8 BLOCK_MANUFACTURER: P1xxx, P30xx–P33xx, or B/C/U with 1 or 2. */
export const isManufacturerCode = (code: string) =>
  /^P1/.test(code) || /^P3[0-3]/.test(code) || /^[BCU][12]/.test(code);

/** §8.2: at most 8 observations per model call. */
export const MaxObservationsPerCall = 8;

export interface DtcObservation {
  observationId: string;
  code: string;
  module?: string;
  moduleName?: string;
  statuses: string[];
  failureTypes?: number[];
}

export interface DtcFreezeFrame {
  frame?: number;
  ecuId?: string;
  triggerDtc?: string;
  values?: Record<string, unknown>[];
}

export interface DtcHistoryEntry {
  code: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  occurrenceCount?: number;
  reappearanceCount?: number;
  returnedAfterClear?: boolean;
}

export interface DtcAnalysisRequest {
  /** Every unique, upper-case code in request order (valid or not). */
  allCodes: string[];
  /** Valid, unique, upper-case codes in request order. */
  codes: string[];
  /** Codes that do not match the SAE format: answered without Gemini. */
  invalidCodes: string[];
  responseStyle: "concise" | "detailed";
  language: "ar" | "en";
  vehicleId?: string;
  trigger?: string;
  vehicle?: Record<string, unknown>;
  /** One per code + ECU, in the order faults are returned. */
  observations: DtcObservation[];
  /** False for an older app that sent codes only (§7, last paragraph). */
  hasObservations: boolean;
  freezeFrames: DtcFreezeFrame[];
  liveReadings: Record<string, unknown>[];
  history: DtcHistoryEntry[];
}

const VehicleFacts = [
  "make",
  "model",
  "year",
  "engineCode",
  "displacementL",
  "cylinders",
  "fuelType",
  "transmission",
  "odometerKm",
] as const;

const pick = (source: any, keys: readonly string[]) => {
  const Out: Record<string, unknown> = {};
  for (const Key of keys) {
    if (source?.[Key] !== undefined && source[Key] !== null) {
      Out[Key] = source[Key];
    }
  }
  return Out;
};

const upper = (value: unknown) => String(value ?? "").trim().toUpperCase();

/**
 * Normalise a validated body. Unknown fields were already ignored; only the
 * known facts below ever reach the model (§3.1, §12).
 */
export const normalizeDtcRequest = (body: any): DtcAnalysisRequest => {
  const AllCodes = Array.from(
    new Set((body.codes ?? []).map(upper)),
  ) as string[];
  const Codes = AllCodes.filter((code) => DtcCodePattern.test(code));
  const Valid = new Set(Codes);

  const Given: DtcObservation[] = [];
  const Seen = new Set<string>();

  for (const Raw of body.observations ?? []) {
    const Code = upper(Raw.code);
    if (!Valid.has(Code) || Seen.has(Raw.observationId)) continue;
    Seen.add(Raw.observationId);
    Given.push({
      observationId: Raw.observationId,
      code: Code,
      ...(Raw.module ? { module: Raw.module } : {}),
      ...(Raw.moduleName ? { moduleName: Raw.moduleName } : {}),
      statuses: Array.from(new Set(Raw.statuses ?? [])),
      ...(Raw.failureTypes?.length ? { failureTypes: Raw.failureTypes } : {}),
    });
  }

  // Faults follow the order of `codes`; a code without an observation gets
  // one so that every code is answered (`CODE|`, §7).
  const Observations = Codes.flatMap((code) => {
    const ForCode = Given.filter((observation) => observation.code === code);
    return ForCode.length
      ? ForCode
      : [{ observationId: `${code}|`, code, statuses: [] }];
  });

  const Vehicle = pick(body.vehicle, VehicleFacts);

  return {
    allCodes: AllCodes,
    codes: Codes,
    invalidCodes: AllCodes.filter((code) => !Valid.has(code)),
    responseStyle: body.responseStyle === "detailed" ? "detailed" : "concise",
    language: body.language === "en" ? "en" : "ar",
    ...(body.vehicleId ? { vehicleId: body.vehicleId } : {}),
    ...(body.trigger ? { trigger: body.trigger } : {}),
    ...(Object.keys(Vehicle).length ? { vehicle: Vehicle } : {}),
    observations: Observations,
    hasObservations: Given.length > 0,
    freezeFrames: (body.freezeFrames ?? []).map((frame: any) => ({
      ...pick(frame, ["frame", "ecuId"]),
      ...(frame.triggerDtc ? { triggerDtc: upper(frame.triggerDtc) } : {}),
      values: (frame.values ?? []).map((value: any) =>
        pick(value, ["pid", "label", "value", "unit", "key"])
      ),
    })),
    liveReadings: (body.liveReadings ?? []).map((reading: any) =>
      pick(reading, ["parameter", "label", "value", "unit", "sampledAt"])
    ),
    history: (body.history ?? []).map((entry: any) => ({
      ...pick(entry, [
        "firstSeenAt",
        "lastSeenAt",
        "occurrenceCount",
        "reappearanceCount",
        "returnedAfterClear",
      ]),
      code: upper(entry.code),
    })),
  };
};

/** Any evidence beyond the codes themselves (§6.8 BLOCK_NO_EVIDENCE). */
export const hasEvidence = (request: DtcAnalysisRequest) =>
  request.hasObservations || request.freezeFrames.length > 0 ||
  request.liveReadings.length > 0 || request.history.length > 0;

/* -------------------------------------------------------------------------- */
/* Grouping (§8.2)                                                            */
/* -------------------------------------------------------------------------- */

/** P03xx, U00xx …: codes of one family stay together so relations are found. */
const familyOf = (code: string) => code.slice(0, 3);

export const groupObservations = (
  observations: DtcObservation[],
  size = MaxObservationsPerCall,
) => {
  const Families = new Map<string, DtcObservation[]>();
  for (const Observation of observations) {
    const Family = familyOf(Observation.code);
    Families.set(Family, [...(Families.get(Family) ?? []), Observation]);
  }

  const Groups: DtcObservation[][] = [];
  let Current: DtcObservation[] = [];

  for (const Members of Families.values()) {
    if (Current.length && Current.length + Members.length > size) {
      Groups.push(Current);
      Current = [];
    }
    for (const Observation of Members) {
      if (Current.length === size) {
        Groups.push(Current);
        Current = [];
      }
      Current.push(Observation);
    }
  }

  if (Current.length) Groups.push(Current);
  return Groups;
};

/* -------------------------------------------------------------------------- */
/* V1 shape and V12 length checks                                             */
/* -------------------------------------------------------------------------- */

const isObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export const NextActionTypes = [
  "inspect",
  "test",
  "wiring",
  "powerSupply",
  "leak",
  "clean",
  "repair",
  "replace",
  "monitor",
  "professional",
  "stopDriving",
] as const;

const Severities = ["critical", "high", "medium", "low"] as const;

/** V1: JSON that matches the §6.17 schema. Returns the reasons it does not. */
export const parseDtcOutput = (
  text: string,
): { output: Record<string, any> | null; errors: string[] } => {
  let Parsed: unknown;

  try {
    Parsed = JSON.parse(text);
  } catch {
    return { output: null, errors: ["The answer is not valid JSON."] };
  }

  const Errors: string[] = [];

  if (!isObject(Parsed)) {
    return { output: null, errors: ["The answer must be a JSON object."] };
  }
  if (!Array.isArray(Parsed.faults)) Errors.push("faults must be an array.");
  if (
    Parsed.relatedFaults !== undefined && !Array.isArray(Parsed.relatedFaults)
  ) Errors.push("relatedFaults must be an array.");

  const Faults = Array.isArray(Parsed.faults) ? Parsed.faults : [];

  for (const [Index, Fault] of Faults.entries()) {
    const At = `faults[${Index}]`;
    if (!isObject(Fault)) {
      Errors.push(`${At} must be an object.`);
      continue;
    }
    if (typeof Fault.code !== "string") Errors.push(`${At}.code is missing.`);
    if (typeof Fault.success !== "boolean") {
      Errors.push(`${At}.success must be a boolean.`);
    }
    if (Fault.success !== true) continue;
    if (
      Fault.severity !== undefined &&
      !(Severities as readonly string[]).includes(Fault.severity)
    ) Errors.push(`${At}.severity must be critical, high, medium or low.`);
    for (const Key of ["nextAction", "repairAction"]) {
      const Action = Fault[Key];
      if (Action === undefined || Action === null) continue;
      if (
        !isObject(Action) || typeof Action.text !== "string" ||
        !(NextActionTypes as readonly string[]).includes(Action.type)
      ) Errors.push(`${At}.${Key} must be {type, text}.`);
    }
    for (
      const Key of [
        "likelyCauses",
        "evidenceIds",
        "possibleCauses",
        "possibleSymptoms",
        "diagnosticSteps",
        "solutions",
      ]
    ) {
      const List = Fault[Key];
      if (
        List !== undefined &&
        (!Array.isArray(List) || List.some((item) => typeof item !== "string"))
      ) Errors.push(`${At}.${Key} must be an array of strings.`);
    }
    if (
      Fault.suspectedComponents !== undefined &&
      (!Array.isArray(Fault.suspectedComponents) ||
        Fault.suspectedComponents.some((item: any) =>
          !isObject(item) || typeof item.name !== "string"
        ))
    ) Errors.push(`${At}.suspectedComponents must be [{name, reason}].`);
  }

  return Errors.length
    ? { output: null, errors: Errors }
    : { output: Parsed, errors: [] };
};

/** §4.1 card limits. */
export const DtcLengthLimits = {
  summary: 160,
  severityReason: 120,
  likelyCause: 90,
  componentName: 60,
  componentReason: 90,
  action: 130,
  relatedSummary: 140,
} as const;

/** V12: only a field more than 25% over its limit is worth a repair. */
const TooLong = (text: unknown, limit: number) =>
  typeof text === "string" && text.length > limit * 1.25;

export const dtcLengthViolations = (output: Record<string, any>) => {
  const Errors: string[] = [];
  const check = (text: unknown, limit: number, field: string) => {
    if (TooLong(text, limit)) {
      Errors.push(`${field} is longer than ${limit} characters.`);
    }
  };

  for (const [Index, Fault] of (output.faults ?? []).entries()) {
    if (Fault?.success !== true) continue;
    const At = `faults[${Index}]`;
    check(Fault.summary, DtcLengthLimits.summary, `${At}.summary`);
    check(
      Fault.severityReason,
      DtcLengthLimits.severityReason,
      `${At}.severityReason`,
    );
    (Fault.likelyCauses ?? []).forEach((cause: unknown, i: number) =>
      check(cause, DtcLengthLimits.likelyCause, `${At}.likelyCauses[${i}]`)
    );
    (Fault.suspectedComponents ?? []).forEach((item: any, i: number) => {
      check(
        item?.name,
        DtcLengthLimits.componentName,
        `${At}.suspectedComponents[${i}].name`,
      );
      check(
        item?.reason,
        DtcLengthLimits.componentReason,
        `${At}.suspectedComponents[${i}].reason`,
      );
    });
    check(Fault.nextAction?.text, DtcLengthLimits.action, `${At}.nextAction`);
    check(
      Fault.repairAction?.text,
      DtcLengthLimits.action,
      `${At}.repairAction`,
    );
    check(
      Fault.replacementCondition,
      DtcLengthLimits.action,
      `${At}.replacementCondition`,
    );
  }

  (output.relatedFaults ?? []).forEach((group: any, i: number) =>
    check(
      group?.summary,
      DtcLengthLimits.relatedSummary,
      `relatedFaults[${i}].summary`,
    )
  );

  return Errors;
};

/* -------------------------------------------------------------------------- */
/* V3–V14                                                                     */
/* -------------------------------------------------------------------------- */

const REPLACE = /استبد|تبديل|غيّر|تغيير|\breplac|\bswap out/i;
const CONDITION = /إذا|فقط|بعد (التأكد|أن)|عند تأكيد|\bif\b|\bonly\b|\bonce\b/i;
const MONEY_OR_PART =
  /\d+\s*(\$|€|usd|sar|aed|egp|ريال|درهم|دولار|جنيه|دينار)|رقم القطعة|part\s*(no|number|#)/i;
const CLEAN = /نظّف|نظف|تنظيف|\bclean/i;
const NOT_CLEANABLE =
  /أكسجين|oxygen|\bo2\b|حفاز|catalytic|وحدة التحكم|\becu\b|\becm\b|وساد|airbag/i;

/** V11: a price, a part number, or cleaning a part that must not be cleaned. */
export const isUnsafeAdvice = (text = "") =>
  MONEY_OR_PART.test(text) || (CLEAN.test(text) && NOT_CLEANABLE.test(text));

/* §9 safety floor ---------------------------------------------------------- */

const SeverityRank: Record<string, number> = {
  unknown: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

/** §9: the app treats 85+ as critical; each severity has its own band. */
const SeverityBands: Record<string, [number, number]> = {
  critical: [85, 100],
  high: [65, 84],
  medium: [35, 64],
  low: [0, 34],
};

const inRange = (code: string, from: string, to: string) =>
  code.length === from.length && code >= from && code <= to;

export const severityFloor = (code: string): "critical" | "high" | null => {
  if (["P0217", "P0218", "P0524"].includes(code)) return "critical";
  if (
    inRange(code, "P0300", "P0312") ||
    ["P0087", "P0562", "P0563", "P0335", "P0606"].includes(code) ||
    inRange(code, "C0035", "C0050") ||
    ["U0100", "U0121", "U0151"].includes(code) || /^B00/.test(code)
  ) return "high";
  return null;
};

/** V13 + V14: raise to the floor, keep the percentage inside its band. */
export const applySafetyFloor = (fault: Record<string, any>) => {
  const Floor = severityFloor(fault.code);
  let Severity = (Severities as readonly string[]).includes(fault.severity)
    ? fault.severity
    : "unknown";

  if (Floor && SeverityRank[Severity] < SeverityRank[Floor]) Severity = Floor;
  fault.severity = Severity;

  const Percentage = fault.severityPercentage;
  const Band = SeverityBands[Severity];

  if (
    typeof Percentage !== "number" || !Number.isFinite(Percentage) ||
    Percentage < 0 || Percentage > 100
  ) {
    fault.severityPercentage = Band && Floor ? Band[0] : null;
  } else if (Band) {
    fault.severityPercentage = Math.min(Band[1], Math.max(Band[0], Percentage));
  }

  return fault;
};

const Failure = {
  ar: "تعذر تحليل هذا الكود.",
  en: "This code could not be analysed.",
};

export const failedFault = (
  request: DtcAnalysisRequest,
  observation: DtcObservation,
  error?: string,
) => ({
  code: observation.code,
  ...observationFields(request, observation),
  success: false,
  error: error ?? Failure[request.language],
});

/** Older apps (codes only) get the shape they know: no observation fields. */
const observationFields = (
  request: DtcAnalysisRequest,
  observation: DtcObservation,
) =>
  request.hasObservations
    ? {
      observationId: observation.observationId,
      ...(observation.module ? { module: observation.module } : {}),
      statuses: observation.statuses,
    }
    : {};

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];

const text = (value: unknown) => (typeof value === "string" ? value : "");

const evidenceIdsOf = (request: DtcAnalysisRequest) =>
  new Set([
    ...(request.hasObservations
      ? request.observations.map((observation) => observation.observationId)
      : []),
    ...request.freezeFrames.map((frame) =>
      `freeze:${frame.ecuId}:${frame.frame}`
    ),
    ...request.liveReadings.map((reading) => `live:${reading.parameter}`),
    ...request.history.map((entry) => `history:${entry.code}`),
  ]);

const finalizeFault = (
  request: DtcAnalysisRequest,
  observation: DtcObservation,
  fault: Record<string, any>,
  evidence: Set<string>,
  noEvidence: boolean,
) => {
  const Suffix = request.language === "ar"
    ? " — فقط إذا أكد الفحص تلفه."
    : " — only if testing confirms it has failed.";

  const DiagnosticSteps = strings(fault.diagnosticSteps).filter((step) =>
    !isUnsafeAdvice(step)
  );

  let NextAction = isObject(fault.nextAction) ? fault.nextAction : null;
  let RepairAction = isObject(fault.repairAction) ? fault.repairAction : null;
  let Replacement = text(fault.replacementCondition) || null;

  if (RepairAction && isUnsafeAdvice(text(RepairAction.text))) {
    RepairAction = null;
  }

  // V9: the first step is a check; a replacement moves to its condition.
  if (
    NextAction &&
    (REPLACE.test(text(NextAction.text)) ||
      isUnsafeAdvice(text(NextAction.text)) ||
      NextAction.type === "replace")
  ) {
    if (REPLACE.test(text(NextAction.text))) Replacement ??= NextAction.text;
    const Step = DiagnosticSteps.find((step) => !REPLACE.test(step));
    NextAction = Step ? { type: "inspect", text: Step } : null;
  }

  // V10: a replacement is always conditional.
  if (Replacement && !CONDITION.test(Replacement)) {
    Replacement = Replacement.replace(/[.…]+$/, "") + Suffix;
  }

  const Confidence = typeof fault.confidence === "number" &&
      fault.confidence >= 0 && fault.confidence <= 1
    ? fault.confidence
    : null;

  const Out: Record<string, any> = {
    code: observation.code,
    ...observationFields(request, observation),
    success: true,
    // Legacy fields stay (§4.2); the server fills what Gemini is not asked.
    category: observation.code[0],
    type: isManufacturerCode(observation.code)
      ? "manufacturer_specific"
      : "generic",
    title: text(fault.title),
    nameEn: text(fault.nameEn),
    summary: text(fault.summary),
    description: text(fault.description),
    meaning: text(fault.meaning),
    system: text(fault.system),
    severity: fault.severity,
    severityPercentage: fault.severityPercentage,
    severityReason: text(fault.severityReason),
    severityExplanation: text(fault.severityReason),
    likelyCauses: strings(fault.likelyCauses).slice(0, 2),
    suspectedComponents:
      (Array.isArray(fault.suspectedComponents)
        ? fault.suspectedComponents
        : [])
        .filter((item: any) => isObject(item) && typeof item.name === "string")
        .slice(0, 2)
        .map((item: any) => ({
          name: item.name,
          ...(typeof item.reason === "string" && item.reason
            ? { reason: item.reason }
            : {}),
        })),
    nextAction: NextAction
      ? { type: NextAction.type, text: text(NextAction.text) }
      : null,
    repairAction: RepairAction
      ? { type: RepairAction.type, text: text(RepairAction.text) }
      : null,
    replacementCondition: Replacement,
    ...(text(fault.safetyNote) ? { safetyNote: fault.safetyNote } : {}),
    evidenceIds: strings(fault.evidenceIds).filter((id) => evidence.has(id)),
    possibleCauses: strings(fault.possibleCauses).filter((item) =>
      !isUnsafeAdvice(item)
    ),
    possibleSymptoms: strings(fault.possibleSymptoms),
    diagnosticSteps: DiagnosticSteps,
    solutions: strings(fault.solutions).filter((item) => !isUnsafeAdvice(item)),
    status: observation.statuses[0] ?? "unknown",
    // §6.8: with only a code, confidence is at most 0.4.
    confidence: Confidence === null
      ? null
      : noEvidence
      ? Math.min(0.4, Confidence)
      : Confidence,
  };

  return applySafetyFloor(Out);
};

/**
 * V3–V11, V13, V14 for one model answer covering `group`. Returns the
 * finalised fault per observationId; observations Gemini left out or
 * answered with `success: false` are listed in `missing`.
 */
export const validateDtcFaults = (
  request: DtcAnalysisRequest,
  group: DtcObservation[],
  output: Record<string, any>,
) => {
  const Evidence = evidenceIdsOf(request);
  const NoEvidence = !hasEvidence(request);
  const Done = new Map<string, Record<string, any>>();
  const Declined = new Map<string, string>();

  // Codes-only requests carry no observationId: match on the code instead.
  const find = (fault: Record<string, any>) =>
    group.find((observation) =>
      request.hasObservations
        ? observation.observationId === fault.observationId
        : observation.code === upper(fault.code)
    );

  for (const Fault of output.faults ?? []) {
    if (!isObject(Fault)) continue;
    const Observation = find(Fault);
    if (
      !Observation || upper(Fault.code) !== Observation.code || // V3, V4
      Done.has(Observation.observationId) // V5
    ) continue;

    if (Fault.success !== true) {
      Declined.set(Observation.observationId, text(Fault.error));
      continue;
    }

    Done.set(
      Observation.observationId,
      finalizeFault(request, Observation, Fault, Evidence, NoEvidence),
    );
  }

  return {
    done: Done,
    missing: group.filter((observation) =>
      !Done.has(observation.observationId)
    ),
    declined: Declined,
  };
};

/** V8: at least two different requested codes; at most two groups. */
export const validateRelatedFaults = (
  request: DtcAnalysisRequest,
  groups: unknown[],
) => {
  const Codes = new Set(request.codes);
  const RelatedTypes = [
    "inspect",
    "test",
    "wiring",
    "powerSupply",
    "leak",
    "monitor",
    "professional",
  ];

  return groups
    .filter(isObject)
    .map((group) => ({
      codes: Array.from(new Set(strings(group.codes).map(upper))),
      summary: text(group.summary),
      nextAction: isObject(group.nextAction) &&
          RelatedTypes.includes(group.nextAction.type) &&
          typeof group.nextAction.text === "string" &&
          !isUnsafeAdvice(group.nextAction.text)
        ? { type: group.nextAction.type, text: group.nextAction.text }
        : undefined,
    }))
    .filter((group) =>
      group.codes.length > 1 && group.summary &&
      group.codes.every((code) => Codes.has(code))
    )
    .slice(0, 2)
    .map(({ nextAction, ...group }) =>
      nextAction ? { ...group, nextAction } : group
    );
};

/* -------------------------------------------------------------------------- */
/* Cache key (§10)                                                            */
/* -------------------------------------------------------------------------- */

/**
 * The input that decides the answer. Live readings and the trigger are left
 * out (§10). Null when the answer must not be cached: no vehicle, unless it is
 * a manual lookup without evidence (shared by make, model, year, code).
 */
export const dtcCacheInput = (
  request: DtcAnalysisRequest,
  context: { promptVersion: string; model: string },
): { input: string; manualLookup: boolean } | null => {
  const Base = {
    promptVersion: context.promptVersion,
    model: context.model,
    language: request.language,
    responseStyle: request.responseStyle,
  };

  if (request.vehicleId) {
    return {
      manualLookup: false,
      input: stableStringify({
        ...Base,
        vehicleId: request.vehicleId,
        vehicle: request.vehicle ?? null,
        codes: request.codes,
        observations: request.hasObservations
          ? [...request.observations].sort((a, b) =>
            a.observationId.localeCompare(b.observationId)
          )
          : [],
        freezeFrames: request.freezeFrames,
      }),
    };
  }

  if (request.trigger === "manual_lookup" && !hasEvidence(request)) {
    return {
      manualLookup: true,
      input: stableStringify({
        ...Base,
        make: request.vehicle?.make ?? null,
        model: request.vehicle?.model ?? null,
        year: request.vehicle?.year ?? null,
        codes: [...request.codes].sort(),
      }),
    };
  }

  return null;
};

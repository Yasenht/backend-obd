// deno-lint-ignore-file no-explicit-any
/**
 * Validation of model output for the AI Vehicle Assistant
 * (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md §11, §12, §13, §19.3).
 *
 * The model only writes text and cites context keys. Everything else is
 * decided here:
 *  - every citation must resolve to evidence retrieved for this vehicle;
 *    vehicle-specific sections without verified evidence are removed;
 *  - `sources`, `components` and `dataAsOf` are built from the records;
 *  - actions are filtered to the allowlist with parameter checks;
 *  - HTML, script links, foreign vehicle ids and full VINs never pass;
 *  - `dataSufficiency` cannot claim more than the evidence supports.
 */
import {
  type AssistantLanguage,
  AssistantLimits,
  type AssistantResponseMode,
  assistantText,
  charLength,
  DtcCodePattern,
  maskVinsInText,
  ResponseModeLimits,
  sanitizeModelText,
  SensorKeyPattern,
  SessionIdPattern,
  truncate,
} from "@Helpers/assistant-config.ts";
import { isFleetKey } from "@Helpers/assistant-access.ts";
import { type Evidence, InfoKinds } from "@Helpers/assistant-retrieval.ts";
import type { VehicleContext } from "@Helpers/assistant-context.ts";

export class InvalidModelOutput extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "InvalidModelOutput";
  }
}

export const AllowedActionTypes = [
  "START_DIAGNOSTIC_SCAN",
  "VIEW_DTC_DETAILS",
  "OPEN_DIAGNOSTIC_SESSION",
  "VIEW_LIVE_DATA",
  "RECORD_SENSOR_DATA",
  "COMPARE_DIAGNOSTIC_SESSIONS",
  "VIEW_HEALTH_BASELINE",
  "OPEN_MAINTENANCE_SCHEDULE",
  "ADD_MAINTENANCE_RECORD",
  "GENERATE_PDF_REPORT",
  "OPEN_NOTIFICATION",
  "VIEW_SENSOR_HISTORY",
  "VIEW_HEALTH_SCORE",
  "VIEW_TRIPS",
] as const;

export type ActionType = typeof AllowedActionTypes[number];

const Severities = ["info", "low", "medium", "high", "critical"] as const;
const SeverityAliases: Record<string, string> = {
  moderate: "medium",
  minor: "low",
  major: "high",
  severe: "critical",
};
const ConfidenceLevels = ["low", "moderate", "high"] as const;
const Sufficiency = ["sufficient", "partial", "insufficient", "none"] as const;

/** Kinds that state facts about this vehicle and therefore need evidence. */
const EvidenceKinds = new Set([
  "vehicle_specific",
  "confirmed_diagnostic",
  "historical",
]);

/**
 * Gemini structured-output schema. `content` comes first so it can be
 * streamed as `delta` events while the rest is still being generated.
 */
export const AssistantResponseSchema = {
  type: "object",
  properties: {
    content: { type: "string" },
    sections: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...InfoKinds] },
          title: { type: "string" },
          text: { type: "string" },
          citations: { type: "array", items: { type: "string" } },
        },
        required: ["kind", "text"],
        propertyOrdering: ["kind", "title", "text", "citations"],
      },
    },
    severity: { type: "string", enum: [...Severities], nullable: true },
    confidenceLevel: {
      type: "string",
      enum: [...ConfidenceLevels],
      nullable: true,
    },
    confidence: { type: "number", nullable: true },
    dataSufficiency: { type: "string", enum: [...Sufficiency] },
    citations: { type: "array", items: { type: "string" } },
    followUpQuestions: { type: "array", items: { type: "string" } },
    limitations: { type: "array", items: { type: "string" } },
    recommendedTests: { type: "array", items: { type: "string" } },
    suggestedActions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: [...AllowedActionTypes] },
          label: { type: "string" },
          targetId: { type: "string", nullable: true },
          targetIds: { type: "array", items: { type: "string" } },
          sensorKey: { type: "string", nullable: true },
        },
        required: ["type", "label"],
        propertyOrdering: [
          "type",
          "label",
          "targetId",
          "targetIds",
          "sensorKey",
        ],
      },
    },
  },
  required: ["content", "sections", "dataSufficiency", "citations"],
  propertyOrdering: [
    "content",
    "sections",
    "severity",
    "confidenceLevel",
    "confidence",
    "dataSufficiency",
    "citations",
    "followUpQuestions",
    "limitations",
    "recommendedTests",
    "suggestedActions",
  ],
} as const;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const text = (value: unknown, max: number) => {
  if (typeof value !== "string") return null;
  const Clean = maskVinsInText(sanitizeModelText(value)).trim();
  return Clean ? truncate(Clean, max) : null;
};

const texts = (value: unknown, maxItems: number, maxChars: number) =>
  Array.isArray(value)
    ? Array.from(
      new Set(
        value.map((item) => text(item, maxChars)).filter((
          item,
        ): item is string => !!item),
      ),
    ).slice(0, maxItems)
    : [];

/** Any id of another vehicle in the output invalidates it (§19.3.4). */
const ForeignVehiclePattern = /vehicle:[A-Za-z0-9_-]+|\bveh_[0-9a-f]{12,}\b/gi;

export const mentionsForeignVehicle = (value: string, vehicleKey: string) => {
  const Own = vehicleKey.toLowerCase();
  const OwnPublic = vehicleKey.slice(8).toLowerCase();

  return (value.match(ForeignVehiclePattern) ?? []).some((match) => {
    const Lower = match.toLowerCase();
    return Lower !== Own && Lower !== OwnPublic;
  });
};

/** True when a text names one of these vehicles as a whole word. */
export const namesVehicle = (
  value: string,
  names: readonly string[] | undefined,
) => {
  const Text = value.toLowerCase();
  const isWord = (char: string | undefined) =>
    !!char && /[\p{L}\p{N}]/u.test(char);

  return (names ?? []).some((name) => {
    const Name = name.toLowerCase();
    for (
      let at = Text.indexOf(Name);
      at >= 0;
      at = Text.indexOf(Name, at + 1)
    ) {
      // "Van 1" is not "Van 12".
      if (!isWord(Text[at - 1]) && !isWord(Text[at + Name.length])) return true;
    }
    return false;
  });
};

/** Every text of the model's output, one per line. */
const allTexts = (value: unknown): string =>
  typeof value === "string"
    ? value
    : value && typeof value === "object"
    ? Object.values(value).map(allTexts).join("\n")
    : "";

/** Strip a citation key of brackets/quotes the model may add. */
const citationKey = (value: unknown) =>
  typeof value === "string"
    ? value.trim().replace(/^[\[\("'`]+|[\]\)"'`]+$/g, "")
    : "";

export const presentSource = (evidence: Evidence, vehicleKey: string) => ({
  type: evidence.type,
  id: evidence.id,
  ...(evidence.code ? { code: evidence.code } : {}),
  ...(evidence.sensorKey ? { sensorKey: evidence.sensorKey } : {}),
  label: evidence.label,
  ...(evidence.value !== undefined ? { value: evidence.value } : {}),
  ...(evidence.unit !== undefined ? { unit: evidence.unit } : {}),
  collectedAt: evidence.collectedAt ? evidence.collectedAt.toISOString() : null,
  kind: evidence.kind,
  note: evidence.note ?? null,
  vehicleId: vehicleKey,
});

/** The id the app matches `Section.sourceIds` against. */
const sourceRefId = (evidence: Evidence) =>
  evidence.code ?? evidence.id ?? evidence.sensorKey ?? evidence.key;

/* -------------------------------------------------------------------------- */
/* Actions (§13)                                                              */
/* -------------------------------------------------------------------------- */

export const validateActions = (
  raw: unknown,
  context: Pick<
    VehicleContext,
    "knownCodes" | "knownSessionIds" | "knownNotificationIds"
  >,
  max: number = AssistantLimits.maxActions,
) => {
  if (!Array.isArray(raw)) return { actions: [], rejected: 0 };

  const Actions: any[] = [];
  let Rejected = 0;

  for (const Item of raw as any[]) {
    if (Actions.length >= max) break;

    const Type = Item?.type;
    const Label = text(Item?.label, AssistantLimits.actionLabelChars);

    if (!AllowedActionTypes.includes(Type) || !Label) {
      Rejected++;
      continue;
    }

    const Target = typeof Item.targetId === "string"
      ? Item.targetId.trim()
      : "";
    const SensorKey = typeof Item.sensorKey === "string"
      ? Item.sensorKey.trim()
      : typeof Item.params?.sensorKey === "string"
      ? Item.params.sensorKey.trim()
      : "";
    const Base = { type: Type as ActionType, label: Label };

    switch (Type as ActionType) {
      case "VIEW_DTC_DETAILS": {
        const Code = (Target || String(Item.params?.code ?? "")).toUpperCase();
        if (!DtcCodePattern.test(Code) || !context.knownCodes.has(Code)) {
          Rejected++;
          continue;
        }
        Actions.push({ ...Base, targetId: Code, params: { code: Code } });
        break;
      }

      case "OPEN_DIAGNOSTIC_SESSION": {
        if (
          !SessionIdPattern.test(Target) || !context.knownSessionIds.has(Target)
        ) {
          Rejected++;
          continue;
        }
        Actions.push({ ...Base, targetId: Target });
        break;
      }

      case "COMPARE_DIAGNOSTIC_SESSIONS": {
        const Ids = Array.from(
          new Set(
            (Array.isArray(Item.targetIds) ? Item.targetIds : [])
              .filter((id: unknown): id is string =>
                typeof id === "string" && SessionIdPattern.test(id) &&
                context.knownSessionIds.has(id)
              ),
          ),
        ).slice(0, 10);
        if (Ids.length < 2) {
          Rejected++;
          continue;
        }
        Actions.push({
          ...Base,
          targetIds: Ids,
          params: { sessionIds: Ids.join(",") },
        });
        break;
      }

      case "VIEW_LIVE_DATA":
      case "RECORD_SENSOR_DATA": {
        if (SensorKey && !SensorKeyPattern.test(SensorKey)) {
          Rejected++;
          continue;
        }
        Actions.push(
          SensorKey ? { ...Base, params: { sensorKey: SensorKey } } : Base,
        );
        break;
      }

      case "VIEW_SENSOR_HISTORY": {
        if (!SensorKeyPattern.test(SensorKey)) {
          Rejected++;
          continue;
        }
        Actions.push({ ...Base, params: { sensorKey: SensorKey } });
        break;
      }

      case "OPEN_NOTIFICATION": {
        if (!context.knownNotificationIds.has(Target)) {
          Rejected++;
          continue;
        }
        Actions.push({ ...Base, targetId: Target });
        break;
      }

      default:
        // Parameterless navigation actions: parameters are dropped.
        Actions.push(Base);
    }
  }

  // One action per type and target is enough.
  const Seen = new Set<string>();
  const Unique = Actions.filter((action) => {
    const Key = `${action.type}|${action.targetId ?? ""}|${
      action.params?.sensorKey ?? ""
    }`;
    if (Seen.has(Key)) return false;
    Seen.add(Key);
    return true;
  });

  return { actions: Unique, rejected: Rejected };
};

/* -------------------------------------------------------------------------- */
/* Safety (§12.4)                                                             */
/* -------------------------------------------------------------------------- */

/** Codes that always warrant a physical inspection. */
const SafetyCodePattern =
  /^(P030[0-9]|P0217|P0218|P0118|P0116|P0117|P0562|P0563|P062[0-5]|P0A|C|B00|U01[0-2])/;

export const isSafetyCode = (code: string) => SafetyCodePattern.test(code);

const raiseSeverity = (current: string | null, minimum: "high" | "medium") => {
  const Order = ["info", "low", "medium", "high", "critical"];
  if (!current || Order.indexOf(current) < Order.indexOf(minimum)) {
    return minimum;
  }
  return current;
};

/* -------------------------------------------------------------------------- */
/* Normalisation                                                              */
/* -------------------------------------------------------------------------- */

export interface ValidatedAnswer {
  content: string;
  severity: string | null;
  confidenceLevel: string | null;
  confidence: number | null;
  dataSufficiency: string;
  dataAsOf: string | null;
  sections: Array<
    { kind: string; title?: string; text: string; sourceIds: string[] }
  >;
  sources: ReturnType<typeof presentSource>[];
  suggestedActions: any[];
  followUpQuestions: string[];
  limitations: string[];
  recommendedTests: string[];
  components: Record<string, unknown>;
  rejectedActions: number;
  removedSections: number;
}

export const normalizeAssistantOutput = (
  raw: unknown,
  context: VehicleContext,
  /** AI_DIAGNOSTICS §5.1 caps; without a mode the contract limits apply. */
  mode?: AssistantResponseMode,
): ValidatedAnswer => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidModelOutput("output is not an object");
  }

  const Caps = mode ? ResponseModeLimits[mode] : null;

  const Output = raw as Record<string, any>;
  const Language: AssistantLanguage = context.language;

  const Content = typeof Output.content === "string"
    ? maskVinsInText(sanitizeModelText(Output.content)).trim()
    : "";

  if (!Content) throw new InvalidModelOutput("content is empty");

  if (charLength(Content) > AssistantLimits.contentChars) {
    throw new InvalidModelOutput("content is too long");
  }

  if (mentionsForeignVehicle(JSON.stringify(Output), context.vehicleKey)) {
    throw new InvalidModelOutput("output references another vehicle");
  }

  if (namesVehicle(allTexts(Output), context.hiddenNames)) {
    throw new InvalidModelOutput("output names a vehicle outside the list");
  }

  const ForFleet = isFleetKey(context.vehicleKey);

  /* ---- citations → evidence ------------------------------------------- */

  const Cited = new Map<string, Evidence>();
  const resolve = (keys: unknown) => {
    const Resolved: Evidence[] = [];
    for (const Key of Array.isArray(keys) ? keys : []) {
      const Item = context.evidence.get(citationKey(Key));
      if (Item) Resolved.push(Item);
    }
    return Resolved;
  };

  resolve(Output.citations).forEach((item) => Cited.set(item.key, item));

  /* ---- sections -------------------------------------------------------- */

  let RemovedSections = 0;
  const Sections: ValidatedAnswer["sections"] = [];

  for (
    const Section
      of (Array.isArray(Output.sections) ? Output.sections : []) as any[]
  ) {
    if (Sections.length >= (Caps?.sections ?? AssistantLimits.maxSections)) {
      break;
    }

    const Kind = Section?.kind;
    const Text = text(Section?.text, AssistantLimits.sectionChars);

    if (!InfoKinds.includes(Kind) || !Text) continue;

    const Evidence = resolve(Section.citations ?? Section.sourceIds);

    // §12.1: a vehicle fact without verified evidence is dropped.
    if (EvidenceKinds.has(Kind) && !Evidence.length) {
      RemovedSections++;
      continue;
    }

    Evidence.forEach((item) => Cited.set(item.key, item));

    const Title = text(Section.title, 120);

    Sections.push({
      kind: Kind,
      ...(Title ? { title: Title } : {}),
      text: Text,
      sourceIds: Array.from(new Set(Evidence.map(sourceRefId))),
    });
  }

  if (!Sections.length) {
    // The app needs at least one labelled section; the content is then the
    // model's interpretation, never a confirmed fact.
    Sections.push({
      kind: Cited.size ? "interpretation" : "general_knowledge",
      text: truncate(Content, AssistantLimits.sectionChars),
      sourceIds: Array.from(new Set([...Cited.values()].map(sourceRefId))),
    });
  }

  const Sources = [...Cited.values()].slice(0, AssistantLimits.maxSources);

  /* ---- scalar fields --------------------------------------------------- */

  const SeverityRaw = typeof Output.severity === "string"
    ? Output.severity.toLowerCase()
    : null;
  let Severity: string | null = SeverityRaw
    ? (SeverityAliases[SeverityRaw] ?? SeverityRaw)
    : null;
  if (Severity && !Severities.includes(Severity as any)) Severity = null;

  const ConfidenceLevel = ConfidenceLevels.includes(Output.confidenceLevel)
    ? Output.confidenceLevel
    : null;

  // Out-of-range values are unknown, not clamped (§6.2).
  const Confidence = typeof Output.confidence === "number" &&
      Output.confidence >= 0 && Output.confidence <= 1
    ? Output.confidence
    : null;

  let DataSufficiency: string = Sufficiency.includes(Output.dataSufficiency)
    ? Output.dataSufficiency
    : "insufficient";

  // A fleet's vehicle line carries its state and dates, not only its profile.
  const VehicleEvidence = Sources.filter((item) =>
    ForFleet || item.type !== "vehicle_profile"
  );
  if (
    !VehicleEvidence.length &&
    ["sufficient", "partial"].includes(DataSufficiency)
  ) {
    DataSufficiency = "insufficient";
  }

  /* ---- lists ----------------------------------------------------------- */

  const Limitations = Array.from(
    new Set([
      ...context.limitations,
      ...(RemovedSections
        ? [assistantText("UNVERIFIED_REMOVED", Language)]
        : []),
      ...texts(
        Output.limitations,
        Caps?.limitations ?? AssistantLimits.maxLimitations,
        AssistantLimits.listItemChars,
      ),
    ]),
  );

  const RecommendedTests = texts(
    Output.recommendedTests,
    Caps?.tests ?? AssistantLimits.maxTests,
    AssistantLimits.listItemChars,
  );

  const FollowUps = texts(
    Output.followUpQuestions,
    Caps?.followUps ?? AssistantLimits.maxFollowUps,
    200,
  );

  // Actions open screens of one vehicle; a fleet has none.
  const { actions: Actions, rejected: RejectedActions } = validateActions(
    ForFleet ? [] : Output.suggestedActions,
    context,
    Caps?.actions,
  );

  /* ---- safety ---------------------------------------------------------- */

  const SafetyCodes = Sources
    .map((item) => item.code)
    .filter((code): code is string => !!code && isSafetyCode(code));

  if (SafetyCodes.length) Severity = raiseSeverity(Severity, "high");

  if (
    SafetyCodes.length || Severity === "high" || Severity === "critical" ||
    DataSufficiency === "insufficient" || DataSufficiency === "none"
  ) {
    Limitations.push(assistantText("SAFETY_NOTE", Language));
  }

  /* ---- components from records (§12.7) -------------------------------- */

  const Components: Record<string, unknown> = {};
  const pick = (map: Map<string, Record<string, unknown>>) =>
    Sources.map((item) => map.get(item.key)).filter((item) => !!item);

  const Dtcs = pick(context.components.dtcs);
  const Sensors = pick(context.components.sensors);
  const Charts = pick(context.components.charts);
  const Maintenance = pick(context.components.maintenance);

  if (Dtcs.length) Components.dtcs = Dtcs.slice(0, 10);
  if (Sensors.length) Components.sensors = Sensors.slice(0, 10);
  if (Charts.length) Components.charts = Charts.slice(0, 4);
  if (Maintenance.length) Components.maintenance = Maintenance.slice(0, 10);

  const Summary = context.components.healthSummary;
  if (Summary && Cited.has(Summary.key)) {
    Components.healthSummary = Summary.value;
  }

  /* ---- data age -------------------------------------------------------- */

  const Newest = Sources
    .map((item) => item.collectedAt?.getTime() ?? 0)
    .reduce((max, value) => Math.max(max, value), 0);

  return {
    content: Content,
    severity: Severity,
    confidenceLevel: ConfidenceLevel,
    confidence: Confidence,
    dataSufficiency: DataSufficiency,
    dataAsOf: Newest ? new Date(Newest).toISOString() : null,
    sections: Sections,
    sources: Sources.map((item) => presentSource(item, context.vehicleKey)),
    suggestedActions: Actions,
    followUpQuestions: FollowUps,
    limitations: Array.from(new Set(Limitations)).slice(
      0,
      AssistantLimits.maxLimitations + 4,
    ),
    recommendedTests: RecommendedTests,
    components: Components,
    rejectedActions: RejectedActions,
    removedSections: RemovedSections,
  };
};

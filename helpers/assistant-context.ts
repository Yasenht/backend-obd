// deno-lint-ignore-file no-explicit-any
/**
 * Vehicle context assembly for one assistant request
 * (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md §9, §10).
 *
 * 1. explicit references first (after ownership checks — foreign or unknown
 *    ids are dropped and reported generically, R-AUTH-6 / §19.4);
 * 2. question-driven retrieval with bounded windows;
 * 3. a cached per-vehicle summary keyed by a data version, so it is rebuilt
 *    whenever a scan, DTC, maintenance, plan, score or baseline changes;
 * 4. unsynchronised `localRecords` only when the server has no copy (§9.3);
 * 5. de-duplication by citation key and a token budget that never trims
 *    explicit references or the request's live data.
 */
import { Store } from "@Core/common/store.ts";
import {
  DiagnosticScanModel,
  DtcRecordModel,
  MaintenanceRecordModel,
} from "@Models/health.ts";
import {
  BaselineCollectionModel,
  CapabilitySnapshotModel,
  HealthNotificationModel,
  HealthScoreModel,
  MaintenancePlanModel,
  TripModel,
} from "@Models/health-extended.ts";
import { sha256Hex } from "@Helpers/health.ts";
import {
  assistantConfig,
  type AssistantLanguage,
  assistantText,
  DtcCodePattern,
  estimateTokens,
  SensorKeyPattern,
  truncate,
} from "@Helpers/assistant-config.ts";
import type {
  AssistantContextInput,
  LiveDataInput,
} from "@Helpers/assistant-validators.ts";
import {
  type ComponentData,
  type ContextBlock,
  emptyComponents,
  type Evidence,
  loadAnalyses,
  loadBaseline,
  loadDtcs,
  type LoaderResult,
  loadFreezeFrames,
  loadHealthScore,
  loadLiveData,
  loadLiveRecordings,
  loadMaintenancePlan,
  loadMaintenanceRecords,
  loadNotifications,
  loadReports,
  loadSensorAnomalies,
  loadSensorHistory,
  loadSessions,
  loadTrips,
  loadVehicleProfile,
  type SourceType,
} from "@Helpers/assistant-retrieval.ts";
import type { AssistantAccess } from "@Helpers/assistant-access.ts";
import { SensorAnomalyModel } from "@Models/vehicle-monitoring.ts";
import { DtcAnalysisCacheModel } from "@Models/analyze-dtc.ts";
import { registeredVehicleFilter, VehicleModel } from "@Models/vehicle.ts";

/* -------------------------------------------------------------------------- */
/* Question classification (§9.2 rule 2)                                      */
/* -------------------------------------------------------------------------- */

export const QuestionClasses = [
  "diagnostic",
  "maintenance",
  "live",
  "history",
  "safety",
  "general",
] as const;

export type QuestionClass = typeof QuestionClasses[number];

const ClassPatterns: Record<Exclude<QuestionClass, "general">, RegExp> = {
  diagnostic:
    /\b[PCBU][0-3][0-9A-F]{3}\b|عطل|أعطال|اعطال|كود|رمز|لمبة|المحرك|تشخيص|سبب|فحص|misfire|fault|code|dtc|check engine|diagnos|cause|symptom|error/i,
  maintenance:
    /صيان|زيت|فلتر|فرامل|إطار|اطار|بواجي|تغيير|موعد|كيلو|service|maintenan|oil|filter|brake pad|tire|tyre|spark plug|due|interval/i,
  live:
    /الآن|حالي|حاليا|حالياً|مباشر|حية|حيّة|اللحظة|current|right now|\bnow\b|live|at the moment/i,
  history:
    /سابق|تاريخ|سجل|منذ|اتجاه|تغير|تدهور|مقارنة|قبل|history|previous|trend|since|over time|compare|changed|last (month|week|year)|before/i,
  safety:
    /آمن|امان|أمان|خطر|خطير|قيادة|أقود|اقود|safe|danger|drive it|driving|risk|urgent|emergency/i,
};

const SourceHints: Record<string, QuestionClass[]> = {
  dtc_details: ["diagnostic", "history"],
  faults_list: ["diagnostic"],
  freeze_frame_details: ["diagnostic"],
  diagnostic_scanner: ["diagnostic"],
  diagnostic_session_details: ["diagnostic", "history"],
  vehicle_health_history: ["history", "diagnostic"],
  live_data_dashboard: ["live"],
  sensor_details: ["live", "history"],
  maintenance_center: ["maintenance"],
  vehicle_health_baseline: ["history", "live"],
  vehicle_health_score: ["history", "maintenance"],
  notifications: ["safety"],
  trip_details: ["history"],
  pdf_reports: ["diagnostic"],
  ai_analysis: ["diagnostic", "history"],
};

/** One or more classes; `general` only when nothing else matched. */
export const classifyQuestion = (
  message: string,
  source: string | null,
): QuestionClass[] => {
  const Classes = new Set<QuestionClass>();

  for (const [Class, Pattern] of Object.entries(ClassPatterns)) {
    if (Pattern.test(message)) Classes.add(Class as QuestionClass);
  }

  for (const Class of SourceHints[source ?? ""] ?? []) Classes.add(Class);

  if (!Classes.size) Classes.add("general");

  return QuestionClasses.filter((item) => Classes.has(item));
};

/** DTC codes typed in the question. */
export const codesInText = (message: string) =>
  Array.from(
    new Set(
      (message.toUpperCase().match(/\b[PCBU][0-3][0-9A-F]{3}\b/g) ?? [])
        .filter((code) => DtcCodePattern.test(code)),
    ),
  ).slice(0, 10);

const SensorKeywords: Array<[RegExp, string[]]> = [
  [/حرار|تبريد|coolant|overheat|temperature/i, ["coolant_c"]],
  [/بطاري|شحن|فولت|battery|voltage|charging|alternator/i, [
    "battery_v",
    "control_voltage_v",
  ]],
  [/وقود|استهلاك|fuel|consumption|mileage|trim|lean|rich|خليط/i, [
    "ltft_pct",
    "stft_pct",
    "fuel_rate_lph",
    "maf_gps",
  ]],
  [/زيت|oil/i, ["oil_temp_c"]],
  [/دوران|rpm|idle|خمول|اهتزاز|vibration/i, ["rpm", "engine_load_pct"]],
  [/هواء|maf|intake|air/i, ["maf_gps", "intake_air_c", "map_kpa"]],
  [/حساس الأكسجين|اكسجين|أكسجين|o2|oxygen|lambda/i, ["o2_b1s1_v", "lambda"]],
];

/** DTC families that point at specific sensor series. */
const CodeSensors: Array<[RegExp, string[]]> = [
  [/^P01(7[0-5])/, ["ltft_pct", "stft_pct", "maf_gps"]],
  [/^P030/, ["rpm", "engine_load_pct", "ltft_pct"]],
  [/^P0(11[5-9]|12[5-8]|21[7-8])/, ["coolant_c"]],
  [/^P05(6[0-3])|^P062[0-5]/, ["battery_v", "control_voltage_v"]],
  [/^P010[0-4]/, ["maf_gps", "intake_air_c"]],
  [/^P01[3-6]/, ["o2_b1s1_v", "ltft_pct"]],
];

export const selectSensorKeys = (
  message: string,
  codes: string[],
  referenced: string[],
  liveKeys: string[],
) => {
  const Keys = new Set(referenced);

  for (const [Pattern, Sensors] of SensorKeywords) {
    if (Pattern.test(message)) Sensors.forEach((key) => Keys.add(key));
  }

  for (const Code of codes) {
    for (const [Pattern, Sensors] of CodeSensors) {
      if (Pattern.test(Code)) Sensors.forEach((key) => Keys.add(key));
    }
  }

  // History of what is live now, to compare against.
  liveKeys.slice(0, 6).forEach((key) => Keys.add(key));

  return Array.from(Keys).filter((key) => SensorKeyPattern.test(key)).slice(
    0,
    20,
  );
};

/* -------------------------------------------------------------------------- */
/* Vehicle data version and versioned cache (§10 "Vehicle context summary")   */
/* -------------------------------------------------------------------------- */

/**
 * Hash of the newest change time of every source the summary reads. Any new
 * scan, DTC observation, maintenance change, plan, score, baseline,
 * capability, notification or vehicle record (specs) change produces a new
 * version.
 */
export const vehicleDataVersion = async (vehicleKey: string) => {
  const latest = (model: any) =>
    model.findOne({ vehicleKey })
      .sort({ updatedAt: -1 })
      .project({ updatedAt: 1 })
      .then((doc: any) =>
        doc?.updatedAt ? new Date(doc.updatedAt).getTime() : 0
      )
      .catch(() => 0);

  const Stamps = await Promise.all([
    latest(DiagnosticScanModel),
    latest(DtcRecordModel),
    latest(MaintenanceRecordModel),
    latest(MaintenancePlanModel),
    latest(HealthScoreModel),
    latest(BaselineCollectionModel),
    latest(CapabilitySnapshotModel),
    latest(HealthNotificationModel),
    latest(TripModel),
    latest(SensorAnomalyModel),
    // A new /analyze/dtc result changes the fault cards (E6-A).
    latest(DtcAnalysisCacheModel),
    // The registered vehicle record carries `specs` (catalog C4): a specs
    // edit bumps its `updatedAt` and so invalidates cached summaries.
    vehicleKey.startsWith("vehicle:")
      ? VehicleModel.findOne(registeredVehicleFilter(vehicleKey.slice(8)))
        .project({ updatedAt: 1 })
        .then((doc: any) =>
          doc?.updatedAt ? new Date(doc.updatedAt).getTime() : 0
        )
        .catch(() => 0)
      : Promise.resolve(0),
  ]);

  return (await sha256Hex(`${vehicleKey}|${Stamps.join(",")}`)).slice(0, 16);
};

/**
 * Cache keyed by vehicle + owner + version. Entries can never be served for
 * another vehicle or user, and change automatically with the data.
 */
export const cachedByVersion = async <T>(
  key: string,
  build: () => Promise<T>,
): Promise<T> => {
  const Cached = await Store.get<T>(key).catch(() => null);
  if (Cached !== null && Cached !== undefined) return Cached;

  const Value = await build();
  await Store.set(key, Value, { expiresInMs: assistantConfig().cacheTtlMs })
    .catch(() => {});
  return Value;
};

/* -------------------------------------------------------------------------- */
/* Context                                                                    */
/* -------------------------------------------------------------------------- */

export interface VehicleState {
  activeCodes: string[];
  returnedCodes: string[];
  recentCodes: string[];
  dueItems: number;
  deviations: number;
  score: number | null;
  previousScore: number | null;
  lastScanAt: string | null;
  sessions: number;
}

export interface VehicleContext {
  vehicleKey: string;
  language: AssistantLanguage;
  classes: QuestionClass[];
  blocks: ContextBlock[];
  evidence: Map<string, Evidence>;
  components: ComponentData;
  limitations: string[];
  knownCodes: Set<string>;
  knownSessionIds: Set<string>;
  knownNotificationIds: Set<string>;
  liveAvailable: boolean;
  liveCurrent: boolean;
  estimatedTokens: number;
  trimmedBlocks: string[];
  state: VehicleState;
  /** Fleet assistant: names of vehicles the caller cannot reach now. */
  hiddenNames?: string[];
}

interface SerializedSummary {
  blocks: ContextBlock[];
  evidence: Array<
    Omit<Evidence, "collectedAt"> & { collectedAt: string | null }
  >;
  components: {
    dtcs: Array<[string, Record<string, unknown>]>;
    maintenance: Array<[string, Record<string, unknown>]>;
    healthSummary: ComponentData["healthSummary"];
  };
  sessionIds: string[];
  notificationIds: string[];
  state: VehicleState;
}

/** Always-included summary: profile, open DTCs, last scans, due plan, score, baseline. */
const buildSummary = async (
  access: AssistantAccess,
): Promise<SerializedSummary> => {
  const Components = emptyComponents();
  const Key = access.vehicleKey;

  const [Profile, Sessions, Dtcs, Plan, Baseline] = await Promise.all([
    loadVehicleProfile(Key, access.vehicle),
    loadSessions(Key, { latest: 3, explicit: false }),
    loadDtcs(Key, Components, { recent: 15, explicit: false }),
    loadMaintenancePlan(Key, Components, { explicit: false, onlyDue: true }),
    loadBaseline(Key, false),
  ]);

  const DtcRecords: any[] = (Dtcs.blocks[0]?.data as any[]) ?? [];
  const ActiveCodes = DtcRecords.filter((item) => item.activeInLatestScan)
    .map((item) => item.code);

  const Score = await loadHealthScore(Key, Components, {
    explicit: false,
    activeFaults: Dtcs.blocks.length ? ActiveCodes.length : null,
  });

  const Results = [Profile, Sessions, Dtcs, Plan, Baseline, Score];
  const Scans: any[] = (Sessions.blocks[0]?.data as any[]) ?? [];

  return {
    blocks: Results.flatMap((item) => item.blocks),
    evidence: Results.flatMap((item) => item.evidence).map((item) => ({
      ...item,
      collectedAt: item.collectedAt ? item.collectedAt.toISOString() : null,
    })),
    components: {
      dtcs: Array.from(Components.dtcs.entries()),
      maintenance: Array.from(Components.maintenance.entries()),
      healthSummary: Components.healthSummary,
    },
    sessionIds: Sessions.sessionIds,
    notificationIds: [],
    state: {
      activeCodes: ActiveCodes,
      returnedCodes: DtcRecords
        .filter((item) => item.returnedAfterClear || item.reappearanceCount > 0)
        .map((item) => item.code),
      recentCodes: DtcRecords.map((item) => item.code),
      dueItems: Plan.dueItems,
      deviations: Baseline.deviations.length,
      score: Score.score,
      previousScore: Score.previousScore,
      lastScanAt: Scans[0]?.completedAt ?? Scans[0]?.startedAt ?? null,
      sessions: Scans.length,
    },
  };
};

/** Cached summary of the vehicle's current state (also used by A12). */
export const loadVehicleSummary = async (access: AssistantAccess) => {
  const Version = await vehicleDataVersion(access.vehicleKey);
  return await cachedByVersion(
    `assistant:summary:${access.vehicleKey}:${Version}`,
    () => buildSummary(access),
  );
};

const LocalSourceTypes: Record<string, SourceType> = {
  diagnosticSession: "diagnostic_session",
  dtc: "dtc",
  freezeFrame: "freeze_frame",
  sensor: "sensor_reading",
  liveRecording: "live_recording",
  maintenanceRecord: "maintenance_record",
  maintenancePlanItem: "maintenance_plan_item",
  baselineReport: "baseline",
  trip: "trip",
  diagnosticReport: "diagnostic_report",
  healthScore: "health_score",
  notification: "notification",
};

/** Server citation key for a local record, when the server can hold it. */
const serverKeyFor = (record: { type: string; id: string; data: any }) => {
  switch (record.type) {
    case "diagnosticSession":
      return `session:${record.id}`;
    case "dtc":
      return `dtc:${String(record.data?.code ?? record.id).toUpperCase()}`;
    case "sensor":
      return `sensor:${record.data?.parameter ?? record.id}`;
    case "liveRecording":
      return `recording:${record.id}`;
    case "maintenanceRecord":
      return `maint:${record.id}`;
    case "maintenancePlanItem":
      return `plan:${record.id}`;
    case "trip":
      return `trip:${record.id}`;
    case "notification":
      return `notification:${record.id}`;
    default:
      return null;
  }
};

/** Bound depth, array lengths and strings of an untrusted local summary. */
export const compactData = (value: unknown, depth = 0): unknown => {
  if (typeof value === "string") return truncate(value, depth ? 300 : 500);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (depth >= 4) return null;

  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => compactData(item, depth + 1));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).slice(0, 30).map(([key, item]) => [
        truncate(key, 40, ""),
        compactData(item, depth + 1),
      ]),
    );
  }

  return null;
};

const merge = (target: LoaderResult[], item: LoaderResult) => {
  target.push(item);
  return item;
};

export interface BuildContextInput {
  message: string;
  language: AssistantLanguage;
  context: AssistantContextInput;
  liveData: LiveDataInput;
  /** false when replaying an earlier question's snapshot (regenerate). */
  liveCurrent: boolean;
}

export const buildVehicleContext = async (
  access: AssistantAccess,
  input: BuildContextInput,
): Promise<VehicleContext> => {
  const Key = access.vehicleKey;
  const Ctx = input.context;
  const Language = input.language;
  const Classes = classifyQuestion(input.message, Ctx.source);
  const Has = (item: QuestionClass) => Classes.includes(item);
  const Components = emptyComponents();
  const Results: LoaderResult[] = [];

  /* ---- 1. cached summary ---------------------------------------------- */

  const Summary = await loadVehicleSummary(access);

  for (const [CodeKey, Card] of Summary.components.dtcs) {
    Components.dtcs.set(CodeKey, Card);
  }
  for (const [ItemKey, Card] of Summary.components.maintenance) {
    Components.maintenance.set(ItemKey, Card);
  }
  Components.healthSummary = Summary.components.healthSummary;

  Results.push({
    // Copies: the cached summary object must never be mutated.
    blocks: Summary.blocks.map((block) => ({ ...block })),
    evidence: Summary.evidence.map((item) => ({
      ...item,
      collectedAt: item.collectedAt ? new Date(item.collectedAt) : null,
    })),
    dropped: 0,
  });

  /* ---- 2. explicit references (R-AUTH-6) ------------------------------- */

  const SessionIds = Array.from(
    new Set([
      ...Ctx.diagnosticSessionIds,
      ...Ctx.faultReferences.map((item) => item.sessionId).filter(
        Boolean,
      ) as string[],
      ...Ctx.freezeFrameReferences.map((item) => item.sessionId).filter(
        Boolean,
      ) as string[],
    ]),
  );
  const ReferencedCodes = Array.from(
    new Set(Ctx.faultReferences.map((item) => item.code)),
  );
  const QuestionCodes = codesInText(input.message)
    .filter((code) => !ReferencedCodes.includes(code));
  const ReferencedSensors = Ctx.sensorReferences.map((item) => item.key);
  const LiveKeys = input.liveData.available
    ? input.liveData.readings.map((reading) => reading.parameter)
    : [];

  const [
    ExplicitSessions,
    ExplicitDtcs,
    MentionedDtcs,
    ExplicitMaintenance,
    ExplicitPlan,
    ExplicitRecordings,
    ExplicitTrips,
    ExplicitAnalyses,
    ExplicitNotifications,
    ExplicitReports,
    FreezeFrames,
  ] = await Promise.all([
    loadSessions(Key, { ids: SessionIds, explicit: true }),
    loadDtcs(Key, Components, { codes: ReferencedCodes, explicit: true }),
    loadDtcs(Key, Components, { codes: QuestionCodes, explicit: false }),
    loadMaintenanceRecords(Key, Components, {
      ids: Ctx.maintenanceRecordIds,
      explicit: true,
    }),
    loadMaintenancePlan(Key, Components, {
      ids: Ctx.maintenancePlanItemIds,
      explicit: true,
    }),
    loadLiveRecordings(Key, { ids: Ctx.liveRecordingIds, explicit: true }),
    loadTrips(Key, { ids: Ctx.tripIds, explicit: true }),
    loadAnalyses(Key, { ids: Ctx.analysisIds, explicit: true }),
    loadNotifications(Key, { ids: Ctx.notificationIds, explicit: true }),
    loadReports(Key, Ctx.reportIds),
    loadFreezeFrames(
      Key,
      Ctx.freezeFrameReferences.map((item) => item.sessionId)
        .filter(Boolean) as string[],
    ),
  ]);

  [
    ExplicitSessions,
    ExplicitDtcs,
    ExplicitMaintenance,
    ExplicitPlan,
    ExplicitRecordings,
    ExplicitTrips,
    ExplicitAnalyses,
    ExplicitNotifications,
    ExplicitReports,
    FreezeFrames,
  ].forEach((item) => merge(Results, item));

  // A code typed in the question that this vehicle never reported is not an
  // error; it is simply answered as general knowledge.
  merge(Results, { ...MentionedDtcs, dropped: 0 });

  /* ---- 3. question-driven retrieval (§9.2) ----------------------------- */

  const Retrieved = await Promise.all([
    Has("diagnostic") || Has("history")
      ? loadSessions(Key, { latest: Has("history") ? 10 : 5, explicit: false })
      : null,
    Has("history")
      ? loadDtcs(Key, Components, { recent: 30, explicit: false })
      : null,
    Has("diagnostic") || Has("history")
      ? loadAnalyses(Key, { latest: Has("history") ? 2 : 1, explicit: false })
      : null,
    Has("maintenance")
      ? loadMaintenanceRecords(Key, Components, { latest: 5, explicit: false })
      : null,
    Has("maintenance")
      ? loadMaintenancePlan(Key, Components, { explicit: false })
      : null,
    Has("history") ? loadTrips(Key, { latest: 10, explicit: false }) : null,
    Has("live") || Has("history")
      ? loadLiveRecordings(Key, { latest: 2, explicit: false })
      : null,
    Has("safety") || Has("diagnostic")
      ? loadNotifications(Key, { latest: 5, explicit: false })
      : null,
    Has("live") || Has("history") || Has("safety") || Has("diagnostic")
      ? loadSensorAnomalies(Key, { latest: 10 })
      : null,
    loadSensorHistory(Key, Components, {
      keys: selectSensorKeys(
        input.message,
        [...ReferencedCodes, ...QuestionCodes, ...Summary.state.activeCodes],
        ReferencedSensors,
        LiveKeys,
      ),
      explicitKeys: new Set(ReferencedSensors),
    }),
  ]);

  for (const Item of Retrieved) if (Item) merge(Results, Item);

  if (Ctx.includeBaseline || Ctx.includeHealthScore) {
    // Already in the summary; promote to explicit so they are never trimmed.
    for (const Block of Results[0].blocks) {
      if (
        (Ctx.includeBaseline && Block.key === "baseline") ||
        (Ctx.includeHealthScore && Block.key === "health_score")
      ) {
        Block.explicit = true;
        Block.priority = 95;
      }
    }
  }

  /* ---- 4. live data (§16) ---------------------------------------------- */

  merge(
    Results,
    loadLiveData(input.liveData, Components, { current: input.liveCurrent }),
  );

  /* ---- 5. evidence map and duplicate prevention (§10) ------------------ */

  const Evidence = new Map<string, Evidence>();
  for (const Result of Results) {
    for (const Item of Result.evidence) {
      if (!Evidence.has(Item.key)) Evidence.set(Item.key, Item);
    }
  }

  const Blocks = dedupeBlocks(Results.flatMap((item) => item.blocks));

  /* ---- 6. unsynchronised local records (§9.3) -------------------------- */

  const LocalItems: any[] = [];

  for (const Record of Ctx.localRecords) {
    const ServerKey = serverKeyFor(Record);
    if (ServerKey && Evidence.has(ServerKey)) continue; // server copy wins

    const EvidenceKey = `app:${Record.type}:${Record.id}`;
    const Code = typeof Record.data?.code === "string" &&
        DtcCodePattern.test(Record.data.code.toUpperCase())
      ? Record.data.code.toUpperCase()
      : undefined;
    const SensorKey = typeof Record.data?.parameter === "string" &&
        SensorKeyPattern.test(Record.data.parameter)
      ? Record.data.parameter
      : undefined;

    LocalItems.push({
      ref: EvidenceKey,
      type: Record.type,
      syncStatus: Record.syncStatus,
      collectedAt: Record.collectedAt,
      data: compactData(Record.data),
    });

    Evidence.set(EvidenceKey, {
      key: EvidenceKey,
      type: LocalSourceTypes[Record.type],
      id: Record.id,
      ...(Code ? { code: Code } : {}),
      ...(SensorKey ? { sensorKey: SensorKey } : {}),
      label: truncate(
        String(Record.data?.title ?? Code ?? SensorKey ?? Record.type),
        80,
      ),
      collectedAt: Record.collectedAt ? new Date(Record.collectedAt) : null,
      kind: Record.type === "dtc" || Record.type === "diagnosticSession"
        ? "confirmed_diagnostic"
        : "historical",
      note: assistantText("LOCAL_RECORD_NOTE", Language),
    });

    if (Record.type === "dtc" && Code) {
      Components.dtcs.set(EvidenceKey, {
        code: Code,
        state: typeof Record.data.state === "string"
          ? Record.data.state
          : "unknown",
        firstSeen: Record.data.firstSeenAt ?? null,
        lastSeen: Record.data.lastSeenAt ?? null,
        occurrences: typeof Record.data.occurrenceCount === "number"
          ? Record.data.occurrenceCount
          : null,
      });
    }
  }

  if (LocalItems.length) {
    Blocks.push({
      key: "app_records_unsynchronised",
      priority: 92,
      explicit: true,
      data: LocalItems,
    });
  }

  /* ---- 7. limitations -------------------------------------------------- */

  const Limitations: string[] = [];

  if (Results.some((item) => item.dropped > 0)) {
    Limitations.push(assistantText("REFERENCES_DROPPED", Language));
  }

  if (!input.liveData.available) {
    Limitations.push(assistantText("LIVE_UNAVAILABLE", Language));
  } else if (!input.liveCurrent) {
    Limitations.push(assistantText("LIVE_FROM_QUESTION_TIME", Language));
  }

  if ((Has("diagnostic") || Has("history")) && !Summary.state.sessions) {
    Limitations.push(assistantText("NO_HISTORY", Language));
  } else if (Summary.state.lastScanAt) {
    const Days = Math.floor(
      (Date.now() - new Date(Summary.state.lastScanAt).getTime()) / 86_400_000,
    );

    if (Days >= 30) {
      Limitations.push(
        Language === "ar"
          ? `آخر فحص مخزن كان قبل ${Days} يوماً؛ قد لا يعكس الحالة الحالية.`
          : `The last stored scan is ${Days} days old and may not reflect the current state.`,
      );
    }
  }

  /* ---- 8. token budget (§10) ------------------------------------------- */

  const Budget = trimToBudget(Blocks, assistantConfig().maxInputTokens - 2500);

  /* ---- 9. allowlists for output validation ----------------------------- */

  const KnownCodes = new Set<string>();
  const KnownSessions = new Set<string>();
  const KnownNotifications = new Set<string>();

  for (const Item of Evidence.values()) {
    if (Item.code) KnownCodes.add(Item.code);
    if (
      Item.type === "diagnostic_session" && Item.id &&
      !Item.key.startsWith("app:")
    ) {
      KnownSessions.add(Item.id);
    }
    if (
      Item.type === "notification" && Item.id && !Item.key.startsWith("app:")
    ) {
      KnownNotifications.add(Item.id);
    }
  }

  // Evidence of trimmed blocks cannot be cited any more.
  const KeptRefs = collectRefs(Budget.blocks);
  for (const Item of [...Evidence.keys()]) {
    if (!KeptRefs.has(Item) && !Item.startsWith("live:") && Item !== "live") {
      Evidence.delete(Item);
    }
  }

  return {
    vehicleKey: Key,
    language: Language,
    classes: Classes,
    blocks: Budget.blocks,
    evidence: Evidence,
    components: Components,
    limitations: Limitations,
    knownCodes: KnownCodes,
    knownSessionIds: KnownSessions,
    knownNotificationIds: KnownNotifications,
    liveAvailable: input.liveData.available,
    liveCurrent: input.liveCurrent,
    estimatedTokens: Budget.tokens,
    trimmedBlocks: Budget.trimmed,
    state: Summary.state,
  };
};

/* -------------------------------------------------------------------------- */
/* Duplicate prevention and token budget                                      */
/* -------------------------------------------------------------------------- */

/** Every `ref` value anywhere inside the blocks. */
export const collectRefs = (blocks: ContextBlock[]) => {
  const Refs = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (value && typeof value === "object") {
      for (const [Key, Item] of Object.entries(value)) {
        if (Key === "ref" && typeof Item === "string") Refs.add(Item);
        else walk(Item);
      }
    }
  };
  blocks.forEach((block) => walk(block.data));
  return Refs;
};

/**
 * Merge blocks with the same key and drop list items whose `ref` already
 * appears in a higher-priority block (explicit references win).
 */
export const dedupeBlocks = (blocks: ContextBlock[]) => {
  const ByKey = new Map<string, ContextBlock>();

  for (const Block of blocks) {
    const Existing = ByKey.get(Block.key);
    // Explicit beats retrieved; otherwise the later (wider) window wins.
    if (
      !Existing || (Block.explicit && !Existing.explicit) ||
      (Block.explicit === Existing.explicit &&
        Block.priority >= Existing.priority)
    ) {
      ByKey.set(Block.key, Block);
    }
  }

  const Ordered = [...ByKey.values()].sort((a, b) =>
    Number(b.explicit) - Number(a.explicit) || b.priority - a.priority
  );
  const Seen = new Set<string>();
  const Output: ContextBlock[] = [];

  for (const Block of Ordered) {
    if (Array.isArray(Block.data)) {
      const Items = (Block.data as any[]).filter((item) =>
        !(typeof item?.ref === "string" && Seen.has(item.ref))
      );
      Items.forEach((item) =>
        typeof item?.ref === "string" && Seen.add(item.ref)
      );
      if (Items.length) Output.push({ ...Block, data: Items });
      continue;
    }

    collectRefs([Block]).forEach((ref) => Seen.add(ref));
    Output.push(Block);
  }

  return Output;
};

/** Drop the lowest-priority non-explicit blocks until the budget fits. */
export const trimToBudget = (blocks: ContextBlock[], maxTokens: number) => {
  const Size = (block: ContextBlock) =>
    estimateTokens(JSON.stringify(block.data));
  let Total = blocks.reduce((sum, block) => sum + Size(block), 0);
  const Kept = [...blocks];
  const Trimmed: string[] = [];

  const Candidates = blocks
    .filter((block) => !block.explicit)
    .sort((a, b) => a.priority - b.priority);

  for (const Block of Candidates) {
    if (Total <= maxTokens) break;
    Kept.splice(Kept.indexOf(Block), 1);
    Total -= Size(Block);
    Trimmed.push(Block.key);
  }

  return { blocks: Kept, tokens: Total, trimmed: Trimmed };
};

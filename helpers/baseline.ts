// deno-lint-ignore-file no-explicit-any
/**
 * Baseline processing (BACKEND_API_REQUIREMENTS.md §8, N7, N8).
 *
 *  - The server owns the baseline; the phone only uploads collection windows.
 *  - Versions are immutable. Each change to the reference writes version n+1.
 *  - While a baseline is *establishing*, healthy aggregates are merged exactly
 *    (Welford: count/mean/m2). Once *established*, new windows are compared
 *    against it and never merged, so slow degradation cannot become "normal".
 *  - Only like-for-like comparisons: same sensor, same operating condition and
 *    — when known — the same ambient band.
 *  - `faultContextAggregates` never enter the healthy reference.
 */
import {
  BaselineCollectionModel,
  BaselineVersionModel,
} from "@Models/health-extended.ts";
import { MaintenanceRecordModel } from "@Models/health.ts";
import { isDuplicateKeyError } from "@Helpers/health.ts";
import { round } from "@Helpers/health-api.ts";

export const OperatingConditions = [
  "engineOff",
  "coldStart",
  "warmUp",
  "idle",
  "cruise",
  "acceleration",
  "deceleration",
  "highLoad",
  "unknown",
] as const;

export const BaselineEligibleConditions = new Set([
  "idle",
  "cruise",
  "warmUp",
  "coldStart",
  "highLoad",
]);

export const AmbientBands = ["cold", "mild", "hot", "unknown"] as const;

export const DefaultCollectionTargets = {
  targetSamples: 300,
  targetDays: 3,
  minReferenceSamples: 60,
};

/** Minimum samples in a new window before it is compared at all. */
const MinCurrentSamples = 10;

export interface StatsEntry {
  sensorKey: string;
  unit: string;
  condition: string;
  ambient: string;
  count: number;
  mean: number | null;
  m2: number;
  min: number | null;
  max: number | null;
  dayKeys: string[];
}

/* -------------------------------------------------------------------------- */
/* Pure statistics                                                            */
/* -------------------------------------------------------------------------- */

/** Exact parallel Welford merge (Chan et al.). Never averages means. */
export const mergeStats = (a: StatsEntry, b: StatsEntry): StatsEntry => {
  if (!a.count || a.mean === null) {
    return { ...b, dayKeys: [...new Set(b.dayKeys)].sort() };
  }

  if (!b.count || b.mean === null) {
    return { ...a, dayKeys: [...new Set(a.dayKeys)].sort() };
  }

  const Count = a.count + b.count;
  const Delta = b.mean - a.mean;
  const Mean = a.mean + Delta * b.count / Count;
  const M2 = a.m2 + b.m2 + Delta * Delta * a.count * b.count / Count;

  const pick = (x: number | null, y: number | null, fn: typeof Math.min) =>
    x === null ? y : y === null ? x : fn(x, y);

  return {
    sensorKey: a.sensorKey,
    unit: a.unit || b.unit,
    condition: a.condition,
    ambient: a.ambient,
    count: Count,
    mean: Mean,
    m2: Math.max(0, M2),
    min: pick(a.min, b.min, Math.min),
    max: pick(a.max, b.max, Math.max),
    dayKeys: [...new Set([...a.dayKeys, ...b.dayKeys])].sort().slice(-400),
  };
};

/** Sample standard deviation from a Welford aggregate. */
export const stdDevOf = (entry: StatsEntry) =>
  entry.count > 1 ? Math.sqrt(entry.m2 / (entry.count - 1)) : null;

export const entryKey = (entry: {
  sensorKey: string;
  condition: string;
  ambient: string;
}) => `${entry.sensorKey}|${entry.condition}|${entry.ambient}`;

export const toStatsEntry = (aggregate: any): StatsEntry => ({
  sensorKey: aggregate.sensorKey,
  unit: aggregate.unit ?? "",
  condition: aggregate.condition,
  ambient: aggregate.ambient,
  count: aggregate.count,
  mean: aggregate.mean ?? null,
  m2: aggregate.m2 ?? 0,
  min: aggregate.min ?? null,
  max: aggregate.max ?? null,
  dayKeys: Array.isArray(aggregate.dayKeys) ? aggregate.dayKeys : [],
});

/** Merge a window's healthy, baseline-eligible aggregates into a reference. */
export const mergeIntoReference = (
  reference: StatsEntry[],
  aggregates: any[],
) => {
  const ByKey = new Map(reference.map((entry) => [entryKey(entry), entry]));

  for (const Aggregate of aggregates) {
    if (!BaselineEligibleConditions.has(Aggregate.condition)) continue;
    if (!Aggregate.count) continue;

    const Entry = toStatsEntry(Aggregate);
    const Key = entryKey(Entry);
    const Current = ByKey.get(Key);

    ByKey.set(Key, Current ? mergeStats(Current, Entry) : Entry);
  }

  return Array.from(ByKey.values());
};

/** Readiness of a reference against the collection targets. */
export const assessReference = (
  reference: StatsEntry[],
  targets = DefaultCollectionTargets,
) => {
  if (!reference.length) {
    return { completeness: 0, confidence: 0, established: false };
  }

  const Readiness = reference.map((entry) =>
    Math.min(entry.count / targets.minReferenceSamples, 1) *
    Math.min(new Set(entry.dayKeys).size / targets.targetDays, 1)
  );

  const Ready =
    reference.filter((entry) =>
      entry.count >= targets.minReferenceSamples &&
      new Set(entry.dayKeys).size >= targets.targetDays
    ).length;

  const Completeness = Readiness.reduce((a, b) => a + b, 0) / Readiness.length;
  const Established = Ready >= 3 && Completeness >= 0.8;

  const Samples = reference.reduce((total, entry) => total + entry.count, 0);
  const Confidence = Math.min(
    0.95,
    0.2 + 0.5 * Completeness +
      0.25 * Math.min(Samples / (targets.targetSamples * 3), 1),
  );

  return {
    completeness: round(Completeness, 2),
    confidence: round(Confidence, 2),
    established: Established,
  };
};

export interface Deviation {
  sensorKey: string;
  condition: string;
  ambient: string;
  referenceMean: number;
  currentMean: number;
  deviationPct: number | null;
  severity: "critical" | "high" | "medium" | "low" | "info";
  confidence: number;
  note: string;
}

const ConditionLabels: Record<string, string> = {
  idle: "الخمول",
  cruise: "السير الثابت",
  warmUp: "الإحماء",
  coldStart: "التشغيل البارد",
  highLoad: "الحمل العالي",
};

/**
 * Compare a window against a reference. A deviation is reported only when
 * both a reference (≥ minReferenceSamples) and a current value (≥ 10
 * samples) exist under the same condition — never a guess.
 */
export const computeDeviations = (
  reference: StatsEntry[],
  current: any[],
  minReferenceSamples = DefaultCollectionTargets.minReferenceSamples,
): Deviation[] => {
  const ByKey = new Map(reference.map((entry) => [entryKey(entry), entry]));

  // Reference pooled across ambient bands, used only when either side's
  // ambient band is unknown.
  const Pooled = new Map<string, StatsEntry>();
  for (const Entry of reference) {
    const Key = `${Entry.sensorKey}|${Entry.condition}`;
    const Existing = Pooled.get(Key);
    Pooled.set(
      Key,
      Existing ? mergeStats(Existing, { ...Entry, ambient: "unknown" }) : {
        ...Entry,
        ambient: "unknown",
      },
    );
  }

  const Deviations: Deviation[] = [];

  for (const Aggregate of current) {
    if (!BaselineEligibleConditions.has(Aggregate.condition)) continue;
    if (
      typeof Aggregate.mean !== "number" || Aggregate.count < MinCurrentSamples
    ) continue;

    let Reference = ByKey.get(entryKey(Aggregate));

    if (!Reference && Aggregate.ambient === "unknown") {
      Reference = Pooled.get(`${Aggregate.sensorKey}|${Aggregate.condition}`);
    }

    if (
      !Reference || Reference.mean === null ||
      Reference.count < minReferenceSamples
    ) continue;

    const Delta = Aggregate.mean - Reference.mean;
    const Pct = Math.abs(Reference.mean) > 1e-6
      ? Delta / Math.abs(Reference.mean) * 100
      : null;
    const Std = stdDevOf(Reference);

    let Severity: Deviation["severity"] | null = null;

    if (Std !== null && Std > 1e-9) {
      const Z = Math.abs(Delta) / Std;
      Severity = Z >= 5 ? "high" : Z >= 3.5 ? "medium" : Z >= 2 ? "low" : null;
    } else if (Pct !== null) {
      const Abs = Math.abs(Pct);
      Severity = Abs >= 50
        ? "high"
        : Abs >= 25
        ? "medium"
        : Abs >= 10
        ? "low"
        : null;
    }

    if (!Severity) continue;

    const Confidence = Math.min(
      0.95,
      0.4 + 0.3 * Math.min(Aggregate.count / 60, 1) +
        0.25 * Math.min(Reference.count / (minReferenceSamples * 2), 1),
    );

    Deviations.push({
      sensorKey: Aggregate.sensorKey,
      condition: Aggregate.condition,
      ambient: Aggregate.ambient,
      referenceMean: round(Reference.mean, 3),
      currentMean: round(Aggregate.mean, 3),
      deviationPct: Pct === null ? null : round(Pct, 1),
      severity: Severity,
      confidence: round(Confidence, 2),
      note: `${Delta > 0 ? "أعلى" : "أقل"} من المرجع أثناء ${
        ConditionLabels[Aggregate.condition] ?? Aggregate.condition
      } (نطاق الحرارة: ${Aggregate.ambient}).`,
    });
  }

  const Order = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

  return Deviations.sort((a, b) =>
    Order[a.severity] - Order[b.severity] || b.confidence - a.confidence
  );
};

const RecommendationBySensor: Record<string, string> = {
  stft_pct: "افحص تسريبات الهواء وضغط الوقود قبل استبدال أي حساس.",
  ltft_pct: "افحص تسريبات الهواء وضغط الوقود قبل استبدال أي حساس.",
  stft_b2_pct: "افحص تسريبات الهواء وضغط الوقود في الضفة الثانية.",
  ltft_b2_pct: "افحص تسريبات الهواء وضغط الوقود في الضفة الثانية.",
  coolant_c: "افحص منظم الحرارة ومستوى سائل التبريد والمروحة.",
  battery_v: "اختبر البطارية ونظام الشحن باختبار حمل.",
  control_voltage_v: "اختبر نظام الشحن (الدينامو) والتوصيلات الأرضية.",
  maf_gps: "افحص حساس تدفق الهواء وفلتر الهواء.",
  map_kpa: "افحص خطوط التفريغ وحساس ضغط المشعب.",
  rpm: "افحص ثبات دوران الخمول وصمام الخانق.",
  intake_air_c: "افحص حساس حرارة الهواء الداخل وموقع سحب الهواء.",
};

export const recommendationsFor = (deviations: Deviation[]) =>
  Array.from(
    new Set(
      deviations
        .filter((item) => item.severity !== "low" && item.severity !== "info")
        .map((item) => RecommendationBySensor[item.sensorKey])
        .filter((item): item is string => !!item),
    ),
  );

/* -------------------------------------------------------------------------- */
/* Persistence                                                                */
/* -------------------------------------------------------------------------- */

export const latestBaselineVersion = (vehicleKey: string) =>
  BaselineVersionModel.findOne({ vehicleKey }).sort({ version: -1 });

/**
 * Apply a stored collection: merge it while establishing, otherwise only
 * compare. Returns the outcome reported by N7.
 */
export const applyCollection = async (
  vehicleKey: string,
  collection: any,
  account?: any,
) => {
  const Payload = collection.payload;
  const Targets = {
    ...DefaultCollectionTargets,
    ...(Payload.collectionTargets ?? {}),
  };
  const Latest = await latestBaselineVersion(vehicleKey);

  if (Latest?.status === "established") {
    return {
      baselineVersion: Latest.version,
      status: "established",
      outcome: "compared",
      deviations: computeDeviations(
        Latest.reference as StatsEntry[],
        Payload.aggregates ?? [],
        Targets.minReferenceSamples,
      ),
    };
  }

  const Reference = mergeIntoReference(
    (Latest?.reference as StatsEntry[] | undefined) ?? [],
    Payload.aggregates ?? [],
  );

  if (!Reference.length) {
    return {
      baselineVersion: Latest?.version ?? null,
      status: "insufficient_data",
      outcome: "stored",
      deviations: [],
    };
  }

  const Assessment = assessReference(Reference, Targets);

  for (let Attempt = 0; Attempt < 3; Attempt++) {
    const Version = ((await latestBaselineVersion(vehicleKey))?.version ?? 0) +
      1;

    try {
      await BaselineVersionModel.create({
        vehicleKey,
        ...(account ? { account } : {}),
        version: Version,
        status: Assessment.established ? "established" : "establishing",
        reference: Reference,
        completeness: Assessment.completeness,
        confidence: Assessment.confidence,
        reason: Assessment.established
          ? "Reference established from healthy collection windows."
          : "Healthy collection window merged while establishing.",
        collectionIds: [
          ...((Latest?.collectionIds as string[] | undefined) ?? []),
          collection.collectionId,
        ],
      });

      return {
        baselineVersion: Version,
        status: Assessment.established ? "established" : "establishing",
        outcome: "merged",
        deviations: [],
      };
    } catch (error) {
      // A concurrent collection took this version number; retry.
      if (!isDuplicateKeyError(error)) throw error;
    }
  }

  throw new Error("Could not allocate a baseline version.");
};

/** Pre/post repair means per sensor and condition (§6.8 repairComparison). */
const repairComparison = async (vehicleKey: string, collections: any[]) => {
  const Repair = await MaintenanceRecordModel.findOne({
    vehicleKey,
    type: { $in: ["repair", "partReplacement"] },
  }).sort({ performedAt: -1 });

  if (!Repair) return null;

  const RepairedAt = new Date(Repair.performedAt).getTime();
  const Before = new Map<string, StatsEntry>();
  const After = new Map<string, StatsEntry>();

  for (const Collection of collections) {
    const Target = new Date(Collection.windowStartedAt).getTime() < RepairedAt
      ? Before
      : After;

    for (const Aggregate of Collection.payload?.aggregates ?? []) {
      if (!Aggregate.count || typeof Aggregate.mean !== "number") continue;

      const Key = `${Aggregate.sensorKey}|${Aggregate.condition}`;
      const Entry = toStatsEntry({ ...Aggregate, ambient: "any" });
      const Existing = Target.get(Key);
      Target.set(Key, Existing ? mergeStats(Existing, Entry) : Entry);
    }
  }

  const Items = [];

  for (const [Key, Post] of After) {
    const Pre = Before.get(Key);
    if (!Pre || Pre.mean === null || Post.mean === null) continue;

    const [SensorKey, Condition] = Key.split("|");

    Items.push({
      sensorKey: SensorKey,
      condition: Condition,
      preRepairMean: round(Pre.mean, 3),
      postRepairMean: round(Post.mean, 3),
      changePct: Math.abs(Pre.mean) > 1e-6
        ? round((Post.mean - Pre.mean) / Math.abs(Pre.mean) * 100, 1)
        : null,
      note: "مقارنة متوسطات فقط؛ لا تثبت نجاح الإصلاح.",
    });
  }

  if (!Items.length) return null;

  return {
    maintenanceId: Repair.recordId,
    repairedAt: new Date(Repair.performedAt).toISOString(),
    description: Repair.title,
    items: Items,
  };
};

/** §6.8 BaselineComparison for N8, or null when nothing exists. */
export const buildBaselineComparison = async (
  vehicleKey: string,
  vehicleId: string,
) => {
  const [Latest, Collections] = await Promise.all([
    latestBaselineVersion(vehicleKey),
    BaselineCollectionModel.find({ vehicleKey })
      .sort({ windowStartedAt: -1 })
      .limit(100),
  ]);

  if (!Latest && !Collections.length) return null;

  if (!Latest) {
    return {
      vehicleId,
      baselineVersion: null,
      status: "insufficient_data",
      completeness: 0,
      confidence: 0,
      updatedAt: new Date(Collections[0].updatedAt).toISOString(),
      deviations: [],
      recommendations: [],
      repairComparison: null,
    };
  }

  const InReference = new Set((Latest.collectionIds as string[]) ?? []);
  const Current = Latest.status === "established"
    ? Collections.find((item: any) => !InReference.has(item.collectionId))
    : undefined;

  const Deviations = Current
    ? computeDeviations(
      Latest.reference as StatsEntry[],
      Current.payload?.aggregates ?? [],
      Current.payload?.collectionTargets?.minReferenceSamples ??
        DefaultCollectionTargets.minReferenceSamples,
    )
    : [];

  return {
    vehicleId,
    baselineVersion: String(Latest.version),
    status: Latest.status,
    completeness: Latest.completeness,
    confidence: Latest.confidence,
    updatedAt: new Date(
      Math.max(
        new Date(Latest.createdAt).getTime(),
        Current ? new Date(Current.updatedAt).getTime() : 0,
      ),
    ).toISOString(),
    comparedCollectionId: Current?.collectionId ?? null,
    deviations: Deviations,
    recommendations: recommendationsFor(Deviations),
    repairComparison: await repairComparison(vehicleKey, Collections),
  };
};

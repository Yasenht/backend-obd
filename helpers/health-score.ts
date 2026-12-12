// deno-lint-ignore-file no-explicit-any
/**
 * Vehicle Health Score (BACKEND_API_REQUIREMENTS.md §7, N4–N6, §6.15).
 *
 * Rule-based and fully explained: every penalty is a factor with an `impact`
 * in score points, and `overallScore = clamp(100 + Σ impacts, 0, 100)`.
 * No machine learning is used. Systems that were not read (unsupported, not
 * scanned, communication failed) never count as healthy: they get
 * `score: null`, `supported: false`, and lower coverage and confidence.
 */
import {
  DiagnosticScanModel,
  DtcRecordModel,
  MaintenanceRecordModel,
  SensorReadingModel,
} from "@Models/health.ts";
import {
  CapabilitySnapshotModel,
  HealthScoreModel,
  MaintenancePlanModel,
  OdometerReadingModel,
  TripModel,
} from "@Models/health-extended.ts";
import { severityForDtc } from "@Helpers/health.ts";
import { clamp, round } from "@Helpers/health-api.ts";
import {
  buildBaselineComparison,
  type Deviation,
  recommendationsFor,
} from "@Helpers/baseline.ts";
import { createNotification } from "@Helpers/notifications.ts";

export const ScoreMethodVersion = "rules-v1";

const DayMs = 24 * 60 * 60 * 1000;

export const HealthSystems = [
  "engine",
  "transmission",
  "brakes",
  "electrical",
  "battery",
  "sensors",
  "emissions",
  "cooling",
  "body",
] as const;

export type HealthSystem = typeof HealthSystems[number];

const SystemWeights: Record<HealthSystem, number> = {
  engine: 3,
  emissions: 1,
  cooling: 2,
  battery: 2,
  transmission: 1.5,
  brakes: 2,
  electrical: 1,
  body: 1,
  sensors: 1.5,
};

const SystemLabels: Record<HealthSystem, string> = {
  engine: "المحرك",
  transmission: "ناقل الحركة",
  brakes: "الفرامل والثبات",
  electrical: "الكهرباء والشبكة",
  battery: "البطارية والشحن",
  sensors: "الحساسات",
  emissions: "الانبعاثات",
  cooling: "التبريد",
  body: "الهيكل والسلامة",
};

/** VehicleSystemId (§6.2) → HealthSystem (§6.15). */
const ScanSystemMap: Record<string, HealthSystem> = {
  engine: "engine",
  fuel: "engine",
  ignition: "engine",
  emissions: "emissions",
  cooling: "cooling",
  transmission: "transmission",
  electrical: "electrical",
  network: "electrical",
  hybrid: "electrical",
  abs: "brakes",
  stability: "brakes",
  steering: "brakes",
  srs: "body",
  body: "body",
  tpms: "body",
};

const ReadableStates = new Set([
  "noFaults",
  "faultDetected",
  "inspectionRequired",
]);

/** DTC → HealthSystem using the SAE J2012 groups. */
export const systemForCode = (code: string): HealthSystem => {
  const Upper = code.toUpperCase();

  if (Upper.startsWith("U")) return "electrical";
  if (Upper.startsWith("C")) return "brakes";
  if (Upper.startsWith("B")) return "body";

  if (/^P0(11[5-9]|125|128|21[78])/.test(Upper)) return "cooling";
  if (/^P056[23]/.test(Upper)) return "battery";

  switch (Upper[2]) {
    case "4":
      return "emissions";
    case "6":
    case "A":
      return "electrical";
    case "7":
    case "8":
    case "9":
      return "transmission";
    default:
      return "engine";
  }
};

const SensorSystem: Record<string, HealthSystem> = {
  coolant_c: "cooling",
  oil_temp_c: "cooling",
  battery_v: "battery",
  control_voltage_v: "battery",
};

const severityBase: Record<string, number> = {
  low: 6,
  medium: 12,
  high: 20,
  critical: 30,
};

const stateMultiplier: Record<string, number> = {
  permanent: 1.2,
  confirmed: 1,
  stored: 1,
  intermittent: 0.7,
  pending: 0.5,
  unknown: 0.8,
};

const MaintenanceCategoryLabels: Record<string, string> = {
  engineOil: "زيت المحرك",
  oilFilter: "فلتر الزيت",
  airFilter: "فلتر الهواء",
  fuelFilter: "فلتر الوقود",
  cabinAirFilter: "فلتر المكيف",
  transmissionFluid: "زيت ناقل الحركة",
  sparkPlugs: "البواجي",
  coolant: "سائل التبريد",
  brakeFluid: "زيت الفرامل",
  brakeService: "صيانة الفرامل",
  battery: "البطارية",
  tireReplacement: "تبديل الإطارات",
  tireRotation: "تدوير الإطارات",
  belts: "السيور",
  custom: "بند مخصص",
};

const MaintenanceSystem: Record<string, HealthSystem> = {
  engineOil: "engine",
  oilFilter: "engine",
  airFilter: "engine",
  fuelFilter: "engine",
  sparkPlugs: "engine",
  belts: "engine",
  coolant: "cooling",
  transmissionFluid: "transmission",
  brakeFluid: "brakes",
  brakeService: "brakes",
  battery: "battery",
  tireReplacement: "body",
  tireRotation: "body",
  cabinAirFilter: "body",
  custom: "engine",
};

export interface ScoreFactor {
  factor: string;
  impact: number;
  description: string;
  system: HealthSystem;
}

export interface ScoreInputs {
  now: Date;
  /** Newest first. */
  scans: any[];
  dtcs: any[];
  /** Latest reading per sensor key within 30 days. */
  latestReadings: Map<string, { value: number; recordedAt: Date }>;
  trips: any[];
  planItems: any[];
  odometerKm: number | null;
  maintenance: any[];
  capabilitySystems: any[];
  deviations: Deviation[];
  basedOnScanId: string | null;
}

const isCodeReadingScan = (scan: any) =>
  scan.status !== "failed" && scan.mode !== "liveSnapshot" &&
  scan.mode !== "liveData";

/** Severity of a code from the cached E2 analysis, if any. */
const cachedSeverity = (code: string, scans: any[]) => {
  for (const Scan of scans) {
    const Faults = Scan?.dtcAnalysis?.faults;
    if (!Array.isArray(Faults)) continue;

    const Fault: any = Faults.find((item: any) =>
      String(item?.code ?? "").toUpperCase() === code && item?.success !== false
    );

    if (!Fault) continue;

    const Severity = String(Fault.severity ?? "").toLowerCase();
    if (severityBase[Severity]) {
      return { severity: Severity, title: Fault.title ?? null };
    }

    const Pct = Number(Fault.severityPercentage);
    if (Number.isFinite(Pct)) {
      return {
        severity: Pct >= 80
          ? "critical"
          : Pct >= 60
          ? "high"
          : Pct >= 30
          ? "medium"
          : "low",
        title: Fault.title ?? null,
      };
    }
  }

  return null;
};

const addMonths = (date: Date, months: number) => {
  const Result = new Date(date.getTime());
  Result.setUTCMonth(Result.getUTCMonth() + months);
  return Result;
};

/** Pure score computation; exported for unit tests. */
export const computeHealthScore = (inputs: ScoreInputs) => {
  const Factors: ScoreFactor[] = [];
  const Recommendations: string[] = [];
  const Limitations: string[] = [];
  let UnknownSeverity = 0;
  let HasCriticalCode = false;

  const SuccessfulScans = inputs.scans.filter(isCodeReadingScan);

  /* ---- 1/2. Active DTCs with state, severity and recurrence ------------- */

  const ActiveCodes = inputs.dtcs
    .filter((record) => record.activeInLatestScan)
    .map((record) => {
      const Cached = cachedSeverity(record.code, inputs.scans);
      if (!Cached) UnknownSeverity++;

      const Severity = Cached?.severity ?? severityForDtc(record.code);
      if (Severity === "critical") HasCriticalCode = true;

      return { record, severity: Severity, title: Cached?.title ?? null };
    });

  for (const { record, severity, title } of ActiveCodes) {
    const System = systemForCode(record.code);
    const Impact = -Math.round(
      (severityBase[severity] ?? 12) * (stateMultiplier[record.status] ?? 1),
    );

    Factors.push({
      factor: "active_dtc",
      impact: Impact,
      description: `${record.code}${
        title ? ` — ${title}` : ""
      } (${record.status}, ${severity})`,
      system: System,
    });

    if (record.returnedAfterClear) {
      Factors.push({
        factor: "recurring_dtc",
        impact: -6,
        description: `${record.code} عاد بعد مسح الأكواد`,
        system: System,
      });
      Recommendations.push(
        `الكود ${record.code} عاد بعد المسح؛ مسح الأكواد لا يصلح العطل.`,
      );
    } else if ((record.reappearanceCount ?? 0) > 0) {
      Factors.push({
        factor: "recurring_dtc",
        impact: -Math.min(9, 3 * record.reappearanceCount),
        description: `${record.code} ظهر مجدداً ${record.reappearanceCount} مرة`,
        system: System,
      });
    }
  }

  for (
    const { record, title } of [...ActiveCodes].sort((a, b) =>
      (severityBase[b.severity] ?? 0) - (severityBase[a.severity] ?? 0)
    ).slice(0, 3)
  ) {
    Recommendations.push(
      `شخّص الكود ${record.code}${
        title ? ` (${title})` : ""
      } قبل استبدال أي قطعة.`,
    );
  }

  for (const Record of inputs.dtcs) {
    if (Record.activeInLatestScan || !Record.returnedAfterClear) continue;

    const LastSeen = new Date(Record.lastSeenAt).getTime();
    if (inputs.now.getTime() - LastSeen > 60 * DayMs) continue;

    Factors.push({
      factor: "recent_recurrence",
      impact: -2,
      description: `${Record.code} عاد بعد المسح خلال آخر 60 يوماً`,
      system: systemForCode(Record.code),
    });
  }

  /* ---- 3/4/5. Sensor, battery and cooling indicators -------------------- */

  const Reading = (key: string) => inputs.latestReadings.get(key)?.value;
  const Battery = Reading("battery_v");
  const Control = Reading("control_voltage_v");
  const Coolant = Reading("coolant_c");

  if (typeof Battery === "number") {
    if (Battery < 11.8) {
      Factors.push({
        factor: "low_battery_voltage",
        impact: -15,
        description: `آخر جهد بطارية ${Battery} V (مقاس بالجهاز)`,
        system: "battery",
      });
    } else if (Battery < 12.2) {
      Factors.push({
        factor: "low_battery_voltage",
        impact: -8,
        description: `آخر جهد بطارية ${Battery} V (مقاس بالجهاز)`,
        system: "battery",
      });
    } else if (Battery > 15.2) {
      Factors.push({
        factor: "high_battery_voltage",
        impact: -10,
        description: `آخر جهد بطارية ${Battery} V — شحن زائد محتمل`,
        system: "battery",
      });
    }
  }

  if (typeof Control === "number" && Control < 12) {
    Factors.push({
      factor: "low_control_voltage",
      impact: -8,
      description: `جهد التحكم (ECU) ${Control} V`,
      system: "battery",
    });
  }

  if (typeof Coolant === "number" && Coolant > 105) {
    Factors.push({
      factor: "high_coolant_temp",
      impact: Coolant > 112 ? -15 : -8,
      description: `آخر حرارة تبريد ${Coolant} °C`,
      system: "cooling",
    });
  }

  for (const Key of ["ltft_pct", "ltft_b2_pct"]) {
    const Value = Reading(Key);

    if (typeof Value === "number" && Math.abs(Value) > 15) {
      Factors.push({
        factor: "fuel_trim_out_of_range",
        impact: -6,
        description: `${Key} = ${Value}%`,
        system: "engine",
      });
    }
  }

  const RecentTrips = inputs.trips.filter((trip) =>
    inputs.now.getTime() - new Date(trip.startedAt).getTime() <= 30 * DayMs
  );

  const TripCoolantMax = Math.max(
    -Infinity,
    ...RecentTrips
      .map((trip) => trip.payload?.coolant?.max_c)
      .filter((value: unknown): value is number =>
        typeof value === "number" && Number.isFinite(value)
      ),
  );

  if (
    TripCoolantMax > 110 &&
    !Factors.some((item) => item.factor === "high_coolant_temp")
  ) {
    Factors.push({
      factor: "trip_overheat",
      impact: -8,
      description: `أعلى حرارة تبريد في الرحلات الأخيرة ${TripCoolantMax} °C`,
      system: "cooling",
    });
  }

  const AbnormalTrips =
    RecentTrips.filter((trip) =>
      Array.isArray(trip.payload?.abnormal_readings) &&
      trip.payload.abnormal_readings.length > 0
    ).length;

  if (AbnormalTrips) {
    Factors.push({
      factor: "abnormal_readings",
      impact: -Math.min(6, 2 * AbnormalTrips),
      description: `${AbnormalTrips} رحلة بقراءات غير طبيعية خلال 30 يوماً`,
      system: "sensors",
    });
  }

  /* ---- 6. Maintenance status ------------------------------------------- */

  let MaintenancePenalty = 0;
  let MaintenanceUnknown = 0;

  for (const Item of inputs.planItems) {
    if (!Item?.enabled) continue;

    const Label = Item.category === "custom" && Item.customTitle
      ? Item.customTitle
      : MaintenanceCategoryLabels[Item.category] ?? Item.category;
    const Overdue: string[] = [];
    let Known = false;

    if (
      typeof Item.intervalKm === "number" &&
      typeof Item.lastServiceKm === "number" && inputs.odometerKm !== null
    ) {
      Known = true;
      const By = inputs.odometerKm - (Item.lastServiceKm + Item.intervalKm);
      if (By > 0) Overdue.push(`${Math.round(By).toLocaleString("en")} km`);
    }

    if (typeof Item.intervalMonths === "number" && Item.lastServiceAt) {
      Known = true;
      const Due = addMonths(new Date(Item.lastServiceAt), Item.intervalMonths);
      const Days = Math.floor((inputs.now.getTime() - Due.getTime()) / DayMs);
      if (Days > 0) Overdue.push(`${Days} يوم`);
    }

    if (!Known) {
      MaintenanceUnknown++;
      continue;
    }

    if (!Overdue.length || MaintenancePenalty <= -15) continue;

    MaintenancePenalty -= 5;
    Factors.push({
      factor: "maintenance_overdue",
      impact: -5,
      description: `${Label} متأخر بمقدار ${Overdue.join(" / ")}`,
      system: MaintenanceSystem[Item.category] ?? "engine",
    });
    Recommendations.push(`صيانة متأخرة: ${Label}.`);
  }

  if (MaintenanceUnknown) {
    Limitations.push(
      `${MaintenanceUnknown} بند صيانة بلا بيانات كافية لحساب الاستحقاق.`,
    );
  }

  for (const Record of inputs.maintenance) {
    if (Record?.verification?.outcome !== "worse") continue;

    const Persisting = Record.verification.persistingCodes ?? [];

    Factors.push({
      factor: "repair_not_effective",
      impact: -4,
      description: `التحقق بعد "${Record.title}" أظهر تدهوراً`,
      system: Persisting.length ? systemForCode(Persisting[0]) : "engine",
    });
  }

  /* ---- 9. Baseline deviations ------------------------------------------ */

  let BaselinePenalty = 0;

  for (const Deviation of inputs.deviations) {
    const Base = { high: 8, medium: 5, low: 2 }[Deviation.severity as string] ??
      0;
    const Impact = -Math.round(Base * Deviation.confidence);

    if (!Impact || BaselinePenalty + Impact < -20) continue;

    BaselinePenalty += Impact;
    Factors.push({
      factor: "baseline_deviation",
      impact: Impact,
      description: `${Deviation.sensorKey} (${Deviation.condition}): ${
        Deviation.deviationPct === null ? "" : `${Deviation.deviationPct}% `
      }عن المرجع`,
      system: SensorSystem[Deviation.sensorKey] ?? "engine",
    });
  }

  Recommendations.push(...recommendationsFor(inputs.deviations));

  /* ---- 7. Diagnostic coverage ------------------------------------------ */

  const LatestDetailed = inputs.scans.find((scan) =>
    Array.isArray(scan?.details?.systems)
  );
  const ScanSystemStates = [
    ...(LatestDetailed?.details?.systems ?? []),
    ...inputs.capabilitySystems,
  ];

  const Readable = new Map<HealthSystem, "direct" | "scan" | "codes">();
  const Unreadable = new Map<HealthSystem, string>();

  for (const Entry of ScanSystemStates) {
    const System = ScanSystemMap[Entry?.system];
    if (!System) continue;

    if (ReadableStates.has(Entry.state)) Readable.set(System, "scan");
    else if (!Unreadable.has(System)) {
      Unreadable.set(System, Entry.reason || Entry.state || "unsupported");
    }
  }

  if (SuccessfulScans.length) {
    Readable.set("engine", "scan");
    Readable.set("emissions", "scan");
  }

  const HasReading = (...keys: string[]) =>
    keys.some((key) => inputs.latestReadings.has(key));

  if (HasReading("coolant_c", "oil_temp_c") || TripCoolantMax > -Infinity) {
    Readable.set("cooling", "direct");
  }

  if (HasReading("battery_v", "control_voltage_v")) {
    Readable.set("battery", "direct");
  }

  if (inputs.latestReadings.size || inputs.deviations.length) {
    Readable.set("sensors", "direct");
  }

  for (const { record } of ActiveCodes) {
    const System = systemForCode(record.code);
    if (!Readable.has(System)) Readable.set(System, "codes");
  }

  const TotalWeight = HealthSystems.reduce(
    (total, system) => total + SystemWeights[system],
    0,
  );
  const CoveredWeight = HealthSystems.reduce(
    (total, system) =>
      total +
      (Readable.get(system) === "codes" ? 0.5 : Readable.has(system) ? 1 : 0) *
        SystemWeights[system],
    0,
  );
  const Coverage = round(CoveredWeight / TotalWeight, 2);

  /* ---- Systems ---------------------------------------------------------- */

  const Systems = HealthSystems.map((system) => {
    const SystemFactors = Factors.filter((item) => item.system === system);
    const Source = Readable.get(system);

    if (!Source) {
      return {
        system,
        score: null,
        status: "insufficient_data",
        confidence: 0,
        coverage: 0,
        supported: false,
        factors: [
          Unreadable.get(system) ??
            `لا توجد بيانات مقروءة لنظام ${SystemLabels[system]}`,
          ...SystemFactors.map(({ system: _s, ...rest }) => rest),
        ],
      };
    }

    const Score = clamp(
      100 + SystemFactors.reduce((total, item) => total + item.impact, 0),
      0,
      100,
    );

    return {
      system,
      score: Score,
      status: statusFor(Score),
      confidence: Source === "direct" ? 0.75 : Source === "scan" ? 0.7 : 0.5,
      coverage: Source === "codes" ? 0.5 : 1,
      supported: true,
      factors: SystemFactors.map(({ system: _s, ...rest }) => rest),
    };
  });

  const UnsupportedLabels = HealthSystems
    .filter((system) => !Readable.has(system))
    .map((system) => SystemLabels[system]);

  if (UnsupportedLabels.length) {
    Limitations.push(
      `أنظمة غير مقروءة ولا تُحتسب سليمة: ${UnsupportedLabels.join("، ")}.`,
    );
  }

  const LatestReadiness = SuccessfulScans[0]?.readinessIncomplete ?? [];
  if (LatestReadiness.length) {
    Limitations.push(
      `اختبارات جاهزية غير مكتملة: ${LatestReadiness.join("، ")}.`,
    );
  }

  if (inputs.odometerKm === null && inputs.planItems.length) {
    Limitations.push("لا توجد قراءة عداد؛ لا يمكن حساب الصيانة بالكيلومترات.");
  }

  Limitations.push(
    "الدرجة قواعدية بلا تعلم آلي، وهي دعم للقرار وليست شهادة سلامة.",
  );

  /* ---- Overall ---------------------------------------------------------- */

  const LatestSuccess = SuccessfulScans[0];
  const LatestAt = LatestSuccess
    ? new Date(LatestSuccess.completedAt ?? LatestSuccess.startedAt).getTime()
    : 0;

  const Confidence = round(
    clamp(
      0.25 + 0.4 * Coverage +
        0.2 * Math.min(SuccessfulScans.length / 5, 1) +
        (inputs.now.getTime() - LatestAt <= 30 * DayMs ? 0.1 : 0) -
        0.05 * Math.min(UnknownSeverity, 3),
      0.05,
      0.95,
    ),
    2,
  );

  const Insufficient = SuccessfulScans.length < 2 || Coverage < 0.4;

  if (Insufficient) {
    Limitations.unshift(
      "بيانات غير كافية: يلزم فحصان ناجحان على الأقل وتغطية 40% أو أكثر.",
    );
    Recommendations.push("أجرِ فحصاً شاملاً إضافياً لرفع تغطية البيانات.");
  }

  const RawScore = clamp(
    100 + Factors.reduce((total, item) => total + item.impact, 0),
    0,
    100,
  );

  let Status = Insufficient ? "insufficient_data" : statusFor(RawScore);
  if (
    !Insufficient && HasCriticalCode && ["good", "attention"].includes(Status)
  ) {
    Status = "warning";
  }

  return {
    overallScore: Insufficient ? null : RawScore,
    status: Status,
    confidence: Confidence,
    coverage: Coverage,
    systems: Systems,
    factors: Factors.map(({ system, ...rest }) => ({ ...rest, system })),
    recommendations: Array.from(new Set(Recommendations)),
    limitations: Array.from(new Set(Limitations)),
    generatedAt: inputs.now,
    basedOnScanId: inputs.basedOnScanId,
    insufficientData: Insufficient,
    methodVersion: ScoreMethodVersion,
  };
};

export const statusFor = (score: number) =>
  score >= 85
    ? "good"
    : score >= 70
    ? "attention"
    : score >= 50
    ? "warning"
    : "critical";

/** Latest odometer: newest trusted reading from every stored source. */
export const currentOdometer = async (
  vehicleKey: string,
  plan: any,
  scans: any[],
) => {
  const Candidates: Array<{ km: number; at: number; trust: number }> = [];
  const Trust: Record<string, number> = { ecu: 3, manual: 2, estimated: 1 };

  const Latest = await OdometerReadingModel.find({ vehicleKey })
    .sort({ recordedAt: -1 })
    .limit(20);

  for (const Item of Latest) {
    Candidates.push({
      km: Item.km,
      at: new Date(Item.recordedAt).getTime(),
      trust: Trust[Item.source] ?? 0,
    });
  }

  for (const Item of plan?.odometerHistory ?? []) {
    if (typeof Item?.km !== "number") continue;
    Candidates.push({
      km: Item.km,
      at: new Date(Item.recordedAt).getTime(),
      trust: Trust[Item.source] ?? 0,
    });
  }

  for (const Scan of scans) {
    if (typeof Scan.odometerKm !== "number") continue;
    Candidates.push({
      km: Scan.odometerKm,
      at: new Date(Scan.completedAt ?? Scan.startedAt).getTime(),
      trust: Trust[Scan.odometerSource] ?? 1,
    });
  }

  const Valid = Candidates.filter((item) => Number.isFinite(item.at));
  if (!Valid.length) return null;

  Valid.sort((a, b) => b.at - a.at || b.trust - a.trust);
  return Valid[0].km;
};

export const presentScore = (doc: any) => {
  if (!doc) return null;

  return {
    overallScore: doc.overallScore ?? null,
    status: doc.status,
    confidence: doc.confidence,
    coverage: doc.coverage,
    systems: doc.systems ?? [],
    factors: doc.factors ?? [],
    recommendations: doc.recommendations ?? [],
    limitations: doc.limitations ?? [],
    generatedAt: new Date(doc.generatedAt).toISOString(),
    basedOnScanId: doc.basedOnScanId ?? null,
    insufficientData: !!doc.insufficientData,
    methodVersion: doc.methodVersion,
  };
};

/** Gather the stored history, compute, persist, and notify on a drop. */
export const evaluateHealthScore = async (
  vehicleKey: string,
  vehicleId: string,
  options: { latestScanId?: string | null; requestId?: string; account?: any },
) => {
  const Now = new Date();
  const Since30 = new Date(Now.getTime() - 30 * DayMs);
  const Since90 = new Date(Now.getTime() - 90 * DayMs);

  const [Scans, Dtcs, Readings, Trips, Plan, Maintenance, Capability] =
    await Promise.all([
      DiagnosticScanModel.find({ vehicleKey })
        .sort({ completedAt: -1, startedAt: -1 })
        .limit(20),
      DtcRecordModel.find({ vehicleKey }),
      SensorReadingModel.find({ vehicleKey, recordedAt: { $gte: Since30 } })
        .sort({ recordedAt: -1 })
        .limit(20000),
      TripModel.find({ vehicleKey, deletedAt: null })
        .sort({ startedAt: -1 })
        .limit(20),
      MaintenancePlanModel.findOne({ vehicleKey }),
      MaintenanceRecordModel.find({
        vehicleKey,
        performedAt: { $gte: Since90 },
      }).sort({ performedAt: -1 }).limit(50),
      CapabilitySnapshotModel.findOne({ vehicleKey }).sort({ version: -1 }),
    ]);

  const LatestReadings = new Map<string, { value: number; recordedAt: Date }>();
  for (const Reading of Readings) {
    if (!LatestReadings.has(Reading.key)) {
      LatestReadings.set(Reading.key, {
        value: Reading.value,
        recordedAt: Reading.recordedAt,
      });
    }
  }

  const Baseline = await buildBaselineComparison(vehicleKey, vehicleId);

  const Result = computeHealthScore({
    now: Now,
    scans: Scans,
    dtcs: Dtcs,
    latestReadings: LatestReadings,
    trips: Trips,
    planItems: Plan?.items ?? [],
    odometerKm: await currentOdometer(vehicleKey, Plan, Scans),
    maintenance: Maintenance,
    capabilitySystems: Capability?.payload?.systems ?? [],
    deviations: (Baseline?.deviations ?? []) as Deviation[],
    basedOnScanId: options.latestScanId ?? Scans[0]?.scanId ?? null,
  });

  const Previous = await HealthScoreModel.findOne({
    vehicleKey,
    insufficientData: false,
  }).sort({ generatedAt: -1 });

  const Saved = await HealthScoreModel.create({
    vehicleKey,
    ...(options.account ? { account: options.account } : {}),
    requestId: options.requestId ?? null,
    ...Result,
  });

  if (
    !Result.insufficientData && Previous &&
    typeof Previous.overallScore === "number" &&
    typeof Result.overallScore === "number" &&
    Previous.overallScore - Result.overallScore >= 5
  ) {
    const Drop = Previous.overallScore - Result.overallScore;

    await createNotification({
      vehicleKey,
      account: options.account,
      type: "healthScoreDropped",
      severity: Drop >= 15 ? "high" : Drop >= 10 ? "medium" : "low",
      title: "انخفاض درجة الصحة",
      body:
        `انخفضت الدرجة من ${Previous.overallScore} إلى ${Result.overallScore}${
          Result.factors[0] ? ` (${Result.factors[0].description})` : ""
        }.`,
      dedupeKey: `score:drop:${Now.toISOString().slice(0, 10)}`,
      link: { kind: "healthScore", ref: vehicleId },
    });
  }

  return presentScore(Saved);
};

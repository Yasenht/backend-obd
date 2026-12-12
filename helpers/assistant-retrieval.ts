// deno-lint-ignore-file no-explicit-any
/**
 * Per-source vehicle context loaders for the AI Vehicle Assistant
 * (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md §9).
 *
 * Every query is scoped by `vehicleKey`, windowed (counts and dates) and
 * projected, so no request scans the full history (§10 "Historical
 * retrieval"). Each loader returns:
 *  - a compact data block for the prompt,
 *  - evidence records the model may cite (keyed by a citation key),
 *  - structured component data built from the records (never from model
 *    text, §12.7),
 *  - the ids that were requested but are not this vehicle's (dropped, R-AUTH-6).
 */
import {
  DiagnosticScanModel,
  DtcRecordModel,
  HealthReportModel,
  MaintenanceRecordModel,
  SensorReadingModel,
} from "@Models/health.ts";
import {
  CapabilitySnapshotModel,
  HealthNotificationModel,
  HealthScoreModel,
  LiveRecordingModel,
  MaintenancePlanModel,
  MultiSessionAnalysisModel,
  TripModel,
} from "@Models/health-extended.ts";
import {
  computeStatistics,
  computeTrend,
  severityForDtc,
  systemForDtc,
} from "@Helpers/health.ts";
import { buildBaselineComparison } from "@Helpers/baseline.ts";
import { DtcAnalysisCacheModel } from "@Models/analyze-dtc.ts";
import { currentOdometer } from "@Helpers/health-score.ts";
import { round } from "@Helpers/health-api.ts";
import {
  OpenAnomalyStatuses,
  SensorAnomalyModel,
} from "@Models/vehicle-monitoring.ts";
import { maskVin, truncate } from "@Helpers/assistant-config.ts";
import { specsForModel } from "@Helpers/vehicle-specs.ts";
import type { LiveDataInput } from "@Helpers/assistant-validators.ts";

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export const SourceTypes = [
  "diagnostic_session",
  "dtc",
  "sensor_reading",
  "freeze_frame",
  "maintenance_record",
  "maintenance_plan_item",
  "baseline",
  "ai_report",
  "health_score",
  "trip",
  "live_snapshot",
  "live_recording",
  "notification",
  "diagnostic_report",
  "vehicle_profile",
  // LIVE_DATA_MONITORING_BACKEND_REQUIREMENTS.md §8, source #14. The app shows
  // unknown types without opening them.
  "sensor_anomaly",
] as const;

export type SourceType = typeof SourceTypes[number];

export const InfoKinds = [
  "vehicle_specific",
  "confirmed_diagnostic",
  "historical",
  "interpretation",
  "possible_cause",
  "assumption",
  "general_knowledge",
  "unavailable",
] as const;

export type InfoKind = typeof InfoKinds[number];

/** A record the model may cite. `key` is the citation key in the prompt. */
export interface Evidence {
  key: string;
  type: SourceType;
  id: string | null;
  code?: string;
  sensorKey?: string;
  label: string;
  value?: number | null;
  unit?: string | null;
  collectedAt: Date | null;
  kind: InfoKind;
  note?: string | null;
}

/** Structured component data, keyed by the evidence key it belongs to. */
export interface ComponentData {
  dtcs: Map<string, Record<string, unknown>>;
  sensors: Map<string, Record<string, unknown>>;
  charts: Map<string, Record<string, unknown>>;
  maintenance: Map<string, Record<string, unknown>>;
  healthSummary: { key: string; value: Record<string, unknown> } | null;
}

export interface ContextBlock {
  key: string;
  /** Higher survives token trimming longer. */
  priority: number;
  /** Explicit references and live data are never trimmed (§10). */
  explicit: boolean;
  data: unknown;
}

export interface LoaderResult {
  blocks: ContextBlock[];
  evidence: Evidence[];
  dropped: number;
}

export const emptyComponents = (): ComponentData => ({
  dtcs: new Map(),
  sensors: new Map(),
  charts: new Map(),
  maintenance: new Map(),
  healthSummary: null,
});

const DayMs = 24 * 60 * 60 * 1000;

const iso = (value: unknown) => {
  if (!value) return null;
  const Date_ = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(Date_.getTime()) ? Date_.toISOString() : null;
};

const dateOf = (value: unknown) => {
  const Value = iso(value);
  return Value ? new Date(Value) : null;
};

/** Untrusted free text from stored records: bounded, single line. */
const untrusted = (value: unknown, max = 300) =>
  typeof value === "string" && value.trim()
    ? truncate(value.replace(/\s+/g, " ").trim(), max)
    : null;

const codes = (value: unknown, max = 30) =>
  Array.isArray(value)
    ? value.filter((item) => typeof item === "string").slice(0, max)
    : [];

const result = (): LoaderResult => ({ blocks: [], evidence: [], dropped: 0 });

/* -------------------------------------------------------------------------- */
/* 1–2 Vehicle profile and capabilities                                       */
/* -------------------------------------------------------------------------- */

export const loadVehicleProfile = async (
  vehicleKey: string,
  vehicle: {
    make: string | null;
    model: string | null;
    year: number | null;
    vin: string | null;
    specs?: unknown;
  },
): Promise<LoaderResult> => {
  const Out = result();
  const Capability = await CapabilitySnapshotModel.findOne({ vehicleKey })
    .sort({ version: -1 });
  const Payload = Capability?.payload ?? {};

  Out.blocks.push({
    key: "vehicle",
    priority: 100,
    explicit: true,
    data: {
      ref: "vehicle",
      make: vehicle.make,
      model: vehicle.model,
      year: vehicle.year,
      // User-entered catalog specs; "unknown" (or null: none stored) must be
      // reported as unknown, never guessed from make/model/year (C4).
      specs: specsForModel(vehicle.specs),
      vinMasked: maskVin(vehicle.vin),
      capabilities: Capability
        ? {
          reportedAt: iso(Capability.reportedAt),
          protocol: untrusted(Payload.protocol, 60),
          firmwareVersion: untrusted(Payload.firmwareVersion, 40),
          supportedPidCount: Array.isArray(Payload.supportedPids)
            ? Payload.supportedPids.length
            : null,
          systems: (Array.isArray(Payload.systems) ? Payload.systems : [])
            .slice(0, 20)
            .map((system: any) => ({
              id: untrusted(system?.id, 40),
              state: untrusted(system?.state, 30),
            })),
        }
        : null,
    },
  });

  Out.evidence.push({
    key: "vehicle",
    type: "vehicle_profile",
    id: null,
    label:
      [vehicle.make, vehicle.model, vehicle.year].filter(Boolean).join(" ") ||
      "vehicle",
    collectedAt: dateOf(Capability?.reportedAt),
    kind: "vehicle_specific",
  });

  return Out;
};

/* -------------------------------------------------------------------------- */
/* 3 Diagnostic sessions (+ 5 freeze frames)                                  */
/* -------------------------------------------------------------------------- */

const ScanProjection = {
  scanId: 1,
  mode: 1,
  status: 1,
  startedAt: 1,
  completedAt: 1,
  protocol: 1,
  dtcCodes: 1,
  pendingCodes: 1,
  permanentCodes: 1,
  freezeFrameCodes: 1,
  milOn: 1,
  readinessIncomplete: 1,
  odometerKm: 1,
  unavailable: 1,
  dataCoverage: 1,
};

const presentScan = (scan: any) => ({
  ref: `session:${scan.scanId}`,
  startedAt: iso(scan.startedAt),
  completedAt: iso(scan.completedAt),
  mode: scan.mode,
  status: scan.status,
  protocol: untrusted(scan.protocol, 60),
  dtcCodes: codes(scan.dtcCodes),
  pendingCodes: codes(scan.pendingCodes),
  permanentCodes: codes(scan.permanentCodes),
  freezeFrameCodes: codes(scan.freezeFrameCodes, 10),
  milOn: typeof scan.milOn === "boolean" ? scan.milOn : null,
  readinessIncomplete: codes(scan.readinessIncomplete, 15),
  odometerKm: typeof scan.odometerKm === "number" ? scan.odometerKm : null,
  unavailableFeatures: (scan.unavailable ?? [])
    .slice(0, 10)
    .map((item: any) => untrusted(item?.feature, 80))
    .filter(Boolean),
  dataCoverage: typeof scan.dataCoverage === "number"
    ? scan.dataCoverage
    : null,
});

const scanEvidence = (scan: any): Evidence => ({
  key: `session:${scan.scanId}`,
  type: "diagnostic_session",
  id: scan.scanId,
  label: `scan ${iso(scan.completedAt ?? scan.startedAt)?.slice(0, 10) ?? ""}`
    .trim(),
  collectedAt: dateOf(scan.completedAt ?? scan.startedAt),
  kind: "confirmed_diagnostic",
});

export const loadSessions = async (
  vehicleKey: string,
  options: { ids?: string[]; latest?: number; explicit: boolean },
): Promise<LoaderResult & { sessionIds: string[] }> => {
  const Out = result();
  const Ids = options.ids ?? [];

  const Scans = Ids.length
    ? await DiagnosticScanModel.find({ vehicleKey, scanId: { $in: Ids } })
      .project(ScanProjection)
    : options.latest
    ? await DiagnosticScanModel.find({ vehicleKey })
      .sort({ completedAt: -1, startedAt: -1 })
      .limit(options.latest)
      .project(ScanProjection)
    : [];

  Out.dropped =
    Ids.filter((id) => !Scans.some((scan: any) => scan.scanId === id))
      .length;

  if (Scans.length) {
    Out.blocks.push({
      key: options.explicit ? "sessions_referenced" : "sessions_recent",
      priority: options.explicit ? 95 : 70,
      explicit: options.explicit,
      data: Scans.map(presentScan),
    });
    Out.evidence.push(...Scans.map(scanEvidence));
  }

  return { ...Out, sessionIds: Scans.map((scan: any) => scan.scanId) };
};

/** Freeze-frame records of referenced sessions (decoded summaries only). */
export const loadFreezeFrames = async (
  vehicleKey: string,
  sessionIds: string[],
): Promise<LoaderResult> => {
  const Out = result();
  if (!sessionIds.length) return Out;

  const Scans = await DiagnosticScanModel.find({
    vehicleKey,
    scanId: { $in: sessionIds },
  }).project({
    scanId: 1,
    startedAt: 1,
    completedAt: 1,
    freezeFrameCodes: 1,
    rawRecords: 1,
  });

  const Frames = Scans
    .filter((scan: any) => (scan.freezeFrameCodes ?? []).length)
    .map((scan: any) => ({
      ref: `freeze:${scan.scanId}`,
      sessionRef: `session:${scan.scanId}`,
      triggerCodes: codes(scan.freezeFrameCodes, 10),
      values: (scan.rawRecords ?? [])
        .filter((record: any) =>
          /^02/.test(String(record?.command ?? "").replace(/\s+/g, "")) ||
          /freeze/i.test(record?.decodedSummary ?? "")
        )
        .slice(0, 15)
        .map((record: any) => untrusted(record?.decodedSummary, 160))
        .filter(Boolean),
      capturedAt: iso(scan.completedAt ?? scan.startedAt),
    }));

  if (Frames.length) {
    Out.blocks.push({
      key: "freeze_frames",
      priority: 90,
      explicit: true,
      data: Frames,
    });

    for (const Frame of Frames) {
      Out.evidence.push({
        key: Frame.ref,
        type: "freeze_frame",
        id: Frame.ref.slice(7),
        label: `freeze frame ${Frame.triggerCodes.join(", ")}`,
        collectedAt: dateOf(Frame.capturedAt),
        kind: "confirmed_diagnostic",
      });
    }
  }

  return Out;
};

/* -------------------------------------------------------------------------- */
/* 4 DTC history                                                              */
/* -------------------------------------------------------------------------- */

export const loadDtcs = async (
  vehicleKey: string,
  components: ComponentData,
  options: { codes?: string[]; recent?: number; explicit: boolean },
): Promise<LoaderResult & { codes: string[] }> => {
  const Out = result();
  const Wanted = options.codes ?? [];

  const Records = Wanted.length
    ? await DtcRecordModel.find({ vehicleKey, code: { $in: Wanted } })
      .project({ raw: 0 })
    : options.recent
    ? await DtcRecordModel.find({ vehicleKey })
      .sort({ activeInLatestScan: -1, lastSeenAt: -1 })
      .limit(options.recent)
      .project({ raw: 0 })
    : [];

  Out.dropped =
    Wanted.filter((code) =>
      !Records.some((record: any) => record.code === code)
    ).length;

  if (!Records.length) return { ...Out, codes: [] };

  const Analyses = await storedDtcAnalyses(
    vehicleKey,
    Records.map((record: any) => record.code),
  );

  Out.blocks.push({
    key: options.explicit ? "dtcs_referenced" : "dtc_history",
    priority: options.explicit ? 95 : 80,
    explicit: options.explicit,
    data: Records.map((record: any) => ({
      ref: `dtc:${record.code}`,
      code: record.code,
      state: record.status,
      activeInLatestScan: !!record.activeInLatestScan,
      firstSeenAt: iso(record.firstSeenAt),
      lastSeenAt: iso(record.lastSeenAt),
      occurrenceCount: record.occurrenceCount ?? null,
      scanCount: record.scanCount ?? null,
      reappearanceCount: record.reappearanceCount ?? 0,
      returnedAfterClear: !!record.returnedAfterClear,
      manuallyClearedAt: iso(record.manuallyClearedAt),
      statesSeen: codes(record.statesSeen, 10),
      ecu: untrusted(record.ecu, 40),
      description: untrusted(record.description, 300),
      firstSeenOdometerKm: record.firstSeenOdometerKm ?? null,
      lastSeenOdometerKm: record.lastSeenOdometerKm ?? null,
      // The /analyze/dtc result shown on the card, so the answer agrees.
      ...(Analyses.has(record.code)
        ? {
          storedAnalysis: Object.fromEntries(
            Object.entries(Analyses.get(record.code)!).map((
              [key, value],
            ) => [key, untrusted(value, 130)]),
          ),
        }
        : {}),
    })),
  });

  for (const Record of Records) {
    const Key = `dtc:${Record.code}`;

    Out.evidence.push({
      key: Key,
      type: "dtc",
      id: Record.code,
      code: Record.code,
      label: Record.description
        ? `${Record.code} — ${truncate(String(Record.description), 60)}`
        : Record.code,
      collectedAt: dateOf(Record.lastSeenAt),
      kind: "confirmed_diagnostic",
    });

    components.dtcs.set(Key, {
      code: Record.code,
      ...(Record.description
        ? { description: truncate(String(Record.description), 300) }
        : {}),
      severity: severityForDtc(Record.code),
      state: Record.status ?? "unknown",
      ...(Record.ecu ? { ecu: Record.ecu } : {}),
      system: systemForDtc(Record.code),
      firstSeen: iso(Record.firstSeenAt),
      lastSeen: iso(Record.lastSeenAt),
      occurrences: Record.occurrenceCount ?? null,
      ...Analyses.get(Record.code),
    });
  }

  return { ...Out, codes: Records.map((record: any) => record.code) };
};

/** Card limits (AI_DIAGNOSTICS_AND_ASSISTANT_BACKEND_REQUIREMENTS.md §5.2). */
const CardFieldChars = {
  likelyCause: 90,
  suspectedComponent: 60,
  nextAction: 130,
};

/**
 * §5.2 / owner decision E6-A: `likelyCause`, `suspectedComponent` and
 * `nextAction` come only from a stored, unexpired /analyze/dtc result for
 * the same car and code. Nothing is generated here; absent when none exists.
 */
export const storedDtcAnalyses = async (
  vehicleKey: string,
  codes: string[],
) => {
  const Fields = new Map<string, Record<string, string>>();
  if (!codes.length) return Fields;

  const Entries = await DtcAnalysisCacheModel.find({
    vehicleKey,
    codes: { $in: codes },
    expiresAt: { $gt: new Date() },
  })
    .sort({ updatedAt: -1 })
    .limit(20)
    .project({ response: 1 });

  for (const Entry of Entries as any[]) {
    for (const Fault of Entry.response?.faults ?? []) {
      if (
        Fault?.success !== true || Fields.has(Fault.code) ||
        !codes.includes(Fault.code)
      ) continue;

      const Card: Record<string, string> = {};
      const LikelyCause = Fault.likelyCauses?.[0];
      const Component = Fault.suspectedComponents?.[0]?.name;
      const NextAction = Fault.nextAction?.text;

      if (typeof LikelyCause === "string" && LikelyCause) {
        Card.likelyCause = truncate(LikelyCause, CardFieldChars.likelyCause);
      }
      if (typeof Component === "string" && Component) {
        Card.suspectedComponent = truncate(
          Component,
          CardFieldChars.suspectedComponent,
        );
      }
      if (typeof NextAction === "string" && NextAction) {
        Card.nextAction = truncate(NextAction, CardFieldChars.nextAction);
      }

      if (Object.keys(Card).length) Fields.set(Fault.code, Card);
    }
  }

  return Fields;
};

/* -------------------------------------------------------------------------- */
/* 6 Maintenance history and plan                                             */
/* -------------------------------------------------------------------------- */

export const loadMaintenanceRecords = async (
  vehicleKey: string,
  components: ComponentData,
  options: { ids?: string[]; latest?: number; explicit: boolean },
): Promise<LoaderResult> => {
  const Out = result();
  const Ids = options.ids ?? [];

  const Records = Ids.length
    ? await MaintenanceRecordModel.find({ vehicleKey, recordId: { $in: Ids } })
    : options.latest
    ? await MaintenanceRecordModel.find({ vehicleKey })
      .sort({ performedAt: -1 })
      .limit(options.latest)
    : [];

  Out.dropped =
    Ids.filter((id) => !Records.some((record: any) => record.recordId === id))
      .length;

  if (!Records.length) return Out;

  Out.blocks.push({
    key: options.explicit ? "maintenance_referenced" : "maintenance_history",
    priority: options.explicit ? 95 : 65,
    explicit: options.explicit,
    data: Records.map((record: any) => ({
      ref: `maint:${record.recordId}`,
      type: record.type,
      title: untrusted(record.title, 120),
      performedAt: iso(record.performedAt),
      odometerKm: record.odometerKm ?? null,
      partsReplaced: (record.partsReplaced ?? []).slice(0, 10)
        .map((part: unknown) => untrusted(part, 60)),
      dtcCodesBefore: codes(record.dtcCodesBefore),
      // User-entered notes: untrusted data, bounded (§19.3).
      userNotes: untrusted(record.notes, 300),
      verification: record.verification
        ? {
          outcome: record.verification.outcome ?? null,
          resolvedCodes: codes(record.verification.resolvedCodes),
          persistingCodes: codes(record.verification.persistingCodes),
          newCodes: codes(record.verification.newCodes),
        }
        : null,
    })),
  });

  for (const Record of Records) {
    const Key = `maint:${Record.recordId}`;
    const Title = untrusted(Record.title, 80) ?? String(Record.type);

    Out.evidence.push({
      key: Key,
      type: "maintenance_record",
      id: Record.recordId,
      label: Title,
      collectedAt: dateOf(Record.performedAt),
      kind: "historical",
    });

    components.maintenance.set(Key, {
      id: Record.recordId,
      title: Title,
      state: "ok",
      lastDoneAt: iso(Record.performedAt),
      lastDoneKm: Record.odometerKm ?? null,
    });
  }

  return Out;
};

const addMonths = (date: Date, months: number) => {
  const Result = new Date(date.getTime());
  Result.setUTCMonth(Result.getUTCMonth() + months);
  return Result;
};

/** Due state of one plan item from its interval and the latest odometer. */
export const planItemDue = (
  item: any,
  odometerKm: number | null,
  now = new Date(),
) => {
  let NextDueKm: number | null = null;
  let RemainingKm: number | null = null;
  let NextDueDate: Date | null = null;
  let RemainingDays: number | null = null;

  if (
    typeof item.intervalKm === "number" &&
    typeof item.lastServiceKm === "number"
  ) {
    NextDueKm = item.lastServiceKm + item.intervalKm;
    if (odometerKm !== null) RemainingKm = Math.round(NextDueKm! - odometerKm);
  }

  if (typeof item.intervalMonths === "number" && item.lastServiceAt) {
    NextDueDate = addMonths(new Date(item.lastServiceAt), item.intervalMonths);
    RemainingDays = Math.floor((NextDueDate.getTime() - now.getTime()) / DayMs);
  }

  const Signals: string[] = [];
  if (RemainingKm !== null) {
    Signals.push(
      RemainingKm < 0
        ? "overdue"
        : RemainingKm <= 500
        ? "dueNow"
        : RemainingKm <= 1500
        ? "upcoming"
        : "ok",
    );
  }
  if (RemainingDays !== null) {
    Signals.push(
      RemainingDays < 0
        ? "overdue"
        : RemainingDays <= 7
        ? "dueNow"
        : RemainingDays <= 30
        ? "upcoming"
        : "ok",
    );
  }

  const Order = ["overdue", "dueNow", "upcoming", "ok"];
  const State = Signals.length
    ? Order.find((state) => Signals.includes(state))!
    : "unknown";

  return {
    state: State,
    nextDueKm: NextDueKm,
    remainingKm: RemainingKm,
    nextDueDate: NextDueDate ? NextDueDate.toISOString() : null,
    remainingDays: RemainingDays,
  };
};

export const loadMaintenancePlan = async (
  vehicleKey: string,
  components: ComponentData,
  options: { ids?: string[]; explicit: boolean; onlyDue?: boolean },
): Promise<LoaderResult & { dueItems: number }> => {
  const Out = result();
  const Plan = await MaintenancePlanModel.findOne({ vehicleKey });
  const Ids = options.ids ?? [];
  const Items: any[] = (Plan?.items ?? []).filter((item: any) =>
    item?.enabled !== false
  );

  Out.dropped =
    Ids.filter((id) => !Items.some((item) => item.id === id)).length;

  if (!Plan || !Items.length) return { ...Out, dueItems: 0 };

  const Odometer = await currentOdometer(vehicleKey, Plan, []);
  const Selected =
    (Ids.length ? Items.filter((item) => Ids.includes(item.id)) : Items)
      .map((item) => ({ item, due: planItemDue(item, Odometer) }))
      .filter(({ due }) =>
        !options.onlyDue ||
        ["overdue", "dueNow", "upcoming"].includes(due.state)
      )
      .slice(0, 15);

  if (!Selected.length) return { ...Out, dueItems: 0 };

  Out.blocks.push({
    key: options.explicit ? "maintenance_plan_referenced" : "maintenance_plan",
    priority: options.explicit ? 95 : 60,
    explicit: options.explicit,
    data: {
      currentOdometerKm: Odometer,
      items: Selected.map(({ item, due }) => ({
        ref: `plan:${item.id}`,
        category: item.category,
        title: untrusted(item.customTitle, 80) ?? item.category,
        intervalKm: item.intervalKm ?? null,
        intervalMonths: item.intervalMonths ?? null,
        lastServiceKm: item.lastServiceKm ?? null,
        lastServiceAt: item.lastServiceAt ?? null,
        ...due,
      })),
    },
  });

  for (const { item, due } of Selected) {
    const Key = `plan:${item.id}`;
    const Title = untrusted(item.customTitle, 80) ?? String(item.category);

    Out.evidence.push({
      key: Key,
      type: "maintenance_plan_item",
      id: item.id,
      label: Title,
      value: due.remainingKm,
      unit: due.remainingKm !== null ? "km" : null,
      collectedAt: dateOf(Plan.updatedAt),
      kind: "vehicle_specific",
    });

    components.maintenance.set(Key, {
      id: item.id,
      title: Title,
      state: due.state,
      nextDueKm: due.nextDueKm,
      remainingKm: due.remainingKm,
      nextDueDate: due.nextDueDate,
      lastDoneAt: item.lastServiceAt ?? null,
      lastDoneKm: item.lastServiceKm ?? null,
    });
  }

  return {
    ...Out,
    dueItems:
      Selected.filter(({ due }) => ["overdue", "dueNow"].includes(due.state))
        .length,
  };
};

/* -------------------------------------------------------------------------- */
/* 7 Historical sensor data                                                   */
/* -------------------------------------------------------------------------- */

/** Pick up to `max` recorded points, evenly spaced (never interpolated). */
export const samplePoints = <T>(points: T[], max: number) => {
  if (points.length <= max) return points;

  const Step = (points.length - 1) / (max - 1);
  return Array.from(
    { length: max },
    (_, index) => points[Math.round(index * Step)],
  );
};

export const loadSensorHistory = async (
  vehicleKey: string,
  components: ComponentData,
  options: { keys: string[]; explicitKeys: Set<string>; windowDays?: number },
): Promise<LoaderResult> => {
  const Out = result();
  const Since = new Date(Date.now() - (options.windowDays ?? 365) * DayMs);
  const Series: any[] = [];

  await Promise.all(
    options.keys.slice(0, 20).map(async (key) => {
      const Readings = await SensorReadingModel.find({
        vehicleKey,
        key,
        recordedAt: { $gte: Since },
      })
        .sort({ recordedAt: -1 })
        .limit(500)
        .project({ key: 1, value: 1, unit: 1, label: 1, recordedAt: 1 });

      if (!Readings.length) {
        if (options.explicitKeys.has(key)) Out.dropped++;
        return;
      }

      const Chronological = [...Readings].reverse();
      const Stats = computeStatistics(
        Chronological.map((item: any) => item.value),
      );
      const Trend = computeTrend(
        Chronological.map((item: any) => ({
          at: new Date(item.recordedAt),
          value: item.value,
        })),
      );
      const First = Chronological[0];
      const Latest = Chronological[Chronological.length - 1];
      const Unit = String(Latest.unit ?? "");
      const Label = untrusted(Latest.label, 60) ?? key;
      const Key = `sensor:${key}`;

      Series.push({
        ref: Key,
        parameter: key,
        label: Label,
        unit: Unit,
        count: Stats.sampleCount,
        min: Stats.min,
        max: Stats.max,
        mean: Stats.mean === null ? null : round(Stats.mean, 3),
        first: { value: First.value, recordedAt: iso(First.recordedAt) },
        latest: { value: Latest.value, recordedAt: iso(Latest.recordedAt) },
        trend: Trend
          ? {
            slopePerDay: Trend.slopePerDay,
            r2: Trend.r2,
            spanDays: Trend.spanDays,
          }
          : null,
      });

      Out.evidence.push({
        key: Key,
        type: "sensor_reading",
        id: null,
        sensorKey: key,
        label: `${Label} (${Stats.sampleCount})`,
        value: Latest.value,
        unit: Unit,
        collectedAt: dateOf(Latest.recordedAt),
        kind: "historical",
      });

      components.sensors.set(Key, {
        parameter: key,
        label: Label,
        value: Latest.value,
        unit: Unit,
        min: Stats.min,
        max: Stats.max,
        avg: Stats.mean === null ? null : round(Stats.mean, 3),
        sampledAt: iso(Latest.recordedAt),
        periodStart: iso(First.recordedAt),
        periodEnd: iso(Latest.recordedAt),
        isLive: false,
      });

      if (Chronological.length >= 3) {
        components.charts.set(Key, {
          parameter: key,
          label: Label,
          unit: Unit,
          points: samplePoints(Chronological, 24).map((item: any) => ({
            value: item.value,
            at: iso(item.recordedAt),
          })),
        });
      }
    }),
  );

  if (Series.length) {
    const Explicit = Series.some((item) =>
      options.explicitKeys.has(item.parameter)
    );
    Out.blocks.push({
      key: "sensor_history",
      priority: Explicit ? 95 : 60,
      explicit: Explicit,
      data: Series.sort((a, b) => a.parameter.localeCompare(b.parameter)),
    });
  }

  return Out;
};

/* -------------------------------------------------------------------------- */
/* 8 Live data (request body only, §16)                                       */
/* -------------------------------------------------------------------------- */

export const loadLiveData = (
  liveData: LiveDataInput,
  components: ComponentData,
  options: { current: boolean },
): LoaderResult => {
  const Out = result();

  if (!liveData.available) {
    Out.blocks.push({
      key: "live_data",
      priority: 100,
      explicit: true,
      data: { available: false, reason: liveData.reason },
    });
    return Out;
  }

  Out.blocks.push({
    key: "live_data",
    priority: 100,
    explicit: true,
    data: {
      ref: "live",
      available: true,
      // `current: false` = captured when an earlier question was asked.
      current: options.current,
      mode: liveData.mode,
      capturedAt: liveData.capturedAt,
      windowStart: liveData.windowStart,
      windowEnd: liveData.windowEnd,
      operatingCondition: liveData.operatingCondition,
      staleExcluded: liveData.excludedStale,
      readings: liveData.readings.map((reading) => ({
        ref: `live:${reading.parameter}`,
        parameter: reading.parameter,
        label: reading.label,
        value: reading.value,
        unit: reading.unitLabel || reading.unit,
        source: reading.source,
        sampledAt: reading.sampledAt,
        ...(reading.min !== undefined ? { min: reading.min } : {}),
        ...(reading.max !== undefined ? { max: reading.max } : {}),
        ...(reading.avg !== undefined ? { avg: reading.avg } : {}),
        ...(reading.count !== undefined ? { count: reading.count } : {}),
      })),
    },
  });

  Out.evidence.push({
    key: "live",
    type: "live_snapshot",
    id: null,
    label: "live snapshot",
    collectedAt: dateOf(liveData.capturedAt),
    kind: "vehicle_specific",
  });

  for (const Reading of liveData.readings) {
    const Key = `live:${Reading.parameter}`;
    const Unit = Reading.unitLabel || Reading.unit;

    Out.evidence.push({
      key: Key,
      type: "live_snapshot",
      id: null,
      sensorKey: Reading.parameter,
      label: Reading.label,
      value: Reading.value,
      unit: Unit,
      collectedAt: dateOf(Reading.sampledAt),
      kind: "vehicle_specific",
      note: options.current ? null : "captured at question time",
    });

    components.sensors.set(Key, {
      parameter: Reading.parameter,
      label: Reading.label,
      value: Reading.value,
      unit: Unit,
      ...(Reading.min !== undefined ? { min: Reading.min } : {}),
      ...(Reading.max !== undefined ? { max: Reading.max } : {}),
      ...(Reading.avg !== undefined ? { avg: Reading.avg } : {}),
      sampledAt: Reading.sampledAt,
      // §12.6: true only for values of this request's liveData.
      isLive: options.current,
    });
  }

  return Out;
};

export const loadLiveRecordings = async (
  vehicleKey: string,
  options: { ids?: string[]; latest?: number; explicit: boolean },
): Promise<LoaderResult> => {
  const Out = result();
  const Ids = options.ids ?? [];

  const Recordings = Ids.length
    ? await LiveRecordingModel.find({ vehicleKey, recordingId: { $in: Ids } })
      .project({
        recordingId: 1,
        startedAt: 1,
        endedAt: 1,
        sampleCount: 1,
        "payload.summary": 1,
      })
    : options.latest
    ? await LiveRecordingModel.find({ vehicleKey })
      .sort({ startedAt: -1 })
      .limit(options.latest)
      .project({
        recordingId: 1,
        startedAt: 1,
        endedAt: 1,
        sampleCount: 1,
        "payload.summary": 1,
      })
    : [];

  Out.dropped =
    Ids.filter((id) =>
      !Recordings.some((recording: any) => recording.recordingId === id)
    ).length;

  const Usable = Recordings.filter((recording: any) => recording.recordingId);
  if (!Usable.length) return Out;

  Out.blocks.push({
    key: "live_recordings",
    priority: options.explicit ? 95 : 50,
    explicit: options.explicit,
    data: Usable.map((recording: any) => ({
      ref: `recording:${recording.recordingId}`,
      startedAt: iso(recording.startedAt),
      endedAt: iso(recording.endedAt),
      sampleCount: recording.sampleCount,
      // Summaries only, never raw samples (§9.3).
      summary: Object.fromEntries(
        Object.entries(recording.payload?.summary ?? {}).slice(0, 20),
      ),
    })),
  });

  for (const Recording of Usable) {
    Out.evidence.push({
      key: `recording:${Recording.recordingId}`,
      type: "live_recording",
      id: Recording.recordingId ?? null,
      label: `recording ${iso(Recording.startedAt)?.slice(0, 10) ?? ""}`.trim(),
      collectedAt: dateOf(Recording.endedAt ?? Recording.startedAt),
      kind: "historical",
    });
  }

  return Out;
};

/* -------------------------------------------------------------------------- */
/* 9–10 Baseline and health score                                             */
/* -------------------------------------------------------------------------- */

export const loadBaseline = async (
  vehicleKey: string,
  explicit: boolean,
): Promise<LoaderResult & { deviations: any[] }> => {
  const Out = result();
  const Comparison = await buildBaselineComparison(vehicleKey, vehicleKey);

  if (!Comparison) return { ...Out, deviations: [] };

  const Deviations = (Comparison.deviations ?? []).slice(0, 10);

  Out.blocks.push({
    key: "baseline",
    priority: explicit ? 95 : 55,
    explicit,
    data: {
      ref: "baseline",
      status: Comparison.status,
      completeness: Comparison.completeness,
      confidence: Comparison.confidence,
      updatedAt: Comparison.updatedAt,
      deviations: Deviations,
      repairComparison: Comparison.repairComparison ?? null,
    },
  });

  Out.evidence.push({
    key: "baseline",
    type: "baseline",
    id: Comparison.baselineVersion,
    label: "baseline",
    collectedAt: dateOf(Comparison.updatedAt),
    kind: "vehicle_specific",
  });

  return { ...Out, deviations: Deviations };
};

export const loadHealthScore = async (
  vehicleKey: string,
  components: ComponentData,
  options: { explicit: boolean; activeFaults: number | null },
): Promise<
  LoaderResult & { score: number | null; previousScore: number | null }
> => {
  const Out = result();
  const Scores = await HealthScoreModel.find({ vehicleKey })
    .sort({ generatedAt: -1 })
    .limit(2);
  const [Latest, Previous] = Scores;

  if (!Latest) return { ...Out, score: null, previousScore: null };

  Out.blocks.push({
    key: "health_score",
    priority: options.explicit ? 95 : 60,
    explicit: options.explicit,
    data: {
      ref: "score",
      overallScore: Latest.overallScore ?? null,
      previousScore: Previous?.overallScore ?? null,
      status: Latest.status,
      confidence: Latest.confidence,
      coverage: Latest.coverage,
      insufficientData: !!Latest.insufficientData,
      factors: (Latest.factors ?? []).slice(0, 8),
      limitations: (Latest.limitations ?? []).slice(0, 5),
      generatedAt: iso(Latest.generatedAt),
    },
  });

  Out.evidence.push({
    key: "score",
    type: "health_score",
    id: null,
    label: "health score",
    value: Latest.overallScore ?? null,
    collectedAt: dateOf(Latest.generatedAt),
    kind: "vehicle_specific",
  });

  components.healthSummary = {
    key: "score",
    value: {
      score: Latest.overallScore ?? null,
      status: Latest.status,
      activeFaults: options.activeFaults,
      generatedAt: iso(Latest.generatedAt),
    },
  };

  return {
    ...Out,
    score: Latest.overallScore ?? null,
    previousScore: Previous?.overallScore ?? null,
  };
};

/* -------------------------------------------------------------------------- */
/* 11–12 Trips and previous AI reports, notifications, reports                */
/* -------------------------------------------------------------------------- */

export const loadTrips = async (
  vehicleKey: string,
  options: { ids?: string[]; latest?: number; explicit: boolean },
): Promise<LoaderResult> => {
  const Out = result();
  const Ids = options.ids ?? [];

  const Trips = Ids.length
    ? await TripModel.find({
      vehicleKey,
      tripId: { $in: Ids },
      deletedAt: null,
    })
    : options.latest
    ? await TripModel.find({ vehicleKey, deletedAt: null }).sort({
      startedAt: -1,
    }).limit(
      options.latest,
    )
    : [];

  Out.dropped =
    Ids.filter((id) => !Trips.some((trip: any) => trip.tripId === id)).length;
  if (!Trips.length) return Out;

  Out.blocks.push({
    key: options.explicit ? "trips_referenced" : "trips",
    priority: options.explicit ? 95 : 45,
    explicit: options.explicit,
    data: Trips.map((trip: any) => {
      const Payload = trip.payload ?? {};
      return {
        ref: `trip:${trip.tripId}`,
        startedAt: iso(trip.startedAt),
        endedAt: Payload.ended_at ?? null,
        durationSeconds: Payload.duration_s ?? null,
        distance: Payload.distance ?? null,
        speed: Payload.speed ?? null,
        coolant: Payload.coolant ?? null,
        fuel: Payload.fuel ?? null,
        dtcCodes: codes(Payload.dtc_codes),
        completeness: trip.completeness,
      };
    }),
  });

  for (const Trip of Trips) {
    Out.evidence.push({
      key: `trip:${Trip.tripId}`,
      type: "trip",
      id: Trip.tripId,
      label: `trip ${iso(Trip.startedAt)?.slice(0, 10) ?? ""}`.trim(),
      collectedAt: dateOf(Trip.startedAt),
      kind: "historical",
    });
  }

  return Out;
};

export const loadAnalyses = async (
  vehicleKey: string,
  options: { ids?: string[]; latest?: number; explicit: boolean },
): Promise<LoaderResult> => {
  const Out = result();
  const Ids = options.ids ?? [];

  const Analyses = Ids.length
    ? await MultiSessionAnalysisModel.find({
      vehicleKey,
      analysisId: { $in: Ids },
      status: "completed",
    }).project({ analysisId: 1, result: 1, generatedAt: 1, sessionIds: 1 })
    : options.latest
    ? await MultiSessionAnalysisModel.find({ vehicleKey, status: "completed" })
      .sort({ generatedAt: -1 })
      .limit(options.latest)
      .project({ analysisId: 1, result: 1, generatedAt: 1, sessionIds: 1 })
    : [];

  Out.dropped =
    Ids.filter((id) =>
      !Analyses.some((analysis: any) => analysis.analysisId === id)
    ).length;
  if (!Analyses.length) return Out;

  Out.blocks.push({
    key: options.explicit ? "ai_reports_referenced" : "ai_reports",
    priority: options.explicit ? 95 : 40,
    explicit: options.explicit,
    data: Analyses.map((analysis: any) => {
      const Result = analysis.result ?? {};
      return {
        ref: `analysis:${analysis.analysisId}`,
        generatedAt: iso(analysis.generatedAt),
        sessionRefs: (analysis.sessionIds ?? []).slice(0, 10).map((
          id: string,
        ) => `session:${id}`),
        summary: untrusted(Result.summary, 600),
        rootCauses: (Result.rootCauses ?? []).slice(0, 5),
        recurringFaults: (Result.recurringFaults ?? []).slice(0, 10),
        repairPriorities: (Result.repairPriorities ?? []).slice(0, 5),
        limitations: (Result.limitations ?? []).slice(0, 5),
      };
    }),
  });

  for (const Analysis of Analyses) {
    Out.evidence.push({
      key: `analysis:${Analysis.analysisId}`,
      type: "ai_report",
      id: Analysis.analysisId,
      label: `AI analysis ${iso(Analysis.generatedAt)?.slice(0, 10) ?? ""}`
        .trim(),
      collectedAt: dateOf(Analysis.generatedAt),
      kind: "interpretation",
    });
  }

  return Out;
};

export const loadNotifications = async (
  vehicleKey: string,
  options: { ids?: string[]; latest?: number; explicit: boolean },
): Promise<LoaderResult & { ids: string[] }> => {
  const Out = result();
  const Ids = options.ids ?? [];

  const Notifications = Ids.length
    ? await HealthNotificationModel.find({
      vehicleKey,
      notificationId: { $in: Ids },
    })
    : options.latest
    ? await HealthNotificationModel.find({ vehicleKey })
      .sort({ createdAt: -1 })
      .limit(options.latest)
    : [];

  Out.dropped =
    Ids.filter((id) =>
      !Notifications.some((item: any) => item.notificationId === id)
    ).length;
  if (!Notifications.length) return { ...Out, ids: [] };

  Out.blocks.push({
    key: options.explicit ? "notifications_referenced" : "notifications",
    priority: options.explicit ? 95 : 45,
    explicit: options.explicit,
    data: Notifications.map((item: any) => ({
      ref: `notification:${item.notificationId}`,
      type: item.type,
      severity: item.severity,
      title: untrusted(item.title, 120),
      body: untrusted(item.body, 300),
      createdAt: iso(item.createdAt),
    })),
  });

  for (const Item of Notifications) {
    Out.evidence.push({
      key: `notification:${Item.notificationId}`,
      type: "notification",
      id: Item.notificationId,
      label: untrusted(Item.title, 80) ?? String(Item.type),
      collectedAt: dateOf(Item.createdAt),
      kind: "vehicle_specific",
    });
  }

  return { ...Out, ids: Notifications.map((item: any) => item.notificationId) };
};

export const loadReports = async (
  vehicleKey: string,
  ids: string[],
): Promise<LoaderResult> => {
  const Out = result();
  if (!ids.length) return Out;

  const Reports = await HealthReportModel.find({
    vehicleKey,
    reportId: { $in: ids },
  })
    .project({ reportId: 1, type: 1, from: 1, to: 1, status: 1, createdAt: 1 });

  Out.dropped =
    ids.filter((id) => !Reports.some((item: any) => item.reportId === id))
      .length;
  if (!Reports.length) return Out;

  Out.blocks.push({
    key: "reports_referenced",
    priority: 90,
    explicit: true,
    data: Reports.map((report: any) => ({
      ref: `report:${report.reportId}`,
      type: report.type,
      from: iso(report.from),
      to: iso(report.to),
      status: report.status,
      createdAt: iso(report.createdAt),
    })),
  });

  for (const Report of Reports) {
    Out.evidence.push({
      key: `report:${Report.reportId}`,
      type: "diagnostic_report",
      id: Report.reportId,
      label: `report ${iso(Report.createdAt)?.slice(0, 10) ?? ""}`.trim(),
      collectedAt: dateOf(Report.createdAt),
      kind: "vehicle_specific",
    });
  }

  return Out;
};

/* -------------------------------------------------------------------------- */
/* 14 Sensor anomaly history (LIVE_DATA_MONITORING §8)                        */
/* -------------------------------------------------------------------------- */

/**
 * Sensor anomaly episodes of this vehicle only: open episodes first, then
 * recovered ones from the last 90 days. Values are aggregates of an episode
 * (min / max / average after confirmation), not continuous logs.
 */
export const loadSensorAnomalies = async (
  vehicleKey: string,
  options: { latest: number },
): Promise<LoaderResult> => {
  const Out = result();
  const Since = new Date(Date.now() - 90 * DayMs);

  const [Open, Recent] = await Promise.all([
    SensorAnomalyModel.find({
      vehicleKey,
      status: { $in: [...OpenAnomalyStatuses] },
    }).sort({ lastDetectedAt: -1 }).limit(options.latest),
    SensorAnomalyModel.find({
      vehicleKey,
      status: "recovered",
      lastDetectedAt: { $gte: Since },
    }).sort({ lastDetectedAt: -1 }).limit(options.latest),
  ]);

  const Episodes = [...Open, ...Recent].slice(0, options.latest);
  if (!Episodes.length) return Out;

  const value = (item: unknown) =>
    typeof item === "number" && Number.isFinite(item) ? round(item, 2) : null;

  Out.blocks.push({
    key: "sensor_anomalies",
    priority: 55,
    explicit: false,
    data: {
      note:
        "Each item is one anomaly episode with aggregate values (min/max/average after confirmation), not a continuous log.",
      episodes: Episodes.map((doc: any) => {
        const Record = doc.record ?? {};
        return {
          ref: `sensor_anomaly:${doc.anomalyId}`,
          sensorKey: Record.sensorKey,
          type: Record.anomalyType,
          severity: Record.severity,
          maxSeverity: Record.maxSeverity,
          status: Record.status,
          firstDetectedAt: iso(doc.firstDetectedAt),
          lastDetectedAt: iso(doc.lastDetectedAt),
          recoveredAt: iso(doc.recoveredAt),
          durationSeconds: value(Record.durationSeconds),
          unit: untrusted(Record.unit, 16),
          minValue: value(Record.minValue),
          maxValue: value(Record.maxValue),
          averageValue: value(Record.averageValue),
          operatingCondition: untrusted(Record.operatingCondition, 100),
          relatedDtcs: codes(Record.relatedDtcs, 20),
          relatedScanId: untrusted(Record.relatedScanId, 120),
        };
      }),
    },
  });

  for (const Doc of Episodes as any[]) {
    const Record = Doc.record ?? {};
    Out.evidence.push({
      key: `sensor_anomaly:${Doc.anomalyId}`,
      type: "sensor_anomaly",
      id: Doc.anomalyId,
      sensorKey: typeof Record.sensorKey === "string"
        ? Record.sensorKey
        : undefined,
      label: untrusted(Record.title, 80) ??
        `${Record.sensorKey ?? "sensor"} ${Record.anomalyType ?? ""}`.trim(),
      value: value(Record.maxValue),
      unit: untrusted(Record.unit, 16),
      collectedAt: dateOf(Doc.lastDetectedAt),
      kind: "historical",
    });
  }

  return Out;
};

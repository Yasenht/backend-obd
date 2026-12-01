// deno-lint-ignore-file no-explicit-any
/**
 * DTC lifecycle (BACKEND_API_REQUIREMENTS.md H3, H8, H9, H10, §6.3).
 *
 * Every scan contributes at most one "read" (`dtcRead`, unique per
 * `(vehicleKey, scanId)`). DTC records are rebuilt by replaying all reads and
 * manual clear events in chronological order, which makes the result:
 *  - idempotent: replaying an observation never increments counters twice;
 *  - order-independent: an older scan uploaded late cannot reactivate codes
 *    or mark newer codes historical.
 */
import { ObjectId } from "mongo";
import {
  DiagnosticScanModel,
  DtcObservationModel,
  DtcRecordModel,
} from "@Models/health.ts";
import { DtcClearEventModel, DtcReadModel } from "@Models/health-extended.ts";
import { DtcPattern, isDuplicateKeyError } from "@Helpers/health.ts";

export const DtcStates = [
  "stored",
  "pending",
  "confirmed",
  "permanent",
  "intermittent",
  "historical",
  "unknown",
] as const;

export type DtcState = typeof DtcStates[number];

/** Higher wins when one code is reported in several lists of one read. */
const StatePriority: Record<string, number> = {
  permanent: 6,
  confirmed: 5,
  stored: 4,
  intermittent: 3,
  pending: 2,
  unknown: 1,
  historical: 0,
};

export interface DtcReadEntry {
  code: string;
  state: string;
  ecu: string;
  freezeFrame: boolean;
}

export interface DtcReadInput {
  vehicleKey: string;
  account?: ObjectId;
  scanId: string;
  observedAt: Date;
  codesObserved: boolean;
  entries: DtcReadEntry[];
  source: string;
  ecu: string;
  protocol: string;
  raw: string;
  odometerKm: number | null;
  origin: "scan" | "observation";
}

const normalizeCode = (value: unknown) =>
  typeof value === "string" ? value.trim().toUpperCase() : "";

/** Merge entries so each code appears once with its strongest state. */
export const mergeEntries = (entries: DtcReadEntry[]): DtcReadEntry[] => {
  const ByCode = new Map<string, DtcReadEntry>();

  for (const Entry of entries) {
    const Code = normalizeCode(Entry.code);
    if (!DtcPattern.test(Code)) continue;

    const Current = ByCode.get(Code);

    if (!Current) {
      ByCode.set(Code, { ...Entry, code: Code });
      continue;
    }

    const Stronger = (StatePriority[Entry.state] ?? 0) >
      (StatePriority[Current.state] ?? 0);

    ByCode.set(Code, {
      code: Code,
      state: Stronger ? Entry.state : Current.state,
      ecu: Current.ecu || Entry.ecu,
      freezeFrame: Current.freezeFrame || Entry.freezeFrame,
    });
  }

  return Array.from(ByCode.values());
};

/** Modes whose sessions do not read DTCs (absence is not evidence). */
const NonCodeModes = new Set(["liveSnapshot", "liveData"]);

/**
 * Derive a read from a stored scan (§6.1): stored (`dtcCodes`), pending
 * (`pendingCodes`) and permanent (`permanentCodes`) codes, with the reporting
 * ECU taken from `details.dtcs[]` when available.
 */
export const readFromScan = (scan: any): DtcReadInput => {
  const EcuByCode = new Map<string, string>();
  const DetailStates = new Map<string, string>();

  if (Array.isArray(scan?.details?.dtcs)) {
    for (const Item of scan.details.dtcs) {
      const Code = normalizeCode(Item?.code);
      if (!Code) continue;

      if (typeof Item?.ecuId === "string" && !EcuByCode.has(Code)) {
        EcuByCode.set(Code, Item.ecuId);
      }

      if (
        typeof Item?.state === "string" &&
        (DtcStates as readonly string[]).includes(Item.state)
      ) {
        const Previous = DetailStates.get(Code);
        if (
          !Previous ||
          (StatePriority[Item.state] ?? 0) > (StatePriority[Previous] ?? 0)
        ) {
          DetailStates.set(Code, Item.state);
        }
      }
    }
  }

  const FreezeFrameCodes = new Set(
    (scan?.freezeFrameCodes ?? []).map(normalizeCode),
  );

  const entry = (code: unknown, state: string): DtcReadEntry => {
    const Code = normalizeCode(code);

    return {
      code: Code,
      state: DetailStates.get(Code) ?? state,
      ecu: EcuByCode.get(Code) ?? "",
      freezeFrame: FreezeFrameCodes.has(Code),
    };
  };

  const Entries = mergeEntries([
    ...(scan?.dtcCodes ?? []).map((code: unknown) => entry(code, "stored")),
    ...(scan?.pendingCodes ?? []).map((code: unknown) =>
      entry(code, "pending")
    ),
    ...(scan?.permanentCodes ?? []).map((code: unknown) =>
      entry(code, "permanent")
    ),
  ]);

  const StartedAt = scan?.startedAt instanceof Date
    ? scan.startedAt
    : new Date(scan?.startedAt);
  const CompletedAt = scan?.completedAt
    ? (scan.completedAt instanceof Date
      ? scan.completedAt
      : new Date(scan.completedAt))
    : null;

  return {
    vehicleKey: scan.vehicleKey,
    ...(scan.account ? { account: scan.account } : {}),
    scanId: scan.scanId,
    observedAt: CompletedAt ?? StartedAt,
    codesObserved: scan?.status !== "failed" && !NonCodeModes.has(scan?.mode),
    entries: Entries,
    source: "ecu",
    ecu: "",
    protocol: typeof scan?.protocol === "string" ? scan.protocol : "",
    raw: "",
    odometerKm: typeof scan?.odometerKm === "number" ? scan.odometerKm : null,
    origin: "scan",
  };
};

/**
 * Convert legacy data (scans and per-code observations written before reads
 * existed) into reads. Runs only while a vehicle has no reads at all, and
 * must run before the first new read is recorded.
 */
export const backfillLegacyReads = async (vehicleKey: string) => {
  if (await DtcReadModel.exists({ vehicleKey })) return;

  const [Scans, Observations] = await Promise.all([
    DiagnosticScanModel.find({ vehicleKey }),
    DtcObservationModel.find({ vehicleKey }).sort({ observedAt: 1 }),
  ]);

  if (!Scans.length && !Observations.length) return;

  const Reads = new Map<string, DtcReadInput>();
  const ScanById = new Map(Scans.map((scan: any) => [scan.scanId, scan]));

  for (const Scan of Scans) Reads.set(Scan.scanId, readFromScan(Scan));

  const ObservationsByScan = new Map<string, any[]>();

  for (const Observation of Observations) {
    const Group = ObservationsByScan.get(Observation.scanId) ?? [];
    Group.push(Observation);
    ObservationsByScan.set(Observation.scanId, Group);
  }

  for (const [ScanId, Group] of ObservationsByScan) {
    const Scan: any = ScanById.get(ScanId);
    const Last = Group[Group.length - 1];

    Reads.set(ScanId, {
      vehicleKey,
      ...(Last.account ? { account: Last.account } : {}),
      scanId: ScanId,
      observedAt: Last.observedAt,
      codesObserved: Scan ? Scan.status !== "failed" : true,
      entries: mergeEntries(Group.map((item: any) => ({
        code: item.code,
        state: item.state,
        ecu: item.ecu ?? "",
        freezeFrame: !!item.freezeFrame,
      }))),
      source: Last.source ?? "ecu",
      ecu: Last.ecu ?? "",
      protocol: Last.protocol ?? "",
      raw: Last.raw ?? "",
      odometerKm: typeof Last.odometerKm === "number" ? Last.odometerKm : null,
      origin: "observation",
    });
  }

  for (const Read of Reads.values()) {
    try {
      await DtcReadModel.create(Read);
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }
  }
};

/**
 * Store a read and keep the per-code observation history (used by
 * `GET /dtcs/:code/history`) in sync. A read derived from a scan never
 * replaces a read recorded explicitly through H9.
 *
 * @returns false when the read was ignored.
 */
export const recordDtcRead = async (read: DtcReadInput) => {
  await backfillLegacyReads(read.vehicleKey);

  const Filter = { vehicleKey: read.vehicleKey, scanId: read.scanId };
  const Existing = await DtcReadModel.findOne(Filter);

  if (Existing?.origin === "observation" && read.origin === "scan") {
    return false;
  }

  const Doc = { ...read, entries: mergeEntries(read.entries) };

  await DtcReadModel.updateOne(
    Filter,
    { $set: Doc, $setOnInsert: { createdAt: new Date() } },
    { upsert: true },
  );

  const Codes = Doc.entries.map((entry) => entry.code);

  await DtcObservationModel.deleteMany({
    ...Filter,
    code: { $nin: Codes },
  });

  for (const Entry of Doc.entries) {
    await DtcObservationModel.updateOne(
      { ...Filter, code: Entry.code },
      {
        $set: {
          ...Filter,
          ...(read.account ? { account: read.account } : {}),
          code: Entry.code,
          observedAt: read.observedAt,
          source: read.source as any,
          ecu: Entry.ecu || read.ecu,
          protocol: read.protocol,
          raw: read.raw,
          freezeFrame: Entry.freezeFrame,
          state: Entry.state as any,
          odometerKm: read.odometerKm,
        },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true },
    );
  }

  return true;
};

interface LifecycleState {
  code: string;
  status: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
  lastNotReportedAt: Date | null;
  occurrenceCount: number;
  scanCount: number;
  activeInLatestScan: boolean;
  source: string;
  ecu: string;
  protocol: string;
  raw: string;
  freezeFrame: boolean;
  firstSeenOdometerKm: number | null;
  lastSeenOdometerKm: number | null;
  reappearanceCount: number;
  manuallyClearedAt: Date | null;
  returnedAfterClear: boolean;
  statesSeen: string[];
}

type LifecycleEvent =
  | { kind: "clear"; at: Date }
  | { kind: "read"; at: Date; read: any };

/**
 * Pure replay of reads and clear events. Exported for unit tests.
 *
 * Rules (H9/H10):
 *  - a code absent from a read where codes were observed gets
 *    `lastNotReportedAt` and stops being active;
 *  - a code present again after such an absence increments
 *    `reappearanceCount`;
 *  - a code present again after a manual clear sets `returnedAfterClear`;
 *  - a clear marks every active code with `manuallyClearedAt` (a fact about a
 *    user action, not proof of repair).
 */
export const replayLifecycle = (
  reads: any[],
  clears: Array<{ clearedAt: Date }>,
) => {
  const Events: LifecycleEvent[] = [
    ...clears.map((clear) => ({
      kind: "clear" as const,
      at: new Date(clear.clearedAt),
    })),
    ...reads.map((read) => ({
      kind: "read" as const,
      at: new Date(read.observedAt),
      read,
    })),
  ].sort((a, b) =>
    a.at.getTime() - b.at.getTime() ||
    // A clear at the same instant as a read is applied first.
    (a.kind === b.kind ? 0 : a.kind === "clear" ? -1 : 1)
  );

  const States = new Map<string, LifecycleState>();

  for (const Event of Events) {
    if (Event.kind === "clear") {
      for (const State of States.values()) {
        if (State.activeInLatestScan) State.manuallyClearedAt = Event.at;
      }

      continue;
    }

    const Read = Event.read;
    const Odometer = typeof Read.odometerKm === "number"
      ? Read.odometerKm
      : null;
    const Present = new Set<string>();

    for (const Entry of Read.entries ?? []) {
      Present.add(Entry.code);

      let State = States.get(Entry.code);

      if (!State) {
        State = {
          code: Entry.code,
          status: Entry.state,
          firstSeenAt: Event.at,
          lastSeenAt: Event.at,
          lastNotReportedAt: null,
          occurrenceCount: 0,
          scanCount: 0,
          activeInLatestScan: true,
          source: Read.source ?? "ecu",
          ecu: "",
          protocol: "",
          raw: "",
          freezeFrame: false,
          firstSeenOdometerKm: Odometer,
          lastSeenOdometerKm: Odometer,
          reappearanceCount: 0,
          manuallyClearedAt: null,
          returnedAfterClear: false,
          statesSeen: [],
        };

        States.set(Entry.code, State);
      } else {
        if (
          State.lastNotReportedAt &&
          State.lastNotReportedAt.getTime() > State.lastSeenAt.getTime()
        ) {
          State.reappearanceCount++;
        }

        if (
          State.manuallyClearedAt &&
          State.manuallyClearedAt.getTime() >= State.lastSeenAt.getTime()
        ) {
          State.returnedAfterClear = true;
        }
      }

      State.occurrenceCount++;
      State.scanCount++;
      State.status = Entry.state;
      State.lastSeenAt = Event.at;
      State.lastSeenOdometerKm = Odometer;
      State.activeInLatestScan = true;
      State.source = Read.source ?? State.source;
      State.ecu = Entry.ecu || Read.ecu || State.ecu;
      State.protocol = Read.protocol || State.protocol;
      State.raw = Read.raw || State.raw;
      State.freezeFrame = State.freezeFrame || !!Entry.freezeFrame;

      if (!State.statesSeen.includes(Entry.state)) {
        State.statesSeen.push(Entry.state);
      }
    }

    if (!Read.codesObserved) continue;

    for (const State of States.values()) {
      if (Present.has(State.code)) continue;

      State.lastNotReportedAt = Event.at;

      if (State.activeInLatestScan) {
        State.activeInLatestScan = false;
        State.status = "historical";
      }
    }
  }

  return Array.from(States.values());
};

/** Rebuild every DTC record of a vehicle from its reads and clear events. */
export const rebuildDtcLifecycle = async (vehicleKey: string) => {
  await backfillLegacyReads(vehicleKey);

  const [Reads, Clears, Existing] = await Promise.all([
    DtcReadModel.find({ vehicleKey }).sort({ observedAt: 1, createdAt: 1 }),
    DtcClearEventModel.find({ vehicleKey }).sort({ clearedAt: 1 }),
    DtcRecordModel.find({ vehicleKey }),
  ]);

  const ExistingByCode = new Map(
    Existing.map((record: any) => [record.code, record]),
  );
  const Account = Reads.find((read: any) => read.account)?.account;

  const States = replayLifecycle(Reads, Clears);

  for (const State of States) {
    const Previous: any = ExistingByCode.get(State.code);

    await DtcRecordModel.updateOne(
      { vehicleKey, code: State.code },
      {
        $set: {
          vehicleKey,
          ...State,
          status: State.status as any,
          source: State.source as any,
          description: Previous?.description ?? "",
        },
        $setOnInsert: {
          createdAt: new Date(),
          ...(Account ? { account: Account } : {}),
        },
      },
      { upsert: true },
    );
  }

  return States.length;
};

/** §6.3 response shape; fills lifecycle defaults for legacy records. */
export const presentDtcRecord = (record: any) => {
  const {
    _id: _ignoredId,
    vehicleKey: _ignoredKey,
    account: _ignoredAccount,
    ...Rest
  } = record;

  return {
    ...Rest,
    firstSeenOdometerKm: record.firstSeenOdometerKm ?? null,
    lastSeenOdometerKm: record.lastSeenOdometerKm ?? null,
    reappearanceCount: record.reappearanceCount ?? 0,
    manuallyClearedAt: record.manuallyClearedAt ?? null,
    returnedAfterClear: record.returnedAfterClear ?? false,
    statesSeen: Array.isArray(record.statesSeen) && record.statesSeen.length
      ? record.statesSeen
      : [record.status],
  };
};

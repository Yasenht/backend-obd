// deno-lint-ignore-file no-explicit-any
/**
 * Facts for the fleet assistant (AUTHENTICATION_AND_FLEET_MANAGEMENT §16).
 *
 * The model never decides what it may see. For each question the vehicles the
 * caller can reach **now** are loaded, masked by the caller's permissions,
 * and only then sent. VINs, plates, coordinates, contact data and ids are
 * never part of it.
 */
import { ObjectId } from "mongo";
import { AccountModel } from "@Models/account.ts";
import { FleetVehicleModel, MembershipModel } from "@Models/fleet.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { DtcRecordModel } from "@Models/health.ts";
import { TripModel } from "@Models/health-extended.ts";
import { vehicleKeysOf } from "@Helpers/access.ts";
import {
  assistantConfig,
  type AssistantLanguage,
  maskVinsInText,
  truncate,
} from "@Helpers/assistant-config.ts";
import {
  classifyQuestion,
  trimToBudget,
  type VehicleContext,
} from "@Helpers/assistant-context.ts";
import {
  emptyComponents,
  type Evidence,
} from "@Helpers/assistant-retrieval.ts";
import { severityFloor } from "@Helpers/dtc-output.ts";
import { fleetContext } from "@Helpers/fleet-access.ts";
import {
  tripSums,
  vehicleState,
  VehicleStates,
} from "@Helpers/fleet-status.ts";
import { loadAccounts, loadCards, presentCard } from "@Helpers/fleet-view.ts";
import type { Permission } from "@Helpers/permissions.ts";
import { namesVehicle } from "@Helpers/assistant-output.ts";
import type { Suggestion } from "@Helpers/assistant-suggestions.ts";
import { severityForDtc } from "@Helpers/health.ts";

const DayMs = 24 * 60 * 60 * 1000;
/** Details for at most this many vehicles, the worst state first (§16.3). */
const DetailedVehicles = 20;
const MaxVehicles = 150;
const PeriodDays = 30;

/** The state of a single vehicle has no meaning for a fleet. */
const NoVehicleState: VehicleContext["state"] = {
  activeCodes: [],
  returnedCodes: [],
  recentCodes: [],
  dueItems: 0,
  deviations: 0,
  score: null,
  previousScore: null,
  lastScanAt: null,
  sessions: 0,
};

const aboutDrivers = /سائق|سواق|driver/i;

/** Text typed by users is data: shortened, and without control characters. */
const plain = (value: unknown, max = 80) =>
  truncate(
    maskVinsInText(
      // deno-lint-ignore no-control-regex
      String(value ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").trim(),
    ),
    max,
  );

/** The fleet as of now, or null when the caller lost access meanwhile. */
const contextFor = async (key: string, accountId: ObjectId | null) => {
  const Id = key.slice("fleet:".length);
  if (!accountId || !ObjectId.isValid(Id)) return null;
  const Account = await AccountModel.collection.findOne({
    _id: accountId,
    status: "active",
  });
  if (!Account) return null;
  const Context = await fleetContext(
    { account: Account, session: null },
    new ObjectId(Id),
  );
  return Context?.permissions.has("assistant.use") &&
      Context.permissions.has("fleet.stats.view")
    ? Context
    : null;
};

const nextMaintenance = (shown: ReturnType<typeof presentCard>) => {
  const Next = shown.nextMaintenance;
  return Next && {
    title: plain(Next.title),
    dueAt: Next.dueAt,
    dueKm: Next.dueKm,
    kmLeft: Next.dueKm !== null && shown.odometerKm !== null
      ? Math.round(Next.dueKm - shown.odometerKm)
      : null,
  };
};

/**
 * Builds what the model may know for one question. Throws when the caller no
 * longer belongs to the fleet or lost a permission.
 */
export const buildFleetAssistantContext = async (
  key: string,
  accountId: ObjectId | null,
  input: { message: string; language: AssistantLanguage },
): Promise<VehicleContext> => {
  const Context = await contextFor(key, accountId);
  if (!Context) throw new Error("fleet access lost");
  const may = (code: Permission) => Context.permissions.has(code);
  const Ar = input.language === "ar";
  const Now = Date.now();

  const Cards = (may("vehicle.view") ? await loadCards(Context) : [])
    .map((card) => ({ card, shown: presentCard(Context, card) }))
    .map((item) => ({ ...item, state: vehicleState(item.shown, Now) }))
    .sort((a, b) =>
      VehicleStates.indexOf(a.state) - VehicleStates.indexOf(b.state) ||
      a.shown.vehicle.vehicle_name.localeCompare(b.shown.vehicle.vehicle_name)
    );
  const Listed = Cards.slice(0, MaxVehicles);
  const Detailed = Listed.slice(0, DetailedVehicles);
  const From = new Date(Now - PeriodDays * DayMs);
  const Sums = await tripSums(Listed.map(({ card }) => ({
    vehicle: card.vehicle,
    from: new Date(Math.max(From.getTime(), card.link.addedAt.getTime())),
  })));

  const Evidences = new Map<string, Evidence>();
  const Lines = Listed.map(({ card, shown, state }, index) => {
    const Ref = `car:${index + 1}`;
    const Sum = Sums.get(shown.vehicle._id);
    const Name = plain(shown.vehicle.vehicle_name);
    Evidences.set(Ref, {
      key: Ref,
      type: "vehicle_profile",
      id: shown.vehicle._id,
      label: Name,
      collectedAt: shown.lastDataAt ? new Date(shown.lastDataAt) : null,
      kind: "vehicle_specific",
    });
    return {
      ref: Ref,
      name: Name,
      make: plain(card.vehicle.make) || null,
      model: plain(card.vehicle.model) || null,
      year: card.vehicle.year ?? null,
      state,
      outOfService: card.link.operationalStatus === "out_of_service",
      lastDataAt: shown.lastDataAt,
      hasRecentData: !!shown.lastDataAt &&
        Now - Date.parse(shown.lastDataAt) <= DayMs,
      healthScore: shown.healthScore,
      healthAt: shown.healthAt,
      odometerKm: shown.odometerKm,
      ...(may("dtc.read")
        ? {
          openFaults: shown.activeFaults,
          criticalFaults: shown.criticalFaults,
        }
        : {}),
      ...(may("maintenance.view")
        ? {
          maintenanceOverdue: shown.overdueMaintenance,
          maintenanceDue: shown.dueMaintenance,
          nextMaintenance: nextMaintenance(shown),
        }
        : {}),
      ...(may("fuel.view") ? { fuelPercent: shown.fuelPercent } : {}),
      [`last${PeriodDays}Days`]: {
        trips: Sum?.trips ?? 0,
        distanceKm: Sum?.distanceKm ?? null,
        ...(may("fuel.view") ? { measuredFuelL: Sum?.fuelLiters ?? null } : {}),
      },
    };
  });

  const Blocks: VehicleContext["blocks"] = [{
    key: "fleet_vehicles",
    priority: 100,
    explicit: true,
    data: {
      totalVehicles: Cards.length,
      listed: Lines.length,
      vehicles: Lines,
    },
  }];

  if (may("dtc.read") && Detailed.length) {
    const RefByKey = new Map(
      Detailed.flatMap(({ card }, index) =>
        vehicleKeysOf(card.vehicle).map((item) => [item, index] as const)
      ),
    );
    // Most urgent vehicles first, so the limit cuts the least important.
    const Faults: any[] = (await DtcRecordModel.collection.find({
      vehicleKey: { $in: Array.from(RefByKey.keys()) },
      activeInLatestScan: true,
    } as any).limit(1000).toArray())
      .sort((a: any, b: any) =>
        RefByKey.get(a.vehicleKey)! - RefByKey.get(b.vehicleKey)!
      )
      .slice(0, 200);
    if (Faults.length) {
      Blocks.push({
        key: "fleet_open_faults",
        priority: 80,
        explicit: false,
        data: Faults.map((fault) => {
          const Index = RefByKey.get(fault.vehicleKey)!;
          const Ref = `car:${Index + 1}:${fault.code}`;
          Evidences.set(Ref, {
            key: Ref,
            type: "dtc",
            id: fault.code,
            code: fault.code,
            label: `${fault.code} – ${Lines[Index].name}`,
            collectedAt: fault.lastSeenAt ?? null,
            kind: "confirmed_diagnostic",
          });
          return {
            ref: Ref,
            vehicle: Lines[Index].ref,
            code: fault.code,
            severity: severityFloor(fault.code) ?? severityForDtc(fault.code),
            timesSeen: fault.occurrenceCount ?? null,
            lastSeenAt: fault.lastSeenAt ?? null,
          };
        }),
      });
    }
  }

  // Names only when the question is about drivers, and only as a neutral
  // list of trips: no rating and no blame (§16.3).
  if (aboutDrivers.test(input.message) && Listed.length) {
    const Rows: any[] = await TripModel.collection.aggregate([
      {
        $match: {
          deletedAt: null,
          driverMemberId: { $type: "objectId" },
          startedAt: { $gte: From },
          vehicleKey: {
            $in: Listed.flatMap(({ card }) => vehicleKeysOf(card.vehicle)),
          },
        },
      },
      {
        $group: {
          _id: "$driverMemberId",
          trips: { $sum: 1 },
          km: { $sum: "$payload.distance.km" },
        },
      },
      { $limit: 100 },
    ]).toArray();
    const Members: any[] = await MembershipModel.collection.find({
      _id: { $in: Rows.map((row) => row._id) },
    } as any).toArray();
    const Accounts = await loadAccounts(Members.map((item) => item.accountId));
    // Never the username (§16.3): a person without a name stays unnamed.
    const NameOf = new Map(Members.map((item) => [
      item._id.toHexString(),
      Accounts.get(item.accountId.toHexString())?.displayName,
    ]));
    Blocks.push({
      key: "fleet_driver_trips",
      priority: 60,
      explicit: false,
      data: {
        days: PeriodDays,
        drivers: Rows.map((row) => ({
          name: plain(NameOf.get(row._id.toHexString())) || null,
          trips: row.trips,
          distanceKm: Math.round(row.km * 10) / 10,
        })),
      },
    });
  }

  const Limitations: string[] = [];
  const Silent = Lines.filter((line) => !line.hasRecentData).length;
  if (Silent) {
    Limitations.push(
      Ar
        ? `لا توجد بيانات حديثة (آخر 24 ساعة) لـ ${Silent} من السيارات، ولا يعني ذلك أنها سليمة.`
        : `${Silent} vehicles have no data from the last 24 hours; that does not mean they are healthy.`,
    );
  }
  if (Cards.length > Detailed.length) {
    Limitations.push(
      Ar
        ? `التفاصيل متاحة لأول ${Detailed.length} سيارة حسب الأولوية من أصل ${Cards.length}.`
        : `Details cover the ${Detailed.length} most urgent of ${Cards.length} vehicles.`,
    );
  }

  const Budget = trimToBudget(Blocks, assistantConfig().maxInputTokens - 2500);
  return {
    vehicleKey: key,
    language: input.language,
    classes: classifyQuestion(input.message, null),
    blocks: Budget.blocks,
    evidence: Evidences,
    components: emptyComponents(),
    limitations: Limitations,
    knownCodes: new Set(),
    knownSessionIds: new Set(),
    knownNotificationIds: new Set(),
    liveAvailable: false,
    liveCurrent: false,
    estimatedTokens: Budget.tokens,
    trimmedBlocks: Budget.trimmed,
    state: NoVehicleState,
    hiddenNames: (await hiddenNames(
      Context.fleet._id,
      new Set(Cards.map(({ shown }) => shown.vehicle._id)),
      Cards.map(({ shown }) => plain(shown.vehicle.vehicle_name)),
      // A name the user typed may be repeated: "I know nothing about Van 9".
    )).filter((name) => !namesVehicle(input.message, [name])),
  };
};

/**
 * Names of vehicles of this fleet, past or present, that the caller cannot
 * reach now. Earlier turns of the conversation may still mention them.
 */
const hiddenNames = async (
  fleetId: ObjectId,
  reachable: Set<string>,
  visibleNames: string[],
) => {
  const Links: any[] = await FleetVehicleModel.collection.find({ fleetId })
    .toArray();
  const Hidden = Links.map((link) => link.vehicleId)
    .filter((id) => !reachable.has(id.toHexString()));
  if (!Hidden.length) return [];

  const Rows: any[] = await VehicleModel.collection.find(
    { _id: { $in: Hidden } } as any,
    { projection: { vehicle_name: 1 } },
  ).toArray();
  const Visible = visibleNames.map((name) => name.toLowerCase());
  return Array.from(new Set(Rows.map((row) => plain(row.vehicle_name))))
    .filter((name) =>
      name.length >= 3 &&
      !Visible.some((item) => item.includes(name.toLowerCase()))
    );
};

const Questions: Array<{
  category: Suggestion["category"];
  need?: Permission;
  ar: [text: string, reason: string];
  en: [text: string, reason: string];
}> = [
  {
    category: "safety",
    ar: ["أي السيارات تحتاج انتباهاً عاجلاً؟", "حالة الأسطول"],
    en: ["Which vehicles need urgent attention?", "Fleet state"],
  },
  {
    category: "maintenance",
    need: "maintenance.view",
    ar: ["ما الصيانة المتأخرة أو المستحقة الآن؟", "صيانة الأسطول"],
    en: ["Which maintenance is overdue or due now?", "Fleet maintenance"],
  },
  {
    category: "live",
    ar: ["أي السيارات لم ترسل بيانات حديثة؟", "عمر آخر بيانات"],
    en: ["Which vehicles have no recent data?", "Age of the last data"],
  },
  {
    category: "history",
    ar: ["لخّص نشاط الأسطول في آخر 30 يوماً.", "رحلات الأسطول"],
    en: ["Summarise the fleet's last 30 days.", "Fleet trips"],
  },
];

/** A12 for a fleet: only questions the caller's permissions can answer. */
export const fleetSuggestions = (
  language: AssistantLanguage,
  permissions: ReadonlySet<Permission>,
  followUps: string[] = [],
): Suggestion[] =>
  [
    ...followUps.map((text): Suggestion => ({
      category: "general",
      text,
      reason: language === "ar" ? "متابعة للمحادثة" : "Conversation follow-up",
    })),
    ...Questions
      .filter(({ need }) => !need || permissions.has(need))
      .map((item): Suggestion => ({
        category: item.category,
        text: item[language][0],
        reason: item[language][1],
      })),
  ].slice(0, 6);

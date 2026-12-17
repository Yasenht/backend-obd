// deno-lint-ignore-file no-explicit-any
/**
 * State of fleet vehicles and the numbers of the dashboard and report
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT §11.2–§11.4, §13).
 *
 * Everything is calculated from stored data. `null` means "cannot be known"
 * and 0 means "known to be zero"; the two are never mixed. Queries cover all
 * vehicles at once instead of one by one.
 */
import { ObjectId } from "mongo";
import { Env } from "@Core/common/env.ts";
import { DtcRecordModel } from "@Models/health.ts";
import {
  DtcReadModel,
  HealthScoreModel,
  MaintenancePlanModel,
  OdometerReadingModel,
  TripModel,
} from "@Models/health-extended.ts";
import { vehicleKeysOf } from "@Helpers/access.ts";
import { severityFloor } from "@Helpers/dtc-output.ts";
import { planItemDue } from "@Helpers/assistant-retrieval.ts";
import {
  computeOdometer,
  ConfirmedOdometerSources,
  selectOdometerReference,
  toOdometerTrip,
} from "@Helpers/odometer.ts";
import { round } from "@Helpers/health-api.ts";

const MinuteMs = 60_000;
const DayMs = 24 * 60 * MinuteMs;

/**
 * "Connected" = data at most this old. The app uses the same 150 s
 * (`FleetVehicle.liveWithin`); parked cars report every 120 s (§15.2).
 */
export const liveWithinMs = () =>
  (Number(Env.getAll().LIVE_WITHIN_SECONDS) || 150) * 1000;

const cacheMs = () => {
  const Value = Number(Env.getAll().FLEET_STATUS_CACHE_SECONDS ?? "15");
  return (Number.isFinite(Value) ? Value : 15) * 1000;
};

/** What stored records say about one vehicle; no permission applied yet. */
export interface RecordStatus {
  odometerKm: number | null;
  activeFaults: number | null;
  criticalFaults: number | null;
  /** When fault codes were last really read. */
  faultsAt: Date | null;
  overdueMaintenance: number | null;
  dueMaintenance: number | null;
  nextMaintenance:
    | { title: string; dueKm: number | null; dueAt: string | null }
    | null;
  healthScore: number | null;
  healthAt: Date | null;
}

/** Title of a finished trip, shown with the fleet's alerts. */
export const TripAlertTitle = "انتهت رحلة";

export const PlanTitles: Record<string, string> = {
  engineOil: "زيت المحرك",
  oilFilter: "فلتر الزيت",
  airFilter: "فلتر الهواء",
  fuelFilter: "فلتر الوقود",
  cabinAirFilter: "فلتر المقصورة",
  transmissionFluid: "زيت ناقل الحركة",
  sparkPlugs: "شمعات الإشعال",
  coolant: "سائل التبريد",
  brakeFluid: "زيت الفرامل",
  brakeService: "صيانة الفرامل",
  battery: "البطارية",
  tireReplacement: "تغيير الإطارات",
  tireRotation: "تبديل مواضع الإطارات",
  belts: "السيور",
  custom: "صيانة",
};

const maintenanceOf = (plans: any[], odometerKm: number | null) => {
  const Plan = plans
    .filter((plan) => (plan.items ?? []).length)
    .sort((a, b) =>
      new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    )[0];
  const Items = (Plan?.items ?? []).filter((item: any) =>
    item?.enabled !== false
  );
  if (!Items.length) {
    return { overdue: null, due: null, next: null };
  }

  const Due = Items.map((item: any) => ({
    item,
    due: planItemDue(item, odometerKm),
  }));
  const Order = ["overdue", "dueNow", "upcoming", "ok"];
  const Known = Due.filter((entry: any) => Order.includes(entry.due.state))
    .sort((a: any, b: any) =>
      Order.indexOf(a.due.state) - Order.indexOf(b.due.state) ||
      (a.due.remainingKm ?? Infinity) - (b.due.remainingKm ?? Infinity) ||
      (a.due.remainingDays ?? Infinity) - (b.due.remainingDays ?? Infinity)
    );
  const Next = Known[0];

  return {
    overdue: Due.filter((entry: any) => entry.due.state === "overdue").length,
    // An overdue item is not counted as due (§11.4).
    due: Due.filter((entry: any) => entry.due.state === "dueNow").length,
    next: Next
      ? {
        title: Next.item.customTitle || PlanTitles[Next.item.category] ||
          PlanTitles.custom,
        dueKm: Next.due.nextDueKm,
        dueAt: Next.due.nextDueDate,
      }
      : null,
  };
};

/** Calculates the status of many vehicles with a fixed number of queries. */
const calculate = async (vehicles: any[]) => {
  const IdByKey = new Map<string, string>();
  for (const Vehicle of vehicles) {
    for (const Key of vehicleKeysOf(Vehicle)) {
      IdByKey.set(Key, Vehicle._id.toHexString());
    }
  }
  const Keys = { $in: Array.from(IdByKey.keys()) };

  const [Active, Reads, Scores, Plans, Readings]: any[][] = await Promise.all([
    DtcRecordModel.collection.find(
      { vehicleKey: Keys, activeInLatestScan: true },
      { projection: { vehicleKey: 1, code: 1 } },
    ).toArray(),
    DtcReadModel.collection.aggregate([
      { $match: { vehicleKey: Keys, codesObserved: true } },
      { $group: { _id: "$vehicleKey", at: { $max: "$observedAt" } } },
    ]).toArray(),
    HealthScoreModel.collection.aggregate([
      { $match: { vehicleKey: Keys } },
      { $sort: { vehicleKey: 1, generatedAt: -1 } },
      {
        $group: {
          _id: "$vehicleKey",
          score: { $first: "$overallScore" },
          insufficient: { $first: "$insufficientData" },
          at: { $first: "$generatedAt" },
        },
      },
    ]).toArray(),
    MaintenancePlanModel.collection.find({ vehicleKey: Keys }).toArray(),
    OdometerReadingModel.collection.find(
      { vehicleKey: Keys, source: { $in: [...ConfirmedOdometerSources] } },
      {
        projection: {
          vehicleKey: 1,
          km: 1,
          source: 1,
          recordedAt: 1,
          note: 1,
        },
      } as any,
    ).toArray(),
  ]);

  const group = (rows: any[], keyOf: (row: any) => string) => {
    const Out = new Map<string, any[]>();
    for (const Row of rows) {
      const Id = IdByKey.get(keyOf(Row))!;
      Out.set(Id, [...(Out.get(Id) ?? []), Row]);
    }
    return Out;
  };
  const ActiveById = group(Active, (row) => row.vehicleKey);
  const ReadsById = group(Reads, (row) => row._id);
  const ScoresById = group(Scores, (row) => row._id);
  const PlansById = group(Plans, (row) => row.vehicleKey);
  const ReadingsById = group(Readings, (row) => row.vehicleKey);

  // Trips matter only from each vehicle's reference reading on.
  const Since: any[] = [];
  for (const Vehicle of vehicles) {
    const Reference = selectOdometerReference(
      ReadingsById.get(Vehicle._id.toHexString()) ?? [],
    );
    if (Reference) {
      Since.push({
        vehicleKey: { $in: vehicleKeysOf(Vehicle) },
        startedAt: { $gte: Reference.recordedAt },
      });
    }
  }
  const Trips: any[] = Since.length
    ? await TripModel.collection.find(
      { deletedAt: null, $or: Since } as any,
      {
        projection: {
          vehicleKey: 1,
          tripId: 1,
          startedAt: 1,
          "payload.ended_at": 1,
          "payload.duration_s": 1,
          "payload.distance.km": 1,
        },
      },
    ).toArray()
    : [];
  const TripsById = group(Trips, (row) => row.vehicleKey);

  const Out = new Map<string, RecordStatus>();
  for (const Vehicle of vehicles) {
    const Id = Vehicle._id.toHexString();
    const OdometerKm = computeOdometer(
      ReadingsById.get(Id) ?? [],
      (TripsById.get(Id) ?? []).map(toOdometerTrip),
    ).km;

    const FaultsAt = (ReadsById.get(Id) ?? [])
      .map((row) => new Date(row.at).getTime())
      .reduce((latest, at) => Math.max(latest, at), 0);
    const Codes = new Set(
      (ActiveById.get(Id) ?? []).map((row) => row.code as string),
    );
    const Score = (ScoresById.get(Id) ?? []).sort((a, b) =>
      new Date(b.at).getTime() - new Date(a.at).getTime()
    )[0];
    const ValidScore = Score && !Score.insufficient &&
      typeof Score.score === "number";
    const Plan = maintenanceOf(PlansById.get(Id) ?? [], OdometerKm);

    Out.set(Id, {
      odometerKm: OdometerKm,
      // Never read is null; read and clean is 0.
      activeFaults: FaultsAt ? Codes.size : null,
      criticalFaults: FaultsAt
        ? Array.from(Codes).filter((code) =>
          severityFloor(code) === "critical"
        )
          .length
        : null,
      faultsAt: FaultsAt ? new Date(FaultsAt) : null,
      overdueMaintenance: Plan.overdue,
      dueMaintenance: Plan.due,
      nextMaintenance: Plan.next,
      healthScore: ValidScore ? Math.round(Score.score) : null,
      healthAt: ValidScore ? new Date(Score.at) : null,
    });
  }
  return Out;
};

const Cache = new Map<string, { at: number; status: RecordStatus }>();
const MaxCached = 5000;

/**
 * Cached per vehicle, before permissions are applied, so members with
 * different rights never share a filtered answer (§22).
 */
export const recordStatuses = async (
  vehicles: any[],
): Promise<Map<string, RecordStatus>> => {
  const Now = Date.now();
  const Out = new Map<string, RecordStatus>();
  const Missing: any[] = [];

  for (const Vehicle of vehicles) {
    const Found = Cache.get(Vehicle._id.toHexString());
    if (Found && Now - Found.at < cacheMs()) {
      Out.set(Vehicle._id.toHexString(), Found.status);
    } else Missing.push(Vehicle);
  }

  if (Missing.length) {
    if (Cache.size > MaxCached) Cache.clear();
    for (const [Id, Status] of await calculate(Missing)) {
      Out.set(Id, Status);
      Cache.set(Id, { at: Now, status: Status });
    }
  }
  return Out;
};

/* State (§11.3) ------------------------------------------------------------ */

export const VehicleStates = [
  "critical",
  "warning",
  "maintenance",
  "unavailable",
  "disconnected",
  "healthy",
] as const;
export type VehicleState = typeof VehicleStates[number];

/** The same rule as the app: the first match wins. */
export const vehicleState = (
  card: {
    criticalFaults: number | null;
    activeFaults: number | null;
    overdueMaintenance: number | null;
    dueMaintenance: number | null;
    lastDataAt: string | Date | null;
  },
  now = Date.now(),
): VehicleState => {
  if ((card.criticalFaults ?? 0) > 0) return "critical";
  if ((card.activeFaults ?? 0) > 0) return "warning";
  if ((card.overdueMaintenance ?? 0) > 0 || (card.dueMaintenance ?? 0) > 0) {
    return "maintenance";
  }
  if (card.lastDataAt === null || card.activeFaults === null) {
    return "unavailable";
  }
  if (now - new Date(card.lastDataAt).getTime() > DayMs) return "disconnected";
  return "healthy";
};

/* Trip sums (§13) ---------------------------------------------------------- */

export interface TripSums {
  trips: number;
  distanceKm: number | null;
  fuelLiters: number | null;
}

/**
 * Trips per vehicle inside a period. Deleted trips never count. With
 * `pairedFuel`, fuel counts only trips that also have a distance, because
 * the app divides one by the other (§13.2).
 */
export const tripSums = async (
  scopes: Array<{ vehicle: any; from: Date; to?: Date }>,
  options: { pairedFuel?: boolean } = {},
): Promise<Map<string, TripSums>> => {
  const Out = new Map<string, TripSums>();
  if (!scopes.length) return Out;

  const IdByKey = new Map<string, string>();
  for (const { vehicle } of scopes) {
    for (const Key of vehicleKeysOf(vehicle)) {
      IdByKey.set(Key, vehicle._id.toHexString());
    }
  }

  const number = (path: string) => ({ $isNumber: path });
  const Rows: any[] = await TripModel.collection.aggregate([
    {
      $match: {
        deletedAt: null,
        $or: scopes.map(({ vehicle, from, to }) => ({
          vehicleKey: { $in: vehicleKeysOf(vehicle) },
          startedAt: { $gte: from, ...(to ? { $lt: to } : {}) },
        })),
      },
    },
    {
      $project: {
        vehicleKey: 1,
        km: {
          $cond: [
            number("$payload.distance.km"),
            "$payload.distance.km",
            null,
          ],
        },
        liters: {
          $cond: [
            {
              $and: [
                number("$payload.fuel.used_l"),
                ...(options.pairedFuel ? [number("$payload.distance.km")] : []),
              ],
            },
            "$payload.fuel.used_l",
            null,
          ],
        },
      },
    },
    {
      $group: {
        _id: "$vehicleKey",
        trips: { $sum: 1 },
        km: { $sum: "$km" },
        kmCount: { $sum: { $cond: [{ $eq: ["$km", null] }, 0, 1] } },
        liters: { $sum: "$liters" },
        litersCount: { $sum: { $cond: [{ $eq: ["$liters", null] }, 0, 1] } },
      },
    },
  ]).toArray();

  for (const Row of Rows) {
    const Id = IdByKey.get(Row._id)!;
    const Before = Out.get(Id) ??
      { trips: 0, distanceKm: null, fuelLiters: null };
    const add = (total: number | null, value: number, count: number) =>
      count ? round((total ?? 0) + value, 3) : total;
    Out.set(Id, {
      trips: Before.trips + Row.trips,
      distanceKm: add(Before.distanceKm, Row.km, Row.kmCount),
      fuelLiters: add(Before.fuelLiters, Row.liters, Row.litersCount),
    });
  }
  return Out;
};

/** Adds known values; null when none is known. */
export const sumKnown = (values: Array<number | null>) => {
  const Known = values.filter((value): value is number => value !== null);
  return Known.length
    ? round(Known.reduce((sum, value) => sum + value, 0), 3)
    : null;
};

export const toObjectId = (value: unknown): ObjectId | null =>
  typeof value === "string" && /^[a-f0-9]{24}$/i.test(value)
    ? new ObjectId(value)
    : null;

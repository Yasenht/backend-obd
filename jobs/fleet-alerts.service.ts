// deno-lint-ignore-file no-explicit-any
/**
 * Alerts only the server can create for fleet vehicles
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT §14.2–§14.3): maintenance of a parked
 * car, lost contact, and finished trips. Single telemetry values never create
 * one: the phone already judges those better.
 *
 * This module has no default export, so the job loader does not run it.
 */
import { ObjectId } from "mongo";
import { FleetVehicleModel } from "@Models/fleet.ts";
import {
  ensureFleetLiveIndexes,
  FleetJobModel,
  FleetSnapshotModel,
} from "@Models/fleet-live.ts";
import {
  HealthNotificationModel,
  MaintenancePlanModel,
} from "@Models/health-extended.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { vehicleKeysOf } from "@Helpers/access.ts";
import { finishDeletions } from "@Helpers/account-deletion.ts";
import { finishVehicleDeletions } from "@Helpers/vehicle-deletion.ts";
import { planItemDue } from "@Helpers/assistant-retrieval.ts";
import {
  PlanTitles,
  recordStatuses,
  TripAlertTitle,
} from "@Helpers/fleet-status.ts";
import { isDuplicateKeyError } from "@Helpers/health.ts";
import { createNotification } from "@Helpers/notifications.ts";

const MinuteMs = 60_000;
const DayMs = 24 * 60 * MinuteMs;

/** A moving car that fell silent for this long lost contact on its trip. */
const LostOnTripMs = 10 * MinuteMs;
/** No data at all for this long, from a car that normally reports. */
const SilentMs = 3 * DayMs;
/** "Normally reports": its samples span at least this time. */
const RegularMs = 7 * DayMs;
/** At most one reminder per maintenance item in this time. */
const ReminderMs = 7 * DayMs;

const Batch = 200;

const vehiclesById = async (ids: ObjectId[]) => {
  const Rows: any[] = await VehicleModel.collection.find(
    { _id: { $in: ids } } as any,
  ).toArray();
  return new Map(Rows.map((row) => [row._id.toHexString(), row]));
};

/** Trip finished (§14.2), when a trip of a fleet vehicle is first stored. */
export const notifyTripCompleted = async (
  vehicle: any,
  vehicleKey: string,
  tripId: string,
  distanceKm: number | null,
) => {
  const Linked = await FleetVehicleModel.collection.findOne({
    vehicleId: vehicle._id,
    active: true,
  });
  if (!Linked) return null;

  return await createNotification({
    vehicleKey,
    account: vehicle.account,
    type: "tripCompleted",
    severity: "info",
    title: TripAlertTitle,
    body: distanceKm === null
      ? "اكتملت رحلة جديدة."
      : `اكتملت رحلة بطول ${Math.round(distanceKm * 10) / 10} كم.`,
    dedupeKey: `trip:completed:${tripId}`,
    link: null,
  });
};

/** Maintenance near or overdue. The car may be parked with no phone near. */
export const checkMaintenance = async (now = new Date()) => {
  let Created = 0;
  let Last: ObjectId | null = null;

  while (true) {
    const Links: any[] = await FleetVehicleModel.collection.find({
      active: true,
      ...(Last ? { _id: { $gt: Last } } : {}),
    } as any).sort({ _id: 1 }).limit(Batch).toArray();
    if (!Links.length) return Created;
    Last = Links.at(-1)!._id;

    const Vehicles = await vehiclesById(Links.map((link) => link.vehicleId));
    const Statuses = await recordStatuses(Array.from(Vehicles.values()));

    for (const Vehicle of Vehicles.values()) {
      const Keys = vehicleKeysOf(Vehicle);
      const Plan: any = await MaintenancePlanModel.collection.findOne(
        { vehicleKey: { $in: Keys }, "items.0": { $exists: true } } as any,
        { sort: { updatedAt: -1 } },
      );
      const OdometerKm = Statuses.get(Vehicle._id.toHexString())?.odometerKm ??
        null;

      for (const Item of Plan?.items ?? []) {
        if (Item.enabled === false) continue;
        const Due = planItemDue(Item, OdometerKm, now);
        const Overdue = Due.state === "overdue";
        if (!Overdue && Due.state !== "dueNow") continue;

        const Type = Overdue ? "maintenanceOverdue" : "maintenanceUpcoming";
        const ConditionKey = `maintenance:${Item.id}`;
        // A higher severity may follow sooner than the weekly reminder.
        const Recent = await HealthNotificationModel.collection.findOne({
          vehicleKey: { $in: Keys },
          conditionKey: ConditionKey,
          type: Overdue
            ? Type
            : { $in: ["maintenanceUpcoming", "maintenanceOverdue"] },
          createdAt: { $gt: new Date(now.getTime() - ReminderMs) },
        } as any);
        if (Recent) continue;

        const Title = Item.customTitle || PlanTitles[Item.category] ||
          PlanTitles.custom;
        const Added = await createNotification({
          vehicleKey: Plan.vehicleKey,
          account: Vehicle.account,
          type: Type,
          severity: Overdue ? "medium" : "low",
          title: Overdue ? "صيانة متأخرة" : "صيانة مستحقة قريباً",
          body: `${Title} – ${Vehicle.vehicle_name}`,
          dedupeKey: `${ConditionKey}:${Type}:${
            now.toISOString().slice(0, 10)
          }`,
          conditionKey: ConditionKey,
          link: { kind: "maintenance", ref: Item.id },
        });
        if (Added) Created++;
      }
    }
  }
};

/** Contact lost during a trip, or no data for days (§14.2). */
export const checkSilentVehicles = async (now = new Date()) => {
  const Rows: any[] = await FleetSnapshotModel.collection.find({
    $or: [
      {
        motion: "moving",
        lastDataAt: { $lte: new Date(now.getTime() - LostOnTripMs) },
      },
      { lastDataAt: { $lte: new Date(now.getTime() - SilentMs) } },
    ],
  } as any).limit(2000).toArray();
  const Vehicles = await vehiclesById(Rows.map((row) => row.vehicleId));
  let Created = 0;

  for (const Row of Rows) {
    const Vehicle = Vehicles.get(Row.vehicleId.toHexString());
    if (!Vehicle) continue;
    const Since = new Date(Row.lastDataAt).getTime();
    const Regular = Since - new Date(Row.firstDataAt).getTime() >= RegularMs;
    const OnTrip = Row.motion === "moving";
    if (!OnTrip && !Regular) continue;

    // One alert per silence: its key names when the last data arrived.
    const Added = await createNotification({
      vehicleKey: vehicleKeysOf(Vehicle)[0],
      account: Vehicle.account,
      type: "vehicleCommunicationLost",
      severity: OnTrip ? "medium" : "low",
      title: OnTrip ? "انقطع الاتصال أثناء رحلة" : "لا بيانات منذ أيام",
      body: OnTrip
        ? `${Vehicle.vehicle_name}: توقفت البيانات أثناء الحركة.`
        : `${Vehicle.vehicle_name}: لم تصل بيانات منذ 3 أيام أو أكثر.`,
      dedupeKey: `contact:lost:${Since}`,
      conditionKey: "contact:lost",
      link: null,
    });
    if (Added) Created++;
  }
  return Created;
};

/** Data arrived again: the open alert about the silence is over. */
export const resolveContactLost = async (vehicle: any) => {
  const Now = new Date();
  await HealthNotificationModel.collection.updateMany({
    vehicleKey: { $in: vehicleKeysOf(vehicle) },
    conditionKey: "contact:lost",
    resolvedAt: null,
  } as any, { $set: { resolvedAt: Now, stateChangedAt: Now } } as any);
};

/* Schedule ----------------------------------------------------------------- */

/** True for one server only, at most once per `everyMs`. */
const claimRun = async (name: string, everyMs: number) => {
  const Now = new Date();
  try {
    const Claimed = await FleetJobModel.collection.findOneAndUpdate(
      { name, nextRunAt: { $lte: Now } },
      {
        $set: {
          nextRunAt: new Date(Now.getTime() + everyMs),
          updatedAt: Now,
        },
        $setOnInsert: { createdAt: Now },
      } as any,
      { upsert: true, returnDocument: "after" },
    );
    return !!Claimed;
  } catch (error) {
    if (isDuplicateKeyError(error)) return false;
    throw error;
  }
};

export const runFleetChecks = async () => {
  await ensureFleetLiveIndexes();
  if (await claimRun("silent-vehicles", 5 * MinuteMs)) {
    await checkSilentVehicles();
  }
  if (await claimRun("account-deletions", 5 * MinuteMs)) {
    await finishDeletions();
  }
  if (await claimRun("vehicle-deletions", 5 * MinuteMs)) {
    await finishVehicleDeletions();
  }
  if (await claimRun("maintenance", DayMs)) await checkMaintenance();
};

/** Started by serve.ts. A sleeping host catches up when it wakes. */
export const startFleetChecks = () => {
  const run = () =>
    runFleetChecks().catch((error) =>
      console.error(JSON.stringify({
        event: "fleet_checks.failed",
        error: (error as any)?.codeName ?? (error as Error)?.name,
      }))
    );
  const Timer = setInterval(run, 5 * MinuteMs);
  setTimeout(run, 30_000);
  return () => clearInterval(Timer);
};

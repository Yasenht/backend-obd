// deno-lint-ignore-file no-explicit-any
/**
 * Telemetry samples of fleet vehicles (AUTHENTICATION_AND_FLEET_MANAGEMENT
 * §12.20, §15). Coordinates never reach a log, an alert or a prompt.
 */
import { ObjectId } from "mongo";
import {
  ensureFleetLiveIndexes,
  FleetLocationModel,
  FleetSnapshotModel,
} from "@Models/fleet-live.ts";
import { isDuplicateKeyError } from "@Helpers/health.ts";
import { isPlainObject, parseIsoTimestamp } from "@Helpers/health-api.ts";
import { problem } from "@Helpers/envelope.ts";

const DayMs = 24 * 60 * 60 * 1000;
/** §15.4: the last location is kept for 30 days. */
const LocationKeepMs = 30 * DayMs;
/** §15.4: a value older than this is unknown, not current. */
const ValueKeepMs = DayMs;
/** §15.3: a larger difference means the phone's clock is wrong. */
const ClockToleranceMs = 60_000;

const invalid = () => problem(422, "INVALID_SAMPLE");

/** Allowed ranges; a value outside is dropped, the rest is kept. */
const Ranges = {
  speedKmh: [0, 400],
  fuelPercent: [0, 100],
  batteryVoltage: [0, 60],
  coolantC: [-60, 250],
  activeFaults: [0, 500],
} as const;

const timeOf = (value: unknown) => {
  const Parsed = parseIsoTimestamp(value, { allowFutureSkewMinutes: null });
  return Parsed.ok ? Parsed.date : null;
};

export interface Sample {
  sampleId: string;
  reportedAt: Date;
  motion: "moving" | "stationary" | "unknown";
  values: Partial<Record<keyof typeof Ranges, number>>;
  locationSharing: boolean;
  location:
    | { lat: number; lng: number; heading: number | null; at: Date }
    | null;
}

/** Wrong ids, times or types refuse the sample; ranges only drop a field. */
export const readSample = (
  body: Record<string, unknown>,
  vehicleId: ObjectId,
): Sample => {
  const { sampleId, motion, locationSharing, location } = body;
  const At = timeOf(body.at);
  if (
    typeof sampleId !== "string" || sampleId.length > 120 || !At ||
    !sampleId.startsWith(`${vehicleId.toHexString()}:`) ||
    !/:[0-9]{1,16}$/.test(sampleId) ||
    !["moving", "stationary", "unknown"].includes(motion as string) ||
    typeof locationSharing !== "boolean"
  ) throw invalid();

  const Values: Sample["values"] = {};
  for (const [Name, [Min, Max]] of Object.entries(Ranges)) {
    const Value = body[Name];
    if (Value === undefined || Value === null) continue;
    if (typeof Value !== "number" || !Number.isFinite(Value)) throw invalid();
    if (Value < Min || Value > Max) continue;
    if (Name === "activeFaults" && !Number.isInteger(Value)) continue;
    Values[Name as keyof typeof Ranges] = Value;
  }

  let Location: Sample["location"] = null;
  if (location !== undefined && location !== null) {
    if (!isPlainObject(location)) throw invalid();
    const { lat, lng, heading } = location;
    const LocationAt = timeOf(location.at);
    if (typeof lat !== "number" || typeof lng !== "number" || !LocationAt) {
      throw invalid();
    }
    const Inside = Math.abs(lat) <= 90 && Math.abs(lng) <= 180 &&
      !(lat === 0 && lng === 0);
    // Without the driver's consent a location is never stored (§15.5).
    if (Inside && locationSharing) {
      Location = {
        lat,
        lng,
        heading: typeof heading === "number" && heading >= 0 && heading <= 360
          ? heading
          : null,
        at: LocationAt,
      };
    }
  }

  return {
    sampleId,
    reportedAt: At,
    motion: motion as Sample["motion"],
    values: Values,
    locationSharing,
    location: Location,
  };
};

const upsertOnce = async (work: () => Promise<any>) => {
  try {
    return await work();
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    return null;
  }
};

/** Returns how long the vehicle was silent before, or null when ignored. */
export const storeSample = async (
  ids: { vehicleId: ObjectId; fleetId: ObjectId; sessionId: ObjectId },
  sample: Sample,
): Promise<{ silentMs: number } | null> => {
  await ensureFleetLiveIndexes();
  const Now = new Date();
  const Values = Object.fromEntries(
    Object.entries(sample.values).map((
      [name, value],
    ) => [`values.${name}`, { value, at: Now }]),
  );

  // A repeat, or a sample older than the stored one of the same session,
  // matches nothing; the unique index then refuses the insert.
  const Before: any = await upsertOnce(() =>
    FleetSnapshotModel.collection.findOneAndUpdate(
      {
        vehicleId: ids.vehicleId,
        sampleId: { $ne: sample.sampleId },
        $or: [
          { sessionId: { $ne: ids.sessionId } },
          { reportedAt: { $lte: sample.reportedAt } },
        ],
      } as any,
      {
        $set: {
          fleetId: ids.fleetId,
          sessionId: ids.sessionId,
          sampleId: sample.sampleId,
          lastDataAt: Now,
          reportedAt: sample.reportedAt,
          motion: sample.motion,
          updatedAt: Now,
          ...Values,
        },
        $setOnInsert: { firstDataAt: Now, createdAt: Now },
      } as any,
      { upsert: true, returnDocument: "before", includeResultMetadata: true },
    )
  );
  if (!Before) return null;

  if (!sample.locationSharing) {
    // The driver withdrew consent: delete at once (§15.5).
    await FleetLocationModel.collection.deleteOne({ vehicleId: ids.vehicleId });
  } else if (sample.location) {
    const Offset = Now.getTime() - sample.reportedAt.getTime();
    const At = new Date(
      sample.location.at.getTime() +
        (Math.abs(Offset) > ClockToleranceMs ? Offset : 0),
    );
    await upsertOnce(() =>
      FleetLocationModel.collection.updateOne(
        { vehicleId: ids.vehicleId },
        {
          $set: {
            fleetId: ids.fleetId,
            lat: sample.location!.lat,
            lng: sample.location!.lng,
            heading: sample.location!.heading,
            at: At,
            expiresAt: new Date(Now.getTime() + LocationKeepMs),
            updatedAt: Now,
          },
          $setOnInsert: { createdAt: Now },
        } as any,
        { upsert: true },
      )
    );
  }

  const Last = Before.value?.lastDataAt;
  return { silentMs: Last ? Now.getTime() - new Date(Last).getTime() : 0 };
};

/** Forgets live data of a vehicle that leaves the fleet (§12.8). */
export const forgetLiveData = async (vehicleId: ObjectId, session?: any) => {
  await FleetSnapshotModel.collection.deleteOne({ vehicleId }, { session });
  await FleetLocationModel.collection.deleteOne({ vehicleId }, { session });
};

export interface LiveState {
  lastDataAt: Date | null;
  motion: "moving" | "stationary" | "unknown";
  fuelPercent: number | null;
  speedKmh: number | null;
  activeFaults: { value: number; at: Date } | null;
  location:
    | { lat: number; lng: number; heading: number | null; at: Date }
    | null;
}

export const loadLiveStates = async (
  fleetId: ObjectId,
  vehicleIds: ObjectId[],
): Promise<Map<string, LiveState>> => {
  const Filter = { fleetId, vehicleId: { $in: vehicleIds } } as any;
  const Now = Date.now();
  const [Snapshots, Locations]: any[][] = await Promise.all([
    FleetSnapshotModel.collection.find(Filter).toArray(),
    // The TTL index deletes with a delay, so the time is checked as well.
    FleetLocationModel.collection.find({
      ...Filter,
      expiresAt: { $gt: new Date(Now) },
    }).toArray(),
  ]);
  const LocationOf = new Map(
    Locations.map((row) => [row.vehicleId.toHexString(), row]),
  );

  return new Map(Snapshots.map((row) => {
    const Id = row.vehicleId.toHexString();
    const read = (name: string): number | null => {
      const Item = row.values?.[name];
      return Item && Now - new Date(Item.at).getTime() <= ValueKeepMs
        ? Item.value
        : null;
    };
    const Place = LocationOf.get(Id);
    return [Id, {
      lastDataAt: row.lastDataAt,
      motion: row.motion,
      fuelPercent: read("fuelPercent"),
      speedKmh: read("speedKmh"),
      activeFaults: row.values?.activeFaults ?? null,
      location: Place
        ? {
          lat: Place.lat,
          lng: Place.lng,
          heading: Place.heading ?? null,
          at: Place.at,
        }
        : null,
    }];
  }));
};

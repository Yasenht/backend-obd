// deno-lint-ignore-file no-explicit-any
/**
 * ODOMETER_SYNCHRONIZATION_BACKEND_REQUIREMENTS.md §6 — server-computed
 * odometer (NO2).
 *
 * The value is derived on every read from the stored readings and trips; it is
 * never incremented. A result therefore does not depend on arrival order, a
 * resubmitted or edited trip is counted once, and concurrent writes cannot
 * lose an update.
 */
import { isFiniteNumber, round } from "@Helpers/health-api.ts";

/** Readings that can serve as the reference. `estimated` never does (§3.1). */
export const ConfirmedOdometerSources = ["ecu", "manual"] as const;

/** km are kept to the metre. */
const KmDecimals = 3;

export interface OdometerReadingInput {
  km: number;
  source: string;
  recordedAt: Date | string;
  note?: string | null;
}

export interface OdometerReference {
  km: number;
  source: string;
  recordedAt: Date;
}

export interface OdometerTripInput {
  tripId: string;
  startedAt: Date | string;
  endedAt: Date | string;
  /** `distance.km`; null when the trip did not measure it. */
  km: number | null;
}

const time = (value: Date | string) => new Date(value).getTime();

const isConfirmed = (source: string) =>
  (ConfirmedOdometerSources as readonly string[]).includes(source);

/** A lower reading may replace the reference only with a stated reason. */
const isJustifiedCorrection = (reading: OdometerReadingInput) =>
  reading.source === "manual" && !!reading.note?.trim();

/**
 * Walk the confirmed readings in time order. A reading becomes the reference
 * when it is not lower than the current one; a lower reading only when it is
 * a `manual` reading with a note (§6.7). A newer time alone is not enough.
 */
export const selectOdometerReference = (
  readings: OdometerReadingInput[],
): OdometerReference | null => {
  const Confirmed = readings
    .filter((reading) => isConfirmed(reading.source))
    .sort((a, b) =>
      time(a.recordedAt) - time(b.recordedAt) || a.km - b.km ||
      a.source.localeCompare(b.source)
    );

  let Reference: OdometerReadingInput | null = null;

  for (const Reading of Confirmed) {
    if (
      !Reference || Reading.km >= Reference.km ||
      isJustifiedCorrection(Reading)
    ) {
      Reference = Reading;
    }
  }

  return Reference
    ? {
      km: Reference.km,
      source: Reference.source,
      recordedAt: new Date(Reference.recordedAt),
    }
    : null;
};

/**
 * `ODOMETER_DECREASED` when a reading is lower than the reference in force at
 * its `recordedAt` (built from the confirmed readings recorded before it).
 * A justified manual correction is flagged too, and still becomes the
 * reference (§6.7).
 */
export const odometerDecreaseWarning = (
  km: number,
  readingsBefore: OdometerReadingInput[],
) => {
  const Reference = selectOdometerReference(readingsBefore);

  return Reference && km < Reference.km ? "ODOMETER_DECREASED" : null;
};

/**
 * Map a stored trip (`trip_summary_v1` payload) to its odometer inputs. A trip
 * without `ended_at` ends `duration_s` after it started.
 */
export const toOdometerTrip = (doc: any): OdometerTripInput => {
  const Payload = doc.payload ?? {};
  const StartedAt = new Date(doc.startedAt);
  const Duration = isFiniteNumber(Payload.duration_s) ? Payload.duration_s : 0;
  const Km = Payload.distance?.km;

  return {
    tripId: doc.tripId,
    startedAt: StartedAt,
    endedAt: Payload.ended_at
      ? new Date(Payload.ended_at)
      : new Date(StartedAt.getTime() + Duration * 1000),
    km: isFiniteNumber(Km) && Km >= 0 ? Km : null,
  };
};

/**
 * Group trips whose time ranges overlap: two devices recording the same drive
 * under different trip ids must count once (§6.2). Each group contributes its
 * longest distance; ties go to the smallest trip id so the result is stable.
 */
const pickOnePerOverlap = (trips: OdometerTripInput[]) => {
  const Sorted = [...trips].sort((a, b) =>
    time(a.startedAt) - time(b.startedAt) || a.tripId.localeCompare(b.tripId)
  );

  const Picked: OdometerTripInput[] = [];
  let GroupStart = -Infinity;
  let GroupEnd = -Infinity;

  for (const Trip of Sorted) {
    const Start = time(Trip.startedAt);
    const End = Math.max(Start, time(Trip.endedAt));
    const Overlaps = Start < GroupEnd || Start === GroupStart;

    if (!Overlaps) {
      Picked.push(Trip);
      GroupStart = Start;
      GroupEnd = End;
      continue;
    }

    GroupEnd = Math.max(GroupEnd, End);

    const Current = Picked[Picked.length - 1];
    if ((Trip.km ?? 0) > (Current.km ?? 0)) Picked[Picked.length - 1] = Trip;
  }

  return Picked;
};

export interface ComputedOdometer {
  km: number | null;
  source: string | null;
  reference: OdometerReference | null;
  accumulatedKm: number;
  appliedTripIds: string[];
}

/**
 * `reference.km + Σ km of trips not covered by the reference` (§6.2).
 * Callers pass only trips that are not deleted. A trip that started before
 * the reference reading contributes 0 (D5a); a trip without a distance
 * contributes 0 (D5c).
 */
export const computeOdometer = (
  readings: OdometerReadingInput[],
  trips: OdometerTripInput[],
): ComputedOdometer => {
  const Reference = selectOdometerReference(readings);

  if (!Reference) {
    return {
      km: null,
      source: null,
      reference: null,
      accumulatedKm: 0,
      appliedTripIds: [],
    };
  }

  const Since = Reference.recordedAt.getTime();
  const Applied = pickOnePerOverlap(
    trips.filter((trip) => time(trip.startedAt) >= Since),
  ).filter((trip) => (trip.km ?? 0) > 0);

  const AccumulatedKm = round(
    Applied.reduce((sum, trip) => sum + (trip.km ?? 0), 0),
    KmDecimals,
  );

  return {
    km: round(Reference.km + AccumulatedKm, KmDecimals),
    source: AccumulatedKm > 0 ? "estimated" : Reference.source,
    reference: Reference,
    accumulatedKm: AccumulatedKm,
    appliedTripIds: Applied.map((trip) => trip.tripId),
  };
};

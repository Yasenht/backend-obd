// deno-lint-ignore-file no-explicit-any
/**
 * ODOMETER_SYNCHRONIZATION_BACKEND_REQUIREMENTS.md §10 — the cases that do not
 * need a database. Persistence cases (idempotent POST, concurrent writes,
 * tombstones, ownership) need an integration run against a test database.
 */
import { expect } from "expect";
import {
  computeOdometer,
  odometerDecreaseWarning,
  type OdometerReadingInput,
  type OdometerTripInput,
  selectOdometerReference,
  toOdometerTrip,
} from "@Helpers/odometer.ts";
import { readSinceParam } from "@Helpers/health-api.ts";

/** Run `fn`, expect it to throw an error envelope, return `{status, code}`. */
const rejection = (fn: () => unknown) => {
  try {
    fn();
  } catch (error: any) {
    return {
      status: error.getStatusCode(),
      code: error.getBody().messages?.[0]?.code,
    };
  }

  throw new Error("Expected a rejection");
};

const reading = (
  recordedAt: string,
  km: number,
  source: string,
  note: string | null = null,
): OdometerReadingInput => ({ recordedAt, km, source, note });

const trip = (
  tripId: string,
  startedAt: string,
  endedAt: string,
  km: number | null,
): OdometerTripInput => ({ tripId, startedAt, endedAt, km });

const Manual = reading("2026-12-10T08:00:00.000Z", 129204, "manual");

Deno.test("odometer: reference plus the trips after it", () => {
  const Result = computeOdometer([Manual], [
    trip("a", "2026-12-10T09:00:00Z", "2026-12-10T09:30:00Z", 20.5),
    trip("b", "2026-12-11T08:00:00Z", "2026-12-11T08:40:00Z", 15.2),
  ]);

  expect(Result.km).toBe(129239.7);
  expect(Result.accumulatedKm).toBe(35.7);
  expect(Result.source).toBe("estimated");
  expect(Result.appliedTripIds).toEqual(["a", "b"]);
  expect(Result.reference).toEqual({
    km: 129204,
    source: "manual",
    recordedAt: new Date(Manual.recordedAt),
  });
});

Deno.test("odometer: no confirmed reading gives no value", () => {
  const Result = computeOdometer(
    [reading("2026-12-10T08:00:00Z", 1000, "estimated")],
    [trip("a", "2026-12-10T09:00:00Z", "2026-12-10T09:30:00Z", 10)],
  );

  expect(Result.km).toBeNull();
  expect(Result.reference).toBeNull();
  expect(Result.appliedTripIds).toEqual([]);
});

Deno.test("odometer: without trips the source is the reference's", () => {
  const Result = computeOdometer([Manual], []);

  expect(Result.km).toBe(129204);
  expect(Result.source).toBe("manual");
});

Deno.test("odometer (§10.2): an edited trip counts its new distance once", () => {
  const Before = computeOdometer([Manual], [
    trip("a", "2026-12-10T09:00:00Z", "2026-12-10T09:30:00Z", 20),
  ]);
  const After = computeOdometer([Manual], [
    trip("a", "2026-12-10T09:00:00Z", "2026-12-10T09:30:00Z", 23),
  ]);

  expect(After.km! - Before.km!).toBe(3);
});

Deno.test("odometer (§10.3): the same drive from two devices counts once", () => {
  const Result = computeOdometer([Manual], [
    trip("phone-1", "2026-12-10T09:00:00Z", "2026-12-10T09:30:00Z", 20.1),
    trip("phone-2", "2026-12-10T09:00:05Z", "2026-12-10T09:30:02Z", 20.4),
    trip("later", "2026-12-10T10:00:00Z", "2026-12-10T10:10:00Z", 5),
  ]);

  expect(Result.accumulatedKm).toBe(25.4);
  expect(Result.appliedTripIds).toEqual(["phone-2", "later"]);
});

Deno.test("odometer: back-to-back trips are not an overlap", () => {
  const Result = computeOdometer([Manual], [
    trip("a", "2026-12-10T09:00:00Z", "2026-12-10T09:30:00Z", 10),
    trip("b", "2026-12-10T09:30:00Z", "2026-12-10T09:45:00Z", 4),
  ]);

  expect(Result.accumulatedKm).toBe(14);
});

Deno.test("odometer: equal start times overlap even with zero duration", () => {
  const Result = computeOdometer([Manual], [
    trip("a", "2026-12-10T09:00:00Z", "2026-12-10T09:00:00Z", 3),
    trip("b", "2026-12-10T09:00:00Z", "2026-12-10T09:00:00Z", 3),
  ]);

  expect(Result.accumulatedKm).toBe(3);
  expect(Result.appliedTripIds).toEqual(["a"]);
});

Deno.test("odometer (§10.5): a trip before the reference contributes 0", () => {
  const Result = computeOdometer([Manual], [
    trip("late", "2026-12-09T18:00:00Z", "2026-12-09T18:30:00Z", 30),
    // Started before the reading, ended after it: still covered (D5a).
    trip("straddle", "2026-12-10T07:50:00Z", "2026-12-10T08:20:00Z", 12),
  ]);

  expect(Result.km).toBe(129204);
  expect(Result.appliedTripIds).toEqual([]);
});

Deno.test("odometer (§10.6): any input order gives the same value", () => {
  const Readings = [
    Manual,
    reading("2026-12-11T07:00:00Z", 129230, "ecu"),
    reading("2026-12-09T07:00:00Z", 129100, "ecu"),
    reading("2026-12-11T09:00:00Z", 129250, "estimated"),
  ];
  const Trips = [
    trip("a", "2026-12-10T09:00:00Z", "2026-12-10T09:30:00Z", 20),
    trip("b", "2026-12-11T08:00:00Z", "2026-12-11T08:40:00Z", 15.25),
    trip("c", "2026-12-11T08:01:00Z", "2026-12-11T08:39:00Z", 15.5),
    trip("d", "2026-12-11T10:00:00Z", "2026-12-11T10:20:00Z", null),
  ];

  const Expected = computeOdometer(Readings, Trips);
  expect(Expected.km).toBe(129245.5);

  for (let Round = 0; Round < 20; Round++) {
    const Shuffled = <T>(items: T[]) =>
      [...items].sort(() => Math.random() - 0.5);

    expect(computeOdometer(Shuffled(Readings), Shuffled(Trips))).toEqual(
      Expected,
    );
  }
});

Deno.test("odometer (§10.7): leaving out a deleted trip subtracts it", () => {
  const Trips = [
    trip("a", "2026-12-10T09:00:00Z", "2026-12-10T09:30:00Z", 20),
    trip("b", "2026-12-11T08:00:00Z", "2026-12-11T08:40:00Z", 15),
  ];

  expect(computeOdometer([Manual], Trips).km).toBe(129239);
  expect(computeOdometer([Manual], Trips.slice(1)).km).toBe(129219);
});

Deno.test("odometer (§10.9): an estimated reading never becomes the reference", () => {
  const Ecu = reading("2026-12-10T08:00:00Z", 129204, "ecu");
  const Reference = selectOdometerReference([
    Ecu,
    reading("2026-12-11T08:00:00Z", 140000, "estimated"),
  ]);

  expect(Reference?.source).toBe("ecu");
  expect(Reference?.km).toBe(129204);
});

Deno.test("odometer (§6.7): a lower confirmed reading needs a manual note", () => {
  const Lower = "2026-12-11T08:00:00Z";

  expect(
    selectOdometerReference([Manual, reading(Lower, 129000, "ecu")])?.km,
  ).toBe(129204);
  expect(
    selectOdometerReference([Manual, reading(Lower, 129000, "manual")])?.km,
  ).toBe(129204);
  expect(
    selectOdometerReference([Manual, reading(Lower, 129000, "manual", "  ")])
      ?.km,
  ).toBe(129204);
  expect(
    selectOdometerReference([
      Manual,
      reading(Lower, 129000, "manual", "Cluster replaced"),
    ])?.km,
  ).toBe(129000);
});

Deno.test("odometer: a decrease is measured against the reference", () => {
  const Ecu = reading("2026-12-11T09:00:00Z", 129100, "ecu");

  // The previous reading (129100) was itself an ignored decrease: the
  // reference is still 129204, so 129150.5 is flagged.
  expect(odometerDecreaseWarning(129150.5, [Manual, Ecu])).toBe(
    "ODOMETER_DECREASED",
  );
  expect(odometerDecreaseWarning(129204, [Manual, Ecu])).toBeNull();
  expect(odometerDecreaseWarning(129300, [Manual])).toBeNull();
  // Nothing before it: nothing to compare with.
  expect(odometerDecreaseWarning(1, [])).toBeNull();
  // Estimated readings never form the reference.
  expect(
    odometerDecreaseWarning(129204, [
      Manual,
      reading("2026-12-11T09:00:00Z", 140000, "estimated"),
    ]),
  ).toBeNull();
});

Deno.test("odometer: a newer, higher confirmed reading becomes the reference", () => {
  const Result = computeOdometer([
    Manual,
    reading("2026-12-11T08:00:00Z", 129215.5, "ecu"),
  ], [
    // Covered by the newer reading.
    trip("a", "2026-12-10T09:00:00Z", "2026-12-10T09:30:00Z", 20),
    trip("b", "2026-12-11T09:00:00Z", "2026-12-11T09:30:00Z", 4.25),
  ]);

  expect(Result.reference?.source).toBe("ecu");
  expect(Result.km).toBe(129219.75);
  expect(Result.appliedTripIds).toEqual(["b"]);
});

Deno.test("odometer: decimals are kept to the metre", () => {
  const Result = computeOdometer([Manual], [
    trip("a", "2026-12-10T09:00:00Z", "2026-12-10T09:10:00Z", 0.1),
    trip("b", "2026-12-10T10:00:00Z", "2026-12-10T10:10:00Z", 0.2),
  ]);

  expect(Result.accumulatedKm).toBe(0.3);
  expect(Result.km).toBe(129204.3);
});

Deno.test("odometer: stored trips map to their time range and distance", () => {
  expect(toOdometerTrip({
    tripId: "a",
    startedAt: new Date("2026-12-10T09:00:00Z"),
    payload: { duration_s: 600, distance: { km: 7.5 } },
  })).toEqual({
    tripId: "a",
    startedAt: new Date("2026-12-10T09:00:00Z"),
    endedAt: new Date("2026-12-10T09:10:00Z"),
    km: 7.5,
  });

  const WithEnd = toOdometerTrip({
    tripId: "b",
    startedAt: "2026-12-10T09:00:00Z",
    payload: { ended_at: "2026-12-10T09:30:00Z", distance: { km: null } },
  });

  expect(WithEnd.endedAt).toEqual(new Date("2026-12-10T09:30:00Z"));
  expect(WithEnd.km).toBeNull();
});

Deno.test("trips: since must be an ISO timestamp with an offset", () => {
  const ctx = (query: string) => ({
    router: { request: { url: new URL(`http://local/trips${query}`) } },
  });

  expect(readSinceParam(ctx(""))).toBeNull();
  expect(readSinceParam(ctx("?since=2026-12-11T09:00:00.000Z"))).toEqual(
    new Date("2026-12-11T09:00:00.000Z"),
  );
  for (const Query of ["?since=2026-12-11T09:00:00", "?since=yesterday"]) {
    expect(rejection(() => readSinceParam(ctx(Query)))).toEqual({
      status: 400,
      code: "INVALID_SINCE",
    });
  }
});

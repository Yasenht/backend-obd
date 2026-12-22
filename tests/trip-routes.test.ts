// deno-lint-ignore-file no-explicit-any
/**
 * TRIP_ROUTE_AND_TELEMETRY_BACKEND_REQUIREMENTS.md §3, §4, §6 — the rules that
 * need no database: trip fields, point validation, body reading and
 * encryption of route parts.
 */
import { expect } from "expect";
import { Env } from "@Core/common/mod.ts";
import {
  decryptRoutePoints,
  encryptRoutePoints,
  parsePartNumber,
  readRouteBody,
  RouteKeyMissing,
  validateRoutePart,
} from "@Helpers/trip-routes.ts";
import {
  keepTripOdometerStart,
  validateTrip,
} from "@Helpers/health-validators.ts";
import { bytesToBase64 } from "@Helpers/health.ts";

/** Run `fn`, expect it to throw an error envelope, return `{status, code}`. */
const rejection = async (fn: () => unknown) => {
  try {
    await fn();
  } catch (error: any) {
    if (!error?.getStatusCode) throw error;
    return {
      status: error.getStatusCode(),
      code: error.getBody().messages?.[0]?.code,
      message: String(error.getBody().messages?.[0]?.message ?? ""),
    };
  }
  throw new Error("Expected a rejection");
};

const withKey = (key: string | undefined) => {
  Env.configuration = { ...Env.getAll(), ROUTE_ENCRYPTION_KEY: key ?? "" };
};

const Key = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)));

const point = (
  t: number,
  lat = 24.7136,
  lon = 46.6753,
) => [t, lat, lon, 50, 600, 90, 9];

const T0 = 1765440000000;

/* §3 trip payload ---------------------------------------------------------- */

const trip = (extra: Record<string, unknown> = {}) => ({
  schema: "trip_summary_v1",
  trip_id: "trip-1",
  vehicle_id: "vehicle:veh_1",
  started_at: "2026-12-10T09:00:00.000Z",
  ended_at: "2026-12-10T09:30:00.000Z",
  end_reason: "engineOff",
  duration_s: 1800,
  completeness: "complete",
  ...extra,
});

Deno.test("trip: new end_reason values and the §3 fields are accepted", () => {
  for (
    const Reason of ["ecuConnectionLost", "deviceDisconnected", "futureReason"]
  ) {
    expect(() => validateTrip(trip({ end_reason: Reason }))).not.toThrow();
  }

  expect(() =>
    validateTrip(trip({
      distance: { km: 35.7, method: "speed_integration", coverage_ratio: 0.97 },
      odometer: {
        start_km: 129204,
        start_source: "manual",
        end_km: 129239.7,
        end_source: "estimated",
      },
      fuel: {
        used_l: 3,
        used_method: "fuel_rate_integration",
        coverage_ratio: 0.95,
        type: "petrol",
        start_level_pct: 65,
        end_level_pct: 60,
        refuel_detected: false,
      },
      gps: {
        available: true,
        note: "…",
        source: "freematics_gnss",
        point_count: 420,
        gap_count: 1,
      },
    }))
  ).not.toThrow();

  // null means unknown, never 0.
  expect(() =>
    validateTrip(
      trip({ fuel: { start_level_pct: null, refuel_detected: null } }),
    )
  ).not.toThrow();
});

Deno.test("trip: malformed new fields are rejected", async () => {
  for (
    const Extra of [
      { fuel: { start_level_pct: 140 } },
      { fuel: { refuel_detected: "no" } },
      { gps: { point_count: -1 } },
      { end_reason: "" },
      { end_reason: "x".repeat(41) },
    ]
  ) {
    expect(await rejection(() => validateTrip(trip(Extra)))).toMatchObject({
      status: 422,
    });
  }
});

Deno.test("trip: odometer.start_km never changes after its first save", () => {
  const Stored = { odometer: { start_km: 129204, start_source: "manual" } };

  expect(
    keepTripOdometerStart(Stored, {
      odometer: { start_km: 1, start_source: "estimated", end_km: 129240 },
    }).odometer,
  ).toEqual({ start_km: 129204, start_source: "manual", end_km: 129240 });

  // Kept even when the new version leaves it out.
  expect(keepTripOdometerStart(Stored, { distance: { km: 3 } }).odometer)
    .toEqual({ start_km: 129204, start_source: "manual" });

  // Unknown at first: the first real value is taken.
  const Incoming = { odometer: { start_km: 129204 } };
  expect(keepTripOdometerStart({ odometer: { start_km: null } }, Incoming))
    .toBe(Incoming);
  expect(keepTripOdometerStart(null, Incoming)).toBe(Incoming);
});

/* §4 points ---------------------------------------------------------------- */

Deno.test("route: a valid part keeps its points exactly as sent", () => {
  const Points = [point(T0), [T0 + 1000, 24.7, 46.6], point(T0 + 2000)];
  const Valid = validateRoutePart({
    source: "freematics_gnss",
    last: true,
    points: Points,
  });

  expect(Valid.points).toEqual(Points);
  expect(Valid.source).toBe("freematics_gnss");
  expect(Valid.last).toBe(true);
  expect(Valid.firstAt).toEqual(new Date(T0));
  expect(Valid.lastAt).toEqual(new Date(T0 + 2000));
});

Deno.test("route: invalid points are rejected without echoing coordinates", async () => {
  for (
    const [Points, Index] of [
      [[point(T0, 91)], 0],
      [[point(T0, 24, -181)], 0],
      [[point(T0, 0, 0)], 0],
      [[point(T0), point(T0)], 1],
      [[point(T0), point(T0 - 1)], 1],
      [[point(T0), [T0 + 1, 24.5]], 1],
      [[[T0, 24.5, 46.5, -3]], 0],
      [[[T0, 24.5, 46.5, null, null, 400]], 0],
    ] as [unknown[], number][]
  ) {
    const Result = await rejection(() =>
      validateRoutePart({ source: "phone_gps", points: Points })
    );
    expect(Result).toMatchObject({ status: 422, code: "INVALID_POINT" });
    expect(Result.message).toContain(`points[${Index}]`);
    expect(Result.message).not.toMatch(/24\.|46\.|91|181/);
  }
});

Deno.test("route: part size, source and part number are checked", async () => {
  const Many = Array.from({ length: 1001 }, (_, i) => point(T0 + i * 1000));
  expect(
    await rejection(() => validateRoutePart({ source: "x", points: Many })),
  )
    .toMatchObject({ status: 422 });
  expect(await rejection(() => validateRoutePart({ points: [point(T0)] })))
    .toMatchObject({ status: 422, code: "INVALID_FIELD" });
  expect(await rejection(() => validateRoutePart({ source: "x", points: [] })))
    .toMatchObject({ status: 422 });

  expect(parsePartNumber("0")).toBe(0);
  expect(parsePartNumber("999")).toBe(999);
  for (const Bad of ["-1", "1000", "1.5", "a", ""]) {
    expect(await rejection(() => parsePartNumber(Bad))).toMatchObject({
      status: 400,
    });
  }
});

/* Body: JSON or gzip ------------------------------------------------------- */

const gzipBytes = async (text: string) =>
  new Uint8Array(
    await new Response(
      new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );

const ctxWith = (bytes: Uint8Array, headers: Record<string, string> = {}) => ({
  router: {
    request: {
      headers: new Headers(headers),
      hasBody: true,
      body: { stream: new Blob([bytes as BufferSource]).stream() },
    },
  },
});

Deno.test("route: gzip bodies are accepted, oversized or odd ones refused", async () => {
  const Body = JSON.stringify({ source: "phone_gps", points: [point(T0)] });

  expect(await readRouteBody(ctxWith(new TextEncoder().encode(Body))))
    .toEqual(JSON.parse(Body));
  expect(
    await readRouteBody(
      ctxWith(await gzipBytes(Body), { "content-encoding": "gzip" }),
    ),
  ).toEqual(JSON.parse(Body));

  const Huge = new TextEncoder().encode(" ".repeat(600 * 1024));
  expect(await rejection(() => readRouteBody(ctxWith(Huge))))
    .toMatchObject({ status: 413, code: "PART_TOO_LARGE" });

  // A small gzip that expands beyond the limit is refused too.
  const Bomb = await gzipBytes(" ".repeat(2 * 1024 * 1024));
  expect(
    await rejection(() =>
      readRouteBody(ctxWith(Bomb, { "content-encoding": "gzip" }))
    ),
  ).toMatchObject({ status: 413 });

  expect(
    await rejection(() =>
      readRouteBody(ctxWith(new Uint8Array([1, 2, 3]), {
        "content-encoding": "gzip",
      }))
    ),
  ).toMatchObject({ status: 400 });
  expect(
    await rejection(() =>
      readRouteBody(ctxWith(new Uint8Array(), { "content-encoding": "br" }))
    ),
  ).toMatchObject({ status: 415 });
});

/* §6.3 encryption at rest -------------------------------------------------- */

Deno.test("route: points are encrypted and bound to their trip and part", async () => {
  withKey(Key);
  const Points = [point(T0), point(T0 + 1000)];
  const Sealed = await encryptRoutePoints(Points, {
    tripId: "trip-1",
    part: 0,
  });

  expect(Sealed.data).not.toContain("24.7136");
  expect(atob(Sealed.data)).not.toContain("24.7136");
  expect(await decryptRoutePoints(Sealed, { tripId: "trip-1", part: 0 }))
    .toEqual(Points);

  // Another trip or part cannot open it.
  await expect(decryptRoutePoints(Sealed, { tripId: "trip-1", part: 1 }))
    .rejects.toBeDefined();
  await expect(decryptRoutePoints(Sealed, { tripId: "trip-2", part: 0 }))
    .rejects.toBeDefined();

  // A fresh IV each time.
  const Again = await encryptRoutePoints(Points, { tripId: "trip-1", part: 0 });
  expect(Again.iv).not.toBe(Sealed.iv);
});

Deno.test("route: without a valid key nothing is stored", async () => {
  for (const Bad of [undefined, "short", bytesToBase64(new Uint8Array(16))]) {
    withKey(Bad);
    await expect(
      encryptRoutePoints([point(T0)], { tripId: "trip-1", part: 0 }),
    ).rejects.toBeInstanceOf(RouteKeyMissing);
  }
  withKey(Key);
});

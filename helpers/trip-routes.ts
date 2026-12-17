// deno-lint-ignore-file no-explicit-any
/**
 * TRIP_ROUTE_AND_TELEMETRY_BACKEND_REQUIREMENTS.md §4, §6 — validation,
 * body reading and encryption of route parts.
 *
 * Coordinates are location data: error messages name the point index only,
 * never its values (§6.4), and parts are stored gzip-compressed and
 * encrypted with AES-256-GCM (owner decision T5-A).
 */
import { Env } from "@Core/common/mod.ts";
import { isPlainObject, KB, reject } from "@Helpers/health-api.ts";
import { base64ToBytes, bytesToBase64 } from "@Helpers/health.ts";

/** §4: up to 1,000 points per part. */
export const MaxPointsPerPart = 1000;

/** Parts 0–999: up to a million points per trip. */
export const MaxPartNumber = 999;

/** Request body limits (§4: gzip accepted). */
const MaxBodyBytes = 512 * KB;
const MaxCompressedBytes = 256 * KB;

/* -------------------------------------------------------------------------- */
/* Points                                                                     */
/* -------------------------------------------------------------------------- */

/** `[time ms UTC, lat, lon, speed km/h?, altitude m?, heading°?, satellites?]` */
export type RoutePoint = (number | null)[];

const invalidPoint = (index: number, reason: string): never =>
  reject(
    422,
    "INVALID_POINT",
    `points[${index}] ${reason}.`,
    `points[${index}]`,
  );

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** Optional value: null/absent, or a number inside the bounds. */
const optionalValue = (
  value: unknown,
  check: (value: number) => boolean,
) => value === undefined || value === null || (isNumber(value) && check(value));

export const parsePartNumber = (raw: string | undefined) => {
  const Part = Number(raw);

  if (!/^\d{1,3}$/.test(raw ?? "") || Part > MaxPartNumber) {
    reject(
      400,
      "INVALID_FIELD",
      `part must be an integer from 0 to ${MaxPartNumber}.`,
      "part",
    );
  }

  return Part;
};

/**
 * §4: rejects latitude outside ±90, longitude outside ±180, (0, 0) and times
 * that do not increase. Points are kept exactly as sent: never snapped,
 * filled or smoothed.
 */
export const validateRoutePart = (raw: Record<string, any>) => {
  const Source = typeof raw.source === "string" ? raw.source.trim() : "";

  if (!Source || Source.length > 60) {
    reject(
      422,
      "INVALID_FIELD",
      "source must be 1–60 characters.",
      "source",
    );
  }

  if (raw.last !== undefined && typeof raw.last !== "boolean") {
    reject(422, "INVALID_FIELD", "last must be a boolean.", "last");
  }

  if (
    !Array.isArray(raw.points) || raw.points.length === 0 ||
    raw.points.length > MaxPointsPerPart
  ) {
    reject(
      422,
      "INVALID_FIELD",
      `points must contain 1 to ${MaxPointsPerPart} points.`,
      "points",
    );
  }

  let Previous = -Infinity;

  const Points: RoutePoint[] = raw.points.map(
    (point: unknown, index: number) => {
      if (!Array.isArray(point) || point.length < 3 || point.length > 7) {
        return invalidPoint(index, "must be an array of 3 to 7 values");
      }

      const [Time, Lat, Lon, Speed, Altitude, Heading, Satellites] = point;

      if (!isNumber(Time) || !Number.isInteger(Time) || Time <= 0) {
        invalidPoint(index, "time must be a positive integer (ms UTC)");
      }
      if ((Time as number) <= Previous) {
        invalidPoint(index, "time must increase");
      }
      if (!isNumber(Lat) || Lat < -90 || Lat > 90) {
        invalidPoint(index, "latitude must be between -90 and 90");
      }
      if (!isNumber(Lon) || Lon < -180 || Lon > 180) {
        invalidPoint(index, "longitude must be between -180 and 180");
      }
      if (Lat === 0 && Lon === 0) invalidPoint(index, "cannot be (0, 0)");
      if (!optionalValue(Speed, (value) => value >= 0)) {
        invalidPoint(index, "speed must be null or at least 0");
      }
      if (!optionalValue(Altitude, () => true)) {
        invalidPoint(index, "altitude must be null or a number");
      }
      if (!optionalValue(Heading, (value) => value >= 0 && value <= 360)) {
        invalidPoint(index, "heading must be null or between 0 and 360");
      }
      if (
        !optionalValue(
          Satellites,
          (value) => Number.isInteger(value) && value >= 0,
        )
      ) {
        invalidPoint(
          index,
          "satellites must be null or an integer of at least 0",
        );
      }

      Previous = Time as number;
      return point.map((value) => value ?? null);
    },
  );

  return {
    source: Source,
    last: raw.last === true,
    points: Points,
    firstAt: new Date(Points[0][0] as number),
    lastAt: new Date(Points[Points.length - 1][0] as number),
  };
};

/* -------------------------------------------------------------------------- */
/* Body (JSON, optionally gzip)                                               */
/* -------------------------------------------------------------------------- */

const tooLarge = (): never =>
  reject(
    413,
    "PART_TOO_LARGE",
    `A route part cannot exceed ${MaxBodyBytes / KB} KB.`,
  );

/** Read at most `limit` bytes from a stream; 413 beyond it. */
const readLimited = async (
  stream: ReadableStream<Uint8Array>,
  limit: number,
) => {
  const Chunks: Uint8Array[] = [];
  let Total = 0;

  for await (const Chunk of stream) {
    Total += Chunk.byteLength;
    if (Total > limit) tooLarge();
    Chunks.push(Chunk);
  }

  const Out = new Uint8Array(Total);
  let Offset = 0;
  for (const Chunk of Chunks) {
    Out.set(Chunk, Offset);
    Offset += Chunk.byteLength;
  }
  return Out;
};

const bytesStream = (bytes: Uint8Array) =>
  new Blob([bytes as BufferSource]).stream();

export const readRouteBody = async (ctx: any): Promise<Record<string, any>> => {
  const Request = ctx.router.request;
  const Encoding = (Request.headers.get("content-encoding") ?? "identity")
    .trim().toLowerCase();

  if (!["identity", "gzip"].includes(Encoding)) {
    reject(
      415,
      "UNSUPPORTED_ENCODING",
      "Content-Encoding must be gzip or absent.",
    );
  }

  const Limit = Encoding === "gzip" ? MaxCompressedBytes : MaxBodyBytes;
  const Declared = Number(Request.headers.get("content-length") ?? "");
  if (Number.isFinite(Declared) && Declared > Limit) tooLarge();

  const Raw = new Uint8Array(await Request.body.arrayBuffer());
  if (Raw.byteLength > Limit) tooLarge();

  let Bytes = Raw;
  if (Encoding === "gzip") {
    try {
      Bytes = await readLimited(
        bytesStream(Raw).pipeThrough(new DecompressionStream("gzip")),
        MaxBodyBytes,
      );
    } catch (error) {
      if ((error as any)?.getStatusCode?.() === 413) throw error;
      reject(400, "INVALID_BODY", "The gzip body could not be read.");
    }
  }

  let Parsed: unknown;
  try {
    Parsed = JSON.parse(new TextDecoder().decode(Bytes));
  } catch {
    return reject(400, "INVALID_JSON", "The body must be valid JSON.");
  }

  if (!isPlainObject(Parsed)) {
    reject(400, "INVALID_JSON", "The body must be a JSON object.");
  }

  return Parsed as Record<string, any>;
};

/* -------------------------------------------------------------------------- */
/* Encryption at rest (T5-A)                                                  */
/* -------------------------------------------------------------------------- */

export class RouteKeyMissing extends Error {
  constructor() {
    super("ROUTE_ENCRYPTION_KEY is missing or is not 32 bytes of base64.");
    this.name = "RouteKeyMissing";
  }
}

let CachedKey: { source: string; key: CryptoKey } | null = null;

/** `ROUTE_ENCRYPTION_KEY`: 32 random bytes, base64 (`openssl rand -base64 32`). */
const routeKey = async () => {
  const Source = ((await Env.get("ROUTE_ENCRYPTION_KEY", true)) ?? "").trim();
  if (CachedKey?.source === Source) return CachedKey.key;

  let Bytes: Uint8Array;
  try {
    Bytes = base64ToBytes(Source);
  } catch {
    throw new RouteKeyMissing();
  }
  if (!Source || Bytes.byteLength !== 32) throw new RouteKeyMissing();

  const Key = await crypto.subtle.importKey(
    "raw",
    Bytes as BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );

  CachedKey = { source: Source, key: Key };
  return Key;
};

/** Binds a ciphertext to its trip and part, so parts cannot be swapped. */
const associatedData = (tripId: string, part: number) =>
  new TextEncoder().encode(`trip-route|${tripId}|${part}`);

const gzip = (bytes: Uint8Array) =>
  readLimited(
    bytesStream(bytes).pipeThrough(new CompressionStream("gzip")),
    Number.MAX_SAFE_INTEGER,
  );

const gunzip = (bytes: Uint8Array) =>
  readLimited(
    bytesStream(bytes).pipeThrough(new DecompressionStream("gzip")),
    Number.MAX_SAFE_INTEGER,
  );

/** Throws `RouteKeyMissing` when the key is not configured. */
export const assertRouteKey = async () => {
  await routeKey();
};

export const encryptRoutePoints = async (
  points: RoutePoint[],
  ids: { tripId: string; part: number },
) => {
  const Key = await routeKey();
  const Iv = crypto.getRandomValues(new Uint8Array(12));
  const Plain = await gzip(new TextEncoder().encode(JSON.stringify(points)));

  const Cipher = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: Iv,
      additionalData: associatedData(ids.tripId, ids.part),
    },
    Key,
    Plain as BufferSource,
  );

  return { iv: bytesToBase64(Iv), data: bytesToBase64(new Uint8Array(Cipher)) };
};

export const decryptRoutePoints = async (
  stored: { iv: string; data: string },
  ids: { tripId: string; part: number },
): Promise<RoutePoint[]> => {
  const Key = await routeKey();

  const Plain = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: base64ToBytes(stored.iv) as BufferSource,
      additionalData: associatedData(ids.tripId, ids.part),
    },
    Key,
    base64ToBytes(stored.data) as BufferSource,
  );

  return JSON.parse(
    new TextDecoder().decode(await gunzip(new Uint8Array(Plain))),
  ) as RoutePoint[];
};

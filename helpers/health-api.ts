// deno-lint-ignore-file no-explicit-any
/**
 * Request utilities shared by the HealthBackendApi endpoints
 * (BACKEND_API_REQUIREMENTS.md §2): body limits, strict UTC timestamps,
 * vehicle resolution, pagination and idempotency keys.
 */
import { ObjectId } from "mongo";
import { readBodyBytes, Response } from "@Core/common/mod.ts";
import { registeredVehicleFilter, VehicleModel } from "@Models/vehicle.ts";
import { VehicleProfileModel } from "@Models/health.ts";
import { IdempotencyRecordModel } from "@Models/health-extended.ts";
import {
  decodePathValue,
  ensureProfile,
  fail,
  getAccountId,
  isDuplicateKeyError,
  normalizeVehicleKey,
  sha256Hex,
} from "@Helpers/health.ts";

export const KB = 1024;
export const MB = 1024 * 1024;

/** Throw a standard error envelope; the error handler responds with it. */
export const reject = (
  status: number,
  code: string,
  message: string,
  field?: string,
): never => {
  throw fail(status, code, message, field);
};

/* -------------------------------------------------------------------------- */
/* Body                                                                       */
/* -------------------------------------------------------------------------- */

/** For routes that do not set their own limit. */
export const DefaultBodyBytes = 1 * MB;

const readJsonText = async (ctx: any, maxBytes: number): Promise<string> => {
  const Bytes = await readBodyBytes(ctx.router.request, maxBytes) ??
    reject(
      413,
      "PAYLOAD_TOO_LARGE",
      `The request body cannot exceed ${Math.floor(maxBytes / KB)} KB.`,
    );

  return new TextDecoder().decode(Bytes);
};

/**
 * Read any JSON value, for routes whose schema checks the shape itself:
 * 413 beyond the limit, 400 for malformed JSON.
 */
export const readJson = async (
  ctx: any,
  maxBytes = DefaultBodyBytes,
): Promise<any> => {
  const Text = await readJsonText(ctx, maxBytes);

  try {
    return JSON.parse(Text);
  } catch {
    return reject(400, "INVALID_JSON", "The request body is not valid JSON.");
  }
};

/**
 * Read a JSON object body, enforcing a byte limit (413) and rejecting
 * malformed JSON or non-object bodies (400).
 */
export const readJsonBody = async (
  ctx: any,
  maxBytes: number,
  options: { allowEmpty?: boolean } = {},
): Promise<Record<string, any>> => {
  const Text = await readJsonText(ctx, maxBytes);

  if (!Text.trim()) {
    if (options.allowEmpty) return {};
    reject(400, "INVALID_JSON", "A JSON request body is required.");
  }

  let Parsed: unknown;

  try {
    Parsed = JSON.parse(Text);
  } catch {
    reject(400, "INVALID_JSON", "The request body is not valid JSON.");
  }

  if (!Parsed || typeof Parsed !== "object" || Array.isArray(Parsed)) {
    reject(400, "INVALID_JSON", "The request body must be a JSON object.");
  }

  return Parsed as Record<string, any>;
};

/* -------------------------------------------------------------------------- */
/* Timestamps (§2.9)                                                          */
/* -------------------------------------------------------------------------- */

const IsoWithOffset =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/i;
const IsoWithoutOffset = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

export type TimestampResult =
  | { ok: true; date: Date }
  | { ok: false; code: string; message: string };

/**
 * Parse an ISO-8601 timestamp that carries an explicit offset (`Z` or
 * `±hh:mm`). Values without an offset are rejected instead of being
 * interpreted as local time.
 */
export const parseIsoTimestamp = (
  value: unknown,
  options: { allowFutureSkewMinutes?: number | null } = {},
): TimestampResult => {
  if (typeof value !== "string" || !value.trim()) {
    return {
      ok: false,
      code: "INVALID_TIMESTAMP",
      message: "must be an ISO-8601 timestamp",
    };
  }

  const Value = value.trim();
  const Match = IsoWithOffset.exec(Value);

  if (!Match) {
    if (IsoWithoutOffset.test(Value)) {
      return {
        ok: false,
        code: "TIMESTAMP_OFFSET_REQUIRED",
        message: "must include a UTC offset (use the 'Z' suffix)",
      };
    }

    return {
      ok: false,
      code: "INVALID_TIMESTAMP",
      message: "must be an ISO-8601 timestamp",
    };
  }

  // Dart may send microseconds; Date.parse is only specified for milliseconds.
  const Fraction = Match[3] ? Match[3].slice(0, 4).padEnd(4, "0") : "";
  const Time = Match[2].length === 5 ? `${Match[2]}:00` : Match[2];
  const Offset = Match[4].toUpperCase() === "Z"
    ? "Z"
    : Match[4].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
  const Millis = Date.parse(`${Match[1]}T${Time}${Fraction}${Offset}`);

  if (!Number.isFinite(Millis)) {
    return {
      ok: false,
      code: "INVALID_TIMESTAMP",
      message: "must be a valid ISO-8601 timestamp",
    };
  }

  const Skew = options.allowFutureSkewMinutes === undefined
    ? 5
    : options.allowFutureSkewMinutes;

  if (Skew !== null && Millis > Date.now() + Skew * 60 * 1000) {
    return {
      ok: false,
      code: "FUTURE_TIMESTAMP",
      message: `cannot be more than ${Skew} minutes in the future`,
    };
  }

  return { ok: true, date: new Date(Millis) };
};

/** Parse a required timestamp or throw a 422 error envelope. */
export const requireTimestamp = (
  value: unknown,
  field: string,
  options: { allowFutureSkewMinutes?: number | null } = {},
): Date => {
  const Result = parseIsoTimestamp(value, options);

  if (!Result.ok) {
    return reject(422, Result.code, `${field} ${Result.message}.`, field);
  }

  return Result.date;
};

/** Parse an optional/nullable timestamp; `undefined`/`null` stay `null`. */
export const optionalTimestamp = (
  value: unknown,
  field: string,
  options: { allowFutureSkewMinutes?: number | null } = {},
): Date | null =>
  value === undefined || value === null
    ? null
    : requireTimestamp(value, field, options);

/* -------------------------------------------------------------------------- */
/* Vehicle resolution (§2.10)                                                 */
/* -------------------------------------------------------------------------- */

export interface ResolvedVehicle {
  key: string;
  profileExists: boolean;
}

/**
 * Resolve `{v}` to a health key. The vehicle must be known — either a
 * registered vehicle (`vehicle:<serverId>`) or an existing health profile —
 * otherwise `404 NOT_FOUND` is returned with the error envelope.
 */
export const resolveVehicle = async (ctx: any): Promise<ResolvedVehicle> => {
  const Raw = ctx.router.params.vehicleId ?? "";
  const Key = decodePathValue(Raw) ? await normalizeVehicleKey(Raw) : null;

  if (!Key) return reject(404, "NOT_FOUND", "Vehicle not found.");

  const Profile = await VehicleProfileModel.findOne({ key: Key });

  if (Profile) return { key: Key, profileExists: true };

  if (Key.startsWith("vehicle:")) {
    // The app may use the Mongo `_id` or the public id (§3.8).
    const Vehicle = await VehicleModel.findOne(
      registeredVehicleFilter(Key.slice(8)),
    );
    if (Vehicle) return { key: Key, profileExists: false };
  }

  return reject(404, "NOT_FOUND", "Vehicle not found.");
};

/**
 * Create the health profile for a resolved vehicle. Called only after the
 * request has been fully validated, so rejected requests never write.
 */
export const ensureVehicleProfile = async (
  ctx: any,
  vehicle: ResolvedVehicle,
) => {
  if (vehicle.profileExists) return;

  const Profile = await ensureProfile(
    vehicle.key,
    undefined,
    getAccountId(ctx),
  );

  if (!Profile) {
    reject(400, "INVALID_VEHICLE_ID", "A valid vehicle id is required.");
  }

  vehicle.profileExists = true;
};

/** A `vehicleId` inside a body must equal the path value (409). */
export const assertSameVehicle = async (
  bodyValue: unknown,
  vehicle: ResolvedVehicle,
  field: string,
) => {
  if (bodyValue === undefined || bodyValue === null) return;

  if (typeof bodyValue !== "string" || !bodyValue.trim()) {
    reject(422, "INVALID_FIELD", `${field} must be a string.`, field);
  }

  const BodyKey = await normalizeVehicleKey(bodyValue as string);

  if (BodyKey !== vehicle.key) {
    reject(
      409,
      "VEHICLE_ID_MISMATCH",
      `${field} does not match the vehicle in the URL.`,
      field,
    );
  }
};

/** Fields every stored document carries. */
export const ownership = (ctx: any, vehicle: ResolvedVehicle) => {
  const Account = getAccountId(ctx);

  return {
    vehicleKey: vehicle.key,
    ...(Account ? { account: Account } : {}),
  } as { vehicleKey: string; account?: ObjectId };
};

/* -------------------------------------------------------------------------- */
/* Query parameters (§2.8)                                                    */
/* -------------------------------------------------------------------------- */

export const queryParams = (ctx: any) =>
  ctx.router.request.url.searchParams as URLSearchParams;

export const readIntParam = (
  params: URLSearchParams,
  name: string,
  options: { min: number; max: number; fallback: number },
) => {
  const Raw = params.get(name);

  if (Raw === null || Raw.trim() === "") return options.fallback;

  const Value = Number(Raw);

  if (
    !Number.isInteger(Value) || Value < options.min || Value > options.max
  ) {
    reject(
      400,
      "INVALID_QUERY",
      `${name} must be an integer between ${options.min} and ${options.max}.`,
      name,
    );
  }

  return Value;
};

export const readPage = (
  ctx: any,
  defaults: { limit?: number; maxLimit?: number } = {},
) => {
  const Params = queryParams(ctx);

  return {
    limit: readIntParam(Params, "limit", {
      min: 1,
      max: defaults.maxLimit ?? 500,
      fallback: defaults.limit ?? 20,
    }),
    offset: readIntParam(Params, "offset", {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      fallback: 0,
    }),
  };
};

/** Optional `since=<ISO>` query parameter; null when absent. */
export const readSinceParam = (ctx: any): Date | null => {
  const Since = queryParams(ctx).get("since");
  if (!Since) return null;

  const Parsed = parseIsoTimestamp(Since, { allowFutureSkewMinutes: null });
  if (!Parsed.ok) {
    return reject(400, "INVALID_SINCE", `since ${Parsed.message}.`, "since");
  }

  return Parsed.date;
};

/* -------------------------------------------------------------------------- */
/* Value checks                                                               */
/* -------------------------------------------------------------------------- */

export const isPlainObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export const isRatio = (value: unknown) =>
  isFiniteNumber(value) && value >= 0 && value <= 1;

export const jsonByteLength = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value ?? null)).byteLength;

export const round = (value: number, digits = 2) =>
  Number(value.toFixed(digits));

export const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

/** Remove storage-only fields before returning a document. */
export const publicDoc = (doc: any) => {
  if (!doc) return doc;

  const {
    _id: _ignoredId,
    vehicleKey: _ignoredKey,
    account: _ignoredAccount,
    ...Rest
  } = doc;

  return Rest;
};

/* -------------------------------------------------------------------------- */
/* Idempotency (§2.6)                                                         */
/* -------------------------------------------------------------------------- */

// ODOMETER_SYNCHRONIZATION §6.6: offline devices may replay for ≥ 30 days.
const IdempotencyTtlMs = 30 * 24 * 60 * 60 * 1000;
const StalePendingMs = 5 * 60 * 1000;

/** JSON with sorted object keys, so key order does not change the hash. */
export const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }

  if (value && typeof value === "object") {
    return `{${
      Object.keys(value as Record<string, unknown>)
        .sort()
        .filter((key) => (value as any)[key] !== undefined)
        .map((key) =>
          `${JSON.stringify(key)}:${stableStringify((value as any)[key])}`
        )
        .join(",")
    }}`;
  }

  return JSON.stringify(value ?? null);
};

export const hashBody = (body: unknown) => sha256Hex(stableStringify(body));

/** Read and validate the `Idempotency-Key` header (≤ 200 printable ASCII). */
export const readIdempotencyKey = (ctx: any): string | null => {
  const Value = ctx.router.request.headers.get("idempotency-key")?.trim();

  if (!Value) return null;

  if (Value.length > 200 || !/^[\x21-\x7E]+$/.test(Value)) {
    reject(
      400,
      "INVALID_IDEMPOTENCY_KEY",
      "Idempotency-Key must be 1–200 printable ASCII characters.",
    );
  }

  return Value;
};

/**
 * When both the header and the body carry the natural id, they must agree.
 * Returns the effective key (header first, then body).
 */
export const resolveIdempotencyKey = (
  ctx: any,
  bodyKey: string | null | undefined,
  field: string,
) => {
  const Header = readIdempotencyKey(ctx);

  if (Header && bodyKey && Header !== bodyKey) {
    reject(
      422,
      "IDEMPOTENCY_KEY_MISMATCH",
      `The Idempotency-Key header must equal ${field}.`,
      field,
    );
  }

  return Header ?? bodyKey ?? null;
};

export interface IdempotentResult {
  status: number;
  data: unknown;
}

const toResponse = (result: IdempotentResult) =>
  Response.statusCode(result.status).data(result.data as any);

/**
 * Same key + same body ⇒ the original status and data, without running
 * `exec` again. Same key + different body ⇒ 409 IDEMPOTENCY_KEY_REUSED.
 * Only successful (2xx) results are remembered; keys are kept 30 days.
 */
export const runIdempotent = async (
  options: {
    vehicleKey: string;
    scope: string;
    key: string | null;
    body: unknown;
  },
  exec: () => Promise<IdempotentResult>,
) => {
  if (!options.key) return toResponse(await exec());

  const BodyHash = await hashBody(options.body);
  const Filter = {
    vehicleKey: options.vehicleKey,
    scope: options.scope,
    key: options.key,
  };

  const claim = async (): Promise<Response | null> => {
    try {
      await IdempotencyRecordModel.create({
        ...Filter,
        bodyHash: BodyHash,
        state: "pending",
        statusCode: 0,
        expiresAt: new Date(Date.now() + IdempotencyTtlMs),
      });

      return null;
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }

    const Existing = await IdempotencyRecordModel.findOne(Filter);

    if (!Existing) return await claim();

    if (Existing.bodyHash !== BodyHash) {
      return fail(
        409,
        "IDEMPOTENCY_KEY_REUSED",
        "This Idempotency-Key was already used with a different request body.",
      );
    }

    if (Existing.state === "completed") {
      return toResponse({
        status: Existing.statusCode,
        data: Existing.response ?? null,
      });
    }

    const Age = Date.now() - new Date(Existing.updatedAt).getTime();

    if (Age > StalePendingMs) {
      // The previous attempt never finished; take it over.
      const Taken = await IdempotencyRecordModel.updateOne(
        { _id: Existing._id, state: "pending", updatedAt: Existing.updatedAt },
        { $set: { updatedAt: new Date() } },
      );

      if (Taken.modifiedCount) return null;
    }

    return fail(
      429,
      "REQUEST_IN_PROGRESS",
      "An identical request is still being processed. Retry shortly.",
    ).header("Retry-After", "2");
  };

  const Claimed = await claim();
  if (Claimed) return Claimed;

  let Result: IdempotentResult;

  try {
    Result = await exec();
  } catch (error) {
    await IdempotencyRecordModel.deleteOne(Filter).catch(() => {});
    throw error;
  }

  if (Result.status >= 200 && Result.status < 300) {
    await IdempotencyRecordModel.updateOne(Filter, {
      $set: {
        state: "completed",
        statusCode: Result.status,
        response: JSON.parse(JSON.stringify(Result.data ?? null)),
      },
    });
  } else {
    await IdempotencyRecordModel.deleteOne(Filter).catch(() => {});
  }

  return toResponse(Result);
};

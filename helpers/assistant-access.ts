// deno-lint-ignore-file no-explicit-any
/**
 * Authorisation, isolation and quotas for the AI Vehicle Assistant
 * (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md §3, §18.1).
 *
 *  - R-AUTH-2: the caller must own `{vehicleId}` — checked before any lookup.
 *  - R-AUTH-3/4: every conversation, message and request query is filtered
 *    by vehicle **and** owner (`ownerScope`); a foreign id is a plain 404.
 *  - §18.1: quotas are counted from stored requests, so they hold across
 *    server instances; read quotas use the shared Store.
 */
import { ObjectId } from "mongo";
import { Store } from "@Core/common/store.ts";
import { registeredVehicleFilter, VehicleModel } from "@Models/vehicle.ts";
import { VehicleProfileModel } from "@Models/health.ts";
import {
  AssistantConversationModel,
  AssistantRequestModel,
} from "@Models/assistant.ts";
import { fail, getAccountId } from "@Helpers/health.ts";
import { reject, resolveVehicle } from "@Helpers/health-api.ts";
import {
  assistantConfig,
  type AssistantLanguage,
  assistantText,
} from "@Helpers/assistant-config.ts";

export interface AssistantAccess {
  /** `vehicle:<serverId>` — the wire `vehicleId` and the storage key. */
  vehicleKey: string;
  account?: ObjectId;
  /** Quota identity: the account, or the vehicle for anonymous callers. */
  ownerKey: string;
  vehicle: {
    make: string | null;
    model: string | null;
    year: number | null;
    vin: string | null;
    /** Stored catalog specs (VEHICLE_CATALOG_BACKEND_REQUIREMENTS.md C4). */
    specs?: Record<string, unknown> | null;
  };
}

const MinuteMs = 60_000;
const DayMs = 24 * 60 * MinuteMs;

/**
 * Resolve `{vehicleId}` and verify ownership (R-AUTH-2).
 *
 * Only registered vehicles (`vehicle:<serverId>`) are addressable; local
 * identities are never sent by the app (§2). A vehicle or health profile
 * owned by an account is reachable only by that account (403 otherwise);
 * unowned vehicles stay reachable, matching the rest of the health API while
 * the app has no login.
 */
export const authorizeVehicle = async (
  ctx: any,
  language: AssistantLanguage = "ar",
): Promise<AssistantAccess> => {
  const Resolved = await resolveVehicle(ctx).catch(() => null);

  if (!Resolved || !Resolved.key.startsWith("vehicle:")) {
    return reject(
      404,
      "NOT_FOUND",
      assistantText("VEHICLE_NOT_FOUND", language),
    );
  }

  const Facts = await loadVehicleFacts(Resolved.key);
  const Account = getAccountId(ctx);
  const Owners = Facts.owners;

  if (
    Owners.length &&
    (!Account || Owners.some((owner) => owner !== String(Account)))
  ) {
    return reject(403, "FORBIDDEN", assistantText("FORBIDDEN", language));
  }

  return {
    vehicleKey: Resolved.key,
    ...(Account ? { account: Account } : {}),
    ownerKey: ownerKeyFor(Resolved.key, Account),
    vehicle: Facts.vehicle,
  };
};

export const ownerKeyFor = (vehicleKey: string, account?: ObjectId | null) =>
  account ? `account:${account.toHexString()}` : vehicleKey;

/** Owners and descriptive facts of a registered vehicle and its profile. */
export const loadVehicleFacts = async (vehicleKey: string) => {
  const [Vehicle, Profile] = await Promise.all([
    VehicleModel.findOne(registeredVehicleFilter(vehicleKey.slice(8))),
    VehicleProfileModel.findOne({ key: vehicleKey }),
  ]);

  return {
    owners: [Vehicle?.account, Profile?.account]
      .filter((owner): owner is ObjectId => !!owner)
      .map(String),
    vehicle: {
      make: (Vehicle?.make ?? Profile?.make ?? null) as string | null,
      model: (Vehicle?.model ?? Profile?.model ?? null) as string | null,
      year: (Vehicle?.year ?? Profile?.year ?? null) as number | null,
      vin: (Vehicle?.vin ?? Profile?.vin ?? null) as string | null,
      specs: (Vehicle?.specs ?? null) as Record<string, unknown> | null,
    },
  };
};

/** Rebuild access for a stored request (runner, stale recovery). */
export const accessForStored = async (
  vehicleKey: string,
  account?: ObjectId | null,
): Promise<AssistantAccess> => ({
  vehicleKey,
  ...(account ? { account } : {}),
  ownerKey: ownerKeyFor(vehicleKey, account),
  vehicle: (await loadVehicleFacts(vehicleKey)).vehicle,
});

/**
 * Filter that isolates one owner's assistant data on one vehicle. Anonymous
 * callers only see documents without an account, so data created by a
 * signed-in user can never be read without that user's token.
 */
export const ownerScope = (access: AssistantAccess): Record<string, any> => ({
  vehicleKey: access.vehicleKey,
  // `null` matches documents without an account (Mongo semantics).
  account: access.account ?? null,
});

/** Fields stamped on every stored assistant document. */
export const ownerFields = (access: AssistantAccess) => ({
  vehicleKey: access.vehicleKey,
  ...(access.account ? { account: access.account } : {}),
});

/* -------------------------------------------------------------------------- */
/* Quotas (§18.1)                                                             */
/* -------------------------------------------------------------------------- */

const rateLimited = (
  retryAfterSeconds: number,
  language: AssistantLanguage,
): never => {
  throw fail(429, "RATE_LIMITED", assistantText("RATE_LIMITED", language))
    .header("Retry-After", String(Math.max(1, Math.ceil(retryAfterSeconds))));
};

/** Seconds until the oldest request inside the window leaves it. */
const retryAfter = async (
  filter: Record<string, unknown>,
  windowMs: number,
) => {
  const Oldest = await AssistantRequestModel.findOne(filter).sort({
    createdAt: 1,
  });

  if (!Oldest) return 60;

  return (new Date(Oldest.createdAt).getTime() + windowMs - Date.now()) / 1000;
};

/** Messages and regenerations per user and per vehicle. */
export const assertMessageQuota = async (
  access: AssistantAccess,
  language: AssistantLanguage,
) => {
  const Limits = assistantConfig().limits;
  const Now = Date.now();

  const Checks: Array<[Record<string, unknown>, number, number]> = [
    [
      {
        ownerKey: access.ownerKey,
        createdAt: { $gte: new Date(Now - 10 * MinuteMs) },
      },
      Limits.userMessagesPer10Min,
      10 * MinuteMs,
    ],
    [
      { ownerKey: access.ownerKey, createdAt: { $gte: new Date(Now - DayMs) } },
      Limits.userMessagesPerDay,
      DayMs,
    ],
    [
      {
        vehicleKey: access.vehicleKey,
        createdAt: { $gte: new Date(Now - 10 * MinuteMs) },
      },
      Limits.vehicleMessagesPer10Min,
      10 * MinuteMs,
    ],
  ];

  for (const [Filter, Limit, WindowMs] of Checks) {
    if (await AssistantRequestModel.countDocuments(Filter) >= Limit) {
      rateLimited(await retryAfter(Filter, WindowMs), language);
    }
  }
};

/** Conversation creations per user per day. */
export const assertConversationQuota = async (
  access: AssistantAccess,
  language: AssistantLanguage,
) => {
  const Count = await AssistantConversationModel.countDocuments({
    ...ownerScope(access),
    createdAt: { $gte: new Date(Date.now() - DayMs) },
  });

  if (Count >= assistantConfig().limits.conversationsPerDay) {
    rateLimited(60 * 60, language);
  }
};

/** Reads (A2, A3, A6, A12, A13, A15) per user per minute. */
export const assertReadQuota = async (
  access: AssistantAccess,
  language: AssistantLanguage = "ar",
) => {
  const Window = Math.floor(Date.now() / MinuteMs);
  const Count = await Store.incr(
    `assistant:reads:${access.ownerKey}:${Window}`,
    { expiresInMs: 2 * MinuteMs },
  );

  if (Count > assistantConfig().limits.readsPerMinute) {
    rateLimited((Window + 1) * MinuteMs / 1000 - Date.now() / 1000, language);
  }
};

// deno-lint-ignore-file no-explicit-any
/**
 * Limits (AUTHENTICATION_AND_FLEET_MANAGEMENT §3.10, §7.3, §9).
 *
 * Attempts (passwords, codes, emails) are counted in MongoDB, because a
 * restart that forgets them helps whoever is guessing. Ordinary traffic uses
 * the shared Store. Keys are HMACs: no email, username or IP is stored.
 */
import { Env } from "@Core/common/env.ts";
import { Store } from "@Core/common/store.ts";
import { RateCounterModel } from "@Models/account.ts";
import { isDuplicateKeyError } from "@Helpers/health.ts";
import { problem } from "@Helpers/envelope.ts";
import { hmacHex } from "@Helpers/server-keys.ts";

export interface Limit {
  /** Names what is counted, e.g. `login:user`. */
  name: string;
  /** Who: account id, email, username or IP. Stored as an HMAC. */
  who: string;
  max: number;
  windowSeconds: number;
}

const windowOf = async (limit: Limit) => {
  const Window = Math.floor(Date.now() / 1000 / limit.windowSeconds);
  const Who = (await hmacHex("lookup", `${limit.name}|${limit.who}`))
    .slice(0, 40);
  const EndsAt = (Window + 1) * limit.windowSeconds * 1000;
  return {
    key: `${limit.name}:${Who}:${Window}`,
    endsAt: EndsAt,
    retryAfter: Math.ceil((EndsAt - Date.now()) / 1000),
  };
};

const increment = async (key: string, endsAt: number, by: number) => {
  for (let Attempt = 0;; Attempt++) {
    try {
      const Counter = await RateCounterModel.collection.findOneAndUpdate(
        { key },
        {
          $inc: { count: by },
          $setOnInsert: {
            expiresAt: new Date(endsAt + 60_000),
            createdAt: new Date(),
          },
        } as any,
        { upsert: true, returnDocument: "after" },
      );
      return (Counter as any)?.count as number;
    } catch (error) {
      if (!isDuplicateKeyError(error) || Attempt) throw error;
    }
  }
};

/**
 * Reads a counter without counting an attempt. Refused attempts are counted
 * too, so the stored count may pass `max`: `used` is capped at it.
 */
export const readAttempts = async (limit: Limit) => {
  const Window = await windowOf(limit);
  const Counter: any = await RateCounterModel.collection.findOne(
    { key: Window.key } as any,
    { projection: { count: 1 } },
  );
  const Max = Math.max(0, limit.max);
  const Used = Math.min(Math.max(Number(Counter?.count) || 0, 0), Max);
  return {
    limit: Max,
    used: Used,
    remaining: Max - Used,
    resetsAt: new Date(Window.endsAt).toISOString(),
  };
};

/** Counts one attempt. `allowed` is false from attempt `max + 1` on. */
export const countAttempt = async (limit: Limit) => {
  const Window = await windowOf(limit);
  const Count = await increment(Window.key, Window.endsAt, 1);
  return { allowed: Count <= limit.max, retryAfter: Window.retryAfter };
};

/** Takes an attempt back, for example after a correct password. */
export const refundAttempt = async (limit: Limit) => {
  const Window = await windowOf(limit);
  await increment(Window.key, Window.endsAt, -1);
};

export const enforce = async (...limits: Limit[]) => {
  for (const Item of limits) {
    const { allowed, retryAfter } = await countAttempt(Item);
    if (!allowed) throw problem(429, "RATE_LIMITED", { retryAfter });
  }
};

/** Traffic classes of §3.10, counted in the shared Store. */
const Classes = { read: 120, write: 30, admin: 20, telemetry: 20 } as const;
export type TrafficClass = keyof typeof Classes;

export const enforceTraffic = async (kind: TrafficClass, who: string) => {
  const Minute = Math.floor(Date.now() / 60_000);
  const Count = await Store.incr(`traffic:${kind}:${who}:${Minute}`, {
    expiresInMs: 120_000,
  });
  if (Count > Classes[kind]) {
    throw problem(429, "RATE_LIMITED", {
      retryAfter: (Minute + 1) * 60 - Date.now() / 1000,
    });
  }
};

/**
 * The client's address. Behind a proxy the socket is the proxy, so the
 * address is read from `X-Forwarded-For`, counting `TRUSTED_PROXY_HOPS`
 * entries from the right: everything further left is written by the client.
 */
export const clientIp = (ctx: any): string => {
  const Request = ctx?.router?.request ?? ctx?.request;
  const Hops = Number(Env.getAll().TRUSTED_PROXY_HOPS ?? "1");
  const Chain = (Request?.headers?.get("x-forwarded-for") ?? "")
    .split(",").map((part: string) => part.trim()).filter(Boolean);

  if (Number.isInteger(Hops) && Hops > 0 && Chain.length) {
    return Chain[Math.max(0, Chain.length - Hops)];
  }
  return Request?.ip ?? "unknown";
};

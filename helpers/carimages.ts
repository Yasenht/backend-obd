// deno-lint-ignore-file no-explicit-any
/**
 * The only code that talks to CarImagesAPI
 * (CARIMAGES_API_BACKEND_REQUIREMENTS.md §5, §9, §10, §12, §14).
 *
 * - Off unless `CARIMAGES_ENABLED` is true and a key and secret are set.
 * - Outbound requests go to carimagesapi.com and cdn.carimagesapi.com only,
 *   with a 10 s timeout and a size limit.
 * - A per-minute limit and a monthly budget are counted in MongoDB, so all
 *   server instances share them. A 429 from the provider pauses all calls.
 * - The key and secret are never logged or returned. Errors carry no
 *   provider text.
 */
import { Env } from "@Core/common/env.ts";
import { ProviderLookupModel, ProviderUsageModel } from "@Models/garage.ts";
import { countAttempt } from "@Helpers/rate-limits.ts";
import { sha256Hex } from "@Helpers/health.ts";

export const ProviderId = "carimagesapi";
const ApiHost = "carimagesapi.com";
const AllowedHosts = new Set([ApiHost, "cdn.carimagesapi.com"]);
const TimeoutMs = 10_000;
const MaxJsonBytes = 2 * 1024 * 1024;
/** §14: 30 MB per response. */
export const MaxFileBytes = 30 * 1024 * 1024;
const DayMs = 24 * 60 * 60 * 1000;

const setting = (name: string) => String(Env.getAll()[name] ?? "").trim();

/** An empty or invalid setting means the default, never 0. */
const number = (name: string, fallback: number, min: number, max: number) => {
  if (!setting(name)) return fallback;
  const Value = Number(setting(name));
  return Number.isFinite(Value) && Value >= min && Value <= max
    ? Value
    : fallback;
};

export const carimagesConfig = () => {
  const Base = setting("CARIMAGES_API_BASE_URL") || `https://${ApiHost}`;
  let BaseUrl: URL | null = null;
  try {
    BaseUrl = new URL(Base);
  } catch {
    BaseUrl = null;
  }
  const CacheUntil = setting("CARIMAGES_CACHE_UNTIL");
  const CacheDate = CacheUntil ? new Date(CacheUntil) : null;
  return {
    enabled: ["1", "true"].includes(setting("CARIMAGES_ENABLED").toLowerCase()),
    key: setting("CARIMAGES_API_KEY"),
    secret: setting("CARIMAGES_API_SECRET"),
    // Only the provider's own host, whatever the setting says (§9, §14).
    baseUrl: BaseUrl?.protocol === "https:" && BaseUrl.hostname === ApiHost
      ? BaseUrl.origin
      : null,
    plan: setting("CARIMAGES_PLAN") || "free",
    perMinute: number("CARIMAGES_RATE_LIMIT_PER_MINUTE", 50, 1, 1000),
    monthlyBudget: number("CARIMAGES_MONTHLY_BUDGET", 4500, 0, 10_000_000),
    urlTtlSeconds: number("CARIMAGES_SIGNED_URL_TTL_SECONDS", 900, 60, 86400),
    /** Invalid dates count as "not set": phones then keep nothing. */
    cacheUntil: CacheDate && Number.isFinite(CacheDate.getTime())
      ? CacheDate
      : null,
    storageLimitBytes: number("CARIMAGES_STORAGE_LIMIT_MB", 200, 1, 100_000) *
      1024 * 1024,
  };
};

/**
 * Why the provider cannot be used now, or null when it can. Says only
 * whether a setting is there, never its value.
 */
export const carimagesBlocked = () => {
  const Config = carimagesConfig();
  if (!Config.enabled) return "disabled";
  if (!Config.key) return "no_key";
  if (!Config.secret) return "no_secret";
  if (!Config.baseUrl) return "bad_base_url";
  return null;
};

/** Usable now: switched on, with credentials and a valid base URL. */
export const carimagesReady = () => carimagesBlocked() === null;

const log = (event: string, details: Record<string, unknown> = {}) =>
  console.warn(JSON.stringify({ event, ...details }));

/**
 * One line per provider step (verification file §6). No key, secret,
 * address or signature: the step, the status and the time only.
 */
export const logStep = (details: Record<string, unknown>) =>
  console.info(
    JSON.stringify({
      event: "garage.models.provider",
      provider: ProviderId,
      ...details,
    }),
  );

const today = () => new Date().toISOString().slice(0, 10);

/* Usage (§12) -------------------------------------------------------------- */

const recordUsage = async (endpoint: string, status: number) => {
  const Now = new Date();
  await ProviderUsageModel.collection.updateOne(
    { provider: ProviderId, day: today(), endpoint },
    {
      $inc: {
        requests: 1,
        errors429: status === 429 ? 1 : 0,
        errors4xx: status >= 400 && status < 500 && status !== 429 ? 1 : 0,
        errors5xx: status >= 500 || status === 0 ? 1 : 0,
      },
      $set: { updatedAt: Now },
      $setOnInsert: { createdAt: Now },
    } as any,
    { upsert: true },
  ).catch(() => {});
};

/** REST requests this calendar month. File downloads do not count. */
export const requestsThisMonth = async () => {
  const Rows: any[] = await ProviderUsageModel.collection.aggregate([
    {
      $match: {
        provider: ProviderId,
        day: { $regex: `^${today().slice(0, 7)}` },
        endpoint: { $ne: "file" },
      },
    },
    { $group: { _id: null, requests: { $sum: "$requests" } } },
  ]).toArray();
  return Rows[0]?.requests ?? 0;
};

/* Pause after a 429 (§10) -------------------------------------------------- */

const PauseKey = "pause";

const pausedUntil = async () => {
  const Row: any = await ProviderLookupModel.collection.findOne({
    provider: ProviderId,
    queryHash: PauseKey,
  });
  const Until = Row?.result?.until ? new Date(Row.result.until) : null;
  return Until && Until.getTime() > Date.now() ? Until : null;
};

const pause = async (seconds: number) => {
  const Until = new Date(Date.now() + seconds * 1000);
  await ProviderLookupModel.collection.updateOne(
    { provider: ProviderId, queryHash: PauseKey },
    {
      $set: {
        result: { until: Until.toISOString() },
        fetchedAt: new Date(),
        expiresAt: new Date(Until.getTime() + DayMs),
        updatedAt: new Date(),
      },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true },
  );
  log("carimages.paused", { seconds });
};

/* Requests ------------------------------------------------------------------ */

const readLimited = async (answer: Response, limit: number) => {
  const Declared = Number(answer.headers.get("content-length") ?? "");
  if (Number.isFinite(Declared) && Declared > limit) {
    await answer.body?.cancel();
    return null;
  }
  const Reader = answer.body?.getReader();
  if (!Reader) return new Uint8Array();
  const Parts: Uint8Array[] = [];
  let Size = 0;
  for (;;) {
    const { done, value } = await Reader.read();
    if (done) break;
    Size += value.byteLength;
    if (Size > limit) {
      await Reader.cancel();
      return null;
    }
    Parts.push(value);
  }
  const Bytes = new Uint8Array(Size);
  let Offset = 0;
  for (const Part of Parts) {
    Bytes.set(Part, Offset);
    Offset += Part.byteLength;
  }
  return Bytes;
};

let BudgetWarned = "";

/**
 * Why a REST call may not be made now, or null when it may; counts it
 * against the minute.
 */
const callBlocked = async () => {
  const Config = carimagesConfig();
  if (await pausedUntil()) return "paused";

  const Used = await requestsThisMonth();
  if (Used >= Config.monthlyBudget) {
    log("carimages.budget_reached", { used: Used });
    return "budget";
  }
  const Month = today().slice(0, 7);
  if (Used >= Config.monthlyBudget * 0.8 && BudgetWarned !== Month) {
    BudgetWarned = Month;
    log("carimages.budget_warning", {
      used: Used,
      budget: Config.monthlyBudget,
    });
  }

  const Minute = await countAttempt({
    name: "carimages:minute",
    who: "server",
    max: Config.perMinute,
    windowSeconds: 60,
  });
  return Minute.allowed ? null : "minute";
};

export interface ProviderAnswer {
  status: number;
  json: any;
}

const InFlight = new Map<string, Promise<ProviderAnswer | null>>();

/**
 * One REST call. Null when the provider may not or could not be asked;
 * the caller then serves cached data or nothing (§11).
 */
export const callProvider = (
  endpoint: string,
  path: string,
  options: { secretInQuery?: boolean } = {},
): Promise<ProviderAnswer | null> => {
  const Key = `${endpoint}|${path}`;
  const Running = InFlight.get(Key);
  if (Running) return Running;

  const Work = (async () => {
    const Blocked = carimagesBlocked() ?? await callBlocked();
    if (Blocked) {
      logStep({ step: endpoint, skipped: Blocked });
      return null;
    }
    const Config = carimagesConfig();
    const Url = new URL(path, Config.baseUrl!);
    Url.searchParams.set("api_key", Config.key);
    // The 3D endpoint lists the secret as a parameter (§5).
    if (options.secretInQuery) {
      Url.searchParams.set("api_secret", Config.secret);
    }

    let Status = 0;
    const Started = Date.now();
    try {
      const Answer = await fetch(Url, {
        headers: { Accept: "application/json", "X-Api-Secret": Config.secret },
        redirect: "error",
        signal: AbortSignal.timeout(TimeoutMs),
      });
      Status = Answer.status;
      const Bytes = await readLimited(Answer, MaxJsonBytes);
      await recordUsage(endpoint, Status);
      logStep({
        step: endpoint,
        status: Status,
        ms: Date.now() - Started,
        cached: false,
      });

      if (Status === 429) {
        const After = Number(Answer.headers.get("retry-after"));
        await pause(Number.isFinite(After) && After > 0 ? After : 60);
        return null;
      }
      if (Status === 401 || Status === 403) {
        // The owner must look: wrong key, wrong secret or plan (§11).
        console.error(
          JSON.stringify({ event: "carimages.auth_failed", status: Status }),
        );
        return null;
      }
      if (Status >= 500) {
        log("carimages.failed", { endpoint, status: Status });
        return null;
      }
      let Json: any = null;
      try {
        Json = Bytes ? JSON.parse(new TextDecoder().decode(Bytes)) : null;
      } catch {
        Json = null;
      }
      return { status: Status, json: Json };
    } catch (error) {
      if (!Status) {
        await recordUsage(endpoint, 0);
        logStep({ step: endpoint, status: 0, ms: Date.now() - Started });
      }
      log("carimages.failed", {
        endpoint,
        error: (error as Error)?.name === "TimeoutError"
          ? "timeout"
          : "network",
      });
      return null;
    }
  })().finally(() => InFlight.delete(Key));
  InFlight.set(Key, Work);
  return Work;
};

/** A REST answer kept in MongoDB for `ttlMs` (§10). Misses are not kept. */
export const cachedCall = async (
  endpoint: string,
  path: string,
  ttlMs = 7 * DayMs,
) => {
  const Hash = await sha256Hex(`${endpoint}|${path}`);
  const Cached: any = await ProviderLookupModel.collection.findOne({
    provider: ProviderId,
    queryHash: Hash,
    expiresAt: { $gt: new Date() },
  });
  if (Cached) {
    logStep({ step: endpoint, status: Cached.result?.status, cached: true });
    return Cached.result as ProviderAnswer;
  }

  const Answer = await callProvider(endpoint, path);
  if (Answer && (Answer.status === 200 || Answer.status === 404)) {
    const Now = new Date();
    await ProviderLookupModel.collection.updateOne(
      { provider: ProviderId, queryHash: Hash },
      {
        $set: {
          result: Answer,
          fetchedAt: Now,
          expiresAt: new Date(Now.getTime() + ttlMs),
          updatedAt: Now,
        },
        $setOnInsert: { createdAt: Now },
      },
      { upsert: true },
    );
  }
  return Answer;
};

/**
 * Downloads a model file. HTTPS on the provider's hosts only, including
 * every redirect, and at most `MaxFileBytes`.
 *
 * The 3D reply links the file on the API host itself (`model.glb`, seen
 * 2026-12-21). That host wants the key and the secret, as for a REST call,
 * then redirects to a signed CDN link, which gets neither. That first hop
 * counts against the monthly budget (`file_link`); the CDN download does not.
 */
export const downloadFile = async (raw: string) => {
  let Url: URL;
  try {
    Url = new URL(raw);
  } catch {
    return null;
  }
  for (let Hop = 0; Hop < 4; Hop++) {
    if (Url.protocol !== "https:" || !AllowedHosts.has(Url.hostname)) {
      // The host only: the path and query may carry a signature.
      log("carimages.download_refused", {
        hop: Hop,
        protocol: Url.protocol,
        host: Url.hostname,
      });
      return null;
    }
    const OnApi = Url.hostname === ApiHost;
    const Step = OnApi ? "file_link" : "file";
    const Target = new URL(Url);
    const Headers: Record<string, string> = {};
    if (OnApi) {
      const Config = carimagesConfig();
      if (!Target.searchParams.has("api_key")) {
        Target.searchParams.set("api_key", Config.key);
      }
      Headers["X-Api-Secret"] = Config.secret;
    }
    let Answer: Response;
    const Started = Date.now();
    try {
      Answer = await fetch(Target, {
        headers: Headers,
        redirect: "manual",
        signal: AbortSignal.timeout(TimeoutMs),
      });
    } catch {
      await recordUsage(Step, 0);
      logStep({ step: Step, status: 0, ms: Date.now() - Started });
      return null;
    }
    logStep({
      step: Step,
      status: Answer.status,
      ms: Date.now() - Started,
      cached: false,
    });
    if (Answer.status >= 300 && Answer.status < 400) {
      await Answer.body?.cancel();
      if (OnApi) await recordUsage(Step, Answer.status);
      const Next = Answer.headers.get("location");
      if (!Next) return null;
      // Resolved against the link without the key, so the key never travels.
      Url = new URL(Next, Url);
      continue;
    }
    await recordUsage(Step, Answer.status);
    if (Answer.status !== 200) {
      await Answer.body?.cancel();
      return null;
    }
    return await readLimited(Answer, MaxFileBytes);
  }
  return null;
};

/** Every https address on the provider's hosts found anywhere in a value. */
export const providerUrlsIn = (value: unknown, found = new Set<string>()) => {
  if (typeof value === "string") {
    try {
      const Url = new URL(value);
      if (Url.protocol === "https:" && AllowedHosts.has(Url.hostname)) {
        found.add(Url.href);
      }
    } catch {
      // Not an address.
    }
  } else if (Array.isArray(value)) {
    value.forEach((item) => providerUrlsIn(item, found));
  } else if (value && typeof value === "object") {
    Object.values(value).forEach((item) => providerUrlsIn(item, found));
  }
  return found;
};

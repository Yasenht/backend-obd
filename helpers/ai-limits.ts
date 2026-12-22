// deno-lint-ignore-file no-explicit-any
/**
 * Daily limits that keep the cost of the AI provider bounded. Both are counted
 * in MongoDB, so a restart or a second server does not reset them. A day is a
 * UTC day. The assistant's messages keep their own per-user limits
 * (assistant-access.ts) and share the server-wide ceiling.
 */
import { numberEnv } from "@Helpers/assistant-config.ts";
import { fail, getAccountId } from "@Helpers/health.ts";
import { clientIp, countAttempt } from "@Helpers/rate-limits.ts";

const DaySeconds = 24 * 60 * 60;

/** Read lazily so tests and `.env` reloads take effect. 0 stops the use. */
export const aiLimits = () => ({
  userAnalysesPerDay: numberEnv("AI_USER_ANALYSES_PER_DAY", 40),
  serverCallsPerDay: numberEnv("AI_SERVER_CALLS_PER_DAY", 1500),
});

/** One analysis that needs the model. Stored results are not counted. */
export const assertAnalysisQuota = async (ctx: any) => {
  const { allowed, retryAfter } = await countAttempt({
    name: "ai:user-day",
    who: getAccountId(ctx)?.toHexString() ?? `ip:${clientIp(ctx)}`,
    max: aiLimits().userAnalysesPerDay,
    windowSeconds: DaySeconds,
  });

  if (!allowed) {
    throw fail(
      429,
      "RATE_LIMITED",
      "بلغت الحد اليومي لتحليلات الذكاء الاصطناعي. حاول غداً.",
    ).header("Retry-After", String(retryAfter));
  }
};

/**
 * Server-wide ceiling. Called right before every request to the provider;
 * false means the request must not be sent.
 */
export const takeModelCall = async () => {
  const Max = aiLimits().serverCallsPerDay;
  const { allowed } = await countAttempt({
    name: "ai:server-day",
    who: "server",
    max: Max,
    windowSeconds: DaySeconds,
  });

  if (!allowed) {
    console.warn(JSON.stringify({ event: "ai.daily_limit", limit: Max }));
  }
  return allowed;
};

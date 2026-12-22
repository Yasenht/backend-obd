// deno-lint-ignore-file no-explicit-any
/**
 * Daily limits that keep the cost of the AI provider bounded. Both are counted
 * in MongoDB, so a restart or a second server does not reset them. A day is a
 * UTC day. The assistant's messages keep their own per-user limits
 * (assistant-access.ts) and share the server-wide ceiling.
 *
 * Each limit is defined once (`analysisLimit`, `serverLimit`) and used both to
 * enforce it and to show it (`aiUsage`, TASK-008), so the two cannot differ.
 */
import { ObjectId } from "mongo";
import { Env } from "@Core/common/env.ts";
import { numberEnv } from "@Helpers/assistant-config.ts";
import { assistantDailyUsage } from "@Helpers/assistant-access.ts";
import { fail, getAccountId } from "@Helpers/health.ts";
import {
  clientIp,
  countAttempt,
  type Limit,
  readAttempts,
} from "@Helpers/rate-limits.ts";

const DaySeconds = 24 * 60 * 60;

/** Read lazily so tests and `.env` reloads take effect. 0 stops the use. */
export const aiLimits = () => ({
  userAnalysesPerDay: numberEnv("AI_USER_ANALYSES_PER_DAY", 40),
  serverCallsPerDay: numberEnv("AI_SERVER_CALLS_PER_DAY", 1500),
});

/** One person's analyses; `who` is the account id as hex text. */
const analysisLimit = (who: string): Limit => ({
  name: "ai:user-day",
  who,
  max: aiLimits().userAnalysesPerDay,
  windowSeconds: DaySeconds,
});

/** Every request to the provider, for the whole server. */
const serverLimit = (): Limit => ({
  name: "ai:server-day",
  who: "server",
  max: aiLimits().serverCallsPerDay,
  windowSeconds: DaySeconds,
});

/** One analysis that needs the model. Stored results are not counted. */
export const assertAnalysisQuota = async (ctx: any) => {
  const { allowed, retryAfter } = await countAttempt(
    analysisLimit(
      getAccountId(ctx)?.toHexString() ?? `ip:${clientIp(ctx)}`,
    ),
  );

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
  const Limit = serverLimit();
  const { allowed } = await countAttempt(Limit);

  if (!allowed) {
    console.warn(JSON.stringify({ event: "ai.daily_limit", limit: Limit.max }));
  }
  return allowed;
};

/**
 * One person's AI use today (TASK-008). Reads only: nothing is counted or
 * stored. The server ceiling and its count are never returned, only whether
 * AI can be used now (owner decision: also false without a provider key).
 */
export const aiUsage = async (accountId: ObjectId) => {
  const [Analyses, Assistant, Server] = await Promise.all([
    readAttempts(analysisLimit(accountId.toHexString())),
    assistantDailyUsage(accountId),
    readAttempts(serverLimit()),
  ]);
  const Configured = !!String(Env.getAll().GEMINI_API_KEY ?? "").trim();

  return {
    analyses: Analyses,
    assistant: Assistant.assistant,
    fleetAssistant: {
      ...Assistant.fleetAssistant,
      // Fleet messages count towards both limits.
      remaining: Math.min(
        Assistant.fleetAssistant.remaining,
        Assistant.assistant.remaining,
      ),
    },
    available: Configured && Server.remaining > 0,
  };
};

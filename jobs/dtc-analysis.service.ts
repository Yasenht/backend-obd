// deno-lint-ignore-file no-explicit-any
/**
 * AI_DIAGNOSTICS_AND_ASSISTANT_BACKEND_REQUIREMENTS.md §7, §8, §10, §11 —
 * runs a DTC analysis with prompt set v2: groups of at most 8 observations,
 * at most 3 calls at once, one repair, a split on MAX_TOKENS, one re-run for
 * missing observations, a total deadline, a cache and in-flight sharing.
 *
 * The model and the cache are injected so that the whole flow can be tested
 * without Gemini or MongoDB.
 */
import { hashBody } from "@Helpers/health-api.ts";
import { normalizeVehicleKey } from "@Helpers/health.ts";
import { DtcAnalysisCacheModel } from "@Models/analyze-dtc.ts";
import {
  buildDtcContents,
  buildDtcSystemInstruction,
  type DtcContent,
  dtcMaxOutputTokens,
  DtcPromptVersion,
  repairContents,
} from "@Helpers/dtc-prompts.ts";
import {
  type DtcAnalysisRequest,
  dtcCacheInput,
  dtcLengthViolations,
  type DtcObservation,
  failedFault,
  groupObservations,
  parseDtcOutput,
  validateDtcFaults,
  validateRelatedFaults,
} from "@Helpers/dtc-output.ts";

export const DtcCacheTtlMs = 24 * 60 * 60 * 1000;
export const DtcManualLookupTtlMs = 30 * 24 * 60 * 60 * 1000;

/** §8.2: at most 3 groups at once. */
const ConcurrentCalls = 3;

/** The app gives up after 90 s (§8.2); answer before it does. */
export const DtcAnalysisDeadlineMs = 85_000;

export type DtcModel = (call: {
  systemInstruction: string;
  contents: DtcContent[];
  maxOutputTokens: number;
  signal: AbortSignal;
}) => Promise<{ text: string; finishReason?: string }>;

export interface DtcCacheStore {
  get(key: string): Promise<Record<string, any> | null>;
  set(
    key: string,
    entry: {
      data: Record<string, any>;
      vehicleId: string | null;
      codes: string[];
      ttlMs: number;
    },
  ): Promise<void>;
}

export type DtcAnalysisResult =
  | { ok: true; data: Record<string, any> }
  | { ok: false; status: 503 | 504; code: string; message: string };

type FailureKind = "unavailable" | "timeout" | "invalid" | "declined";

const Text = {
  invalidCode: { ar: "رمز العطل غير صالح", en: "Invalid fault code" },
  failedTitle: {
    ar: "تعذر تحليل رموز الأعطال",
    en: "The fault codes could not be analysed",
  },
  foundTitle: { ar: "تم اكتشاف أعطال", en: "Faults detected" },
  unavailable: {
    ar: "خدمة التحليل غير متاحة مؤقتاً. حاول مرة أخرى بعد قليل.",
    en: "The analysis service is temporarily unavailable. Try again shortly.",
  },
  timeout: {
    ar: "استغرق التحليل وقتاً أطول من المسموح. حاول مرة أخرى.",
    en: "The analysis took too long. Try again.",
  },
};

const describe = (analysed: number, total: number, language: "ar" | "en") => {
  const Failed = total - analysed;

  if (language === "en") {
    return Failed
      ? `${analysed} of ${total} fault codes analysed; ${Failed} could not be analysed.`
      : `${total} fault codes analysed.`;
  }

  return Failed
    ? `تم تحليل ${analysed} من ${total} رمز عطل؛ تعذر تحليل ${Failed}.`
    : `تم تحليل ${total} رمز عطل في السيارة.`;
};

const SeverityRank: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

/** Run `task` over `items` with at most `limit` running at once. */
const mapLimit = async <T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>,
) => {
  let Next = 0;
  const worker = async () => {
    while (Next < items.length) await task(items[Next++]);
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
};

const runAnalysis = async (
  request: DtcAnalysisRequest,
  model: DtcModel,
  deadlineMs: number,
): Promise<{ result: DtcAnalysisResult; cacheable: boolean }> => {
  const Deadline = new AbortController();
  const Timer = setTimeout(() => Deadline.abort(), deadlineMs);

  const Outcome = new Map<string, Record<string, any>>();
  const Failures = new Map<string, FailureKind>();
  const Related: unknown[] = [];
  let Headline: { title: string; description: string; rank: number } | null =
    null;

  const kindOf = (error: unknown): FailureKind =>
    Deadline.signal.aborted || (error as Error)?.name === "AbortError" ||
      (error as Error)?.message === "AI_TIMEOUT"
      ? "timeout"
      : "unavailable";

  const fail = (group: DtcObservation[], kind: FailureKind) => {
    for (const Observation of group) {
      if (!Outcome.has(Observation.observationId)) {
        Failures.set(Observation.observationId, kind);
      }
    }
  };

  const call = (
    systemInstruction: string,
    contents: DtcContent[],
    size: number,
  ) => {
    if (Deadline.signal.aborted) throw new Error("AI_TIMEOUT");
    return model({
      systemInstruction,
      contents,
      maxOutputTokens: dtcMaxOutputTokens(size),
      signal: Deadline.signal,
    });
  };

  const analyzeGroup = async (
    group: DtcObservation[],
    allowRerun: boolean,
  ): Promise<void> => {
    const System = buildDtcSystemInstruction(request, group);
    const Contents = buildDtcContents(request, group);

    let First: { text: string; finishReason?: string };
    try {
      First = await call(System, Contents, group.length);
    } catch (error) {
      return fail(group, kindOf(error));
    }

    // V2: never return a cut-off answer; split the batch instead.
    if (First.finishReason === "MAX_TOKENS") {
      if (group.length === 1) return fail(group, "invalid");
      const Half = Math.ceil(group.length / 2);
      await Promise.all([
        analyzeGroup(group.slice(0, Half), allowRerun),
        analyzeGroup(group.slice(Half), allowRerun),
      ]);
      return;
    }

    let { output, errors } = parseDtcOutput(First.text);
    const TooLong = output ? dtcLengthViolations(output) : [];

    // V1 / V12: one repair. A merely long answer is kept if the repair fails.
    if (!output || TooLong.length) {
      try {
        const Repaired = await call(
          System,
          repairContents(Contents, First.text, output ? TooLong : errors),
          group.length,
        );
        const Parsed = Repaired.finishReason === "MAX_TOKENS"
          ? null
          : parseDtcOutput(Repaired.text).output;
        if (Parsed) output = Parsed;
      } catch (error) {
        if (!output) return fail(group, kindOf(error));
      }
      if (!output) return fail(group, "invalid");
    }

    const { done, missing, declined } = validateDtcFaults(
      request,
      group,
      output,
    );

    for (const [Id, Fault] of done) Outcome.set(Id, Fault);
    fail(group.filter((item) => declined.has(item.observationId)), "declined");
    Related.push(
      ...(Array.isArray(output.relatedFaults) ? output.relatedFaults : []),
    );

    const Rank = Math.max(
      0,
      ...Array.from(
        done.values(),
        (fault) => SeverityRank[fault.severity] ?? 0,
      ),
    );
    if (
      done.size && typeof output.title === "string" && output.title &&
      (!Headline || Rank > Headline.rank)
    ) {
      Headline = {
        title: output.title,
        description: typeof output.description === "string"
          ? output.description
          : "",
        rank: Rank,
      };
    }

    // V5: one re-run for the observations Gemini left out.
    const Absent = missing.filter((item) => !declined.has(item.observationId));
    if (Absent.length) {
      if (allowRerun) await analyzeGroup(Absent, false);
      else fail(Absent, "invalid");
    }
  };

  try {
    await mapLimit(
      groupObservations(request.observations),
      ConcurrentCalls,
      (group) => analyzeGroup(group, true),
    );
  } finally {
    clearTimeout(Timer);
  }

  const Language = request.language;
  const Faults = request.allCodes.flatMap((code) =>
    request.invalidCodes.includes(code)
      ? [{ code, success: false, error: Text.invalidCode[Language] }]
      : request.observations
        .filter((observation) => observation.code === code)
        .map((observation) =>
          Outcome.get(observation.observationId) ??
            failedFault(request, observation)
        )
  );

  const Analysed = Faults.filter((fault) => fault.success).length;
  const Kinds = new Set(Failures.values());

  // E2-A: the service failed for every code → 503/504, not a 200.
  if (Analysed === 0 && request.observations.length) {
    if (Kinds.has("timeout")) {
      return {
        cacheable: false,
        result: {
          ok: false,
          status: 504,
          code: "ANALYSIS_TIMEOUT",
          message: Text.timeout[Language],
        },
      };
    }
    if (Kinds.has("unavailable") || Kinds.has("invalid")) {
      return {
        cacheable: false,
        result: {
          ok: false,
          status: 503,
          code: "ANALYSIS_UNAVAILABLE",
          message: Text.unavailable[Language],
        },
      };
    }
  }

  const Failed = Faults.length - Analysed;
  const Top = Headline as { title: string; description: string } | null;

  return {
    // Failures are never cached (§10).
    cacheable: Failed === 0,
    result: {
      ok: true,
      data: {
        success: true,
        codes: request.allCodes,
        status: Analysed === 0
          ? "analysis_failed"
          : Failed
          ? "partially_analyzed"
          : "faults_found",
        title: Analysed === 0
          ? Text.failedTitle[Language]
          : Top?.title || Text.foundTitle[Language],
        description: Top?.description ||
          describe(Analysed, Faults.length, Language),
        analyzedCount: Analysed,
        failedCount: Failed,
        totalFaults: request.allCodes.length,
        ...(request.vehicleId ? { vehicleId: request.vehicleId } : {}),
        promptVersion: DtcPromptVersion,
        relatedFaults: validateRelatedFaults(request, Related),
        faults: Faults,
      },
    },
  };
};

/** E4-A: MongoDB cache; expired entries are removed by a TTL index. */
export const MongoDtcCache: DtcCacheStore = {
  get: async (key) => {
    const Entry = await DtcAnalysisCacheModel.findOne({
      key,
      expiresAt: { $gt: new Date() },
    });
    return (Entry?.response as Record<string, any>) ?? null;
  },
  set: async (key, entry) => {
    const VehicleKey = entry.vehicleId
      ? await normalizeVehicleKey(entry.vehicleId)
      : null;

    await DtcAnalysisCacheModel.updateOne(
      { key },
      {
        $set: {
          key,
          vehicleKey: VehicleKey,
          codes: entry.codes,
          promptVersion: DtcPromptVersion,
          response: JSON.parse(JSON.stringify(entry.data)),
          expiresAt: new Date(Date.now() + entry.ttlMs),
        },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true },
    );
  },
};

/** Identical requests running at the same time share one analysis (§10). */
const InFlight = new Map<
  string,
  Promise<{ result: DtcAnalysisResult; cacheable: boolean }>
>();

/** The request's own vehicleId always wins over a cached or shared one (V6). */
const withVehicle = (
  result: DtcAnalysisResult,
  request: DtcAnalysisRequest,
): DtcAnalysisResult => {
  if (!result.ok) return result;
  const { vehicleId: _cached, ...Data } = result.data;
  return {
    ok: true,
    data: request.vehicleId ? { ...Data, vehicleId: request.vehicleId } : Data,
  };
};

export const analyzeDtcRequest = async (
  request: DtcAnalysisRequest,
  deps: {
    model: DtcModel;
    modelName: string;
    cache?: DtcCacheStore;
    deadlineMs?: number;
    /** Runs before the model is needed; throws to refuse the request. */
    admit?: () => Promise<void>;
  },
): Promise<DtcAnalysisResult> => {
  const CacheInput = dtcCacheInput(request, {
    promptVersion: DtcPromptVersion,
    model: deps.modelName,
  });
  const Key = CacheInput ? await hashBody(CacheInput.input) : null;

  if (Key && deps.cache) {
    try {
      const Cached = await deps.cache.get(Key);
      if (Cached) return withVehicle({ ok: true, data: Cached }, request);
    } catch (error) {
      console.warn("DTC analysis cache read failed:", (error as Error).message);
    }
  }

  await deps.admit?.();

  const Shared = Key ? InFlight.get(Key) : undefined;
  if (Shared) return withVehicle((await Shared).result, request);

  const Running = runAnalysis(
    request,
    deps.model,
    deps.deadlineMs ?? DtcAnalysisDeadlineMs,
  );
  if (Key) InFlight.set(Key, Running);

  try {
    const { result, cacheable } = await Running;

    if (Key && deps.cache && cacheable && result.ok) {
      await deps.cache.set(Key, {
        data: result.data,
        vehicleId: CacheInput!.manualLookup ? null : request.vehicleId ?? null,
        codes: request.codes,
        ttlMs: CacheInput!.manualLookup ? DtcManualLookupTtlMs : DtcCacheTtlMs,
      }).catch((error) =>
        console.warn(
          "DTC analysis cache write failed:",
          (error as Error).message,
        )
      );
    }

    return result;
  } finally {
    if (Key) InFlight.delete(Key);
  }
};

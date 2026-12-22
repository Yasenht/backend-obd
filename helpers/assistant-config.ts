/**
 * AI Vehicle Assistant configuration, text hygiene and user-facing messages
 * (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md §10, §11, §17, §18).
 *
 * Every limit is configurable through the environment; the defaults are the
 * values suggested by the specification.
 */
import { Env } from "@Core/common/env.ts";

export type AssistantLanguage = "ar" | "en";

export const numberEnv = (name: string, fallback: number) => {
  const Raw = Env.getAll()[name];
  const Value = Raw === undefined || Raw === "" ? NaN : Number(Raw);
  return Number.isFinite(Value) && Value >= 0 ? Value : fallback;
};

const boolEnv = (name: string, fallback: boolean) => {
  const Raw = Env.getAll()[name]?.trim().toLowerCase();
  if (!Raw) return fallback;
  return ["1", "true", "yes", "on"].includes(Raw);
};

/** Read lazily so tests and `.env` reloads take effect. */
export const assistantConfig = () => ({
  /** §3 R-AUTH-1: reject anonymous calls (enable once the app has login). */
  requireAuth: boolEnv("ASSISTANT_REQUIRE_AUTH", false),
  model: Env.getAll().GEMINI_ASSISTANT_MODEL ||
    Env.getAll().GEMINI_MODEL || "gemini-3.5-flash-lite",
  temperature: numberEnv("ASSISTANT_TEMPERATURE", 0.3),
  /** AI_DIAGNOSTICS_AND_ASSISTANT_BACKEND_REQUIREMENTS.md §8.2. */
  topP: 0.9,
  maxOutputTokens: numberEnv("ASSISTANT_MAX_OUTPUT_TOKENS", 2048),
  /** Ceiling for `responseMode: "detailed"` (§8.2). */
  maxOutputTokensDetailed: numberEnv(
    "ASSISTANT_MAX_OUTPUT_TOKENS_DETAILED",
    4096,
  ),
  maxInputTokens: numberEnv("ASSISTANT_MAX_INPUT_TOKENS", 12_000),
  modelTimeoutMs: numberEnv("ASSISTANT_MODEL_TIMEOUT_MS", 90_000),
  /** A7 waits this long before answering 202 (§7 A7 timeout guidance). */
  syncWaitMs: numberEnv("ASSISTANT_SYNC_WAIT_MS", 45_000),
  heartbeatMs: numberEnv("ASSISTANT_HEARTBEAT_MS", 15_000),
  /** A running request not updated for this long is considered lost. */
  staleRequestMs: numberEnv("ASSISTANT_STALE_REQUEST_MS", 4 * 60_000),
  recentTurns: numberEnv("ASSISTANT_RECENT_TURNS", 8),
  summarizeAfterTurns: numberEnv("ASSISTANT_SUMMARIZE_AFTER_TURNS", 12),
  retentionDays: numberEnv("ASSISTANT_REQUEST_RETENTION_DAYS", 7),
  cacheTtlMs: numberEnv("ASSISTANT_CACHE_TTL_MS", 10 * 60_000),
  limits: {
    userMessagesPer10Min: numberEnv("ASSISTANT_USER_MESSAGES_PER_10MIN", 30),
    userMessagesPerDay: numberEnv("ASSISTANT_USER_MESSAGES_PER_DAY", 200),
    vehicleMessagesPer10Min: numberEnv(
      "ASSISTANT_VEHICLE_MESSAGES_PER_10MIN",
      20,
    ),
    fleetMessagesPerDay: numberEnv("ASSISTANT_FLEET_MESSAGES_PER_DAY", 30),
    conversationsPerDay: numberEnv("ASSISTANT_CONVERSATIONS_PER_DAY", 50),
    readsPerMinute: numberEnv("ASSISTANT_READS_PER_MINUTE", 120),
  },
});

/** Bounds of the wire contract (§6). */
export const AssistantLimits = {
  messageChars: 4000,
  titleChars: 120,
  autoTitleChars: 60,
  commentChars: 1000,
  searchChars: 100,
  requestIdChars: 200,
  referenceIdChars: 200,
  maxReferences: 20,
  maxLocalRecords: 20,
  localRecordBytes: 64 * 1024,
  bodyBytes: 1024 * 1024,
  liveReadings: 20,
  contentChars: 12_000,
  sectionChars: 3000,
  maxSections: 12,
  maxSources: 20,
  maxActions: 4,
  actionLabelChars: 80,
  maxFollowUps: 5,
  maxLimitations: 12,
  maxTests: 8,
  listItemChars: 400,
  previewChars: 200,
} as const;

/**
 * AI_DIAGNOSTICS_AND_ASSISTANT_BACKEND_REQUIREMENTS.md §5.1: the app sends
 * `detailed` only when the question asks for it; missing means `concise`.
 */
export const AssistantResponseModes = ["concise", "detailed"] as const;
export type AssistantResponseMode = typeof AssistantResponseModes[number];

/**
 * §5.1 hard caps per mode, applied after the model. The prompts ask for less
 * (§6.9: sections at most 2 in concise mode); these only stop overshoots.
 */
export const ResponseModeLimits: Record<
  AssistantResponseMode,
  {
    sections: number;
    followUps: number;
    actions: number;
    limitations: number;
    tests: number;
  }
> = {
  concise: { sections: 3, followUps: 1, actions: 2, limitations: 2, tests: 2 },
  detailed: { sections: 6, followUps: 2, actions: 3, limitations: 4, tests: 4 },
};

export const DtcCodePattern = /^[PCBU][0-3][0-9A-F]{3}$/;
export const SensorKeyPattern = /^[a-z0-9_]{1,40}$/;
export const SessionIdPattern = /^[A-Za-z0-9._:@-]{1,128}$/;
/** Opaque client/server record ids: printable, no whitespace or quotes. */
// deno-lint-ignore no-control-regex -- control characters are rejected on purpose.
export const ReferenceIdPattern = /^[^\s"'<>`\\\u0000-\u001F\u007F]{1,200}$/;

/* -------------------------------------------------------------------------- */
/* Text hygiene                                                               */
/* -------------------------------------------------------------------------- */

// deno-lint-ignore no-control-regex
const ControlChars = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const BidiOverrides = /[‪-‮⁦-⁩]/g;

/**
 * Normalise untrusted user text: NFC, no control characters or bidi
 * overrides, CRLF → LF, trimmed. `singleLine` also collapses whitespace.
 */
export const cleanUserText = (
  value: string,
  options: { singleLine?: boolean } = {},
) => {
  let Text = value.normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(ControlChars, "")
    .replace(BidiOverrides, "");

  if (options.singleLine) Text = Text.replace(/\s+/g, " ");

  return Text.trim();
};

/** Cut to `max` characters without splitting a surrogate pair. */
export const truncate = (value: string, max: number, ellipsis = "…") => {
  const Chars = Array.from(value);
  if (Chars.length <= max) return value;
  return Chars.slice(0, Math.max(0, max - ellipsis.length)).join("") +
    ellipsis;
};

export const charLength = (value: string) => Array.from(value).length;

/**
 * Model output is rendered as Markdown without HTML (§12.8): remove tags,
 * control characters and script-like link targets.
 */
export const sanitizeModelText = (value: string) =>
  value.normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(ControlChars, "")
    .replace(BidiOverrides, "")
    .replace(/<\/?[a-zA-Z][^<>]*>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\]\(\s*(javascript|data|vbscript|file):[^)]*\)/gi, "]()");

/** Approximate token count (Arabic tokenises denser than English). */
export const estimateTokens = (value: string) => Math.ceil(value.length / 3);

/** VIN masked as WMI + last 4 (§19.2). */
export const maskVin = (vin: unknown) => {
  if (typeof vin !== "string" || vin.length !== 17) return null;
  return `${vin.slice(0, 3)}**********${vin.slice(-4)}`;
};

/** Mask any full VIN that appears in model output. */
export const maskVinsInText = (value: string) =>
  value.replace(
    /\b[A-HJ-NPR-Z0-9]{17}\b/g,
    (match) =>
      /\d/.test(match) && /[A-Z]/.test(match) ? maskVin(match)! : match,
  );

/* -------------------------------------------------------------------------- */
/* User-facing messages (Arabic preferred, §17)                              */
/* -------------------------------------------------------------------------- */

const Messages = {
  UNAUTHENTICATED: {
    ar: "يلزم تسجيل الدخول للوصول إلى المساعد الذكي.",
    en: "A valid sign-in is required to use the assistant.",
  },
  FORBIDDEN: {
    ar: "لا تملك صلاحية الوصول إلى هذه المركبة.",
    en: "You do not have access to this vehicle.",
  },
  VEHICLE_NOT_FOUND: {
    ar: "المركبة غير موجودة.",
    en: "Vehicle not found.",
  },
  CONVERSATION_NOT_FOUND: {
    ar: "المحادثة غير موجودة.",
    en: "Conversation not found.",
  },
  MESSAGE_NOT_FOUND: {
    ar: "الرسالة غير موجودة.",
    en: "Message not found.",
  },
  REQUEST_NOT_FOUND: {
    ar: "الطلب غير موجود.",
    en: "Request not found.",
  },
  CONVERSATION_BUSY: {
    ar: "ما زال المساعد يجيب في هذه المحادثة. انتظر حتى ينتهي ثم أعد المحاولة.",
    en:
      "The assistant is still answering in this conversation. Wait and retry.",
  },
  RATE_LIMITED: {
    ar: "طلبات كثيرة خلال فترة قصيرة. حاول مرة أخرى بعد قليل.",
    en: "Too many requests. Please try again shortly.",
  },
  IDEMPOTENCY_KEY_REUSED: {
    ar: "استُخدم معرّف الطلب نفسه مع محتوى مختلف.",
    en: "This request id was already used with a different body.",
  },
  AI_PROVIDER_UNAVAILABLE: {
    ar: "خدمة الذكاء الاصطناعي غير متاحة حالياً. حاول لاحقاً.",
    en: "The AI service is currently unavailable. Please retry later.",
  },
  AI_NOT_CONFIGURED: {
    ar: "خدمة المساعد الذكي غير مهيأة على الخادم.",
    en: "The assistant AI service is not configured on the server.",
  },
  AI_OUTPUT_INVALID: {
    ar: "تعذر التحقق من إجابة المساعد. أعد المحاولة.",
    en: "The assistant's answer failed validation. Please retry.",
  },
  TIMEOUT: {
    ar: "استغرق إعداد الإجابة وقتاً أطول من المسموح. أعد المحاولة.",
    en: "The answer took too long to prepare. Please retry.",
  },
  CANCELLED: {
    ar: "أُلغي الطلب.",
    en: "The request was cancelled.",
  },
  INTERNAL_ERROR: {
    ar: "حدث خطأ غير متوقع. أعد المحاولة.",
    en: "An unexpected error occurred. Please retry.",
  },
  CONTEXT_UNAVAILABLE: {
    ar: "تعذر قراءة بيانات المركبة حالياً. أعد المحاولة.",
    en: "Vehicle data could not be read right now. Please retry.",
  },
  REFERENCES_DROPPED: {
    ar: "بعض السجلات المشار إليها غير متاحة ولم تُستخدم في الإجابة.",
    en: "Some referenced records were not available and were not used.",
  },
  UNVERIFIED_REMOVED: {
    ar: "حُذفت عبارات لم يمكن التحقق من مصدرها في بيانات مركبتك.",
    en: "Statements whose evidence could not be verified were removed.",
  },
  LIVE_UNAVAILABLE: {
    ar: "لم تتوفر بيانات حية مع هذا السؤال؛ اعتمدت الإجابة على السجلات المخزنة.",
    en: "No live data was attached; the answer relies on stored records.",
  },
  LIVE_FROM_QUESTION_TIME: {
    ar: "القراءات الحية المستخدمة التُقطت وقت طرح السؤال الأصلي وليست حالية.",
    en:
      "The live readings used were captured when the question was asked and are not current.",
  },
  LOCAL_RECORD_NOTE: {
    ar: "من التطبيق، غير متزامن بعد",
    en: "from the app, not yet synchronised",
  },
  SAFETY_NOTE: {
    ar:
      "هذه الإجابة دعم تشخيصي فقط ولا تضمن أن المركبة آمنة للقيادة؛ يُنصح بفحص فعلي لدى فني مختص.",
    en:
      "This answer is diagnostic support only and does not guarantee the vehicle is safe to drive; a physical inspection by a qualified technician is recommended.",
  },
  NO_HISTORY: {
    ar: "لا توجد سجلات فحص مخزنة لهذه المركبة على الخادم.",
    en: "No diagnostic sessions are stored for this vehicle on the server.",
  },
} as const;

export type AssistantMessageKey = keyof typeof Messages;

export const assistantText = (
  key: AssistantMessageKey,
  language: AssistantLanguage = "ar",
) => Messages[key][language] ?? Messages[key].ar;

export const toLanguage = (value: unknown): AssistantLanguage =>
  value === "en" ? "en" : "ar";

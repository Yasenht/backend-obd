// deno-lint-ignore-file no-explicit-any
/**
 * Answer format of the account and fleet routes
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md §3.1–§3.9):
 * `data` is always present on success, errors carry a code on the first
 * message and a `requestId`, nothing is cached, and no internal detail leaks.
 */
import { RawResponse } from "@Core/common/mod.ts";
import { KB, readJsonBody } from "@Helpers/health-api.ts";

/** Arabic texts (§3.1). Never technical, never a hint about an account. */
const Messages: Record<string, string> = {
  INVALID_REQUEST: "طلب غير صالح.",
  PAYLOAD_TOO_LARGE: "حجم الطلب كبير.",
  RATE_LIMITED: "طلبات كثيرة. أعد المحاولة لاحقاً.",
  INTERNAL_ERROR: "حدث خطأ. أعد المحاولة.",
  SERVICE_UNAVAILABLE: "الخدمة غير متاحة مؤقتاً. أعد المحاولة.",
  UNAUTHENTICATED: "سجّل الدخول للمتابعة.",
  SESSION_REVOKED: "انتهت الجلسة. سجّل الدخول من جديد.",
  REFRESH_INVALID: "انتهت الجلسة. سجّل الدخول من جديد.",
  REFRESH_EXPIRED: "انتهت الجلسة. سجّل الدخول من جديد.",
  TOKEN_REUSED: "انتهت الجلسة. سجّل الدخول من جديد.",
  ACCOUNT_SUSPENDED: "هذا الحساب موقوف.",
  ACCOUNT_DISABLED: "هذا الحساب غير مفعّل.",
  PASSWORD_CHANGE_REQUIRED: "اختر كلمة مرور جديدة أولاً.",
  FORBIDDEN: "لا تملك صلاحية هذه العملية.",
  NOT_FOUND: "العنصر غير موجود.",
  REQUIRED: "هذا الحقل مطلوب.",
  INVALID_USERNAME: "اسم المستخدم غير صالح.",
  INVALID_EMAIL: "البريد الإلكتروني غير صالح.",
  INVALID_PHONE: "رقم الهاتف غير صحيح.",
  WEAK_PASSWORD: "كلمة المرور ضعيفة.",
  PASSWORD_REUSED: "اختر كلمة مرور مختلفة عن الحالية.",
  WRONG_PASSWORD: "كلمة المرور الحالية غير صحيحة.",
  CONSENT_REQUIRED: "وافق على الشروط وسياسة الخصوصية أولاً.",
  USERNAME_TAKEN: "اسم المستخدم مستخدم.",
  EMAIL_TAKEN: "لا يمكن استخدام هذا البريد.",
  INVALID_CREDENTIALS: "اسم المستخدم أو كلمة المرور غير صحيحة.",
  EMAIL_NOT_VERIFIED: "أكّد بريدك أولاً.",
  CHALLENGE_NOT_FOUND: "انتهت صلاحية الطلب. ابدأ من جديد.",
  OTP_INVALID: "الرمز غير صحيح.",
  OTP_EXPIRED: "انتهت صلاحية الرمز.",
  OTP_LOCKED: "محاولات كثيرة. اطلب رمزاً جديداً.",
  OTP_COOLDOWN: "انتظر قليلاً قبل طلب رمز جديد.",
  RESET_TOKEN_INVALID: "انتهت صلاحية الطلب. ابدأ من جديد.",
  SESSION_NOT_FOUND: "هذه الجلسة غير موجودة.",
  VEHICLE_NOT_FOUND: "هذه السيارة غير موجودة.",
  FLEET_NOT_FOUND: "هذا الأسطول غير موجود.",
  MEMBER_NOT_FOUND: "هذا المستخدم غير موجود.",
  ASSIGNMENT_NOT_FOUND: "هذا الإسناد غير موجود.",
  FLEET_LIMIT_REACHED: "وصلت إلى الحد المسموح من الأساطيل.",
  VERSION_CONFLICT: "عدّلها شخص آخر للتو.",
  VEHICLE_NOT_OWNED: "هذه السيارة ملك حساب آخر.",
  VEHICLE_IN_OTHER_FLEET: "السيارة في أسطول آخر.",
  PERMISSION_EXCEEDS_OWN: "لا تستطيع منح صلاحية لا تملكها.",
  INVALID_PERMISSIONS: "هذه الصلاحيات لا تناسب الدور.",
  DRIVER_NEEDS_VEHICLES: "اختر سيارات محددة للسائق.",
  MEMBER_NOT_DRIVER: "هذا المستخدم ليس سائقاً.",
  MEMBER_STATE_CONFLICT: "أُلغي وصول هذا المستخدم نهائياً.",
  ASSIGNMENT_OVERLAP: "السائق مسند إلى هذه السيارة في الفترة نفسها.",
  IDEMPOTENCY_KEY_REUSED: "استُخدم هذا الطلب من قبل ببيانات مختلفة.",
  INVALID_SAMPLE: "لقطة غير صالحة.",
  // Parts (SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md)
  VALIDATION_ERROR: "قيمة غير صالحة.",
  INVALID_GTIN: "رقم الباركود غير صحيح.",
  PART_NOT_FOUND: "هذه القطعة غير موجودة.",
  IMAGE_TOO_LARGE: "الصورة كبيرة جداً.",
  UNSUPPORTED_MEDIA_TYPE: "نوع الصورة غير مدعوم. استخدم JPEG أو PNG.",
  INSUFFICIENT_STOCK: "الكمية في المخزون لا تكفي.",
  PROVIDER_ERROR: "تعذّرت القراءة الآن. حاول لاحقاً.",
  PROVIDER_TIMEOUT: "استغرقت القراءة وقتاً طويلاً. حاول مجدداً.",
};

export interface ProblemItem {
  code: string;
  /** Only for the pairs of §3.2; an unknown field hides the message. */
  field?: string;
}

/** An expected error answer. */
export class Problem extends Error {
  constructor(
    public status: number,
    public items: ProblemItem[],
    public options: { data?: unknown; retryAfter?: number } = {},
  ) {
    super(items[0]?.code ?? "INTERNAL_ERROR");
    this.name = "Problem";
  }
}

export const problem = (
  status: number,
  code: string,
  options: { field?: string; data?: unknown; retryAfter?: number } = {},
) =>
  new Problem(
    status,
    [{ code, ...(options.field ? { field: options.field } : {}) }],
    options,
  );

const requestIdOf = (ctx: any): string | undefined =>
  ctx?.state?._requestId ?? ctx?.router?.state?._requestId;

export const problemBody = (ctx: any, error: Problem) => ({
  status: false,
  messages: error.items.map((item) => ({
    code: item.code,
    message: Messages[item.code] ?? Messages.INVALID_REQUEST,
    ...(item.field ? { field: item.field } : {}),
  })),
  ...(error.options.data === undefined ? {} : { data: error.options.data }),
  requestId: requestIdOf(ctx),
});

const json = (status: number, body: unknown) =>
  RawResponse.statusCode(status)
    .header("Cache-Control", "no-store")
    .body(body, "application/json");

/** Success. `null` is a valid answer, but the key `data` is always sent. */
export const ok = (data: unknown = null, status = 200) =>
  json(status, { status: true, data: data ?? null });

/** Writes a problem straight to the response (middlewares). */
export const writeProblem = (ctx: any, error: Problem) => {
  ctx.response.status = error.status;
  ctx.response.headers.set("Cache-Control", "no-store");
  if (error.options.retryAfter !== undefined) {
    ctx.response.headers.set(
      "Retry-After",
      String(Math.max(1, Math.ceil(error.options.retryAfter))),
    );
  }
  ctx.response.body = problemBody(ctx, error);
};

/** Logs an unexpected error without its message: it may quote user data. */
export const logUnexpected = (ctx: any, event: string, error: unknown) =>
  console.error(JSON.stringify({
    event,
    requestId: requestIdOf(ctx),
    error: (error as any)?.codeName ?? (error as Error)?.name ?? "Error",
    at: (error as Error)?.stack?.split("\n").find((line) =>
      line.includes("/helpers/") || line.includes("/controllers/")
    )?.trim(),
  }));

/** Route handler wrapper: turns problems into answers, hides the rest. */
export const answer = (handler: (ctx: any) => Promise<any>) => ({
  handler: async (ctx: any): Promise<any> => {
    try {
      return await handler(ctx);
    } catch (error) {
      let Known = error instanceof Problem ? error : null;

      if (!Known) {
        logUnexpected(ctx, "request.failed", error);
        Known = problem(500, "INTERNAL_ERROR");
      }

      const Answer = json(Known.status, problemBody(ctx, Known));
      return Known.options.retryAfter === undefined ? Answer : Answer.header(
        "Retry-After",
        String(Math.max(1, Math.ceil(Known.options.retryAfter))),
      );
    }
  },
});

/** §19.2: a JSON object of at most 16 KB. */
export const readBody = async (
  ctx: any,
  options: { allowEmpty?: boolean; maxBytes?: number } = {},
): Promise<Record<string, unknown>> => {
  try {
    return await readJsonBody(ctx, options.maxBytes ?? 16 * KB, {
      allowEmpty: options.allowEmpty,
    });
  } catch (error) {
    if ((error as any)?.getStatusCode?.() === 413) {
      throw problem(413, "PAYLOAD_TOO_LARGE");
    }
    throw problem(400, "INVALID_REQUEST");
  }
};

/** Control characters other than line breaks and tabs. */
// deno-lint-ignore no-control-regex
const ControlCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/**
 * Text from a body (§3.8, §19.2). Anything that is not text is a 400, so an
 * object such as `{"$ne": null}` can never reach a query.
 */
export const textField = (
  body: Record<string, unknown>,
  name: string,
  options: { trim?: boolean; max?: number } = {},
): string | null => {
  const Value = body[name];
  if (Value === undefined || Value === null) return null;
  if (typeof Value !== "string" || ControlCharacters.test(Value)) {
    throw problem(400, "INVALID_REQUEST");
  }

  const Text = Value.normalize("NFC");
  if (Text.length > (options.max ?? 2000)) {
    throw problem(400, "INVALID_REQUEST");
  }
  return options.trim === false ? Text : Text.trim();
};

export const booleanField = (body: Record<string, unknown>, name: string) => {
  const Value = body[name];
  if (Value === undefined || Value === null) return null;
  if (typeof Value !== "boolean") throw problem(400, "INVALID_REQUEST");
  return Value;
};

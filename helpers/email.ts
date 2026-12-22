/**
 * Email delivery (AUTHENTICATION_AND_FLEET_MANAGEMENT §7.6, §8).
 *
 * One interface, `sendEmail`, with the provider chosen by configuration and an
 * optional fallback, all over HTTPS because free hosts block SMTP ports.
 * `google_script` needs no domain and costs nothing: a small script in a Gmail
 * account sends the message (docs/email-sender). Brevo and Resend need a domain
 * of their own for real users. Sending happens after the answer: waiting for
 * it would be slow and would reveal whether an account exists (§7.5).
 *
 * Addresses, codes and message texts are never logged.
 */
import { Env } from "@Core/common/env.ts";
import { problem } from "@Helpers/envelope.ts";
import { countAttempt } from "@Helpers/rate-limits.ts";

export type EmailLanguage = "ar" | "en";

export type EmailMessage =
  | { type: "verification_code" | "recovery_code"; code: string }
  | { type: "fleet_invitation"; code: string }
  | { type: "password_changed" | "account_deleted" };

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Stops a provider from sending the same message twice. */
  idempotencyKey: string;
}

type Transport = (email: OutgoingEmail) => Promise<void>;

/* Content (§7.6): Arabic first, no links, nothing personal in the subject --- */

const Texts = (message: EmailMessage) => {
  switch (message.type) {
    case "verification_code":
      return {
        subject: "رمز تأكيد بريدك – DriveScope",
        ar: [
          "رمز تأكيد بريدك في DriveScope:",
          message.code,
          "الرمز صالح لمدة 5 دقائق. لا تشاركه مع أحد.",
          "إن لم تطلب هذا الرمز، تجاهل الرسالة.",
        ],
        en: [
          "Your DriveScope email confirmation code:",
          message.code,
          "It is valid for 5 minutes. Do not share it.",
          "If you did not ask for it, ignore this message.",
        ],
      };
    case "recovery_code":
      return {
        subject: "رمز استعادة كلمة المرور – DriveScope",
        ar: [
          "رمز استعادة كلمة المرور في DriveScope:",
          message.code,
          "الرمز صالح لمدة 5 دقائق. لا تشاركه مع أحد.",
          "إن لم تطلب هذا الرمز، تجاهل الرسالة. كلمة مرورك لم تتغير.",
        ],
        en: [
          "Your DriveScope password recovery code:",
          message.code,
          "It is valid for 5 minutes. Do not share it.",
          "If you did not ask for it, ignore this message. Your password has not changed.",
        ],
      };
    case "fleet_invitation":
      return {
        subject: "دعوة للانضمام إلى أسطول – DriveScope",
        ar: [
          "رمز دعوتك في DriveScope:",
          message.code,
          "افتح التطبيق واختر «لدي دعوة»، ثم أدخل الرمز واسم المستخدم الذي يعطيك إياه المدير.",
          "الرمز صالح لمدة 72 ساعة ولمرة واحدة. لا تشاركه مع أحد.",
          "إن لم تكن تنتظر هذه الدعوة، تجاهل الرسالة.",
        ],
        en: [
          "Your DriveScope invitation code:",
          message.code,
          'Open the app, choose "I have an invitation", and enter the code with the username your manager gives you.',
          "It is valid for 72 hours and works once. Do not share it.",
          "If you did not expect it, ignore this message.",
        ],
      };
    case "password_changed":
      return {
        subject: "تم تغيير كلمة المرور – DriveScope",
        ar: [
          "تم تغيير كلمة مرور حسابك في DriveScope.",
          "إن لم تكن أنت، استعد حسابك فوراً من شاشة تسجيل الدخول.",
        ],
        en: [
          "The password of your DriveScope account was changed.",
          "If it was not you, recover your account from the sign-in screen now.",
        ],
      };
    case "account_deleted":
      return {
        subject: "تم حذف حسابك – DriveScope",
        ar: [
          "حُذف حسابك في DriveScope مع بياناته.",
          "لا يمكن التراجع عن الحذف.",
        ],
        en: [
          "Your DriveScope account and its data were deleted.",
          "This cannot be undone.",
        ],
      };
  }
};

const render = (message: EmailMessage, language: EmailLanguage) => {
  const Content = Texts(message);
  const Code = "code" in message ? message.code : null;
  const Parts = language === "en"
    ? [Content.en, Content.ar]
    : [Content.ar, Content.en];

  const block = (lines: string[]) =>
    `<div dir="${
      lines === Content.ar ? "rtl" : "ltr"
    }" style="margin:0 0 24px">${
      lines.map((line) =>
        line === Code
          ? `<p dir="ltr" style="font-size:28px;font-weight:700;letter-spacing:6px;margin:12px 0">${line}</p>`
          : `<p style="margin:6px 0">${line}</p>`
      ).join("")
    }</div>`;

  return {
    subject: Content.subject,
    text: Parts.map((lines) => lines.join("\n")).join("\n\n"),
    html:
      `<div style="font-family:Arial,sans-serif;font-size:16px;color:#1a1a1a">${
        Parts.map(block).join("")
      }</div>`,
  };
};

/* Providers ---------------------------------------------------------------- */

class EmailError extends Error {
  constructor(public status: number, public reason?: string) {
    super(`email provider answered ${status}`);
    this.name = "EmailError";
  }
}

const post = async (
  url: string,
  headers: Record<string, string>,
  body: unknown,
) => {
  const Answer = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  await Answer.body?.cancel();
  if (!Answer.ok) throw new EmailError(Answer.status);
};

/**
 * The script answers 200 also for a refusal, and Google answers 200 with a
 * page when the script fails, so only `{ ok: true }` counts as sent.
 */
const postToScript = async (secret: string, email: OutgoingEmail) => {
  const Answer = await fetch(scriptUrl()!, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret,
      id: email.idempotencyKey,
      to: email.to,
      name: sender().name,
      subject: email.subject,
      text: email.text,
      html: email.html,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const Result = await Answer.json().catch(() => null) as
    | { ok?: boolean; error?: string }
    | null;
  if (!Answer.ok || Result?.ok !== true) {
    // "page": Google's own page instead of the script's answer.
    throw new EmailError(
      Answer.status,
      ["refused", "invalid", "quota", "failed"].includes(Result?.error ?? "")
        ? Result!.error
        : "page",
    );
  }
};

/** A setting without the spaces or quotes that come along when pasting. */
const setting = (name: string) =>
  String(Env.getAll()[name] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2")
    .trim();

/**
 * Only Google's own address: the request carries a secret and a code. The
 * part `/u/1/` appears when several accounts are signed in; it is left out,
 * because it means nothing outside that browser.
 */
const scriptUrl = () => {
  const Parts =
    /^https:\/\/script\.google\.com(\/a\/macros\/[\w.-]+|\/macros)(?:\/u\/\d+)?\/s\/([\w-]+)\/exec\/?$/
      .exec(setting("EMAIL_SCRIPT_URL"));
  return Parts
    ? `https://script.google.com${Parts[1]}/s/${Parts[2]}/exec`
    : null;
};

const sender = () => ({
  email: setting("EMAIL_FROM"),
  name: setting("EMAIL_FROM_NAME") || "DriveScope",
});

const Providers: Record<string, (key: string) => Transport> = {
  google_script: (secret) => (email) => postToScript(secret, email),
  brevo: (key) => (email) =>
    post("https://api.brevo.com/v3/smtp/email", { "api-key": key }, {
      sender: sender(),
      to: [{ email: email.to }],
      subject: email.subject,
      textContent: email.text,
      htmlContent: email.html,
    }),
  resend: (key) => (email) =>
    post("https://api.resend.com/emails", {
      Authorization: `Bearer ${key}`,
      "Idempotency-Key": email.idempotencyKey,
    }, {
      from: `${sender().name} <${sender().email}>`,
      to: [email.to],
      subject: email.subject,
      text: email.text,
      html: email.html,
    }),
};

let TestTransport: Transport | null = null;

/** Tests read messages here instead of sending them. */
export const setEmailTransport = (transport: Transport | null) => {
  TestTransport = transport;
};

/** A script address alone is enough to mean the script. */
const firstProvider = () =>
  setting("EMAIL_PROVIDER").toLowerCase() ||
  (setting("EMAIL_SCRIPT_URL") ? "google_script" : "brevo");

const secondProvider = () => firstProvider() === "brevo" ? "resend" : "brevo";

/** Names of the settings that are missing or wrong; never their values. */
const missingFor = (name: string, keySetting: string): string[] => {
  if (!Providers[name]) return ["EMAIL_PROVIDER"];
  return [
    ...(setting(keySetting) ? [] : [keySetting]),
    ...(name === "google_script"
      ? scriptUrl() ? [] : ["EMAIL_SCRIPT_URL"]
      // The script sends as its own account; the others need an address.
      : sender().email
      ? []
      : ["EMAIL_FROM"]),
  ];
};

/** The configured providers, in the order they are tried. */
const transports = (): Transport[] => {
  if (TestTransport) return [TestTransport];
  return [
    [firstProvider(), "EMAIL_API_KEY"],
    [secondProvider(), "EMAIL_FALLBACK_API_KEY"],
  ].flatMap(([name, key]) =>
    missingFor(name, key).length ? [] : [Providers[name](setting(key))]
  );
};

/** False: nobody can confirm an address or recover a password. */
export const emailConfigured = () => transports().length > 0;

/** For the operator's log: what to correct in the server's settings. */
export const emailProblems = () =>
  emailConfigured() ? [] : missingFor(firstProvider(), "EMAIL_API_KEY");

let LastDelivery: "ok" | "failing" | null = null;

/** For the status page. "unknown": ready, but nothing was sent since start. */
export const emailStatus = () =>
  emailConfigured() ? LastDelivery ?? "unknown" : "not_configured";

/**
 * Refuses a request that could only end in waiting for a code that nobody
 * sends. The same for everyone, so it says nothing about an account.
 */
export const requireEmail = () => {
  if (!emailConfigured()) {
    console.error(
      JSON.stringify({
        event: "email.not_configured",
        missing: emailProblems(),
      }),
    );
    throw problem(503, "SERVICE_UNAVAILABLE");
  }
};

/** Below the free daily limit: 100 for Google's script, 300 for Brevo. */
const dailyLimit = () =>
  Number(setting("EMAIL_DAILY_LIMIT")) ||
  (firstProvider() === "google_script" ? 90 : 280);

/* Queue -------------------------------------------------------------------- */

const DaySeconds = 24 * 60 * 60;
const RetryDelaysMs = [0, 2_000, 10_000];

const log = (event: string, details: Record<string, unknown>) =>
  console.warn(JSON.stringify({ event, ...details }));

/** §7.3: a server-wide ceiling, so one script cannot use up the day's quota. */
const withinDailyCeiling = async () => {
  const Max = dailyLimit();
  const Warning = Math.max(1, Math.floor(Max * 0.7));

  const Soft = await countAttempt({
    name: "email:day-warning",
    who: "server",
    max: Warning,
    windowSeconds: DaySeconds,
  });
  if (!Soft.allowed) log("email.daily_limit_warning", { limit: Max });

  return (await countAttempt({
    name: "email:day",
    who: "server",
    max: Max,
    windowSeconds: DaySeconds,
  })).allowed;
};

const deliver = async (email: OutgoingEmail, validUntil: number) => {
  const Targets = transports();
  if (!Targets.length) {
    return log("email.not_configured", { missing: emailProblems() });
  }
  if (!await withinDailyCeiling()) return log("email.daily_limit", {});

  let Failure: unknown = null;
  for (const Delay of RetryDelaysMs) {
    if (Delay) await new Promise((resolve) => setTimeout(resolve, Delay));
    for (const Send of Targets) {
      // An expired code must never be delivered (§8.4).
      if (Date.now() >= validUntil) return log("email.expired", {});
      try {
        await Send(email);
        LastDelivery = "ok";
        return log("email.sent", {});
      } catch (error) {
        Failure = error;
      }
    }
  }
  LastDelivery = "failing";
  log("email.failed", {
    error: (Failure as Error)?.name,
    status: (Failure as EmailError)?.status,
    reason: (Failure as EmailError)?.reason,
  });
};

const Pending = new Set<Promise<void>>();

/** Queues a message and returns at once. */
export const sendEmail = (
  to: string,
  message: EmailMessage,
  options: { language?: EmailLanguage; validForSeconds?: number } = {},
) => {
  const Work = deliver(
    {
      to,
      ...render(message, options.language ?? "ar"),
      idempotencyKey: crypto.randomUUID(),
    },
    Date.now() + (options.validForSeconds ?? 60 * 60) * 1000,
  ).catch((error) => log("email.failed", { error: (error as Error)?.name }))
    .finally(() => Pending.delete(Work));
  Pending.add(Work);
};

/** Waits for queued messages (tests, shutdown). */
export const emailsSettled = async () => {
  await Promise.all(Pending);
};

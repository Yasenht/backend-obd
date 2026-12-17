// deno-lint-ignore-file no-explicit-any
/**
 * Six-digit codes (AUTHENTICATION_AND_FLEET_MANAGEMENT §7).
 *
 * A recovery challenge for an unknown person is a stored decoy that counts,
 * locks, expires and resends exactly like a real one: any difference would
 * reveal whether the account exists.
 */
import { ObjectId } from "mongo";
import { Env } from "@Core/common/env.ts";
import { ChallengeModel, type ChallengePurpose } from "@Models/account.ts";
import { problem } from "@Helpers/envelope.ts";
import { hmacHex, randomHex, sameText } from "@Helpers/server-keys.ts";
import { countAttempt, enforce } from "@Helpers/rate-limits.ts";
import { maskEmail } from "@Helpers/credentials.ts";
import { sendEmail } from "@Helpers/email.ts";

const setting = (name: string, fallback: number) =>
  Number(Env.getAll()[name]) || fallback;

const ttlSeconds = () => setting("OTP_TTL_SECONDS", 300);
const maxAttempts = () => setting("OTP_MAX_ATTEMPTS", 5);
const resendSeconds = () => setting("OTP_RESEND_SECONDS", 60);

/** An expired or locked challenge may still be resent for 30 minutes (AU5). */
const ResendWindowMs = 30 * 60 * 1000;
const DayMs = 24 * 60 * 60 * 1000;
const HourSeconds = 60 * 60;

/** Six digits without bias: values above the last full million are redrawn. */
const newCode = () => {
  const Limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const Draw = new Uint32Array(1);
  do crypto.getRandomValues(Draw); while (Draw[0] >= Limit);
  return String(Draw[0] % 1_000_000).padStart(6, "0");
};

const codeHmac = (challengeId: string, code: string) =>
  hmacHex("otp", `${challengeId}:${code}`);

export interface ChallengeView {
  challengeId: string;
  maskedEmail: string | null;
  expiresIn: number;
  resendIn: number;
}

const view = (challenge: any, email: string | null): ChallengeView => {
  const Now = Date.now();
  const left = (at: number) => Math.max(0, Math.ceil((at - Now) / 1000));
  return {
    challengeId: challenge.challengeId,
    // Recovery never shows an address, not even a masked one (§7.2).
    maskedEmail: challenge.purpose === "email_verification" && email
      ? maskEmail(email)
      : null,
    expiresIn: left(new Date(challenge.expiresAt).getTime()),
    resendIn: left(
      new Date(challenge.sentAt).getTime() + resendSeconds() * 1000,
    ),
  };
};

/** §7.3 per address, any purpose: 1 a minute, 5 an hour, 10 a day. */
const emailLimits = (email: string) => [
  { name: "email:minute", who: email, max: 1, windowSeconds: 60 },
  { name: "email:hour", who: email, max: 5, windowSeconds: HourSeconds },
  { name: "email:daily", who: email, max: 10, windowSeconds: DayMs / 1000 },
];

export interface ChallengeOwner {
  accountId: ObjectId | null;
  /** The confirmed or pending address; null for a decoy. */
  email: string | null;
}

/**
 * Creates a code and queues its email. Earlier codes of the same account and
 * purpose stop working. `quiet` (recovery) hides a reached sending limit.
 */
export const startChallenge = async (
  purpose: ChallengePurpose,
  owner: ChallengeOwner,
  options: { identifierKey?: string | null; quiet?: boolean } = {},
): Promise<ChallengeView> => {
  let Send = !!owner.email;

  if (owner.email) {
    if (options.quiet) {
      for (const Item of emailLimits(owner.email)) {
        if (!(await countAttempt(Item)).allowed) Send = false;
      }
    } else {
      await enforce(...emailLimits(owner.email));
    }
  }

  const Now = new Date();
  const Code = newCode();
  const ChallengeId = `chl_${randomHex(16)}`;
  const ExpiresAt = new Date(Now.getTime() + ttlSeconds() * 1000);

  if (owner.accountId) {
    await ChallengeModel.collection.updateMany(
      { accountId: owner.accountId, purpose, supersededAt: null, usedAt: null },
      { $set: { supersededAt: Now } },
    );
  }

  const Created = {
    challengeId: ChallengeId,
    accountId: owner.accountId,
    purpose,
    identifierKey: options.identifierKey ?? null,
    codeHmac: await codeHmac(ChallengeId, Code),
    attempts: 0,
    sentAt: Now,
    expiresAt: ExpiresAt,
    usedAt: null,
    supersededAt: null,
    purgeAt: new Date(ExpiresAt.getTime() + DayMs),
    createdAt: Now,
    updatedAt: Now,
  };
  await ChallengeModel.collection.insertOne(Created as any);

  if (Send) {
    sendEmail(owner.email!, {
      type: purpose === "email_verification"
        ? "verification_code"
        : "recovery_code",
      code: Code,
    }, { validForSeconds: ttlSeconds() });
  }

  return view(Created, owner.email);
};

/** The newest open challenge of an account that is still valid. */
export const openChallenge = async (
  accountId: ObjectId,
  purpose: ChallengePurpose,
  email: string | null,
): Promise<ChallengeView | null> => {
  const Found = await ChallengeModel.collection.findOne({
    accountId,
    purpose,
    supersededAt: null,
    usedAt: null,
    attempts: { $lt: maxAttempts() },
    expiresAt: { $gt: new Date() },
  }, { sort: { sentAt: -1 } });
  return Found ? view(Found, email) : null;
};

/** A repeated recovery request within the pause gets the same challenge. */
export const recentRecovery = async (identifierKey: string) => {
  const Found = await ChallengeModel.collection.findOne({
    purpose: "password_reset",
    identifierKey,
    supersededAt: null,
    usedAt: null,
    sentAt: { $gt: new Date(Date.now() - resendSeconds() * 1000) },
  }, { sort: { sentAt: -1 } });
  return Found ? view(Found, null) : null;
};

/** A challenge that can still be answered or resent, or 404. */
export const findChallenge = async (
  challengeId: string,
  purpose?: ChallengePurpose,
): Promise<any> => {
  const Found = await ChallengeModel.collection.findOne({
    challengeId,
    ...(purpose ? { purpose } : {}),
    supersededAt: null,
    usedAt: null,
    sentAt: { $gt: new Date(Date.now() - ResendWindowMs) },
  });
  if (!Found) throw problem(404, "CHALLENGE_NOT_FOUND");
  return Found;
};

export const resendChallenge = async (
  challengeId: string,
  loadEmail: (accountId: ObjectId) => Promise<string | null>,
): Promise<ChallengeView> => {
  const Found = await findChallenge(challengeId);
  const Recovery = Found.purpose === "password_reset";

  const WaitMs = new Date(Found.sentAt).getTime() + resendSeconds() * 1000 -
    Date.now();
  if (WaitMs > 0) {
    throw problem(429, "OTP_COOLDOWN", { retryAfter: WaitMs / 1000 });
  }

  // Counted per identifier, so a decoy reaches its limit like a real one.
  if (Recovery) {
    await enforce({
      name: "recovery:resend",
      who: Found.identifierKey ?? challengeId,
      max: 5,
      windowSeconds: HourSeconds,
    });
  }

  // Only one of two simultaneous requests may replace the challenge.
  const Claimed = await ChallengeModel.collection.findOneAndUpdate(
    { _id: Found._id, supersededAt: null, usedAt: null },
    { $set: { supersededAt: new Date() } },
  );
  if (!Claimed) {
    throw problem(429, "OTP_COOLDOWN", { retryAfter: resendSeconds() });
  }

  const Email = Found.accountId ? await loadEmail(Found.accountId) : null;
  return await startChallenge(
    Found.purpose,
    { accountId: Found.accountId ?? null, email: Email },
    { identifierKey: Found.identifierKey, quiet: Recovery },
  );
};

/**
 * Checks a code. The attempt is counted before comparing, in one atomic
 * step, so parallel guesses cannot pass the limit (§7.1). `allowRepeat`
 * accepts the same correct code again while it is valid (AU3).
 */
export const checkCode = async (
  challengeId: string,
  purpose: ChallengePurpose,
  code: string,
  options: { allowRepeat?: boolean } = {},
): Promise<any> => {
  const Expected = await codeHmac(challengeId, code);
  const Found = await ChallengeModel.collection.findOne({
    challengeId,
    purpose,
    supersededAt: null,
  });
  if (!Found) throw problem(404, "CHALLENGE_NOT_FOUND");

  const Expired = new Date(Found.expiresAt).getTime() <= Date.now();

  if (Found.usedAt) {
    if (
      options.allowRepeat && !Expired && sameText(Found.codeHmac, Expected)
    ) return { ...Found, repeated: true };
    throw problem(404, "CHALLENGE_NOT_FOUND");
  }
  if (Expired) throw problem(422, "OTP_EXPIRED");

  const Max = maxAttempts();
  const Counted: any = await ChallengeModel.collection.findOneAndUpdate(
    { _id: Found._id, usedAt: null, attempts: { $lt: Max } },
    { $inc: { attempts: 1 } },
    { returnDocument: "after" },
  );
  if (!Counted) throw problem(422, "OTP_LOCKED");

  // A decoy never matches, even if its random code is guessed.
  if (!sameText(Counted.codeHmac, Expected) || !Counted.accountId) {
    throw problem(422, "OTP_INVALID", {
      data: { attemptsLeft: Math.max(0, Max - Counted.attempts) },
    });
  }

  const Used = await ChallengeModel.collection.findOneAndUpdate(
    { _id: Found._id, usedAt: null },
    { $set: { usedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!Used && !options.allowRepeat) {
    throw problem(404, "CHALLENGE_NOT_FOUND");
  }
  return Used ?? Counted;
};

/** Cancels every open code of an account (password reset, access reset). */
export const cancelChallenges = (accountId: ObjectId, session?: any) =>
  ChallengeModel.collection.updateMany(
    { accountId, supersededAt: null, usedAt: null },
    { $set: { supersededAt: new Date() } },
    { session },
  );

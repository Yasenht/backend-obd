// deno-lint-ignore-file no-explicit-any
/**
 * Invitations of fleet members: a one-time code with which the member sets
 * their own password, so that no manager ever knows one.
 *
 * An account has at most one invitation; a new one replaces it. Only an HMAC
 * of the code is stored.
 */
import { ObjectId } from "mongo";
import { ensureAccountIndexes, InvitationModel } from "@Models/account.ts";
import { hashPassword } from "@Helpers/credentials.ts";
import { emailConfigured, sendEmail } from "@Helpers/email.ts";
import { problem } from "@Helpers/envelope.ts";
import { countAttempt } from "@Helpers/rate-limits.ts";
import { hmacHex, randomHex, sameText } from "@Helpers/server-keys.ts";

const HourMs = 60 * 60 * 1000;
const DaySeconds = 24 * 60 * 60;
const ValidMs = 72 * HourMs;
const MaxAttempts = 5;

/** 32 characters without 0, O, 1 and I, so one random byte has no bias. */
const Alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CodeLength = 10;

const newCode = () =>
  Array.from(
    crypto.getRandomValues(new Uint8Array(CodeLength)),
    (byte) => Alphabet[byte & 31],
  ).join("");

/** `K7QM4TXP9W` as `K7QM-4TXP-9W`. */
const shown = (code: string) => code.match(/.{1,4}/g)!.join("-");

const codeHmac = (accountId: ObjectId, code: string) =>
  hmacHex(
    "otp",
    `invitation:${accountId.toHexString()}:${
      code.toUpperCase().replace(/[^A-Z0-9]/g, "")
    }`,
  );

/** For an account that waits for its invitation: nobody knows this one. */
export const unknownPasswordHash = () => hashPassword(randomHex(32));

export interface InvitationView {
  code: string;
  expiresAt: string;
  emailed: boolean;
}

/** The code is returned here only; it cannot be read again. */
export const issueInvitation = async (
  account: { _id: ObjectId; email?: string | null },
): Promise<InvitationView> => {
  await ensureAccountIndexes();
  const Now = new Date();
  const Code = newCode();
  const ExpiresAt = new Date(Now.getTime() + ValidMs);
  await InvitationModel.collection.updateOne(
    { accountId: account._id } as any,
    {
      $set: {
        codeHmac: await codeHmac(account._id, Code),
        attempts: 0,
        expiresAt: ExpiresAt,
        updatedAt: Now,
      },
      $setOnInsert: { createdAt: Now },
    } as any,
    { upsert: true },
  );

  // The manager typed this address: the daily limit of any address applies.
  const Emailed = !!account.email && emailConfigured() &&
    (await countAttempt({
      name: "email:daily",
      who: account.email,
      max: 10,
      windowSeconds: DaySeconds,
    })).allowed;
  if (Emailed) {
    sendEmail(account.email!, { type: "fleet_invitation", code: shown(Code) });
  }

  return {
    code: shown(Code),
    expiresAt: ExpiresAt.toISOString(),
    emailed: Emailed,
  };
};

export const cancelInvitation = (accountId: ObjectId, session?: any) =>
  InvitationModel.collection.deleteOne({ accountId } as any, { session });

const refused = () => problem(422, "INVITATION_INVALID");

/**
 * Checks a code, counting the attempt before comparing, so parallel guesses
 * cannot pass the limit. One answer for every reason to refuse.
 */
export const checkInvitation = async (
  accountId: ObjectId | null,
  code: string,
) => {
  const Expected = await codeHmac(accountId ?? new ObjectId(), code);
  const Counted: any = accountId &&
    await InvitationModel.collection.findOneAndUpdate(
      {
        accountId,
        attempts: { $lt: MaxAttempts },
        expiresAt: { $gt: new Date() },
      } as any,
      { $inc: { attempts: 1 } } as any,
      { returnDocument: "after" },
    );
  if (!Counted || !sameText(Counted.codeHmac, Expected)) throw refused();
  return Counted as { _id: ObjectId; codeHmac: string };
};

/** Uses a checked code up. Refused when another request was faster. */
export const consumeInvitation = async (
  invitation: { _id: ObjectId; codeHmac: string },
  session: any,
) => {
  const { deletedCount } = await InvitationModel.collection.deleteOne(
    { _id: invitation._id, codeHmac: invitation.codeHmac } as any,
    { session },
  );
  if (!deletedCount) throw refused();
};

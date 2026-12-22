// deno-lint-ignore-file no-explicit-any
/**
 * AU1–AU17 of AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md §9.
 */
import {
  BaseController,
  Controller,
  Delete,
  Get,
  type IRoute,
  Patch,
  Post,
} from "@Core/common/mod.ts";
import { ObjectId } from "mongo";

import {
  AccountModel,
  ensureAccountIndexes,
  ResetTokenModel,
  SessionModel,
} from "@Models/account.ts";
import {
  issueResetToken,
  openSession,
  recordEvent,
  requireAuth,
  revokeSessions,
  rotateSession,
  sessionOfRefreshToken,
  signedInOf,
} from "@Helpers/auth.ts";
import { accountView } from "@Helpers/account-view.ts";
import {
  closeAccount,
  eraseAccount,
  logEraseFailure,
} from "@Helpers/account-deletion.ts";
import {
  answer,
  booleanField,
  ok,
  Problem,
  problem,
  type ProblemItem,
  readBody,
  textField,
} from "@Helpers/envelope.ts";
import {
  hashPassword,
  isReservedUsername,
  isValidEmail,
  isValidPhone,
  isValidUsername,
  isWeakPassword,
  needsRehash,
  normalizeEmail,
  normalizeUsername,
  verifyPassword,
} from "@Helpers/credentials.ts";
import {
  cancelChallenges,
  checkCode,
  findChallenge,
  openChallenge,
  recentRecovery,
  resendChallenge,
  startChallenge,
} from "@Helpers/challenges.ts";
import {
  clientIp,
  countAttempt,
  enforce,
  enforceTraffic,
  refundAttempt,
} from "@Helpers/rate-limits.ts";
import { requireEmail, sendEmail } from "@Helpers/email.ts";
import { checkInvitation, consumeInvitation } from "@Helpers/invitations.ts";
import { writeAudit } from "@Helpers/fleet-service.ts";
import { inTransaction } from "@Helpers/transactions.ts";
import { MembershipModel } from "@Models/fleet.ts";
import { hmacHex } from "@Helpers/server-keys.ts";
import {
  isDuplicateKeyError,
  isObjectIdString,
  sha256Hex,
} from "@Helpers/health.ts";

const MinuteSeconds = 60;
const HourSeconds = 60 * MinuteSeconds;
const QuarterHourSeconds = 15 * MinuteSeconds;
const DayMs = 24 * 60 * 60 * 1000;

/** Consent texts this server knows (AU2). */
const ConsentVersions = new Set(["2026-12-17"]);

/** AU4: corrections of a mistyped address. */
const MaxEmailChanges = 3;

/** AU14 answers after this time whether or not the account exists (§7.5). */
const RecoveryAnswerMs = 600;

const accounts = () => AccountModel.collection;

const required = (body: Record<string, unknown>, name: string, max = 2000) => {
  const Value = textField(body, name, { max });
  if (!Value) throw problem(400, "INVALID_REQUEST");
  return Value;
};

/** A password is never trimmed: spaces are part of it. */
const passwordOf = (body: Record<string, unknown>, name: string) => {
  const Value = textField(body, name, { trim: false, max: 1000 });
  if (!Value) throw problem(400, "INVALID_REQUEST");
  return Value;
};

const codeOf = (body: Record<string, unknown>) => {
  const Code = required(body, "code", 20);
  if (!/^[0-9]{6}$/.test(Code)) throw problem(422, "OTP_INVALID");
  return Code;
};

/** `checkCode`, with a log entry when a code locks (§17.2). */
const checkCodeLogged = async (
  ctx: any,
  ...args: Parameters<typeof checkCode>
) => {
  try {
    return await checkCode(...args);
  } catch (error) {
    if (error instanceof Problem && error.message === "OTP_LOCKED") {
      await recordEvent(ctx, "auth.otp_locked");
    }
    throw error;
  }
};

const emailTaken = (email: string, except?: ObjectId) =>
  accounts().findOne({
    email,
    emailVerified: true,
    ...(except ? { _id: { $ne: except } } : {}),
  } as any, { projection: { _id: 1 } });

const limitByIp = (ctx: any, name: string, max: number, seconds: number) =>
  enforce({ name, who: clientIp(ctx), max, windowSeconds: seconds });

const consentOf = (body: Record<string, unknown>) => {
  const Raw = body.consent;
  if (Raw === undefined || Raw === null) throw problem(422, "CONSENT_REQUIRED");
  if (typeof Raw !== "object" || Array.isArray(Raw)) {
    throw problem(400, "INVALID_REQUEST");
  }
  const Consent = Raw as Record<string, unknown>;
  const Terms = textField(Consent, "termsVersion", { max: 40 });
  const Privacy = textField(Consent, "privacyVersion", { max: 40 });
  const At = textField(Consent, "acceptedAt", { max: 40 });

  if (
    !Terms || !Privacy || !ConsentVersions.has(Terms) ||
    !ConsentVersions.has(Privacy) || !At || Number.isNaN(Date.parse(At))
  ) throw problem(422, "CONSENT_REQUIRED");

  return {
    termsVersion: Terms,
    privacyVersion: Privacy,
    acceptedAt: new Date(At),
    recordedAt: new Date(),
  };
};

const Ready = async (_ctx: unknown, next: () => Promise<unknown>) => {
  await ensureAccountIndexes();
  await next();
};

@Controller("/auth/", { name: "auth", middlewares: [Ready] })
export default class AuthController extends BaseController {
  /* ---- AU1 ------------------------------------------------------------- */

  @Get("/username-availability")
  public usernameAvailability(_route: IRoute) {
    return answer(async (ctx) => {
      await limitByIp(ctx, "username:ip", 30, MinuteSeconds);
      const Username = normalizeUsername(
        ctx.router.request.url.searchParams.get("username") ?? "",
      );
      if (!isValidUsername(Username)) throw problem(422, "INVALID_USERNAME");

      return ok({
        available: !isReservedUsername(Username) &&
          !await accounts().findOne({ username: Username }, {
            projection: { _id: 1 },
          }),
      });
    });
  }

  /* ---- AU2 ------------------------------------------------------------- */

  @Post("/register")
  public register(_route: IRoute) {
    return answer(async (ctx) => {
      requireEmail();
      const Body = await readBody(ctx);
      const Username = normalizeUsername(textField(Body, "username") ?? "");
      const Email = normalizeEmail(textField(Body, "email") ?? "");
      const Phone = textField(Body, "phone") ?? "";
      const Password = textField(Body, "password", {
        trim: false,
        max: 1000,
      }) ?? "";

      await limitByIp(ctx, "register:ip", 10, HourSeconds);

      const Invalid: ProblemItem[] = [];
      const check = (
        field: string,
        value: string,
        valid: boolean,
        code: string,
      ) => {
        if (!value) Invalid.push({ code: "REQUIRED", field });
        else if (!valid) Invalid.push({ code, field });
      };
      check(
        "username",
        Username,
        isValidUsername(Username),
        "INVALID_USERNAME",
      );
      check("email", Email, isValidEmail(Email), "INVALID_EMAIL");
      check("phone", Phone, isValidPhone(Phone), "INVALID_PHONE");
      check(
        "password",
        Password,
        !isWeakPassword(Password, Username),
        "WEAK_PASSWORD",
      );
      if (Invalid.length) throw new Problem(422, Invalid);

      const Consent = consentOf(Body);

      await enforce({
        name: "register:email",
        who: Email,
        max: 5,
        windowSeconds: HourSeconds,
      });

      // The TTL index removes expired accounts with a delay (§18).
      await accounts().deleteOne({
        username: Username,
        status: "pending_verification",
        pendingExpiresAt: { $lte: new Date() },
      } as any);

      const [SameName, SameEmail] = await Promise.all([
        accounts().findOne({ username: Username }, { projection: { _id: 1 } }),
        emailTaken(Email),
      ]);
      const Taken: ProblemItem[] = [
        ...(SameName || isReservedUsername(Username)
          ? [{ code: "USERNAME_TAKEN", field: "username" }]
          : []),
        ...(SameEmail ? [{ code: "EMAIL_TAKEN", field: "email" }] : []),
      ];
      if (Taken.length) throw new Problem(409, Taken);

      const Now = new Date();
      const Account = {
        _id: new ObjectId(),
        username: Username,
        accountType: "personal",
        status: "pending_verification",
        email: Email,
        emailVerified: false,
        phone: Phone,
        displayName: null,
        passwordHash: await hashPassword(Password),
        mustChangePassword: false,
        temporaryPasswordExpiresAt: null,
        managedByFleetId: null,
        consent: [Consent],
        emailChanges: 0,
        pendingExpiresAt: new Date(Now.getTime() + DayMs),
        createdAt: Now,
        updatedAt: Now,
      };

      try {
        await accounts().insertOne(Account as any);
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        throw problem(409, "USERNAME_TAKEN", { field: "username" });
      }

      let Challenge;
      try {
        Challenge = await startChallenge("email_verification", {
          accountId: Account._id,
          email: Email,
        });
      } catch (error) {
        // No code can be sent now: do not keep the username blocked.
        await accounts().deleteOne({ _id: Account._id });
        throw error;
      }

      await recordEvent(ctx, "auth.register", { accountId: Account._id });
      return ok(Challenge, 201);
    });
  }

  /* ---- AU3 ------------------------------------------------------------- */

  @Post("/email/verify")
  public verifyEmail(_route: IRoute) {
    return answer(async (ctx) => {
      const Body = await readBody(ctx);
      const ChallengeId = required(Body, "challengeId", 80);
      await limitByIp(ctx, "otp:ip", 30, HourSeconds);

      const Challenge = await checkCodeLogged(
        ctx,
        ChallengeId,
        "email_verification",
        codeOf(Body),
        { allowRepeat: true },
      );
      if (Challenge.repeated) return ok(null);

      try {
        await accounts().updateOne(
          { _id: Challenge.accountId, status: "pending_verification" },
          {
            $set: {
              status: "active",
              emailVerified: true,
              updatedAt: new Date(),
            },
            $unset: { pendingExpiresAt: "" },
          },
        );
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        // Someone else confirmed this address meanwhile (§6.3).
        throw problem(409, "EMAIL_TAKEN");
      }

      await recordEvent(ctx, "auth.email_verified", {
        accountId: Challenge.accountId,
      });
      return ok(null);
    });
  }

  /* ---- AU4 ------------------------------------------------------------- */

  @Post("/email/change")
  public changeEmail(_route: IRoute) {
    return answer(async (ctx) => {
      requireEmail();
      const Body = await readBody(ctx);
      const ChallengeId = required(Body, "challengeId", 80);
      const Email = normalizeEmail(textField(Body, "email") ?? "");

      const Challenge = await findChallenge(ChallengeId, "email_verification");
      if (!isValidEmail(Email)) {
        throw problem(422, "INVALID_EMAIL", { field: "email" });
      }
      if (await emailTaken(Email)) {
        throw problem(409, "EMAIL_TAKEN", { field: "email" });
      }

      const Changed = await accounts().findOneAndUpdate(
        {
          _id: Challenge.accountId,
          status: "pending_verification",
          emailChanges: { $lt: MaxEmailChanges },
        } as any,
        {
          $set: { email: Email, updatedAt: new Date() },
          $inc: { emailChanges: 1 },
        },
      );
      if (!Changed) {
        const Pending = await accounts().findOne({
          _id: Challenge.accountId,
          status: "pending_verification",
        });
        throw Pending
          ? problem(429, "RATE_LIMITED", { retryAfter: HourSeconds })
          : problem(404, "CHALLENGE_NOT_FOUND");
      }

      return ok(
        await startChallenge("email_verification", {
          accountId: Challenge.accountId,
          email: Email,
        }),
      );
    });
  }

  /* ---- AU5 ------------------------------------------------------------- */

  @Post("/otp/resend")
  public resendCode(_route: IRoute) {
    return answer(async (ctx) => {
      requireEmail();
      const Body = await readBody(ctx);
      const ChallengeId = required(Body, "challengeId", 80);
      await limitByIp(ctx, "email:ip", 20, HourSeconds);

      return ok(
        await resendChallenge(ChallengeId, async (accountId) => {
          const Account = await accounts().findOne({ _id: accountId });
          return (Account?.email as string) ?? null;
        }),
      );
    });
  }

  /* ---- AU6 ------------------------------------------------------------- */

  @Post("/login")
  public login(_route: IRoute) {
    return answer(async (ctx) => {
      const Body = await readBody(ctx);
      const Username = normalizeUsername(required(Body, "username", 254));
      const Password = passwordOf(Body, "password");
      const Remember = booleanField(Body, "remember") ?? false;
      const DeviceName = textField(Body, "deviceName", { max: 400 })
        ?.slice(0, 80) ?? null;

      // Counted before the check and given back after a correct password, so
      // parallel guesses cannot slip through.
      const Ip = clientIp(ctx);
      const Limits = [
        {
          name: "login:user-ip",
          who: `${Username}|${Ip}`,
          max: 5,
          windowSeconds: QuarterHourSeconds,
        },
        {
          name: "login:user",
          who: Username,
          max: 20,
          windowSeconds: HourSeconds,
        },
        {
          name: "login:ip",
          who: Ip,
          max: 50,
          windowSeconds: QuarterHourSeconds,
        },
      ];
      for (const Item of Limits) {
        const { allowed, retryAfter } = await countAttempt(Item);
        if (!allowed) {
          await recordEvent(ctx, "auth.rate_limited");
          throw problem(429, "RATE_LIMITED", { retryAfter });
        }
      }

      const Account: any = await accounts().findOne({ username: Username });
      const Expired = !!Account?.mustChangePassword &&
        !!Account.temporaryPasswordExpiresAt &&
        new Date(Account.temporaryPasswordExpiresAt).getTime() <= Date.now();
      const Correct = await verifyPassword(Password, Account?.passwordHash);

      if (!Correct || Expired) {
        await recordEvent(ctx, "auth.login_failed", {
          accountId: Account?._id ?? null,
        });
        throw problem(401, "INVALID_CREDENTIALS");
      }

      for (const Item of Limits) await refundAttempt(Item);

      // Only a correct password reveals the state of an account (§9.6).
      if (Account.status === "suspended") {
        throw problem(403, "ACCOUNT_SUSPENDED");
      }
      if (Account.status === "pending_verification") {
        const Challenge = await openChallenge(
          Account._id,
          "email_verification",
          Account.email,
        ) ?? await startChallenge("email_verification", {
          accountId: Account._id,
          email: Account.email,
        });
        throw problem(403, "EMAIL_NOT_VERIFIED", { data: Challenge });
      }
      if (Account.status !== "active") throw problem(403, "ACCOUNT_DISABLED");

      if (needsRehash(Account.passwordHash)) {
        await accounts().updateOne(
          { _id: Account._id, passwordHash: Account.passwordHash },
          { $set: { passwordHash: await hashPassword(Password) } },
        );
      }

      const { session, tokens } = await openSession(Account, {
        remember: Remember,
        deviceName: DeviceName,
      });
      await recordEvent(ctx, "auth.login", {
        accountId: Account._id,
        sessionId: session._id,
      });
      return ok({ ...tokens, account: await accountView(Account) });
    });
  }

  /* ---- AU7 ------------------------------------------------------------- */

  @Post("/refresh")
  public refresh(_route: IRoute) {
    return answer(async (ctx) => {
      const Body = await readBody(ctx);
      const Token = required(Body, "refreshToken", 512);

      const Found = await sessionOfRefreshToken(Token);
      if (Found) {
        await enforce({
          name: "refresh:session",
          who: String(Found.session._id),
          max: 30,
          windowSeconds: HourSeconds,
        });
      }

      const { account, tokens } = await rotateSession(ctx, Token);
      return ok({ ...tokens, account: await accountView(account) });
    });
  }

  /* ---- AU8, AU9 -------------------------------------------------------- */

  @Get("/me", { middlewares: [requireAuth({ restricted: true })] })
  public me(_route: IRoute) {
    return answer(async (ctx) => {
      const { account } = signedInOf(ctx)!;
      await enforceTraffic("read", String(account._id));
      return ok(await accountView(account));
    });
  }

  @Patch("/me", { middlewares: [requireAuth()] })
  public updateMe(_route: IRoute) {
    return answer(async (ctx) => {
      const { account } = signedInOf(ctx)!;
      await enforceTraffic("write", String(account._id));

      // Every other field of the body is ignored (§9.9).
      const Body = await readBody(ctx);
      const DisplayName = textField(Body, "displayName");
      const Phone = textField(Body, "phone");
      if (!DisplayName || !Phone) throw problem(422, "REQUIRED");
      if ([...DisplayName].length > 80) throw problem(422, "INVALID_REQUEST");
      if (!isValidPhone(Phone)) {
        throw problem(422, "INVALID_PHONE", { field: "phone" });
      }

      const Updated = await accounts().findOneAndUpdate(
        { _id: account._id },
        {
          $set: {
            displayName: DisplayName,
            phone: Phone,
            updatedAt: new Date(),
          },
        },
        { returnDocument: "after" },
      );
      return ok(await accountView(Updated));
    });
  }

  /** Deletes the account and its data for good, after the password. */
  @Delete("/me", { middlewares: [requireAuth({ restricted: true })] })
  public deleteMe(_route: IRoute) {
    return answer(async (ctx) => {
      const { account } = signedInOf(ctx)!;
      const Password = passwordOf(await readBody(ctx), "password");

      const Attempts = {
        name: "account:delete",
        who: String(account._id),
        max: 5,
        windowSeconds: QuarterHourSeconds,
      };
      await enforce(Attempts);
      // 422, not 401: a 401 would start a token refresh (§9.17).
      if (!await verifyPassword(Password, account.passwordHash)) {
        throw problem(422, "WRONG_PASSWORD");
      }
      await refundAttempt(Attempts);

      await closeAccount(account._id);
      await recordEvent(ctx, "account.deleted", { accountId: account._id });
      if (account.emailVerified && account.email) {
        sendEmail(account.email, { type: "account_deleted" });
      }

      // The account is closed already; the periodic job finishes the rest.
      try {
        await eraseAccount(account._id);
      } catch (error) {
        logEraseFailure(error);
      }
      return ok(null);
    });
  }

  /* ---- AU10–AU13 ------------------------------------------------------- */

  @Post("/logout")
  public logout(_route: IRoute) {
    return answer(async (ctx) => {
      const Body = await readBody(ctx);
      const Token = required(Body, "refreshToken", 512);
      await limitByIp(ctx, "logout:ip", 30, HourSeconds);

      // The same answer for an unknown token, so nothing is revealed.
      const Found = await sessionOfRefreshToken(Token);
      if (Found && !Found.session.revokedAt) {
        await revokeSessions({
          accountId: Found.session.accountId,
          _id: Found.session._id,
        }, "logout");
        await recordEvent(ctx, "auth.logout", {
          accountId: Found.session.accountId,
          sessionId: Found.session._id,
        });
      }
      return ok(null);
    });
  }

  @Post("/logout-all", { middlewares: [requireAuth({ restricted: true })] })
  public logoutAll(_route: IRoute) {
    return answer(async (ctx) => {
      const { account } = signedInOf(ctx)!;
      await enforce({
        name: "logout-all",
        who: String(account._id),
        max: 10,
        windowSeconds: HourSeconds,
      });
      await revokeSessions({ accountId: account._id }, "logout_all");
      await recordEvent(ctx, "auth.logout_all", { accountId: account._id });
      return ok(null);
    });
  }

  @Get("/sessions", { middlewares: [requireAuth()] })
  public sessions(_route: IRoute) {
    return answer(async (ctx) => {
      const { account, session } = signedInOf(ctx)!;
      await enforceTraffic("read", String(account._id));

      const Now = new Date();
      const Sessions = await SessionModel.collection.find({
        accountId: account._id,
        revokedAt: null,
        idleExpiresAt: { $gt: Now },
        absoluteExpiresAt: { $gt: Now },
      } as any).sort({ lastActiveAt: -1, _id: -1 }).limit(100).toArray();

      return ok({
        results: Sessions.map((item: any) => ({
          id: item._id.toHexString(),
          current: item._id.equals(session._id),
          deviceName: item.deviceName ?? null,
          createdAt: item.createdAt.toISOString(),
          lastActiveAt: item.lastActiveAt.toISOString(),
        })),
        totalCount: Sessions.length,
      });
    });
  }

  @Delete("/sessions/:sessionId", { middlewares: [requireAuth()] })
  public endSession(_route: IRoute) {
    return answer(async (ctx) => {
      const { account } = signedInOf(ctx)!;
      await enforceTraffic("write", String(account._id));

      const Id = String(ctx.router.params.sessionId ?? "");
      const Session = isObjectIdString(Id)
        ? await SessionModel.collection.findOne({
          _id: new ObjectId(Id),
          accountId: account._id,
        })
        : null;
      if (!Session) throw problem(404, "SESSION_NOT_FOUND");

      const Ended = await revokeSessions(
        { accountId: account._id, _id: Session._id },
        "ended_by_user",
      );
      if (Ended) {
        await recordEvent(ctx, "auth.session_revoked", {
          accountId: account._id,
          sessionId: Session._id as ObjectId,
        });
      }
      return ok(null);
    });
  }

  /* ---- AU14–AU17 ------------------------------------------------------- */

  @Post("/password/forgot")
  public forgotPassword(_route: IRoute) {
    return answer(async (ctx) => {
      requireEmail();
      const Body = await readBody(ctx);
      const Identifier = required(Body, "identifier", 254).toLowerCase();

      // Counted the same whether or not the account exists.
      await enforce(
        {
          name: "recovery:identifier",
          who: Identifier,
          max: 5,
          windowSeconds: HourSeconds,
        },
        {
          name: "recovery:ip",
          who: clientIp(ctx),
          max: 20,
          windowSeconds: HourSeconds,
        },
      );

      const Started = Date.now();
      const IdentifierKey = await hmacHex("lookup", `recovery|${Identifier}`);
      let Challenge = await recentRecovery(IdentifierKey);

      if (!Challenge) {
        const Account: any = await accounts().findOne(
          (Identifier.includes("@")
            ? { email: Identifier, emailVerified: true }
            : { username: Identifier }) as any,
        );
        const Real = Account?.status === "active" && Account.emailVerified &&
          Account.email;
        Challenge = await startChallenge("password_reset", {
          accountId: Real ? Account._id : null,
          email: Real ? Account.email : null,
        }, { identifierKey: IdentifierKey, quiet: true });
      }

      // The work above differs slightly for a decoy; the answer time does not.
      const Left = RecoveryAnswerMs - (Date.now() - Started);
      if (Left > 0) await new Promise((resolve) => setTimeout(resolve, Left));
      return ok(Challenge);
    });
  }

  @Post("/password/verify")
  public verifyRecoveryCode(_route: IRoute) {
    return answer(async (ctx) => {
      const Body = await readBody(ctx);
      const ChallengeId = required(Body, "challengeId", 80);
      await limitByIp(ctx, "otp:ip", 30, HourSeconds);

      const Challenge = await checkCodeLogged(
        ctx,
        ChallengeId,
        "password_reset",
        codeOf(Body),
      );
      return ok({ resetToken: await issueResetToken(Challenge.accountId) });
    });
  }

  @Post("/password/reset")
  public resetPassword(_route: IRoute) {
    return answer(async (ctx) => {
      const Body = await readBody(ctx);
      const Token = required(Body, "resetToken", 512);
      const Password = passwordOf(Body, "newPassword");

      const Reset: any = await ResetTokenModel.collection.findOneAndUpdate(
        {
          tokenHash: await sha256Hex(Token),
          usedAt: null,
          expiresAt: { $gt: new Date() },
          attempts: { $lt: 5 },
        } as any,
        { $inc: { attempts: 1 } },
        { returnDocument: "after" },
      );
      const Account: any = Reset &&
        await accounts().findOne({ _id: Reset.accountId });
      if (!Account || Account.status !== "active") {
        throw problem(422, "RESET_TOKEN_INVALID");
      }

      // A rejected password does not use up the token (§9.16).
      if (isWeakPassword(Password, Account.username)) {
        throw problem(422, "WEAK_PASSWORD", { field: "newPassword" });
      }
      if (await verifyPassword(Password, Account.passwordHash)) {
        throw problem(422, "PASSWORD_REUSED");
      }

      const Hash = await hashPassword(Password);
      const Used = await ResetTokenModel.collection.findOneAndUpdate(
        { _id: Reset._id, usedAt: null },
        { $set: { usedAt: new Date() } },
      );
      if (!Used) throw problem(422, "RESET_TOKEN_INVALID");

      // Sessions first: if a later step fails, nobody stays signed in.
      await revokeSessions({ accountId: Account._id }, "password_reset");
      await cancelChallenges(Account._id);
      await accounts().updateOne({ _id: Account._id }, {
        $set: {
          passwordHash: Hash,
          mustChangePassword: false,
          temporaryPasswordExpiresAt: null,
          updatedAt: new Date(),
        },
      });
      await ResetTokenModel.collection.updateMany(
        { accountId: Account._id, usedAt: null } as any,
        { $set: { usedAt: new Date() } },
      );

      await recordEvent(ctx, "auth.password_reset", { accountId: Account._id });
      if (Account.emailVerified && Account.email) {
        sendEmail(Account.email, { type: "password_changed" });
      }
      return ok(null);
    });
  }

  /** A fleet member sets the first own password with an invitation code. */
  @Post("/invitations/accept")
  public acceptInvitation(_route: IRoute) {
    return answer(async (ctx) => {
      const Body = await readBody(ctx);
      const Username = normalizeUsername(required(Body, "username", 254));
      const Code = required(Body, "code", 40);
      const Password = passwordOf(Body, "newPassword");
      const DeviceName = textField(Body, "deviceName", { max: 400 })
        ?.slice(0, 80) ?? null;
      await limitByIp(ctx, "invitation:ip", 10, HourSeconds);

      // Before the code, so a weak password does not use up an attempt.
      if (isWeakPassword(Password, Username)) {
        throw problem(422, "WEAK_PASSWORD", { field: "newPassword" });
      }

      const Account: any = await accounts().findOne({
        username: Username,
        accountType: "fleet_managed",
        status: "active",
        mustChangePassword: true,
      });
      const Invitation = await checkInvitation(Account?._id ?? null, Code);

      const PasswordHash = await hashPassword(Password);
      await inTransaction(async (session) => {
        await consumeInvitation(Invitation, session);
        await accounts().updateOne({ _id: Account._id }, {
          $set: {
            passwordHash: PasswordHash,
            mustChangePassword: false,
            temporaryPasswordExpiresAt: null,
            updatedAt: new Date(),
          },
        }, { session });
        await revokeSessions(
          { accountId: Account._id },
          "invitation_accepted",
          session,
        );
        await cancelChallenges(Account._id, session);
      });

      const Updated: any = await accounts().findOne({ _id: Account._id });
      const { session, tokens } = await openSession(Updated, {
        remember: booleanField(Body, "remember") ?? false,
        deviceName: DeviceName,
      });
      const Member: any = await MembershipModel.collection.findOne({
        accountId: Account._id,
        fleetId: Account.managedByFleetId,
      });
      if (Member) {
        await writeAudit(
          ctx,
          Member.fleetId,
          { account: Updated, session },
          {
            action: "member.accept_invitation",
            targetType: "member",
            targetId: Member._id,
            targetName: Updated.displayName ?? Updated.username,
          },
        );
      }
      await recordEvent(ctx, "auth.invitation_accepted", {
        accountId: Account._id,
        sessionId: session._id,
      });
      return ok({ ...tokens, account: await accountView(Updated) });
    });
  }

  @Post("/password/change", {
    middlewares: [requireAuth({ restricted: true })],
  })
  public changePassword(_route: IRoute) {
    return answer(async (ctx) => {
      const { account, session } = signedInOf(ctx)!;
      const Body = await readBody(ctx);
      const Current = passwordOf(Body, "currentPassword");
      const Password = passwordOf(Body, "newPassword");

      const Attempts = {
        name: "password:change",
        who: String(account._id),
        max: 5,
        windowSeconds: QuarterHourSeconds,
      };
      await enforce(Attempts);
      // 422 and no field: a 401 would start a token refresh (§9.17).
      if (!await verifyPassword(Current, account.passwordHash)) {
        throw problem(422, "WRONG_PASSWORD");
      }
      await refundAttempt(Attempts);

      if (isWeakPassword(Password, account.username)) {
        throw problem(422, "WEAK_PASSWORD", { field: "newPassword" });
      }
      if (await verifyPassword(Password, account.passwordHash)) {
        throw problem(422, "PASSWORD_REUSED");
      }

      const Updated = await accounts().findOneAndUpdate(
        { _id: account._id, passwordHash: account.passwordHash },
        {
          $set: {
            passwordHash: await hashPassword(Password),
            mustChangePassword: false,
            temporaryPasswordExpiresAt: null,
            updatedAt: new Date(),
          },
        },
        { returnDocument: "after" },
      );
      // Changed by another request in between.
      if (!Updated) throw problem(422, "WRONG_PASSWORD");

      await revokeSessions({ accountId: account._id }, "password_changed");
      await cancelChallenges(account._id);
      const { tokens } = await openSession(account, {
        remember: session.remember,
        deviceName: session.deviceName,
      });

      await recordEvent(ctx, "auth.password_changed", {
        accountId: account._id,
      });
      if (account.emailVerified && account.email) {
        sendEmail(account.email, { type: "password_changed" });
      }
      return ok({ ...tokens, account: await accountView(Updated) });
    });
  }
}

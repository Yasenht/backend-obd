// deno-lint-ignore-file no-explicit-any
/**
 * Sessions and tokens
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md §5).
 *
 * The access token names only the session, the account and the rotation
 * number. Session, account status and (for fleets) membership are read on
 * every request, so a revocation or a changed permission works at once.
 */
import { ObjectId } from "mongo";
import { Env } from "@Core/common/env.ts";
import {
  AccountModel,
  RefreshTokenModel,
  ResetTokenModel,
  SecurityEventModel,
  SessionModel,
} from "@Models/account.ts";
import { sha256Hex } from "@Helpers/health.ts";
import { Problem, problem, writeProblem } from "@Helpers/envelope.ts";
import {
  assertServerKeys,
  previousAccessKey,
  serverKey,
} from "@Helpers/server-keys.ts";

const Encoder = new TextEncoder();
const Decoder = new TextDecoder();

const MinuteMs = 60_000;
const HourMs = 60 * MinuteMs;
const DayMs = 24 * HourMs;

/** Ended sessions and security events are kept 90 days (§17.3, §19.5). */
const KeepMs = 90 * DayMs;

/** A lost refresh answer can be repeated for 24 hours (§5.3). */
const LostAnswerMs = DayMs;

/** `lastActiveAt` is precise enough at 5 minutes (§9.12). */
const ActivityStepMs = 5 * MinuteMs;

/** Validate authentication configuration during application startup. */
export const assertAuthConfiguration = () => assertServerKeys();

const issuer = () =>
  Env.getAll().JWT_ISSUER ?? "https://backend-obd.onrender.com";
const audience = () => Env.getAll().JWT_AUDIENCE ?? "drive_scope";

export const accessTtlSeconds = () =>
  Number(Env.getAll().ACCESS_TOKEN_TTL_SECONDS) || 900;

/** §5.2: [after no use, in any case]. */
const lifetimes = (accountType: string, remember: boolean) =>
  !remember
    ? { idle: DayMs, absolute: 7 * DayMs }
    : accountType === "fleet_managed"
    ? { idle: 7 * DayMs, absolute: 90 * DayMs }
    : { idle: 35 * DayMs, absolute: 180 * DayMs };

/* Access token ------------------------------------------------------------- */

const base64Url = (value: Uint8Array | string) => {
  const Bytes = typeof value === "string" ? Encoder.encode(value) : value;
  let Binary = "";
  for (const Byte of Bytes) Binary += String.fromCharCode(Byte);
  return btoa(Binary).replaceAll("+", "-").replaceAll("/", "_")
    .replaceAll("=", "");
};

const fromBase64Url = (value: string) =>
  Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (char) => char.charCodeAt(0),
  );

interface AccessClaims {
  sub: string;
  sid: string;
  gen: number;
}

const signAccessToken = async (claims: AccessClaims) => {
  const Now = Math.floor(Date.now() / 1000);
  const Head = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const Body = base64Url(JSON.stringify({
    iss: issuer(),
    aud: audience(),
    iat: Now,
    exp: Now + accessTtlSeconds(),
    ...claims,
  }));
  const Signature = await crypto.subtle.sign(
    "HMAC",
    await serverKey("access"),
    Encoder.encode(`${Head}.${Body}`),
  );
  return `${Head}.${Body}.${base64Url(new Uint8Array(Signature))}`;
};

const readAccessToken = async (token: string): Promise<AccessClaims | null> => {
  const [Head, Body, Signature, ...Rest] = token.split(".");
  if (!Head || !Body || !Signature || Rest.length) return null;

  try {
    const Bytes = fromBase64Url(Signature);
    const Data = Encoder.encode(`${Head}.${Body}`);
    const verify = (key: CryptoKey) =>
      crypto.subtle.verify("HMAC", key, Bytes, Data);

    const Previous = previousAccessKey();
    if (
      !await verify(await serverKey("access")) &&
      !(Previous && await verify(await Previous))
    ) return null;

    const Claims: any = JSON.parse(Decoder.decode(fromBase64Url(Body)));
    if (
      typeof Claims.exp !== "number" ||
      Claims.exp <= Math.floor(Date.now() / 1000) ||
      Claims.iss !== issuer() || Claims.aud !== audience() ||
      !ObjectId.isValid(String(Claims.sub)) ||
      !ObjectId.isValid(String(Claims.sid)) ||
      !Number.isInteger(Claims.gen)
    ) return null;
    return {
      sub: String(Claims.sub),
      sid: String(Claims.sid),
      gen: Claims.gen,
    };
  } catch {
    return null;
  }
};

/* Sessions ----------------------------------------------------------------- */

export interface TokenPair {
  accessToken: string;
  accessExpiresIn: number;
  refreshToken: string;
}

/** Stores the hash of a new refresh token; the token itself is returned once. */
const issueRefreshToken = async (
  sessionId: ObjectId,
  generation: number,
  purgeAt: Date,
) => {
  const Token = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const { insertedId } = await RefreshTokenModel.collection.insertOne({
    sessionId,
    tokenHash: await sha256Hex(Token),
    generation,
    purgeAt,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any);
  return { token: Token, id: insertedId };
};

const pairFor = async (
  account: { _id: ObjectId },
  sessionId: ObjectId,
  generation: number,
  refreshToken: string,
): Promise<TokenPair> => ({
  accessToken: await signAccessToken({
    sub: account._id.toHexString(),
    sid: sessionId.toHexString(),
    gen: generation,
  }),
  accessExpiresIn: accessTtlSeconds(),
  refreshToken,
});

export const openSession = async (
  account: { _id: ObjectId; accountType: string },
  options: { remember?: boolean; deviceName?: string | null } = {},
) => {
  const Now = new Date();
  const Remember = options.remember ?? false;
  const Life = lifetimes(account.accountType, Remember);
  const Absolute = new Date(Now.getTime() + Life.absolute);
  const PurgeAt = new Date(Absolute.getTime() + KeepMs);

  const Session = {
    _id: new ObjectId(),
    accountId: account._id,
    deviceName: options.deviceName ?? null,
    remember: Remember,
    generation: 1,
    previousGeneration: 0,
    currentUsed: false,
    rotatedAt: Now,
    lastActiveAt: Now,
    idleExpiresAt: new Date(Now.getTime() + Life.idle),
    absoluteExpiresAt: Absolute,
    revokedAt: null,
    revokeReason: null,
    purgeAt: PurgeAt,
    createdAt: Now,
    updatedAt: Now,
  };
  await SessionModel.collection.insertOne(Session as any);

  const Refresh = await issueRefreshToken(Session._id, 1, PurgeAt);
  return {
    session: Session,
    tokens: await pairFor(account, Session._id, 1, Refresh.token),
  };
};

/** Ends sessions at once: the next request of each one fails (§5.6). */
export const revokeSessions = async (
  filter: { accountId: ObjectId; _id?: unknown },
  reason: string,
  mongoSession?: any,
) => {
  const Now = new Date();
  const Result = await SessionModel.collection.updateMany(
    { ...filter, revokedAt: null } as any,
    {
      $set: {
        revokedAt: Now,
        revokeReason: reason,
        purgeAt: new Date(Now.getTime() + KeepMs),
        updatedAt: Now,
      },
    },
    { session: mongoSession },
  );
  return Result.modifiedCount;
};

const sessionExpired = (session: any) =>
  Date.now() >= new Date(session.idleExpiresAt).getTime() ||
  Date.now() >= new Date(session.absoluteExpiresAt).getTime();

const assertStatus = (account: any) => {
  if (account?.status === "suspended") throw problem(403, "ACCOUNT_SUSPENDED");
  if (account?.status === "disabled") throw problem(403, "ACCOUNT_DISABLED");
};

/** Finds the session a refresh token belongs to (logout, rate limit). */
export const sessionOfRefreshToken = async (token: string) => {
  const Row = await RefreshTokenModel.collection.findOne({
    tokenHash: await sha256Hex(token),
  });
  if (!Row) return null;
  const Session = await SessionModel.collection.findOne({ _id: Row.sessionId });
  return Session ? { row: Row as any, session: Session as any } : null;
};

/**
 * §5.3 rotation. The direct predecessor stays valid for 24 hours while the
 * newer pair was never used, because an answer lost in a tunnel is normal.
 * Any other retired token means two parties hold this family: it is revoked.
 */
export const rotateSession = async (ctx: any, token: string) => {
  const Found = await sessionOfRefreshToken(token);
  if (!Found) throw problem(401, "REFRESH_INVALID");

  const { row: Row, session: Session } = Found;
  if (Session.revokedAt) throw problem(401, "SESSION_REVOKED");

  const Account: any = await AccountModel.collection.findOne({
    _id: Session.accountId,
  });
  if (!Account) throw problem(401, "REFRESH_INVALID");
  assertStatus(Account);
  if (Account.status !== "active") throw problem(401, "REFRESH_INVALID");
  if (sessionExpired(Session)) throw problem(401, "REFRESH_EXPIRED");

  const Current = Row.generation === Session.generation;
  const LostAnswer = Row.generation === Session.previousGeneration &&
    !Session.currentUsed &&
    Date.now() - new Date(Session.rotatedAt).getTime() < LostAnswerMs;

  if (!Current && !LostAnswer) {
    await revokeSessions(
      { accountId: Session.accountId, _id: Session._id },
      "token_reused",
    );
    await recordEvent(ctx, "auth.token_reused", {
      accountId: Session.accountId,
      sessionId: Session._id,
    });
    throw problem(401, "TOKEN_REUSED");
  }

  const Now = new Date();
  const Next = Session.generation + 1;
  const Life = lifetimes(Account.accountType, Session.remember);
  const Refresh = await issueRefreshToken(Session._id, Next, Session.purgeAt);

  // One atomic step: of two refreshes that arrive together only one rotates.
  const Rotated = await SessionModel.collection.findOneAndUpdate(
    {
      _id: Session._id,
      generation: Session.generation,
      revokedAt: null,
      ...(Current ? {} : { currentUsed: false }),
    },
    {
      $set: {
        generation: Next,
        previousGeneration: Row.generation,
        currentUsed: false,
        rotatedAt: Now,
        lastActiveAt: Now,
        idleExpiresAt: new Date(Now.getTime() + Life.idle),
        updatedAt: Now,
      },
    },
  );
  if (!Rotated) {
    await RefreshTokenModel.collection.deleteOne({ _id: Refresh.id });
    // A 5xx keeps the app signed in; it tries again (§5.4).
    throw problem(503, "SERVICE_UNAVAILABLE", { retryAfter: 1 });
  }

  return {
    account: Account,
    tokens: await pairFor(Account, Session._id, Next, Refresh.token),
  };
};

/* Requests ----------------------------------------------------------------- */

export const getBearerToken = (ctx: any) => {
  const Header = ctx?.request?.headers?.get("authorization") ??
    ctx?.router?.request?.headers?.get("authorization") ?? "";
  return /^Bearer\s+(.+)$/i.exec(Header)?.[1]?.trim() ?? null;
};

export interface SignedIn {
  account: any;
  session: any;
}

/**
 * Checks the bearer token, the session and the account (§10.7 steps 1–2).
 * Null when no token was sent. `restricted` allows an account that still has
 * a temporary password (§5.5).
 */
export const authenticate = async (
  ctx: any,
  options: { restricted?: boolean } = {},
): Promise<SignedIn | null> => {
  const Token = getBearerToken(ctx);
  if (!Token) return null;

  const Claims = await readAccessToken(Token);
  if (!Claims) throw problem(401, "UNAUTHENTICATED");

  const [Session, Account]: any[] = await Promise.all([
    SessionModel.collection.findOne({ _id: new ObjectId(Claims.sid) }),
    AccountModel.collection.findOne({ _id: new ObjectId(Claims.sub) }),
  ]);

  if (!Account || (Session && !Session.accountId.equals(Account._id))) {
    throw problem(401, "UNAUTHENTICATED");
  }
  assertStatus(Account);
  if (!Session || Session.revokedAt) throw problem(401, "SESSION_REVOKED");
  if (Account.status !== "active" || sessionExpired(Session)) {
    throw problem(401, "UNAUTHENTICATED");
  }

  // An unused pair that was replaced (§5.3) stops working.
  if (
    Claims.gen !== Session.generation &&
    Claims.gen !== Session.previousGeneration
  ) throw problem(401, "UNAUTHENTICATED");

  if (Account.mustChangePassword && !options.restricted) {
    throw problem(403, "PASSWORD_CHANGE_REQUIRED");
  }

  const Now = new Date();
  const Used = Claims.gen === Session.generation && !Session.currentUsed;
  const Active = Now.getTime() - new Date(Session.lastActiveAt).getTime() >
    ActivityStepMs;

  if (Used || Active) {
    const Life = lifetimes(Account.accountType, Session.remember);
    await SessionModel.collection.updateOne({
      _id: Session._id,
      ...(Used ? { generation: Claims.gen } : {}),
    }, {
      $set: {
        ...(Used ? { currentUsed: true } : {}),
        lastActiveAt: Now,
        idleExpiresAt: new Date(Now.getTime() + Life.idle),
        updatedAt: Now,
      },
    });
  }

  return { account: Account, session: Session };
};

const remember = (ctx: any, signedIn: SignedIn) => {
  ctx.state.accountId = signedIn.account._id;
  ctx.state.signedIn = signedIn;
};

/** The caller set by a middleware, seen from a route handler. */
export const signedInOf = (ctx: any): SignedIn | null =>
  ctx?.router?.state?.signedIn ?? ctx?.state?.signedIn ?? null;

const authMiddleware =
  (options: { required: () => boolean; restricted?: boolean }) =>
  async (ctx: any, next: () => Promise<unknown>) => {
    try {
      const SignedIn = await authenticate(ctx, options);
      if (SignedIn) remember(ctx, SignedIn);
      else if (options.required()) throw problem(401, "UNAUTHENTICATED");
    } catch (error) {
      if (error instanceof Problem) return writeProblem(ctx, error);
      throw error;
    }
    await next();
  };

/** Requires a valid bearer token. */
export const requireAuth = (options: { restricted?: boolean } = {}) =>
  authMiddleware({ required: () => true, ...options });

/**
 * Uses a bearer token when one is sent. A token that is present but invalid
 * is always rejected, so a client never falls back to anonymous access.
 */
export const optionalAuth = (options: { required?: () => boolean } = {}) =>
  authMiddleware({ required: () => options.required?.() ?? false });

/* Reset tokens ------------------------------------------------------------- */

const ResetTokenMs = 10 * MinuteMs;

export const issueResetToken = async (accountId: ObjectId) => {
  const Token = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const Now = new Date();
  const ExpiresAt = new Date(Now.getTime() + ResetTokenMs);
  await ResetTokenModel.collection.insertOne({
    accountId,
    tokenHash: await sha256Hex(Token),
    attempts: 0,
    expiresAt: ExpiresAt,
    usedAt: null,
    purgeAt: new Date(ExpiresAt.getTime() + DayMs),
    createdAt: Now,
    updatedAt: Now,
  } as any);
  return Token;
};

/* Security log (§17.2) ----------------------------------------------------- */

export type SecurityAction =
  | "auth.register"
  | "auth.email_verified"
  | "auth.login"
  | "auth.login_failed"
  | "auth.logout"
  | "auth.logout_all"
  | "auth.session_revoked"
  | "auth.token_reused"
  | "auth.password_changed"
  | "auth.password_reset"
  | "auth.invitation_accepted"
  | "auth.otp_locked"
  | "auth.rate_limited"
  | "account.suspended"
  | "account.disabled"
  | "account.deleted"
  | "vehicle.claimed"
  | "vehicle.deleted"
  | "vehicle.health_deleted"
  | "dtc.cleared"
  | "access.denied";

/** Ids only: no names, addresses, tokens, codes or coordinates (§17.3). */
export const recordEvent = async (
  ctx: any,
  action: SecurityAction,
  details: {
    accountId?: ObjectId | null;
    sessionId?: ObjectId | null;
    targetType?: string;
    targetId?: string;
  } = {},
) => {
  const Now = new Date();
  try {
    await SecurityEventModel.collection.insertOne({
      action,
      accountId: details.accountId ?? null,
      sessionId: details.sessionId ?? null,
      targetType: details.targetType ?? null,
      targetId: details.targetId ?? null,
      requestId: ctx?.router?.state?._requestId ?? ctx?.state?._requestId ??
        null,
      at: Now,
      purgeAt: new Date(Now.getTime() + KeepMs),
      createdAt: Now,
      updatedAt: Now,
    } as any);
  } catch (error) {
    // The request itself must not fail because its log entry did.
    console.error(JSON.stringify({
      event: "security_log.failed",
      action,
      error: (error as Error)?.name,
    }));
  }
};

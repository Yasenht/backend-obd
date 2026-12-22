// deno-lint-ignore-file no-explicit-any
/**
 * Accounts, sessions and codes
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md §5–§7, §18).
 *
 * Secrets are never stored in the clear: passwords as Argon2id, tokens as
 * SHA-256, codes as HMAC. Atomic steps use `Model.collection` directly.
 */
import e from "validator";
import { Mongo, ObjectId } from "mongo";

const IdField = () => e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const RefField = () => e.instanceOf(ObjectId, { instantiate: true });
// `null` first: the id validator would turn null into a new random id.
const NullableRef = () => e.optional(e.or([e.null(), RefField()]));
const NullableDate = () => e.optional(e.or([e.date(), e.null()]));
const NullableText = (max: number) =>
  e.optional(e.or([e.string().max(max), e.null()]));
const Timestamps = () => ({
  createdAt: e.optional(e.date()).default(() => new Date()),
  updatedAt: e.optional(e.date()).default(() => new Date()),
});

export const AccountTypes = ["personal", "fleet_managed"] as const;
export type AccountType = typeof AccountTypes[number];

export const AccountStatuses = [
  "active",
  "pending_verification",
  "suspended",
  "disabled",
] as const;
export type AccountStatus = typeof AccountStatuses[number];

export const AccountSchema = e.object({
  _id: IdField(),
  username: e.string().min(3).max(30),
  accountType: e.in([...AccountTypes]),
  status: e.in([...AccountStatuses]),
  // Lower case for comparison. Unique only among confirmed addresses (§6.3).
  email: NullableText(254),
  emailVerified: e.optional(e.boolean()).default(false),
  phone: NullableText(16),
  displayName: NullableText(80),
  passwordHash: e.string().min(16).max(512),
  mustChangePassword: e.optional(e.boolean()).default(false),
  temporaryPasswordExpiresAt: NullableDate(),
  // The fleet that created a `fleet_managed` account.
  managedByFleetId: NullableRef(),
  // Accepted versions, with the phone's time and the server's own.
  consent: e.optional(e.array(e.any())).default([]),
  // Corrections of a mistyped address before it is confirmed (AU4: max 3).
  emailChanges: e.optional(e.number().int()).default(0),
  // Set while the email is unconfirmed; the TTL index deletes the account.
  pendingExpiresAt: e.optional(e.date()),
  // Set when the owner deleted the account; a job finishes an interrupted
  // deletion (helpers/account-deletion.ts).
  deletionStartedAt: e.optional(e.date()),
  ...Timestamps(),
});

export const AccountModel = Mongo.model("account", AccountSchema);

/** One sign-in on one device: a token family (§5.3). */
export const SessionSchema = e.object({
  _id: IdField(),
  accountId: RefField(),
  deviceName: NullableText(80),
  remember: e.boolean(),
  // Rotation counter. `previousGeneration` is the direct predecessor, still
  // accepted while `currentUsed` is false (lost answers, §5.3).
  generation: e.number().int(),
  previousGeneration: e.number().int(),
  currentUsed: e.boolean(),
  rotatedAt: e.date(),
  lastActiveAt: e.date(),
  idleExpiresAt: e.date(),
  absoluteExpiresAt: e.date(),
  revokedAt: NullableDate(),
  revokeReason: NullableText(60),
  // 90 days after the session can no longer be used (§19.5).
  purgeAt: e.date(),
  ...Timestamps(),
});

export const SessionModel = Mongo.model("accountSession", SessionSchema);

export const RefreshTokenSchema = e.object({
  _id: IdField(),
  sessionId: RefField(),
  tokenHash: e.string().min(32).max(256),
  generation: e.number().int(),
  purgeAt: e.date(),
  ...Timestamps(),
});

export const RefreshTokenModel = Mongo.model(
  "sessionToken",
  RefreshTokenSchema,
);

export const ChallengePurposes = [
  "email_verification",
  "password_reset",
] as const;
export type ChallengePurpose = typeof ChallengePurposes[number];

/** One code waiting for an answer. `accountId` null = recovery decoy (§7.5). */
export const ChallengeSchema = e.object({
  _id: IdField(),
  challengeId: e.string().min(20).max(80),
  accountId: NullableRef(),
  purpose: e.in([...ChallengePurposes]),
  // HMAC of the recovery identifier, so a repeat within 60 s finds it.
  identifierKey: NullableText(80),
  codeHmac: e.string().max(128),
  attempts: e.optional(e.number().int()).default(0),
  sentAt: e.date(),
  expiresAt: e.date(),
  usedAt: NullableDate(),
  supersededAt: NullableDate(),
  purgeAt: e.date(),
  ...Timestamps(),
});

export const ChallengeModel = Mongo.model("accountChallenge", ChallengeSchema);

export const ResetTokenSchema = e.object({
  _id: IdField(),
  accountId: RefField(),
  tokenHash: e.string().min(32).max(256),
  attempts: e.optional(e.number().int()).default(0),
  expiresAt: e.date(),
  usedAt: NullableDate(),
  purgeAt: e.date(),
  ...Timestamps(),
});

export const ResetTokenModel = Mongo.model(
  "passwordResetToken",
  ResetTokenSchema,
);

/** One code per account that waits for its first own password. */
export const InvitationSchema = e.object({
  _id: IdField(),
  accountId: RefField(),
  codeHmac: e.string().max(128),
  attempts: e.optional(e.number().int()).default(0),
  expiresAt: e.date(),
  ...Timestamps(),
});

export const InvitationModel = Mongo.model(
  "accountInvitation",
  InvitationSchema,
);

/** §17.2: for operators only, never returned by the fleet audit route. */
export const SecurityEventSchema = e.object({
  _id: IdField(),
  action: e.string().max(60),
  accountId: NullableRef(),
  sessionId: NullableRef(),
  targetType: NullableText(40),
  targetId: NullableText(120),
  requestId: NullableText(80),
  at: e.date(),
  purgeAt: e.date(),
  ...Timestamps(),
});

export const SecurityEventModel = Mongo.model(
  "securityEvent",
  SecurityEventSchema,
);

/** Attempt counters that survive a restart (§3.10). */
export const RateCounterSchema = e.object({
  _id: IdField(),
  key: e.string().max(200),
  count: e.number().int(),
  expiresAt: e.date(),
  ...Timestamps(),
});

export const RateCounterModel = Mongo.model("rateCounter", RateCounterSchema);

const IndexSpecs: Array<[any, any[]]> = [
  [AccountModel, [
    {
      key: { username: 1 },
      name: "account_username_unique",
      unique: true,
      partialFilterExpression: { username: { $type: "string" } },
    },
    {
      key: { email: 1, emailVerified: 1 },
      name: "account_verified_email_unique",
      unique: true,
      partialFilterExpression: {
        emailVerified: true,
        email: { $type: "string" },
      },
    },
    {
      key: { pendingExpiresAt: 1 },
      name: "account_pending_ttl",
      expireAfterSeconds: 0,
    },
    {
      key: { deletionStartedAt: 1 },
      name: "account_deletion_started",
      partialFilterExpression: { deletionStartedAt: { $type: "date" } },
    },
  ]],
  [SessionModel, [
    { key: { accountId: 1, revokedAt: 1 }, name: "session_account" },
    { key: { purgeAt: 1 }, name: "session_ttl", expireAfterSeconds: 0 },
  ]],
  [RefreshTokenModel, [
    { key: { tokenHash: 1 }, name: "session_token_hash", unique: true },
    { key: { sessionId: 1 }, name: "session_token_session" },
    { key: { purgeAt: 1 }, name: "session_token_ttl", expireAfterSeconds: 0 },
  ]],
  [ChallengeModel, [
    { key: { challengeId: 1 }, name: "challenge_id_unique", unique: true },
    { key: { accountId: 1, purpose: 1 }, name: "challenge_account" },
    {
      key: { identifierKey: 1, sentAt: -1 },
      name: "challenge_identifier",
    },
    { key: { purgeAt: 1 }, name: "challenge_ttl", expireAfterSeconds: 0 },
  ]],
  [ResetTokenModel, [
    { key: { tokenHash: 1 }, name: "reset_token_hash", unique: true },
    { key: { accountId: 1 }, name: "reset_token_account" },
    { key: { purgeAt: 1 }, name: "reset_token_ttl", expireAfterSeconds: 0 },
  ]],
  [InvitationModel, [
    { key: { accountId: 1 }, name: "invitation_account", unique: true },
    { key: { expiresAt: 1 }, name: "invitation_ttl", expireAfterSeconds: 0 },
  ]],
  [SecurityEventModel, [
    { key: { accountId: 1, at: -1 }, name: "security_event_account" },
    { key: { purgeAt: 1 }, name: "security_event_ttl", expireAfterSeconds: 0 },
  ]],
  [RateCounterModel, [
    { key: { key: 1 }, name: "rate_counter_key", unique: true },
    { key: { expiresAt: 1 }, name: "rate_counter_ttl", expireAfterSeconds: 0 },
  ]],
];

let Ensured: Promise<void> | null = null;

/**
 * Uniqueness and one-time use rely on these indexes, so account routes wait
 * for them and fail while they cannot be created.
 *
 * Owner decision F3: the index of the earlier email login is dropped, because
 * it would stop two unconfirmed accounts from holding the same address (§6.3).
 */
export const ensureAccountIndexes = (): Promise<void> =>
  Ensured ??= (async () => {
    await AccountModel.collection.dropIndex("account_email_unique").catch(
      (error: any) => {
        // 26/27: the collection or the index does not exist.
        if (![26, 27].includes(error?.code)) throw error;
      },
    );
    for (const [Model, Specs] of IndexSpecs) {
      await Model.collection.createIndexes(Specs);
    }
  })().catch((error) => {
    Ensured = null;
    throw error;
  });

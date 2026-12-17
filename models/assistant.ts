// deno-lint-ignore-file no-explicit-any
import e from "validator";
import { Mongo, ObjectId } from "mongo";

/**
 * Storage for the AI Vehicle Assistant
 * (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md).
 *
 * Every document carries `vehicleKey` (`vehicle:<serverId>`) and, when the
 * caller is authenticated, `account`. Queries always filter by both
 * (see helpers/assistant-access.ts `ownerScope`), so one vehicle's or one
 * user's conversations can never be read through another.
 */

const IdField = e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const AccountField = e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const NullableDate = () => e.optional(e.or([e.date(), e.null()]));
const NullableString = () => e.optional(e.or([e.string(), e.null()]));

const TimestampFields = {
  createdAt: e.optional(e.date()).default(() => new Date()),
  updatedAt: e.optional(e.date()).default(() => new Date()),
};

/** Index specs per model, kept so they can be re-applied (see below). */
const IndexSpecs: Array<[any, any[]]> = [];

const indexed = (model: any, ...specs: any[]) => {
  IndexSpecs.push([model, specs]);
  model.createIndex(...specs);
};

let IndexesEnsured: Promise<void> | null = null;

/**
 * Await the assistant indexes once per process before the first assistant
 * request. Model indexes are created asynchronously after the database
 * connects, so a server that has just started accepts requests before its
 * unique indexes exist; for that window idempotency and "one request per id"
 * would not be enforced. Creating an existing index is a no-op.
 * `extra` adds indexes of shared collections the assistant relies on.
 */
export const ensureAssistantIndexes = (
  extra: Array<[any, any[]]> = [],
): Promise<void> =>
  IndexesEnsured ??= (async () => {
    for (const [Model, Specs] of [...IndexSpecs, ...extra]) {
      try {
        await Model.collection.createIndexes(Specs);
      } catch (error) {
        // Logged, not thrown: a conflicting legacy index must not take the
        // API down; it is reported for the operator to resolve.
        console.error(JSON.stringify({
          event: "assistant.index_failed",
          collection: Model.name,
          error: (error as any)?.codeName ?? (error as Error)?.name,
        }));
      }
    }
  })();

const touchUpdatedAt = (model: { pre: (...args: any[]) => unknown }) =>
  model.pre("update", (details: any) => {
    details.updates.$set = {
      ...details.updates.$set,
      updatedAt: new Date(),
    };
  });

export const AssistantLanguages = ["ar", "en"] as const;

export const AssistantMessageStatuses = [
  "pending",
  "streaming",
  "completed",
  "failed",
  "cancelled",
  "incomplete",
] as const;

export const AssistantRequestStatuses = [
  "pending",
  "processing",
  "streaming",
  "completed",
  "failed",
  "cancelled",
] as const;

export const AssistantStages = [
  "queued",
  "retrieving_context",
  "analyzing",
  "generating",
  "validating",
] as const;

export const AssistantFeedbackTypes = [
  "helpful",
  "not_helpful",
  "incorrect_information",
  "missing_information",
] as const;

/* -------------------------------------------------------------------------- */
/* Conversations                                                              */
/* -------------------------------------------------------------------------- */

export const AssistantConversationSchema = e.object({
  _id: IdField,
  conversationId: e.string().min(1).max(128),
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  title: e.string().max(120),
  language: e.in([...AssistantLanguages]),
  source: NullableString(),
  lastMessageAt: NullableDate(),
  lastMessagePreview: NullableString(),
  messageCount: e.optional(e.number().int().min(0)).default(0),
  // Highest turn number used; a user message and its answer share a turn.
  turnCount: e.optional(e.number().int().min(0)).default(0),
  // One running request per conversation (§18.1, 409 CONVERSATION_BUSY).
  activeRequestId: NullableString(),
  activeSince: NullableDate(),
  // Rolling summary of turns older than the verbatim window (§10).
  summary: e.optional(e.or([e.null(), e.any()])),
  // Set on deletion: content is purged and the tombstone expires (A5).
  deletedAt: NullableDate(),
  expiresAt: NullableDate(),
  ...TimestampFields,
});

export const AssistantConversationModel = Mongo.model(
  "assistantConversation",
  AssistantConversationSchema,
);
touchUpdatedAt(AssistantConversationModel);

indexed(AssistantConversationModel, {
  key: { conversationId: 1 },
  name: "assistant_conversation_id_unique",
  unique: true,
}, {
  key: { vehicleKey: 1, account: 1, deletedAt: 1, lastMessageAt: -1 },
  name: "assistant_conversation_vehicle_time",
}, {
  key: { expiresAt: 1 },
  name: "assistant_conversation_ttl",
  expireAfterSeconds: 0,
  partialFilterExpression: { expiresAt: { $type: "date" } },
});

/* -------------------------------------------------------------------------- */
/* Messages                                                                   */
/* -------------------------------------------------------------------------- */

export const AssistantMessageSchema = e.object({
  _id: IdField,
  messageId: e.string().min(1).max(128),
  conversationId: e.string().min(1).max(128),
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  role: e.in(["user", "assistant"] as const),
  turn: e.number().int().min(1),
  requestId: NullableString(),
  status: e.in([...AssistantMessageStatuses]),
  content: e.optional(e.string().max(20000)).default(""),
  // Validated structured answer fields (§6.2), assistant messages only.
  answer: e.optional(e.or([e.null(), e.any()])),
  // User messages: echoed attachments, references and the live snapshot
  // stored for traceability only (§16 — never as sensor history).
  attachments: e.optional(e.array(e.any()).max(40)).default([]),
  context: e.optional(e.or([e.null(), e.any()])),
  liveData: e.optional(e.or([e.null(), e.any()])),
  // User messages: the answer length the question asked for; regenerate
  // reuses it (AI_DIAGNOSTICS_AND_ASSISTANT_BACKEND_REQUIREMENTS.md §5.1).
  responseMode: e.optional(e.in(["concise", "detailed"])),
  feedback: NullableString(),
  errorMessage: NullableString(),
  // A regeneration in progress is hidden until it completes; the answer it
  // replaces is then marked superseded and leaves the thread (A9).
  hidden: e.optional(e.boolean()).default(false),
  supersededAt: NullableDate(),
  supersededBy: NullableString(),
  ...TimestampFields,
});

export const AssistantMessageModel = Mongo.model(
  "assistantMessage",
  AssistantMessageSchema,
);
touchUpdatedAt(AssistantMessageModel);

indexed(AssistantMessageModel, {
  key: { messageId: 1 },
  name: "assistant_message_id_unique",
  unique: true,
}, {
  key: { conversationId: 1, turn: -1, role: 1, createdAt: -1 },
  name: "assistant_message_thread",
}, {
  key: { vehicleKey: 1, account: 1, createdAt: -1 },
  name: "assistant_message_vehicle_time",
});

/* -------------------------------------------------------------------------- */
/* Requests (status, idempotency, quotas)                                     */
/* -------------------------------------------------------------------------- */

export const AssistantRequestSchema = e.object({
  _id: IdField,
  requestId: e.string().min(1).max(200),
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  // Rate-limit identity: account id, or the vehicle when anonymous.
  ownerKey: e.string().min(1).max(300),
  conversationId: e.string().min(1).max(128),
  kind: e.in(["message", "regenerate"] as const),
  bodyHash: e.string().min(1).max(128),
  language: e.in([...AssistantLanguages]),
  status: e.in([...AssistantRequestStatuses]),
  stage: NullableString(),
  userMessageId: NullableString(),
  assistantMessageId: NullableString(),
  targetMessageId: NullableString(),
  // Validated MessageRequest needed to (re)run the request.
  input: e.optional(e.or([e.null(), e.any()])),
  partialContent: e.optional(e.string().max(20000)).default(""),
  error: e.optional(e.or([e.null(), e.any()])),
  attempts: e.optional(e.number().int().min(0)).default(0),
  cancelRequestedAt: NullableDate(),
  startedAt: NullableDate(),
  completedAt: NullableDate(),
  modelName: NullableString(),
  promptVersion: NullableString(),
  inputTokens: e.optional(e.or([e.number(), e.null()])),
  outputTokens: e.optional(e.or([e.number(), e.null()])),
  expiresAt: e.date(),
  ...TimestampFields,
});

export const AssistantRequestModel = Mongo.model(
  "assistantRequest",
  AssistantRequestSchema,
);
touchUpdatedAt(AssistantRequestModel);

indexed(AssistantRequestModel, {
  key: { vehicleKey: 1, requestId: 1 },
  name: "assistant_request_unique",
  unique: true,
}, {
  key: { ownerKey: 1, createdAt: -1 },
  name: "assistant_request_owner_time",
}, {
  key: { vehicleKey: 1, createdAt: -1 },
  name: "assistant_request_vehicle_time",
}, {
  key: { expiresAt: 1 },
  name: "assistant_request_ttl",
  expireAfterSeconds: 0,
});

/* -------------------------------------------------------------------------- */
/* Feedback                                                                   */
/* -------------------------------------------------------------------------- */

export const AssistantFeedbackSchema = e.object({
  _id: IdField,
  vehicleKey: e.string().min(1).max(300),
  account: AccountField,
  ownerKey: e.string().min(1).max(300),
  conversationId: e.string().min(1).max(128),
  messageId: e.string().min(1).max(128),
  feedbackType: e.in([...AssistantFeedbackTypes]),
  // Untrusted user text; never sent to the model.
  comment: NullableString(),
  modelName: NullableString(),
  promptVersion: NullableString(),
  ...TimestampFields,
});

export const AssistantFeedbackModel = Mongo.model(
  "assistantFeedback",
  AssistantFeedbackSchema,
);
touchUpdatedAt(AssistantFeedbackModel);

indexed(AssistantFeedbackModel, {
  key: { messageId: 1, ownerKey: 1 },
  name: "assistant_feedback_unique",
  unique: true,
}, {
  key: { vehicleKey: 1, createdAt: -1 },
  name: "assistant_feedback_vehicle_time",
});

/**
 * Every assistant collection keyed by `vehicleKey`. Included in
 * `ExtendedVehicleModels`, so deleting a vehicle (H7) deletes its
 * conversations, messages, requests and feedback (§19.1).
 */
export const AssistantVehicleModels = [
  AssistantConversationModel,
  AssistantMessageModel,
  AssistantRequestModel,
  AssistantFeedbackModel,
];

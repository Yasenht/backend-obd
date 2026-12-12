// deno-lint-ignore-file no-explicit-any
/**
 * Message exchange workflow of the AI Vehicle Assistant
 * (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md §7 A7–A10, §8, §18).
 *
 * - Idempotency: one stored request per (vehicle, requestId). Same body ⇒
 *   the original result or the running job; different body ⇒ 409.
 * - A failed, retryable request may be retried with the same requestId; the
 *   stored user message is reused, so no duplicate bubble appears.
 * - One running request per conversation (409 CONVERSATION_BUSY).
 * - SSE streams subscribe to the detached run; closing one never cancels it.
 */
import {
  AssistantConversationModel,
  AssistantMessageModel,
  AssistantRequestModel,
} from "@Models/assistant.ts";
import { isDuplicateKeyError, randomId } from "@Helpers/health.ts";
import { reject } from "@Helpers/health-api.ts";
import {
  assertMessageQuota,
  type AssistantAccess,
  ownerFields,
} from "@Helpers/assistant-access.ts";
import {
  assistantConfig,
  type AssistantLanguage,
  assistantText,
} from "@Helpers/assistant-config.ts";
import { presentMessage } from "@Helpers/assistant-conversation.ts";
import {
  type AssistantEvent,
  isRunInProcess,
  reconcileStaleRequest,
  startRun,
  subscribeToRun,
} from "@Jobs/assistant-runner.service.ts";

const DayMs = 24 * 60 * 60 * 1000;

export type ExchangeState =
  | "running" // active in this process
  | "processing" // active elsewhere (another instance)
  | "completed"
  | "failed"
  | "cancelled";

export interface ClaimResult {
  request: any;
  state: ExchangeState;
}

/* -------------------------------------------------------------------------- */
/* Conversation lock (§18.1: one running request per conversation)            */
/* -------------------------------------------------------------------------- */

const lockConversation = async (
  conversation: any,
  requestId: string,
  language: AssistantLanguage,
) => {
  const tryLock = async () =>
    (await AssistantConversationModel.updateOne(
      {
        conversationId: conversation.conversationId,
        deletedAt: null,
        activeRequestId: null,
      },
      { $set: { activeRequestId: requestId, activeSince: new Date() } },
    )).modifiedCount > 0;

  if (await tryLock()) return;

  const Current = await AssistantConversationModel.findOne({
    conversationId: conversation.conversationId,
  });

  if (!Current || Current.deletedAt) {
    reject(404, "NOT_FOUND", assistantText("CONVERSATION_NOT_FOUND", language));
  }

  if (Current!.activeRequestId === requestId) return;

  // The holder may be a request lost in a restart: reconcile and retry once.
  const Holder = Current!.activeRequestId
    ? await AssistantRequestModel.findOne({
      vehicleKey: conversation.vehicleKey,
      requestId: Current!.activeRequestId,
    })
    : null;

  if (Holder) await reconcileStaleRequest(Holder);
  else {
    await AssistantConversationModel.updateOne(
      {
        conversationId: conversation.conversationId,
        activeRequestId: Current!.activeRequestId,
      },
      { $set: { activeRequestId: null, activeSince: null } },
    );
  }

  if (await tryLock()) return;

  reject(
    409,
    "CONVERSATION_BUSY",
    assistantText("CONVERSATION_BUSY", language),
  );
};

const unlockConversation = (conversationId: string, requestId: string) =>
  AssistantConversationModel.updateOne(
    { conversationId, activeRequestId: requestId },
    { $set: { activeRequestId: null, activeSince: null } },
  ).catch(() => {});

/* -------------------------------------------------------------------------- */
/* Claim / replay                                                             */
/* -------------------------------------------------------------------------- */

const stateOf = (request: any): ExchangeState => {
  switch (request.status) {
    case "completed":
    case "failed":
    case "cancelled":
      return request.status;
    default:
      return isRunInProcess(request.vehicleKey, request.requestId)
        ? "running"
        : "processing";
  }
};

/** Restart a failed, retryable request with its stored input. */
const retryFailed = async (request: any, conversation: any) => {
  await lockConversation(conversation, request.requestId, request.language);

  await AssistantMessageModel.updateOne(
    { messageId: request.assistantMessageId },
    { $set: { status: "pending", content: "", errorMessage: null } },
  );

  await AssistantRequestModel.updateOne(
    { _id: request._id, status: "failed" },
    {
      $set: {
        status: "pending",
        stage: "queued",
        error: null,
        partialContent: "",
        completedAt: null,
      },
    },
  );

  startRun(request.vehicleKey, request.requestId);

  return await AssistantRequestModel.findOne({ _id: request._id });
};

const replay = async (
  existing: any,
  bodyHash: string,
  conversation: any,
  language: AssistantLanguage,
): Promise<ClaimResult> => {
  if (
    existing.bodyHash !== bodyHash ||
    existing.conversationId !== conversation.conversationId
  ) {
    reject(
      409,
      "IDEMPOTENCY_KEY_REUSED",
      assistantText("IDEMPOTENCY_KEY_REUSED", language),
      "requestId",
    );
  }

  let Request = await reconcileStaleRequest(existing);

  if (
    Request.status === "failed" && Request.error?.retryable && Request.input
  ) {
    Request = await retryFailed(Request, conversation);
  }

  return { request: Request, state: stateOf(Request) };
};

export interface ClaimInput {
  access: AssistantAccess;
  conversation: any;
  kind: "message" | "regenerate";
  requestId: string;
  bodyHash: string;
  language: AssistantLanguage;
  /** Validated context + liveData + answer mode used by the run. */
  input: {
    context: any;
    liveData: any;
    responseMode?: "concise" | "detailed";
  };
  /** message kind: the user message to store. */
  userMessage?: { content: string; attachments: any[] };
  /** regenerate kind: the answer being replaced and its question. */
  target?: { assistantMessage: any; userMessage: any };
}

export const claimExchange = async (
  claim: ClaimInput,
): Promise<ClaimResult> => {
  const { access, conversation, requestId, language } = claim;
  const Filter = { vehicleKey: access.vehicleKey, requestId };

  const Existing = await AssistantRequestModel.findOne(Filter);
  if (Existing) {
    return await replay(Existing, claim.bodyHash, conversation, language);
  }

  await assertMessageQuota(access, language);

  try {
    await lockConversation(conversation, requestId, language);
  } catch (error) {
    // An identical request may have claimed the lock a moment ago.
    const Concurrent = await AssistantRequestModel.findOne(Filter);
    if (Concurrent) {
      return await replay(Concurrent, claim.bodyHash, conversation, language);
    }
    throw error;
  }

  const AssistantMessageId = randomId("msg");
  let UserMessageId = claim.target?.userMessage.messageId ?? null;
  let Turn = claim.target?.userMessage.turn ?? 0;
  const Created: string[] = [];

  try {
    if (claim.kind === "message") {
      // Safe without a transaction: the conversation lock is held.
      const Fresh = await AssistantConversationModel.findOne({
        conversationId: conversation.conversationId,
      });
      Turn = (Fresh?.turnCount ?? 0) + 1;
      await AssistantConversationModel.updateOne(
        { conversationId: conversation.conversationId },
        { $set: { turnCount: Turn } },
      );

      UserMessageId = randomId("msg");
    }

    await AssistantRequestModel.create({
      ...ownerFields(access),
      requestId,
      ownerKey: access.ownerKey,
      conversationId: conversation.conversationId,
      kind: claim.kind,
      bodyHash: claim.bodyHash,
      language,
      status: "pending",
      stage: "queued",
      userMessageId: UserMessageId,
      assistantMessageId: AssistantMessageId,
      targetMessageId: claim.target?.assistantMessage.messageId ?? null,
      input: claim.input,
      expiresAt: new Date(Date.now() + assistantConfig().retentionDays * DayMs),
    });

    if (claim.kind === "message") {
      await AssistantMessageModel.create({
        ...ownerFields(access),
        messageId: UserMessageId!,
        conversationId: conversation.conversationId,
        role: "user",
        turn: Turn,
        requestId,
        status: "completed",
        content: claim.userMessage!.content,
        attachments: claim.userMessage!.attachments,
        // Kept for regeneration and traceability only (§16).
        context: claim.input.context,
        liveData: claim.input.liveData,
        responseMode: claim.input.responseMode ?? "concise",
      });
      Created.push(UserMessageId!);
    }

    await AssistantMessageModel.create({
      ...ownerFields(access),
      messageId: AssistantMessageId,
      conversationId: conversation.conversationId,
      role: "assistant",
      turn: Turn,
      requestId,
      status: "pending",
      content: "",
      hidden: claim.kind === "regenerate",
    });
    Created.push(AssistantMessageId);

    await AssistantConversationModel.updateOne(
      { conversationId: conversation.conversationId },
      { $set: { lastMessageAt: new Date() } },
    );
  } catch (error) {
    if (Created.length) {
      await AssistantMessageModel.deleteMany({ messageId: { $in: Created } })
        .catch(() => {});
    }
    await unlockConversation(conversation.conversationId, requestId);

    if (isDuplicateKeyError(error)) {
      const Concurrent = await AssistantRequestModel.findOne(Filter);
      if (Concurrent) {
        return await replay(Concurrent, claim.bodyHash, conversation, language);
      }
    }

    throw error;
  }

  startRun(access.vehicleKey, requestId);

  const Request = await AssistantRequestModel.findOne(Filter);
  return { request: Request, state: stateOf(Request) };
};

/* -------------------------------------------------------------------------- */
/* Presentation                                                               */
/* -------------------------------------------------------------------------- */

/** §6.9 Exchange. */
export const presentExchange = async (request: any) => {
  const Ids = [request.userMessageId, request.assistantMessageId].filter(
    Boolean,
  );
  const Messages = await AssistantMessageModel.find({
    vehicleKey: request.vehicleKey,
    messageId: { $in: Ids },
  });
  const User = Messages.find((item: any) =>
    item.messageId === request.userMessageId
  );
  const Assistant = Messages.find((item: any) =>
    item.messageId === request.assistantMessageId
  );
  const Status = ["completed", "failed", "cancelled"].includes(request.status)
    ? request.status
    : request.status === "pending"
    ? "pending"
    : "processing";

  return {
    requestId: request.requestId,
    status: Status,
    conversationId: request.conversationId,
    ...(request.kind === "message" && User
      ? { userMessage: presentMessage(User) }
      : {}),
    ...(Assistant && ["completed", "failed", "cancelled"].includes(Status)
      ? { assistantMessage: presentMessage(Assistant) }
      : {}),
    ...(request.error ? { error: request.error } : {}),
  };
};

/** HTTP status for a failed request answered as JSON (§17). */
export const failureStatus = (code: string | undefined) => {
  switch (code) {
    case "AI_PROVIDER_UNAVAILABLE":
    case "CONTEXT_UNAVAILABLE":
      return 503;
    case "AI_OUTPUT_INVALID":
      return 502;
    case "TIMEOUT":
      return 504;
    case "NOT_FOUND":
      return 404;
    default:
      return 500;
  }
};

/* -------------------------------------------------------------------------- */
/* SSE (§8)                                                                   */
/* -------------------------------------------------------------------------- */

const Encoder = new TextEncoder();

export const sseFrame = (event: AssistantEvent) =>
  `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;

/** Events equivalent to a stored, finished request. */
export const storedEvents = async (request: any): Promise<AssistantEvent[]> => {
  const Base = { requestId: request.requestId };
  const Events: AssistantEvent[] = [];
  const Exchange = await presentExchange(request);

  Events.push({
    event: "ack",
    data: {
      ...Base,
      conversationId: request.conversationId,
      userMessageId: request.userMessageId,
      assistantMessageId: request.assistantMessageId,
      ...(Exchange.userMessage ? { userMessage: Exchange.userMessage } : {}),
    },
  });

  if (request.status === "completed" && Exchange.assistantMessage) {
    Events.push({
      event: "message",
      data: { ...Base, message: Exchange.assistantMessage },
    });
    Events.push({ event: "done", data: Base });
  } else {
    const Error = request.error ?? {
      code: request.status === "cancelled" ? "CANCELLED" : "INTERNAL_ERROR",
      message: assistantText(
        request.status === "cancelled" ? "CANCELLED" : "INTERNAL_ERROR",
        request.language,
      ),
      retryable: request.status !== "cancelled",
    };
    Events.push({ event: "error", data: { ...Base, ...Error } });
  }

  return Events;
};

/**
 * Build the SSE body for a request: replays stored events of a finished
 * request, or subscribes to the running job. Heartbeats every
 * `heartbeatMs`; the stream ends after `done` or `error`.
 */
export const createEventStream = async (request: any) => {
  const Finished = ["completed", "failed", "cancelled"].includes(
    request.status,
  );
  let Subscription: ReturnType<typeof subscribeToRun> = null;
  let Heartbeat: ReturnType<typeof setInterval> | undefined;
  let Closed = false;
  const Initial: AssistantEvent[] = Finished ? await storedEvents(request) : [];

  return new ReadableStream<Uint8Array>({
    start: async (controller) => {
      const close = () => {
        if (Closed) return;
        Closed = true;
        clearInterval(Heartbeat);
        Subscription?.unsubscribe();
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      };

      const send = (event: AssistantEvent) => {
        if (Closed) return;
        try {
          controller.enqueue(Encoder.encode(sseFrame(event)));
        } catch {
          return close();
        }
        if (event.event === "done" || event.event === "error") close();
      };

      if (Finished) {
        Initial.forEach(send);
        return close();
      }

      Subscription = subscribeToRun(
        request.vehicleKey,
        request.requestId,
        send,
      );

      if (!Subscription) {
        // The run ended between the claim and the subscription.
        const Stored = await AssistantRequestModel.findOne({
          _id: request._id,
        });
        (await storedEvents(Stored ?? request)).forEach(send);
        return close();
      }

      Heartbeat = setInterval(() => {
        if (Closed) return;
        try {
          controller.enqueue(Encoder.encode(": ping\n\n"));
        } catch {
          close();
        }
      }, assistantConfig().heartbeatMs);

      for (const Event of Subscription.events) send(Event);
    },
    cancel: () => {
      // Client disconnect: stop sending, keep generating (§8.6).
      Closed = true;
      clearInterval(Heartbeat);
      Subscription?.unsubscribe();
    },
  });
};

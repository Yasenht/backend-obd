// deno-lint-ignore-file no-explicit-any
/**
 * Request runner for the AI Vehicle Assistant
 * (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md §7 A7–A10, A13, A14, §8, §11).
 *
 * One run per (vehicle, requestId). A run is detached from the HTTP request
 * that started it: closing a stream never cancels it (§8.6), and a replay
 * of the same request joins the running job instead of starting a second
 * generation. Events are buffered so a late subscriber receives the full
 * sequence (ack → status* → delta* → message → done).
 *
 * The database is the source of truth: A7/A13 read the stored request, and
 * a cancellation written by another instance is picked up while streaming.
 *
 * This module has no default export, so the job loader does not run it.
 */
import {
  AssistantConversationModel,
  AssistantMessageModel,
  AssistantRequestModel,
} from "@Models/assistant.ts";
import {
  assistantConfig,
  type AssistantLanguage,
  type AssistantMessageKey,
  type AssistantResponseMode,
  assistantText,
  sanitizeModelText,
  truncate,
} from "@Helpers/assistant-config.ts";
import { accessForStored, isFleetKey } from "@Helpers/assistant-access.ts";
import { buildFleetAssistantContext } from "@Helpers/fleet-assistant.ts";
import {
  buildVehicleContext,
  type VehicleContext,
} from "@Helpers/assistant-context.ts";
import {
  InvalidModelOutput,
  namesVehicle,
  normalizeAssistantOutput,
} from "@Helpers/assistant-output.ts";
import {
  loadRecentTurns,
  presentMessage,
  previewOf,
  refreshSummary,
  threadFilter,
} from "@Helpers/assistant-conversation.ts";
import {
  AssistantPromptVersion,
  buildAssistantPrompt,
  ContentStreamExtractor,
  getAssistantModelProvider,
  ModelError,
  repairPrompt,
} from "@Jobs/assistant-model.service.ts";

export type AssistantEventName =
  | "ack"
  | "status"
  | "delta"
  | "message"
  | "error"
  | "done";

export interface AssistantEvent {
  event: AssistantEventName;
  data: Record<string, unknown>;
}

interface Run {
  abort: AbortController;
  events: AssistantEvent[];
  listeners: Set<(event: AssistantEvent) => void>;
  promise: Promise<void>;
}

const Runs = new Map<string, Run>();

const runKey = (vehicleKey: string, requestId: string) =>
  `${vehicleKey}\u0000${requestId}`;

export const isRunInProcess = (vehicleKey: string, requestId: string) =>
  Runs.has(runKey(vehicleKey, requestId));

/** Number of runs in this process (tests, metrics). */
export const activeRunCount = () => Runs.size;

/**
 * Subscribe to a run. Returns the events emitted so far and an unsubscribe
 * function, or `null` when the run is not active in this process.
 */
export const subscribeToRun = (
  vehicleKey: string,
  requestId: string,
  listener: (event: AssistantEvent) => void,
) => {
  const Active = Runs.get(runKey(vehicleKey, requestId));
  if (!Active) return null;

  Active.listeners.add(listener);

  return {
    events: [...Active.events],
    unsubscribe: () => Active.listeners.delete(listener),
  };
};

/** Abort a run of this process. Returns false when it is not running here. */
export const cancelRun = (vehicleKey: string, requestId: string) => {
  const Active = Runs.get(runKey(vehicleKey, requestId));
  if (!Active) return false;
  Active.abort.abort();
  return true;
};

/** Resolve `true` when the run finished within `ms`, else `false`. */
export const waitForRun = async (
  vehicleKey: string,
  requestId: string,
  ms: number,
) => {
  const Active = Runs.get(runKey(vehicleKey, requestId));
  if (!Active) return true;

  let Timer: ReturnType<typeof setTimeout> | undefined;
  const Finished = await Promise.race([
    Active.promise.then(() => true, () => true),
    new Promise<boolean>((resolve) => {
      Timer = setTimeout(() => resolve(false), ms);
    }),
  ]);
  clearTimeout(Timer);
  return Finished;
};

/** Start (or join) the run of a stored request. */
export const startRun = (vehicleKey: string, requestId: string) => {
  const Key = runKey(vehicleKey, requestId);
  const Existing = Runs.get(Key);
  if (Existing) return Existing.promise;

  const Active: Run = {
    abort: new AbortController(),
    events: [],
    listeners: new Set(),
    promise: Promise.resolve(),
  };

  const emit = (event: AssistantEventName, data: Record<string, unknown>) => {
    const Item = { event, data: { requestId, ...data } };
    Active.events.push(Item);
    for (const Listener of Active.listeners) {
      try {
        Listener(Item);
      } catch {
        // A broken subscriber never stops the run.
      }
    }
  };

  Runs.set(Key, Active);

  Active.promise = executeRun(vehicleKey, requestId, Active, emit)
    .catch((error) => {
      console.error(
        JSON.stringify({
          event: "assistant.run_crashed",
          requestId,
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
    })
    .finally(() => {
      Runs.delete(Key);
      Active.listeners.clear();
    });

  return Active.promise;
};

/* -------------------------------------------------------------------------- */
/* Failure handling                                                           */
/* -------------------------------------------------------------------------- */

interface Failure {
  code: string;
  messageKey: AssistantMessageKey;
  retryable: boolean;
  cancelled?: boolean;
}

const failureFor = (error: unknown): Failure => {
  if (error instanceof ModelError) {
    switch (error.code) {
      case "CANCELLED":
        return {
          code: "CANCELLED",
          messageKey: "CANCELLED",
          retryable: false,
          cancelled: true,
        };
      case "AI_NOT_CONFIGURED":
        return {
          code: "AI_PROVIDER_UNAVAILABLE",
          messageKey: "AI_NOT_CONFIGURED",
          retryable: false,
        };
      case "TIMEOUT":
        return { code: "TIMEOUT", messageKey: "TIMEOUT", retryable: true };
      default:
        return {
          code: "AI_PROVIDER_UNAVAILABLE",
          messageKey: "AI_PROVIDER_UNAVAILABLE",
          retryable: true,
        };
    }
  }

  if (error instanceof InvalidModelOutput || error instanceof SyntaxError) {
    return {
      code: "AI_OUTPUT_INVALID",
      messageKey: "AI_OUTPUT_INVALID",
      retryable: true,
    };
  }

  if ((error as any)?.assistantCode === "CONTEXT_UNAVAILABLE") {
    return {
      code: "CONTEXT_UNAVAILABLE",
      messageKey: "CONTEXT_UNAVAILABLE",
      retryable: true,
    };
  }

  return {
    code: "INTERNAL_ERROR",
    messageKey: "INTERNAL_ERROR",
    retryable: true,
  };
};

const releaseConversation = (conversationId: string, requestId: string) =>
  AssistantConversationModel.updateOne(
    { conversationId, activeRequestId: requestId },
    { $set: { activeRequestId: null, activeSince: null } },
  ).catch(() => {});

/**
 * Mark a request that is no longer running anywhere as failed (retryable),
 * e.g. after a server restart. Returns the refreshed request.
 */
export const reconcileStaleRequest = async (request: any) => {
  if (!["pending", "processing", "streaming"].includes(request.status)) {
    return request;
  }
  if (isRunInProcess(request.vehicleKey, request.requestId)) return request;

  const Age = Date.now() - new Date(request.updatedAt).getTime();
  if (Age < assistantConfig().staleRequestMs) return request;

  const Language = request.language as AssistantLanguage;
  const Cancelled = !!request.cancelRequestedAt;
  const Error = Cancelled
    ? {
      code: "CANCELLED",
      message: assistantText("CANCELLED", Language),
      retryable: false,
    }
    : {
      code: "INTERNAL_ERROR",
      message: assistantText("INTERNAL_ERROR", Language),
      retryable: true,
    };

  await AssistantRequestModel.updateOne(
    { _id: request._id, status: request.status },
    {
      $set: {
        status: Cancelled ? "cancelled" : "failed",
        error: Error,
        completedAt: new Date(),
      },
    },
  );

  if (request.assistantMessageId) {
    await AssistantMessageModel.updateOne(
      {
        messageId: request.assistantMessageId,
        status: { $in: ["pending", "streaming"] },
      },
      {
        $set: {
          status: Cancelled
            ? "cancelled"
            : request.partialContent
            ? "incomplete"
            : "failed",
          content: request.partialContent ?? "",
          errorMessage: Cancelled ? null : Error.message,
        },
      },
    );
  }

  await releaseConversation(request.conversationId, request.requestId);

  return await AssistantRequestModel.findOne({ _id: request._id }) ?? request;
};

/* -------------------------------------------------------------------------- */
/* Run                                                                        */
/* -------------------------------------------------------------------------- */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Hide a trailing, not yet closed `<…` so a tag never leaks mid-stream. */
const safePrefix = (decoded: string) => {
  const Open = decoded.lastIndexOf("<");
  const Body = Open >= 0 && decoded.indexOf(">", Open) < 0
    ? decoded.slice(0, Open)
    : decoded;
  return sanitizeModelText(Body);
};

const executeRun = async (
  vehicleKey: string,
  requestId: string,
  run: Run,
  emit: (event: AssistantEventName, data: Record<string, unknown>) => void,
) => {
  const Request: any = await AssistantRequestModel.findOne({
    vehicleKey,
    requestId,
  });
  if (!Request || ["completed", "cancelled"].includes(Request.status)) return;

  const Config = assistantConfig();
  const Language = Request.language as AssistantLanguage;
  const Started = Date.now();
  const Input = Request.input ?? {};
  // AI_DIAGNOSTICS §5.1; requests stored before the mode existed: concise.
  const Mode: AssistantResponseMode = Input.responseMode === "detailed"
    ? "detailed"
    : "concise";

  const [Conversation, UserMessage]: any[] = await Promise.all([
    AssistantConversationModel.findOne({
      conversationId: Request.conversationId,
      vehicleKey,
      deletedAt: null,
    }),
    AssistantMessageModel.findOne({
      messageId: Request.userMessageId,
      vehicleKey,
    }),
  ]);

  if (!Conversation || !UserMessage) {
    await AssistantRequestModel.updateOne({ _id: Request._id }, {
      $set: {
        status: "failed",
        error: {
          code: "NOT_FOUND",
          message: assistantText("CONVERSATION_NOT_FOUND", Language),
          retryable: false,
        },
        completedAt: new Date(),
      },
    });
    return;
  }

  emit("ack", {
    conversationId: Request.conversationId,
    userMessageId: Request.userMessageId,
    assistantMessageId: Request.assistantMessageId,
    ...(Request.kind === "message"
      ? { userMessage: presentMessage(UserMessage) }
      : {}),
  });

  const setStage = async (
    stage: string,
    status: "processing" | "streaming" = "processing",
  ) => {
    emit("status", { stage });
    await AssistantRequestModel.updateOne(
      { _id: Request._id },
      { $set: { stage, status } },
    );
  };

  await AssistantRequestModel.updateOne(
    { _id: Request._id },
    {
      $set: {
        status: "processing",
        stage: "queued",
        error: null,
        startedAt: new Date(),
      },
      $inc: { attempts: 1 },
    },
  );

  let Partial = "";
  let Seq = 0;
  let Context: VehicleContext | null = null;
  let ModelName: string | null = null;
  let Tokens = { input: null as number | null, output: null as number | null };

  /* ---- cancellation written by any instance (A14) --------------------- */

  let LastCancelCheck = 0;
  const checkCancelled = async (force = false) => {
    if (run.abort.signal.aborted) throw new ModelError("CANCELLED");
    if (!force && Date.now() - LastCancelCheck < 2000) return;
    LastCancelCheck = Date.now();
    const Current = await AssistantRequestModel.findOne({ _id: Request._id })
      .project({ cancelRequestedAt: 1 });
    // A deleted request (conversation deleted) is cancelled too.
    if (!Current || Current.cancelRequestedAt) {
      run.abort.abort();
      throw new ModelError("CANCELLED");
    }
  };

  try {
    /* ---- retrieving_context ------------------------------------------ */

    await setStage("retrieving_context");
    const LiveData = Input.liveData ?? { available: false, reason: null };
    const LiveCurrent = Request.kind === "message" ||
      (LiveData.available &&
        Date.now() - new Date(LiveData.capturedAt).getTime() < 2 * 60_000);

    try {
      Context = isFleetKey(vehicleKey)
        ? await buildFleetAssistantContext(
          vehicleKey,
          Request.account ?? null,
          { message: UserMessage.content, language: Language },
        )
        : await buildVehicleContext(
          await accessForStored(vehicleKey, Request.account ?? null),
          {
            message: UserMessage.content,
            language: Language,
            context: Input.context,
            liveData: LiveData,
            liveCurrent: LiveCurrent,
          },
        );
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "assistant.context_failed",
          requestId,
          error: (error as Error)?.name,
        }),
      );
      throw Object.assign(new Error("context"), {
        assistantCode: "CONTEXT_UNAVAILABLE",
      });
    }

    await checkCancelled(true);

    /* ---- analyzing ---------------------------------------------------- */

    await setStage("analyzing");
    let Summary = await refreshSummary(Conversation, UserMessage.turn);
    let Turns = await loadRecentTurns(
      Request.conversationId,
      UserMessage.turn,
    );
    // Earlier turns about vehicles the caller can no longer reach stay out.
    const Hidden = Context.hiddenNames;
    if (Hidden?.length) {
      Turns = Turns.filter((turn) => !namesVehicle(turn.text, Hidden));
      if (namesVehicle(JSON.stringify(Summary ?? ""), Hidden)) Summary = null;
    }
    const Prompt = buildAssistantPrompt({
      context: Context,
      question: UserMessage.content,
      language: Language,
      summary: Summary,
      turns: Turns,
      responseMode: Mode,
    });

    /* ---- generating --------------------------------------------------- */

    await setStage("generating");
    const Provider = getAssistantModelProvider();

    const generate = async (prompt: string, stream: boolean) => {
      const Timeout = AbortSignal.timeout(Config.modelTimeoutMs);
      const Signal = AbortSignal.any([run.abort.signal, Timeout]);
      const Extractor = new ContentStreamExtractor();
      let LastPersist = 0;

      try {
        return await Provider.generate({
          systemInstruction: Prompt.systemInstruction,
          prompt,
          signal: Signal,
          maxOutputTokens: Mode === "detailed"
            ? Config.maxOutputTokensDetailed
            : Config.maxOutputTokens,
          onText: !stream ? undefined : (chunk) => {
            const Safe = safePrefix(Extractor.feed(chunk));

            if (Safe.length > Partial.length && Safe.startsWith(Partial)) {
              const Delta = Safe.slice(Partial.length);
              Partial = Safe;
              Seq++;
              emit("delta", { seq: Seq, text: Delta });

              if (Date.now() - LastPersist > 2000) {
                LastPersist = Date.now();
                AssistantRequestModel.updateOne(
                  { _id: Request._id },
                  {
                    $set: {
                      status: "streaming",
                      partialContent: truncate(Partial, 20000, ""),
                    },
                  },
                ).catch(() => {});
                AssistantMessageModel.updateOne(
                  { messageId: Request.assistantMessageId },
                  {
                    $set: {
                      status: "streaming",
                      content: truncate(Partial, 20000, ""),
                    },
                  },
                ).catch(() => {});
              }
            }

            // Aborts the run itself when a cancellation is stored; a failed
            // poll is ignored and retried on the next chunk.
            checkCancelled().catch(() => {});
          },
        });
      } catch (error) {
        if (error instanceof ModelError && error.code === "CANCELLED") {
          if (!run.abort.signal.aborted && Timeout.aborted) {
            throw new ModelError("TIMEOUT");
          }
        }
        throw error;
      }
    };

    let Result;
    try {
      Result = await generate(Prompt.prompt, true);
    } catch (error) {
      // §11: provider errors are retried once — only if nothing was streamed,
      // so the delta prefix rule (§8.4) still holds.
      if (
        error instanceof ModelError &&
        error.code === "AI_PROVIDER_UNAVAILABLE" && Seq === 0
      ) {
        await sleep(1500);
        await checkCancelled(true);
        Result = await generate(Prompt.prompt, true);
      } else {
        throw error;
      }
    }

    ModelName = Result.modelName;
    Tokens = { input: Result.inputTokens, output: Result.outputTokens };

    /* ---- validating ---------------------------------------------------- */

    await checkCancelled(true);
    await setStage("validating");

    let Answer;
    try {
      Answer = normalizeAssistantOutput(
        JSON.parse(Result.text),
        Context,
        Mode,
      );
    } catch (error) {
      if (
        !(error instanceof InvalidModelOutput || error instanceof SyntaxError)
      ) throw error;

      // One repair attempt (§11). Not streamed: the final message is
      // authoritative and replaces any streamed text.
      const Repaired = await generate(
        repairPrompt(Prompt.prompt, (error as Error).message),
        false,
      );
      Answer = normalizeAssistantOutput(
        JSON.parse(Repaired.text),
        Context,
        Mode,
      );
      Tokens = {
        input: (Tokens.input ?? 0) + (Repaired.inputTokens ?? 0),
        output: (Tokens.output ?? 0) + (Repaired.outputTokens ?? 0),
      };
    }

    await checkCancelled(true);

    /* ---- store -------------------------------------------------------- */

    const {
      content: Content,
      rejectedActions: RejectedActions,
      removedSections: RemovedSections,
      ...Structured
    } = Answer;

    await AssistantMessageModel.updateOne(
      { messageId: Request.assistantMessageId },
      {
        $set: {
          status: "completed",
          content: Content,
          answer: Structured,
          errorMessage: null,
          hidden: false,
        },
      },
    );

    if (Request.kind === "regenerate" && Request.targetMessageId) {
      await AssistantMessageModel.updateOne(
        { messageId: Request.targetMessageId, vehicleKey },
        {
          $set: {
            supersededAt: new Date(),
            supersededBy: Request.assistantMessageId,
          },
        },
      );
    }

    const MessageCount = await AssistantMessageModel.countDocuments(
      threadFilter(Request.conversationId),
    );

    await AssistantConversationModel.updateOne(
      { conversationId: Request.conversationId },
      {
        $set: {
          lastMessageAt: new Date(),
          lastMessagePreview: previewOf(Content),
          messageCount: MessageCount,
        },
      },
    );

    await AssistantRequestModel.updateOne(
      { _id: Request._id },
      {
        $set: {
          status: "completed",
          stage: null,
          completedAt: new Date(),
          partialContent: "",
          // Data minimisation: the stored input is only needed for retries.
          input: null,
          modelName: ModelName,
          promptVersion: AssistantPromptVersion,
          inputTokens: Tokens.input,
          outputTokens: Tokens.output,
        },
      },
    );

    await releaseConversation(Request.conversationId, requestId);

    const Stored = await AssistantMessageModel.findOne({
      messageId: Request.assistantMessageId,
    });

    emit("message", { message: presentMessage(Stored) });
    emit("done", {});

    console.info(JSON.stringify({
      event: "assistant.request",
      requestId,
      kind: Request.kind,
      status: "completed",
      ms: Date.now() - Started,
      classes: Context.classes,
      contextTokensEstimate: Context.estimatedTokens,
      trimmedBlocks: Context.trimmedBlocks,
      inputTokens: Tokens.input,
      outputTokens: Tokens.output,
      sources: Structured.sources.length,
      rejectedActions: RejectedActions,
      removedSections: RemovedSections,
    }));
  } catch (error) {
    const Failure = failureFor(error);
    const Message = assistantText(Failure.messageKey, Language);
    const PartialText = truncate(Partial, 20000, "");

    await AssistantMessageModel.updateOne(
      { messageId: Request.assistantMessageId },
      {
        $set: {
          status: Failure.cancelled
            ? "cancelled"
            : PartialText
            ? "incomplete"
            : "failed",
          content: PartialText,
          errorMessage: Failure.cancelled ? null : Message,
        },
      },
    );

    await AssistantRequestModel.updateOne(
      { _id: Request._id },
      {
        $set: {
          status: Failure.cancelled ? "cancelled" : "failed",
          stage: null,
          completedAt: new Date(),
          partialContent: PartialText,
          error: {
            code: Failure.code,
            message: Message,
            retryable: Failure.retryable,
          },
          modelName: ModelName,
          inputTokens: Tokens.input,
          outputTokens: Tokens.output,
          // A cancelled request is final; its input is no longer needed.
          ...(Failure.cancelled ? { input: null } : {}),
        },
      },
    );

    await releaseConversation(Request.conversationId, requestId);

    emit("error", {
      code: Failure.code,
      message: Message,
      retryable: Failure.retryable,
    });

    console.info(JSON.stringify({
      event: "assistant.request",
      requestId,
      kind: Request.kind,
      status: Failure.cancelled ? "cancelled" : "failed",
      code: Failure.code,
      ms: Date.now() - Started,
      streamedDeltas: Seq,
    }));
  }
};

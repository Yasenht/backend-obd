// deno-lint-ignore-file no-explicit-any
/**
 * AI Vehicle Assistant API — AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md
 * A1–A15, all under `/api/health/vehicles/{vehicleId}/assistant`.
 *
 * Every handler first authorises the vehicle (R-AUTH-2), then scopes every
 * lookup by vehicle and owner (R-AUTH-3/4). Errors use the §2 envelope with
 * a top-level `requestId`; unexpected errors never expose internals.
 */
import {
  BaseController,
  Controller,
  Delete,
  Env,
  EnvType,
  Get,
  type IRequestContext,
  type IRoute,
  Patch,
  Post,
  RawResponse,
  Response,
} from "@Core/common/mod.ts";
import type { RouterContext } from "oak";

import {
  AssistantConversationModel,
  AssistantFeedbackModel,
  AssistantMessageModel,
  AssistantRequestModel,
  ensureAssistantIndexes,
} from "@Models/assistant.ts";
import {
  IdempotencyIndexes,
  IdempotencyRecordModel,
} from "@Models/health-extended.ts";
import {
  decodePathValue,
  escapeRegExp,
  isDuplicateKeyError,
  randomId,
} from "@Helpers/health.ts";
import {
  assertSameVehicle,
  hashBody,
  queryParams,
  readIdempotencyKey,
  readJsonBody,
  readPage,
  reject,
  resolveIdempotencyKey,
  runIdempotent,
} from "@Helpers/health-api.ts";
import { fleetOf, guard } from "@Helpers/access-guard.ts";
import { fleetSuggestions } from "@Helpers/fleet-assistant.ts";
import { optionalAuth } from "@Helpers/auth.ts";
import {
  assertConversationQuota,
  assertReadQuota,
  type AssistantAccess,
  authorizeVehicle,
  isFleetKey,
  ownerFields,
  ownerScope,
  personalScope,
} from "@Helpers/assistant-access.ts";
import {
  assistantConfig,
  type AssistantLanguage,
  AssistantLimits,
  assistantText,
} from "@Helpers/assistant-config.ts";
import {
  titleFromMessage,
  validateCreateConversation,
  validateFeedback,
  validateLanguage,
  validateMessageRequest,
  validateRegenerateRequest,
  validateSearch,
  validateTitle,
} from "@Helpers/assistant-validators.ts";
import {
  attachmentsFrom,
  presentConversation,
  presentMessage,
  presentRequestStatus,
  threadFilter,
} from "@Helpers/assistant-conversation.ts";
import {
  claimExchange,
  type ClaimResult,
  createEventStream,
  failureStatus,
  presentExchange,
} from "@Helpers/assistant-exchange.ts";
import { loadVehicleSummary } from "@Helpers/assistant-context.ts";
import { buildSuggestions } from "@Helpers/assistant-suggestions.ts";
import {
  cancelRun,
  reconcileStaleRequest,
  waitForRun,
} from "@Jobs/assistant-runner.service.ts";

type Ctx = IRequestContext<RouterContext<string>>;

const Base = "/vehicles/:vehicleId/assistant";

const DefaultTitle = { ar: "محادثة جديدة", en: "New conversation" } as const;
const DefaultTitles = new Set<string>(Object.values(DefaultTitle));

/* -------------------------------------------------------------------------- */
/* Envelope                                                                   */
/* -------------------------------------------------------------------------- */

const json = (status: number, data: unknown) =>
  RawResponse.statusCode(status).body({ status: true, data: data ?? null });

/**
 * Wrap a handler: thrown error envelopes gain a top-level `requestId`
 * (§2, §17); anything unexpected becomes a generic 500 without internals.
 */
const guarded = (handler: (ctx: Ctx) => Promise<any>) => ({
  handler: async (ctx: Ctx): Promise<any> => {
    const RequestId = ctx.router.state?._requestId ?? ctx.id;

    try {
      const Result = await handler(ctx);

      // Error envelopes returned (not thrown) by shared helpers.
      if (Result instanceof Response && Result.getStatusCode() >= 400) {
        throw Result;
      }

      return Result;
    } catch (error: any) {
      if (error instanceof Response || error instanceof RawResponse) {
        const Body: any = error.getBody();
        const Raw = RawResponse.statusCode(error.getStatusCode()).body({
          status: false,
          messages: Body?.messages ?? [],
          requestId: RequestId,
        });
        error.getHeaders().forEach((value: string, key: string) =>
          Raw.header(key, value)
        );
        return Raw;
      }

      console.error(JSON.stringify({
        event: "assistant.unhandled_error",
        requestId: RequestId,
        error: error?.name ?? "unknown",
        // Messages may contain data: only outside production.
        ...(Env.is(EnvType.PRODUCTION)
          ? {}
          : { detail: String(error?.message ?? "").slice(0, 300) }),
      }));

      return RawResponse.statusCode(500).body({
        status: false,
        messages: [{
          code: "INTERNAL_ERROR",
          message: assistantText("INTERNAL_ERROR"),
        }],
        requestId: RequestId,
      });
    }
  },
});

const notFound = (
  key: "CONVERSATION_NOT_FOUND" | "MESSAGE_NOT_FOUND" | "REQUEST_NOT_FOUND",
  language: AssistantLanguage = "ar",
) => reject(404, "NOT_FOUND", assistantText(key, language));

const param = (ctx: Ctx, name: string) =>
  decodePathValue(ctx.router.params[name] ?? "");

const languageHint = (raw: Record<string, any>) =>
  (raw?.language === "en" ? "en" : "ar") as AssistantLanguage;

/* -------------------------------------------------------------------------- */
/* Scoped lookups (R-AUTH-3/4: foreign ⇒ 404)                                 */
/* -------------------------------------------------------------------------- */

const findConversation = async (
  access: AssistantAccess,
  conversationId: string,
  language: AssistantLanguage = "ar",
  options: { includeDeleted?: boolean } = {},
) => {
  if (!conversationId || conversationId.length > 128) {
    notFound("CONVERSATION_NOT_FOUND", language);
  }

  const Conversation = await AssistantConversationModel.findOne({
    ...ownerScope(access),
    conversationId,
    ...(options.includeDeleted ? {} : { deletedAt: null }),
  });

  return Conversation ?? notFound("CONVERSATION_NOT_FOUND", language);
};

const findAssistantMessage = async (
  access: AssistantAccess,
  messageId: string,
  language: AssistantLanguage = "ar",
) => {
  const Message = messageId.length <= 128
    ? await AssistantMessageModel.findOne({
      ...ownerScope(access),
      messageId,
      role: "assistant",
      hidden: { $ne: true },
    })
    : null;

  return Message ?? notFound("MESSAGE_NOT_FOUND", language);
};

const findRequest = async (access: AssistantAccess, requestId: string) => {
  const Request = requestId.length <= AssistantLimits.requestIdChars
    ? await AssistantRequestModel.findOne({ ...ownerScope(access), requestId })
    : null;

  return Request ?? notFound("REQUEST_NOT_FOUND");
};

/* -------------------------------------------------------------------------- */
/* Exchange responses                                                         */
/* -------------------------------------------------------------------------- */

/** A7/A9: wait for the run, then 200 / 202 / error envelope. */
const respondJson = async (claim: ClaimResult) => {
  let Request = claim.request;

  if (claim.state === "running") {
    await waitForRun(
      Request.vehicleKey,
      Request.requestId,
      assistantConfig().syncWaitMs,
    );
    Request = await AssistantRequestModel.findOne({ _id: Request._id }) ??
      Request;
  }

  const Exchange = await presentExchange(Request);

  if (Request.status === "failed") {
    const Error = Request.error ??
      { code: "INTERNAL_ERROR", message: assistantText("INTERNAL_ERROR") };
    return reject(failureStatus(Error.code), Error.code, Error.message);
  }

  if (Request.status === "completed" || Request.status === "cancelled") {
    return json(200, Exchange);
  }

  return json(202, Exchange).header("Retry-After", "2");
};

/** A8/A10: an SSE stream, or the JSON exchange when the run is elsewhere. */
const respondStream = async (ctx: Ctx, claim: ClaimResult) => {
  if (claim.state === "processing") {
    return json(202, await presentExchange(claim.request)).header(
      "Retry-After",
      "2",
    );
  }

  const Body = await createEventStream(claim.request);
  const Res = ctx.router.response;

  Res.status = 200;
  Res.headers.set("Content-Type", "text/event-stream; charset=utf-8");
  Res.headers.set("Cache-Control", "no-cache, no-transform");
  Res.headers.set("X-Accel-Buffering", "no");
  Res.headers.set("Connection", "keep-alive");
  Res.body = Body;

  return undefined;
};

const claimMessage = async (ctx: Ctx) => {
  const Raw = await readJsonBody(ctx, AssistantLimits.bodyBytes);
  const Language = languageHint(Raw);
  const Access = await authorizeVehicle(ctx, Language);
  const ConversationId = param(ctx, "conversationId");
  const Valid = validateMessageRequest(Raw, ConversationId);

  resolveIdempotencyKey(ctx, Valid.requestId, "requestId");
  await assertSameVehicle(Raw.vehicleId, {
    key: Access.vehicleKey,
    profileExists: true,
  }, "vehicleId");

  const Conversation = await findConversation(
    Access,
    ConversationId,
    Valid.language,
  );

  // A conversation created without a title takes its first question.
  if (!Conversation.turnCount && DefaultTitles.has(Conversation.title)) {
    await AssistantConversationModel.updateOne(
      { _id: Conversation._id },
      { $set: { title: titleFromMessage(Valid.message) } },
    );
  }

  return await claimExchange({
    access: Access,
    conversation: Conversation,
    kind: "message",
    requestId: Valid.requestId,
    bodyHash: await hashBody(Raw),
    language: Valid.language,
    input: {
      context: Valid.context,
      liveData: Valid.liveData,
      responseMode: Valid.responseMode,
    },
    userMessage: {
      content: Valid.message,
      attachments: attachmentsFrom(Valid.context, Valid.liveData),
    },
  });
};

const claimRegenerate = async (ctx: Ctx) => {
  const Raw = await readJsonBody(ctx, 16 * 1024);
  const Language = languageHint(Raw);
  const Access = await authorizeVehicle(ctx, Language);
  const Valid = validateRegenerateRequest(Raw);

  resolveIdempotencyKey(ctx, Valid.requestId, "requestId");
  await assertSameVehicle(Raw.vehicleId, {
    key: Access.vehicleKey,
    profileExists: true,
  }, "vehicleId");

  const Target = await findAssistantMessage(
    Access,
    param(ctx, "messageId"),
    Valid.language,
  );

  if (Target.conversationId !== Valid.conversationId || Target.supersededAt) {
    notFound("MESSAGE_NOT_FOUND", Valid.language);
  }

  const Conversation = await findConversation(
    Access,
    Valid.conversationId,
    Valid.language,
  );
  const Question = await AssistantMessageModel.findOne({
    ...ownerScope(Access),
    conversationId: Valid.conversationId,
    role: "user",
    turn: Target.turn,
  });

  if (!Question) notFound("MESSAGE_NOT_FOUND", Valid.language);

  return await claimExchange({
    access: Access,
    conversation: Conversation,
    kind: "regenerate",
    requestId: Valid.requestId,
    bodyHash: await hashBody({ ...Raw, messageId: Target.messageId }),
    language: Valid.language,
    input: {
      context: Question!.context ?? {},
      liveData: Question!.liveData ?? { available: false, reason: null },
      // Regenerate answers in the mode of the original question (§5.1).
      responseMode: Question!.responseMode === "detailed"
        ? "detailed"
        : "concise",
    },
    target: { assistantMessage: Target, userMessage: Question },
  });
};

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

@Controller("/health/", {
  name: "healthAssistant",
  middlewares: [
    // Uniqueness (idempotency, one request per id) relies on these indexes.
    async (_ctx: unknown, next: () => Promise<unknown>) => {
      await ensureAssistantIndexes([[
        IdempotencyRecordModel,
        IdempotencyIndexes,
      ]]);
      await next();
    },
    guard(),
    optionalAuth({ required: () => assistantConfig().requireAuth }),
  ],
})
export default class HealthAssistantController extends BaseController {
  /* ---- A1 create conversation ----------------------------------------- */

  @Post(`${Base}/conversations`)
  public createConversation(_route: IRoute) {
    return guarded(async (ctx) => {
      const Raw = await readJsonBody(ctx, 16 * 1024);
      const Language = languageHint(Raw);
      const Access = await authorizeVehicle(ctx, Language);
      const Valid = validateCreateConversation(Raw);
      await assertSameVehicle(Raw.vehicleId, {
        key: Access.vehicleKey,
        profileExists: true,
      }, "vehicleId");

      const Key = readIdempotencyKey(ctx) ?? `conv-${Valid.requestId}`;

      return await runIdempotent(
        {
          vehicleKey: Access.vehicleKey,
          scope: personalScope(Access, "assistant.conversation"),
          key: Key,
          body: Raw,
        },
        async () => {
          await assertConversationQuota(Access, Valid.language);

          const Created = await AssistantConversationModel.create({
            ...ownerFields(Access),
            conversationId: randomId("cnv"),
            title: Valid.title ?? DefaultTitle[Valid.language],
            language: Valid.language,
            source: Valid.source,
            lastMessageAt: new Date(),
            messageCount: 0,
            turnCount: 0,
          });

          return { status: 201, data: presentConversation(Created) };
        },
      );
    });
  }

  /* ---- A2 list conversations ------------------------------------------ */

  @Get(`${Base}/conversations`)
  public listConversations(_route: IRoute) {
    return guarded(async (ctx) => {
      const Access = await authorizeVehicle(ctx);
      await assertReadQuota(Access);

      const Page = readPage(ctx, { limit: 20 });
      const Query = validateSearch(queryParams(ctx).get("q"));
      const Filter: Record<string, any> = {
        ...ownerScope(Access),
        deletedAt: null,
      };

      if (Query) {
        const Pattern = new RegExp(escapeRegExp(Query), "i");
        const Matching = await AssistantMessageModel.find({
          ...ownerScope(Access),
          content: Pattern,
          hidden: { $ne: true },
        })
          .sort({ createdAt: -1 })
          .limit(500)
          .project({ conversationId: 1 });

        Filter.$or = [
          { title: Pattern },
          { lastMessagePreview: Pattern },
          {
            conversationId: {
              $in: Array.from(
                new Set(Matching.map((item: any) => item.conversationId)),
              ),
            },
          },
        ];
      }

      const [Results, Total] = await Promise.all([
        AssistantConversationModel.find(Filter)
          .sort({ lastMessageAt: -1, createdAt: -1 })
          .skip(Page.offset)
          .limit(Page.limit),
        AssistantConversationModel.countDocuments(Filter),
      ]);

      return json(200, {
        results: Results.map(presentConversation),
        totalCount: Total,
      });
    });
  }

  /* ---- A3 get conversation -------------------------------------------- */

  @Get(`${Base}/conversations/:conversationId`)
  public getConversation(_route: IRoute) {
    return guarded(async (ctx) => {
      const Access = await authorizeVehicle(ctx);
      await assertReadQuota(Access);
      const Conversation = await findConversation(
        Access,
        param(ctx, "conversationId"),
      );
      return json(200, presentConversation(Conversation));
    });
  }

  /* ---- A4 rename ------------------------------------------------------- */

  @Patch(`${Base}/conversations/:conversationId`)
  public renameConversation(_route: IRoute) {
    return guarded(async (ctx) => {
      const Access = await authorizeVehicle(ctx);
      const Raw = await readJsonBody(ctx, 8 * 1024);
      const Conversation = await findConversation(
        Access,
        param(ctx, "conversationId"),
      );
      const Title = validateTitle(Raw.title);

      await AssistantConversationModel.updateOne(
        { _id: Conversation._id },
        { $set: { title: Title } },
      );

      return json(200, presentConversation({ ...Conversation, title: Title }));
    });
  }

  /* ---- A5 delete ------------------------------------------------------- */

  @Delete(`${Base}/conversations/:conversationId`)
  public deleteConversation(_route: IRoute) {
    return guarded(async (ctx) => {
      const Access = await authorizeVehicle(ctx);
      const Conversation = await findConversation(
        Access,
        param(ctx, "conversationId"),
        "ar",
        { includeDeleted: true },
      );

      // Repeating the delete is idempotent while the tombstone exists.
      if (Conversation.deletedAt) return json(200, null);

      const ConversationId = Conversation.conversationId;

      if (Conversation.activeRequestId) {
        await AssistantRequestModel.updateOne(
          {
            vehicleKey: Access.vehicleKey,
            requestId: Conversation.activeRequestId,
          },
          { $set: { cancelRequestedAt: new Date() } },
        );
        if (cancelRun(Access.vehicleKey, Conversation.activeRequestId)) {
          await waitForRun(
            Access.vehicleKey,
            Conversation.activeRequestId,
            3000,
          );
        }
      }

      // Content is purged; only an empty tombstone remains for 7 days.
      await AssistantConversationModel.updateOne(
        { _id: Conversation._id },
        {
          $set: {
            deletedAt: new Date(),
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            title: "",
            lastMessagePreview: null,
            summary: null,
            activeRequestId: null,
            activeSince: null,
            messageCount: 0,
          },
        },
      );

      await Promise.all([
        AssistantMessageModel.deleteMany({
          vehicleKey: Access.vehicleKey,
          conversationId: ConversationId,
        }),
        AssistantFeedbackModel.deleteMany({
          vehicleKey: Access.vehicleKey,
          conversationId: ConversationId,
        }),
        AssistantRequestModel.deleteMany({
          vehicleKey: Access.vehicleKey,
          conversationId: ConversationId,
        }),
      ]);

      return json(200, null);
    });
  }

  /* ---- A6 messages ----------------------------------------------------- */

  @Get(`${Base}/conversations/:conversationId/messages`)
  public listMessages(_route: IRoute) {
    return guarded(async (ctx) => {
      const Access = await authorizeVehicle(ctx);
      await assertReadQuota(Access);
      const Page = readPage(ctx, { limit: 50 });
      const Conversation = await findConversation(
        Access,
        param(ctx, "conversationId"),
      );
      const Filter = {
        ...threadFilter(Conversation.conversationId),
        vehicleKey: Access.vehicleKey,
      };

      const [Messages, Total] = await Promise.all([
        AssistantMessageModel.find(Filter)
          .sort({ turn: -1, role: 1, createdAt: -1 })
          .skip(Page.offset)
          .limit(Page.limit),
        AssistantMessageModel.countDocuments(Filter),
      ]);

      return json(200, {
        results: Messages.map(presentMessage),
        totalCount: Total,
      });
    });
  }

  /* ---- A7 / A8 send message ------------------------------------------- */

  @Post(`${Base}/conversations/:conversationId/messages`)
  public sendMessage(_route: IRoute) {
    return guarded(async (ctx) => await respondJson(await claimMessage(ctx)));
  }

  @Post(`${Base}/conversations/:conversationId/messages/stream`)
  public streamMessage(_route: IRoute) {
    return guarded(async (ctx) =>
      await respondStream(ctx, await claimMessage(ctx))
    );
  }

  /* ---- A9 / A10 regenerate --------------------------------------------- */

  @Post(`${Base}/messages/:messageId/regenerate`)
  public regenerate(_route: IRoute) {
    return guarded(async (ctx) =>
      await respondJson(await claimRegenerate(ctx))
    );
  }

  @Post(`${Base}/messages/:messageId/regenerate/stream`)
  public regenerateStream(_route: IRoute) {
    return guarded(async (ctx) =>
      await respondStream(ctx, await claimRegenerate(ctx))
    );
  }

  /* ---- A11 feedback ---------------------------------------------------- */

  @Post(`${Base}/messages/:messageId/feedback`)
  public feedback(_route: IRoute) {
    return guarded(async (ctx) => {
      const Raw = await readJsonBody(ctx, 8 * 1024);
      const Access = await authorizeVehicle(ctx);
      const MessageId = param(ctx, "messageId");
      const Valid = validateFeedback(Raw, MessageId);
      await assertSameVehicle(Raw.vehicleId, {
        key: Access.vehicleKey,
        profileExists: true,
      }, "vehicleId");

      const Message = await findAssistantMessage(Access, MessageId);
      if (Message.conversationId !== Valid.conversationId) {
        notFound("MESSAGE_NOT_FOUND");
      }

      return await runIdempotent(
        {
          vehicleKey: Access.vehicleKey,
          scope: personalScope(Access, "assistant.feedback"),
          key: readIdempotencyKey(ctx),
          body: { ...Raw, messageId: MessageId },
        },
        async () => {
          const Request = Message.requestId
            ? await AssistantRequestModel.findOne({
              vehicleKey: Access.vehicleKey,
              requestId: Message.requestId,
            })
              .project({ modelName: 1, promptVersion: 1 })
            : null;
          const Fields = {
            feedbackType: Valid.feedbackType,
            comment: Valid.comment,
            modelName: Request?.modelName ?? null,
            promptVersion: Request?.promptVersion ?? null,
          };
          const Key = { messageId: MessageId, ownerKey: Access.ownerKey };

          // Latest feedback per user + message wins (§15).
          const Updated = await AssistantFeedbackModel.updateOne(Key, {
            $set: Fields,
          });
          if (!Updated.matchedCount) {
            try {
              await AssistantFeedbackModel.create({
                ...ownerFields(Access),
                ...Key,
                conversationId: Message.conversationId,
                ...Fields,
              });
            } catch (error) {
              if (!isDuplicateKeyError(error)) throw error;
              await AssistantFeedbackModel.updateOne(Key, { $set: Fields });
            }
          }

          await AssistantMessageModel.updateOne(
            { messageId: MessageId },
            { $set: { feedback: Valid.feedbackType } },
          );

          return {
            status: 200,
            data: { messageId: MessageId, feedbackType: Valid.feedbackType },
          };
        },
      );
    });
  }

  /* ---- A15 sources (optional) ----------------------------------------- */

  @Get(`${Base}/messages/:messageId/sources`)
  public sources(_route: IRoute) {
    return guarded(async (ctx) => {
      const Access = await authorizeVehicle(ctx);
      await assertReadQuota(Access);
      const Page = readPage(ctx, { limit: 50 });
      const Message = await findAssistantMessage(
        Access,
        param(ctx, "messageId"),
      );
      const All: any[] = Message.answer?.sources ?? [];

      return json(200, {
        results: All.slice(Page.offset, Page.offset + Page.limit),
        totalCount: All.length,
      });
    });
  }

  /* ---- A12 suggestions ------------------------------------------------- */

  @Get(`${Base}/suggestions`)
  public suggestions(_route: IRoute) {
    return guarded(async (ctx) => {
      const Params = queryParams(ctx);
      const Language = validateLanguage(Params.get("language"));
      const Access = await authorizeVehicle(ctx, Language);
      await assertReadQuota(Access, Language);

      const Source = (Params.get("source") ?? "").slice(0, 60) || null;
      const ConversationId = Params.get("conversationId");
      let FollowUps: string[] = [];

      if (ConversationId) {
        const Conversation = await findConversation(
          Access,
          ConversationId,
          Language,
        );
        const Latest = await AssistantMessageModel.findOne({
          ...threadFilter(Conversation.conversationId),
          vehicleKey: Access.vehicleKey,
          role: "assistant",
          status: "completed",
        }).sort({ turn: -1, role: 1, createdAt: -1 });
        FollowUps = (Latest?.answer?.followUpQuestions ?? []).slice(0, 3);
      }

      if (isFleetKey(Access.vehicleKey)) {
        return json(200, {
          suggestions: fleetSuggestions(
            Language,
            fleetOf(ctx).permissions,
            FollowUps,
          ),
        });
      }

      const Summary = await loadVehicleSummary(Access);

      return json(200, {
        suggestions: buildSuggestions(Summary.state, Language, {
          source: Source,
          followUps: FollowUps,
        }),
      });
    });
  }

  /* ---- A13 request status ---------------------------------------------- */

  @Get(`${Base}/requests/:requestId`)
  public requestStatus(_route: IRoute) {
    return guarded(async (ctx) => {
      const Access = await authorizeVehicle(ctx);
      await assertReadQuota(Access);
      const Request = await reconcileStaleRequest(
        await findRequest(Access, param(ctx, "requestId")),
      );

      const Assistant = Request.assistantMessageId &&
          ["completed", "failed", "cancelled"].includes(Request.status)
        ? await AssistantMessageModel.findOne({
          messageId: Request.assistantMessageId,
        })
        : null;

      return json(200, presentRequestStatus(Request, Assistant));
    });
  }

  /* ---- A14 cancel ------------------------------------------------------ */

  @Post(`${Base}/requests/:requestId/cancel`)
  public cancelRequest(_route: IRoute) {
    return guarded(async (ctx) => {
      const Raw = await readJsonBody(ctx, 4 * 1024, { allowEmpty: true });
      const Access = await authorizeVehicle(ctx);
      const RequestId = param(ctx, "requestId");

      if (Raw.requestId !== undefined && Raw.requestId !== RequestId) {
        reject(
          422,
          "INVALID_FIELD",
          "requestId must equal the request in the URL.",
          "requestId",
        );
      }

      let Request = await findRequest(Access, RequestId);

      if (!["completed", "failed", "cancelled"].includes(Request.status)) {
        await AssistantRequestModel.updateOne(
          { _id: Request._id },
          { $set: { cancelRequestedAt: new Date() } },
        );

        if (cancelRun(Access.vehicleKey, RequestId)) {
          await waitForRun(Access.vehicleKey, RequestId, 5000);
        } else {
          // Not running in this process: finalise now (a run on another
          // instance sees `cancelRequestedAt` and stops on its own).
          await reconcileStaleRequest({
            ...Request,
            cancelRequestedAt: new Date(),
            updatedAt: new Date(0),
          });
        }

        Request = await AssistantRequestModel.findOne({ _id: Request._id }) ??
          Request;
      }

      return json(200, presentRequestStatus(Request));
    });
  }
}

// deno-lint-ignore-file no-explicit-any
/**
 * Conversation presentation and context management for the AI Vehicle
 * Assistant (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md §6, §10).
 *
 * The rolling summary is built deterministically from validated answers
 * (codes discussed, recommendations, verified facts) and user messages
 * (explicitly marked as user-reported), so summarising never sends extra
 * text to the model and never turns an unverified claim into a fact.
 */
import {
  AssistantConversationModel,
  AssistantMessageModel,
} from "@Models/assistant.ts";
import {
  assistantConfig,
  AssistantLimits,
  truncate,
} from "@Helpers/assistant-config.ts";
import type {
  AssistantContextInput,
  LiveDataInput,
} from "@Helpers/assistant-validators.ts";
import type { ConversationTurn } from "@Jobs/assistant-model.service.ts";

const iso = (value: unknown) =>
  value ? new Date(value as string).toISOString() : null;

/* -------------------------------------------------------------------------- */
/* Presenters (§6.1, §6.2, §6.10)                                             */
/* -------------------------------------------------------------------------- */

export const presentConversation = (doc: any) => ({
  id: doc.conversationId,
  vehicleId: doc.vehicleKey,
  title: doc.title,
  createdAt: iso(doc.createdAt),
  updatedAt: iso(doc.lastMessageAt ?? doc.createdAt),
  lastMessagePreview: doc.lastMessagePreview ?? null,
  messageCount: doc.messageCount ?? 0,
});

export const presentMessage = (doc: any) => {
  const Base: Record<string, unknown> = {
    id: doc.messageId,
    role: doc.role,
    vehicleId: doc.vehicleKey,
    conversationId: doc.conversationId,
    ...(doc.requestId ? { requestId: doc.requestId } : {}),
    status: doc.status,
    content: doc.content ?? "",
    createdAt: iso(doc.createdAt),
  };

  if (doc.role === "user") {
    return { ...Base, attachments: doc.attachments ?? [] };
  }

  const Answer = doc.answer ?? {};

  return {
    ...Base,
    severity: Answer.severity ?? null,
    confidenceLevel: Answer.confidenceLevel ?? null,
    confidence: Answer.confidence ?? null,
    dataSufficiency: Answer.dataSufficiency ?? null,
    dataAsOf: Answer.dataAsOf ?? null,
    sections: Answer.sections ?? [],
    sources: Answer.sources ?? [],
    suggestedActions: Answer.suggestedActions ?? [],
    followUpQuestions: Answer.followUpQuestions ?? [],
    limitations: Answer.limitations ?? [],
    recommendedTests: Answer.recommendedTests ?? [],
    components: Answer.components ?? {},
    feedback: doc.feedback ?? null,
    errorMessage: doc.errorMessage ?? null,
  };
};

export const presentRequestStatus = (request: any, assistantMessage?: any) => ({
  requestId: request.requestId,
  status: request.status,
  stage: ["completed", "failed", "cancelled"].includes(request.status)
    ? null
    : request.stage ?? "queued",
  conversationId: request.conversationId,
  ...(assistantMessage
    ? { assistantMessage: presentMessage(assistantMessage) }
    : {}),
  error: request.error ?? null,
});

/** Markdown → short plain preview for conversation lists. */
export const previewOf = (content: string) =>
  truncate(
    content
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/[#>*_`|~-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    AssistantLimits.previewChars,
  );

/* -------------------------------------------------------------------------- */
/* Attachments echoed on the user message (§6.6 AttachmentRef)                */
/* -------------------------------------------------------------------------- */

export const attachmentsFrom = (
  context: AssistantContextInput,
  liveData: LiveDataInput,
) => {
  const Items: Array<{ type: string; id: string; label?: string }> = [];
  const add = (type: string, ids: string[]) =>
    ids.forEach((id) => Items.push({ type, id }));

  add("diagnosticSession", context.diagnosticSessionIds);
  context.faultReferences.forEach((item) =>
    Items.push({ type: "dtc", id: item.code, label: item.code })
  );
  context.freezeFrameReferences.forEach((item) =>
    Items.push({ type: "freezeFrame", id: item.id })
  );
  context.sensorReferences.forEach((item) =>
    Items.push({
      type: "sensor",
      id: item.key,
      ...(item.label ? { label: item.label } : {}),
    })
  );
  add("liveRecording", context.liveRecordingIds);
  add("maintenanceRecord", context.maintenanceRecordIds);
  add("maintenancePlanItem", context.maintenancePlanItemIds);
  add("trip", context.tripIds);
  add("aiAnalysis", context.analysisIds);
  add("notification", context.notificationIds);
  add("diagnosticReport", context.reportIds);
  if (context.includeBaseline) {
    Items.push({ type: "baselineReport", id: "baseline" });
  }
  if (context.includeHealthScore) {
    Items.push({ type: "healthScore", id: "healthScore" });
  }
  if (liveData.available) {
    Items.push({ type: "liveSnapshot", id: liveData.capturedAt });
  }

  return Items.slice(0, 40);
};

/* -------------------------------------------------------------------------- */
/* Thread window and rolling summary (§10)                                    */
/* -------------------------------------------------------------------------- */

/** Messages that form the visible thread (A6). */
export const threadFilter = (conversationId: string) => ({
  conversationId,
  hidden: { $ne: true },
  supersededAt: null,
});

/** Last `recentTurns` turns before `beforeTurn`, oldest first. */
export const loadRecentTurns = async (
  conversationId: string,
  beforeTurn: number,
): Promise<ConversationTurn[]> => {
  const Turns = assistantConfig().recentTurns;
  const Messages = await AssistantMessageModel.find({
    ...threadFilter(conversationId),
    turn: { $lt: beforeTurn, $gte: Math.max(1, beforeTurn - Turns) },
    status: "completed",
  })
    .sort({ turn: 1, role: -1, createdAt: 1 })
    .limit(Turns * 2)
    .project({ role: 1, content: 1 });

  return Messages.map((message: any) => ({
    role: message.role,
    text: truncate(
      String(message.content ?? ""),
      message.role === "user" ? 1000 : 1500,
    ),
  }));
};

export interface RollingSummary {
  throughTurn: number;
  codesDiscussed: string[];
  establishedFacts: string[];
  recommendations: string[];
  userReported: string[];
}

const keepLast = (items: string[], max: number) =>
  Array.from(new Set(items)).slice(-max);

/** Fold validated turns into the summary (pure; tested). */
export const foldIntoSummary = (
  summary: RollingSummary | null,
  messages: any[],
  throughTurn: number,
): RollingSummary => {
  const Next: RollingSummary = {
    throughTurn,
    codesDiscussed: [...(summary?.codesDiscussed ?? [])],
    establishedFacts: [...(summary?.establishedFacts ?? [])],
    recommendations: [...(summary?.recommendations ?? [])],
    userReported: [...(summary?.userReported ?? [])],
  };

  for (const Message of messages) {
    if (Message.role === "user") {
      Next.userReported.push(truncate(String(Message.content ?? ""), 200));
      continue;
    }

    const Answer = Message.answer ?? {};

    for (const Source of Answer.sources ?? []) {
      if (Source?.code) Next.codesDiscussed.push(Source.code);
    }

    for (const Section of Answer.sections ?? []) {
      if (
        ["confirmed_diagnostic", "vehicle_specific", "historical"].includes(
          Section?.kind,
        ) &&
        Section.sourceIds?.length
      ) {
        Next.establishedFacts.push(truncate(String(Section.text), 200));
      }
    }

    Next.recommendations.push(
      ...(Answer.recommendedTests ?? []).map((item: string) =>
        truncate(item, 160)
      ),
      ...(Answer.suggestedActions ?? []).map((item: any) =>
        truncate(String(item.label), 80)
      ),
    );
  }

  return {
    throughTurn,
    codesDiscussed: keepLast(Next.codesDiscussed, 20),
    establishedFacts: keepLast(Next.establishedFacts, 12),
    recommendations: keepLast(Next.recommendations, 12),
    userReported: keepLast(Next.userReported, 10),
  };
};

/**
 * Bring the stored rolling summary up to date when the conversation is
 * longer than the verbatim window. Incremental: only turns not yet folded
 * are read.
 */
export const refreshSummary = async (
  conversation: any,
  currentTurn: number,
) => {
  const Config = assistantConfig();
  const Through = currentTurn - 1 - Config.recentTurns;
  const Existing: RollingSummary | null = conversation.summary ?? null;

  if (
    currentTurn - 1 < Config.summarizeAfterTurns ||
    Through <= (Existing?.throughTurn ?? 0)
  ) {
    return Existing;
  }

  const Messages = await AssistantMessageModel.find({
    ...threadFilter(conversation.conversationId),
    turn: { $gt: Existing?.throughTurn ?? 0, $lte: Through },
    status: "completed",
  })
    .sort({ turn: 1, role: -1, createdAt: 1 })
    .project({ role: 1, content: 1, answer: 1 });

  const Summary = foldIntoSummary(Existing, Messages, Through);

  await AssistantConversationModel.updateOne(
    { conversationId: conversation.conversationId },
    { $set: { summary: Summary } },
  );

  return Summary;
};

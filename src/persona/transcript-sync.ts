import {
  type Agent,
  type AgentMessage,
} from "@earendil-works/pi-agent-core";
import {
  createInitialSystemMessage,
  toToolDeclaration,
  type AssistantMessage,
  type ImageContent,
  type Usage,
} from "@earendil-works/pi-ai";
import type { HatoConfig } from "../config/app.js";
import type { HatoRepository, RawMessageRecord } from "../db/repo.js";
import type { InboundBatch } from "../gateway/types.js";
import {
  buildFailedTraceSteps,
  computeTurnMetrics,
  extractTraceSteps,
} from "../stats/metrics.js";
import { summarizeError } from "../utils/logger.js";
import {
  joinPersistedBubbles,
  splitIntoBubbles,
  type BubbleSplitOptions,
} from "./bubbles.js";
import {
  buildStaticSystemPrompt,
  hydrateTranscriptFromDb,
  rawRecordToAgentMessage,
} from "./context.js";
import { persistInterruptedTurn } from "./turn-persistence.js";
import { extractTurnMetrics } from "./turn-telemetry.js";

export const NO_REPLY_SENTINEL = "[NO_REPLY]";

export type ActiveTurnInterruptOutcome =
  | { action: "none" }
  | { action: "aborted" }
  | { action: "steered"; shouldSendAck: boolean };

export interface ActivePersonaTurnState {
  canonicalUserId: string;
  hasToolActivity: boolean;
  abortedForSupersede: boolean;
  abortedByStop: boolean;
  sentAnyBubble: boolean;
  sentSteerAck: boolean;
  promptSettled: boolean;
  unsentStopMsgExists: boolean;
  lastUserCreatedAt: number;
}

export interface PersonaTurnOutput {
  rawText: string;
  bubbles: string[];
  earlyBubbles: string[];
  silent: boolean;
  superseded: boolean;
  abortedByStop?: boolean;
  usage: Usage;
  toolCalls: string[];
  latencyMs: number;
  ttftMs: number;
  cacheHitRate: number;
  tps: number | null;
}

export interface PreReplyTurnState {
  latestToolUseMsg: AssistantMessage | null;
  flushedInTurn: boolean;
  sentMessageRefs: Set<AssistantMessage>;
  sentBubbles: string[];
}

export function isNoReplyOutput(text: string): boolean {
  if (!text) return false;
  const normalized = text.replace(/[`\s]/g, "").toUpperCase();
  return normalized === "[NO_REPLY]" || normalized === "NO_REPLY";
}

/**
 * Produces a non-empty trace preview string for text or media-only inbound batches.
 */
export function buildBatchUserPreview(batch: InboundBatch): string | null {
  const text = batch.combinedText.replace(/\s+/g, " ").trim();
  if (text) return text.slice(0, 60);
  if (batch.attachments.length > 0) {
    const tags = batch.attachments.map((att) => {
      if (att.kind === "sticker") return "[贴纸]";
      if (att.kind === "image") return "[图片]";
      if (att.kind === "audio") return "[语音]";
      return "[文件]";
    });
    return tags.join(" ").slice(0, 60);
  }
  if (batch.images && batch.images.length > 0) {
    return "[图片]";
  }
  return null;
}

export function shouldAllowSilentNoReply(userText: string): boolean {
  const trimmed = userText.trim();
  if (!trimmed) return true;
  if (/[?？]/.test(trimmed)) return false;
  if (/进度|怎么|为什么|啥|什么|吗|呢|行不行|能不能|可以吗|好了没|弄好了/.test(trimmed)) {
    return false;
  }
  if (trimmed.length > 16) return false;
  return true;
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * Strips historical image payloads from `agent.state.messages` so subsequent turns
 * do not carry bloated base64 attachments across the rolling hot window.
 * Returns `true` when at least one message was rewritten.
 */
export function pruneTurnPayloadBloat(agent: Agent): boolean {
  const messages = agent.state.messages;
  if (messages.length === 0) return false;

  let changed = false;
  const pruned = messages.map((msg): AgentMessage => {
    if (msg.role === "hato_user_batch") {
      if (msg.images.length > 0) {
        changed = true;
        return { ...msg, images: [] };
      }
      return msg;
    }

    if (msg.role === "user" && Array.isArray(msg.content)) {
      const hasImage = msg.content.some((part) => part.type === "image");
      if (!hasImage) return msg;
      changed = true;
      const filtered = msg.content.filter((part) => part.type !== "image");
      return {
        ...msg,
        content:
          filtered.length > 0
            ? filtered
            : [{ type: "text", text: "[历史图片内容已省略]" }],
      };
    }

    if (msg.role === "toolResult" && Array.isArray(msg.content)) {
      const hasImage = msg.content.some((part) => part.type === "image");
      if (!hasImage) return msg;
      changed = true;
      const filtered = msg.content.filter((part) => part.type !== "image");
      return {
        ...msg,
        content:
          filtered.length > 0
            ? filtered
            : [{ type: "text", text: "[工具返回的历史图片已省略]" }],
      };
    }

    return msg;
  });

  if (changed) {
    agent.state.messages = pruned;
  }
  return changed;
}

/**
 * Re-hydrates the live `Agent` transcript from SQLite and returns the newly synced watermark.
 */
export function hydrateAgentTranscriptFromDb(params: {
  agent: Agent;
  repo: HatoRepository;
  canonicalUserId: string;
  basePersonaPrompt: string;
  personalSkillsIndexText: string;
  bubbleOptions: BubbleSplitOptions;
}): { compactedUntilTs: number; compactedUntilMsgId: string | null } {
  const systemPromptText = buildStaticSystemPrompt(
    params.basePersonaPrompt,
    params.repo,
    params.personalSkillsIndexText,
    "",
    params.bubbleOptions,
  );
  const leadingSystem = createInitialSystemMessage(
    systemPromptText,
    params.agent.state.tools.map(toToolDeclaration),
  );
  const history = hydrateTranscriptFromDb(params.repo, params.canonicalUserId);
  params.agent.state.messages = leadingSystem ? [leadingSystem, ...history] : history;
  const wm = params.repo.getWorkingMemory(params.canonicalUserId);
  return {
    compactedUntilTs: wm.compactedUntilTs,
    compactedUntilMsgId: wm.compactedUntilMsgId,
  };
}

export function isTranscriptDrifted(
  repo: HatoRepository,
  canonicalUserId: string,
  syncedCompactedUntilTs: number,
  syncedCompactedUntilMsgId: string | null,
): boolean {
  const wm = repo.getWorkingMemory(canonicalUserId);
  return (
    wm.compactedUntilTs !== syncedCompactedUntilTs ||
    wm.compactedUntilMsgId !== syncedCompactedUntilMsgId
  );
}

export function flushPendingExecutedEventsIntoAgent(
  agent: Agent,
  repo: HatoRepository,
  pending: RawMessageRecord[],
): void {
  if (pending.length === 0) return;
  agent.state.messages = [
    ...agent.state.messages,
    ...pending.map((rec) => rawRecordToAgentMessage(rec, repo)),
  ];
}

export interface FinalizeUserTurnDeps {
  agent: Agent;
  repo: HatoRepository;
  getHatoConfig: () => HatoConfig;
  pendingSupersededImages: Map<string, ImageContent[]>;
  getActiveTurnRecalledIds: () => Set<string>;
  getLastTimeCardSnapshot: () => string;
  clearTurnPendingExecutedEvents: () => void;
  isPendingTranscriptRefresh: () => boolean;
  isPendingToolSync: () => boolean;
  clearPendingToolSync: () => void;
  syncTools: () => void;
  refreshTranscriptFromDb: () => void;
  pruneTurnPayloadBloat: () => void;
  flushTurnPendingExecutedEvents: () => void;
}

export interface FinalizeUserTurnParams {
  batch: InboundBatch;
  savedUserMsg: RawMessageRecord;
  wmState: ReturnType<HatoRepository["getWorkingMemory"]>;
  userAgentMsg: AgentMessage;
  effectiveImages: ImageContent[];
  turnState: ActivePersonaTurnState;
  preReplyState: PreReplyTurnState;
  sentMediaNotes: string[];
  resolvedProviderSlug: string;
  resolvedModelId: string;
  resolvedModelApi: string;
  userPreview: string | null;
  startIndex: number;
  turnStartPerf: number;
  turnFirstDeltaPerf: number | null;
  totalDecodeMs: number;
  promptErr: unknown;
  shouldSuppressSend?: () => boolean;
}

/**
 * Handles all four end-of-turn outcomes for `PersonaRuntime.handleUserBatch`:
 * explicit stop, supersede abort, error persistence/trace, and normal reply persistence/trace.
 */
export function finalizeUserBatchTurn(
  deps: FinalizeUserTurnDeps,
  params: FinalizeUserTurnParams,
): PersonaTurnOutput {
  const hatoConfig = deps.getHatoConfig();
  const canonicalUserId = params.batch.canonicalUserId;
  const latencyMs = Math.max(1, Math.round(performance.now() - params.turnStartPerf));
  const ttftMs =
    params.turnFirstDeltaPerf !== null
      ? Math.max(0, Math.round(params.turnFirstDeltaPerf - params.turnStartPerf))
      : latencyMs;
  const recalledIdsSet = deps.getActiveTurnRecalledIds();

  if (params.turnState.abortedByStop) {
    deps.pendingSupersededImages.delete(canonicalUserId);
    const sentParts = [...params.preReplyState.sentBubbles, ...params.sentMediaNotes]
      .map((p) => p.trim())
      .filter(Boolean);
    if (sentParts.length > 0) {
      const delimiter = hatoConfig.gateway.bubbles.enabled
        ? hatoConfig.gateway.bubbles.delimiter
        : "\n";
      deps.repo.appendRawMessage({
        canonicalUserId,
        channel: params.batch.originChannel,
        role: "assistant",
        content: sentParts.join(delimiter),
        createdAt: Math.max(Date.now(), params.savedUserMsg.createdAt + 1),
      });
    }
    recalledIdsSet.clear();
    deps.clearTurnPendingExecutedEvents();
    deps.refreshTranscriptFromDb();
    return {
      rawText: "",
      bubbles: [],
      earlyBubbles: params.preReplyState.sentBubbles,
      silent: true,
      superseded: false,
      abortedByStop: true,
      usage: emptyUsage(),
      toolCalls: [],
      latencyMs,
      ttftMs,
      cacheHitRate: 0,
      tps: null,
    };
  }

  const superseded =
    !params.turnState.hasToolActivity &&
    !params.turnState.sentAnyBubble &&
    (params.turnState.abortedForSupersede || Boolean(params.shouldSuppressSend?.()));

  if (superseded) {
    if (params.effectiveImages.length > 0) {
      deps.pendingSupersededImages.set(canonicalUserId, params.effectiveImages);
    }
    recalledIdsSet.clear();
    deps.clearTurnPendingExecutedEvents();
    if (deps.isPendingTranscriptRefresh()) {
      if (deps.isPendingToolSync()) {
        deps.clearPendingToolSync();
        deps.syncTools();
      }
      deps.refreshTranscriptFromDb();
    } else {
      const retainedUserMsg =
        params.userAgentMsg.role === "hato_user_batch" && params.userAgentMsg.images.length > 0
          ? { ...params.userAgentMsg, images: [] }
          : params.userAgentMsg;
      deps.agent.state.messages = [
        ...deps.agent.state.messages.slice(0, params.startIndex),
        retainedUserMsg,
      ];
    }
    return {
      rawText: "",
      bubbles: [],
      earlyBubbles: [],
      silent: true,
      superseded: true,
      usage: emptyUsage(),
      toolCalls: [],
      latencyMs,
      ttftMs,
      cacheHitRate: 0,
      tps: null,
    };
  }

  deps.pendingSupersededImages.delete(canonicalUserId);

  const turnFailure =
    params.promptErr ??
    (deps.agent.state.errorMessage ? new Error(deps.agent.state.errorMessage) : null);
  if (turnFailure) {
    const failedMessages = deps.agent.state.messages.slice(params.startIndex);
    const { totalUsage, toolCalls } = extractTurnMetrics(
      failedMessages,
      params.preReplyState.sentMessageRefs,
    );
    const failedMetrics = computeTurnMetrics({
      inputTokens: totalUsage.input,
      outputTokens: totalUsage.output,
      cacheReadTokens: totalUsage.cacheRead,
      cacheWriteTokens: totalUsage.cacheWrite,
      latencyMs,
      ttftMs,
      decodeMs: params.totalDecodeMs > 0 ? params.totalDecodeMs : undefined,
    });
    try {
      deps.repo.insertTurnTrace({
        canonicalUserId,
        slot: "persona",
        provider: params.resolvedProviderSlug,
        modelId: params.resolvedModelId,
        api: params.resolvedModelApi,
        inputTokens: totalUsage.input,
        outputTokens: totalUsage.output,
        cacheReadTokens: totalUsage.cacheRead,
        cacheWriteTokens: totalUsage.cacheWrite,
        cacheHitRate: failedMetrics.cacheHitRate,
        ttftMs,
        tps: failedMetrics.decodeTps,
        userPreview: params.userPreview,
        recalledIds: [...recalledIdsSet],
        timeCardText: `${deps.getLastTimeCardSnapshot()}\n[error] ${summarizeError(turnFailure)}`.trim(),
        toolCalls,
        steps: buildFailedTraceSteps(failedMessages, turnFailure),
        latencyMs,
      });
    } catch {
      // Never let trace recording mask the original turn failure.
    }
    persistInterruptedTurn(
      { repo: deps.repo, hatoConfig },
      {
        canonicalUserId,
        channel: params.batch.originChannel,
        minCreatedAt: params.savedUserMsg.createdAt + 1,
        compactedUntilTs: params.wmState.compactedUntilTs,
        compactedUntilMsgId: params.wmState.compactedUntilMsgId,
        sentParts: [...params.preReplyState.sentBubbles, ...params.sentMediaNotes],
        err: turnFailure,
      },
    );
    recalledIdsSet.clear();
    deps.clearTurnPendingExecutedEvents();
    deps.refreshTranscriptFromDb();
    throw turnFailure;
  }

  const newMessages = deps.agent.state.messages.slice(params.startIndex);
  const { finalText, totalUsage, toolCalls } = extractTurnMetrics(
    newMessages,
    params.preReplyState.sentMessageRefs,
  );
  const turnMetrics = computeTurnMetrics({
    inputTokens: totalUsage.input,
    outputTokens: totalUsage.output,
    cacheReadTokens: totalUsage.cacheRead,
    cacheWriteTokens: totalUsage.cacheWrite,
    latencyMs,
    ttftMs,
    decodeMs: params.totalDecodeMs > 0 ? params.totalDecodeMs : undefined,
  });

  const trimmedFinal = finalText.trim();
  const isNoReplyFinal = isNoReplyOutput(trimmedFinal);
  const allowSilent = isNoReplyFinal && shouldAllowSilentNoReply(params.batch.combinedText);
  const isSilentNoReply =
    isNoReplyFinal && params.preReplyState.sentBubbles.length === 0 && allowSilent;
  const trailingReply = isNoReplyFinal
    ? allowSilent
      ? ""
      : params.preReplyState.sentBubbles.length > 0
        ? ""
        : "嗯……我在，刚刚差点走神了，你刚才说的再跟我说说？"
    : trimmedFinal ||
      (params.preReplyState.sentBubbles.length > 0 ? "" : "嗯……刚刚走神了一下，你再说一遍？");

  const bubbles = trailingReply
    ? splitIntoBubbles(trailingReply, {
        enabled: hatoConfig.gateway.bubbles.enabled,
        maxPerTurn: hatoConfig.gateway.bubbles.max_per_turn,
        delimiter: hatoConfig.gateway.bubbles.delimiter,
      })
    : [];
  const allBubbles = [...params.preReplyState.sentBubbles, ...bubbles];
  const persistedText = joinPersistedBubbles(allBubbles, {
    enabled: hatoConfig.gateway.bubbles.enabled,
    delimiter: hatoConfig.gateway.bubbles.delimiter,
  });

  if (!isSilentNoReply && persistedText.length > 0) {
    deps.repo.appendRawMessage({
      canonicalUserId,
      channel: params.batch.originChannel,
      role: "assistant",
      content: persistedText,
      createdAt: Math.max(Date.now(), params.savedUserMsg.createdAt + 1),
    });
  }

  if (deps.isPendingTranscriptRefresh()) {
    if (deps.isPendingToolSync()) {
      deps.clearPendingToolSync();
      deps.syncTools();
    }
    deps.clearTurnPendingExecutedEvents();
    deps.refreshTranscriptFromDb();
  } else {
    deps.pruneTurnPayloadBloat();
    deps.flushTurnPendingExecutedEvents();
  }

  const recalledIds = [...recalledIdsSet];
  recalledIdsSet.clear();

  const lastTimeCard = deps.getLastTimeCardSnapshot();
  deps.repo.insertTurnTrace({
    canonicalUserId,
    slot: "persona",
    provider: params.resolvedProviderSlug,
    modelId: params.resolvedModelId,
    api: params.resolvedModelApi,
    inputTokens: totalUsage.input,
    outputTokens: totalUsage.output,
    cacheReadTokens: totalUsage.cacheRead,
    cacheWriteTokens: totalUsage.cacheWrite,
    cacheHitRate: turnMetrics.cacheHitRate,
    ttftMs,
    tps: turnMetrics.decodeTps,
    userPreview: params.userPreview,
    recalledIds,
    timeCardText: isSilentNoReply ? `${lastTimeCard}\n[silent: NO_REPLY]` : lastTimeCard,
    toolCalls,
    steps: extractTraceSteps(newMessages),
    latencyMs,
  });

  return {
    rawText: persistedText,
    bubbles,
    earlyBubbles: params.preReplyState.sentBubbles,
    silent: isSilentNoReply,
    superseded: false,
    usage: totalUsage,
    toolCalls,
    latencyMs,
    ttftMs,
    cacheHitRate: turnMetrics.cacheHitRate,
    tps: turnMetrics.decodeTps,
  };
}

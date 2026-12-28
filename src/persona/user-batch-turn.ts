import type { Agent, } from "@earendil-works/pi-agent-core";
import {
  createInitialSystemMessage,
  toToolDeclaration,
  type ImageContent,
} from "@earendil-works/pi-ai";
import type { BrowserRuntime, SendPhotoToUserFn } from "../browser/runtime.js";
import type { HatoConfig } from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import type { HatoRepository } from "../db/repo.js";
import type { InboundBatch } from "../gateway/types.js";
import type { MemoryRecallItem, MemoryStore } from "../memory/store.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import { formatLlmRetryNotice, type LlmRetryNotice } from "../utils/llm-retry.js";
import { splitIntoBubbles, type BubbleSplitOptions } from "./bubbles.js";
import type { EphemeralTailSnapshot } from "./compaction-fork.js";
import {
  buildEphemeralContextBlock,
  buildStaticSystemPrompt,
  rawRecordToAgentMessage,
} from "./context.js";
import {
  buildBatchUserPreview,
  finalizeUserBatchTurn,
  isNoReplyOutput,
  type ActivePersonaTurnState,
  type PersonaTurnOutput,
  type PreReplyTurnState,
} from "./transcript-sync.js";
import {
  persistUserInboundBatch,
  recallAutoMemoriesForTurn,
} from "./turn-persistence.js";
import {
  extractAssistantText,
  type SubscribeTurnTelemetryParams,
  type TurnTelemetrySubscription,
} from "./turn-telemetry.js";
import type { AnyAgentTool } from "../contracts/agent-tool.js";

export interface HandleUserBatchOptions {
  sendPhotoToUser?: SendPhotoToUserFn;
  sendBubblesToUser?: (bubbles: string[]) => Promise<void>;
  onRetryNotice?: (message: string, notice: LlmRetryNotice) => Promise<void>;
  onTextDelta?: (delta: string) => void;
  onActivityPhase?: (phase: "thinking" | "searching" | "drawing" | "working" | "replying", label: string) => void;
  shouldSuppressSend?: () => boolean;
  signal?: AbortSignal;
}

export interface PersonaUserBatchTurnDeps {
  agent: Agent;
  repo: HatoRepository;
  modelRegistry: ModelRegistry;
  browserRuntime?: BrowserRuntime;
  getHatoConfig: () => HatoConfig;
  getMemoryStore: () => MemoryStore | null;
  getBasePersonaPrompt: () => string;
  getPersonalSkillsIndexText: () => string;
  getAllTools: () => AnyAgentTool[];
  getBubbleOptions: () => BubbleSplitOptions;
  getLiveTraceTracker: () => LiveTraceTracker | null;
  pendingSupersededImages: Map<string, ImageContent[]>;
  sessionInjectedMemoryIds: Set<string>;
  activeTurnRecalledIds: Set<string>;
  turnDispatchedTicketIds: Set<string>;
  setActiveTurnOriginChannel: (channel: InboundBatch["originChannel"]) => void;
  setActiveTurn: (turn: ActivePersonaTurnState | null) => void;
  getActiveTurn: () => ActivePersonaTurnState | null;
  setActiveBeforeToolHook: (
    hook: ((toolName: string, input: unknown) => Promise<void>) | null,
  ) => void;
  setActiveRetryNoticeHook: (
    hook: ((notice: LlmRetryNotice) => Promise<void>) | null,
  ) => void;
  setActivePhotoSender: (sender: SendPhotoToUserFn | null) => void;
  setActiveCallPerf: (start: number | null, firstDelta: number | null) => void;
  setActiveTurnRecalledMemories: (items: MemoryRecallItem[]) => void;
  getActiveTurnRecalledMemories: () => MemoryRecallItem[];
  setActiveTurnTailPinnedOnMessage: (pinned: boolean) => void;
  setActiveTurnEphemeralTail: (tail: EphemeralTailSnapshot | null) => void;
  getActiveTurnEphemeralTail: () => EphemeralTailSnapshot | null;
  setLastCompletedEphemeralTail: (tail: EphemeralTailSnapshot | null) => void;
  setLastTimeCardSnapshot: (text: string) => void;
  getLastTimeCardSnapshot: () => string;
  clearTurnPendingExecutedEvents: () => void;
  resetTurnCounters: () => void;
  syncTranscriptIfDrifted: (canonicalUserId: string) => void;
  subscribeTurnTelemetry: (params: SubscribeTurnTelemetryParams) => TurnTelemetrySubscription;
  isPendingTranscriptRefresh: () => boolean;
  isPendingToolSync: () => boolean;
  clearPendingToolSync: () => void;
  syncTools: () => void;
  refreshTranscriptFromDb: () => void;
  pruneTurnPayloadBloat: () => void;
  flushTurnPendingExecutedEvents: () => void;
}

/**
 * Executes a single Persona user batch turn (persistence, recall, streaming,
 * pre-reply flushing, queueing/abort handling, and finalization).
 */
export async function runPersonaUserBatch(
  deps: PersonaUserBatchTurnDeps,
  batch: InboundBatch,
  loadedImages: ImageContent[] = [],
  options?: HandleUserBatchOptions,
): Promise<PersonaTurnOutput> {
  const canonicalUserId = batch.canonicalUserId;
  deps.setActiveTurnOriginChannel(batch.originChannel);
  const resolved = deps.modelRegistry.resolveSlot("persona");
  deps.agent.state.model = resolved.model;
  deps.agent.state.thinkingLevel = deps.modelRegistry.resolveSlotThinkingLevel("persona");
  deps.syncTranscriptIfDrifted(canonicalUserId);
  deps.clearTurnPendingExecutedEvents();
  deps.turnDispatchedTicketIds.clear();
  deps.resetTurnCounters();

  const { savedUserMsg, wmState } = persistUserInboundBatch(deps.repo, batch);

  const priorImages = deps.pendingSupersededImages.get(canonicalUserId) ?? [];
  const effectiveImages = [...priorImages, ...loadedImages].slice(0, 4);

  const userAgentMsg = rawRecordToAgentMessage(savedUserMsg, deps.repo);
  if (userAgentMsg.role === "hato_user_batch" && effectiveImages.length > 0) {
    userAgentMsg.images = effectiveImages;
  }

  const turnState: ActivePersonaTurnState = {
    canonicalUserId,
    hasToolActivity: false,
    abortedForSupersede: false,
    abortedByStop: false,
    sentAnyBubble: false,
    sentSteerAck: false,
    promptSettled: false,
    unsentStopMsgExists: false,
    lastUserCreatedAt: savedUserMsg.createdAt,
  };
  deps.setActiveTurn(turnState);
  const onTurnAbort = () => {
    if (deps.getActiveTurn() === turnState) {
      turnState.abortedByStop = true;
      deps.agent.abort();
    }
  };
  if (options?.signal) {
    if (options.signal.aborted) {
      turnState.abortedByStop = true;
    } else {
      options.signal.addEventListener("abort", onTurnAbort, { once: true });
    }
  }
  deps.agent.clearAllQueues();

  const startIndex = deps.agent.state.messages.length;
  const turnStartPerf = performance.now();
  const userPreview = buildBatchUserPreview(batch);
  const liveTraceId = `live_persona_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const preReplyState: PreReplyTurnState = {
    latestToolUseMsg: null,
    flushedInTurn: false,
    sentMessageRefs: new Set(),
    sentBubbles: [],
  };
  const sentMediaNotes: string[] = [];

  const trackedSendPhoto: SendPhotoToUserFn | undefined = options?.sendPhotoToUser
    ? async (photo, caption) => {
        await options.sendPhotoToUser!(photo, caption);
        const cap = caption?.trim();
        sentMediaNotes.push(cap ? `[已发送图片：${cap.slice(0, 40)}]` : "[已发送图片]");
      }
    : undefined;

  const liveTraceTracker = deps.getLiveTraceTracker();
  liveTraceTracker?.start({
    id: liveTraceId,
    canonicalUserId,
    slot: "persona",
    provider: resolved.providerSlug,
    modelId: resolved.model.id,
    api: String(resolved.model.api),
    userPreview,
    startedAt: Date.now(),
    progressNote: "思考与生成回复中",
  });

  const telemetry = deps.subscribeTurnTelemetry({
    startIndex,
    turnStartPerf,
    liveTraceId,
    onToolStart: (toolName) => {
      turnState.hasToolActivity = true;
      options?.onActivityPhase?.("working", `正在调用 ${toolName}`);
    },
    onTextDelta: (delta) => {
      options?.onTextDelta?.(delta);
    },
    onThinkingDelta: () => {
      options?.onActivityPhase?.("thinking", "正在思考");
    },
    onToolEnd: (toolName, isError, result) => {
      if (toolName === "send_sticker" && !isError) {
        const resObj =
          result && typeof result === "object"
            ? (result as {
                details?: { ok?: boolean; stickerId?: string };
                content?: Array<{ type?: string; text?: string }>;
              })
            : undefined;
        if (resObj?.details?.ok) {
          const textBlock = Array.isArray(resObj.content)
            ? (resObj.content.find((c) => c.type === "text")?.text ?? "")
            : "";
          const note = textBlock.trim() || `已发送表情包 ${resObj.details.stickerId ?? ""}`.trim();
          sentMediaNotes.push(`[${note}]`);
        }
      }
    },
    onAssistantMessageEnd: (msg) => {
      if (msg.stopReason === "toolUse") {
        turnState.hasToolActivity = true;
        preReplyState.latestToolUseMsg = msg;
      } else {
        preReplyState.latestToolUseMsg = null;
        if (msg.stopReason === "stop" && extractAssistantText(msg).trim().length > 0) {
          turnState.unsentStopMsgExists = true;
        }
      }
    },
  });

  const sendBubblesToUser = options?.sendBubblesToUser;
  deps.setActiveBeforeToolHook(
    sendBubblesToUser
      ? async () => {
          if (preReplyState.flushedInTurn) return;
          if (
            turnState.abortedForSupersede ||
            (!turnState.hasToolActivity && options?.shouldSuppressSend?.())
          ) {
            turnState.abortedForSupersede = true;
            deps.agent.abort();
            return;
          }

          const latestMsg = preReplyState.latestToolUseMsg;
          const rawModelPreText = latestMsg ? extractAssistantText(latestMsg).trim() : "";
          const modelPreText = isNoReplyOutput(rawModelPreText) ? "" : rawModelPreText;
          if (!modelPreText) return;

          const preBubbles = splitIntoBubbles(modelPreText, deps.getBubbleOptions());
          if (preBubbles.length === 0) return;

          preReplyState.flushedInTurn = true;
          turnState.sentAnyBubble = true;
          if (latestMsg && modelPreText) {
            preReplyState.sentMessageRefs.add(latestMsg);
          }
          preReplyState.sentBubbles.push(...preBubbles);
          await sendBubblesToUser(preBubbles);
        }
      : null,
  );

  deps.setActiveTurnRecalledMemories([]);
  deps.activeTurnRecalledIds.clear();

  let retryNoticeSent = false;
  deps.setActiveRetryNoticeHook(
    options?.onRetryNotice
      ? async (notice) => {
          if (retryNoticeSent || turnState.abortedForSupersede || options?.shouldSuppressSend?.()) {
            return;
          }
          retryNoticeSent = true;
          await options.onRetryNotice!(formatLlmRetryNotice(notice), notice);
        }
      : null,
  );

  const hatoConfig = deps.getHatoConfig();
  if (
    !turnState.abortedForSupersede &&
    !options?.signal?.aborted &&
    !options?.shouldSuppressSend?.()
  ) {
    const recalledItems = await recallAutoMemoriesForTurn(
      { hatoConfig, memoryStore: deps.getMemoryStore() },
      { canonicalUserId, queryText: batch.combinedText, signal: options?.signal },
    );
    if (recalledItems.length > 0) {
      const freshItems: MemoryRecallItem[] = [];
      for (const item of recalledItems) {
        const key = `${item.bank}:${item.id}`;
        deps.activeTurnRecalledIds.add(key);
        if (!deps.sessionInjectedMemoryIds.has(key)) {
          deps.sessionInjectedMemoryIds.add(key);
          freshItems.push(item);
        }
      }
      deps.setActiveTurnRecalledMemories(freshItems);
    }
  }

  deps.setActivePhotoSender(trackedSendPhoto ?? null);
  deps.browserRuntime?.setPhotoSender(trackedSendPhoto ?? null);
  const allTools = deps.getAllTools();
  deps.agent.state.tools = allTools;
  if (
    deps.agent.state.messages.length === 1 &&
    deps.agent.state.messages[0]?.role === "system"
  ) {
    const systemPromptText = buildStaticSystemPrompt(
      deps.getBasePersonaPrompt(),
      deps.repo,
      deps.getPersonalSkillsIndexText(),
      "",
      deps.getBubbleOptions(),
    );
    const refreshedLeading = createInitialSystemMessage(
      systemPromptText,
      allTools.map(toToolDeclaration),
    );
    if (refreshedLeading) {
      deps.agent.state.messages = [refreshedLeading];
    }
  }
  const frozenNowMs = Date.now();
  const frozenEphemeral = buildEphemeralContextBlock({
    nowMs: frozenNowMs,
    repo: deps.repo,
    canonicalUserId,
    baseTimezone: hatoConfig.owner.timezone,
    quietHours: hatoConfig.owner.quiet_hours,
    recalledMemories: deps.getActiveTurnRecalledMemories(),
  });
  deps.setLastTimeCardSnapshot(frozenEphemeral.tailText);
  if (userAgentMsg.role === "hato_user_batch") {
    userAgentMsg.ephemeralTail = frozenEphemeral.tailText;
    deps.setActiveTurnTailPinnedOnMessage(true);
    deps.setActiveTurnEphemeralTail(null);
  } else {
    deps.setActiveTurnTailPinnedOnMessage(false);
    deps.setActiveTurnEphemeralTail({
      tailText: frozenEphemeral.tailText,
      timeCardText: frozenEphemeral.tailText,
      timestamp: frozenNowMs,
    });
  }

  let promptErr: unknown = null;
  try {
    if (
      !turnState.abortedForSupersede &&
      !turnState.abortedByStop &&
      !options?.shouldSuppressSend?.()
    ) {
      await deps.agent.prompt(userAgentMsg);
      while (
        !turnState.abortedForSupersede &&
        !turnState.abortedByStop &&
        deps.agent.hasQueuedMessages()
      ) {
        await deps.agent.continue();
      }
    } else if (!turnState.abortedByStop) {
      turnState.abortedForSupersede = true;
    }
  } catch (err) {
    promptErr = err;
  } finally {
    turnState.promptSettled = true;
    deps.setActiveTurnTailPinnedOnMessage(false);
    deps.setActiveBeforeToolHook(null);
    deps.setActiveRetryNoticeHook(null);
    deps.setActivePhotoSender(null);
    deps.browserRuntime?.setPhotoSender(null);
    telemetry.unsubscribe();
    deps.setActiveCallPerf(null, null);
    deps.setActiveTurnRecalledMemories([]);
    deps.turnDispatchedTicketIds.clear();
    deps.resetTurnCounters();
    const ephemeralTail = deps.getActiveTurnEphemeralTail();
    if (!promptErr && !turnState.abortedForSupersede && !turnState.abortedByStop && ephemeralTail) {
      deps.setLastCompletedEphemeralTail(ephemeralTail);
    }
    deps.setActiveTurnEphemeralTail(null);
    liveTraceTracker?.finish(liveTraceId);
    options?.signal?.removeEventListener("abort", onTurnAbort);
    if (deps.getActiveTurn() === turnState) {
      deps.setActiveTurn(null);
    }
  }

  const { turnFirstDeltaPerf, totalDecodeMs } = telemetry.getTiming();
  return finalizeUserBatchTurn(
    {
      agent: deps.agent,
      repo: deps.repo,
      getHatoConfig: deps.getHatoConfig,
      pendingSupersededImages: deps.pendingSupersededImages,
      getActiveTurnRecalledIds: () => deps.activeTurnRecalledIds,
      getLastTimeCardSnapshot: deps.getLastTimeCardSnapshot,
      clearTurnPendingExecutedEvents: deps.clearTurnPendingExecutedEvents,
      isPendingTranscriptRefresh: deps.isPendingTranscriptRefresh,
      isPendingToolSync: deps.isPendingToolSync,
      clearPendingToolSync: deps.clearPendingToolSync,
      syncTools: deps.syncTools,
      refreshTranscriptFromDb: deps.refreshTranscriptFromDb,
      pruneTurnPayloadBloat: deps.pruneTurnPayloadBloat,
      flushTurnPendingExecutedEvents: deps.flushTurnPendingExecutedEvents,
    },
    {
      batch,
      savedUserMsg,
      wmState,
      userAgentMsg,
      effectiveImages,
      turnState,
      preReplyState,
      sentMediaNotes,
      resolvedProviderSlug: resolved.providerSlug,
      resolvedModelId: resolved.model.id,
      resolvedModelApi: String(resolved.model.api),
      userPreview,
      startIndex,
      turnStartPerf,
      turnFirstDeltaPerf,
      totalDecodeMs,
      promptErr,
      shouldSuppressSend: options?.shouldSuppressSend,
    },
  );
}

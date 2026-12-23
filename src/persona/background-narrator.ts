import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { BrowserRuntime, SendPhotoToUserFn } from "../browser/runtime.js";
import type { HatoConfig } from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import type { HatoRepository } from "../db/repo.js";
import type { InboundBatch } from "../gateway/types.js";
import type { MemoryStore } from "../memory/store.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import {
  buildFailedTraceSteps,
  computeTurnMetrics,
  extractTraceSteps,
} from "../stats/metrics.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import { joinPersistedBubbles, splitIntoBubbles } from "./bubbles.js";
import type { EphemeralTailSnapshot } from "./compaction-fork.js";
import {
  NARRATION_STYLE_ANCHOR,
  buildEphemeralContextBlock,
  buildRecentSessionsContextBlock,
  rawRecordToAgentMessage,
} from "./context.js";
import type { PersonaNarrateBackgroundEventParams } from "./runtime-interface.js";
import { NO_REPLY_SENTINEL, isNoReplyOutput } from "./transcript-sync.js";
import { recallAutoMemoriesForTurn } from "./turn-persistence.js";
import {
  extractTurnMetrics,
  type SubscribeTurnTelemetryParams,
  type TurnTelemetrySubscription,
} from "./turn-telemetry.js";

export type NarrateBackgroundEventParams = PersonaNarrateBackgroundEventParams;

export interface BackgroundNarratorDeps {
  agent: Agent;
  modelRegistry: ModelRegistry;
  repo: HatoRepository;
  browserRuntime?: BrowserRuntime;
  getHatoConfig: () => HatoConfig;
  getMemoryStore: () => MemoryStore | null;
  getEffectiveTimezone: (canonicalUserId: string) => string;
  sessionInjectedMemoryIds: Set<string>;
  sessionInjectedSessionIds: Set<string>;
  getAllTools: () => AgentTool<any>[];
  getLiveTraceTracker: () => LiveTraceTracker | null;
  setActiveTurnOriginChannel: (channel: InboundBatch["originChannel"]) => void;
  setActivePhotoSender: (sender: SendPhotoToUserFn | null) => void;
  setActiveTurnTailPinnedOnMessage: (pinned: boolean) => void;
  setLastTimeCardSnapshot: (snapshot: string) => void;
  getActiveTurnEphemeralTail: () => EphemeralTailSnapshot | null;
  setActiveTurnEphemeralTail: (tail: EphemeralTailSnapshot | null) => void;
  setLastCompletedEphemeralTail: (tail: EphemeralTailSnapshot | null) => void;
  clearActiveCallTiming: () => void;
  clearTurnDispatchedTicketIds: () => void;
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
 * Narrate a background ticket result, question, or schedule event in Persona's voice
 * without touching verbatim blocks or artifacts.
 */
export async function narratePersonaBackgroundEvent(
  deps: BackgroundNarratorDeps,
  params: NarrateBackgroundEventParams,
): Promise<string[]> {
  const hatoConfig = deps.getHatoConfig();
  deps.setActiveTurnOriginChannel(params.channel);
  const resolved = deps.modelRegistry.resolveSlot("persona");
  deps.agent.state.model = resolved.model;
  deps.agent.state.thinkingLevel = deps.modelRegistry.resolveSlotThinkingLevel("persona");
  deps.syncTranscriptIfDrifted(params.canonicalUserId);
  deps.clearTurnPendingExecutedEvents();
  deps.clearTurnDispatchedTicketIds();
  deps.resetTurnCounters();
  deps.agent.state.tools = deps.getAllTools();

  if (params.persistEvent !== false) {
    const savedEvent = deps.repo.appendRawMessage({
      canonicalUserId: params.canonicalUserId,
      channel: params.channel,
      role: "executed_event",
      content: params.eventSummary,
      createdAt: Date.now(),
    });
    deps.agent.state.messages = [
      ...deps.agent.state.messages,
      rawRecordToAgentMessage(savedEvent, deps.repo),
    ];
  }

  const startIndex = deps.agent.state.messages.length;
  const startPerf = performance.now();
  const userPreview = params.eventSummary.replace(/\s+/g, " ").trim().slice(0, 100);
  const liveTraceId = `live_persona_bg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const liveTraceTracker = deps.getLiveTraceTracker();

  liveTraceTracker?.start({
    id: liveTraceId,
    canonicalUserId: params.canonicalUserId,
    slot: "persona",
    provider: resolved.providerSlug,
    modelId: resolved.model.id,
    api: String(resolved.model.api),
    userPreview,
    startedAt: Date.now(),
    progressNote: "处理后台事件回复",
  });

  const telemetry = deps.subscribeTurnTelemetry({
    startIndex,
    turnStartPerf: startPerf,
    liveTraceId,
  });

  const frozenNowMs = Date.now();
  const recallQuery = params.autoRecallQuery?.trim() ?? "";
  const recalledItems = recallQuery
    ? await recallAutoMemoriesForTurn(
        { hatoConfig, memoryStore: deps.getMemoryStore() },
        {
          canonicalUserId: params.canonicalUserId,
          queryText: recallQuery,
          seenMemoryKeys: deps.sessionInjectedMemoryIds,
        },
      )
    : [];
  const recalledIds = recalledItems.map((m) => `${m.bank}:${m.id}`);
  const recentSessions = params.includeRecentSessions
    ? buildRecentSessionsContextBlock({
        repo: deps.repo,
        canonicalUserId: params.canonicalUserId,
        nowMs: frozenNowMs,
        timezone: deps.getEffectiveTimezone(params.canonicalUserId),
        excludeSessionIds: deps.sessionInjectedSessionIds,
      })
    : null;
  const frozenEphemeral = buildEphemeralContextBlock({
    nowMs: frozenNowMs,
    repo: deps.repo,
    canonicalUserId: params.canonicalUserId,
    baseTimezone: hatoConfig.owner.timezone,
    quietHours: hatoConfig.owner.quiet_hours,
    recalledMemories: recalledItems,
  });
  deps.setLastTimeCardSnapshot(frozenEphemeral.tailText);
  deps.setActiveTurnTailPinnedOnMessage(true);
  deps.setActiveTurnEphemeralTail(null);
  deps.setActivePhotoSender(params.sendPhotoToUser ?? null);
  deps.browserRuntime?.setPhotoSender(
    params.sendPhotoToUser
      ? (photo, caption) => params.sendPhotoToUser!(photo, caption)
      : null,
  );

  let promptErr: unknown = null;
  try {
    const attachedImages = params.images?.slice(0, 4) ?? [];
    const baseNarrationPromptText =
      params.persistEvent !== false
        ? `${params.promptInstruction}\n${NARRATION_STYLE_ANCHOR}`
        : params.promptInstruction;
    const narrationPromptText = recentSessions?.text
      ? `${baseNarrationPromptText}\n\n${recentSessions.text}`
      : baseNarrationPromptText;
    await deps.agent.prompt({
      role: "user",
      content: [
        { type: "text", text: narrationPromptText },
        ...attachedImages,
        { type: "text", text: frozenEphemeral.tailText },
      ],
      timestamp: frozenNowMs,
    });
  } catch (err) {
    promptErr = err;
  } finally {
    telemetry.unsubscribe();
    deps.setActivePhotoSender(null);
    deps.browserRuntime?.setPhotoSender(null);
    deps.setActiveTurnTailPinnedOnMessage(false);
    deps.clearActiveCallTiming();
    const activeTail = deps.getActiveTurnEphemeralTail();
    if (!promptErr && !deps.agent.state.errorMessage && activeTail) {
      deps.setLastCompletedEphemeralTail(activeTail);
    }
    deps.setActiveTurnEphemeralTail(null);
    deps.clearTurnDispatchedTicketIds();
    deps.resetTurnCounters();
    liveTraceTracker?.finish(liveTraceId);
  }

  const turnFailure =
    promptErr ?? (deps.agent.state.errorMessage ? new Error(deps.agent.state.errorMessage) : null);
  if (turnFailure) {
    for (const key of recalledIds) {
      deps.sessionInjectedMemoryIds.delete(key);
    }
    logWarn("PERSONA", `narrateBackgroundEvent failed: ${summarizeError(turnFailure)}`);
    const { turnFirstDeltaPerf, totalDecodeMs } = telemetry.getTiming();
    const latencyMs = Math.max(1, Math.round(performance.now() - startPerf));
    const ttftMs =
      turnFirstDeltaPerf !== null ? Math.max(0, Math.round(turnFirstDeltaPerf - startPerf)) : latencyMs;
    const failedMessages = deps.agent.state.messages.slice(startIndex);
    const { totalUsage, toolCalls } = extractTurnMetrics(failedMessages);
    const failedMetrics = computeTurnMetrics({
      inputTokens: totalUsage.input,
      outputTokens: totalUsage.output,
      cacheReadTokens: totalUsage.cacheRead,
      cacheWriteTokens: totalUsage.cacheWrite,
      latencyMs,
      ttftMs,
      decodeMs: totalDecodeMs > 0 ? totalDecodeMs : undefined,
    });
    try {
      deps.repo.insertTurnTrace({
        canonicalUserId: params.canonicalUserId,
        slot: "persona",
        provider: resolved.providerSlug,
        modelId: resolved.model.id,
        api: String(resolved.model.api),
        inputTokens: totalUsage.input,
        outputTokens: totalUsage.output,
        cacheReadTokens: totalUsage.cacheRead,
        cacheWriteTokens: totalUsage.cacheWrite,
        cacheHitRate: failedMetrics.cacheHitRate,
        ttftMs,
        tps: failedMetrics.decodeTps,
        userPreview,
        recalledIds,
        timeCardText: `${params.promptInstruction}\n[error] ${summarizeError(turnFailure)}`.trim(),
        toolCalls,
        steps: buildFailedTraceSteps(failedMessages, turnFailure),
        latencyMs,
      });
    } catch {
      // Ignore trace persistence failures on background narration errors.
    }
    deps.clearTurnPendingExecutedEvents();
    if (params.fallbackToSummary === false) {
      deps.refreshTranscriptFromDb();
      return [];
    }
    const fallbackText = (params.fallbackMessage ?? params.eventSummary).trim();
    if (fallbackText) {
      const saved = deps.repo.appendRawMessage({
        canonicalUserId: params.canonicalUserId,
        channel: params.channel,
        role: "assistant",
        content: fallbackText,
        createdAt: Date.now(),
      });
      params.onAssistantMessagePersisted?.(saved.id);
    }
    deps.refreshTranscriptFromDb();
    return fallbackText ? [fallbackText] : [];
  }

  const { turnFirstDeltaPerf, totalDecodeMs } = telemetry.getTiming();
  for (const sid of recentSessions?.sessionIds ?? []) {
    deps.sessionInjectedSessionIds.add(sid);
  }
  const latencyMs = Math.max(1, Math.round(performance.now() - startPerf));
  const ttftMs =
    turnFirstDeltaPerf !== null ? Math.max(0, Math.round(turnFirstDeltaPerf - startPerf)) : latencyMs;

  const newMessages = deps.agent.state.messages.slice(startIndex);
  const { finalText, totalUsage, toolCalls } = extractTurnMetrics(newMessages);
  const trimmed = finalText.trim();
  if (!trimmed && params.fallbackToSummary === false) {
    deps.clearTurnPendingExecutedEvents();
    deps.refreshTranscriptFromDb();
    return [];
  }
  if (isNoReplyOutput(trimmed)) {
    if (params.fallbackToSummary === false) {
      deps.clearTurnPendingExecutedEvents();
      deps.refreshTranscriptFromDb();
      return [NO_REPLY_SENTINEL];
    }
  }
  const reply = (isNoReplyOutput(trimmed) ? "" : trimmed) || params.fallbackMessage || params.eventSummary;
  const bubbles = splitIntoBubbles(reply, {
    enabled: hatoConfig.gateway.bubbles.enabled,
    maxPerTurn: hatoConfig.gateway.bubbles.max_per_turn,
    delimiter: hatoConfig.gateway.bubbles.delimiter,
  });

  const persisted = joinPersistedBubbles(bubbles, {
    enabled: hatoConfig.gateway.bubbles.enabled,
    delimiter: hatoConfig.gateway.bubbles.delimiter,
  });
  if (persisted) {
    const saved = deps.repo.appendRawMessage({
      canonicalUserId: params.canonicalUserId,
      channel: params.channel,
      role: "assistant",
      content: persisted,
      createdAt: Date.now(),
    });
    params.onAssistantMessagePersisted?.(saved.id);
  }

  const metrics = computeTurnMetrics({
    inputTokens: totalUsage.input,
    outputTokens: totalUsage.output,
    cacheReadTokens: totalUsage.cacheRead,
    cacheWriteTokens: totalUsage.cacheWrite,
    latencyMs,
    ttftMs,
    decodeMs: totalDecodeMs > 0 ? totalDecodeMs : undefined,
  });
  deps.repo.insertTurnTrace({
    canonicalUserId: params.canonicalUserId,
    slot: "persona",
    provider: resolved.providerSlug,
    modelId: resolved.model.id,
    api: String(resolved.model.api),
    inputTokens: totalUsage.input,
    outputTokens: totalUsage.output,
    cacheReadTokens: totalUsage.cacheRead,
    cacheWriteTokens: totalUsage.cacheWrite,
    cacheHitRate: metrics.cacheHitRate,
    ttftMs,
    tps: metrics.decodeTps,
    userPreview,
    recalledIds,
    timeCardText: params.promptInstruction,
    toolCalls,
    steps: extractTraceSteps(newMessages),
    latencyMs,
  });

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
  return bubbles.length > 0 ? bubbles : [reply];
}

import type { Usage } from "@earendil-works/pi-ai";
import type { BrowserRuntime, SendPhotoToUserFn } from "../../browser/runtime.js";
import { resolvePersonaLoopConfig, type HatoConfig } from "../../config/app.js";
import type { HatoRepository } from "../../db/repo.js";
import type { InboundBatch } from "../../gateway/types.js";
import type { MemoryRecallItem, MemoryStore } from "../../memory/store.js";
import type { LiveTraceTracker } from "../../stats/live-trace.js";
import { logError, logWarn, summarizeError } from "../../utils/logger.js";
import { joinPersistedBubbles } from "../bubbles.js";
import {
  buildEphemeralContextBlock,
  buildRecentSessionsContextBlock,
  NARRATION_STYLE_ANCHOR,
} from "../context.js";
import type { PersonaNarrateBackgroundEventParams } from "../runtime-interface.js";
import { isNoReplyOutput } from "../transcript-sync.js";
import { recallAutoMemoriesForTurn } from "../turn-persistence.js";
import type { AcpPromptBlock, AcpPromptOutcome, PersonaAcpSession } from "./acp-session.js";
import type { AgyExternalContextSyncer } from "./external-context-syncer.js";
import type { HatoToolsHttpMcpServer } from "./mcp-server.js";
import { mergeAcpPromptOutcomes } from "./steer-controller.js";

export function emptyPiUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function formatRecalledMemoryTail(items: readonly MemoryRecallItem[]): string {
  if (items.length === 0) return "";
  const lines = items.map((m) => `- (${m.bank}) ${m.content}`);
  return `<recalled_memory>\n${lines.join("\n")}\n</recalled_memory>`;
}

export function computeAgyOutcomeTiming(
  outcome: AcpPromptOutcome | undefined,
  turnStartPerf: number,
): { latencyMs: number; ttftMs: number; tps: number | null; cacheHitRate: number } {
  const latencyMs = Math.max(1, Math.round(performance.now() - turnStartPerf));
  const ttftMs =
    typeof outcome?.ttftMs === "number"
      ? Math.min(latencyMs, Math.max(0, outcome.ttftMs))
      : latencyMs;
  const genDurationMs = Math.max(1, latencyMs - ttftMs);
  const usage = outcome?.usage;
  const outputTokens = usage?.outputTokens ?? 0;
  const tps =
    outputTokens > 0
      ? Math.round((outputTokens / (genDurationMs / 1000)) * 10) / 10
      : null;
  const inputTokens = usage?.inputTokens ?? 0;
  const cachedReadTokens = usage?.cachedReadTokens ?? 0;
  const cachedWriteTokens = usage?.cachedWriteTokens ?? 0;
  const totalIn = inputTokens + cachedReadTokens + cachedWriteTokens;
  const cacheHitRate = totalIn > 0 ? cachedReadTokens / totalIn : 0;
  return { latencyMs, ttftMs, tps, cacheHitRate };
}

export function recordAgyTurnTraceMetrics(
  repo: HatoRepository,
  params: {
    canonicalUserId: string;
    modelId: string;
    outcome: AcpPromptOutcome | undefined;
    turnStartPerf: number;
    userPreview: string;
    recalledIds: string[];
    timeCardText: string;
    toolCalls: string[];
  },
): { latencyMs: number; ttftMs: number; cacheHitRate: number; tps: number | null } {
  const { latencyMs, ttftMs, tps, cacheHitRate } = computeAgyOutcomeTiming(
    params.outcome,
    params.turnStartPerf,
  );
  const usage = params.outcome?.usage;
  try {
    repo.insertTurnTrace({
      canonicalUserId: params.canonicalUserId,
      slot: "persona",
      provider: "agy-acp",
      modelId: params.modelId,
      api: "acp",
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      cacheReadTokens: usage?.cachedReadTokens ?? 0,
      cacheWriteTokens: usage?.cachedWriteTokens ?? 0,
      cacheHitRate,
      ttftMs,
      tps,
      userPreview: params.userPreview,
      recalledIds: params.recalledIds,
      timeCardText: params.timeCardText,
      toolCalls: params.toolCalls,
      steps: [],
      latencyMs,
    });
  } catch {
    // ignore trace DB error
  }
  return { latencyMs, ttftMs, cacheHitRate, tps };
}

export interface AgyComplianceFailureInfo {
  source: "turn" | "narration";
  toolCallCount: number;
  deniedBuiltinCount: number;
}

export interface AgyNarratorDeps {
  repo: HatoRepository;
  browserRuntime: BrowserRuntime;
  getHatoConfig: () => HatoConfig;
  getMemoryStore: () => MemoryStore | null;
  getEffectiveTimezone: (canonicalUserId: string) => string;
  sessionInjectedMemoryIds: Set<string>;
  sessionInjectedSessionIds: Set<string>;
  mcpServer: HatoToolsHttpMcpServer;
  acpSession: PersonaAcpSession;
  externalContextSyncer: AgyExternalContextSyncer;
  getLiveTraceTracker: () => LiveTraceTracker | null;
  setActiveTurnOriginChannel: (channel: InboundBatch["originChannel"]) => void;
  setActivePhotoSender: (sender: SendPhotoToUserFn | null) => void;
  setActiveNarrationToolCalls: (calls: string[] | null) => void;
  resetTurnCounters: () => void;
  collectExternalContextBlock: (
    canonicalUserId: string,
    wmState: ReturnType<HatoRepository["getWorkingMemory"]>,
    excludeIds?: Set<string>,
  ) => string | null;
  splitAgyReplyText: (text: string, alreadySentCount: number) => string[];
  flushPendingToolSyncIfIdle: () => void;
  onComplianceSuccess: () => void;
  onComplianceFailure: (info: AgyComplianceFailureInfo) => void;
}

export async function narrateAgyBackgroundEvent(
  deps: AgyNarratorDeps,
  params: PersonaNarrateBackgroundEventParams,
): Promise<string[]> {
  const hatoConfig = deps.getHatoConfig();
  deps.setActiveTurnOriginChannel(params.channel);
  deps.resetTurnCounters();

  const narrationStartPerf = performance.now();
  const excludeIds = new Set<string>();
  if (params.persistEvent !== false) {
    const savedEvt = deps.repo.appendRawMessage({
      canonicalUserId: params.canonicalUserId,
      channel: params.channel,
      role: "executed_event",
      content: params.eventSummary,
      createdAt: Date.now(),
    });
    deps.externalContextSyncer.trackOwnMessageId(savedEvt.id);
    excludeIds.add(savedEvt.id);
  }

  const wmState = deps.repo.getWorkingMemory(params.canonicalUserId);
  const isFreshSession = !deps.acpSession.sessionId;
  const nowMs = Date.now();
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
  const compactionSummaryBlock =
    isFreshSession && wmState.summaryText.trim()
      ? `<compaction_summary>\n${wmState.summaryText.trim()}\n</compaction_summary>`
      : null;
  const recentSessions = params.includeRecentSessions
    ? buildRecentSessionsContextBlock({
        repo: deps.repo,
        canonicalUserId: params.canonicalUserId,
        nowMs,
        timezone: deps.getEffectiveTimezone(params.canonicalUserId),
        excludeSessionIds: deps.sessionInjectedSessionIds,
      })
    : null;
  const externalBlock = deps.collectExternalContextBlock(
    params.canonicalUserId,
    wmState,
    excludeIds,
  );
  const ephemeral = buildEphemeralContextBlock({
    nowMs,
    repo: deps.repo,
    canonicalUserId: params.canonicalUserId,
    baseTimezone: hatoConfig.owner.timezone,
    quietHours: hatoConfig.owner.quiet_hours,
    activeChannel: params.channel,
  });
  const narrationParts = [
    params.persistEvent !== false
      ? `${params.promptInstruction}\n${NARRATION_STYLE_ANCHOR}`
      : params.promptInstruction,
    compactionSummaryBlock,
    recentSessions?.text ?? null,
    formatRecalledMemoryTail(recalledItems) || null,
    externalBlock,
    ephemeral.tailText,
  ].filter(Boolean);
  const narrationText = narrationParts.join("\n\n");

  const blocks: AcpPromptBlock[] = [];
  for (const img of (params.images ?? []).slice(0, 4)) {
    blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
  }
  blocks.push({ type: "text", text: narrationText });

  const sentBubbles: string[] = [];
  let noReplyCalled = false;
  const narrationToolCalls: string[] = [];
  const loopCfg = resolvePersonaLoopConfig(hatoConfig);
  const liveTraceId = `live_agy_narr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const liveTraceTracker = deps.getLiveTraceTracker();
  liveTraceTracker?.start({
    id: liveTraceId,
    canonicalUserId: params.canonicalUserId,
    slot: "persona",
    provider: "agy-acp",
    modelId: loopCfg.agy.model,
    api: "acp",
    userPreview: params.eventSummary.replace(/\s+/g, " ").trim().slice(0, 60) || null,
    startedAt: Date.now(),
    progressNote: "agy acp 后台播报中",
  });

  deps.setActiveNarrationToolCalls(narrationToolCalls);
  deps.setActivePhotoSender(params.sendPhotoToUser ?? null);
  deps.browserRuntime?.setPhotoSender(params.sendPhotoToUser ?? null);
  deps.mcpServer.setTurnSink({
    onReply: (text) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (isNoReplyOutput(trimmed)) {
        if (sentBubbles.length === 0) {
          noReplyCalled = true;
        }
        return;
      }
      const parts = deps.splitAgyReplyText(trimmed, sentBubbles.length);
      if (parts.length > 0) {
        sentBubbles.push(...parts);
        return {
          deliveredTo: params.channel,
          bubbles: parts.length,
        };
      }
    },
    onNoReply: () => {
      if (sentBubbles.length === 0) {
        noReplyCalled = true;
      }
    },
  });

  const persistNarrationFallback = (text: string): string[] => {
    const saved = deps.repo.appendRawMessage({
      canonicalUserId: params.canonicalUserId,
      channel: params.channel,
      role: "assistant",
      content: text,
      createdAt: Date.now(),
    });
    deps.externalContextSyncer.trackOwnMessageId(saved.id);
    params.onAssistantMessagePersisted?.(saved.id);
    return [text];
  };

  const reportComplianceFailure = (deniedBuiltinCount: number): void => {
    deps.onComplianceFailure({
      source: "narration",
      toolCallCount: narrationToolCalls.length,
      deniedBuiltinCount,
    });
  };

  let outcome: AcpPromptOutcome | undefined;
  let nudgeSent = false;
  try {
    await deps.acpSession.ensureSession([deps.mcpServer.getAcpMcpServerSpec()]);
    outcome = await deps.acpSession.sendPrompt(blocks, {
      silentTimeoutMs: loopCfg.agy.silentTimeoutMs,
    });
    if (
      !outcome.timedOut &&
      !outcome.error &&
      outcome.stopReason !== "cancelled" &&
      sentBubbles.length === 0 &&
      !noReplyCalled
    ) {
      nudgeSent = true;
      const deniedList = outcome.deniedBuiltinTools;
      const nudgeText =
        deniedList.length > 0
          ? `[system_notice] Your built-in tool call (${deniedList.join(", ")}) was denied by the permission policy, and you have not called \`reply\` or \`no_reply\` yet. Do not retry denied built-in tools; use \`hato_tools\` (\`read_artifact\`, \`self_config\`, \`delegate\`) instead. Call \`reply\` now to summarize the background event for the user (or \`no_reply\` if truly silent).`
          : `[system_notice] You did not call \`reply\` or \`no_reply\` for this background event; plain text output is never delivered to the user. Call \`reply\` now to send your message (or \`no_reply\` if truly silent).`;
      logWarn(
        "PERSONA",
        `agy narration ended without reply/no_reply (denied=${deniedList.join(",") || "none"}); sending 1-time compliance nudge`,
      );
      const nudgeOutcome = await deps.acpSession.sendPrompt([{ type: "text", text: nudgeText }], {
        silentTimeoutMs: Math.min(loopCfg.agy.silentTimeoutMs, 45_000),
      });
      outcome = mergeAcpPromptOutcomes(outcome, nudgeOutcome);
    }
    if (!outcome.timedOut && !outcome.error && outcome.stopReason !== "cancelled") {
      for (const sid of recentSessions?.sessionIds ?? []) {
        deps.sessionInjectedSessionIds.add(sid);
      }
    } else {
      for (const key of recalledIds) {
        deps.sessionInjectedMemoryIds.delete(key);
      }
    }
    recordAgyTurnTraceMetrics(deps.repo, {
      canonicalUserId: params.canonicalUserId,
      modelId: loopCfg.agy.model,
      outcome,
      turnStartPerf: narrationStartPerf,
      userPreview: `[narration] ${params.eventSummary.replace(/\s+/g, " ").trim()}`.slice(0, 60),
      recalledIds,
      timeCardText: ephemeral.tailText,
      toolCalls: narrationToolCalls,
    });
    if (outcome.timedOut || outcome.error) {
      if (outcome.timedOut) {
        await deps.acpSession.close();
        if (nudgeSent) {
          reportComplianceFailure(outcome.deniedBuiltinTools.length);
        }
      }
      logError(
        "PERSONA",
        `agy narrateBackgroundEvent failed (event=${params.eventSummary.slice(0, 80)})`,
        outcome.error ?? "agy acp silent timeout",
      );
      if (params.fallbackMessage) return persistNarrationFallback(params.fallbackMessage);
      if (params.fallbackToSummary) return persistNarrationFallback(params.eventSummary);
      return [];
    }
    if (sentBubbles.length > 0) {
      deps.onComplianceSuccess();
      const persistedContent = joinPersistedBubbles(sentBubbles, {
        enabled: hatoConfig.gateway.bubbles.enabled,
        delimiter: hatoConfig.gateway.bubbles.delimiter,
      });
      const saved = deps.repo.appendRawMessage({
        canonicalUserId: params.canonicalUserId,
        channel: params.channel,
        role: "assistant",
        content: persistedContent,
        createdAt: Date.now(),
      });
      deps.externalContextSyncer.trackOwnMessageId(saved.id);
      params.onAssistantMessagePersisted?.(saved.id);
      return sentBubbles;
    }
    if (noReplyCalled) {
      deps.onComplianceSuccess();
      return ["[NO_REPLY]"];
    }
    logWarn(
      "PERSONA",
      `agy narration ended without calling reply or no_reply (stopReason=${outcome.stopReason ?? "unknown"}); event=${params.eventSummary.slice(0, 80)}`,
    );
    reportComplianceFailure(outcome.deniedBuiltinTools.length);
    if (params.fallbackMessage) return persistNarrationFallback(params.fallbackMessage);
    return [];
  } catch (err) {
    for (const key of recalledIds) {
      deps.sessionInjectedMemoryIds.delete(key);
    }
    logWarn("PERSONA", `agy narrateBackgroundEvent failed: ${summarizeError(err)}`);
    if (params.fallbackMessage) return persistNarrationFallback(params.fallbackMessage);
    if (params.fallbackToSummary) return persistNarrationFallback(params.eventSummary);
    return [];
  } finally {
    deps.mcpServer.setTurnSink(null);
    deps.setActivePhotoSender(null);
    deps.browserRuntime?.setPhotoSender(null);
    deps.setActiveNarrationToolCalls(null);
    liveTraceTracker?.finish(liveTraceId);
    deps.flushPendingToolSyncIfIdle();
  }
}

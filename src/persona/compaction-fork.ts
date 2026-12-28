import {
  DEFAULT_AGENT_IDENTITY,
  type Agent,
  type AgentMessage,
} from "@earendil-works/pi-agent-core";
import {
  createInitialSystemMessage,
  normalizeContext,
  toToolDeclaration,
  type AssistantMessage,
  type Message,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { resolveLlmRetryConfig, type HatoConfig } from "../config/app.js";
import type { GoogleExplicitCacheManager } from "../config/google-explicit-cache.js";
import { supportsCustomFetchOption, type ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository, RawMessageRecord } from "../db/repo.js";
import {
  buildFailedTraceSteps,
  computeTurnMetrics,
  extractTraceSteps,
  formatLlmTelemetryLog,
} from "../stats/metrics.js";
import { formatLocalDateTime } from "../time/clock.js";
import { streamSimpleWithReasoningFallback } from "../utils/llm-retry.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import type { BubbleSplitOptions } from "./bubbles.js";
import {
  buildStaticSystemPrompt,
  convertHatoMessagesToLlm,
  rawRecordToAgentMessage,
} from "./context.js";
import { stripErrorInterruptionNotices } from "./interruption.js";
import { extractAssistantText } from "./turn-telemetry.js";

export interface EphemeralTailSnapshot {
  tailText: string;
  timeCardText: string;
  timestamp: number;
  anchorMessageId?: string;
  anchorAgentIndex?: number;
}

export interface CompactionForkParams {
  canonicalUserId: string;
  previousSummary: string;
  messagesToSummarize: RawMessageRecord[];
}

export interface CompactionForkDeps {
  agent: Agent;
  modelRegistry: ModelRegistry;
  proxyRouter: ScopedProxyRouter;
  repo: HatoRepository;
  googleExplicitCache: GoogleExplicitCacheManager;
  getHatoConfig: () => HatoConfig;
  getEffectiveTimezone: (canonicalUserId: string) => string;
  getBasePersonaPrompt: () => string;
  getPersonalSkillsIndexText: () => string;
  getBubbleOptions: () => BubbleSplitOptions;
  getLastCompletedEphemeralTail: () => EphemeralTailSnapshot | null;
  fallbackToCurator: (params: CompactionForkParams) => Promise<string>;
}

/**
 * Cache-safe read-only forked compaction (CodingAgent pattern):
 * clones the live Persona wire prefix (system prompt, tool declarations, conversation history,
 * and last completed ephemeral tail) without mutating `agent.state.messages`, appends a
 * single no-tool compaction prompt, and falls back to `curator` if tools/empty output occur.
 */
export async function summarizeCompactionByForkingConversation(
  deps: CompactionForkDeps,
  params: CompactionForkParams,
): Promise<string> {
  const hatoConfig = deps.getHatoConfig();
  const resolved = deps.modelRegistry.resolveSlot("persona");
  const tz = deps.getEffectiveTimezone(params.canonicalUserId);

  const isOwner = params.canonicalUserId === hatoConfig.owner.canonical_user_id;
  const liveMessages = isOwner ? deps.agent.state.messages : [];
  const hasLivePrefix = liveMessages.some((m) => m.role === "system");

  const forkedAgentMessages: AgentMessage[] = [];
  if (hasLivePrefix) {
    forkedAgentMessages.push(...liveMessages);
    const tail = deps.getLastCompletedEphemeralTail();
    if (tail) {
      const anchorMatches =
        (tail.anchorMessageId !== undefined &&
          forkedAgentMessages.some(
            (m) => "id" in m && typeof m.id === "string" && m.id === tail.anchorMessageId,
          )) ||
        (tail.anchorAgentIndex !== undefined &&
          tail.anchorAgentIndex >= 0 &&
          tail.anchorAgentIndex < forkedAgentMessages.length);
      if (anchorMatches) {
        forkedAgentMessages.push({
          role: "hato_ephemeral_tail",
          text: tail.tailText,
          timestamp: tail.timestamp,
          anchorMessageId: tail.anchorMessageId,
          anchorAgentIndex: tail.anchorAgentIndex,
        });
      }
    }
  } else {
    const leadingSystem = createInitialSystemMessage(
      buildStaticSystemPrompt(
        deps.getBasePersonaPrompt(),
        deps.repo,
        deps.getPersonalSkillsIndexText(),
        "",
        deps.getBubbleOptions(),
      ),
      deps.agent.state.tools.map(toToolDeclaration),
    );
    if (leadingSystem) {
      forkedAgentMessages.push(leadingSystem);
    }
    if (params.previousSummary.trim()) {
      forkedAgentMessages.push({
        role: "hato_compaction_summary",
        text: params.previousSummary,
        compactedUntilTs: params.messagesToSummarize[0]?.createdAt ?? Date.now(),
        timestamp: params.messagesToSummarize[0]?.createdAt ?? Date.now(),
      });
    }
    for (const row of params.messagesToSummarize) {
      if (row.role === "assistant") {
        const cleaned = stripErrorInterruptionNotices(row.content);
        if (!cleaned && row.attachments.length === 0) {
          continue;
        }
        forkedAgentMessages.push(rawRecordToAgentMessage({ ...row, content: cleaned }, deps.repo));
      } else {
        forkedAgentMessages.push(rawRecordToAgentMessage(row, deps.repo));
      }
    }
  }

  const llmMessages: Message[] = convertHatoMessagesToLlm(forkedAgentMessages, {
    getTimezone: () => tz,
    gapMarkerThresholdMinutes: hatoConfig.context.gap_marker_threshold_minutes,
    modelApi: resolved.model.api,
  });

  const lastCompact = params.messagesToSummarize[params.messagesToSummarize.length - 1];
  const cutoffStamp = lastCompact ? formatLocalDateTime(lastCompact.createdAt, tz).compactStamp : "";
  const cutoffSnippet = lastCompact?.content.replace(/\s+/g, " ").trim().slice(0, 60) ?? "";
  const scopeLine =
    hasLivePrefix && lastCompact
      ? `- Compaction scope: merge the existing rolling summary (if any) with the ${params.messagesToSummarize.length} earlier messages up through [${cutoffStamp}]${cutoffSnippet ? ` ("${cutoffSnippet}")` : ""}; do NOT include newer messages still kept in the hot zone after that timestamp.`
      : `- Compaction scope: summarize the ${params.messagesToSummarize.length} historical messages above (including any existing rolling summary).`;

  llmMessages.push({
    role: "user",
    content: [
      "[SYSTEM INTERNAL DIRECTIVE: Context Compaction (NO tools allowed; output plain-text summary ONLY)]",
      "- This is a read-only branch to generate a rolling transition summary for upcoming turns. NEVER call any tools and NEVER greet or reply to the user.",
      scopeLine,
      "- Write in the same language as the conversation, using neutral third-person phrasing (e.g., user / assistant) to record: core topics and progress, explicit user facts/preferences/commitments with timestamps, and unresolved items.",
      "- Do NOT adopt any persona tone, do NOT fabricate unstated events, keep it under 350 Chinese characters (or equivalent), and output ONLY the summary body.",
    ].join("\n"),
    timestamp: Date.now(),
  });

  const llmContext = normalizeContext({ messages: llmMessages });
  const apiKey = deps.modelRegistry.resolveApiKeyForProvider(resolved.providerSlug);
  const scopedFetch = deps.proxyRouter.createScopedFetch(`llm-calling.${resolved.providerSlug}`);

  const requestedCompactionThinking: ModelThinkingLevel =
    deps.modelRegistry.resolveSlotThinkingLevel("persona");

  const callStartPerf = performance.now();
  let firstDeltaPerf: number | null = null;
  const prevSummaryChars = params.previousSummary.trim().length;
  const baseForkSnapshot = [
    "task: context_compaction",
    "compaction_mode: reuse_conversation",
    `forked_live_prefix: ${hasLivePrefix}`,
    `compacted_messages: ${params.messagesToSummarize.length}`,
    `timezone: ${tz}`,
    prevSummaryChars > 0 ? `previous_summary_chars: ${prevSummaryChars}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  let result: AssistantMessage;
  try {
    result = await deps.proxyRouter.runWithScope(`llm-calling.${resolved.providerSlug}`, async () => {
      const stream = streamSimpleWithReasoningFallback(
        (effectiveCompactionThinking) =>
          deps.modelRegistry.models.streamSimple(resolved.model, llmContext, {
            apiKey,
            sessionId: params.canonicalUserId,
            disableContinuation: true,
            identity: DEFAULT_AGENT_IDENTITY,
            ...(supportsCustomFetchOption(resolved.model.api) ? { fetch: scopedFetch } : {}),
            reasoning:
              effectiveCompactionThinking === "off" ? undefined : effectiveCompactionThinking,
            onPayload: async (payload, targetModel) => {
              if (targetModel.api !== "google-generative-ai" || !resolved.explicitCache) {
                return undefined;
              }
              return deps.googleExplicitCache.preparePayload({
                model: targetModel,
                apiKey,
                payload,
                ttlMinutes: resolved.cacheTtlMinutes,
              });
            },
          }),
        {
          policy: resolveLlmRetryConfig(hatoConfig),
          model: resolved.model,
          slot: "COMPACTION",
          requestedThinking: requestedCompactionThinking,
          disableWhenOff: false,
        },
      );
      for await (const ev of stream) {
        if (
          firstDeltaPerf === null &&
          (ev.type === "text_delta" || ev.type === "thinking_delta" || ev.type === "toolcall_delta") &&
          ev.delta.length > 0
        ) {
          firstDeltaPerf = performance.now();
        }
      }
      return stream.result();
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (errMsg.toLowerCase().includes("cachedcontent")) {
      deps.googleExplicitCache.invalidateForModel(resolved.providerSlug, resolved.model.id);
    }
    const latencyMs = Math.max(1, Math.round(performance.now() - callStartPerf));
    try {
      deps.repo.insertTurnTrace({
        canonicalUserId: params.canonicalUserId,
        slot: "persona",
        provider: resolved.providerSlug,
        modelId: resolved.model.id,
        api: String(resolved.model.api),
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheHitRate: 0,
        ttftMs: latencyMs,
        tps: null,
        userPreview: `[上下文压缩·复用对话] 压缩 ${params.messagesToSummarize.length} 条历史对话`,
        recalledIds: [],
        timeCardText: `${baseForkSnapshot}\n[error] ${summarizeError(err)}`,
        toolCalls: [],
        steps: buildFailedTraceSteps([], err),
        latencyMs,
      });
    } catch {
      // Ignore trace DB error
    }
    throw err;
  }

  const nowPerf = performance.now();
  const latencyMs = Math.max(1, Math.round(nowPerf - callStartPerf));
  const ttftMs =
    firstDeltaPerf !== null ? Math.max(0, Math.round(firstDeltaPerf - callStartPerf)) : latencyMs;
  const decodeMs =
    firstDeltaPerf !== null ? Math.max(1, nowPerf - firstDeltaPerf) : undefined;

  console.log(
    formatLlmTelemetryLog({
      slot: "persona-compact",
      provider: result.provider,
      modelId: result.model,
      responseModel: result.responseModel,
      responseId: result.responseId,
      api: String(result.api),
      stopReason: result.stopReason,
      rawStopReason: result.rawStopReason,
      errorMessage: result.errorMessage,
      thinkingLevel: result.providerThinkingLevel ?? result.thinkingLevel,
      inputTokens: result.usage.input,
      outputTokens: result.usage.output,
      reasoningTokens: result.usage.reasoning,
      cacheReadTokens: result.usage.cacheRead,
      cacheWriteTokens: result.usage.cacheWrite,
      cacheWrite1hTokens: result.usage.cacheWrite1h,
      costTotal: result.usage.cost.total,
      ttftMs,
      decodeMs,
      latencyMs,
      timeZone: hatoConfig.owner.timezone,
    }),
  );

  const metrics = computeTurnMetrics({
    inputTokens: result.usage.input,
    outputTokens: result.usage.output,
    cacheReadTokens: result.usage.cacheRead,
    cacheWriteTokens: result.usage.cacheWrite,
    latencyMs,
    ttftMs,
    decodeMs,
  });

  if (result.stopReason === "error" || result.stopReason === "aborted") {
    if (result.stopReason === "error") {
      const errMsg = result.errorMessage || "Forked compaction summary generation failed";
      try {
        deps.repo.insertTurnTrace({
          canonicalUserId: params.canonicalUserId,
          slot: "persona",
          provider: resolved.providerSlug,
          modelId: result.model || resolved.model.id,
          api: String(result.api),
          inputTokens: result.usage.input,
          outputTokens: result.usage.output,
          cacheReadTokens: result.usage.cacheRead,
          cacheWriteTokens: result.usage.cacheWrite,
          cacheHitRate: metrics.cacheHitRate,
          ttftMs,
          tps: metrics.decodeTps,
          userPreview: `[上下文压缩·复用对话] 压缩 ${params.messagesToSummarize.length} 条历史对话`,
          recalledIds: [],
          timeCardText: `${baseForkSnapshot}\n[error] ${summarizeError(errMsg)}`,
          toolCalls: [],
          steps: buildFailedTraceSteps([result], errMsg),
          latencyMs,
        });
      } catch {
        // Ignore trace DB error
      }
    }
    throw new Error(result.errorMessage || "Forked compaction summary generation failed");
  }

  deps.repo.insertTurnTrace({
    canonicalUserId: params.canonicalUserId,
    slot: "persona",
    provider: resolved.providerSlug,
    modelId: result.model || resolved.model.id,
    api: String(result.api),
    inputTokens: result.usage.input,
    outputTokens: result.usage.output,
    cacheReadTokens: result.usage.cacheRead,
    cacheWriteTokens: result.usage.cacheWrite,
    cacheHitRate: metrics.cacheHitRate,
    ttftMs,
    tps: metrics.decodeTps,
    userPreview: `[上下文压缩·复用对话] 压缩 ${params.messagesToSummarize.length} 条历史对话`,
    recalledIds: [],
    timeCardText: baseForkSnapshot,
    toolCalls: [],
    steps: extractTraceSteps([result]),
    latencyMs,
  });

  const summaryText = extractAssistantText(result).trim();
  if (!summaryText) {
    logWarn(
      "COMPACTION",
      `reuse_conversation compaction returned empty text (stopReason=${result.stopReason}); falling back to curator slot`,
    );
    return deps.fallbackToCurator(params);
  }
  return summaryText;
}

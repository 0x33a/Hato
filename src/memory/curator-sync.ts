import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { ResolvedMemoryCuratorConfig } from "../config/app.js";
import { supportsCustomFetchOption, type ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type {
  HatoRepository,
  MemorySyncBank,
  RawMessageRecord,
} from "../db/repo.js";
import { stripErrorInterruptionNotices } from "../persona/interruption.js";
import {
  buildFailedTraceSteps,
  computeTurnMetrics,
  extractTraceSteps,
  formatLlmTelemetryLog,
} from "../stats/metrics.js";
import { streamSimpleWithReasoningFallback } from "../utils/llm-retry.js";
import { logInfo, logWarn, summarizeError } from "../utils/logger.js";
import {
  formatDistilledMemory,
  formatFullDateTime,
  parseCuratorExtractionJson,
  type CuratorExtractionOutput,
  type CuratorFactItem,
} from "./curator-json.js";
import { persistExtractedOpenLoops } from "./open-loop-extractor.js";
import { normalizeMemoryEndpointKey, type MemoryStore } from "./store.js";

export const DEFAULT_CURATOR_PROMPT = `You are Hato's neutral, asynchronous Memory Curator. Objectively extract facts worth retaining long-term from timestamped conversation logs and route them strictly into two isolated banks: persona (personal life, preferences, events) and tech (tech stack, environment, engineering habits), plus optional upcoming proactive care follow-ups (open_loops).
Rules:
1. [CHAT_RELAY] lines are ONLY for coreference disambiguation; never record the assistant's own banter, suggestions, or unconfirmed claims as user facts or open_loops.
2. Resolve relative time expressions (tomorrow, next week, etc.) into explicit YYYY-MM-DD dates using each message's timestamp.
3. Ignore low-value greetings/filler; write concise standalone third-person objective statements in the user's primary language.
4. Do NOT extract preferences or long-term facts from unresolved misunderstandings, cancelled/aborted turns, or statements immediately followed by user denials/corrections (e.g. "不不不", "不是不是", "搞错了", "/stop"). Only retain clear, stable, user-confirmed facts.
5. Only add an item to open_loops when [USER] explicitly mentions an upcoming personal event, appointment, exam, trip, illness/recovery, or personal life follow-up worth checking in on later, with resolved local "due_at" ("YYYY-MM-DD HH:mm"). NEVER add background worker tickets, file processing/conversion, coding/research tasks, bug fixes, tool execution status, or ongoing work-in-progress requests to open_loops.
6. Output JSON only: { "persona": [{ "fact": "...", "occurred_at": "YYYY-MM-DD HH:mm" }], "tech": [...], "open_loops": [{ "content": "...", "due_at": "YYYY-MM-DD HH:mm" }] }.`;

export interface RetainRunSummary {
  processedMessages: number;
  extractedCount: number;
  syncedCount: number;
  degradedCount: number;
  deniedCount: number;
  errorCount: number;
  retriedCount: number;
  lastErrorCode?: string;
  lastErrorMessage?: string;
}

export type MemoryStoreSelection =
  | { status: "matched"; store: MemoryStore; verifiedOriginalEndpoint: boolean }
  | { status: "missing_provenance" }
  | { status: "unavailable" };

export type RetrySyncSummary = Pick<
  RetainRunSummary,
  | "retriedCount"
  | "syncedCount"
  | "degradedCount"
  | "deniedCount"
  | "errorCount"
  | "lastErrorCode"
  | "lastErrorMessage"
>;

export interface CuratorSyncDeps {
  repo: HatoRepository;
  modelRegistry: ModelRegistry;
  proxyRouter: ScopedProxyRouter;
  disposeSignal: AbortSignal;
  isDisposed: () => boolean;
  getActiveStore: () => MemoryStore | null;
  getCuratorConfig: () => ResolvedMemoryCuratorConfig;
  getCuratorPrompt: () => string;
  getOwnerTimezone: () => string;
  getEffectiveTimezone: (canonicalUserId: string) => string;
  selectStoreForRecord: (params: {
    provider: string;
    endpointKey: string | null | undefined;
    externalMemoryId: string | null | undefined;
  }) => MemoryStoreSelection;
  scheduleRetryAfterFailure: (canonicalUserId: string, delayMs?: number) => void;
}

export function emptySummary(): RetainRunSummary {
  return {
    processedMessages: 0,
    extractedCount: 0,
    syncedCount: 0,
    degradedCount: 0,
    deniedCount: 0,
    errorCount: 0,
    retriedCount: 0,
  };
}

export async function runRetainUpTo(
  deps: CuratorSyncDeps,
  canonicalUserId: string,
  opts: { maxCreatedAt?: number; maxMsgId?: string; includeDeniedRetries: boolean },
): Promise<RetainRunSummary> {
  const summary = emptySummary();
  if (deps.isDisposed()) {
    return summary;
  }
  const activeStore = deps.getActiveStore();
  if (!activeStore || !activeStore.isConfigured()) {
    return summary;
  }

  const retried = await retrySyncRecordsInternal(
    deps,
    canonicalUserId,
    opts.includeDeniedRetries,
  );
  summary.retriedCount = retried.retriedCount;
  summary.syncedCount += retried.syncedCount;
  summary.degradedCount += retried.degradedCount;
  summary.deniedCount += retried.deniedCount;
  summary.errorCount += retried.errorCount;
  summary.lastErrorCode = retried.lastErrorCode;
  summary.lastErrorMessage = retried.lastErrorMessage;

  if (deps.isDisposed()) {
    return summary;
  }

  const cfg = deps.getCuratorConfig();
  let pending = deps.repo.listMessagesPendingRetain(canonicalUserId, 200);
  if (opts.maxCreatedAt !== undefined && opts.maxMsgId !== undefined) {
    pending = pending.filter(
      (m) =>
        m.createdAt < opts.maxCreatedAt! ||
        (m.createdAt === opts.maxCreatedAt! && m.id <= opts.maxMsgId!),
    );
  }
  if (pending.length === 0) return summary;

  const chunkSize = Math.max(2, cfg.maxBatchMessages);
  for (let i = 0; i < pending.length; i += chunkSize) {
    if (deps.isDisposed()) break;
    const chunk = pending.slice(i, i + chunkSize);
    const lastMsg = chunk[chunk.length - 1]!;
    const hasUserOrEvent = chunk.some(
      (m) => (m.role === "user" || m.role === "executed_event") && m.content.trim().length > 0,
    );

    if (!hasUserOrEvent) {
      deps.repo.markRetainedUntil(canonicalUserId, lastMsg.id);
      summary.processedMessages += chunk.length;
      continue;
    }

    let extracted: CuratorExtractionOutput;
    try {
      extracted = await extractMemoriesWithCuratorLlm(deps, canonicalUserId, chunk);
    } catch (err) {
      if (deps.isDisposed()) break;
      const msg = err instanceof Error ? err.message : String(err);
      logWarn("CURATOR", `extraction LLM call failed for ${canonicalUserId}: ${msg}`);
      summary.errorCount++;
      summary.lastErrorMessage = msg;
      deps.scheduleRetryAfterFailure(canonicalUserId);
      break;
    }

    if (deps.isDisposed()) break;

    const sourceMsgIds = chunk.map((m) => m.id);
    const fallbackStamp = formatFullDateTime(
      lastMsg.createdAt,
      deps.getEffectiveTimezone(canonicalUserId),
    );
    let stoppedByDispose = false;

    const persistBankItems = async (bank: MemorySyncBank, items: CuratorFactItem[]) => {
      for (const item of items) {
        if (deps.isDisposed()) {
          stoppedByDispose = true;
          break;
        }
        const formatted = formatDistilledMemory(item, fallbackStamp);

        const storeForItem = activeStore;
        const retainEndpointKey = storeForItem.endpointKey ?? null;
        const res = await storeForItem.retain(canonicalUserId, {
          bank,
          role: "user",
          content: formatted,
        });

        if (deps.isDisposed() && !res.ok && !res.externalMemoryId) {
          stoppedByDispose = true;
          break;
        }

        summary.extractedCount++;

        deps.repo.insertMemorySyncRecord({
          canonicalUserId,
          provider: storeForItem.providerName,
          bank,
          vaultId: res.vaultId ?? null,
          sourceMsgIds,
          content: formatted,
          externalMemoryId: res.externalMemoryId ?? null,
          status: res.status,
          errorCode: res.errorCode ?? null,
          errorMessage: res.errorMessage ?? null,
          endpointKey: retainEndpointKey,
        });

        if (res.status === "synced") summary.syncedCount++;
        else if (res.status === "degraded") summary.degradedCount++;
        else if (res.status === "denied") summary.deniedCount++;
        else summary.errorCount++;

        if (res.errorCode) summary.lastErrorCode = res.errorCode;
        if (res.errorMessage) summary.lastErrorMessage = res.errorMessage;
      }
    };

    await persistBankItems("persona", extracted.persona);
    if (!stoppedByDispose) {
      await persistBankItems("tech", extracted.tech);
    }

    if (stoppedByDispose) {
      break;
    }

    let latestImChannel: string | undefined;
    for (let j = chunk.length - 1; j >= 0; j--) {
      const msg = chunk[j]!;
      if (msg.role === "user" && (msg.channel === "tg" || msg.channel === "qq")) {
        latestImChannel = msg.channel;
        break;
      }
    }

    persistExtractedOpenLoops({
      repo: deps.repo,
      canonicalUserId,
      timezone: deps.getEffectiveTimezone(canonicalUserId),
      openLoops: extracted.openLoops,
      sourceMsgId: lastMsg.id,
      notifyChannel: latestImChannel,
    });

    deps.repo.markRetainedUntil(canonicalUserId, lastMsg.id);
    summary.processedMessages += chunk.length;
  }

  if (summary.processedMessages > 0 || summary.extractedCount > 0) {
    logInfo(
      "CURATOR",
      `retained ${summary.processedMessages} msgs -> extracted=${summary.extractedCount}, synced=${summary.syncedCount}, degraded=${summary.degradedCount}, denied=${summary.deniedCount}`,
    );
  }

  return summary;
}

export async function retrySyncRecordsInternal(
  deps: CuratorSyncDeps,
  canonicalUserId: string,
  includeDenied: boolean,
): Promise<RetrySyncSummary> {
  const out: RetrySyncSummary = {
    retriedCount: 0,
    syncedCount: 0,
    degradedCount: 0,
    deniedCount: 0,
    errorCount: 0,
    lastErrorCode: undefined,
    lastErrorMessage: undefined,
  };

  if (deps.isDisposed()) {
    return out;
  }

  const maxRetries = 40;
  const pageSize = 40;
  let cursor: { createdAt: number; id: string } | undefined =
    deps.repo.getMemoryRetryCursor(canonicalUserId) ?? undefined;
  let wrappedAround = cursor === undefined;
  let lastVisitedCursor: { createdAt: number; id: string } | null = null;
  const visitedIds = new Set<string>();

  while (out.retriedCount < maxRetries) {
    if (deps.isDisposed()) {
      if (lastVisitedCursor) {
        deps.repo.setMemoryRetryCursor(canonicalUserId, lastVisitedCursor);
      }
      break;
    }

    const retryables = deps.repo.listRetryableMemorySyncRecords(canonicalUserId, {
      includeDenied,
      limit: pageSize,
      cursor,
    });
    if (retryables.length === 0) {
      if (cursor !== undefined && !wrappedAround) {
        wrappedAround = true;
        cursor = undefined;
        deps.repo.setMemoryRetryCursor(canonicalUserId, null);
        continue;
      }
      deps.repo.setMemoryRetryCursor(canonicalUserId, null);
      break;
    }

    let hitVisited = false;
    let stoppedByDispose = false;
    for (const rec of retryables) {
      if (deps.isDisposed()) {
        stoppedByDispose = true;
        break;
      }
      if (out.retriedCount >= maxRetries) break;
      if (visitedIds.has(rec.id)) {
        hitVisited = true;
        break;
      }
      visitedIds.add(rec.id);

      const expectedEndpoint = deps.repo.getMemoryRecordEndpoint(rec.id);
      const selection = deps.selectStoreForRecord({
        provider: rec.provider,
        endpointKey: expectedEndpoint,
        externalMemoryId: rec.externalMemoryId,
      });
      if (selection.status !== "matched") {
        lastVisitedCursor = { createdAt: rec.createdAt, id: rec.id };
        continue;
      }

      const targetStore = selection.store;
      const rawTargetEndpoint = targetStore.endpointKey;
      const res = await targetStore.retain(canonicalUserId, {
        bank: rec.bank,
        role: "user",
        content: rec.content,
        vaultId: rec.vaultId ?? undefined,
      });

      if (deps.isDisposed() && !res.ok && !res.externalMemoryId) {
        stoppedByDispose = true;
        break;
      }

      out.retriedCount++;
      lastVisitedCursor = { createdAt: rec.createdAt, id: rec.id };

      const hadExternalId = Boolean(rec.externalMemoryId?.trim());
      const expectedKey = normalizeMemoryEndpointKey(expectedEndpoint);
      const targetEndpointKey = normalizeMemoryEndpointKey(rawTargetEndpoint);
      const canUpdateRemoteBinding =
        !hadExternalId ||
        (selection.verifiedOriginalEndpoint &&
          Boolean(expectedKey) &&
          expectedKey === targetEndpointKey);

      deps.repo.updateMemorySyncRecord(rec.id, {
        vaultId: res.vaultId ?? rec.vaultId,
        externalMemoryId: canUpdateRemoteBinding
          ? (res.externalMemoryId ?? rec.externalMemoryId)
          : rec.externalMemoryId,
        status: res.status,
        errorCode: res.errorCode ?? null,
        errorMessage: res.errorMessage ?? null,
        ...(canUpdateRemoteBinding ? { endpointKey: rawTargetEndpoint ?? null } : {}),
      });

      if (res.status === "synced") out.syncedCount++;
      else if (res.status === "degraded") out.degradedCount++;
      else if (res.status === "denied") out.deniedCount++;
      else out.errorCount++;

      if (res.errorCode) out.lastErrorCode = res.errorCode;
      if (res.errorMessage) out.lastErrorMessage = res.errorMessage;
    }

    if (stoppedByDispose) {
      if (lastVisitedCursor) {
        deps.repo.setMemoryRetryCursor(canonicalUserId, lastVisitedCursor);
      }
      break;
    }

    if (hitVisited) {
      deps.repo.setMemoryRetryCursor(
        canonicalUserId,
        out.retriedCount >= maxRetries ? lastVisitedCursor : null,
      );
      break;
    }
    if (out.retriedCount >= maxRetries) {
      deps.repo.setMemoryRetryCursor(canonicalUserId, lastVisitedCursor);
      break;
    }
    if (retryables.length < pageSize) {
      if (out.retriedCount === 0 && cursor !== undefined && !wrappedAround) {
        wrappedAround = true;
        cursor = undefined;
        deps.repo.setMemoryRetryCursor(canonicalUserId, null);
        continue;
      }
      deps.repo.setMemoryRetryCursor(canonicalUserId, null);
      break;
    }
    const last = retryables[retryables.length - 1]!;
    cursor = { createdAt: last.createdAt, id: last.id };
  }

  return out;
}

export async function extractMemoriesWithCuratorLlm(
  deps: CuratorSyncDeps,
  canonicalUserId: string,
  messages: readonly RawMessageRecord[],
): Promise<CuratorExtractionOutput> {
  const resolved = deps.modelRegistry.resolveSlot("curator");
  const tz = deps.getEffectiveTimezone(canonicalUserId);

  const transcriptLines = messages
    .map((msg) => {
      const stamp = formatFullDateTime(msg.createdAt, tz);
      const roleTag =
        msg.role === "user"
          ? "USER"
          : msg.role === "assistant"
            ? "CHAT_RELAY"
            : "EVENT";

      let replyPrefix = "";
      if (msg.replyToId) {
        const ref =
          deps.repo.findMessageByPlatformId(msg.channel, msg.replyToId) ??
          deps.repo.getRawMessageById(msg.canonicalUserId, msg.replyToId);
        if (ref && ref.id !== msg.id) {
          const preview = stripErrorInterruptionNotices(ref.content)
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 100);
          if (preview) {
            replyPrefix = `[引用 ${ref.role === "assistant" ? "CHAT_RELAY" : "USER"}: "${preview}"] `;
          }
        }
      }

      const attachmentNotes = msg.attachments
        .map((att) =>
          att.summary
            ? `[附件 ${att.kind}: ${att.summary}]`
            : `[附件 ${att.kind}${att.filename ? `: ${att.filename}` : ""}]`,
        )
        .join(" ");

      const cleanedContent =
        msg.role === "assistant" ? stripErrorInterruptionNotices(msg.content) : msg.content.trim();

      const body = [replyPrefix, cleanedContent, attachmentNotes]
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

      if (!body) {
        return null;
      }
      return `[${stamp}] [${roleTag}] ${body}`;
    })
    .filter((line): line is string => line !== null);

  const llmMessages: Message[] = [
    {
      role: "user",
      content: `请根据以下对话日志提取长期记忆并分流：\n\n${transcriptLines.join("\n")}`,
      timestamp: Date.now(),
    },
  ];

  const apiKey = deps.modelRegistry.resolveApiKeyForProvider(resolved.providerSlug);
  const scopedFetch = deps.proxyRouter.createScopedFetch(`llm-calling.${resolved.providerSlug}`);

  const callStartPerf = performance.now();
  let firstDeltaPerf: number | null = null;
  const requestedThinking = deps.modelRegistry.resolveSlotThinkingLevel("curator");
  const baseCuratorSnapshot = [
    `curator_messages: ${messages.length}`,
    `timezone: ${tz}`,
    "",
    "--- 待提炼对话日志 ---",
    ...transcriptLines,
  ].join("\n");

  let result: AssistantMessage;
  try {
    result = await deps.proxyRouter.runWithScope(`llm-calling.${resolved.providerSlug}`, async () => {
      const stream = streamSimpleWithReasoningFallback(
        (effectiveThinking) =>
          deps.modelRegistry.models.streamSimple(
            resolved.model,
            { systemPrompt: deps.getCuratorPrompt(), messages: llmMessages },
            {
              apiKey,
              sessionId: `${canonicalUserId}:curator`,
              disableContinuation: true,
              signal: deps.disposeSignal,
              ...(supportsCustomFetchOption(resolved.model.api) ? { fetch: scopedFetch } : {}),
              reasoning: effectiveThinking === "off" ? undefined : effectiveThinking,
            },
          ),
        {
          model: resolved.model,
          slot: "CURATOR",
          signal: deps.disposeSignal,
          requestedThinking,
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
    if (!deps.isDisposed()) {
      const latencyMs = Math.max(1, Math.round(performance.now() - callStartPerf));
      try {
        deps.repo.insertTurnTrace({
          canonicalUserId,
          slot: "curator",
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
          userPreview: `[记忆提炼] 分析 ${messages.length} 条日志`,
          recalledIds: [],
          timeCardText: `${baseCuratorSnapshot}\n[error] ${summarizeError(err)}`,
          toolCalls: [],
          steps: buildFailedTraceSteps([], err),
          latencyMs,
        });
      } catch {
        // Ignore trace DB error
      }
    }
    throw err;
  }

  if (deps.isDisposed()) {
    throw new Error("MemoryCurator 已关闭");
  }

  const nowPerf = performance.now();
  const latencyMs = Math.max(1, Math.round(nowPerf - callStartPerf));
  const ttftMs =
    firstDeltaPerf !== null ? Math.max(0, Math.round(firstDeltaPerf - callStartPerf)) : latencyMs;
  const decodeMs =
    firstDeltaPerf !== null ? Math.max(1, nowPerf - firstDeltaPerf) : undefined;

  console.log(
    formatLlmTelemetryLog({
      slot: "curator",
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
      timeZone: deps.getOwnerTimezone(),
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
      const errMsg = result.errorMessage || "Curator extraction LLM failed";
      try {
        deps.repo.insertTurnTrace({
          canonicalUserId,
          slot: "curator",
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
          userPreview: `[记忆提炼] 分析 ${messages.length} 条日志`,
          recalledIds: [],
          timeCardText: `${baseCuratorSnapshot}\n[error] ${summarizeError(errMsg)}`,
          toolCalls: [],
          steps: buildFailedTraceSteps([result], errMsg),
          latencyMs,
        });
      } catch {
        // Ignore trace DB error
      }
    }
    throw new Error(result.errorMessage || "Curator extraction LLM failed");
  }

  deps.repo.insertTurnTrace({
    canonicalUserId,
    slot: "curator",
    provider: resolved.providerSlug,
    modelId: result.model,
    api: String(result.api),
    inputTokens: result.usage.input,
    outputTokens: result.usage.output,
    cacheReadTokens: result.usage.cacheRead,
    cacheWriteTokens: result.usage.cacheWrite,
    cacheHitRate: metrics.cacheHitRate,
    ttftMs,
    tps: metrics.decodeTps,
    userPreview: `[记忆提炼] 分析 ${messages.length} 条日志`,
    recalledIds: [],
    timeCardText: baseCuratorSnapshot,
    toolCalls: [],
    steps: extractTraceSteps([result]),
    latencyMs,
  });

  const rawText = result.content
    .filter((b): b is Extract<(typeof result.content)[number], { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();

  return parseCuratorExtractionJson(rawText);
}

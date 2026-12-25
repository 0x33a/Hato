import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { SendPhotoToUserFn } from "../browser/runtime.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import { aggregateAssistantTraceMetrics, formatLlmTelemetryLog } from "../stats/metrics.js";
import { splitIntoBubbles, type BubbleSplitOptions } from "./bubbles.js";

export function extractAssistantText(msg: AssistantMessage): string {
  return msg.content
    .filter(
      (block): block is Extract<AssistantMessage["content"][number], { type: "text" }> =>
        block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

export function extractTurnMetrics(
  messages: AgentMessage[],
  skipTextMessages: ReadonlySet<AssistantMessage> = new Set(),
): {
  finalText: string;
  totalUsage: Usage;
  toolCalls: string[];
} {
  const totalUsage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const toolCalls: string[] = [];
  let finalText = "";

  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    totalUsage.input += msg.usage.input;
    totalUsage.output += msg.usage.output;
    totalUsage.cacheRead += msg.usage.cacheRead;
    totalUsage.cacheWrite += msg.usage.cacheWrite;
    totalUsage.totalTokens += msg.usage.totalTokens;
    totalUsage.cost.input += msg.usage.cost.input;
    totalUsage.cost.output += msg.usage.cost.output;
    totalUsage.cost.cacheRead += msg.usage.cost.cacheRead;
    totalUsage.cost.cacheWrite += msg.usage.cost.cacheWrite;
    totalUsage.cost.total += msg.usage.cost.total;

    for (const block of msg.content) {
      if (block.type === "toolCall") {
        toolCalls.push(block.name);
      }
    }
    if (!skipTextMessages.has(msg)) {
      const text = extractAssistantText(msg);
      if (text) finalText = text;
    }
  }

  return { finalText, totalUsage, toolCalls };
}

export interface TurnTelemetryTiming {
  turnFirstDeltaPerf: number | null;
  totalDecodeMs: number;
}

export interface TurnTelemetrySubscription {
  unsubscribe: () => void;
  getTiming: () => TurnTelemetryTiming;
}

export interface SubscribeTurnTelemetryDeps {
  agent: Agent;
  getLiveTraceTracker: () => LiveTraceTracker | null;
  getTimezone: () => string;
  getActiveCallTiming: () => { startPerf: number | null; firstDeltaPerf: number | null };
  clearActiveCallTiming: () => void;
}

export interface SubscribeTurnTelemetryParams {
  startIndex: number;
  turnStartPerf: number;
  liveTraceId?: string;
  onToolStart?: (toolName: string) => void;
  onToolEnd?: (toolName: string, isError: boolean, result: unknown) => void;
  onAssistantMessageEnd?: (msg: AssistantMessage) => void;
  onTextDelta?: (delta: string) => void;
  onThinkingDelta?: () => void;
}

/**
 * Subscribes to `Agent` lifecycle events for a single turn, updating live trace
 * snapshots, logging per-call LLM telemetry, and accumulating TTFT/decode timing.
 */
export function subscribeTurnTelemetry(
  deps: SubscribeTurnTelemetryDeps,
  params: SubscribeTurnTelemetryParams,
): TurnTelemetrySubscription {
  let turnFirstDeltaPerf: number | null = null;
  let msgStartPerf = params.turnStartPerf;
  let msgFirstDeltaPerf: number | null = null;
  let totalDecodeMs = 0;

  const syncLiveTrace = (progressNote?: string) => {
    const liveTraceTracker = deps.getLiveTraceTracker();
    if (!liveTraceTracker || !params.liveTraceId) return;
    const agg = aggregateAssistantTraceMetrics(deps.agent.state.messages.slice(params.startIndex));
    liveTraceTracker.update(params.liveTraceId, {
      ...(progressNote !== undefined ? { progressNote } : {}),
      steps: agg.steps,
      toolCalls: agg.toolCalls,
    });
  };

  const unsubscribe = deps.agent.subscribe((ev) => {
    if (ev.type === "message_start" && ev.message.role === "assistant") {
      msgStartPerf = deps.getActiveCallTiming().startPerf ?? performance.now();
      msgFirstDeltaPerf = null;
      return;
    }

    if (ev.type === "message_update") {
      const sub = ev.assistantMessageEvent;
      const hasDelta =
        (sub.type === "text_delta" ||
          sub.type === "thinking_delta" ||
          sub.type === "toolcall_delta") &&
        sub.delta.length > 0;
      if (hasDelta) {
        const nowPerf = performance.now();
        if (turnFirstDeltaPerf === null) turnFirstDeltaPerf = nowPerf;
        if (msgFirstDeltaPerf === null) msgFirstDeltaPerf = nowPerf;
      }
      if (sub.type === "text_delta" && sub.delta.length > 0) {
        params.onTextDelta?.(sub.delta);
      } else if (sub.type === "thinking_delta" && sub.delta.length > 0) {
        params.onThinkingDelta?.();
      }
      return;
    }

    if (ev.type === "tool_execution_start") {
      params.onToolStart?.(ev.toolName);
      syncLiveTrace(`正在调用: ${ev.toolName}`);
      return;
    }

    if (ev.type === "tool_execution_end") {
      params.onToolEnd?.(ev.toolName, ev.isError, ev.result);
      syncLiveTrace();
      return;
    }

    if (ev.type === "message_end" && ev.message.role === "assistant") {
      const msg = ev.message;
      params.onAssistantMessageEnd?.(msg);

      const activeTiming = deps.getActiveCallTiming();
      const nowPerf = performance.now();
      const callStart = activeTiming.startPerf ?? msgStartPerf;
      const callTotalMs = Math.max(1, Math.round(nowPerf - callStart));
      const effectiveFirstDelta = activeTiming.firstDeltaPerf ?? msgFirstDeltaPerf;
      if (turnFirstDeltaPerf === null) turnFirstDeltaPerf = effectiveFirstDelta ?? nowPerf;
      const callTtftMs =
        effectiveFirstDelta !== null
          ? Math.max(0, Math.round(effectiveFirstDelta - callStart))
          : callTotalMs;
      const callDecodeMs =
        effectiveFirstDelta !== null ? Math.max(1, nowPerf - effectiveFirstDelta) : undefined;
      if (callDecodeMs !== undefined) {
        totalDecodeMs += callDecodeMs;
      }
      deps.clearActiveCallTiming();
      msgFirstDeltaPerf = null;

      const msgTools = msg.content
        .filter(
          (b): b is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
            b.type === "toolCall",
        )
        .map((b) => b.name);

      console.log(
        formatLlmTelemetryLog({
          slot: "persona",
          provider: msg.provider,
          modelId: msg.model,
          responseModel: msg.responseModel,
          responseId: msg.responseId,
          api: String(msg.api),
          stopReason: msg.stopReason,
          rawStopReason: msg.rawStopReason,
          errorMessage: msg.errorMessage,
          thinkingLevel: msg.providerThinkingLevel ?? msg.thinkingLevel,
          inputTokens: msg.usage.input,
          outputTokens: msg.usage.output,
          reasoningTokens: msg.usage.reasoning,
          cacheReadTokens: msg.usage.cacheRead,
          cacheWriteTokens: msg.usage.cacheWrite,
          cacheWrite1hTokens: msg.usage.cacheWrite1h,
          costTotal: msg.usage.cost.total,
          ttftMs: callTtftMs,
          decodeMs: callDecodeMs,
          latencyMs: callTotalMs,
          toolCalls: msgTools,
          timeZone: deps.getTimezone(),
        }),
      );
      syncLiveTrace();
    }
  });

  return {
    unsubscribe,
    getTiming: () => ({ turnFirstDeltaPerf, totalDecodeMs }),
  };
}

export interface PersonaTurnHookState {
  hasToolActivity: boolean;
  abortedForSupersede: boolean;
  sentAnyBubble: boolean;
  unsentStopMsgExists: boolean;
}

export interface PersonaTurnPreReplyState {
  latestToolUseMsg: AssistantMessage | null;
  flushedInTurn: boolean;
  sentMessageRefs: Set<AssistantMessage>;
  sentBubbles: string[];
}

/**
 * Creates per-turn telemetry callbacks, media note tracking, and the pre-tool bubble flush hook
 * for `PersonaRuntime.handleUserBatch`.
 */
export function createPersonaTurnHooks(params: {
  agent: Agent;
  turnState: PersonaTurnHookState;
  preReplyState: PersonaTurnPreReplyState;
  sentMediaNotes: string[];
  getBubbleOptions: () => BubbleSplitOptions;
  isNoReplyOutput: (text: string) => boolean;
  sendPhotoToUser?: SendPhotoToUserFn;
  sendBubblesToUser?: (bubbles: string[]) => Promise<void>;
  shouldSuppressSend?: () => boolean;
}): {
  trackedSendPhoto: SendPhotoToUserFn | undefined;
  telemetryHandlers: Pick<
    SubscribeTurnTelemetryParams,
    "onToolStart" | "onToolEnd" | "onAssistantMessageEnd"
  >;
  beforeToolHook: ((toolName: string, input: unknown) => Promise<void>) | null;
} {
  const { turnState, preReplyState, sentMediaNotes } = params;
  const trackedSendPhoto: SendPhotoToUserFn | undefined = params.sendPhotoToUser
    ? async (photo, caption) => {
        await params.sendPhotoToUser!(photo, caption);
        const cap = caption?.trim();
        sentMediaNotes.push(cap ? `[已发送图片：${cap.slice(0, 40)}]` : "[已发送图片]");
      }
    : undefined;

  const telemetryHandlers: Pick<
    SubscribeTurnTelemetryParams,
    "onToolStart" | "onToolEnd" | "onAssistantMessageEnd"
  > = {
    onToolStart: () => {
      turnState.hasToolActivity = true;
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
  };

  const sendBubblesToUser = params.sendBubblesToUser;
  const beforeToolHook = sendBubblesToUser
    ? async () => {
        if (preReplyState.flushedInTurn) return;
        if (
          turnState.abortedForSupersede ||
          (!turnState.hasToolActivity && params.shouldSuppressSend?.())
        ) {
          turnState.abortedForSupersede = true;
          params.agent.abort();
          return;
        }

        const latestMsg = preReplyState.latestToolUseMsg;
        const rawModelPreText = latestMsg ? extractAssistantText(latestMsg).trim() : "";
        const modelPreText = params.isNoReplyOutput(rawModelPreText) ? "" : rawModelPreText;
        if (!modelPreText) return;

        const preBubbles = splitIntoBubbles(modelPreText, params.getBubbleOptions());
        if (preBubbles.length === 0) return;

        preReplyState.flushedInTurn = true;
        turnState.sentAnyBubble = true;
        if (latestMsg && modelPreText) {
          preReplyState.sentMessageRefs.add(latestMsg);
        }
        preReplyState.sentBubbles.push(...preBubbles);
        await sendBubblesToUser(preBubbles);
      }
    : null;

  return { trackedSendPhoto, telemetryHandlers, beforeToolHook };
}

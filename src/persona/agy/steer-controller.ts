import { resolvePersonaLoopConfig, type HatoConfig } from "../../config/app.js";
import type { HatoRepository } from "../../db/repo.js";
import {
  formatInboundMessagePlatformMsgId,
  prepareInboundReplyPersistence,
} from "../../gateway/reply-context.js";
import type { InboundBatch, InboundMessage } from "../../gateway/types.js";
import { logWarn } from "../../utils/logger.js";
import type { ActiveTurnInterruptOutcome } from "../agent.js";
import { joinPersistedBubbles } from "../bubbles.js";
import { rawRecordToAgentMessage } from "../context.js";
import { isNoReplyOutput } from "../transcript-sync.js";
import type { AcpPromptBlock, AcpPromptOutcome, PersonaAcpSession } from "./acp-session.js";
import type { AgyExternalContextSyncer } from "./external-context-syncer.js";
import type { HatoToolsHttpMcpServer, HatoToolsTurnSink } from "./mcp-server.js";

export const EXPLICIT_STOP_RE =
  /^(停|停下|停停|停停停|停一下|先停|先停一下|别说了|别发了|不要发了|先别发|别传了|不要传了|先别传|不不不+|住手|闭嘴|打住|算了别发了|等一下|先等一下|stop|cancel|abort|halt)[!！。.,，\s]*$/i;

export const STEER_PAUSE_SIDE_EFFECT_TOOLS = new Set([
  "send_file",
  "send_message",
  "delegate",
  "image_gen",
  "send_sticker",
]);

/**
 * Structurally merges two `AcpPromptOutcome` values across primary + steer + nudge prompts
 * so denied built-in tool records and token usage are never overwritten or lost.
 */
export function mergeAcpPromptOutcomes(
  base: AcpPromptOutcome | undefined,
  next: AcpPromptOutcome,
): AcpPromptOutcome {
  if (!base) {
    return {
      ...next,
      deniedBuiltinTools: [...new Set(next.deniedBuiltinTools)],
      usage: { ...next.usage },
    };
  }
  const rawText = [base.rawText, next.rawText].filter(Boolean).join("\n");
  const ttftMs = base.ttftMs !== undefined ? base.ttftMs : next.ttftMs;
  return {
    ...next,
    rawText,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    timedOut: base.timedOut || next.timedOut,
    error: next.error ?? base.error,
    deniedBuiltinTools: [
      ...new Set([...base.deniedBuiltinTools, ...next.deniedBuiltinTools]),
    ],
    usage: {
      inputTokens: base.usage.inputTokens + next.usage.inputTokens,
      outputTokens: base.usage.outputTokens + next.usage.outputTokens,
      cachedReadTokens: base.usage.cachedReadTokens + next.usage.cachedReadTokens,
      cachedWriteTokens: base.usage.cachedWriteTokens + next.usage.cachedWriteTokens,
      thoughtTokens: base.usage.thoughtTokens + next.usage.thoughtTokens,
      totalTokens: base.usage.totalTokens + next.usage.totalTokens,
      costTotal: base.usage.costTotal + next.usage.costTotal,
    },
  };
}

export function formatChannelPrefixedText(
  channel: InboundBatch["originChannel"],
  text: string,
): string {
  const trimmed = text.trim();
  const tag = `[via ${channel.toUpperCase()}]`;
  if (!trimmed) return tag;
  return `${tag} ${trimmed}`;
}

export interface ActiveAgyTurn {
  canonicalUserId: string;
  abortedByStop: boolean;
  sentBubbles: string[];
  unpersistedBubbles: string[];
  unpersistedOriginChannel: InboundBatch["originChannel"];
  noReplyCalled: boolean;
  toolCalls: string[];
  initialization: AbortController;
  turnAbort: AbortController;
  promptStarted: boolean;
  receivedPlatformMessages: Set<string>;
  steerDebounceTimer: ReturnType<typeof setTimeout> | null;
  pendingSteerMessages: InboundMessage[];
  inFlightSteerPromises: Promise<AcpPromptOutcome>[];
  unconsumedSteer: boolean;
  inFlightMcpToolCount: number;
  lastUserCreatedAt: number;
}

export interface AgySteerControllerDeps {
  repo: HatoRepository;
  getHatoConfig: () => HatoConfig;
  getAcpSession: () => PersonaAcpSession;
  getMcpServer: () => HatoToolsHttpMcpServer;
  externalContextSyncer: AgyExternalContextSyncer;
}

/**
 * Manages active-turn steering, debounce queuing, bubble persistence flushes,
 * cancellation backfill tracking, and steer draining for `AgyPersonaRuntime`.
 */
export class AgySteerController {
  activeTurn: ActiveAgyTurn | null = null;
  private pendingCancelBackfillBubbles: string[] = [];

  constructor(private readonly deps: AgySteerControllerDeps) {}

  createTurn(params: {
    canonicalUserId: string;
    originChannel: InboundBatch["originChannel"];
    latestPlatformMsgId: string;
    lastUserCreatedAt: number;
  }): ActiveAgyTurn {
    return {
      canonicalUserId: params.canonicalUserId,
      abortedByStop: false,
      sentBubbles: [],
      unpersistedBubbles: [],
      unpersistedOriginChannel: params.originChannel,
      noReplyCalled: false,
      toolCalls: [],
      initialization: new AbortController(),
      turnAbort: new AbortController(),
      promptStarted: false,
      receivedPlatformMessages: new Set([`${params.originChannel}:${params.latestPlatformMsgId}`]),
      steerDebounceTimer: null,
      pendingSteerMessages: [],
      inFlightSteerPromises: [],
      unconsumedSteer: false,
      inFlightMcpToolCount: 0,
      lastUserCreatedAt: params.lastUserCreatedAt,
    };
  }

  consumeCancelBackfillBubbles(): string[] {
    if (this.pendingCancelBackfillBubbles.length === 0) return [];
    return this.pendingCancelBackfillBubbles.splice(0);
  }

  clearCancelBackfillBubbles(): void {
    this.pendingCancelBackfillBubbles = [];
  }

  onModelGenerationActivity(): void {
    const turn = this.activeTurn;
    if (
      turn &&
      turn.unconsumedSteer &&
      turn.pendingSteerMessages.length === 0 &&
      turn.inFlightMcpToolCount === 0 &&
      this.deps.getAcpSession().inFlightPromptCount <= 1
    ) {
      turn.unconsumedSteer = false;
    }
  }

  flushUnpersistedBubbles(turn: ActiveAgyTurn, createdAtOverride?: number): void {
    if (turn.unpersistedBubbles.length === 0) return;
    const toPersist = turn.unpersistedBubbles.splice(0);
    const bubblesCfg = this.deps.getHatoConfig().gateway.bubbles;
    const persistedContent = joinPersistedBubbles(toPersist, {
      enabled: bubblesCfg.enabled,
      delimiter: bubblesCfg.delimiter,
    });
    const createdAt = Math.max(createdAtOverride ?? Date.now(), turn.lastUserCreatedAt + 1);
    const savedAssistant = this.deps.repo.appendRawMessage({
      canonicalUserId: turn.canonicalUserId,
      channel: turn.unpersistedOriginChannel,
      role: "assistant",
      content: persistedContent,
      createdAt,
    });
    this.deps.externalContextSyncer.trackOwnMessageId(savedAssistant.id);
    turn.lastUserCreatedAt = createdAt;
  }

  handleIncomingDuringActiveTurn(msg: InboundMessage): ActiveTurnInterruptOutcome {
    const turn = this.activeTurn;
    if (!turn || turn.canonicalUserId !== msg.canonicalUserId) {
      return { action: "none" };
    }

    const messageKey = `${msg.channel}:${msg.platformMsgId}`;
    if (turn.receivedPlatformMessages.has(messageKey)) {
      return { action: "steered", shouldSendAck: false };
    }

    if (EXPLICIT_STOP_RE.test(msg.text.trim())) {
      this.abortActiveTurn(msg.canonicalUserId);
      return { action: "aborted" };
    }

    if (turn.abortedByStop || !msg.text.trim() || msg.attachments.length || msg.images?.length) {
      // Let the gateway queue a full turn for media, or when this turn is closing.
      return { action: "none" };
    }

    this.flushUnpersistedBubbles(turn);
    turn.unpersistedOriginChannel = msg.channel;
    turn.lastUserCreatedAt = Math.max(msg.timestampMs, Date.now(), turn.lastUserCreatedAt + 1);
    const replyPlan = prepareInboundReplyPersistence(this.deps.repo, {
      canonicalUserId: msg.canonicalUserId,
      channel: msg.channel,
      content: msg.text,
      replyToPlatformMsgId: msg.replyToPlatformMsgId,
      replyToText: msg.replyToText,
    });
    const savedSteer = this.deps.repo.appendRawMessage({
      canonicalUserId: msg.canonicalUserId,
      channel: msg.channel,
      platformMsgId: formatInboundMessagePlatformMsgId(msg),
      replyToId: replyPlan.replyToId,
      role: "user",
      content: replyPlan.content,
      attachments: msg.attachments,
      createdAt: turn.lastUserCreatedAt,
    });
    this.deps.externalContextSyncer.trackOwnMessageId(savedSteer.id);
    turn.receivedPlatformMessages.add(messageKey);
    const formattedSteer = rawRecordToAgentMessage(savedSteer, this.deps.repo);
    const steerText =
      formattedSteer.role === "hato_user_batch" ? formattedSteer.text : msg.text;
    turn.pendingSteerMessages.push(
      steerText === msg.text ? msg : { ...msg, text: steerText },
    );
    turn.unconsumedSteer = true;
    if (turn.steerDebounceTimer) clearTimeout(turn.steerDebounceTimer);
    const debounceMs = resolvePersonaLoopConfig(this.deps.getHatoConfig()).agy.steerDebounceMs;
    if (debounceMs <= 0) {
      this.flushSteer(turn);
    } else {
      turn.steerDebounceTimer = setTimeout(() => this.flushSteer(turn), debounceMs);
      turn.steerDebounceTimer.unref();
    }
    return { action: "steered", shouldSendAck: false };
  }

  hasUnconsumedSteer(turn: ActiveAgyTurn | null): boolean {
    if (!turn || turn.abortedByStop) return false;
    return turn.pendingSteerMessages.length > 0 || turn.unconsumedSteer;
  }

  hasPendingSteer(canonicalUserId: string): boolean {
    const turn = this.activeTurn;
    if (!turn || turn.canonicalUserId !== canonicalUserId) return false;
    return this.hasUnconsumedSteer(turn);
  }

  flushSteer(turn: ActiveAgyTurn): void {
    if (turn.steerDebounceTimer) clearTimeout(turn.steerDebounceTimer);
    turn.steerDebounceTimer = null;
    if (!turn.promptStarted || turn.abortedByStop || !turn.pendingSteerMessages.length) return;
    const text = turn.pendingSteerMessages
      .splice(0)
      .map((msg) => formatChannelPrefixedText(msg.channel, msg.text))
      .join("\n");
    const acpSession = this.deps.getAcpSession();
    if (!acpSession.hasInFlightPrompt && turn.inFlightMcpToolCount === 0) {
      // Sequential steer after the prior prompt already completed: allow the steer's own reply immediately.
      turn.unconsumedSteer = false;
    }
    const { silentTimeoutMs } = resolvePersonaLoopConfig(this.deps.getHatoConfig()).agy;
    turn.inFlightSteerPromises.push(
      acpSession.sendPrompt([{ type: "text", text }], { silentTimeoutMs }),
    );
  }

  clearSteerTimer(turn: ActiveAgyTurn): void {
    if (turn.steerDebounceTimer) {
      clearTimeout(turn.steerDebounceTimer);
      turn.steerDebounceTimer = null;
    }
  }

  abortActiveTurn(canonicalUserId?: string): boolean {
    const turn = this.activeTurn;
    if (!turn) return false;
    if (canonicalUserId && turn.canonicalUserId !== canonicalUserId) {
      return false;
    }
    const alreadyAborted = turn.abortedByStop;
    turn.abortedByStop = true;
    turn.unconsumedSteer = false;
    turn.initialization.abort();
    turn.turnAbort.abort(new Error("Turn aborted by user"));
    this.deps.getMcpServer().abortInFlightTools(new Error("Turn aborted by user"));
    this.clearSteerTimer(turn);
    turn.pendingSteerMessages.length = 0;
    if (!alreadyAborted && turn.sentBubbles.length > 0) {
      this.pendingCancelBackfillBubbles.push(...turn.sentBubbles);
    }
    void this.deps.getAcpSession().cancelActiveTurn();
    return true;
  }

  /**
   * Executes the primary ACP prompt, drains queued/in-flight steer prompts, and sends
   * a one-time compliance nudge if the model finished without calling `reply` or `no_reply`.
   */
  async executeAndDrainTurnPrompts(params: {
    turnState: ActiveAgyTurn;
    blocks: AcpPromptBlock[];
    silentTimeoutMs: number;
    allowSilent: boolean;
    shouldSuppressSend?: () => boolean;
  }): Promise<AcpPromptOutcome | undefined> {
    const { turnState, blocks, silentTimeoutMs, allowSilent, shouldSuppressSend } = params;
    const acpSession = this.deps.getAcpSession();
    const signal = turnState.initialization.signal;
    if (signal.aborted) {
      return undefined;
    }

    turnState.promptStarted = true;
    const first = acpSession.sendPrompt(blocks, { silentTimeoutMs });
    if (!turnState.steerDebounceTimer) this.flushSteer(turnState);
    let outcome: AcpPromptOutcome | undefined = mergeAcpPromptOutcomes(undefined, await first);
    // A reply can finish inside the debounce window. Drain all accepted input
    // before releasing the turn, including input arriving during a prior steer.
    this.flushSteer(turnState);
    if (turnState.pendingSteerMessages.length === 0 && acpSession.inFlightPromptCount <= 1) {
      turnState.unconsumedSteer = false;
    }
    while (turnState.inFlightSteerPromises.length) {
      outcome = mergeAcpPromptOutcomes(outcome, await turnState.inFlightSteerPromises.shift()!);
      this.flushSteer(turnState);
      if (turnState.pendingSteerMessages.length === 0 && acpSession.inFlightPromptCount <= 1) {
        turnState.unconsumedSteer = false;
      }
    }

    if (
      !turnState.abortedByStop &&
      !signal.aborted &&
      !shouldSuppressSend?.() &&
      outcome &&
      !outcome.timedOut &&
      !outcome.error &&
      outcome.stopReason !== "cancelled" &&
      turnState.sentBubbles.length === 0 &&
      !turnState.noReplyCalled
    ) {
      const deniedList = outcome.deniedBuiltinTools;
      const noReplyHint = allowSilent ? " (or call `no_reply` if no reply is needed)" : "";
      const nudgeText =
        deniedList.length > 0
          ? `[system_notice] Your built-in tool call (${deniedList.join(", ")}) was denied by the permission policy, and you have not called \`reply\` or \`no_reply\` yet. Do not retry denied built-in tools; use \`read_artifact\` to inspect files, \`self_config\` for Hato settings, or \`delegate\` to run commands. Call \`reply\` now to briefly inform the user${noReplyHint}.`
          : `[system_notice] You did not call \`reply\` or \`no_reply\` in this turn; plain text output is never delivered to the user. Call \`reply\` now to send your message${noReplyHint}.`;
      logWarn(
        "PERSONA",
        `agy turn ended without reply/no_reply (denied=${deniedList.join(",") || "none"}); sending 1-time compliance nudge`,
      );
      const nudgeOutcome = await acpSession.sendPrompt([{ type: "text", text: nudgeText }], {
        silentTimeoutMs: Math.min(silentTimeoutMs, 45_000),
      });
      outcome = mergeAcpPromptOutcomes(outcome, nudgeOutcome);
      this.flushSteer(turnState);
      while (turnState.inFlightSteerPromises.length) {
        outcome = mergeAcpPromptOutcomes(outcome, await turnState.inFlightSteerPromises.shift()!);
        this.flushSteer(turnState);
      }
      if (turnState.pendingSteerMessages.length === 0) {
        turnState.unconsumedSteer = false;
      }
    }

    return outcome;
  }

  /**
   * Builds the MCP turn sink that gates side-effect tools during unconsumed steers
   * and enforces silent `[NO_REPLY]` guardrails before streaming bubbles.
   */
  createTurnMcpSink(params: {
    turnState: ActiveAgyTurn;
    originChannel: InboundBatch["originChannel"];
    allowSilent: boolean;
    splitReplyText: (text: string, alreadySentCount: number) => string[];
    sendBubblesToUser?: (bubbles: string[]) => Promise<void>;
    shouldSuppressSend?: () => boolean;
  }): HatoToolsTurnSink {
    const { turnState, originChannel, allowSilent } = params;
    return {
      signal: turnState.turnAbort.signal,
      onBeforeToolCall: (toolName) => {
        if (turnState.abortedByStop || turnState.turnAbort.signal.aborted) {
          return {
            shortCircuitText: `[aborted_by_user] Turn was stopped by the user; cancelled ${toolName}.`,
          };
        }
        if (
          this.hasUnconsumedSteer(turnState) &&
          STEER_PAUSE_SIDE_EFFECT_TOOLS.has(toolName)
        ) {
          return {
            shortCircuitText: `[paused_by_user_message] User sent a follow-up message; pause remaining ${toolName} calls and read the user's latest message before proceeding.`,
          };
        }
        turnState.inFlightMcpToolCount += 1;
        return;
      },
      onAfterToolCall: () => {
        turnState.inFlightMcpToolCount = Math.max(0, turnState.inFlightMcpToolCount - 1);
      },
      onReply: async (text) => {
        const trimmed = text.trim();
        if (!trimmed) return;
        if (turnState.abortedByStop) {
          return { suppressed: true, reason: "aborted_by_user" };
        }
        if (this.hasUnconsumedSteer(turnState) || params.shouldSuppressSend?.()) {
          return { suppressed: true, reason: "superseded_by_new_user_message" };
        }
        if (isNoReplyOutput(trimmed)) {
          if (turnState.sentBubbles.length > 0) return;
          if (!allowSilent) {
            return {
              rejected: true,
              message:
                "[rejected] The user asked a question or sent a substantive message; silence ([NO_REPLY]) is not allowed. Call `reply` now with an actual response.",
            };
          }
          turnState.noReplyCalled = true;
          return;
        }
        const parts = params.splitReplyText(trimmed, turnState.sentBubbles.length);
        if (parts.length === 0) return;
        turnState.sentBubbles.push(...parts);
        turnState.unpersistedBubbles.push(...parts);
        if (params.sendBubblesToUser) {
          await params.sendBubblesToUser(parts);
        }
        return {
          deliveredTo: originChannel,
          bubbles: parts.length,
        };
      },
      onNoReply: () => {
        if (turnState.sentBubbles.length > 0) return;
        if (!allowSilent) {
          return {
            rejected: true,
            message:
              "[rejected] The user asked a question or sent a substantive message; staying silent is not allowed. Call `reply` now to respond naturally.",
          };
        }
        turnState.noReplyCalled = true;
      },
    };
  }
}

import type {
  ActiveTurnSnapshot,
  AppChannel,
  PresenceStatus,
  ServerEphemeralFrame,
  TurnPhase,
} from "@hato/protocol";

export interface BeginLiveTurnInput {
  turnId: string;
  threadId?: string;
  originChannel: AppChannel;
  triggerMsgId?: string;
  initialLabel?: string;
}

export interface LiveTurnHandle {
  readonly turnId: string;
  readonly snapshot: ActiveTurnSnapshot;
  setPhase(phase: TurnPhase, label: string): void;
  pushDelta(delta: string): void;
  commitBubble(text: string): void;
  finish(finalMsgId?: string): void;
  abort(queued?: boolean): void;
  fail(message: string, retryable?: boolean): void;
}

/**
 * Bridges live streaming turn state (`turn.started`/`status`/`delta`/`bubble_commit`/`finished`)
 * from ANY channel (`app`, `qq`, `tg`) to connected App WebSocket clients.
 */
const NO_REPLY_TOKEN = "[NO_REPLY]";

export class LiveTurnBridge {
  private activeTurn: ActiveTurnSnapshot | null = null;
  private broadcaster: ((frame: ServerEphemeralFrame) => void) | null = null;
  private bubbleCfg: { enabled: boolean; maxPerTurn: number; delimiter: string } = {
    enabled: true,
    maxPerTurn: 6,
    delimiter: "[SPLIT]",
  };

  setBroadcaster(fn: ((frame: ServerEphemeralFrame) => void) | null): void {
    this.broadcaster = fn;
  }

  setBubbleConfig(cfg: { enabled: boolean; maxPerTurn: number; delimiter: string }): void {
    this.bubbleCfg = { ...cfg };
  }

  getActiveTurn(): ActiveTurnSnapshot | null {
    return this.activeTurn ? { ...this.activeTurn, committed_bubbles: [...this.activeTurn.committed_bubbles] } : null;
  }

  abortActiveTurn(turnId?: string): string | null {
    if (!this.activeTurn) return null;
    if (turnId && turnId !== "active" && this.activeTurn.turn_id !== turnId) return null;
    const stoppedId = this.activeTurn.turn_id;
    this.activeTurn = null;
    this.emit({ type: "turn.aborted", turn_id: stoppedId });
    this.emit({ type: "presence.state", status: "online" });
    return stoppedId;
  }

  getPresenceStatus(hasActiveTasks: boolean): PresenceStatus {
    if (this.activeTurn) {
      return this.activeTurn.phase === "thinking" ? "thinking" : "working";
    }
    return hasActiveTasks ? "working" : "online";
  }

  private emit(frame: ServerEphemeralFrame): void {
    this.broadcaster?.(frame);
  }

  beginTurn(input: BeginLiveTurnInput): LiveTurnHandle {
    const label = input.initialLabel ?? "正在思考";
    const snapshot: ActiveTurnSnapshot = {
      turn_id: input.turnId,
      thread_id: input.threadId ?? "main",
      origin_channel: input.originChannel,
      ...(input.triggerMsgId ? { trigger_msg_id: input.triggerMsgId } : {}),
      phase: "thinking",
      label,
      committed_bubbles: [],
      streaming_bubble: "",
    };
    this.activeTurn = snapshot;

    this.emit({ type: "presence.state", status: "thinking", detail_text: label });
    this.emit({
      type: "turn.started",
      turn_id: snapshot.turn_id,
      thread_id: snapshot.thread_id,
      origin_channel: snapshot.origin_channel,
      ...(snapshot.trigger_msg_id ? { trigger_msg_id: snapshot.trigger_msg_id } : {}),
    });
    this.emit({
      type: "turn.status",
      turn_id: snapshot.turn_id,
      phase: "thinking",
      label,
    });

    let closed = false;
    let pendingBuffer = "";
    let noReplyResolved = false;
    let isSuppressedNoReply = false;
    const isCurrent = () => !closed && this.activeTurn?.turn_id === snapshot.turn_id;

    const clearAndResetPresence = () => {
      closed = true;
      pendingBuffer = "";
      snapshot.streaming_bubble = "";
      if (this.activeTurn?.turn_id === snapshot.turn_id) {
        this.activeTurn = null;
      }
      this.emit({ type: "presence.state", status: "online" });
    };

    const emitDelta = (text: string) => {
      if (!text || !isCurrent()) return;
      if (snapshot.phase !== "replying") {
        snapshot.phase = "replying";
        snapshot.label = "正在回复";
        this.emit({
          type: "turn.status",
          turn_id: snapshot.turn_id,
          phase: "replying",
          label: "正在回复",
        });
      }
      snapshot.streaming_bubble += text;
      this.emit({
        type: "turn.delta",
        turn_id: snapshot.turn_id,
        bubble_index: snapshot.committed_bubbles.length,
        delta: text,
      });
    };

    return {
      turnId: snapshot.turn_id,
      snapshot,
      setPhase: (phase, nextLabel) => {
        if (!isCurrent()) return;
        if (snapshot.phase === phase && snapshot.label === nextLabel) return;
        snapshot.phase = phase;
        snapshot.label = nextLabel;
        this.emit({
          type: "turn.status",
          turn_id: snapshot.turn_id,
          phase,
          label: nextLabel,
        });
        this.emit({
          type: "presence.state",
          status: phase === "thinking" ? "thinking" : "working",
          detail_text: nextLabel,
        });
      },
      pushDelta: (delta) => {
        if (!isCurrent() || !delta || isSuppressedNoReply) return;
        pendingBuffer += delta;
        if (!noReplyResolved) {
          const trimmedStart = pendingBuffer.trimStart();
          if (trimmedStart.length === 0) return;
          if (NO_REPLY_TOKEN.startsWith(trimmedStart)) {
            if (trimmedStart === NO_REPLY_TOKEN) {
              isSuppressedNoReply = true;
              pendingBuffer = "";
            }
            return;
          }
          if (trimmedStart.startsWith(NO_REPLY_TOKEN)) {
            isSuppressedNoReply = true;
            pendingBuffer = "";
            return;
          }
          noReplyResolved = true;
        }
        const chunk = pendingBuffer;
        pendingBuffer = "";
        emitDelta(chunk);
      },
      commitBubble: (text) => {
        if (!isCurrent()) return;
        const trimmed = text.trim();
        if (!trimmed || trimmed === NO_REPLY_TOKEN) return;
        const last = snapshot.committed_bubbles[snapshot.committed_bubbles.length - 1];
        if (last === trimmed) {
          pendingBuffer = "";
          snapshot.streaming_bubble = "";
          return;
        }
        const idx = snapshot.committed_bubbles.length;
        snapshot.committed_bubbles.push(trimmed);
        pendingBuffer = "";
        snapshot.streaming_bubble = "";
        noReplyResolved = false;
        isSuppressedNoReply = false;
        snapshot.phase = "replying";
        this.emit({
          type: "turn.bubble_commit",
          turn_id: snapshot.turn_id,
          bubble_index: idx,
          text: trimmed,
        });
      },
      finish: (finalMsgId) => {
        if (closed) return;
        if (!isSuppressedNoReply && pendingBuffer.trim() && pendingBuffer.trim() !== NO_REPLY_TOKEN) {
          emitDelta(pendingBuffer);
        }
        this.emit({
          type: "turn.finished",
          turn_id: snapshot.turn_id,
          ...(finalMsgId ? { final_msg_id: finalMsgId } : {}),
        });
        clearAndResetPresence();
      },
      abort: (queued) => {
        if (closed) return;
        this.emit({
          type: "turn.aborted",
          turn_id: snapshot.turn_id,
          ...(queued !== undefined ? { queued } : {}),
        });
        clearAndResetPresence();
      },
      fail: (message, retryable = true) => {
        if (closed) return;
        this.emit({
          type: "turn.error",
          turn_id: snapshot.turn_id,
          message,
          retryable,
        });
        clearAndResetPresence();
      },
    };
  }
}

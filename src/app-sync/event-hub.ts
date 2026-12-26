import type { ServerDurableEvent } from "@hato/protocol";
import type { AppRepo } from "../db/repos/app-repo.js";

type EventPayloadInput =
  | Omit<Extract<ServerDurableEvent, { type: "message.created" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "message.updated" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "task.card.upsert" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "confirm.required" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "confirm.resolved" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "feed.item.created" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "feed.item.updated" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "library.item.upserted" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "library.item.deleted" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "sticker.upserted" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "sticker.deleted" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "takeover.changed" }>, "seq" | "ts">
  | Omit<Extract<ServerDurableEvent, { type: "device.revoked" }>, "seq" | "ts">;

function resolveEntityId(ev: EventPayloadInput): string {
  switch (ev.type) {
    case "message.created":
    case "message.updated":
      return ev.message.id;
    case "task.card.upsert":
      return ev.task.ticket_id;
    case "confirm.required":
      return ev.confirm.ticket_id;
    case "confirm.resolved":
      return ev.ticket_id;
    case "feed.item.created":
    case "feed.item.updated":
      return ev.item.id;
    case "library.item.upserted":
      return ev.item.id;
    case "library.item.deleted":
      return ev.id;
    case "sticker.upserted":
      return ev.sticker.id;
    case "sticker.deleted":
      return ev.id;
    case "takeover.changed":
      return "takeover";
    case "device.revoked":
      return ev.device_id;
  }
}

interface Subscriber {
  canonicalUserId: string;
  onLive: (ev: ServerDurableEvent) => void;
  buffering: boolean;
  buffer: ServerDurableEvent[];
}

export interface CatchupSubscription {
  syncMode: "live" | "delta" | "reset_required";
  currentSeq: number;
  minRetainedSeq: number;
  batch: ServerDurableEvent[];
  releaseBuffer(): void;
  unsubscribe(): void;
}

export class AppEventHub {
  private readonly subscribers = new Set<Subscriber>();

  constructor(private readonly appRepo: AppRepo) {}

  getSeqBounds(canonicalUserId: string): { currentSeq: number; minRetainedSeq: number } {
    return this.appRepo.getEventSeqBounds(canonicalUserId);
  }

  publish(canonicalUserId: string, input: EventPayloadInput, ts = Date.now()): ServerDurableEvent {
    const threadId = "thread_id" in input ? input.thread_id : "main";
    const entityId = resolveEntityId(input);
    const persisted = this.appRepo.appendEvent({
      canonicalUserId,
      threadId,
      eventType: input.type,
      entityId,
      payloadJson: JSON.stringify(input),
      createdAt: ts,
    });

    const event = {
      ...input,
      seq: persisted.seq,
      ts: persisted.createdAt,
    } as ServerDurableEvent;

    for (const sub of this.subscribers) {
      if (sub.canonicalUserId !== canonicalUserId) continue;
      if (sub.buffering) {
        sub.buffer.push(event);
      } else {
        sub.onLive(event);
      }
    }
    return event;
  }

  /**
   * Registers the subscriber in buffering mode BEFORE reading SQLite bounds/events
   * so no durable events are lost or duplicated between catch-up and live streaming.
   */
  subscribeWithCatchup(
    canonicalUserId: string,
    afterSeq: number,
    onLive: (ev: ServerDurableEvent) => void,
    maxBatch = 1000,
  ): CatchupSubscription {
    const sub: Subscriber = {
      canonicalUserId,
      onLive,
      buffering: true,
      buffer: [],
    };
    this.subscribers.add(sub);

    let bounds: { currentSeq: number; minRetainedSeq: number };
    let snapshotSeq = 0;
    let syncMode: "live" | "delta" | "reset_required";
    let batch: ServerDurableEvent[] = [];

    try {
      bounds = this.appRepo.getEventSeqBounds(canonicalUserId);
      snapshotSeq = bounds.currentSeq;

      const validCursor = Number.isInteger(afterSeq) && afterSeq >= 0;
      if (
        !validCursor ||
        afterSeq > snapshotSeq ||
        (afterSeq === 0 && snapshotSeq > 0) ||
        (bounds.minRetainedSeq > 0 && afterSeq < bounds.minRetainedSeq - 1)
      ) {
        syncMode = snapshotSeq === 0 && afterSeq === 0 ? "live" : "reset_required";
      } else if (afterSeq === snapshotSeq) {
        syncMode = "live";
      } else {
        const rows = this.appRepo.listEventsAfterSeq(canonicalUserId, afterSeq, maxBatch + 1);
        const withinSnapshot = rows.filter((r) => r.seq <= snapshotSeq);
        if (withinSnapshot.length > maxBatch) {
          // Never silently drop events between batch tail and snapshotSeq; require full reset.
          syncMode = "reset_required";
          batch = [];
        } else {
          syncMode = "delta";
          batch = withinSnapshot.map((r) => {
            const parsed = JSON.parse(r.payloadJson) as EventPayloadInput;
            return {
              ...parsed,
              seq: r.seq,
              ts: r.createdAt,
            } as ServerDurableEvent;
          });
        }
      }
    } catch (err) {
      this.subscribers.delete(sub);
      throw err;
    }

    const releaseBuffer = () => {
      if (!sub.buffering) return;
      sub.buffering = false;
      const queued = sub.buffer;
      sub.buffer = [];
      for (const ev of queued) {
        if (ev.seq > snapshotSeq) {
          sub.onLive(ev);
        }
      }
    };

    const unsubscribe = () => {
      sub.buffer = [];
      this.subscribers.delete(sub);
    };

    return {
      syncMode,
      currentSeq: snapshotSeq,
      minRetainedSeq: bounds.minRetainedSeq,
      batch,
      releaseBuffer,
      unsubscribe,
    };
  }
}

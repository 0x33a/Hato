import type {
  ActiveTurnSnapshot,
  AppConfirmCard,
  AppDeviceSummary,
  AppFeedItem,
  AppLibraryItem,
  AppMessage,
  AppStickerItem,
  AppTaskCard,
  ServerDurableEvent,
  ServerEphemeralFrame,
} from "@hato/protocol";

export interface AppSyncData {
  messages: AppMessage[];
  activeTasks: AppTaskCard[];
  pendingConfirmations: AppConfirmCard[];
  feedItems: AppFeedItem[];
  unreadFeedCount: number;
  libraryItems: AppLibraryItem[];
  stickers: AppStickerItem[];
  devices: AppDeviceSummary[];
}

export function upsertMessage(list: AppMessage[], incoming: AppMessage): AppMessage[] {
  const idx = list.findIndex(
    (m) =>
      m.id === incoming.id ||
      Boolean(incoming.client_msg_id && m.client_msg_id === incoming.client_msg_id),
  );
  if (idx >= 0) {
    const next = [...list];
    next[idx] = { ...next[idx], ...incoming };
    return next;
  }
  return [...list, incoming].sort((a, b) => a.created_at - b.created_at);
}

/**
 * Pure reducer applying a durable `ServerDurableEvent` to synced client state.
 */
export function applyDurableEventToData(data: AppSyncData, ev: ServerDurableEvent): AppSyncData {
  switch (ev.type) {
    case "message.created":
    case "message.updated":
      return { ...data, messages: upsertMessage(data.messages, ev.message) };
    case "task.card.upsert": {
      const idx = data.activeTasks.findIndex((t) => t.ticket_id === ev.task.ticket_id);
      const activeTasks =
        idx >= 0
          ? data.activeTasks.map((t, i) => (i === idx ? ev.task : t))
          : [ev.task, ...data.activeTasks];
      return { ...data, activeTasks };
    }
    case "confirm.required":
      return {
        ...data,
        pendingConfirmations: [
          ev.confirm,
          ...data.pendingConfirmations.filter((c) => c.ticket_id !== ev.confirm.ticket_id),
        ],
      };
    case "confirm.resolved":
      return {
        ...data,
        pendingConfirmations: data.pendingConfirmations.filter((c) => c.ticket_id !== ev.ticket_id),
      };
    case "feed.item.created":
    case "feed.item.updated":
      return {
        ...data,
        feedItems: [ev.item, ...data.feedItems.filter((f) => f.id !== ev.item.id)].sort(
          (a, b) => b.created_at - a.created_at,
        ),
        unreadFeedCount: ev.unread_count,
      };
    case "library.item.upserted":
      return {
        ...data,
        libraryItems: [ev.item, ...data.libraryItems.filter((x) => x.id !== ev.item.id)].sort(
          (a, b) => b.updated_at - a.updated_at,
        ),
      };
    case "library.item.deleted":
      return { ...data, libraryItems: data.libraryItems.filter((x) => x.id !== ev.id) };
    case "sticker.upserted":
      return {
        ...data,
        stickers: [ev.sticker, ...data.stickers.filter((s) => s.id !== ev.sticker.id)],
      };
    case "sticker.deleted":
      return { ...data, stickers: data.stickers.filter((s) => s.id !== ev.id) };
    case "device.revoked":
      return { ...data, devices: data.devices.filter((d) => d.device_id !== ev.device_id) };
    default:
      return data;
  }
}

/**
 * Pure reducer updating the active streaming turn snapshot for ephemeral WS turn frames.
 */
export function applyEphemeralTurnFrame(
  prev: ActiveTurnSnapshot | null,
  frame: ServerEphemeralFrame,
  streamSlice?: { committedBubbles: string[]; visibleBubble: string },
): ActiveTurnSnapshot | null {
  switch (frame.type) {
    case "turn.started":
      return {
        turn_id: frame.turn_id,
        thread_id: frame.thread_id,
        origin_channel: frame.origin_channel,
        trigger_msg_id: frame.trigger_msg_id,
        phase: "thinking",
        label: "正在思考",
        committed_bubbles: [],
        streaming_bubble: "",
      };
    case "turn.status":
      return prev && prev.turn_id === frame.turn_id
        ? { ...prev, phase: frame.phase, label: frame.label }
        : prev;
    case "turn.delta":
      if (!prev || prev.turn_id !== frame.turn_id || !streamSlice) return prev;
      return {
        ...prev,
        phase: "replying",
        label: "正在回复",
        committed_bubbles: streamSlice.committedBubbles,
        streaming_bubble: streamSlice.visibleBubble,
      };
    case "turn.bubble_commit": {
      if (!prev || prev.turn_id !== frame.turn_id) return prev;
      const nextBubbles = [...prev.committed_bubbles];
      nextBubbles[frame.bubble_index] = frame.text;
      return {
        ...prev,
        phase: "replying",
        label: "正在回复",
        committed_bubbles: nextBubbles,
        streaming_bubble: "",
      };
    }
    case "turn.finished":
    case "turn.aborted":
    case "turn.error":
      return null;
    default:
      return prev;
  }
}

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ActiveTurnSnapshot,
  AppConfirmCard,
  AppDeviceSummary,
  AppFeedItem,
  AppLibraryItem,
  AppMediaRef,
  AppMessage,
  AppStickerItem,
  AppTaskCard,
  PresenceStatus,
  ServerDurableEvent,
  ServerWsFrame,
} from "@hato/protocol";
import { appDb, clearAllAppCache, setLastAckSeq } from "../lib/db.js";
import {
  clearStoredPairing,
  loadStoredPairing,
  saveStoredPairing,
  type StoredPairingRecord,
} from "../lib/identity.js";
import { HatoAppClient, type ConnectionState } from "../lib/pqc-client.js";
import {
  consumeStreamDelta,
  createStreamSplitState,
  flushStream,
  type StreamSplitState,
} from "../lib/stream-splitter.js";
import {
  applyDurableEventToData,
  applyEphemeralTurnFrame,
  upsertMessage,
  type AppSyncData,
} from "./reducers.js";
import { useHatoUi } from "./UiContext.js";

const EMPTY_DATA: AppSyncData = {
  messages: [],
  activeTasks: [],
  pendingConfirmations: [],
  feedItems: [],
  unreadFeedCount: 0,
  libraryItems: [],
  stickers: [],
  devices: [],
};

interface AppContextValue {
  pairing: StoredPairingRecord | null;
  completePairing: (rec: StoredPairingRecord) => void;
  unpairLocal: () => Promise<void>;

  client: HatoAppClient | null;
  connState: ConnectionState;
  connError: string | null;

  companionName: string;
  companionAvatarMediaId: string | null;
  presence: PresenceStatus;

  messages: AppMessage[];
  hasMoreMessages: boolean;
  loadingMore: boolean;
  loadOlderMessages: () => Promise<void>;
  activeTurn: ActiveTurnSnapshot | null;

  sendMessage: (opts: {
    text?: string;
    media?: AppMediaRef[];
    stickerId?: string;
    replyTo?: { msg_id: string; preview: string } | null;
  }) => Promise<boolean>;
  stopActiveTurn: () => void;

  activeTasks: AppTaskCard[];
  pendingConfirmations: AppConfirmCard[];
  respondConfirmation: (ticketId: string, approved: boolean, token: string) => Promise<void>;
  abortTask: (ticketId: string) => Promise<void>;

  feedItems: AppFeedItem[];
  unreadFeedCount: number;
  refreshFeed: (filter?: "all" | "unread" | "archived") => Promise<void>;
  markFeedRead: (id: string) => Promise<void>;
  markAllFeedRead: () => Promise<void>;
  archiveFeedItem: (id: string, archived: boolean) => Promise<void>;

  libraryItems: AppLibraryItem[];
  refreshLibrary: (q?: string, kind?: "all" | "image" | "mixed" | "text") => Promise<void>;

  stickers: AppStickerItem[];
  refreshStickers: (opts?: { q?: string; sort?: "recent" | "popular" | "newest" }) => Promise<void>;

  devices: AppDeviceSummary[];
  refreshDevices: () => Promise<void>;
  revokeDevice: (deviceId: string) => Promise<void>;

  clearCache: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const { activeView, pushToast } = useHatoUi();
  const [pairing, setPairing] = useState<StoredPairingRecord | null>(() => loadStoredPairing());
  const [client, setClient] = useState<HatoAppClient | null>(null);
  const [connState, setConnState] = useState<ConnectionState>("disconnected");
  const [connError, setConnError] = useState<string | null>(null);

  const [companionName, setCompanionName] = useState("小鸠");
  const [companionAvatarMediaId, setCompanionAvatarMediaId] = useState<string | null>(null);
  const [presence, setPresence] = useState<PresenceStatus>("online");

  const [data, setData] = useState<AppSyncData>(EMPTY_DATA);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [nextBeforeId, setNextBeforeId] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const [activeTurn, setActiveTurn] = useState<ActiveTurnSnapshot | null>(null);
  const splitStateRef = useRef<StreamSplitState>(createStreamSplitState());

  // Hydrate offline cache from Dexie on mount
  useEffect(() => {
    void (async () => {
      try {
        const [messages, feedItems, libraryItems, stickers] = await Promise.all([
          appDb.messages.orderBy("created_at").toArray(),
          appDb.feed.orderBy("created_at").reverse().toArray(),
          appDb.library.orderBy("updated_at").reverse().toArray(),
          appDb.stickers.toArray(),
        ]);
        setData((prev) => ({
          ...prev,
          ...(messages.length ? { messages } : {}),
          ...(feedItems.length ? { feedItems } : {}),
          ...(libraryItems.length ? { libraryItems } : {}),
          ...(stickers.length ? { stickers } : {}),
        }));
      } catch {
        // Ignore IDB errors in restricted contexts.
      }
    })();
  }, []);

  const persistDurableEvent = useCallback((ev: ServerDurableEvent) => {
    switch (ev.type) {
      case "message.created":
      case "message.updated":
        void appDb.messages.put(ev.message).catch(() => undefined);
        break;
      case "feed.item.created":
      case "feed.item.updated":
        void appDb.feed.put(ev.item).catch(() => undefined);
        break;
      case "library.item.upserted":
        void appDb.library.put(ev.item).catch(() => undefined);
        break;
      case "library.item.deleted":
        void appDb.library.delete(ev.id).catch(() => undefined);
        break;
      case "sticker.upserted":
        void appDb.stickers.put(ev.sticker).catch(() => undefined);
        break;
      case "sticker.deleted":
        void appDb.stickers.delete(ev.id).catch(() => undefined);
        break;
    }
  }, []);

  const hydrateFromServer = useCallback(
    async (c: HatoAppClient) => {
      try {
        const [timeline, tasks, feed, lib, stk, devs] = await Promise.all([
          c.api.getTimeline({ limit: 40 }),
          c.api.getActiveTasks(),
          c.api.getFeed({ filter: "all", limit: 40 }),
          c.api.getLibrary({ kind: "all" }),
          c.api.getStickers({ sort: "recent" }),
          c.api.getDevices(),
        ]);
        setData({
          messages: timeline.messages,
          activeTasks: tasks.active_tasks,
          pendingConfirmations: tasks.pending_confirmations,
          feedItems: feed.items,
          unreadFeedCount: feed.unread_count,
          libraryItems: lib.items,
          stickers: stk.stickers,
          devices: devs.devices,
        });
        setHasMoreMessages(timeline.has_more);
        setNextBeforeId(timeline.next_before_id);
        void setLastAckSeq(timeline.current_seq).catch(() => undefined);
        void appDb.messages.bulkPut(timeline.messages).catch(() => undefined);
        void appDb.feed.bulkPut(feed.items).catch(() => undefined);
        void appDb.library.bulkPut(lib.items).catch(() => undefined);
        void appDb.stickers.bulkPut(stk.stickers).catch(() => undefined);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "同步数据失败", "danger");
      }
    },
    [pushToast],
  );

  // Manage HatoAppClient lifecycle based on pairing
  useEffect(() => {
    if (!pairing) {
      setClient(null);
      setConnState("disconnected");
      return;
    }

    const handleFrame = (frame: ServerWsFrame) => {
      if (frame.type === "auth.welcome") {
        setCompanionName(frame.companion.name);
        setCompanionAvatarMediaId(frame.companion.avatar_media_id);
        setPresence(frame.companion.status);
        setActiveTurn(frame.active_turn);
        setData((prev) => ({
          ...prev,
          activeTasks: frame.active_tasks,
          pendingConfirmations: frame.pending_confirmations,
          unreadFeedCount: frame.unread_feed_count,
        }));
        if (frame.sync_mode === "reset_required" || frame.sync_mode === "live") {
          void hydrateFromServer(c);
        }
        return;
      }
      if (frame.type === "sync.batch") {
        for (const ev of frame.events) persistDurableEvent(ev);
        setData((prev) => frame.events.reduce(applyDurableEventToData, prev));
        return;
      }
      if (frame.type === "presence.state") {
        setPresence(frame.status);
        return;
      }
      if (frame.type === "turn.started") {
        splitStateRef.current = createStreamSplitState();
        setActiveTurn((prev) => applyEphemeralTurnFrame(prev, frame));
        return;
      }
      if (frame.type === "turn.delta") {
        const res = consumeStreamDelta(splitStateRef.current, frame.delta);
        splitStateRef.current = res.state;
        setActiveTurn((prev) =>
          applyEphemeralTurnFrame(prev, frame, {
            committedBubbles: res.state.committedBubbles,
            visibleBubble: res.visibleBubble,
          }),
        );
        return;
      }
      if (frame.type === "turn.status" || frame.type === "turn.bubble_commit") {
        setActiveTurn((prev) => applyEphemeralTurnFrame(prev, frame));
        return;
      }
      if (frame.type === "turn.finished" || frame.type === "turn.aborted" || frame.type === "turn.error") {
        flushStream(splitStateRef.current);
        splitStateRef.current = createStreamSplitState();
        setActiveTurn(null);
        if (frame.type === "turn.error") pushToast(frame.message, "danger");
        return;
      }
      if (frame.type === "chat.ack" && !frame.accepted && frame.error) {
        pushToast(frame.error.message, "danger");
        return;
      }
      if ("seq" in frame) {
        const ev = frame as ServerDurableEvent;
        persistDurableEvent(ev);
        setData((prev) => applyDurableEventToData(prev, ev));
      }
    };

    const c = new HatoAppClient(pairing, {
      onConnectionChange: (state, reason) => {
        setConnState(state);
        setConnError(reason ?? null);
        if (state === "revoked") {
          pushToast("本机设备已被吊销，请重新配对", "danger");
          clearStoredPairing();
          setPairing(null);
        }
      },
      onFrame: handleFrame,
    });
    setClient(c);
    c.connect();
    return () => c.dispose();
  }, [pairing, hydrateFromServer, persistDurableEvent, pushToast]);

  useEffect(() => {
    client?.sendFocus(document.visibilityState === "visible", activeView);
  }, [client, activeView]);

  const completePairing = useCallback((rec: StoredPairingRecord) => {
    saveStoredPairing(rec);
    setPairing(rec);
  }, []);

  const unpairLocal = useCallback(async () => {
    client?.dispose();
    clearStoredPairing();
    await clearAllAppCache().catch(() => undefined);
    setPairing(null);
    setData(EMPTY_DATA);
  }, [client]);

  const loadOlderMessages = useCallback(async () => {
    if (!client || !hasMoreMessages || !nextBeforeId || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await client.api.getTimeline({ beforeId: nextBeforeId, limit: 40 });
      setData((prev) => {
        const seen = new Set(prev.messages.map((m) => m.id));
        return { ...prev, messages: [...page.messages.filter((m) => !seen.has(m.id)), ...prev.messages] };
      });
      setHasMoreMessages(page.has_more);
      setNextBeforeId(page.next_before_id);
      void appDb.messages.bulkPut(page.messages).catch(() => undefined);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "加载历史消息失败", "danger");
    } finally {
      setLoadingMore(false);
    }
  }, [client, hasMoreMessages, nextBeforeId, loadingMore, pushToast]);

  const sendMessage = useCallback(
    async (opts: {
      text?: string;
      media?: AppMediaRef[];
      stickerId?: string;
      replyTo?: { msg_id: string; preview: string } | null;
    }) => {
      if (!client) return false;
      const text = (opts.text ?? "").trim();
      const stickerId = opts.stickerId;
      const media = stickerId ? [] : (opts.media ?? []);
      const mediaIds = media.map((m) => m.media_id);
      if (!text && mediaIds.length === 0 && !stickerId) return false;

      const clientMsgId = `c_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const optimistic: AppMessage = {
        id: clientMsgId,
        client_msg_id: clientMsgId,
        thread_id: "main",
        role: "user",
        origin_channel: "app",
        bubbles: text ? [text] : [],
        attachments: [...media],
        ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
        created_at: Date.now(),
      };
      setData((prev) => ({ ...prev, messages: upsertMessage(prev.messages, optimistic) }));

      const sentViaWs = client.sendFrame({
        type: "chat.send",
        client_msg_id: clientMsgId,
        thread_id: "main",
        ...(text ? { text } : {}),
        ...(mediaIds.length ? { media_ids: mediaIds } : {}),
        ...(stickerId ? { sticker_id: stickerId } : {}),
        ...(opts.replyTo ? { reply_to_msg_id: opts.replyTo.msg_id } : {}),
      });

      if (!sentViaWs) {
        try {
          const res = await client.api.sendMessageHttp({
            client_msg_id: clientMsgId,
            thread_id: "main",
            ...(text ? { text } : {}),
            ...(mediaIds.length ? { media_ids: mediaIds } : {}),
            ...(stickerId ? { sticker_id: stickerId } : {}),
            ...(opts.replyTo ? { reply_to_msg_id: opts.replyTo.msg_id } : {}),
          });
          setData((prev) => ({ ...prev, messages: upsertMessage(prev.messages, res.message) }));
        } catch (err) {
          pushToast(err instanceof Error ? err.message : "发送失败", "danger");
          return false;
        }
      }
      return true;
    },
    [client, pushToast],
  );

  const stopActiveTurn = useCallback(() => {
    if (!client || !activeTurn) return;
    if (!client.sendFrame({ type: "chat.stop", turn_id: activeTurn.turn_id })) {
      void client.api.stopTurnHttp(activeTurn.turn_id).catch(() => undefined);
    }
  }, [client, activeTurn]);

  const respondConfirmation = useCallback(
    async (ticketId: string, approved: boolean, token: string) => {
      if (!client) return;
      try {
        const res = await client.api.respondConfirmation(ticketId, approved, token);
        setData((prev) => ({
          ...prev,
          pendingConfirmations: prev.pendingConfirmations.filter((c) => c.ticket_id !== ticketId),
        }));
        pushToast(res.message || (approved ? "已允许执行" : "已拒绝"), res.ok ? "success" : "danger");
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "审批操作失败", "danger");
      }
    },
    [client, pushToast],
  );

  const abortTask = useCallback(
    async (ticketId: string) => {
      if (!client) return;
      try {
        const res = await client.api.abortTask(ticketId);
        pushToast(res.message || "已发送中止请求", "info");
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "中止任务失败", "danger");
      }
    },
    [client, pushToast],
  );

  const refreshFeed = useCallback(
    async (filter: "all" | "unread" | "archived" = "all") => {
      if (!client) return;
      const res = await client.api.getFeed({ filter });
      setData((prev) => ({ ...prev, feedItems: res.items, unreadFeedCount: res.unread_count }));
    },
    [client],
  );

  const markFeedRead = useCallback(
    async (id: string) => {
      if (!client) return;
      const res = await client.api.markFeedRead(id);
      setData((prev) => ({
        ...prev,
        unreadFeedCount: res.unread_count,
        feedItems: prev.feedItems.map((f) => (f.id === id && !f.read_at ? { ...f, read_at: Date.now() } : f)),
      }));
    },
    [client],
  );

  const markAllFeedRead = useCallback(async () => {
    if (!client) return;
    const res = await client.api.markAllFeedRead();
    setData((prev) => ({
      ...prev,
      unreadFeedCount: res.unread_count,
      feedItems: prev.feedItems.map((f) => (f.read_at ? f : { ...f, read_at: Date.now() })),
    }));
    pushToast(`已标记 ${res.marked} 条动态已读`, "success");
  }, [client, pushToast]);

  const archiveFeedItem = useCallback(
    async (id: string, archived: boolean) => {
      if (!client) return;
      const res = await client.api.archiveFeedItem(id, archived);
      setData((prev) => ({
        ...prev,
        unreadFeedCount: res.unread_count,
        feedItems: prev.feedItems.map((f) =>
          f.id === id ? { ...f, archived_at: archived ? Date.now() : null } : f,
        ),
      }));
      pushToast(archived ? "已归档" : "已恢复显示", "success");
    },
    [client, pushToast],
  );

  const refreshLibrary = useCallback(
    async (q?: string, kind: "all" | "image" | "mixed" | "text" = "all") => {
      if (!client) return;
      const res = await client.api.getLibrary({ q, kind });
      setData((prev) => ({ ...prev, libraryItems: res.items }));
    },
    [client],
  );

  const refreshStickers = useCallback(
    async (opts?: { q?: string; sort?: "recent" | "popular" | "newest" }) => {
      if (!client) return;
      const res = await client.api.getStickers(opts);
      setData((prev) => ({ ...prev, stickers: res.stickers }));
    },
    [client],
  );

  const refreshDevices = useCallback(async () => {
    if (!client) return;
    const res = await client.api.getDevices();
    setData((prev) => ({ ...prev, devices: res.devices }));
  }, [client]);

  const revokeDevice = useCallback(
    async (deviceId: string) => {
      if (!client) return;
      await client.api.revokeDevice(deviceId);
      setData((prev) => ({ ...prev, devices: prev.devices.filter((d) => d.device_id !== deviceId) }));
      pushToast("已移除设备", "success");
    },
    [client, pushToast],
  );

  const clearCache = useCallback(async () => {
    await clearAllAppCache();
    pushToast("已清理本地缓存", "success");
  }, [pushToast]);

  const value = useMemo<AppContextValue>(
    () => ({
      pairing,
      completePairing,
      unpairLocal,
      client,
      connState,
      connError,
      companionName,
      companionAvatarMediaId,
      presence,
      messages: data.messages,
      hasMoreMessages,
      loadingMore,
      loadOlderMessages,
      activeTurn,
      sendMessage,
      stopActiveTurn,
      activeTasks: data.activeTasks,
      pendingConfirmations: data.pendingConfirmations,
      respondConfirmation,
      abortTask,
      feedItems: data.feedItems,
      unreadFeedCount: data.unreadFeedCount,
      refreshFeed,
      markFeedRead,
      markAllFeedRead,
      archiveFeedItem,
      libraryItems: data.libraryItems,
      refreshLibrary,
      stickers: data.stickers,
      refreshStickers,
      devices: data.devices,
      refreshDevices,
      revokeDevice,
      clearCache,
    }),
    [
      pairing,
      completePairing,
      unpairLocal,
      client,
      connState,
      connError,
      companionName,
      companionAvatarMediaId,
      presence,
      data,
      hasMoreMessages,
      loadingMore,
      loadOlderMessages,
      activeTurn,
      sendMessage,
      stopActiveTurn,
      respondConfirmation,
      abortTask,
      refreshFeed,
      markFeedRead,
      markAllFeedRead,
      archiveFeedItem,
      refreshLibrary,
      refreshStickers,
      refreshDevices,
      revokeDevice,
      clearCache,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useHatoApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useHatoApp must be used inside AppProvider");
  return ctx;
}

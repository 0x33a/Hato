import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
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
  ServerWsFrame,
} from "@hato/protocol";
import { appDb, bulkPersistSnapshot, persistDurableEvent } from "../lib/db.js";
import { consumeStreamDelta, createStreamSplitState } from "../lib/stream-splitter.js";
import { useConnection } from "./ConnectionContext.js";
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

export interface AppDataContextValue {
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
}

const AppDataContext = createContext<AppDataContextValue | null>(null);
(import.meta as { hot?: { decline: () => void } }).hot?.decline();

export function AppDataProvider({ children }: { children: React.ReactNode }) {
  const { activeView, pushToast } = useHatoUi();
  const { bridge, companionName, pairing, api, sendFrame, subscribeFrames } = useConnection();
  const activeViewRef = useRef(activeView);
  const companionNameRef = useRef(companionName);
  activeViewRef.current = activeView;
  companionNameRef.current = companionName;

  const [data, setData] = useState<AppSyncData>(EMPTY_DATA);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [nextBeforeId, setNextBeforeId] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [activeTurn, setActiveTurn] = useState<ActiveTurnSnapshot | null>(null);
  const pendingHydrateRef = useRef(false);

  // Reset in-memory state when pairing is cleared.
  useEffect(() => {
    if (!pairing) {
      setData(EMPTY_DATA);
      setHasMoreMessages(false);
      setNextBeforeId(null);
      setActiveTurn(null);
    }
  }, [pairing]);

  // Hydrate initial local cache from Dexie.
  useEffect(() => {
    void (async () => {
      try {
        const [messages, feedItems, libraryItems, stickers] = await Promise.all([
          appDb.messages.orderBy("created_at").toArray(),
          appDb.feed.orderBy("created_at").reverse().toArray(),
          appDb.library.orderBy("updated_at").reverse().toArray(),
          appDb.stickers.toArray(),
        ]);
        if (messages.length || feedItems.length || libraryItems.length || stickers.length) {
          setData((prev) => ({
            ...prev,
            messages,
            feedItems,
            unreadFeedCount: feedItems.filter((f) => !f.read_at && !f.archived_at).length,
            libraryItems,
            stickers,
          }));
        }
      } catch (err) {
        console.warn("[hato-app] Dexie hydrate failed", err);
      }
    })();
  }, []);

  const runApiAction = useCallback(
    async <T,>(fallbackMsg: string, fn: (a: NonNullable<typeof api>) => Promise<T>): Promise<T | undefined> => {
      if (!api) return undefined;
      try {
        return await fn(api);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : fallbackMsg, "danger");
        return undefined;
      }
    },
    [api, pushToast],
  );

  const hydrateFromServer = useCallback(
    async (a: NonNullable<typeof api>) => {
      try {
        const [timeline, tasks, feed, lib, stk, devs] = await Promise.all([
          a.getTimeline({ limit: 40 }),
          a.getActiveTasks(),
          a.getFeed({ filter: "all", limit: 40 }),
          a.getLibrary({ kind: "all" }),
          a.getStickers({ sort: "recent" }),
          a.getDevices(),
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
        bulkPersistSnapshot({
          messages: timeline.messages,
          feedItems: feed.items,
          libraryItems: lib.items,
          stickers: stk.stickers,
          currentSeq: timeline.current_seq,
        });
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "同步数据失败", "danger");
      }
    },
    [pushToast],
  );

  // Subscribe to WS frames from ConnectionProvider.
  useEffect(() => {
    let splitState = createStreamSplitState();
    const handleFrame = (frame: ServerWsFrame) => {
      if (frame.type === "auth.welcome") {
        setActiveTurn(frame.active_turn);
        setData((prev) => ({
          ...prev,
          activeTasks: frame.active_tasks,
          pendingConfirmations: frame.pending_confirmations,
          unreadFeedCount: frame.unread_feed_count,
        }));
        if (frame.sync_mode === "reset_required" || frame.sync_mode === "live") {
          if (api) {
            pendingHydrateRef.current = false;
            void hydrateFromServer(api);
          } else {
            pendingHydrateRef.current = true;
          }
        }
        return;
      }
      if (frame.type === "sync.batch") {
        for (const ev of frame.events) persistDurableEvent(ev);
        setData((prev) => frame.events.reduce(applyDurableEventToData, prev));
        return;
      }
      if (frame.type === "turn.started") {
        splitState = createStreamSplitState();
        setActiveTurn((prev) => applyEphemeralTurnFrame(prev, frame));
        return;
      }
      if (frame.type === "turn.status" || frame.type === "turn.bubble_commit") {
        setActiveTurn((prev) => applyEphemeralTurnFrame(prev, frame));
        return;
      }
      if (frame.type === "turn.delta") {
        const consumed = consumeStreamDelta(splitState, frame.delta);
        splitState = consumed.state;
        setActiveTurn((prev) =>
          applyEphemeralTurnFrame(prev, frame, {
            committedBubbles: consumed.state.committedBubbles,
            visibleBubble: consumed.visibleBubble,
          }),
        );
        return;
      }
      if (frame.type === "turn.finished" || frame.type === "turn.aborted") {
        splitState = createStreamSplitState();
        setActiveTurn((prev) => applyEphemeralTurnFrame(prev, frame));
        return;
      }
      if (frame.type === "turn.error") {
        splitState = createStreamSplitState();
        setActiveTurn((prev) => applyEphemeralTurnFrame(prev, frame));
        pushToast(frame.message || "回复失败", "danger");
        return;
      }
      if (frame.type === "chat.ack" && !frame.accepted && frame.error) {
        pushToast(frame.error.message || "发送失败", "danger");
        return;
      }
      if (frame.type === "ws.error") {
        pushToast(frame.message || "操作失败", "danger");
        return;
      }
      if ("seq" in frame && "ts" in frame) {
        persistDurableEvent(frame);
        setData((prev) => applyDurableEventToData(prev, frame));
        const shouldNotify =
          typeof document !== "undefined" &&
          (document.visibilityState !== "visible" ||
            !document.hasFocus() ||
            activeViewRef.current !== "chat");
        if (shouldNotify) {
          if (frame.type === "message.created" && frame.message.role === "assistant") {
            const preview = frame.message.bubbles.join(" ").trim().slice(0, 120);
            void bridge.system
              .notify({
                title: companionNameRef.current || "Hato",
                body: preview || "发来一条新消息",
              })
              .catch(() => undefined);
          } else if (frame.type === "confirm.required") {
            void bridge.system
              .notify({
                title: "需要确认操作",
                body: frame.confirm.title || frame.confirm.prompt_text.slice(0, 120),
              })
              .catch(() => undefined);
          }
        }
      }
    };

    return subscribeFrames(handleFrame);
  }, [api, bridge, hydrateFromServer, pushToast, subscribeFrames]);

  useEffect(() => {
    if (api && pendingHydrateRef.current) {
      pendingHydrateRef.current = false;
      void hydrateFromServer(api);
    }
  }, [api, hydrateFromServer]);

  const loadOlderMessages = useCallback(async () => {
    if (!api || !hasMoreMessages || !nextBeforeId || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api.getTimeline({ beforeId: nextBeforeId, limit: 40 });
      setData((prev) => {
        const seen = new Set(prev.messages.map((m) => m.id));
        return { ...prev, messages: [...page.messages.filter((m) => !seen.has(m.id)), ...prev.messages] };
      });
      setHasMoreMessages(page.has_more);
      setNextBeforeId(page.next_before_id);
      void appDb.messages
        .bulkPut(page.messages)
        .catch((err) => console.warn("[hato-app] Dexie bulkPut(older) failed", err));
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "加载历史消息失败", "danger");
    } finally {
      setLoadingMore(false);
    }
  }, [api, hasMoreMessages, nextBeforeId, loadingMore, pushToast]);

  const sendMessage = useCallback(
    async (opts: {
      text?: string;
      media?: AppMediaRef[];
      stickerId?: string;
      replyTo?: { msg_id: string; preview: string } | null;
    }) => {
      if (!api) return false;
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

      const sentViaWs = sendFrame({
        type: "chat.send",
        client_msg_id: clientMsgId,
        thread_id: "main",
        ...(text ? { text } : {}),
        ...(mediaIds.length ? { media_ids: mediaIds } : {}),
        ...(stickerId ? { sticker_id: stickerId } : {}),
        ...(opts.replyTo ? { reply_to_msg_id: opts.replyTo.msg_id } : {}),
      });

      if (!sentViaWs) {
        const res = await runApiAction("发送失败", (a) =>
          a.sendMessageHttp({
            client_msg_id: clientMsgId,
            thread_id: "main",
            ...(text ? { text } : {}),
            ...(mediaIds.length ? { media_ids: mediaIds } : {}),
            ...(stickerId ? { sticker_id: stickerId } : {}),
            ...(opts.replyTo ? { reply_to_msg_id: opts.replyTo.msg_id } : {}),
          }),
        );
        if (!res) return false;
        setData((prev) => ({ ...prev, messages: upsertMessage(prev.messages, res.message) }));
      }
      return true;
    },
    [api, sendFrame, runApiAction],
  );

  const stopActiveTurn = useCallback(() => {
    if (!api || !activeTurn) return;
    if (!sendFrame({ type: "chat.stop", turn_id: activeTurn.turn_id })) {
      void runApiAction("停止回复失败", (a) => a.stopTurnHttp(activeTurn.turn_id));
    }
  }, [api, activeTurn, sendFrame, runApiAction]);

  const respondConfirmation = useCallback(
    async (ticketId: string, approved: boolean, token: string) => {
      const res = await runApiAction("审批操作失败", (a) =>
        a.respondConfirmation(ticketId, approved, token),
      );
      if (!res) return;
      setData((prev) => ({
        ...prev,
        pendingConfirmations: prev.pendingConfirmations.filter((c) => c.ticket_id !== ticketId),
      }));
      pushToast(res.message || (approved ? "已允许执行" : "已拒绝"), res.ok ? "success" : "danger");
    },
    [runApiAction, pushToast],
  );

  const abortTask = useCallback(
    async (ticketId: string) => {
      const res = await runApiAction("中止任务失败", (a) => a.abortTask(ticketId));
      if (res) pushToast(res.message || "已发送中止请求", "info");
    },
    [runApiAction, pushToast],
  );

  const refreshFeed = useCallback(
    async (filter: "all" | "unread" | "archived" = "all") => {
      const res = await runApiAction("加载动态失败", (a) => a.getFeed({ filter }));
      if (res) setData((prev) => ({ ...prev, feedItems: res.items, unreadFeedCount: res.unread_count }));
    },
    [runApiAction],
  );

  const markFeedRead = useCallback(
    async (id: string) => {
      const res = await runApiAction("标记已读失败", (a) => a.markFeedRead(id));
      if (!res) return;
      setData((prev) => ({
        ...prev,
        unreadFeedCount: res.unread_count,
        feedItems: prev.feedItems.map((f) => (f.id === id && !f.read_at ? { ...f, read_at: Date.now() } : f)),
      }));
    },
    [runApiAction],
  );

  const markAllFeedRead = useCallback(async () => {
    const res = await runApiAction("全部已读失败", (a) => a.markAllFeedRead());
    if (!res) return;
    setData((prev) => ({
      ...prev,
      unreadFeedCount: res.unread_count,
      feedItems: prev.feedItems.map((f) => (f.read_at ? f : { ...f, read_at: Date.now() })),
    }));
    pushToast(`已标记 ${res.marked} 条动态已读`, "success");
  }, [runApiAction, pushToast]);

  const archiveFeedItem = useCallback(
    async (id: string, archived: boolean) => {
      const res = await runApiAction(archived ? "归档失败" : "恢复失败", (a) =>
        a.archiveFeedItem(id, archived),
      );
      if (!res) return;
      setData((prev) => ({
        ...prev,
        unreadFeedCount: res.unread_count,
        feedItems: prev.feedItems.map((f) =>
          f.id === id ? { ...f, archived_at: archived ? Date.now() : null } : f,
        ),
      }));
      pushToast(archived ? "已归档" : "已恢复显示", "success");
    },
    [runApiAction, pushToast],
  );

  const refreshLibrary = useCallback(
    async (q?: string, kind: "all" | "image" | "mixed" | "text" = "all") => {
      const res = await runApiAction("加载收藏失败", (a) => a.getLibrary({ q, kind }));
      if (res) setData((prev) => ({ ...prev, libraryItems: res.items }));
    },
    [runApiAction],
  );

  const refreshStickers = useCallback(
    async (opts?: { q?: string; sort?: "recent" | "popular" | "newest" }) => {
      const res = await runApiAction("加载表情包失败", (a) => a.getStickers(opts));
      if (res) setData((prev) => ({ ...prev, stickers: res.stickers }));
    },
    [runApiAction],
  );

  const refreshDevices = useCallback(async () => {
    const res = await runApiAction("加载设备列表失败", (a) => a.getDevices());
    if (res) setData((prev) => ({ ...prev, devices: res.devices }));
  }, [runApiAction]);

  const revokeDevice = useCallback(
    async (deviceId: string) => {
      const res = await runApiAction("移除设备失败", (a) => a.revokeDevice(deviceId));
      if (!res) return;
      setData((prev) => ({ ...prev, devices: prev.devices.filter((d) => d.device_id !== deviceId) }));
      pushToast("已移除设备", "success");
    },
    [runApiAction, pushToast],
  );

  const value = useMemo<AppDataContextValue>(
    () => ({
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
    }),
    [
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
    ],
  );

  return <AppDataContext.Provider value={value}>{children}</AppDataContext.Provider>;
}

export function useAppData(): AppDataContextValue {
  const ctx = useContext(AppDataContext);
  if (!ctx) throw new Error("useAppData must be used inside AppDataProvider");
  return ctx;
}

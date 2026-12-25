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
  AppChannel,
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

export type AppView = "chat" | "library" | "feed" | "settings";
export type ThemePref = "dark" | "light" | "system";
export type PanelTab = "activity" | "approvals" | "library" | "security";

export interface ToastItem {
  id: string;
  title: string;
  tone: "info" | "success" | "danger";
}

interface AppContextValue {
  pairing: StoredPairingRecord | null;
  completePairing: (rec: StoredPairingRecord) => void;
  unpairLocal: () => Promise<void>;

  client: HatoAppClient | null;
  connState: ConnectionState;
  connError: string | null;

  theme: ThemePref;
  setTheme: (next: ThemePref) => void;

  activeView: AppView;
  setActiveView: (v: AppView) => void;
  panelOpen: boolean;
  setPanelOpen: (open: boolean) => void;
  panelTab: PanelTab;
  setPanelTab: (tab: PanelTab) => void;
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;
  lightboxMedia: AppMediaRef | null;
  setLightboxMedia: (m: AppMediaRef | null) => void;

  companionName: string;
  companionAvatarMediaId: string | null;
  presence: PresenceStatus;

  messages: AppMessage[];
  hasMoreMessages: boolean;
  loadingMore: boolean;
  loadOlderMessages: () => Promise<void>;
  channelFilter: AppChannel | "all";
  setChannelFilter: (f: AppChannel | "all") => void;

  activeTurn: ActiveTurnSnapshot | null;
  draft: string;
  setDraft: (d: string) => void;
  replyTo: { msg_id: string; preview: string } | null;
  setReplyTo: (r: { msg_id: string; preview: string } | null) => void;
  pendingMedia: AppMediaRef[];
  addPendingMedia: (m: AppMediaRef) => void;
  removePendingMedia: (mediaId: string) => void;
  sendMessage: (opts?: { text?: string; stickerId?: string }) => Promise<void>;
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
  selectedLibraryId: string | null;
  setSelectedLibraryId: (id: string | null) => void;

  stickers: AppStickerItem[];
  refreshStickers: (opts?: { q?: string; sort?: "recent" | "popular" | "newest" }) => Promise<void>;

  devices: AppDeviceSummary[];
  refreshDevices: () => Promise<void>;
  revokeDevice: (deviceId: string) => Promise<void>;

  clearCache: () => Promise<void>;
  toasts: ToastItem[];
  pushToast: (title: string, tone?: ToastItem["tone"]) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

function readInitialPanelOpen(): boolean {
  try {
    if (window.innerWidth <= 1024) return false;
    const saved = localStorage.getItem("hato.app.panelOpen");
    if (saved === "0") return false;
    if (saved === "1") return true;
  } catch {
    // Ignore.
  }
  return window.innerWidth > 1024;
}

function readInitialTheme(): ThemePref {
  try {
    const saved = localStorage.getItem("hato.app.theme");
    if (saved === "dark" || saved === "light" || saved === "system") return saved;
  } catch {
    // Ignore.
  }
  return "dark";
}

function upsertMessage(list: AppMessage[], incoming: AppMessage): AppMessage[] {
  const idx = list.findIndex(
    (m) =>
      m.id === incoming.id ||
      (incoming.client_msg_id && m.client_msg_id === incoming.client_msg_id),
  );
  if (idx >= 0) {
    const next = [...list];
    next[idx] = { ...next[idx], ...incoming };
    return next;
  }
  return [...list, incoming].sort((a, b) => a.created_at - b.created_at);
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [pairing, setPairing] = useState<StoredPairingRecord | null>(() => loadStoredPairing());
  const [client, setClient] = useState<HatoAppClient | null>(null);
  const [connState, setConnState] = useState<ConnectionState>("disconnected");
  const [connError, setConnError] = useState<string | null>(null);

  const [theme, setThemeState] = useState<ThemePref>(readInitialTheme);
  const [activeView, setActiveView] = useState<AppView>("chat");
  const [panelOpen, setPanelOpenState] = useState<boolean>(readInitialPanelOpen);
  const [panelTab, setPanelTab] = useState<PanelTab>("activity");
  const [searchOpen, setSearchOpen] = useState(false);
  const [lightboxMedia, setLightboxMedia] = useState<AppMediaRef | null>(null);

  const [companionName, setCompanionName] = useState("小鸠");
  const [companionAvatarMediaId, setCompanionAvatarMediaId] = useState<string | null>(null);
  const [presence, setPresence] = useState<PresenceStatus>("online");

  const [messages, setMessages] = useState<AppMessage[]>([]);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [nextBeforeId, setNextBeforeId] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [channelFilter, setChannelFilter] = useState<AppChannel | "all">("all");

  const [activeTurn, setActiveTurn] = useState<ActiveTurnSnapshot | null>(null);
  const splitStateRef = useRef<StreamSplitState>(createStreamSplitState());

  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<{ msg_id: string; preview: string } | null>(null);
  const [pendingMedia, setPendingMedia] = useState<AppMediaRef[]>([]);

  const [activeTasks, setActiveTasks] = useState<AppTaskCard[]>([]);
  const [pendingConfirmations, setPendingConfirmations] = useState<AppConfirmCard[]>([]);
  const [feedItems, setFeedItems] = useState<AppFeedItem[]>([]);
  const [unreadFeedCount, setUnreadFeedCount] = useState(0);
  const [libraryItems, setLibraryItems] = useState<AppLibraryItem[]>([]);
  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(null);
  const [stickers, setStickers] = useState<AppStickerItem[]>([]);
  const [devices, setDevices] = useState<AppDeviceSummary[]>([]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const pushToast = useCallback((title: string, tone: ToastItem["tone"] = "info") => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-2), { id, title, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, tone === "danger" ? 4500 : 2600);
  }, []);

  const setTheme = useCallback((next: ThemePref) => {
    setThemeState(next);
    try {
      localStorage.setItem("hato.app.theme", next);
    } catch {
      // Ignore.
    }
    const resolved =
      next === "system"
        ? window.matchMedia("(prefers-color-scheme: light)").matches
          ? "light"
          : "dark"
        : next;
    document.documentElement.setAttribute("data-theme", resolved);
  }, []);

  const setPanelOpen = useCallback((open: boolean) => {
    setPanelOpenState(open);
    try {
      if (window.innerWidth > 1024) {
        localStorage.setItem("hato.app.panelOpen", open ? "1" : "0");
      }
    } catch {
      // Ignore.
    }
  }, []);

  // Hydrate cached data from Dexie on mount
  useEffect(() => {
    void (async () => {
      try {
        const [msgs, feeds, libs, stks] = await Promise.all([
          appDb.messages.orderBy("created_at").toArray(),
          appDb.feed.orderBy("created_at").reverse().toArray(),
          appDb.library.orderBy("updated_at").reverse().toArray(),
          appDb.stickers.toArray(),
        ]);
        if (msgs.length) setMessages(msgs);
        if (feeds.length) setFeedItems(feeds);
        if (libs.length) setLibraryItems(libs);
        if (stks.length) setStickers(stks);
      } catch {
        // Ignore IDB errors in restricted contexts.
      }
    })();
  }, []);

  // Global keyboard shortcuts (Cmd/Ctrl+K, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if (e.key === "Escape") {
        if (lightboxMedia) setLightboxMedia(null);
        else if (searchOpen) setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxMedia, searchOpen]);

  const applyDurableEvent = useCallback((ev: ServerDurableEvent) => {
    switch (ev.type) {
      case "message.created":
      case "message.updated":
        setMessages((prev) => upsertMessage(prev, ev.message));
        void appDb.messages.put(ev.message).catch(() => undefined);
        break;
      case "task.card.upsert":
        setActiveTasks((prev) => {
          const idx = prev.findIndex((t) => t.ticket_id === ev.task.ticket_id);
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = ev.task;
            return next;
          }
          return [ev.task, ...prev];
        });
        break;
      case "confirm.required":
        setPendingConfirmations((prev) => {
          const filtered = prev.filter((c) => c.ticket_id !== ev.confirm.ticket_id);
          return [ev.confirm, ...filtered];
        });
        break;
      case "confirm.resolved":
        setPendingConfirmations((prev) => prev.filter((c) => c.ticket_id !== ev.ticket_id));
        break;
      case "feed.item.created":
      case "feed.item.updated":
        setFeedItems((prev) => {
          const filtered = prev.filter((f) => f.id !== ev.item.id);
          return [ev.item, ...filtered].sort((a, b) => b.created_at - a.created_at);
        });
        setUnreadFeedCount(ev.unread_count);
        void appDb.feed.put(ev.item).catch(() => undefined);
        break;
      case "library.item.upserted":
        setLibraryItems((prev) => {
          const filtered = prev.filter((x) => x.id !== ev.item.id);
          return [ev.item, ...filtered].sort((a, b) => b.updated_at - a.updated_at);
        });
        void appDb.library.put(ev.item).catch(() => undefined);
        break;
      case "library.item.deleted":
        setLibraryItems((prev) => prev.filter((x) => x.id !== ev.id));
        void appDb.library.delete(ev.id).catch(() => undefined);
        break;
      case "sticker.upserted":
        setStickers((prev) => [ev.sticker, ...prev.filter((s) => s.id !== ev.sticker.id)]);
        void appDb.stickers.put(ev.sticker).catch(() => undefined);
        break;
      case "sticker.deleted":
        setStickers((prev) => prev.filter((s) => s.id !== ev.id));
        void appDb.stickers.delete(ev.id).catch(() => undefined);
        break;
      case "device.revoked":
        setDevices((prev) => prev.filter((d) => d.device_id !== ev.device_id));
        break;
    }
  }, []);

  const hydrateFromServer = useCallback(
    async (c: HatoAppClient) => {
      try {
        const [timeline, tasks, feed, lib, stk, devs] = await Promise.all([
          c.getTimeline({ limit: 40 }),
          c.getActiveTasks(),
          c.getFeed({ filter: "all", limit: 40 }),
          c.getLibrary({ kind: "all" }),
          c.getStickers({ sort: "recent" }),
          c.getDevices(),
        ]);
        setMessages(timeline.messages);
        setHasMoreMessages(timeline.has_more);
        setNextBeforeId(timeline.next_before_id);
        void setLastAckSeq(timeline.current_seq).catch(() => undefined);
        void appDb.messages.bulkPut(timeline.messages).catch(() => undefined);

        setActiveTasks(tasks.active_tasks);
        setPendingConfirmations(tasks.pending_confirmations);

        setFeedItems(feed.items);
        setUnreadFeedCount(feed.unread_count);
        void appDb.feed.bulkPut(feed.items).catch(() => undefined);

        setLibraryItems(lib.items);
        void appDb.library.bulkPut(lib.items).catch(() => undefined);

        setStickers(stk.stickers);
        void appDb.stickers.bulkPut(stk.stickers).catch(() => undefined);

        setDevices(devs.devices);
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
        setActiveTasks(frame.active_tasks);
        setPendingConfirmations(frame.pending_confirmations);
        setUnreadFeedCount(frame.unread_feed_count);
        if (frame.sync_mode === "reset_required" || frame.sync_mode === "live") {
          void hydrateFromServer(c);
        }
        return;
      }
      if (frame.type === "sync.batch") {
        for (const ev of frame.events) applyDurableEvent(ev);
        return;
      }
      if (frame.type === "presence.state") {
        setPresence(frame.status);
        return;
      }
      if (frame.type === "turn.started") {
        splitStateRef.current = createStreamSplitState();
        setActiveTurn({
          turn_id: frame.turn_id,
          thread_id: frame.thread_id,
          origin_channel: frame.origin_channel,
          trigger_msg_id: frame.trigger_msg_id,
          phase: "thinking",
          label: "正在思考",
          committed_bubbles: [],
          streaming_bubble: "",
        });
        return;
      }
      if (frame.type === "turn.status") {
        setActiveTurn((prev) =>
          prev && prev.turn_id === frame.turn_id
            ? { ...prev, phase: frame.phase, label: frame.label }
            : prev,
        );
        return;
      }
      if (frame.type === "turn.delta") {
        const res = consumeStreamDelta(splitStateRef.current, frame.delta);
        splitStateRef.current = res.state;
        setActiveTurn((prev) =>
          prev && prev.turn_id === frame.turn_id
            ? {
                ...prev,
                phase: "replying",
                label: "正在回复",
                committed_bubbles: res.state.committedBubbles,
                streaming_bubble: res.visibleBubble,
              }
            : prev,
        );
        return;
      }
      if (frame.type === "turn.bubble_commit") {
        setActiveTurn((prev) => {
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
        });
        return;
      }
      if (frame.type === "turn.finished" || frame.type === "turn.aborted") {
        flushStream(splitStateRef.current);
        splitStateRef.current = createStreamSplitState();
        setActiveTurn(null);
        return;
      }
      if (frame.type === "turn.error") {
        splitStateRef.current = createStreamSplitState();
        setActiveTurn(null);
        pushToast(frame.message, "danger");
        return;
      }
      if (frame.type === "chat.ack" && !frame.accepted && frame.error) {
        pushToast(frame.error.message, "danger");
        return;
      }
      if ("seq" in frame) {
        applyDurableEvent(frame as ServerDurableEvent);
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

    return () => {
      c.dispose();
    };
  }, [pairing, applyDurableEvent, hydrateFromServer, pushToast]);

  // Report view focus to server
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
    setMessages([]);
    setFeedItems([]);
    setLibraryItems([]);
    setStickers([]);
    setActiveTasks([]);
    setPendingConfirmations([]);
    setDevices([]);
  }, [client]);

  const loadOlderMessages = useCallback(async () => {
    if (!client || !hasMoreMessages || !nextBeforeId || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await client.getTimeline({ beforeId: nextBeforeId, limit: 40 });
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const older = page.messages.filter((m) => !seen.has(m.id));
        return [...older, ...prev];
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
    async (opts?: { text?: string; stickerId?: string }) => {
      if (!client) return;
      const text = (opts?.text ?? draft).trim();
      const stickerId = opts?.stickerId;
      const mediaIds = stickerId ? [] : pendingMedia.map((m) => m.media_id);
      if (!text && mediaIds.length === 0 && !stickerId) return;

      const clientMsgId = `c_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const optimistic: AppMessage = {
        id: clientMsgId,
        client_msg_id: clientMsgId,
        thread_id: "main",
        role: "user",
        origin_channel: "app",
        bubbles: text ? [text] : [],
        attachments: stickerId ? [] : [...pendingMedia],
        ...(replyTo ? { reply_to: replyTo } : {}),
        created_at: Date.now(),
      };
      setMessages((prev) => upsertMessage(prev, optimistic));
      if (!opts?.text) setDraft("");
      if (!stickerId) setPendingMedia([]);
      const prevReply = replyTo;
      setReplyTo(null);

      const sentViaWs = client.sendFrame({
        type: "chat.send",
        client_msg_id: clientMsgId,
        thread_id: "main",
        ...(text ? { text } : {}),
        ...(mediaIds.length ? { media_ids: mediaIds } : {}),
        ...(stickerId ? { sticker_id: stickerId } : {}),
        ...(prevReply ? { reply_to_msg_id: prevReply.msg_id } : {}),
      });

      if (!sentViaWs) {
        try {
          const res = await client.sendMessageHttp({
            client_msg_id: clientMsgId,
            thread_id: "main",
            ...(text ? { text } : {}),
            ...(mediaIds.length ? { media_ids: mediaIds } : {}),
            ...(stickerId ? { sticker_id: stickerId } : {}),
            ...(prevReply ? { reply_to_msg_id: prevReply.msg_id } : {}),
          });
          setMessages((prev) => upsertMessage(prev, res.message));
        } catch (err) {
          pushToast(err instanceof Error ? err.message : "发送失败", "danger");
        }
      }
    },
    [client, draft, pendingMedia, replyTo, pushToast],
  );

  const stopActiveTurn = useCallback(() => {
    if (!client || !activeTurn) return;
    if (!client.sendFrame({ type: "chat.stop", turn_id: activeTurn.turn_id })) {
      void client.stopTurnHttp(activeTurn.turn_id).catch(() => undefined);
    }
  }, [client, activeTurn]);

  const respondConfirmation = useCallback(
    async (ticketId: string, approved: boolean, token: string) => {
      if (!client) return;
      try {
        const res = await client.respondConfirmation(ticketId, approved, token);
        setPendingConfirmations((prev) => prev.filter((c) => c.ticket_id !== ticketId));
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
        const res = await client.abortTask(ticketId);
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
      const res = await client.getFeed({ filter });
      setFeedItems(res.items);
      setUnreadFeedCount(res.unread_count);
    },
    [client],
  );

  const markFeedRead = useCallback(
    async (id: string) => {
      if (!client) return;
      const res = await client.markFeedRead(id);
      setUnreadFeedCount(res.unread_count);
      setFeedItems((prev) =>
        prev.map((f) => (f.id === id && !f.read_at ? { ...f, read_at: Date.now() } : f)),
      );
    },
    [client],
  );

  const markAllFeedRead = useCallback(async () => {
    if (!client) return;
    const res = await client.markAllFeedRead();
    setUnreadFeedCount(res.unread_count);
    setFeedItems((prev) => prev.map((f) => (f.read_at ? f : { ...f, read_at: Date.now() })));
    pushToast(`已标记 ${res.marked} 条动态已读`, "success");
  }, [client, pushToast]);

  const archiveFeedItem = useCallback(
    async (id: string, archived: boolean) => {
      if (!client) return;
      const res = await client.archiveFeedItem(id, archived);
      setUnreadFeedCount(res.unread_count);
      setFeedItems((prev) =>
        prev.map((f) =>
          f.id === id ? { ...f, archived_at: archived ? Date.now() : null } : f,
        ),
      );
      pushToast(archived ? "已归档" : "已恢复显示", "success");
    },
    [client, pushToast],
  );

  const refreshLibrary = useCallback(
    async (q?: string, kind: "all" | "image" | "mixed" | "text" = "all") => {
      if (!client) return;
      const res = await client.getLibrary({ q, kind });
      setLibraryItems(res.items);
    },
    [client],
  );

  const refreshStickers = useCallback(
    async (opts?: { q?: string; sort?: "recent" | "popular" | "newest" }) => {
      if (!client) return;
      const res = await client.getStickers(opts);
      setStickers(res.stickers);
    },
    [client],
  );

  const refreshDevices = useCallback(async () => {
    if (!client) return;
    const res = await client.getDevices();
    setDevices(res.devices);
  }, [client]);

  const revokeDevice = useCallback(
    async (deviceId: string) => {
      if (!client) return;
      await client.revokeDevice(deviceId);
      setDevices((prev) => prev.filter((d) => d.device_id !== deviceId));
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
      theme,
      setTheme,
      activeView,
      setActiveView,
      panelOpen,
      setPanelOpen,
      panelTab,
      setPanelTab,
      searchOpen,
      setSearchOpen,
      lightboxMedia,
      setLightboxMedia,
      companionName,
      companionAvatarMediaId,
      presence,
      messages,
      hasMoreMessages,
      loadingMore,
      loadOlderMessages,
      channelFilter,
      setChannelFilter,
      activeTurn,
      draft,
      setDraft,
      replyTo,
      setReplyTo,
      pendingMedia,
      addPendingMedia: (m) => setPendingMedia((prev) => [...prev, m]),
      removePendingMedia: (mediaId) =>
        setPendingMedia((prev) => prev.filter((m) => m.media_id !== mediaId)),
      sendMessage,
      stopActiveTurn,
      activeTasks,
      pendingConfirmations,
      respondConfirmation,
      abortTask,
      feedItems,
      unreadFeedCount,
      refreshFeed,
      markFeedRead,
      markAllFeedRead,
      archiveFeedItem,
      libraryItems,
      refreshLibrary,
      selectedLibraryId,
      setSelectedLibraryId,
      stickers,
      refreshStickers,
      devices,
      refreshDevices,
      revokeDevice,
      clearCache,
      toasts,
      pushToast,
    }),
    [
      pairing,
      completePairing,
      unpairLocal,
      client,
      connState,
      connError,
      theme,
      setTheme,
      activeView,
      panelOpen,
      setPanelOpen,
      panelTab,
      searchOpen,
      lightboxMedia,
      companionName,
      companionAvatarMediaId,
      presence,
      messages,
      hasMoreMessages,
      loadingMore,
      loadOlderMessages,
      channelFilter,
      activeTurn,
      draft,
      replyTo,
      pendingMedia,
      sendMessage,
      stopActiveTurn,
      activeTasks,
      pendingConfirmations,
      respondConfirmation,
      abortTask,
      feedItems,
      unreadFeedCount,
      refreshFeed,
      markFeedRead,
      markAllFeedRead,
      archiveFeedItem,
      libraryItems,
      refreshLibrary,
      selectedLibraryId,
      stickers,
      refreshStickers,
      devices,
      refreshDevices,
      revokeDevice,
      clearCache,
      toasts,
      pushToast,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useHatoApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useHatoApp must be used inside AppProvider");
  return ctx;
}

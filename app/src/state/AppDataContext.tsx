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
  ServerDurableEvent,
  ServerWsFrame,
} from "@hato/protocol";
import {
  appDb,
  bulkPersistSnapshot,
  loadPendingOutbox,
  persistDurableEventsWithCursor,
  savePendingOutbox,
  type PendingOutboxEntry,
} from "../lib/db.js";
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
  archiveFeedItem: (id: string, archived: boolean) => Promise<boolean>;

  libraryItems: AppLibraryItem[];
  refreshLibrary: (q?: string, kind?: "all" | "image" | "mixed" | "text") => Promise<void>;

  stickers: AppStickerItem[];
  refreshStickers: (opts?: { q?: string; sort?: "recent" | "popular" | "newest" }) => Promise<void>;

  devices: AppDeviceSummary[];
  refreshDevices: () => Promise<void>;
  revokeDevice: (deviceId: string) => Promise<boolean>;
}

const AppDataContext = createContext<AppDataContextValue | null>(null);
(import.meta as { hot?: { decline: () => void } }).hot?.decline();

function outboxEntryToMessage(entry: PendingOutboxEntry): AppMessage {
  return {
    id: entry.client_msg_id,
    client_msg_id: entry.client_msg_id,
    thread_id: entry.thread_id,
    role: "user",
    origin_channel: "app",
    bubbles: entry.text ? [entry.text] : [],
    attachments: entry.media ? [...entry.media] : [],
    ...(entry.reply_to ? { reply_to: entry.reply_to } : {}),
    created_at: entry.created_at,
  };
}

function mergePendingOutbox(messages: AppMessage[], outbox: readonly PendingOutboxEntry[]): AppMessage[] {
  let next = messages;
  const seen = new Set(messages.map((m) => m.client_msg_id).filter(Boolean));
  for (const entry of outbox) {
    if (!seen.has(entry.client_msg_id)) {
      next = upsertMessage(next, outboxEntryToMessage(entry));
    }
  }
  return next;
}

export function AppDataProvider({ children }: { children: React.ReactNode }) {
  const { activeView, pushToast } = useHatoUi();
  const { bridge, companionName, pairing, api, cacheVersion, sendFrame, sendSyncAck, subscribeFrames } =
    useConnection();
  const activeViewRef = useRef(activeView);
  const companionNameRef = useRef(companionName);
  activeViewRef.current = activeView;
  companionNameRef.current = companionName;

  const [data, setData] = useState<AppSyncData>(EMPTY_DATA);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [nextBeforeId, setNextBeforeId] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [activeTurn, setActiveTurn] = useState<ActiveTurnSnapshot | null>(null);

  const sessionGenRef = useRef(0);
  const pendingHydrateRef = useRef(false);
  const awaitingResetRef = useRef(false);
  const hydratingRef = useRef(false);
  const bufferedEventsRef = useRef<ServerDurableEvent[]>([]);
  const lastWriteFailedRef = useRef(false);
  const persistQueueRef = useRef<Promise<void>>(Promise.resolve());
  const dexieInitPromiseRef = useRef<Promise<void>>(Promise.resolve());
  const serverSyncedRef = useRef(false);
  const outboxRef = useRef<PendingOutboxEntry[]>([]);
  const stickersRef = useRef<AppStickerItem[]>([]);
  stickersRef.current = data.stickers;

  const scopeKey = pairing ? `${pairing.serverId}:${pairing.deviceId}` : null;

  const removeOutboxEntry = useCallback((clientMsgId: string) => {
    const prev = outboxRef.current;
    const next = prev.filter((e) => e.client_msg_id !== clientMsgId);
    if (next.length === prev.length) return;
    outboxRef.current = next;
    void savePendingOutbox(next).catch(() => undefined);
  }, []);

  const replayOutbox = useCallback(() => {
    for (const entry of outboxRef.current) {
      const mediaIds = entry.sticker_id ? [] : (entry.media ?? []).map((m) => m.media_id);
      sendFrame({
        type: "chat.send",
        client_msg_id: entry.client_msg_id,
        thread_id: entry.thread_id,
        ...(entry.text ? { text: entry.text } : {}),
        ...(mediaIds.length ? { media_ids: mediaIds } : {}),
        ...(entry.sticker_id ? { sticker_id: entry.sticker_id } : {}),
        ...(entry.reply_to ? { reply_to_msg_id: entry.reply_to.msg_id } : {}),
      });
    }
  }, [sendFrame]);

  // Reset in-memory state and bump generation whenever active account scope changes.
  useEffect(() => {
    sessionGenRef.current += 1;
    const gen = sessionGenRef.current;
    serverSyncedRef.current = false;
    awaitingResetRef.current = false;
    pendingHydrateRef.current = false;
    hydratingRef.current = false;
    bufferedEventsRef.current = [];
    lastWriteFailedRef.current = false;
    persistQueueRef.current = Promise.resolve();
    outboxRef.current = [];
    setData(EMPTY_DATA);
    setHasMoreMessages(false);
    setNextBeforeId(null);
    setActiveTurn(null);

    if (!scopeKey) {
      return;
    }

    let active = true;
    const initPromise = (async () => {
      try {
        const [messages, feedItems, libraryItems, stickers, outbox] = await Promise.all([
          appDb.messages.orderBy("created_at").toArray(),
          appDb.feed.orderBy("created_at").reverse().toArray(),
          appDb.library.orderBy("updated_at").reverse().toArray(),
          appDb.stickers.toArray(),
          loadPendingOutbox(),
        ]);
        if (!active || gen !== sessionGenRef.current) return;
        outboxRef.current = outbox;
        if (
          !serverSyncedRef.current &&
          (messages.length || feedItems.length || libraryItems.length || stickers.length || outbox.length)
        ) {
          setData((prev) => ({
            ...prev,
            messages: mergePendingOutbox(messages, outbox),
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
    dexieInitPromiseRef.current = initPromise;
    return () => {
      active = false;
    };
  }, [scopeKey]);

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

  const enqueueDurablePersist = useCallback(
    (events: readonly ServerDurableEvent[], cursorSeq: number | undefined, gen: number) => {
      persistQueueRef.current = persistQueueRef.current.then(async () => {
        if (gen !== sessionGenRef.current) return;
        const ok = await persistDurableEventsWithCursor(events, cursorSeq);
        if (gen !== sessionGenRef.current) return;
        if (!ok) {
          lastWriteFailedRef.current = true;
          return;
        }
        if (typeof cursorSeq === "number" && !lastWriteFailedRef.current) {
          sendSyncAck(cursorSeq);
        }
      });
    },
    [sendSyncAck],
  );

  const hydrateFromServer = useCallback(
    async (a: NonNullable<typeof api>, opts?: { replace?: boolean }) => {
      const gen = sessionGenRef.current;
      hydratingRef.current = true;
      try {
        const [timeline, tasks, feed, lib, stk, devs] = await Promise.all([
          a.getTimeline({ limit: 40 }),
          a.getActiveTasks(),
          a.getFeed({ filter: "all", limit: 40 }),
          a.getLibrary({ kind: "all" }),
          a.getStickers({ sort: "recent" }),
          a.getDevices(),
        ]);
        if (gen !== sessionGenRef.current) return;

        const snapshotSeq = timeline.current_seq;
        const replayEvents = bufferedEventsRef.current
          .splice(0)
          .filter((ev) => ev.seq > snapshotSeq)
          .sort((x, y) => x.seq - y.seq);
        const finalSeq =
          replayEvents.length > 0 ? replayEvents[replayEvents.length - 1]!.seq : snapshotSeq;

        for (const ev of replayEvents) {
          if (ev.type === "message.created" && ev.message.client_msg_id) {
            removeOutboxEntry(ev.message.client_msg_id);
          }
        }

        const baseSnapshot: AppSyncData = {
          messages: timeline.messages,
          activeTasks: tasks.active_tasks,
          pendingConfirmations: tasks.pending_confirmations,
          feedItems: feed.items,
          unreadFeedCount: feed.unread_count,
          libraryItems: lib.items,
          stickers: stk.stickers,
          devices: devs.devices,
        };
        const merged = replayEvents.reduce(applyDurableEventToData, baseSnapshot);
        merged.messages = mergePendingOutbox(merged.messages, outboxRef.current);

        serverSyncedRef.current = true;
        setData(merged);
        setHasMoreMessages(timeline.has_more);
        setNextBeforeId(timeline.next_before_id);

        const persisted = await bulkPersistSnapshot(
          {
            messages: timeline.messages,
            feedItems: feed.items,
            libraryItems: lib.items,
            stickers: stk.stickers,
            currentSeq: finalSeq,
          },
          { replace: opts?.replace ?? true, replayEvents },
        );
        if (gen !== sessionGenRef.current) return;

        if (!persisted) {
          lastWriteFailedRef.current = true;
          return;
        }

        awaitingResetRef.current = false;
        lastWriteFailedRef.current = false;

        const lateEvents = bufferedEventsRef.current
          .splice(0)
          .filter((ev) => ev.seq > finalSeq)
          .sort((x, y) => x.seq - y.seq);
        if (lateEvents.length > 0) {
          for (const ev of lateEvents) {
            if (ev.type === "message.created" && ev.message.client_msg_id) {
              removeOutboxEntry(ev.message.client_msg_id);
            }
          }
          setData((prev) => lateEvents.reduce(applyDurableEventToData, prev));
          const lateTailSeq = lateEvents[lateEvents.length - 1]!.seq;
          enqueueDurablePersist(lateEvents, lateTailSeq, gen);
        } else {
          sendSyncAck(finalSeq);
        }
        replayOutbox();
      } catch (err) {
        if (gen === sessionGenRef.current) {
          pushToast(err instanceof Error ? err.message : "同步数据失败", "danger");
        }
      } finally {
        if (gen === sessionGenRef.current) {
          hydratingRef.current = false;
        }
      }
    },
    [enqueueDurablePersist, pushToast, removeOutboxEntry, replayOutbox, sendSyncAck],
  );

  // Subscribe to WS frames from ConnectionProvider.
  useEffect(() => {
    let splitState = createStreamSplitState();
    const handleFrame = (frame: ServerWsFrame) => {
      const gen = sessionGenRef.current;
      if (frame.type === "auth.welcome") {
        splitState = frame.active_turn
          ? {
              committedBubbles: [...frame.active_turn.committed_bubbles],
              buffer: frame.active_turn.streaming_bubble,
            }
          : createStreamSplitState();
        setActiveTurn(frame.active_turn);
        setData((prev) => ({
          ...prev,
          activeTasks: frame.active_tasks,
          pendingConfirmations: frame.pending_confirmations,
          unreadFeedCount: frame.unread_feed_count,
        }));
        if (frame.sync_mode === "reset_required" || frame.sync_mode === "live") {
          awaitingResetRef.current = frame.sync_mode === "reset_required";
          bufferedEventsRef.current = [];
          if (api) {
            pendingHydrateRef.current = false;
            void hydrateFromServer(api, { replace: frame.sync_mode === "reset_required" });
          } else {
            hydratingRef.current = true;
            pendingHydrateRef.current = true;
          }
        } else if (frame.sync_mode === "delta" && api) {
          hydratingRef.current = true;
          bufferedEventsRef.current = [];
          void (async () => {
            try {
              await dexieInitPromiseRef.current;
              if (gen !== sessionGenRef.current) return;
              const count = await appDb.messages.count();
              if (gen !== sessionGenRef.current) return;
              if (count === 0 && frame.current_seq > 0) {
                awaitingResetRef.current = true;
                await hydrateFromServer(api, { replace: true });
                return;
              }
              hydratingRef.current = false;
              const queued = bufferedEventsRef.current.splice(0);
              if (queued.length > 0) {
                serverSyncedRef.current = true;
                for (const ev of queued) {
                  if (ev.type === "message.created" && ev.message.client_msg_id) {
                    removeOutboxEntry(ev.message.client_msg_id);
                  }
                }
                setData((prev) => queued.reduce(applyDurableEventToData, prev));
                enqueueDurablePersist(queued, queued[queued.length - 1]!.seq, gen);
              }
              const [devs, timeline] = await Promise.all([
                api.getDevices(),
                api.getTimeline({ limit: 40 }),
              ]);
              if (gen !== sessionGenRef.current) return;
              setData((prev) => ({ ...prev, devices: devs.devices }));
              setHasMoreMessages((prev) => prev || timeline.has_more);
              setNextBeforeId((prev) => prev ?? timeline.next_before_id);
            } catch {
              if (gen === sessionGenRef.current) {
                hydratingRef.current = false;
              }
            }
          })();
        }
        return;
      }
      if (frame.type === "sync.batch") {
        if (hydratingRef.current || awaitingResetRef.current) {
          bufferedEventsRef.current.push(...frame.events);
          return;
        }
        serverSyncedRef.current = true;
        for (const ev of frame.events) {
          if (ev.type === "message.created" && ev.message.client_msg_id) {
            removeOutboxEntry(ev.message.client_msg_id);
          }
        }
        setData((prev) => frame.events.reduce(applyDurableEventToData, prev));
        if (frame.events.length > 0) {
          const tailSeq = frame.events[frame.events.length - 1]!.seq;
          enqueueDurablePersist(frame.events, tailSeq, gen);
        }
        return;
      }
      if (frame.type === "sync.caught_up") {
        persistQueueRef.current = persistQueueRef.current.then(() => {
          if (gen !== sessionGenRef.current) return;
          if (!hydratingRef.current && !awaitingResetRef.current && !lastWriteFailedRef.current) {
            sendSyncAck(frame.seq);
            replayOutbox();
          } else if (lastWriteFailedRef.current && api && !hydratingRef.current) {
            void hydrateFromServer(api, { replace: awaitingResetRef.current });
          }
        });
        return;
      }
      if (frame.type === "turn.started") {
        splitState = createStreamSplitState();
        setActiveTurn((prev) => applyEphemeralTurnFrame(prev, frame));
        return;
      }
      if (frame.type === "turn.status") {
        setActiveTurn((prev) => applyEphemeralTurnFrame(prev, frame));
        return;
      }
      if (frame.type === "turn.bubble_commit") {
        const nextCommitted = [...splitState.committedBubbles];
        nextCommitted[frame.bubble_index] = frame.text;
        splitState = { committedBubbles: nextCommitted, buffer: "" };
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
      if (frame.type === "chat.ack") {
        removeOutboxEntry(frame.client_msg_id);
        if (!frame.accepted) {
          setData((prev) => ({
            ...prev,
            messages: prev.messages.filter((m) => m.client_msg_id !== frame.client_msg_id),
          }));
          if (frame.error) {
            pushToast(frame.error.message || "发送失败", "danger");
          }
        }
        return;
      }
      if (frame.type === "ws.error") {
        pushToast(frame.message || "操作失败", "danger");
        return;
      }
      if ("seq" in frame && "ts" in frame) {
        if (hydratingRef.current || awaitingResetRef.current) {
          bufferedEventsRef.current.push(frame);
          return;
        }
        serverSyncedRef.current = true;
        if (frame.type === "message.created" && frame.message.client_msg_id) {
          removeOutboxEntry(frame.message.client_msg_id);
        }
        setData((prev) => applyDurableEventToData(prev, frame));
        enqueueDurablePersist([frame], frame.seq, gen);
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
  }, [
    api,
    bridge,
    enqueueDurablePersist,
    hydrateFromServer,
    pushToast,
    removeOutboxEntry,
    replayOutbox,
    sendSyncAck,
    subscribeFrames,
  ]);

  useEffect(() => {
    if (api && pendingHydrateRef.current) {
      pendingHydrateRef.current = false;
      void hydrateFromServer(api, { replace: awaitingResetRef.current });
    }
  }, [api, hydrateFromServer]);

  useEffect(() => {
    if (cacheVersion > 0 && api) {
      awaitingResetRef.current = true;
      bufferedEventsRef.current = [];
      void hydrateFromServer(api, { replace: true });
    }
  }, [api, cacheVersion, hydrateFromServer]);

  const loadOlderMessages = useCallback(async () => {
    if (!api || !hasMoreMessages || !nextBeforeId || loadingMore) return;
    const gen = sessionGenRef.current;
    setLoadingMore(true);
    try {
      const page = await api.getTimeline({ beforeId: nextBeforeId, limit: 40 });
      if (gen !== sessionGenRef.current) return;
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
      if (gen === sessionGenRef.current) {
        pushToast(err instanceof Error ? err.message : "加载历史消息失败", "danger");
      }
    } finally {
      if (gen === sessionGenRef.current) setLoadingMore(false);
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
      const gen = sessionGenRef.current;
      const text = (opts.text ?? "").trim();
      const stickerId = opts.stickerId;
      const stickerMedia = stickerId
        ? stickersRef.current.find((s) => s.id === stickerId)?.media
        : undefined;
      const media = stickerId ? (stickerMedia ? [stickerMedia] : []) : (opts.media ?? []);
      const mediaIds = stickerId ? [] : media.map((m) => m.media_id);
      if (!text && mediaIds.length === 0 && !stickerId) return false;

      const clientMsgId = `c_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const entry: PendingOutboxEntry = {
        client_msg_id: clientMsgId,
        thread_id: "main",
        ...(text ? { text } : {}),
        ...(media.length ? { media: [...media] } : {}),
        ...(stickerId ? { sticker_id: stickerId } : {}),
        ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
        created_at: Date.now(),
      };
      outboxRef.current = [...outboxRef.current, entry];
      void savePendingOutbox(outboxRef.current).catch(() => undefined);

      const optimistic = outboxEntryToMessage(entry);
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
        try {
          const res = await api.sendMessageHttp({
            client_msg_id: clientMsgId,
            thread_id: "main",
            ...(text ? { text } : {}),
            ...(mediaIds.length ? { media_ids: mediaIds } : {}),
            ...(stickerId ? { sticker_id: stickerId } : {}),
            ...(opts.replyTo ? { reply_to_msg_id: opts.replyTo.msg_id } : {}),
          });
          if (gen !== sessionGenRef.current) return false;
          removeOutboxEntry(clientMsgId);
          setData((prev) => ({ ...prev, messages: upsertMessage(prev.messages, res.message) }));
        } catch (err) {
          if (gen !== sessionGenRef.current) return false;
          const msg = err instanceof Error ? err.message : "发送失败";
          const isAuthOrNetwork =
            /network|fetch|unauthorized|401|disconnect|timeout|abort/i.test(msg);
          if (isAuthOrNetwork) {
            pushToast("当前未连接，消息已暂存并在重连后自动发送", "info");
            return true;
          }
          removeOutboxEntry(clientMsgId);
          setData((prev) => ({
            ...prev,
            messages: prev.messages.filter((m) => m.client_msg_id !== clientMsgId),
          }));
          pushToast(msg, "danger");
          return false;
        }
      }
      return true;
    },
    [api, pushToast, removeOutboxEntry, sendFrame],
  );

  const stopActiveTurn = useCallback(() => {
    if (!api || !activeTurn) return;
    if (!sendFrame({ type: "chat.stop", turn_id: activeTurn.turn_id })) {
      void runApiAction("停止回复失败", (a) => a.stopTurnHttp(activeTurn.turn_id));
    }
  }, [api, activeTurn, sendFrame, runApiAction]);

  const respondConfirmation = useCallback(
    async (ticketId: string, approved: boolean, token: string) => {
      const gen = sessionGenRef.current;
      const res = await runApiAction("审批操作失败", (a) =>
        a.respondConfirmation(ticketId, approved, token),
      );
      if (!res || gen !== sessionGenRef.current) return;
      if (res.ok || res.outcome === "expired") {
        setData((prev) => ({
          ...prev,
          pendingConfirmations: prev.pendingConfirmations.filter(
            (c) => !(c.ticket_id === ticketId && c.confirm_token === token),
          ),
        }));
      } else if (api) {
        void api
          .getActiveTasks()
          .then((tasks) => {
            if (gen !== sessionGenRef.current) return;
            setData((prev) => ({
              ...prev,
              activeTasks: tasks.active_tasks,
              pendingConfirmations: tasks.pending_confirmations,
            }));
          })
          .catch(() => undefined);
      }
      pushToast(res.message || (approved ? "已允许执行" : "已拒绝"), res.ok ? "success" : "danger");
    },
    [api, runApiAction, pushToast],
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
      const gen = sessionGenRef.current;
      const res = await runApiAction("加载动态失败", (a) => a.getFeed({ filter }));
      if (res && gen === sessionGenRef.current) {
        setData((prev) => ({ ...prev, feedItems: res.items, unreadFeedCount: res.unread_count }));
      }
    },
    [runApiAction],
  );

  const markFeedRead = useCallback(
    async (id: string) => {
      const gen = sessionGenRef.current;
      const res = await runApiAction("标记已读失败", (a) => a.markFeedRead(id));
      if (!res || gen !== sessionGenRef.current) return;
      setData((prev) => ({
        ...prev,
        unreadFeedCount: res.unread_count,
        feedItems: prev.feedItems.map((f) => (f.id === id && !f.read_at ? { ...f, read_at: Date.now() } : f)),
      }));
    },
    [runApiAction],
  );

  const markAllFeedRead = useCallback(async () => {
    const gen = sessionGenRef.current;
    const res = await runApiAction("全部已读失败", (a) => a.markAllFeedRead());
    if (!res || gen !== sessionGenRef.current) return;
    setData((prev) => ({
      ...prev,
      unreadFeedCount: res.unread_count,
      feedItems: prev.feedItems.map((f) => (f.read_at ? f : { ...f, read_at: Date.now() })),
    }));
    pushToast(`已标记 ${res.marked} 条动态已读`, "success");
  }, [runApiAction, pushToast]);

  const archiveFeedItem = useCallback(
    async (id: string, archived: boolean): Promise<boolean> => {
      const gen = sessionGenRef.current;
      const res = await runApiAction(archived ? "归档失败" : "恢复失败", (a) =>
        a.archiveFeedItem(id, archived),
      );
      if (!res || gen !== sessionGenRef.current) return false;
      setData((prev) => ({
        ...prev,
        unreadFeedCount: res.unread_count,
        feedItems: prev.feedItems.map((f) =>
          f.id === id ? { ...f, archived_at: archived ? Date.now() : null } : f,
        ),
      }));
      pushToast(archived ? "已归档" : "已恢复显示", "success");
      return true;
    },
    [runApiAction, pushToast],
  );

  const refreshLibrary = useCallback(
    async (q?: string, kind: "all" | "image" | "mixed" | "text" = "all") => {
      const gen = sessionGenRef.current;
      const res = await runApiAction("加载收藏失败", (a) => a.getLibrary({ q, kind }));
      if (res && gen === sessionGenRef.current) {
        setData((prev) => ({ ...prev, libraryItems: res.items }));
      }
    },
    [runApiAction],
  );

  const refreshStickers = useCallback(
    async (opts?: { q?: string; sort?: "recent" | "popular" | "newest" }) => {
      const gen = sessionGenRef.current;
      const res = await runApiAction("加载表情包失败", (a) => a.getStickers(opts));
      if (res && gen === sessionGenRef.current) {
        setData((prev) => ({ ...prev, stickers: res.stickers }));
      }
    },
    [runApiAction],
  );

  const refreshDevices = useCallback(async () => {
    const gen = sessionGenRef.current;
    const res = await runApiAction("加载设备列表失败", (a) => a.getDevices());
    if (res && gen === sessionGenRef.current) {
      setData((prev) => ({ ...prev, devices: res.devices }));
    }
  }, [runApiAction]);

  const revokeDevice = useCallback(
    async (deviceId: string): Promise<boolean> => {
      const gen = sessionGenRef.current;
      const res = await runApiAction("移除设备失败", (a) => a.revokeDevice(deviceId));
      if (!res || gen !== sessionGenRef.current) return false;
      setData((prev) => ({ ...prev, devices: prev.devices.filter((d) => d.device_id !== deviceId) }));
      pushToast("已移除设备", "success");
      return true;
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

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  api,
  resolveConfirmToastMeta,
  type ChatSessionRecord,
  type LiveTraceSnapshot,
  type SlotView,
  type StoredMessageRecord,
  type ThinkingLevel,
  type TicketSummary,
  type TurnTraceRecord,
} from "@/api";
import {
  TicketInspectorDrawer,
} from "@/components/console/TicketInspectorDrawer";
import {
  useDismiss,
} from "@/lib/hooks/use-dismiss";
import {
  StaticsPanel,
} from "@/components/console/StaticsPanel";
import {
  TrajectoryPanel,
} from "@/components/console/TrajectoryPanel";
import {
  Tabs,
  TabsContent,
} from "@/components/motion/tabs";
import {
  mergeStoredWithLocalImages,
} from "./chat-merge";
import {
  ACTIVE_TICKET_STATUSES,
  mapStoredToUi as mapStoredToUiHelper,
  type PendingImage,
  type UiChatItem,
} from "@/lib/chat-panel-helpers";
import { useChatImages } from "./chat/useChatImages";
import { useChatStream } from "./chat/useChatStream";
import { ChatHeaderInfo } from "./chat/ChatHeaderInfo";
import { ChatQuickActions } from "./chat/ChatQuickActions";
import { ActiveTicketsBanner } from "./chat/ActiveTicketsBanner";
import { TakeoverBanner } from "./chat/TakeoverBanner";
import { ChatMessageList } from "./chat/ChatMessageList";
import { ChatComposerArea } from "./chat/ChatComposerArea";
import { MobileSessionsDialog } from "./chat/MobileSessionsDialog";

export { resolveConfirmToastMeta };

export interface ChatPanelProps {
  onToast: (input: { title: string; description?: string; status?: "info" | "success" | "error" }) => void;
  onPendingTakeoverChange: (pending: boolean) => void;
  onOpenBrowserPanel: () => void;
  onAuthError: () => void;
  pendingTakeover: boolean;
  sessions?: ChatSessionRecord[];
  selectedSessionId?: string | null;
  onSelectSession?: (id: string | null) => void;
  onSessionsChanged?: () => void;
}

function mapStoredToUi(records: StoredMessageRecord[]): UiChatItem[] {
  return mapStoredToUiHelper(records, (url) => api.withAuthToken(url));
}

export function ChatPanel({
  onToast,
  onPendingTakeoverChange,
  onOpenBrowserPanel,
  onAuthError,
  pendingTakeover,
  sessions = [],
  selectedSessionId = null,
  onSelectSession,
  onSessionsChanged,
}: ChatPanelProps) {
  const [subTab, setSubTab] = useState<"chat" | "trajectory" | "stats">("chat");
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [readonlySession, setReadonlySession] = useState<ChatSessionRecord | null>(null);
  const [items, setItems] = useState<UiChatItem[]>([]);
  const [slots, setSlots] = useState<SlotView[]>([]);
  const [summaryText, setSummaryText] = useState("");
  const [draft, setDraft] = useState("");
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [earlyStatus, setEarlyStatus] = useState<string>("正在处理…");
  const [historyState, setHistoryState] = useState<"loading" | "error" | "ready">("loading");
  const [historyError, setHistoryError] = useState("");
  const [hoverTraceOpen, setHoverTraceOpen] = useState(false);
  const [hoverMemoryOpen, setHoverMemoryOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
  const [latestTrace, setLatestTrace] = useState<TurnTraceRecord | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [slashBusy, setSlashBusy] = useState(false);
  const [savingThinking, setSavingThinking] = useState(false);
  const [activeTickets, setActiveTickets] = useState<TicketSummary[]>([]);
  const [inspectedTicketId, setInspectedTicketId] = useState<string | null>(null);
  const [liveTraces, setLiveTraces] = useState<LiveTraceSnapshot[]>([]);
  const [ticketActionBusy, setTicketActionBusy] = useState<string | null>(null);
  const prevActiveCountRef = useRef(0);
  const streamingRef = useRef(false);
  streamingRef.current = streaming;
  const selectedSessionIdRef = useRef<string | null>(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;
  const streamingAssistantRef = useRef<UiChatItem | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const traceRef = useRef<HTMLDivElement | null>(null);
  const memoryRef = useRef<HTMLDivElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  const dismissTrace = useCallback(() => setHoverTraceOpen(false), []);
  const dismissMemory = useCallback(() => setHoverMemoryOpen(false), []);
  const dismissMoreMenu = useCallback(() => setMoreMenuOpen(false), []);
  useDismiss(hoverTraceOpen, dismissTrace, traceRef);
  useDismiss(hoverMemoryOpen, dismissMemory, memoryRef);
  useDismiss(moreMenuOpen, dismissMoreMenu, moreMenuRef);

  const loadLatestTrace = async () => {
    setTraceLoading(true);
    try {
      const res = await api.getStatics({ limit: 1, sessionId: selectedSessionId });
      setLatestTrace(res.traces[0] ?? null);
    } catch {
      // Non-fatal in hover preview.
    } finally {
      setTraceLoading(false);
    }
  };

  const personaSlot = useMemo(
    () => slots.find((s) => s.slot === "persona"),
    [slots],
  );

  const handleChangePersonaThinking = async (next: string) => {
    if (savingThinking) return;
    setSavingThinking(true);
    try {
      const res = await api.setSlotThinking("persona", next as ThinkingLevel | "auto");
      setSlots(res.slots);
      onToast({
        title: `主对话思考强度已设为 ${res.effective}`,
        status: "success",
      });
    } catch (err) {
      onToast({
        title: "切换思考强度失败",
        description: err instanceof Error ? err.message : String(err),
        status: "error",
      });
    } finally {
      setSavingThinking(false);
    }
  };

  const loadHistory = async (targetSessionId = selectedSessionId) => {
    setHistoryState("loading");
    setHistoryError("");
    try {
      const res = await api.getChatHistory(targetSessionId);
      if (selectedSessionIdRef.current !== targetSessionId) return;
      setReadonlySession(res.readonly ? (res.session ?? null) : null);
      const loaded = mapStoredToUi(res.messages);
      const activeStreaming = streamingAssistantRef.current;
      if (
        !targetSessionId &&
        streamingRef.current &&
        activeStreaming &&
        !loaded.some((m) => m.id === activeStreaming.id)
      ) {
        loaded.push(activeStreaming);
      }
      setItems(loaded);
      setSlots(res.slots);
      setSummaryText(res.summaryText || "");
      onPendingTakeoverChange(res.pendingTakeover);
      setHistoryState("ready");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Unauthorized") || msg.includes("401")) {
        onAuthError();
      } else {
        setHistoryError(msg);
        setHistoryState("error");
      }
    }
  };

  const syncTicketsAndHistory = async (targetSessionId = selectedSessionId, forceHistory = false) => {
    if (targetSessionId) return;
    try {
      const ticketRes = await api.getTickets();
      const nextActive = ticketRes.tickets.filter((t) => ACTIVE_TICKET_STATUSES.has(t.status));
      const hadActive = prevActiveCountRef.current > 0;
      prevActiveCountRef.current = nextActive.length;
      setActiveTickets(nextActive);

      if (forceHistory || nextActive.length > 0 || hadActive) {
        const h = await api.getChatHistory(null);
        if (selectedSessionIdRef.current !== null) return;
        setItems((prev) => {
          const merged = mergeStoredWithLocalImages(mapStoredToUi(h.messages), prev);
          const activeStreaming = streamingAssistantRef.current;
          if (
            streamingRef.current &&
            activeStreaming &&
            !merged.some((m) => m.id === activeStreaming.id)
          ) {
            merged.push(activeStreaming);
          }
          return merged;
        });
        setSlots(h.slots);
        setSummaryText(h.summaryText || "");
        onPendingTakeoverChange(h.pendingTakeover);
        if (hadActive && nextActive.length === 0) {
          setSessionEpoch((n) => n + 1);
        }
      }
    } catch {
      // Ignore transient poll errors.
    }
  };

  const syncTicketsAndHistoryRef = useRef(syncTicketsAndHistory);
  syncTicketsAndHistoryRef.current = syncTicketsAndHistory;

  useEffect(() => {
    void loadHistory(selectedSessionId);
    if (!selectedSessionId) {
      void syncTicketsAndHistory(null);
    } else {
      setActiveTickets([]);
      setLiveTraces([]);
      prevActiveCountRef.current = 0;
    }
  }, [selectedSessionId]);

  useEffect(() => {
    if (selectedSessionId) return;
    let refreshTimer: number | null = null;
    const unsubscribe = api.subscribeTraceStream((evt) => {
      if (evt.type === "snapshot" || evt.type === "active_update") {
        setLiveTraces(evt.active);
        if (evt.active.some((item) => item.slot === "worker")) {
          void syncTicketsAndHistoryRef.current(null);
        }
      } else if (evt.type === "trace_inserted") {
        if (refreshTimer !== null) window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(() => {
          setSessionEpoch((n) => n + 1);
          if (!streamingRef.current) {
            void syncTicketsAndHistoryRef.current(null, true);
          }
        }, 250);
      }
    });
    return () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      unsubscribe();
    };
  }, [selectedSessionId]);

  useEffect(() => {
    if (selectedSessionId) return;
    const unsubscribe = api.subscribeChatEvents((evt) => {
      if (evt.type === "refresh_history" && !streamingRef.current) {
        setSessionEpoch((n) => n + 1);
        void syncTicketsAndHistoryRef.current(null, true);
      }
    });
    return () => unsubscribe();
  }, [selectedSessionId]);

  useEffect(() => {
    if (selectedSessionId || activeTickets.length === 0) return;
    const timer = window.setInterval(() => {
      void syncTicketsAndHistory(null);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [selectedSessionId, activeTickets.length]);

  const handleConfirmTicket = async (
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
  ) => {
    setTicketActionBusy(ticketId);
    try {
      const res = await api.confirmTicket(ticketId, approved, confirmToken);
      const toastMeta = resolveConfirmToastMeta(res, approved);
      onToast({
        title: toastMeta.title,
        description: res.message,
        status: toastMeta.status,
      });
      await syncTicketsAndHistory(null);
    } catch (err) {
      onToast({
        title: "工单确认失败",
        description: err instanceof Error ? err.message : String(err),
        status: "error",
      });
    } finally {
      setTicketActionBusy(null);
    }
  };

  const { handleFileChange, handlePaste } = useChatImages(pendingImages, setPendingImages);

  const { runSlashCommand, sendMessage, handleStopGeneration } = useChatStream({
    streaming,
    slashBusy,
    pendingImages,
    selectedSessionId,
    setSlashBusy,
    setItems,
    setSummaryText,
    setLatestTrace,
    setSlots,
    setSessionEpoch,
    setHoverTraceOpen,
    setDraft,
    setPendingImages,
    setStreaming,
    setEarlyStatus,
    onToast,
    onSessionsChanged,
    onPendingTakeoverChange,
    syncTicketsAndHistory,
    loadLatestTrace,
    streamingRef,
    streamingAssistantRef,
    selectedSessionIdRef,
  });

  return (
    <Tabs
      variant="underline"
      value={subTab}
      onValueChange={(v) => setSubTab(v as "chat" | "trajectory" | "stats")}
      className="flex h-full min-h-0 min-w-0 w-full flex-col gap-0 overflow-hidden"
    >
      {/* Flat Top Header: 对话 | 轨迹 | 统计 + Model & Quick Actions */}
      <div className="relative flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-3 py-1 sm:px-4">
        <ChatHeaderInfo
          readonlySession={readonlySession}
          selectedSessionId={selectedSessionId}
          handleChangePersonaThinking={handleChangePersonaThinking}
          pendingTakeover={pendingTakeover}
          personaSlot={personaSlot}
          savingThinking={savingThinking}
          sessions={sessions}
          setMobileSessionsOpen={setMobileSessionsOpen}
        />
        {subTab === "chat" && (
            <ChatQuickActions
              historyState={historyState}
              hoverMemoryOpen={hoverMemoryOpen}
              hoverTraceOpen={hoverTraceOpen}
              latestTrace={latestTrace}
              loadHistory={loadHistory}
              loadLatestTrace={loadLatestTrace}
              memoryRef={memoryRef}
              traceRef={traceRef}
              moreMenuRef={moreMenuRef}
              moreMenuOpen={moreMenuOpen}
              onSelectSession={onSelectSession}
              readonlySession={readonlySession}
              runSlashCommand={runSlashCommand}
              selectedSessionId={selectedSessionId}
              setHoverMemoryOpen={setHoverMemoryOpen}
              setHoverTraceOpen={setHoverTraceOpen}
              setMoreMenuOpen={setMoreMenuOpen}
              setSubTab={setSubTab}
              slashBusy={slashBusy}
              streaming={streaming}
              summaryText={summaryText}
              traceLoading={traceLoading}
            />
        )}
      </div>

      {readonlySession && (
        <div className="flex min-h-8 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/25 px-3 py-1 text-xs sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 font-medium text-primary">
              只读历史会话
            </span>
            <span className="text-border">·</span>
            <span className="truncate font-medium text-foreground">{readonlySession.title}</span>
            <span className="hidden font-mono text-[11px] text-muted-foreground sm:inline">
              · {readonlySession.messageCount} 条消息 · {readonlySession.traceCount} 次调用
            </span>
          </div>
          <span className="hidden text-[11px] text-muted-foreground sm:inline">只读模式</span>
        </div>
      )}

      <TabsContent value="chat" className="mt-0 flex min-h-0 min-w-0 flex-1 flex-col gap-0 overflow-hidden">
        {activeTickets.length > 0 && !readonlySession && (
          <ActiveTicketsBanner
            activeTickets={activeTickets}
            handleConfirmTicket={handleConfirmTicket}
            setInspectedTicketId={setInspectedTicketId}
            ticketActionBusy={ticketActionBusy}
          />
        )}
        {pendingTakeover && (
          <TakeoverBanner
            streaming={streaming}
            onOpenBrowserPanel={onOpenBrowserPanel}
            sendMessage={sendMessage}
          />
        )}

        <ChatMessageList
          items={items}
          historyState={historyState}
          loadHistory={loadHistory}
          readonlySession={readonlySession}
          selectedSessionId={selectedSessionId}
          streaming={streaming}
          summaryText={summaryText}
          earlyStatus={earlyStatus}
          historyError={historyError}
          streamingAssistantRef={streamingAssistantRef}
        />

        <ChatComposerArea
          readonlySession={readonlySession}
          streaming={streaming}
          sendMessage={sendMessage}
          draft={draft}
          fileInputRef={fileInputRef}
          handleFileChange={handleFileChange}
          handlePaste={handlePaste}
          handleStopGeneration={handleStopGeneration}
          pendingImages={pendingImages}
          setDraft={setDraft}
          setPendingImages={setPendingImages}
        />
      </TabsContent>

      <TabsContent value="trajectory" className="mt-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {subTab === "trajectory" && (
          <TrajectoryPanel
            onToast={onToast}
            sessionEpoch={sessionEpoch}
            sessionId={selectedSessionId}
            liveTraces={liveTraces}
          />
        )}
      </TabsContent>

      <TabsContent value="stats" className="mt-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {subTab === "stats" && (
          <StaticsPanel
            onToast={onToast}
            sessionEpoch={sessionEpoch}
            sessionId={selectedSessionId}
          />
        )}
      </TabsContent>

      {mobileSessionsOpen && (
        <MobileSessionsDialog
          onSelectSession={onSelectSession}
          selectedSessionId={selectedSessionId}
          sessions={sessions}
          setMobileSessionsOpen={setMobileSessionsOpen}
        />
      )}
      <TicketInspectorDrawer
        ticketId={inspectedTicketId}
        activeTickets={activeTickets}
        onSelectTicket={setInspectedTicketId}
        onClose={() => setInspectedTicketId(null)}
        onConfirmTicket={handleConfirmTicket}
        onTicketMutated={() => syncTicketsAndHistory(null, true)}
        onToast={onToast}
      />
    </Tabs>
  );
}
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  api,
  type LiveTraceSnapshot,
  type TraceStepRecord,
  type TurnTraceRecord,
} from "@/api";
import {
  Alert,
  AlertAction,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from "@/components/motion/alert";
import {
  Button,
} from "@/components/motion/button";
import {
  type TimelineMode,
  type InspectorTab,
  type LedgerEvent,
  DEFAULT_SLOT_OPTIONS,
  parseJsonArray,
  parseStepsJson,
  singleLine,
  safeStringify,
  formatDuration,
  formatCompactTokens,
  parseRecalledMemoriesFromSnapshot,
} from "./trajectory/helpers";
import { TrajectoryToolbar } from "./trajectory/TrajectoryToolbar";
import { TrajectorySwimlane } from "./trajectory/TrajectorySwimlane";
import { TrajectoryLedger } from "./trajectory/TrajectoryLedger";
import { TrajectoryInspector } from "./trajectory/TrajectoryInspector";

export interface TrajectoryPanelProps {
  onToast: (input: { title: string; description?: string; status?: "info" | "success" | "error" }) => void;
  sessionEpoch?: number;
  sessionId?: string | null;
  liveTraces?: LiveTraceSnapshot[];
}

export function TrajectoryPanel({
  onToast,
  sessionEpoch = 0,
  sessionId = null,
  liveTraces,
}: TrajectoryPanelProps) {
  const [slot, setSlot] = useState("__all__");
  const [mode, setMode] = useState<TimelineMode>("duration");
  const [searchText, setSearchText] = useState("");
  const [showInputs, setShowInputs] = useState(true);
  const [showTools, setShowTools] = useState(true);
  const [showModels, setShowModels] = useState(true);
  const [showRecall, setShowRecall] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [selectedEventKey, setSelectedEventKey] = useState<string | null>(null);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);

  const [viewState, setViewState] = useState<"loading" | "error" | "ready">("loading");
  const [refreshing, setRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [traces, setTraces] = useState<TurnTraceRecord[]>([]);
  const [internalLiveTraces, setInternalLiveTraces] = useState<LiveTraceSnapshot[]>([]);
  const [liveNowMs, setLiveNowMs] = useState(() => Date.now());
  const requestSeqRef = useRef(0);
  const prevLatestTraceIdRef = useRef<string | null>(null);
  const selectedEventKeyRef = useRef<string | null>(null);
  selectedEventKeyRef.current = selectedEventKey;
  const prevEpochRef = useRef(sessionEpoch);

  const loadTraces = useCallback(async (silent = false) => {
    const reqId = ++requestSeqRef.current;
    if (!silent) {
      setViewState("loading");
      setErrorMessage("");
    } else {
      setRefreshing(true);
    }
    try {
      const res = await api.getStatics({
        limit: 80,
        slot: slot === "__all__" ? undefined : slot,
        sessionId,
      });
      if (reqId !== requestSeqRef.current) return;
      const chronological = [...res.traces].reverse();
      const prevLatest = prevLatestTraceIdRef.current;
      const nextLatest = chronological[chronological.length - 1]?.id ?? null;
      prevLatestTraceIdRef.current = nextLatest;

      setTraces(chronological);
      setSelectedTraceId((prev) => {
        if (!prev || !chronological.some((t) => t.id === prev)) {
          return nextLatest;
        }
        if (prev === prevLatest && selectedEventKeyRef.current === null && nextLatest) {
          return nextLatest;
        }
        return prev;
      });
      setViewState("ready");
    } catch (err) {
      if (reqId !== requestSeqRef.current) return;
      if (!silent) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorMessage(msg);
        setViewState("error");
        onToast({ title: "轨迹加载失败", description: msg, status: "error" });
      }
    } finally {
      if (reqId === requestSeqRef.current) {
        setRefreshing(false);
      }
    }
  }, [slot, sessionId, onToast]);

  useEffect(() => {
    void loadTraces(false);
  }, [loadTraces]);

  useEffect(() => {
    if (sessionEpoch === prevEpochRef.current) return;
    prevEpochRef.current = sessionEpoch;
    void loadTraces(true);
  }, [sessionEpoch, loadTraces]);

  useEffect(() => {
    if (liveTraces !== undefined || sessionId) return;
    let refreshTimer: number | null = null;
    const unsubscribe = api.subscribeTraceStream((evt) => {
      if (evt.type === "snapshot" || evt.type === "active_update") {
        setInternalLiveTraces(evt.active);
      } else if (evt.type === "trace_inserted") {
        if (refreshTimer !== null) window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(() => {
          void loadTraces(true);
        }, 200);
      }
    });
    return () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      unsubscribe();
    };
  }, [liveTraces, sessionId, loadTraces]);

  const activeLiveTraces = liveTraces ?? internalLiveTraces;

  const filteredLiveTraces = useMemo(() => {
    if (sessionId) return [];
    const q = searchText.trim().toLowerCase();
    return activeLiveTraces.filter((tr) => {
      if (slot !== "__all__" && tr.slot !== slot) return false;
      if (!q) return true;
      return (
        tr.slot.toLowerCase().includes(q) ||
        tr.provider.toLowerCase().includes(q) ||
        tr.modelId.toLowerCase().includes(q) ||
        (tr.userPreview ?? "").toLowerCase().includes(q) ||
        (tr.progressNote ?? "").toLowerCase().includes(q) ||
        tr.toolCalls.join(" ").toLowerCase().includes(q)
      );
    });
  }, [activeLiveTraces, sessionId, slot, searchText]);

  useEffect(() => {
    if (filteredLiveTraces.length === 0) return;
    setLiveNowMs(Date.now());
    const timer = window.setInterval(() => setLiveNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [filteredLiveTraces.length]);

  const slotOptions = useMemo(() => {
    const known = new Set(DEFAULT_SLOT_OPTIONS.map((o) => o.value));
    const extras: Array<{ value: string; label: string }> = [];
    for (const tr of traces) {
      if (!known.has(tr.slot)) {
        known.add(tr.slot);
        extras.push({ value: tr.slot, label: tr.slot });
      }
    }
    return [...DEFAULT_SLOT_OPTIONS, ...extras];
  }, [traces]);

  const filteredTraces = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (!q) return traces;
    return traces.filter((tr) => {
      const tools = parseJsonArray(tr.toolCallsJson).join(" ").toLowerCase();
      return (
        tr.slot.toLowerCase().includes(q) ||
        tr.provider.toLowerCase().includes(q) ||
        tr.modelId.toLowerCase().includes(q) ||
        tr.api.toLowerCase().includes(q) ||
        (tr.userPreview ?? "").toLowerCase().includes(q) ||
        (tr.stepsJson ?? "").toLowerCase().includes(q) ||
        tr.timeCardText.toLowerCase().includes(q) ||
        tools.includes(q)
      );
    });
  }, [traces, searchText]);

  const totalSpanWeight = useMemo(() => {
    if (filteredTraces.length === 0) return 1;
    if (mode === "turns") return filteredTraces.length;
    if (mode === "tokens") {
      return Math.max(
        1,
        filteredTraces.reduce(
          (sum, t) =>
            sum + Math.max(1, t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens + t.outputTokens),
          0,
        ),
      );
    }
    return Math.max(
      1,
      filteredTraces.reduce((sum, t) => sum + Math.max(1, t.latencyMs), 0),
    );
  }, [filteredTraces, mode]);

  const ledgerEvents = useMemo<LedgerEvent[]>(() => {
    const events: LedgerEvent[] = [];
    const chronologicalWithIndex = filteredTraces.map((tr, i) => ({ tr, turnNumber: i + 1 }));

    for (let idx = chronologicalWithIndex.length - 1; idx >= 0; idx--) {
      const { tr, turnNumber } = chronologicalWithIndex[idx]!;
      const steps = parseStepsJson(tr.stepsJson);
      const tools = parseJsonArray(tr.toolCallsJson);
      const recalled = parseJsonArray(tr.recalledIdsJson);

      if (steps.length > 0) {
        for (let sIdx = steps.length - 1; sIdx >= 0; sIdx--) {
          const st = steps[sIdx]!;
          if (st.kind === "tool") {
            if (!showTools) continue;
            const argStr = st.args !== undefined ? singleLine(safeStringify(st.args)) : "";
            const outStr = singleLine(st.output);
            const parts = [argStr, outStr ? `→ ${outStr}` : ""].filter(Boolean).join(" ");
            events.push({
              key: `${tr.id}:step:${st.step}`,
              traceId: tr.id,
              turnNumber,
              stepNumber: st.step,
              kind: "tool",
              slot: tr.slot,
              primaryText: st.name,
              secondaryText: parts || undefined,
              meta: `#${turnNumber}.${st.step}`,
              createdAt: tr.createdAt,
              stepData: st,
            });
          } else {
            if (!showModels) continue;
            const isStepError = st.stopReason === "error" || Boolean(st.errorMessage);
            const outPreview = singleLine(st.text) || singleLine(st.thinking);
            const displayText = isStepError
              ? `[错误] ${singleLine(st.errorMessage) || "请求失败"}`
              : outPreview ||
                (st.toolCalls.length > 0
                  ? `（仅工具调用：${st.toolCalls.map((c) => c.name).join(", ")}）`
                  : `${tr.provider}/${tr.modelId}`);
            const totalTok =
              tr.inputTokens + tr.cacheReadTokens + tr.cacheWriteTokens + tr.outputTokens;
            const stepOutTok = st.tokens?.output ?? tr.outputTokens;
            const cacheDenominator = tr.inputTokens + tr.cacheReadTokens + tr.cacheWriteTokens;
            const cachePct =
              cacheDenominator > 0 ? Math.round((tr.cacheReadTokens / cacheDenominator) * 100) : 0;
            const secondaryText =
              mode === "duration"
                ? tr.ttftMs !== null
                  ? `${formatDuration(tr.latencyMs)} (TTFT ${formatDuration(tr.ttftMs)})`
                  : formatDuration(tr.latencyMs)
                : mode === "tokens"
                  ? tr.cacheReadTokens > 0
                    ? `${formatCompactTokens(totalTok)} tok (出 ${formatCompactTokens(stepOutTok)} · 缓存 ${cachePct}%)`
                    : `${formatCompactTokens(totalTok)} tok (出 ${formatCompactTokens(stepOutTok)})`
                  : `第 ${turnNumber} 轮 · ${steps.length} 步${tools.length > 0 ? ` · ${tools.length} 工具` : ""}`;
            events.push({
              key: `${tr.id}:step:${st.step}`,
              traceId: tr.id,
              turnNumber,
              stepNumber: st.step,
              kind: "assistant",
              slot: tr.slot,
              primaryText: displayText,
              secondaryText,
              meta: `#${turnNumber}.${st.step}`,
              createdAt: tr.createdAt,
              stepData: st,
            });
          }
        }
      } else {
        // Fallback for older trace rows recorded before stepsJson migration
        if (showModels) {
          const totalTok =
            tr.inputTokens + tr.cacheReadTokens + tr.cacheWriteTokens + tr.outputTokens;
          const secondaryText =
            mode === "duration"
              ? tr.ttftMs !== null
                ? `${formatDuration(tr.latencyMs)} (TTFT ${formatDuration(tr.ttftMs)})`
                : formatDuration(tr.latencyMs)
              : mode === "tokens"
                ? `${formatCompactTokens(totalTok)} tok (出 ${formatCompactTokens(tr.outputTokens)})`
                : `第 ${turnNumber} 轮${tools.length > 0 ? ` · ${tools.length} 工具` : ""}`;
          events.push({
            key: `${tr.id}:assistant`,
            traceId: tr.id,
            turnNumber,
            kind: "assistant",
            slot: tr.slot,
            primaryText:
              tools.length > 0
                ? `（历史调用 · 工具：${tools.join(", ")}）`
                : `${tr.provider}/${tr.modelId}`,
            secondaryText,
            meta: `#${turnNumber}`,
            createdAt: tr.createdAt,
          });
        }
        if (showTools) {
          for (let tIdx = tools.length - 1; tIdx >= 0; tIdx--) {
            const toolName = tools[tIdx]!;
            events.push({
              key: `${tr.id}:tool:${tIdx}`,
              traceId: tr.id,
              turnNumber,
              kind: "tool",
              slot: tr.slot,
              primaryText: toolName,
              meta: `#${turnNumber}.${tIdx + 1}`,
              createdAt: tr.createdAt,
            });
          }
        }
      }

      if (showRecall && recalled.length > 0) {
        events.push({
          key: `${tr.id}:recall`,
          traceId: tr.id,
          turnNumber,
          kind: "recall",
          slot: tr.slot,
          primaryText: `召回记忆 ${recalled.length} 条`,
          secondaryText: recalled.slice(0, 4).join(", "),
          meta: `#${turnNumber}`,
          createdAt: tr.createdAt,
        });
      }

      if (showInputs && tr.userPreview) {
        events.push({
          key: `${tr.id}:input`,
          traceId: tr.id,
          turnNumber,
          kind: "input",
          slot: tr.slot,
          primaryText: tr.userPreview,
          meta: `#${turnNumber}`,
          createdAt: tr.createdAt,
        });
      }
    }
    return events;
  }, [filteredTraces, mode, showInputs, showRecall, showTools, showModels]);

  const selectedEvent = useMemo(
    () => ledgerEvents.find((ev) => ev.key === selectedEventKey) ?? null,
    [ledgerEvents, selectedEventKey],
  );

  const selectedTrace = useMemo(
    () =>
      filteredTraces.find((t) => t.id === (selectedEvent?.traceId ?? selectedTraceId)) ??
      filteredTraces[filteredTraces.length - 1] ??
      null,
    [filteredTraces, selectedEvent, selectedTraceId],
  );

  const selectedTurnNumber = useMemo(() => {
    if (!selectedTrace) return 0;
    return filteredTraces.findIndex((t) => t.id === selectedTrace.id) + 1;
  }, [filteredTraces, selectedTrace]);

  const selectedSteps = useMemo(
    () => (selectedTrace ? parseStepsJson(selectedTrace.stepsJson) : []),
    [selectedTrace],
  );

  const activeStep: TraceStepRecord | null = useMemo(() => {
    if (selectedEvent?.stepData) return selectedEvent.stepData;
    const assistants = selectedSteps.filter((s) => s.kind === "assistant");
    return assistants[assistants.length - 1] ?? selectedSteps[selectedSteps.length - 1] ?? null;
  }, [selectedEvent, selectedSteps]);

  const selectedTools = useMemo(
    () => (selectedTrace ? parseJsonArray(selectedTrace.toolCallsJson) : []),
    [selectedTrace],
  );
  const selectedRecalled = useMemo(
    () => (selectedTrace ? parseJsonArray(selectedTrace.recalledIdsJson) : []),
    [selectedTrace],
  );
  const selectedRecalledEntries = useMemo(
    () => parseRecalledMemoriesFromSnapshot(selectedTrace?.timeCardText),
    [selectedTrace?.timeCardText],
  );

  const assistantOutputBlocks = useMemo(() => {
    if (activeStep?.kind === "assistant") {
      return [activeStep];
    }
    return selectedSteps.filter(
      (s): s is Extract<TraceStepRecord, { kind: "assistant" }> => s.kind === "assistant",
    );
  }, [activeStep, selectedSteps]);

  const inspectorTabList = useMemo<Array<[InspectorTab, string]>>(() => {
    if (activeStep?.kind === "tool") {
      return [
        ["overview", "概述"],
        ["preview", "参数"],
        ["raw", "结果"],
        ["timing", "计时"],
      ];
    }
    return [
      ["overview", "概述"],
      ["preview", "预览"],
      ["raw", "原始内容"],
      ["snapshot", "上下文"],
      ["timing", "计时"],
    ];
  }, [activeStep]);

  useEffect(() => {
    if (activeStep?.kind === "tool" && inspectorTab === "snapshot") {
      setInspectorTab("overview");
    }
  }, [activeStep?.kind, inspectorTab]);

  return (
    <div className="flex h-full min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden bg-background">
      {/* 1. Flat Sticky Toolbar */}
        <TrajectoryToolbar
          inspectorOpen={inspectorOpen}
          loadTraces={loadTraces}
          mode={mode}
          refreshing={refreshing}
          searchText={searchText}
          setInspectorOpen={setInspectorOpen}
          setMode={setMode}
          setSearchText={setSearchText}
          setShowInputs={setShowInputs}
          setShowModels={setShowModels}
          setShowRecall={setShowRecall}
          setShowTools={setShowTools}
          setSlot={setSlot}
          showInputs={showInputs}
          showModels={showModels}
          showRecall={showRecall}
          showTools={showTools}
          slot={slot}
          slotOptions={slotOptions}
          viewState={viewState}
        />

      {/* 2. Compact 3-Track Swimlane */}
      {filteredTraces.length > 0 && (
          <TrajectorySwimlane
            mode={mode}
            setInspectorOpen={setInspectorOpen}
            filteredTraces={filteredTraces}
            ledgerEvents={ledgerEvents}
            selectedTrace={selectedTrace}
            setSelectedEventKey={setSelectedEventKey}
            setSelectedTraceId={setSelectedTraceId}
            totalSpanWeight={totalSpanWeight}
          />
      )}

      {/* 3. Responsive Master-Detail Split Body */}
      {viewState === "error" ? (
        <div className="p-3 sm:p-4">
          <Alert variant="destructive" open>
            <AlertIcon />
            <AlertContent>
              <AlertTitle>轨迹数据获取失败</AlertTitle>
              <AlertDescription>{errorMessage}</AlertDescription>
              <AlertAction>
                <Button type="button" size="sm" variant="outline" onClick={() => void loadTraces()}>
                  重试
                </Button>
              </AlertAction>
            </AlertContent>
          </Alert>
        </div>
      ) : viewState === "loading" && traces.length === 0 && filteredLiveTraces.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          正在加载运行轨迹…
        </div>
      ) : filteredTraces.length === 0 && filteredLiveTraces.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-4 text-center text-xs text-muted-foreground">
          暂无匹配的轨迹记录。发送对话或运行浏览器任务后即可在此追踪每次调用与输出。
        </div>
      ) : (
        <div className="flex min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden md:flex-row">
          {/* Left: High-Density Event Ledger */}
            <TrajectoryLedger
              setInspectorOpen={setInspectorOpen}
              showInputs={showInputs}
              showModels={showModels}
              showRecall={showRecall}
              showTools={showTools}
              slot={slot}
              ledgerEvents={ledgerEvents}
              selectedTrace={selectedTrace}
              setSelectedEventKey={setSelectedEventKey}
              setSelectedTraceId={setSelectedTraceId}
              filteredLiveTraces={filteredLiveTraces}
              liveNowMs={liveNowMs}
              selectedEventKey={selectedEventKey}
              setInspectorTab={setInspectorTab}
            />

          {/* Right/Bottom: Responsive Flat Inspector Drawer */}
          {inspectorOpen && selectedTrace && (
              <TrajectoryInspector
                setInspectorOpen={setInspectorOpen}
                slot={slot}
                setInspectorTab={setInspectorTab}
                activeStep={activeStep}
                assistantOutputBlocks={assistantOutputBlocks}
                inspectorTab={inspectorTab}
                inspectorTabList={inspectorTabList}
                selectedEvent={selectedEvent}
                selectedRecalled={selectedRecalled}
                selectedRecalledEntries={selectedRecalledEntries}
                selectedSteps={selectedSteps}
                selectedTools={selectedTools}
                selectedTurnNumber={selectedTurnNumber}
                selectedTrace={selectedTrace}
              />
          )}
        </div>
      )}
    </div>
  );
}
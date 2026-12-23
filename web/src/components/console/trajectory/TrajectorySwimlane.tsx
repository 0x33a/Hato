import type { Dispatch, SetStateAction } from "react";
import type { TurnTraceRecord } from "@/api";
import {
  type TimelineMode,
  type LedgerEvent,
  parseJsonArray,
  formatDuration,
  formatCompactTokens,
} from "./helpers";

interface TrajectorySwimlaneProps {
  mode: TimelineMode;
  setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  filteredTraces: TurnTraceRecord[];
  ledgerEvents: LedgerEvent[];
  selectedTrace: TurnTraceRecord | null;
  setSelectedEventKey: Dispatch<SetStateAction<string | null>>;
  setSelectedTraceId: Dispatch<SetStateAction<string | null>>;
  totalSpanWeight: number;
}

export function TrajectorySwimlane({ mode, setInspectorOpen, filteredTraces, ledgerEvents, selectedTrace, setSelectedEventKey, setSelectedTraceId, totalSpanWeight }: TrajectorySwimlaneProps) {
  return (
    <div className="flex min-h-[54px] min-w-0 shrink-0 border-b border-border bg-background">
      <div className="flex w-11 shrink-0 select-none flex-col justify-between border-r border-border bg-muted/15 px-1.5 py-1 text-right text-[10px] leading-none text-muted-foreground">
        <span>输入</span>
        <span>模型</span>
        <span>工具</span>
      </div>

      <div className="min-w-0 flex-1 touch-pan-x overflow-x-auto">
        <div
          className="flex h-full w-full"
          style={{ minWidth: `${filteredTraces.length * 32}px` }}
        >
          {filteredTraces.map((tr, idx) => {
            const totalTokens =
              tr.inputTokens + tr.cacheReadTokens + tr.cacheWriteTokens + tr.outputTokens;
            const weight =
              mode === "turns"
                ? 1
                : mode === "tokens"
                  ? Math.max(1, totalTokens)
                  : Math.max(1, tr.latencyMs);
            const sharePct = Math.round((weight / totalSpanWeight) * 100);
            const ttftRatio =
              tr.ttftMs !== null && tr.latencyMs > 0
                ? Math.min(0.9, Math.max(0.08, tr.ttftMs / tr.latencyMs))
                : 0.25;
            const uncachedInput = tr.inputTokens + tr.cacheWriteTokens;
            const safeTokSum = Math.max(1, totalTokens);
            const cacheReadPct = (tr.cacheReadTokens / safeTokSum) * 100;
            const uncachedInputPct = (uncachedInput / safeTokSum) * 100;
            const outputPct = (tr.outputTokens / safeTokSum) * 100;
            const tools = parseJsonArray(tr.toolCallsJson);
            const isSelected = selectedTrace?.id === tr.id;
            const tooltipText =
              mode === "duration"
                ? `[${tr.slot}] ${formatDuration(tr.latencyMs)}${tr.ttftMs !== null ? ` (TTFT ${formatDuration(tr.ttftMs)})` : ""} · 占比 ${sharePct}% · ${formatCompactTokens(totalTokens)} tok · ${tr.provider}/${tr.modelId}`
                : mode === "tokens"
                  ? `[${tr.slot}] ${totalTokens.toLocaleString()} tok (输入 ${(tr.inputTokens + tr.cacheWriteTokens).toLocaleString()} / 缓存 ${tr.cacheReadTokens.toLocaleString()} / 输出 ${tr.outputTokens.toLocaleString()}) · 占比 ${sharePct}% · ${tr.provider}/${tr.modelId}`
                  : `[${tr.slot}] 第 ${idx + 1}/${filteredTraces.length} 轮${tools.length > 0 ? ` · ${tools.length} 个工具` : ""} · ${formatDuration(tr.latencyMs)} · ${formatCompactTokens(totalTokens)} tok · ${tr.provider}/${tr.modelId}`;

            return (
              <button
                key={tr.id}
                type="button"
                onClick={() => {
                  setSelectedTraceId(tr.id);
                  const matching = ledgerEvents.find(
                    (ev) => ev.traceId === tr.id && ev.kind === "assistant",
                  );
                  setSelectedEventKey(matching?.key ?? null);
                  setInspectorOpen(true);
                }}
                style={{ flexGrow: weight, flexShrink: 0, flexBasis: 0, minWidth: 10 }}
                title={tooltipText}
                className={`flex h-full flex-col justify-between border-r border-border/50 px-0.5 py-1 transition-colors ${
                  isSelected ? "bg-primary/10 shadow-[inset_0_-2px_0_0_var(--primary)]" : "hover:bg-muted/35"
                }`}
              >
                <div className="flex h-2.5 items-center">
                  <span
                    className={`block h-2 w-full rounded-[2px] ${
                      tr.slot === "worker"
                        ? "bg-cyan-500/80"
                        : tr.slot === "curator"
                          ? "bg-emerald-500/80"
                          : tr.userPreview
                            ? "bg-sky-500/80"
                            : "bg-sky-500/35"
                    }`}
                  />
                </div>
                <div className="flex h-2.5 overflow-hidden rounded-[2px] bg-violet-500/20">
                  {mode === "duration" ? (
                    <>
                      <span
                        className="block h-full bg-violet-400/50"
                        style={{ width: `${ttftRatio * 100}%` }}
                      />
                      <span className="block h-full flex-1 bg-violet-500/85" />
                    </>
                  ) : mode === "tokens" ? (
                    <>
                      {cacheReadPct > 0 && (
                        <span
                          className="block h-full bg-emerald-400/80"
                          style={{ width: `${cacheReadPct}%` }}
                        />
                      )}
                      {uncachedInputPct > 0 && (
                        <span
                          className="block h-full bg-sky-400/80"
                          style={{ width: `${uncachedInputPct}%` }}
                        />
                      )}
                      <span
                        className="block h-full flex-1 bg-violet-500/85"
                        style={{ width: `${outputPct}%` }}
                      />
                    </>
                  ) : (
                    <span className="block h-full w-full bg-violet-500/75" />
                  )}
                </div>
                <div className="flex h-2.5 items-center">
                  {tools.length > 0 && (
                    <span className="block h-2 w-full rounded-[2px] bg-amber-500/85" />
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

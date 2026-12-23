import type { Dispatch, SetStateAction } from "react";
import {
  Database,
  Sparkles,
  Wrench,
} from "lucide-react";
import {
  SlotBadge,
} from "@/components/console/ConsolePrimitives";
import type { LiveTraceSnapshot, TurnTraceRecord } from "@/api";
import {
  type InspectorTab,
  type LedgerEvent,
  singleLine,
  formatTime,
  getKindBadge,
} from "./helpers";

interface TrajectoryLedgerProps {
  setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  showInputs: boolean;
  showModels: boolean;
  showRecall: boolean;
  showTools: boolean;
  slot: string;
  ledgerEvents: LedgerEvent[];
  selectedTrace: TurnTraceRecord | null;
  setSelectedEventKey: Dispatch<SetStateAction<string | null>>;
  setSelectedTraceId: Dispatch<SetStateAction<string | null>>;
  filteredLiveTraces: LiveTraceSnapshot[];
  liveNowMs: number;
  selectedEventKey: string | null;
  setInspectorTab: Dispatch<SetStateAction<InspectorTab>>;
}

export function TrajectoryLedger({ setInspectorOpen, showInputs, showModels, showRecall, showTools, slot, ledgerEvents, selectedTrace, setSelectedEventKey, setSelectedTraceId, filteredLiveTraces, liveNowMs, selectedEventKey, setInspectorTab }: TrajectoryLedgerProps) {
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto divide-y divide-border/50">
      {filteredLiveTraces.map((live) => {
        const elapsedSec = Math.max(0, Math.round((liveNowMs - live.startedAt) / 1000));
        const recentTools = live.toolCalls.slice(-3);
        return (
          <div
            key={live.id}
            className="flex flex-col gap-1 bg-sky-500/5 px-3 py-2 text-xs"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex h-4 shrink-0 items-center gap-1 rounded border border-sky-500/40 bg-sky-500/15 px-1.5 text-[10px] font-medium leading-none text-sky-700 dark:text-sky-300">
                <span className="size-1.5 animate-pulse rounded-full bg-sky-500" />
                运行中
              </span>
              <span className="truncate font-medium text-foreground">
                {live.userPreview ? singleLine(live.userPreview) : `[${live.slot}] 正在处理`}
              </span>
              <SlotBadge slot={live.slot} className="hidden h-4 px-1 text-[10px] sm:inline-flex" />
              <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                {live.provider}/{live.modelId} · {elapsedSec}s
              </span>
            </div>
            {(live.progressNote || recentTools.length > 0 || live.steps.length > 0) && (
              <div className="flex flex-wrap items-center gap-1.5 pl-1 text-[11px] text-muted-foreground">
                {live.progressNote && <span>{live.progressNote}</span>}
                {recentTools.length > 0 && (
                  <span className="inline-flex items-center gap-1 font-mono text-[10px] text-amber-600 dark:text-amber-300">
                    <Wrench className="size-2.5" />
                    {recentTools.join(" → ")}
                  </span>
                )}
                {live.steps.length > 0 && (
                  <span className="font-mono text-[10px] tabular-nums">
                    ({live.steps.length} steps)
                  </span>
                )}
              </div>
            )}
          </div>
        );
      })}
      {ledgerEvents.length === 0 && filteredLiveTraces.length === 0 ? (
        <div className="flex h-full min-h-32 items-center justify-center px-4 text-center text-xs text-muted-foreground">
          {!showInputs && !showRecall && !showTools && !showModels
            ? "已关闭所有事件类型过滤，请在上方开启至少一项。"
            : "当前筛选条件下暂无事件记录。"}
        </div>
      ) : (
        ledgerEvents.map((ev) => {
        const badge = getKindBadge(ev.kind, ev.slot);
        const isSelected =
          selectedEventKey === ev.key ||
          (selectedEventKey === null &&
            selectedTrace?.id === ev.traceId &&
            ev.kind === "assistant");

        return (
          <button
            key={ev.key}
            type="button"
            onClick={() => {
              setSelectedTraceId(ev.traceId);
              setSelectedEventKey(ev.key);
              setInspectorTab("overview");
              setInspectorOpen(true);
            }}
            className={`flex min-h-8 w-full min-w-0 items-center gap-2 overflow-hidden px-3 py-1.5 text-left text-xs transition-colors ${
              isSelected
                ? "bg-primary/10 text-foreground"
                : "hover:bg-muted/35 text-foreground/90"
            }`}
          >
            <span
              className={`inline-flex h-4 w-8 shrink-0 items-center justify-center rounded border text-[10px] font-medium leading-none ${badge.cls}`}
            >
              {badge.text}
            </span>

            {ev.kind === "tool" && (
              <Wrench className="size-3 shrink-0 text-amber-500" />
            )}
            {ev.kind === "assistant" && (
              <Sparkles className="size-3 shrink-0 text-violet-400" />
            )}
            {ev.kind === "recall" && (
              <Database className="size-3 shrink-0 text-emerald-500" />
            )}

            <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
              {ev.kind === "tool" ? (
                <>
                  <span className="shrink-0 font-mono text-[11px] font-medium text-foreground">
                    {ev.primaryText}
                  </span>
                  {ev.secondaryText && (
                    <span className="truncate font-mono text-[11px] text-muted-foreground">
                      {ev.secondaryText}
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span className="truncate text-xs text-foreground">
                    {ev.primaryText}
                  </span>
                  {ev.secondaryText && (
                    <span className="hidden shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground sm:inline">
                      · {ev.secondaryText}
                    </span>
                  )}
                </>
              )}
            </div>

            <SlotBadge slot={ev.slot} className="hidden h-4 px-1 text-[10px] sm:inline-flex" />

            <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
              {ev.meta} · {formatTime(ev.createdAt)}
            </span>
          </button>
        );
      }))}
    </div>
  );
}

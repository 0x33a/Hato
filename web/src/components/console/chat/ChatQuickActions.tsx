import type { Dispatch, SetStateAction, RefObject } from "react";
import {
  Activity,
  Database,
  MoreHorizontal,
  RefreshCw,
  Terminal,
} from "lucide-react";
import {
  api,
} from "@/api";
import {
  ApiBadge,
  SlotBadge,
} from "@/components/console/ConsolePrimitives";
import {
  Button,
} from "@/components/motion/button";
import {
  type ChatSessionRecord,
  type TurnTraceRecord,
} from "@/api";

interface ChatQuickActionsProps {
  historyState: "loading" | "error" | "ready";
  hoverMemoryOpen: boolean;
  hoverTraceOpen: boolean;
  latestTrace: TurnTraceRecord | null;
  loadHistory: (targetSessionId?: string | null) => Promise<void>;
  loadLatestTrace: () => Promise<void>;
  memoryRef: RefObject<HTMLDivElement | null>;
  traceRef: RefObject<HTMLDivElement | null>;
  moreMenuRef: RefObject<HTMLDivElement | null>;
  moreMenuOpen: boolean;
  onSelectSession: ((id: string | null) => void) | undefined;
  readonlySession: ChatSessionRecord | null;
  runSlashCommand: (rawCmd: string) => Promise<void>;
  selectedSessionId: string | null;
  setHoverMemoryOpen: Dispatch<SetStateAction<boolean>>;
  setHoverTraceOpen: Dispatch<SetStateAction<boolean>>;
  setMoreMenuOpen: Dispatch<SetStateAction<boolean>>;
  setSubTab: Dispatch<SetStateAction<"chat" | "trajectory" | "stats">>;
  slashBusy: boolean;
  streaming: boolean;
  summaryText: string;
  traceLoading: boolean;
}

export function ChatQuickActions({ historyState, hoverMemoryOpen, hoverTraceOpen, latestTrace, loadHistory, loadLatestTrace, memoryRef, traceRef, moreMenuRef, moreMenuOpen, onSelectSession, readonlySession, runSlashCommand, selectedSessionId, setHoverMemoryOpen, setHoverTraceOpen, setMoreMenuOpen, setSubTab, slashBusy, streaming, summaryText, traceLoading }: ChatQuickActionsProps) {
  return (
    <div className="ml-auto flex flex-wrap items-center gap-1">
      {readonlySession ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="h-7 px-2.5 text-xs"
          onClick={() => onSelectSession?.(null)}
        >
          回到当前会话
        </Button>
      ) : (
        <>
            {/* Click-toggled Popover: 查看 Trace */}
            <div ref={traceRef} className="sm:relative">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={hoverTraceOpen}
                className="hidden sm:inline-flex h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setHoverMemoryOpen(false);
                  setMoreMenuOpen(false);
                  setHoverTraceOpen((prev) => {
                    const next = !prev;
                    if (next) void loadLatestTrace();
                    return next;
                  });
                }}
              >
                <Activity className="size-3.5" />
                Trace
              </Button>

              {hoverTraceOpen && (
                <div className="absolute top-full inset-x-3 z-50 mt-1 rounded-lg border border-border bg-popover p-3 text-xs shadow-md sm:inset-x-auto sm:right-0 sm:w-[min(22rem,calc(100vw-2rem))]">
                  <div className="mb-2 flex items-center justify-between border-b border-border/70 pb-1.5">
                    <span className="font-medium text-foreground">最近一次调用 Trace</span>
                    <button
                      type="button"
                      onClick={() => {
                        setHoverTraceOpen(false);
                        setSubTab("trajectory");
                      }}
                      className="text-[11px] text-primary hover:underline"
                    >
                      查看完整轨迹 →
                    </button>
                  </div>
                  {traceLoading && !latestTrace ? (
                    <div className="py-3 text-center text-muted-foreground">读取中…</div>
                  ) : !latestTrace ? (
                    <div className="py-2 text-muted-foreground">当前会话暂无 Trace 记录</div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <SlotBadge slot={latestTrace.slot} className="h-4 px-1 text-[10px]" />
                        <span className="truncate font-mono text-[11px] text-foreground">
                          {latestTrace.provider}/{latestTrace.modelId}
                        </span>
                        <ApiBadge api={latestTrace.api} className="h-4 px-1 text-[10px]" />
                      </div>
                      <div className="grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                        <span>
                          命中率:{" "}
                          <strong className="text-foreground">
                            {(latestTrace.cacheHitRate * 100).toFixed(1)}%
                          </strong>
                        </span>
                        <span title={`${latestTrace.latencyMs}ms`}>
                          耗时:{" "}
                          <strong className="text-foreground">
                            {latestTrace.latencyMs >= 1000
                              ? `${(latestTrace.latencyMs / 1000).toFixed(1)}s`
                              : `${latestTrace.latencyMs}ms`}
                          </strong>
                        </span>
                        <span title={latestTrace.ttftMs !== null ? `${latestTrace.ttftMs}ms` : undefined}>
                          首字:{" "}
                          {latestTrace.ttftMs !== null
                            ? latestTrace.ttftMs >= 1000
                              ? `${(latestTrace.ttftMs / 1000).toFixed(1)}s`
                              : `${latestTrace.ttftMs}ms`
                            : "--"}
                        </span>
                        <span>
                          输出: {latestTrace.outputTokens} tok
                          {latestTrace.tps !== null ? ` (${latestTrace.tps.toFixed(0)}/s)` : ""}
                        </span>
                      </div>
                      {latestTrace.timeCardText && (
                        <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-words border-t border-border/60 pt-2 font-mono text-[10px] leading-relaxed text-muted-foreground">
                          {latestTrace.timeCardText}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Click-toggled Popover: 工作记忆摘要 */}
            <div ref={memoryRef} className="sm:relative">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={hoverMemoryOpen}
                className="hidden sm:inline-flex h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                disabled={streaming || slashBusy}
                onClick={() => {
                  setHoverTraceOpen(false);
                  setMoreMenuOpen(false);
                  setHoverMemoryOpen((prev) => !prev);
                }}
              >
                <Database className="size-3.5" />
                记忆
              </Button>

              {hoverMemoryOpen && (
                <div className="absolute top-full inset-x-3 z-50 mt-1 rounded-lg border border-border bg-popover p-3 text-xs shadow-md sm:inset-x-auto sm:right-0 sm:w-[min(20rem,calc(100vw-2rem))]">
                  <div className="mb-1.5 flex items-center justify-between border-b border-border/70 pb-1.5">
                    <span className="font-medium text-foreground">工作记忆摘要</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[11px]"
                      disabled={streaming || slashBusy}
                      onClick={() => {
                        setHoverMemoryOpen(false);
                        void runSlashCommand("/compact");
                      }}
                    >
                      立即压缩
                    </Button>
                  </div>
                  {summaryText.trim() ? (
                    <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-foreground">
                      {summaryText}
                    </p>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">
                      暂无工作记忆摘要
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* More maintenance actions menu */}
            <div ref={moreMenuRef} className="relative">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="更多会话操作"
                title="更多会话操作"
                aria-expanded={moreMenuOpen}
                className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setHoverTraceOpen(false);
                  setHoverMemoryOpen(false);
                  setMoreMenuOpen((prev) => !prev);
                }}
              >
                <MoreHorizontal className="size-4" />
              </Button>

              {moreMenuOpen && (
                <div className="absolute right-0 top-full z-50 mt-1 w-40 rounded-lg border border-border bg-popover p-1 text-xs shadow-md">
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-2.5 hover:bg-muted sm:hidden"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setHoverTraceOpen(true);
                      void loadLatestTrace();
                    }}
                  >
                    <Activity className="size-3.5" />最近调用 Trace
                  </button>
                  <button
                    type="button"
                    disabled={streaming || slashBusy}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-2.5 hover:bg-muted disabled:opacity-50 sm:hidden"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setHoverMemoryOpen(true);
                    }}
                  >
                    <Database className="size-3.5" />工作记忆
                  </button>
                  <button
                    type="button"
                    disabled={historyState === "loading" || streaming}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void loadHistory(selectedSessionId);
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`size-3.5 text-muted-foreground ${historyState === "loading" ? "animate-spin" : ""}`}
                    />
                    刷新记录
                  </button>
                  <button
                    type="button"
                    disabled={streaming || slashBusy}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void runSlashCommand("/new");
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
                  >
                    <Terminal className="size-3.5" />
                    清空上下文
                  </button>
                </div>
              )}
            </div>
          </>
        )}
        {readonlySession && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
            disabled={historyState === "loading" || streaming}
            onClick={() => void loadHistory(selectedSessionId)}
          >
            <RefreshCw
              className={`size-3.5 ${historyState === "loading" ? "animate-spin" : ""}`}
            />
            刷新记录
          </Button>
        )}
    </div>
  );
}

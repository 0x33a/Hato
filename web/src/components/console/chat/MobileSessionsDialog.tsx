import type { Dispatch, SetStateAction } from "react";
import {
  History,
  X,
} from "lucide-react";
import {
  type ChatSessionRecord,
} from "@/api";

interface MobileSessionsDialogProps {
  onSelectSession: ((id: string | null) => void) | undefined;
  selectedSessionId: string | null;
  sessions: ChatSessionRecord[];
  setMobileSessionsOpen: Dispatch<SetStateAction<boolean>>;
}

export function MobileSessionsDialog({ onSelectSession, selectedSessionId, sessions, setMobileSessionsOpen }: MobileSessionsDialogProps) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="会话记录"
      className="fixed inset-0 z-50 flex items-end justify-center bg-background/80 backdrop-blur-xs sm:items-center sm:p-4 lg:hidden"
      onClick={() => setMobileSessionsOpen(false)}
    >
      <div
        className="flex max-h-[75dvh] w-full flex-col overflow-hidden rounded-t-xl border border-border bg-popover shadow-lg sm:max-w-md sm:rounded-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border/80 px-4 py-3">
          <div className="flex items-center gap-2 text-xs font-medium text-foreground">
            <History className="size-3.5 text-muted-foreground" />
            <span>会话记录</span>
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {sessions.length + 1}
            </span>
          </div>
          <button
            type="button"
            aria-label="关闭会话记录"
            onClick={() => setMobileSessionsOpen(false)}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2.5">
          <button
            type="button"
            onClick={() => {
              onSelectSession?.(null);
              setMobileSessionsOpen(false);
            }}
            className={`flex w-full items-center justify-between rounded-md px-3 py-2 text-left text-xs transition-colors ${
              selectedSessionId === null
                ? "bg-muted font-medium text-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            }`}
          >
            <span className="truncate">当前会话</span>
            <span className="size-2 shrink-0 rounded-full bg-emerald-500" />
          </button>

          {sessions.length === 0 ? (
            <p className="px-3 py-4 text-center text-xs text-muted-foreground/75">
              暂无历史会话记录
            </p>
          ) : (
            sessions.map((sess) => {
              const isSel = selectedSessionId === sess.id;
              const endedDate = new Date(sess.endedAt);
              const shortDate = Number.isNaN(endedDate.getTime())
                ? "--"
                : endedDate.toLocaleDateString("zh-CN", {
                    month: "2-digit",
                    day: "2-digit",
                  });
              return (
                <button
                  key={sess.id}
                  type="button"
                  onClick={() => {
                    onSelectSession?.(sess.id);
                    setMobileSessionsOpen(false);
                  }}
                  className={`flex w-full flex-col gap-0.5 rounded-md px-3 py-2 text-left transition-colors ${
                    isSel
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  }`}
                >
                  <span className="truncate text-xs font-medium">{sess.title}</span>
                  <div className="flex items-center justify-between font-mono text-[11px] text-muted-foreground/80">
                    <span>{shortDate}</span>
                    <span>{sess.messageCount}条 · 只读</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

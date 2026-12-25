import { AlertTriangle, CheckCircle2, ChevronDown, Loader2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { AppConfirmCard, AppLibraryItem, AppMediaRef, AppTaskCard } from "@hato/protocol";
import {
  formatCountdown,
  formatElapsed,
  formatShortDateGroup,
  formatShortFingerprint,
} from "../lib/format.js";
import type { ConnectionState } from "../lib/pqc-ws.js";
import { MediaImage } from "./MediaImage.js";

export function ActivityTab({
  activeTasks,
  nowMs,
  onAbort,
}: {
  activeTasks: AppTaskCard[];
  nowMs: number;
  onAbort: (ticketId: string) => void;
}) {
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);

  const groupedTasks = useMemo(() => {
    const groups = new Map<string, AppTaskCard[]>();
    for (const task of activeTasks) {
      const key = formatShortDateGroup(task.updated_at || task.started_at, nowMs);
      const list = groups.get(key) ?? [];
      list.push(task);
      groups.set(key, list);
    }
    return Array.from(groups.entries());
  }, [activeTasks, nowMs]);

  if (groupedTasks.length === 0) {
    return (
      <div className="py-12 text-center text-xs text-[var(--text-muted)]">
        暂无进行中或近期任务
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {groupedTasks.map(([dateLabel, items]) => {
        const collapsed = Boolean(collapsedGroups[dateLabel]);
        return (
          <div key={dateLabel} className="space-y-2">
            <button
              type="button"
              onClick={() =>
                setCollapsedGroups((prev) => ({ ...prev, [dateLabel]: !prev[dateLabel] }))
              }
              className="flex w-full items-center justify-between px-1 py-1 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)]"
            >
              <span>{dateLabel}</span>
              <ChevronDown className={`size-3.5 transition-transform ${collapsed ? "-rotate-90" : ""}`} />
            </button>
            {!collapsed && (
              <div className="space-y-1.5">
                {items.map((task) => {
                  const running = task.status === "running" || task.status === "queued";
                  const done = task.status === "done";
                  const expanded = expandedTaskId === task.ticket_id;
                  return (
                    <div
                      key={task.ticket_id}
                      className="rounded-xl border border-[var(--border)] bg-[var(--surface)]/70 transition hover:border-[var(--border-strong)]"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedTaskId((prev) => (prev === task.ticket_id ? null : task.ticket_id))
                        }
                        className="flex w-full items-start gap-2.5 p-2.5 text-left"
                      >
                        {running ? (
                          <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-[var(--accent)]" />
                        ) : done ? (
                          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-[var(--ok)]" />
                        ) : (
                          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--amber)]" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-[var(--text)]">
                            {task.title}
                          </div>
                          <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                            {task.stage_text}
                          </div>
                          <div className="mt-1 flex items-center gap-2 font-mono text-[10px] text-[var(--text-muted)]">
                            {running && <span>{formatElapsed(task.started_at, nowMs)}</span>}
                            {task.origin_channel !== "app" && (
                              <span>{task.origin_channel.toUpperCase()}</span>
                            )}
                          </div>
                        </div>
                      </button>
                      {expanded && task.can_abort && (
                        <div className="flex justify-end border-t border-[var(--border)] px-2.5 py-2">
                          <button
                            type="button"
                            onClick={() => onAbort(task.ticket_id)}
                            className="h-7 rounded-lg px-2.5 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                          >
                            中止任务
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ApprovalsTab({
  confirmations,
  nowMs,
  onRespond,
}: {
  confirmations: AppConfirmCard[];
  nowMs: number;
  onRespond: (ticketId: string, approved: boolean, token: string) => void;
}) {
  if (confirmations.length === 0) {
    return (
      <div className="py-12 text-center text-xs text-[var(--text-muted)]">
        当前没有待确认事项
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {confirmations.map((c) => (
        <div
          key={c.ticket_id}
          className="space-y-2.5 rounded-2xl border border-[var(--amber-border)] bg-[var(--amber-soft)] p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-medium text-[var(--text)]">{c.title}</span>
            {c.expires_at && (
              <span className="shrink-0 font-mono text-[10px] text-[var(--amber)]">
                {formatCountdown(c.expires_at, nowMs)}
              </span>
            )}
          </div>
          <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
            {c.prompt_text}
          </p>
          {c.diff && c.diff.length > 0 && (
            <div className="space-y-1 rounded-xl border border-[var(--border)] bg-[var(--rail)] p-2 font-mono text-[10px]">
              {c.diff.map((d, idx) => (
                <div key={idx} className="truncate">
                  <span className="text-[var(--text-muted)]">{d.field}: </span>
                  <span className="text-[var(--danger)]">{d.before}</span>
                  <span className="text-[var(--text-muted)]"> → </span>
                  <span className="text-[var(--ok)]">{d.after}</span>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => onRespond(c.ticket_id, false, c.confirm_token)}
              className="h-8 rounded-full border border-[var(--border-strong)] px-3 text-xs text-[var(--text)] transition hover:bg-[var(--surface)]"
            >
              拒绝
            </button>
            <button
              type="button"
              onClick={() => onRespond(c.ticket_id, true, c.confirm_token)}
              className="h-8 rounded-full bg-[var(--user-bg)] px-3 text-xs font-medium text-[var(--user-text)] transition hover:bg-[var(--user-bg-hover)]"
            >
              允许
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

export function LibraryQuickTab({
  items,
  onOpenMedia,
  onOpenNote,
}: {
  items: AppLibraryItem[];
  onOpenMedia: (media: AppMediaRef) => void;
  onOpenNote: (id: string) => void;
}) {
  const images = items.filter((x) => x.media).slice(0, 6);
  const notes = items.filter((x) => !x.media).slice(0, 5);

  if (images.length === 0 && notes.length === 0) {
    return <div className="py-12 text-center text-xs text-[var(--text-muted)]">暂无收藏内容</div>;
  }

  return (
    <div className="space-y-4">
      {images.length > 0 && (
        <div className="grid grid-cols-2 gap-2">
          {images.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => item.media && onOpenMedia(item.media)}
              className="aspect-square overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] transition hover:border-[var(--border-strong)]"
            >
              {item.media && (
                <MediaImage
                  mediaId={item.media.media_id}
                  alt={item.title}
                  variant={item.media.has_thumb ? "thumb" : undefined}
                  className="size-full object-cover"
                />
              )}
            </button>
          ))}
        </div>
      )}
      {notes.length > 0 && (
        <div className="divide-y divide-[var(--border)] overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)]/60">
          {notes.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onOpenNote(item.id)}
              className="block w-full px-3 py-2.5 text-left transition hover:bg-[var(--surface)]"
            >
              <div className="truncate text-xs font-medium text-[var(--text)]">
                {item.title || item.summary}
              </div>
              <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                {item.summary}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function SecurityTab({
  connState,
  insecureHttp,
  serverPubkeyFp,
  deviceCount,
  onOpenSettings,
  onDismissHttpWarning,
}: {
  connState: ConnectionState;
  insecureHttp: boolean;
  serverPubkeyFp: string;
  deviceCount: number;
  onOpenSettings: () => void;
  onDismissHttpWarning: () => void;
}) {
  return (
    <div className="space-y-3 text-xs">
      {insecureHttp && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 py-2 text-[var(--amber)]">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>当前为明文 HTTP 连接</span>
          </div>
          <button
            type="button"
            onClick={onDismissHttpWarning}
            className="shrink-0 text-[11px] underline-offset-2 hover:underline"
          >
            不再提示
          </button>
        </div>
      )}
      <div className="divide-y divide-[var(--border)] overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)]/60">
        <div className="flex items-center justify-between px-3 py-2.5">
          <span className="text-[var(--text-secondary)]">加密协议</span>
          <span className="font-mono text-[11px] text-[var(--text)]">hybrid-pqc-v1</span>
        </div>
        <div className="flex items-center justify-between px-3 py-2.5">
          <span className="text-[var(--text-secondary)]">连接状态</span>
          <span className="text-[var(--text)]">
            {connState === "connected" ? "已连接" : connState === "reconnecting" ? "重连中" : "离线"}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2.5">
          <span className="text-[var(--text-secondary)]">服务端指纹</span>
          <span className="font-mono text-[11px] text-[var(--text)]">
            {formatShortFingerprint(serverPubkeyFp)}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2.5">
          <span className="text-[var(--text-secondary)]">已配对设备</span>
          <span className="font-mono text-[11px] text-[var(--text)]">{deviceCount}</span>
        </div>
      </div>
      <button
        type="button"
        onClick={onOpenSettings}
        className="h-9 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] text-xs font-medium text-[var(--text)] transition hover:border-[var(--border-strong)]"
      >
        打开设置
      </button>
    </div>
  );
}

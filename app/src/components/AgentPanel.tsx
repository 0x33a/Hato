import {
  AlertTriangle,
  BookMarked,
  CheckCircle2,
  ChevronDown,
  ListTodo,
  Loader2,
  Lock,
  ShieldAlert,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  formatCountdown,
  formatElapsed,
  formatShortDateGroup,
  formatShortFingerprint,
} from "../lib/format.js";
import { isInsecureRemoteHttp } from "../lib/identity.js";
import { useHatoApp, type PanelTab } from "../state/AppContext.js";
import { MediaImage } from "./MediaImage.js";

export function AgentPanel() {
  const {
    panelOpen,
    setPanelOpen,
    panelTab,
    setPanelTab,
    companionName,
    companionAvatarMediaId,
    presence,
    connState,
    activeTurn,
    activeTasks,
    pendingConfirmations,
    respondConfirmation,
    abortTask,
    libraryItems,
    setLightboxMedia,
    setActiveView,
    setSelectedLibraryId,
    pairing,
    devices,
  } = useHatoApp();

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);

  const hasLiveTimer =
    activeTasks.some((t) => t.status === "running" || t.status === "queued") ||
    pendingConfirmations.some((c) => Boolean(c.expires_at));

  useEffect(() => {
    if (!panelOpen || !hasLiveTimer) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [panelOpen, hasLiveTimer]);

  const statusLine = useMemo(() => {
    if (connState === "reconnecting" || connState === "connecting") return "重连中…";
    if (activeTurn) return activeTurn.label || (activeTurn.phase === "thinking" ? "正在思考" : "正在回复");
    if (pendingConfirmations.length > 0) return `有 ${pendingConfirmations.length} 项待确认`;
    const running = activeTasks.find((t) => t.status === "running");
    if (running) return running.title;
    if (presence === "thinking") return "正在思考";
    if (presence === "working") return "处理中";
    return "待命中";
  }, [connState, activeTurn, pendingConfirmations.length, activeTasks, presence]);

  const groupedTasks = useMemo(() => {
    const groups = new Map<string, typeof activeTasks>();
    for (const task of activeTasks) {
      const key = formatShortDateGroup(task.updated_at || task.started_at, nowMs);
      const list = groups.get(key) ?? [];
      list.push(task);
      groups.set(key, list);
    }
    return Array.from(groups.entries());
  }, [activeTasks, nowMs]);

  if (!panelOpen) return null;

  const insecureHttp = pairing ? isInsecureRemoteHttp(pairing.serverUrl) : false;
  const libImages = libraryItems.filter((x) => x.media).slice(0, 6);
  const libNotes = libraryItems.filter((x) => !x.media).slice(0, 5);

  const tabs: Array<{ id: PanelTab; icon: typeof ListTodo; label: string; badge?: "amber" }> = [
    { id: "activity", icon: ListTodo, label: "活动与任务" },
    {
      id: "approvals",
      icon: ShieldAlert,
      label: "待确认审批",
      badge: pendingConfirmations.length > 0 ? "amber" : undefined,
    },
    { id: "library", icon: BookMarked, label: "小本本速览" },
    { id: "security", icon: Lock, label: "连接与安全" },
  ];

  return (
    <aside
      aria-label="小鸠状态面板"
      className="fixed inset-0 z-50 flex flex-col border-l border-[var(--border)] bg-[var(--panel)] md:inset-y-0 md:left-auto md:w-[320px] md:shadow-2xl lg:static lg:z-auto lg:w-[320px] lg:shrink-0 lg:shadow-none"
    >
      {/* Close button */}
      <div className="flex h-12 items-center justify-end px-3">
        <button
          type="button"
          aria-label="收起状态面板"
          onClick={() => setPanelOpen(false)}
          className="flex size-8 items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--surface)] hover:text-[var(--text)]"
        >
          <X className="size-4" />
        </button>
      </div>

      {/* Centered avatar & truthful status */}
      <div className="flex flex-col items-center px-5 pb-5">
        <div className="mb-3 flex size-24 items-center justify-center overflow-hidden rounded-full border border-[var(--border)] bg-[var(--surface)] text-2xl font-medium text-[var(--accent)]">
          {companionAvatarMediaId ? (
            <MediaImage
              mediaId={companionAvatarMediaId}
              alt={companionName}
              className="size-full object-cover"
            />
          ) : (
            <span>鸠</span>
          )}
        </div>
        <h2 className="text-[18px] font-medium text-[var(--text)]">{companionName}</h2>
        <div className="mt-1 inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
          {(activeTurn || connState === "reconnecting" || connState === "connecting") && (
            <Loader2 className="size-3 animate-spin text-[var(--accent)]" />
          )}
          <span className={pendingConfirmations.length > 0 && !activeTurn ? "text-[var(--amber)]" : ""}>
            {statusLine}
          </span>
        </div>
      </div>

      {/* 4-tab pill bar */}
      <div className="px-4 pb-3">
        <div className="grid grid-cols-4 gap-1 rounded-2xl border border-[var(--border)] bg-[var(--rail)] p-1">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = panelTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                title={tab.label}
                aria-label={tab.label}
                onClick={() => setPanelTab(tab.id)}
                className={`relative flex h-8 items-center justify-center rounded-xl transition ${
                  active
                    ? "bg-[var(--surface-elevated)] text-[var(--text)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text)]"
                }`}
              >
                <Icon className="size-4" strokeWidth={1.6} />
                {tab.badge === "amber" && (
                  <span className="absolute top-1.5 right-2.5 size-1.5 rounded-full bg-[var(--amber)]" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab content */}
      <div className="hato-scroll flex-1 overflow-y-auto px-4 pb-6">
        {panelTab === "activity" && (
          <div className="space-y-4">
            {groupedTasks.length === 0 ? (
              <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                暂无进行中或近期任务
              </div>
            ) : (
              groupedTasks.map(([dateLabel, items]) => {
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
                      <ChevronDown
                        className={`size-3.5 transition-transform ${collapsed ? "-rotate-90" : ""}`}
                      />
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
                                  setExpandedTaskId((prev) =>
                                    prev === task.ticket_id ? null : task.ticket_id,
                                  )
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
                                    onClick={() => void abortTask(task.ticket_id)}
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
              })
            )}
          </div>
        )}

        {panelTab === "approvals" && (
          <div className="space-y-3">
            {pendingConfirmations.length === 0 ? (
              <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                当前没有待确认事项
              </div>
            ) : (
              pendingConfirmations.map((c) => (
                <div
                  key={c.ticket_id}
                  className="space-y-2.5 rounded-2xl border border-[var(--amber-border)] bg-[var(--amber-soft)] p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-medium text-[var(--text)]">
                      {c.title}
                    </span>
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
                      onClick={() =>
                        void respondConfirmation(c.ticket_id, false, c.confirm_token)
                      }
                      className="h-8 rounded-full border border-[var(--border-strong)] px-3 text-xs text-[var(--text)] transition hover:bg-[var(--surface)]"
                    >
                      拒绝
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void respondConfirmation(c.ticket_id, true, c.confirm_token)
                      }
                      className="h-8 rounded-full bg-[var(--user-bg)] px-3 text-xs font-medium text-[var(--user-text)] transition hover:bg-[var(--user-bg-hover)]"
                    >
                      允许这次
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {panelTab === "library" && (
          <div className="space-y-4">
            {libImages.length > 0 && (
              <div className="grid grid-cols-2 gap-2">
                {libImages.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => item.media && setLightboxMedia(item.media)}
                    className="aspect-square overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] transition hover:border-[var(--border-strong)]"
                  >
                    {item.media && (
                      <MediaImage
                        mediaId={item.media.media_id}
                        alt={item.title}
                        className="size-full object-cover"
                      />
                    )}
                  </button>
                ))}
              </div>
            )}
            {libNotes.length > 0 && (
              <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--surface)]/60">
                {libNotes.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSelectedLibraryId(item.id);
                      setActiveView("library");
                    }}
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
            {libImages.length === 0 && libNotes.length === 0 && (
              <div className="py-12 text-center text-xs text-[var(--text-muted)]">暂无收藏内容</div>
            )}
          </div>
        )}

        {panelTab === "security" && (
          <div className="space-y-3 text-xs">
            {insecureHttp && (
              <div className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 py-2 text-[var(--amber)]">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>当前为明文 HTTP 连接</span>
              </div>
            )}
            <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--surface)]/60">
              <div className="flex items-center justify-between px-3 py-2.5">
                <span className="text-[var(--text-secondary)]">加密套件</span>
                <span className="font-mono text-[11px] text-[var(--text)]">hybrid-pqc-v1</span>
              </div>
              <div className="flex items-center justify-between px-3 py-2.5">
                <span className="text-[var(--text-secondary)]">连接状态</span>
                <span className="text-[var(--text)]">
                  {connState === "connected" ? "已连接" : connState === "reconnecting" ? "重连中" : "未连接"}
                </span>
              </div>
              <div className="flex items-center justify-between px-3 py-2.5">
                <span className="text-[var(--text-secondary)]">服务端指纹</span>
                <span className="font-mono text-[11px] text-[var(--text)]">
                  {formatShortFingerprint(pairing?.serverPubkeyFp ?? "")}
                </span>
              </div>
              <div className="flex items-center justify-between px-3 py-2.5">
                <span className="text-[var(--text-secondary)]">已配对设备</span>
                <span className="font-mono text-[11px] text-[var(--text)]">{devices.length}</span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setActiveView("settings")}
              className="h-9 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] text-xs font-medium text-[var(--text)] transition hover:border-[var(--border-strong)]"
            >
              管理设备与设置
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}

import { BookMarked, ListTodo, Loader2, Lock, PanelRightClose, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { isInsecureRemoteHttp } from "../lib/identity.js";
import { useAppData } from "../state/AppDataContext.js";
import { useConnection } from "../state/ConnectionContext.js";
import { useHatoUi, type PanelTab } from "../state/UiContext.js";
import { ActivityTab, ApprovalsTab, LibraryQuickTab, SecurityTab } from "./AgentPanelTabs.js";
import { MediaImage } from "./MediaImage.js";

export function AgentPanel() {
  const {
    panelOpen,
    setPanelOpen,
    panelTab,
    setPanelTab,
    setLightboxMedia,
    setActiveView,
    setSelectedLibraryId,
    httpWarningDismissed,
    dismissHttpWarning,
  } = useHatoUi();
  const {
    companionName,
    companionAvatarMediaId,
    presence,
    connState,
    pairing,
  } = useConnection();
  const {
    activeTurn,
    activeTasks,
    pendingConfirmations,
    respondConfirmation,
    abortTask,
    libraryItems,
    devices,
  } = useAppData();

  const [nowMs, setNowMs] = useState(() => Date.now());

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

  const insecureHttp = pairing ? isInsecureRemoteHttp(pairing.serverUrl) : false;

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
    <>
      {panelOpen && (
        <div
          aria-hidden="true"
          onClick={() => setPanelOpen(false)}
          className="hato-anim-backdrop fixed inset-0 z-40 bg-black/35 backdrop-blur-[2px] lg:hidden"
        />
      )}
      <aside
        aria-label="小鸠状态面板"
        aria-hidden={!panelOpen}
        className={`hato-ease fixed inset-0 z-50 flex flex-col overflow-hidden bg-[var(--panel)] transition-[width,opacity,transform] duration-200 md:inset-y-0 md:left-auto md:w-[320px] md:shadow-2xl lg:static lg:z-auto lg:shrink-0 lg:shadow-none ${
          panelOpen
            ? "pointer-events-auto translate-x-0 border-l border-[var(--border)] opacity-100 lg:w-[320px]"
            : "pointer-events-none translate-x-full border-l-0 opacity-0 lg:w-0 lg:translate-x-0"
        }`}
      >
        <div className="flex h-full w-full shrink-0 flex-col md:w-[320px]">
          <div
            data-tauri-drag-region
            className="flex h-12 shrink-0 items-center justify-between border-b border-[var(--border)]/70 px-4"
          >
            <span className="text-[13px] font-medium text-[var(--text-secondary)]">状态</span>
            <button
              type="button"
              aria-label="收起状态面板"
              title="收起状态面板"
              onClick={() => setPanelOpen(false)}
              className="flex size-8 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--surface)] hover:text-[var(--text)] active:scale-95"
            >
              <PanelRightClose className="size-[17px]" strokeWidth={1.7} />
            </button>
          </div>

          <div className="flex flex-col items-center px-5 pt-5 pb-4">
            <div className="mb-2.5 flex size-20 items-center justify-center overflow-hidden rounded-full border border-[var(--border)] bg-[var(--surface)] text-2xl font-medium text-[var(--accent)]">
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
                    className={`relative flex h-8 items-center justify-center rounded-xl transition-all duration-150 active:scale-95 ${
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

          <div className="hato-scroll flex-1 overflow-y-auto px-4 pb-6">
            <div key={panelTab} className="hato-anim-view">
              {panelTab === "activity" && (
                <ActivityTab
                  activeTasks={activeTasks}
                  nowMs={nowMs}
                  onAbort={(id) => void abortTask(id)}
                />
              )}
              {panelTab === "approvals" && (
                <ApprovalsTab
                  confirmations={pendingConfirmations}
                  nowMs={nowMs}
                  onRespond={(id, ok, tok) => void respondConfirmation(id, ok, tok)}
                />
              )}
              {panelTab === "library" && (
                <LibraryQuickTab
                  items={libraryItems}
                  onOpenMedia={setLightboxMedia}
                  onOpenNote={(id) => {
                    setSelectedLibraryId(id);
                    setActiveView("library");
                  }}
                />
              )}
              {panelTab === "security" && (
                <SecurityTab
                  connState={connState}
                  insecureHttp={insecureHttp && !httpWarningDismissed}
                  serverPubkeyFp={pairing?.serverPubkeyFp ?? ""}
                  deviceCount={devices.length}
                  onOpenSettings={() => setActiveView("settings")}
                  onDismissHttpWarning={dismissHttpWarning}
                />
              )}
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}

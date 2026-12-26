import {
  AlertTriangle,
  BookMarked,
  ExternalLink,
  Lightbulb,
  LogOut,
  MessageCircle,
  Search,
  SlidersHorizontal,
  User,
} from "lucide-react";
import { useState } from "react";
import { readConfiguredConsoleUrl } from "../lib/identity.js";
import { useAppData } from "../state/AppDataContext.js";
import { useConnection } from "../state/ConnectionContext.js";
import { useHatoUi, type AppView } from "../state/UiContext.js";
import { PortalPopover } from "./PortalPopover.js";

interface NavItem {
  id: AppView | "search";
  label: string;
  icon: typeof MessageCircle;
}

const NAV_ITEMS: NavItem[] = [
  { id: "chat", label: "对话", icon: MessageCircle },
  { id: "search", label: "搜索", icon: Search },
  { id: "library", label: "小本本", icon: BookMarked },
  { id: "feed", label: "动态", icon: Lightbulb },
];

export function IconRail() {
  const { activeView, setActiveView, setSearchOpen, pushToast } = useHatoUi();
  const { unreadFeedCount, pendingConfirmations } = useAppData();
  const { platformKind, pairing, connState, bridge, unpairLocal } = useConnection();
  const [hoverTip, setHoverTip] = useState<{ label: string; top: number; left: number } | null>(
    null,
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<DOMRect | null>(null);
  const [confirmUnpair, setConfirmUnpair] = useState(false);

  const isDesktop = platformKind === "tauri-desktop";

  const handleSelect = (id: AppView | "search") => {
    if (id === "search") {
      setSearchOpen(true);
      return;
    }
    setActiveView(id);
  };

  const configuredConsoleUrl = readConfiguredConsoleUrl();

  const handleOpenConsole = () => {
    setMenuOpen(false);
    if (!configuredConsoleUrl) {
      pushToast("请先在设置中填写运维控制台地址", "info");
      setActiveView("settings");
      return;
    }
    void bridge.system.openExternalUrl(configuredConsoleUrl).catch((err) => {
      pushToast(err instanceof Error ? err.message : "打开控制台失败", "danger");
    });
  };

  const renderBtn = (item: NavItem, isMobile = false) => {
    const Icon = item.icon;
    const isActive = item.id !== "search" && activeView === item.id;
    const showFeedBadge = item.id === "feed" && unreadFeedCount > 0;
    const showWarnDot = item.id === "chat" && pendingConfirmations.length > 0 && activeView !== "chat";

    return (
      <button
        key={item.id}
        type="button"
        aria-label={item.label}
        aria-current={isActive ? "page" : undefined}
        onClick={() => handleSelect(item.id)}
        onMouseEnter={(e) => {
          if (isMobile) return;
          const r = e.currentTarget.getBoundingClientRect();
          setHoverTip({ label: item.label, top: r.top + r.height / 2, left: r.right + 10 });
        }}
        onMouseLeave={() => setHoverTip(null)}
        className={`relative flex items-center justify-center rounded-xl transition-all duration-150 active:scale-95 ${
          isMobile ? "h-10 flex-1" : "size-10"
        } ${
          isActive
            ? "bg-[var(--accent-soft)] text-[var(--accent)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--surface)] hover:text-[var(--text)]"
        }`}
      >
        <Icon className="size-[19px]" strokeWidth={1.6} />
        {showFeedBadge && (
          <span className="absolute top-1.5 right-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--user-bg)] px-1 text-[10px] font-medium leading-none text-[var(--user-text)]">
            {unreadFeedCount > 99 ? "99+" : unreadFeedCount}
          </span>
        )}
        {showWarnDot && (
          <span className="absolute top-2 right-2 flex size-2 items-center justify-center rounded-full bg-[var(--amber)]" />
        )}
      </button>
    );
  };

  let serverHost = "";
  if (pairing?.serverUrl) {
    try {
      serverHost = new URL(pairing.serverUrl).host;
    } catch {
      serverHost = pairing.serverUrl;
    }
  }

  return (
    <>
      {/* Desktop rail: 76px on Tauri macOS gives traffic lights clean breathing room inside the rail */}
      <aside
        className={`hidden h-full shrink-0 flex-col items-center justify-between border-r border-[var(--border)] bg-[var(--rail)] pb-3 md:flex ${
          isDesktop ? "w-[76px]" : "w-[62px] pt-3"
        }`}
        aria-label="主导航"
      >
        <div className="flex w-full flex-col items-center">
          {isDesktop && <div data-tauri-drag-region className="h-12 w-full shrink-0" />}
          <div className="flex flex-col items-center gap-2 pt-2">
            {NAV_ITEMS.map((item) => renderBtn(item))}
          </div>
        </div>

        <div className="flex flex-col items-center gap-2">
          {pendingConfirmations.length > 0 && activeView === "chat" && (
            <span className="sr-only" aria-live="polite">
              <AlertTriangle className="size-3" />
            </span>
          )}
          <button
            type="button"
            aria-label="账户与设置"
            aria-expanded={menuOpen}
            onClick={(e) => {
              setHoverTip(null);
              setMenuAnchor(e.currentTarget.getBoundingClientRect());
              setMenuOpen((prev) => !prev);
            }}
            onMouseEnter={(e) => {
              if (menuOpen) return;
              const r = e.currentTarget.getBoundingClientRect();
              setHoverTip({ label: "设置", top: r.top + r.height / 2, left: r.right + 10 });
            }}
            onMouseLeave={() => setHoverTip(null)}
            className={`relative flex size-9 items-center justify-center rounded-full border transition-all duration-150 active:scale-95 ${
              activeView === "settings" || menuOpen
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                : "border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text-secondary)] hover:text-[var(--text)]"
            }`}
          >
            <User className="size-4" strokeWidth={1.7} />
            <span
              aria-hidden="true"
              className={`absolute right-0 bottom-0 size-2.5 rounded-full border-2 border-[var(--rail)] ${
                connState === "connected"
                  ? "bg-[var(--ok)]"
                  : connState === "connecting" || connState === "reconnecting"
                    ? "bg-[var(--amber)]"
                    : "bg-[var(--danger)]"
              }`}
            />
          </button>
        </div>
      </aside>

      {/* Cue-style account & quick actions popover */}
      <PortalPopover
        open={menuOpen}
        anchorRect={menuAnchor}
        onClose={() => {
          setMenuOpen(false);
          setConfirmUnpair(false);
        }}
        align="left"
        placement="top"
        offset={10}
        width={236}
      >
        <div className="p-2">
          <div className="mb-1.5 rounded-xl bg-[var(--panel)]/80 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-xs font-medium text-[var(--text)]">
                {pairing?.deviceName || "Hato"}
              </span>
              {connState === "connected" ? (
                <span className="shrink-0 text-[11px] text-[var(--text-muted)]">已连接</span>
              ) : (
                <span
                  className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                    connState === "reconnecting"
                      ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                      : "bg-[var(--danger-soft)] text-[var(--danger)]"
                  }`}
                >
                  {connState === "reconnecting" ? "重连中" : "离线"}
                </span>
              )}
            </div>
            {serverHost && (
              <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                {serverHost}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              setConfirmUnpair(false);
              setActiveView("settings");
            }}
            className="flex h-9 w-full items-center gap-2.5 rounded-xl px-2.5 text-xs text-[var(--text)] transition hover:bg-[var(--surface)]"
          >
            <SlidersHorizontal className="size-3.5 text-[var(--text-secondary)]" />
            <span className="flex-1 text-left">设置</span>
            <span className="font-mono text-[10px] text-[var(--text-muted)]">⌘,</span>
          </button>

          {configuredConsoleUrl && (
            <button
              type="button"
              onClick={() => {
                setConfirmUnpair(false);
                handleOpenConsole();
              }}
              className="flex h-9 w-full items-center gap-2.5 rounded-xl px-2.5 text-xs text-[var(--text)] transition hover:bg-[var(--surface)]"
            >
              <ExternalLink className="size-3.5 text-[var(--text-secondary)]" />
              <span className="flex-1 text-left">打开运维控制台</span>
            </button>
          )}

          <div className="my-1 border-t border-[var(--border)]" />

          {confirmUnpair ? (
            <div className="flex items-center justify-between gap-2 px-2 py-1">
              <span className="text-[11px] text-[var(--text-secondary)]">确认解除？</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setConfirmUnpair(false)}
                  className="h-7 rounded-full border border-[var(--border)] px-2.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setConfirmUnpair(false);
                    void unpairLocal();
                  }}
                  className="h-7 rounded-full bg-[var(--danger)] px-2.5 text-[11px] font-medium text-white"
                >
                  确认解除
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmUnpair(true)}
              className="flex h-9 w-full items-center gap-2.5 rounded-xl px-2.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
            >
              <LogOut className="size-3.5" />
              <span className="flex-1 text-left">解除配对</span>
            </button>
          )}
        </div>
      </PortalPopover>

      {/* Mobile < 768px evenly distributed 5-icon bottom bar */}
      <nav
        className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-around border-t border-[var(--border)] bg-[var(--rail)]/95 px-2 pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] backdrop-blur-md md:hidden"
        aria-label="底部导航"
      >
        {NAV_ITEMS.map((item) => renderBtn(item, true))}
        {renderBtn({ id: "settings", label: "设置", icon: SlidersHorizontal }, true)}
      </nav>

      {/* Fixed tooltip for desktop rail */}
      {hoverTip && !menuOpen && (
        <div
          style={{
            position: "fixed",
            top: hoverTip.top,
            left: hoverTip.left,
            transform: "translateY(-50%)",
            background: "var(--surface-elevated)",
            border: "1px solid var(--border-strong)",
            boxShadow: "var(--shadow-float)",
            zIndex: 90,
          }}
          className="hato-anim-popover pointer-events-none rounded-lg px-2.5 py-1 text-xs whitespace-nowrap text-[var(--text)]"
        >
          {hoverTip.label}
        </div>
      )}
    </>
  );
}

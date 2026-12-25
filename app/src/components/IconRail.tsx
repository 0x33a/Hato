import { AlertTriangle, BookMarked, Lightbulb, MessageCircle, Search, SlidersHorizontal } from "lucide-react";
import { useState } from "react";
import { useAppData } from "../state/AppDataContext.js";
import { useHatoUi, type AppView } from "../state/UiContext.js";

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
  const { activeView, setActiveView, setSearchOpen } = useHatoUi();
  const { unreadFeedCount, pendingConfirmations } = useAppData();
  const [hoverTip, setHoverTip] = useState<{ label: string; top: number; left: number } | null>(
    null,
  );

  const handleSelect = (id: AppView | "search") => {
    if (id === "search") {
      setSearchOpen(true);
      return;
    }
    setActiveView(id);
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

  return (
    <>
      {/* Desktop 58px left icon rail (no panel toggle button per single-entry spec) */}
      <aside
        className="hidden h-full w-[58px] shrink-0 flex-col items-center justify-between border-r border-[var(--border)] bg-[var(--rail)] py-3 md:flex"
        aria-label="主导航"
      >
        <div className="flex flex-col items-center gap-2 pt-2">
          {NAV_ITEMS.map((item) => renderBtn(item))}
        </div>

        <div className="flex flex-col items-center gap-2">
          {pendingConfirmations.length > 0 && activeView === "chat" && (
            <span
              className="sr-only"
              aria-live="polite"
            >
              <AlertTriangle className="size-3" />
            </span>
          )}
          {renderBtn({ id: "settings", label: "设置", icon: SlidersHorizontal })}
        </div>
      </aside>

      {/* Mobile < 768px evenly distributed 5-icon bottom bar */}
      <nav
        className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-around border-t border-[var(--border)] bg-[var(--rail)]/95 px-2 pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] backdrop-blur-md md:hidden"
        aria-label="底部导航"
      >
        {NAV_ITEMS.map((item) => renderBtn(item, true))}
        {renderBtn({ id: "settings", label: "设置", icon: SlidersHorizontal }, true)}
      </nav>

      {/* Fixed tooltip for desktop rail */}
      {hoverTip && (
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

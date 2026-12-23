import { ArrowLeft, Search, X } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { revealActiveTab } from "@/components/console/ConsolePrimitives";
import {
  SETTINGS_GROUPS,
  type SettingsNavItem,
  type SettingsSectionId,
} from "@/components/console/settings/types";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { EASE_OUT, SPRING_LAYOUT } from "@/lib/ease";
import { cn } from "@/lib/utils";

export function SettingsSidebar({
  onBack,
  handleBack,
  isDirty,
  searchQuery,
  setSearchQuery,
  mobileSearchOpen,
  setMobileSearchOpen,
  matchingNavItems,
  isSearching,
  activeSection,
  onSectionChange,
}: {
  onBack?: () => void;
  handleBack: () => void;
  isDirty: boolean;
  searchQuery: string;
  setSearchQuery: (value: string) => void;
  mobileSearchOpen: boolean;
  setMobileSearchOpen: (open: boolean) => void;
  matchingNavItems: SettingsNavItem[];
  isSearching: boolean;
  activeSection: SettingsSectionId;
  onSectionChange: (section: SettingsSectionId) => void;
}) {
  const reduceMotion = useReducedMotion();
  return (
    <motion.aside
      initial={reduceMotion ? false : { x: -12, opacity: 0 }}
      animate={{ x: 0, opacity: 1 }}
      transition={reduceMotion ? { duration: 0 } : { duration: 0.24, ease: EASE_OUT }}
      className="flex w-full shrink-0 flex-col border-b border-border/80 bg-muted/20 md:w-56 md:border-r md:border-b-0"
    >
      <div className="flex flex-col gap-2 px-3 pt-2.5 pb-2 md:gap-3 md:pt-3.5 md:pb-3">
        <div className="flex items-center justify-between gap-2 md:flex-col md:items-stretch md:gap-3">
          <div className="flex min-w-0 items-center gap-2 md:flex-col md:items-stretch md:gap-3">
            {onBack ? (
              <button
                type="button"
                onClick={handleBack}
                className="flex h-7 w-fit shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
              >
                <ArrowLeft className="size-3.5" />
                <span className="hidden sm:inline">返回控制台</span>
                <span className="sm:hidden">返回</span>
              </button>
            ) : null}
            <div className="flex items-center justify-between gap-2 px-1">
              <h2 className="text-base font-semibold tracking-tight text-foreground">设置</h2>
              {isDirty && (
                <AnimatedBadge status="warning" size="sm">
                  未保存
                </AnimatedBadge>
              )}
            </div>
          </div>
          <button
            type="button"
            aria-label={mobileSearchOpen || searchQuery ? "收起搜索" : "搜索设置"}
            onClick={() => {
              if (mobileSearchOpen || searchQuery) {
                setSearchQuery("");
                setMobileSearchOpen(false);
              } else {
                setMobileSearchOpen(true);
              }
            }}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-background/80 text-muted-foreground transition-colors hover:text-foreground md:hidden"
          >
            {mobileSearchOpen || searchQuery ? (
              <X className="size-3.5" />
            ) : (
              <Search className="size-3.5" />
            )}
          </button>
        </div>

        <div
          className={cn(
            "relative",
            mobileSearchOpen || searchQuery ? "block" : "hidden md:block",
          )}
        >
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && searchQuery) {
                e.preventDefault();
                setSearchQuery("");
              }
            }}
            placeholder="搜索"
            aria-label="搜索设置"
            className="h-8 w-full rounded-lg border border-border/80 bg-background/80 pr-7 pl-8 text-xs text-foreground transition-colors placeholder:text-muted-foreground focus:border-ring focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={() => setSearchQuery("")}
              className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      <nav className="flex flex-nowrap items-center gap-1 overflow-x-auto px-2.5 pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:flex-1 md:flex-col md:items-stretch md:overflow-x-visible md:overflow-y-auto md:pb-5">
        {matchingNavItems.length === 0 ? (
          <div className="px-2.5 py-2 text-xs text-muted-foreground md:py-4">无匹配设置分类</div>
        ) : (
          SETTINGS_GROUPS.map((group) => {
            const items = matchingNavItems.filter((item) => item.group === group.id);
            if (items.length === 0) return null;
            return (
              <div
                key={group.id}
                className="contents md:mb-3 md:flex md:flex-col md:items-stretch md:gap-0.5"
              >
                <div className="hidden px-2.5 py-1 text-[11px] font-medium text-muted-foreground/85 md:block">
                  {group.label}
                </div>
                {items.map((item) => {
                  const Icon = item.icon;
                  const isActive = !isSearching && activeSection === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-current={isActive ? "page" : undefined}
                      ref={isActive ? revealActiveTab : undefined}
                      onClick={() => {
                        setSearchQuery("");
                        onSectionChange(item.id);
                      }}
                      className={cn(
                        "relative flex h-8 shrink-0 items-center gap-2.5 overflow-hidden rounded-lg px-2.5 text-left text-xs transition-colors",
                        isActive
                          ? "font-medium text-foreground"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                      )}
                    >
                      {isActive && (
                        <motion.span
                          layoutId="settings-nav-pill"
                          transition={reduceMotion ? { duration: 0 } : SPRING_LAYOUT}
                          className="absolute inset-0 rounded-lg bg-muted shadow-2xs"
                        />
                      )}
                      <Icon
                        className={cn(
                          "relative z-10 size-3.5 shrink-0",
                          isActive ? "text-foreground" : "",
                        )}
                      />
                      <span className="relative z-10 truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            );
          })
        )}
      </nav>
    </motion.aside>
  );
}

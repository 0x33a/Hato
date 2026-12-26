import { PanelRight } from "lucide-react";
import type { ReactNode } from "react";
import { useAppData } from "../state/AppDataContext.js";
import { useHatoUi } from "../state/UiContext.js";

interface ViewHeaderProps {
  title: string;
  children?: ReactNode;
}

export function ViewHeader({ title, children }: ViewHeaderProps) {
  const { panelOpen, setPanelOpen } = useHatoUi();
  const { pendingConfirmations } = useAppData();

  return (
    <header
      data-tauri-drag-region
      className="sticky top-0 z-20 flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)]/70 bg-[var(--canvas)]/95 px-4 backdrop-blur-md sm:px-5"
    >
      <div className="flex min-w-0 items-center gap-3">
        <h1 className="shrink-0 whitespace-nowrap text-[14px] font-medium text-[var(--text)]">
          {title}
        </h1>
        {children}
      </div>

      {!panelOpen && (
        <button
          type="button"
          aria-label="展开状态面板"
          title="展开状态面板"
          onClick={() => setPanelOpen(true)}
          className="relative flex size-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--surface)] hover:text-[var(--text)] active:scale-95"
        >
          <PanelRight className="size-[17px]" strokeWidth={1.7} />
          {pendingConfirmations.length > 0 && (
            <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-[var(--amber)]" />
          )}
        </button>
      )}
    </header>
  );
}

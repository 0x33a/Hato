import type { ReactNode } from "react";
import { useAppData } from "../state/AppDataContext.js";
import { useConnection } from "../state/ConnectionContext.js";
import { useHatoUi } from "../state/UiContext.js";

interface ViewHeaderProps {
  title: string;
  children?: ReactNode;
}

export function ViewHeader({ title, children }: ViewHeaderProps) {
  const { panelOpen, setPanelOpen } = useHatoUi();
  const { companionName } = useConnection();
  const { pendingConfirmations } = useAppData();

  return (
    <header
      data-tauri-drag-region
      className="sticky top-0 z-20 flex h-[56px] shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--canvas)]/90 px-4 backdrop-blur-md sm:px-6"
    >
      <div className="flex min-w-0 items-center gap-3">
        <h1 className="shrink-0 whitespace-nowrap text-[15px] font-medium text-[var(--text)]">
          {title}
        </h1>
        {children}
      </div>

      {!panelOpen && (
        <button
          type="button"
          onClick={() => setPanelOpen(true)}
          className="hato-glass inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-[var(--text)] transition hover:border-[var(--border-strong)]"
        >
          {pendingConfirmations.length > 0 && (
            <span className="size-1.5 rounded-full bg-[var(--amber)]" />
          )}
          <span>{companionName}</span>
        </button>
      )}
    </header>
  );
}

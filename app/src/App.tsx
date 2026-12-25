import { Component, type ErrorInfo, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AgentPanel } from "./components/AgentPanel.js";
import { ChatView } from "./components/ChatView.js";
import { FeedView } from "./components/FeedView.js";
import { IconRail } from "./components/IconRail.js";
import { LibraryView } from "./components/LibraryView.js";
import { MediaLightbox } from "./components/MediaLightbox.js";
import { OnboardingView } from "./components/OnboardingView.js";
import { SearchModal } from "./components/SearchModal.js";
import { SettingsView } from "./components/SettingsView.js";
import { AppDataProvider } from "./state/AppDataContext.js";
import { ConnectionProvider, useConnection } from "./state/ConnectionContext.js";
import { UiProvider, useHatoUi } from "./state/UiContext.js";

function ToastStrip() {
  const { toasts } = useHatoUi();
  if (toasts.length === 0) return null;

  return createPortal(
    <div className="pointer-events-none fixed inset-x-0 top-14 z-[110] flex flex-col items-center gap-2 px-4">
      {toasts.map((t) => (
        <div
          key={t.id}
          style={{
            background: "var(--surface-elevated)",
            border:
              t.tone === "danger"
                ? "1px solid var(--danger)"
                : t.tone === "success"
                  ? "1px solid var(--accent-border)"
                  : "1px solid var(--border-strong)",
            boxShadow: "var(--shadow-float)",
          }}
          className="hato-anim-toast rounded-full px-4 py-1.5 text-xs text-[var(--text)]"
        >
          {t.title}
        </div>
      ))}
    </div>,
    document.body,
  );
}

function DesktopTitlebar() {
  return (
    <div
      data-tauri-drag-region
      className="flex h-9 w-full shrink-0 select-none items-center justify-center border-b border-[var(--border)]/60 bg-[var(--rail)]"
    >
      <span
        data-tauri-drag-region
        className="pointer-events-none text-[11px] font-medium tracking-wide text-[var(--text-muted)]"
      >
        Hato
      </span>
    </div>
  );
}

function AppShell() {
  const { pairing, platformKind } = useConnection();
  const { activeView } = useHatoUi();
  const isDesktop = platformKind === "tauri-desktop";

  if (!pairing) {
    return (
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-[var(--canvas)]">
        {isDesktop && <DesktopTitlebar />}
        <div className="min-h-0 flex-1">
          <OnboardingView />
        </div>
        <ToastStrip />
      </div>
    );
  }

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-[var(--canvas)] text-[var(--text)]">
      {isDesktop && <DesktopTitlebar />}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <IconRail />
        <main className="flex h-full min-w-0 flex-1 flex-col">
          <div key={activeView} className="hato-anim-view flex h-full min-h-0 flex-1 flex-col">
            {activeView === "chat" && <ChatView />}
            {activeView === "library" && <LibraryView />}
            {activeView === "feed" && <FeedView />}
            {activeView === "settings" && <SettingsView />}
          </div>
        </main>
        <AgentPanel />
      </div>
      <SearchModal />
      <MediaLightbox />
      <ToastStrip />
    </div>
  );
}

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[hato-app] render error", error, info);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex h-dvh w-full flex-col items-center justify-center gap-3 bg-[var(--canvas)] p-6 text-center text-[var(--text)]">
        <div className="text-sm font-medium">界面渲染出错</div>
        <div className="max-w-md break-words rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 font-mono text-xs text-[var(--danger)]">
          {this.state.error.message}
        </div>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="h-9 rounded-full bg-[var(--user-bg)] px-4 text-xs font-medium text-[var(--user-text)] transition hover:bg-[var(--user-bg-hover)]"
        >
          重新加载
        </button>
      </div>
    );
  }
}

export function App() {
  return (
    <AppErrorBoundary>
      <UiProvider>
        <ConnectionProvider>
          <AppDataProvider>
            <AppShell />
          </AppDataProvider>
        </ConnectionProvider>
      </UiProvider>
    </AppErrorBoundary>
  );
}

export default App;

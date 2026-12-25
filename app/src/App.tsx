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

function AppShell() {
  const { pairing, platformKind } = useConnection();
  const { activeView } = useHatoUi();
  const isDesktop = platformKind === "tauri-desktop";

  if (!pairing) {
    return (
      <>
        {isDesktop && (
          <div data-tauri-drag-region className="fixed inset-x-0 top-0 z-30 h-12" />
        )}
        <OnboardingView />
        <ToastStrip />
      </>
    );
  }

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-[var(--canvas)] text-[var(--text)]">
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

import { Component, useEffect, type ErrorInfo, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AgentPanel } from "./components/AgentPanel.js";
import { ChatView } from "./components/ChatView.js";
import { FeedView } from "./components/FeedView.js";
import { IconRail } from "./components/IconRail.js";
import { LibraryView } from "./components/LibraryView.js";
import { MediaLightbox } from "./components/MediaLightbox.js";
import { OnboardingView } from "./components/OnboardingView.js";
import { QuickAskView } from "./components/QuickAskView.js";
import { SearchModal } from "./components/SearchModal.js";
import { SettingsView } from "./components/SettingsView.js";
import { isTauriRuntime } from "./platform/index.js";
import { AppDataProvider, useAppData } from "./state/AppDataContext.js";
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
  const { pairing, pairingLoaded, platformKind, bridge } = useConnection();
  const { activeView, setActiveView } = useHatoUi();
  const { unreadFeedCount, pendingConfirmations, sendMessage } = useAppData();
  const isDesktop = platformKind === "tauri-desktop";

  // Sync unread feed + pending approvals to native Dock badge & tray tooltip
  useEffect(() => {
    const badgeCount = pairing ? unreadFeedCount + pendingConfirmations.length : 0;
    void bridge.system.setBadgeCount?.(badgeCount).catch(() => undefined);
  }, [bridge, pairing, unreadFeedCount, pendingConfirmations.length]);

  // Re-apply persisted desktop tray and global shortcut preferences on boot
  useEffect(() => {
    if (!isDesktop) return;
    try {
      const trayRaw = localStorage.getItem("hato.app.desktop.closeToTray");
      if (trayRaw !== null) {
        void bridge.system.setCloseToTray?.(trayRaw === "true").catch(() => undefined);
      }
      if (localStorage.getItem("hato.app.desktop.globalShortcut") === "true") {
        void bridge.system.setGlobalShortcut?.("CmdOrCtrl+Shift+H").catch(() => undefined);
      }
      if (localStorage.getItem("hato.app.desktop.quickAskShortcut") === "true") {
        void bridge.system.setQuickAskShortcut?.("CmdOrCtrl+Shift+Space").catch(() => undefined);
      }
    } catch {
      // Ignore storage access errors.
    }
  }, [bridge, isDesktop]);

  // Listen for Quick Ask mini-window submissions on the single WS connection
  useEffect(() => {
    if (!isTauriRuntime() || !pairing) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(({ listen }) => {
      if (!active) return;
      void listen<{ text: string }>("hato://quick-ask-submit", (event) => {
        const text = event.payload?.text?.trim();
        if (!text) return;
        setActiveView("chat");
        void sendMessage({ text });
      }).then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [pairing, sendMessage, setActiveView]);

  if (!pairingLoaded) {
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-[var(--canvas)] text-xs text-[var(--text-muted)]">
        正在加载…
      </div>
    );
  }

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
  const isQuickAskMode =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("mode") === "quick-ask";

  if (isQuickAskMode) {
    return (
      <AppErrorBoundary>
        <QuickAskView />
      </AppErrorBoundary>
    );
  }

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

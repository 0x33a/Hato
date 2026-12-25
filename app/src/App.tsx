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

export function App() {
  return (
    <UiProvider>
      <ConnectionProvider>
        <AppDataProvider>
          <AppShell />
        </AppDataProvider>
      </ConnectionProvider>
    </UiProvider>
  );
}

export default App;

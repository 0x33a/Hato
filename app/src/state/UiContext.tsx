import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { AppChannel, AppMediaRef } from "@hato/protocol";

export type AppView = "chat" | "library" | "feed" | "settings";
export type ThemePref = "dark" | "light" | "system";
export type PanelTab = "activity" | "approvals" | "library" | "security";

export interface ToastItem {
  id: string;
  title: string;
  tone: "info" | "success" | "danger";
}

interface UiContextValue {
  theme: ThemePref;
  setTheme: (next: ThemePref) => void;
  activeView: AppView;
  setActiveView: (v: AppView) => void;
  panelOpen: boolean;
  setPanelOpen: (open: boolean) => void;
  panelTab: PanelTab;
  setPanelTab: (tab: PanelTab) => void;
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;
  lightboxMedia: AppMediaRef | null;
  setLightboxMedia: (m: AppMediaRef | null) => void;
  channelFilter: AppChannel | "all";
  setChannelFilter: (f: AppChannel | "all") => void;
  selectedLibraryId: string | null;
  setSelectedLibraryId: (id: string | null) => void;
  replyTo: { msg_id: string; preview: string } | null;
  setReplyTo: (r: { msg_id: string; preview: string } | null) => void;
  toasts: ToastItem[];
  pushToast: (title: string, tone?: ToastItem["tone"]) => void;
}

const UiContext = createContext<UiContextValue | null>(null);

function readInitialPanelOpen(): boolean {
  try {
    if (window.innerWidth <= 1024) return false;
    const saved = localStorage.getItem("hato.app.panelOpen");
    if (saved === "0") return false;
    if (saved === "1") return true;
  } catch {
    // Ignore.
  }
  return window.innerWidth > 1024;
}

function readInitialTheme(): ThemePref {
  try {
    const saved = localStorage.getItem("hato.app.theme");
    if (saved === "dark" || saved === "light" || saved === "system") return saved;
  } catch {
    // Ignore.
  }
  return "dark";
}

export function UiProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemePref>(readInitialTheme);
  const [activeView, setActiveView] = useState<AppView>("chat");
  const [panelOpen, setPanelOpenState] = useState<boolean>(readInitialPanelOpen);
  const [panelTab, setPanelTab] = useState<PanelTab>("activity");
  const [searchOpen, setSearchOpen] = useState(false);
  const [lightboxMedia, setLightboxMedia] = useState<AppMediaRef | null>(null);
  const [channelFilter, setChannelFilter] = useState<AppChannel | "all">("all");
  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<{ msg_id: string; preview: string } | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const pushToast = useCallback((title: string, tone: ToastItem["tone"] = "info") => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-2), { id, title, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, tone === "danger" ? 4500 : 2600);
  }, []);

  const setTheme = useCallback((next: ThemePref) => {
    setThemeState(next);
    try {
      localStorage.setItem("hato.app.theme", next);
    } catch {
      // Ignore.
    }
    const resolved =
      next === "system"
        ? window.matchMedia("(prefers-color-scheme: light)").matches
          ? "light"
          : "dark"
        : next;
    document.documentElement.setAttribute("data-theme", resolved);
  }, []);

  const setPanelOpen = useCallback((open: boolean) => {
    setPanelOpenState(open);
    try {
      if (window.innerWidth > 1024) {
        localStorage.setItem("hato.app.panelOpen", open ? "1" : "0");
      }
    } catch {
      // Ignore.
    }
  }, []);

  // Global keyboard shortcuts (Cmd/Ctrl+K, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if (e.key === "Escape") {
        if (lightboxMedia) setLightboxMedia(null);
        else if (searchOpen) setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxMedia, searchOpen]);

  const value = useMemo<UiContextValue>(
    () => ({
      theme,
      setTheme,
      activeView,
      setActiveView,
      panelOpen,
      setPanelOpen,
      panelTab,
      setPanelTab,
      searchOpen,
      setSearchOpen,
      lightboxMedia,
      setLightboxMedia,
      channelFilter,
      setChannelFilter,
      selectedLibraryId,
      setSelectedLibraryId,
      replyTo,
      setReplyTo,
      toasts,
      pushToast,
    }),
    [
      theme,
      setTheme,
      activeView,
      panelOpen,
      setPanelOpen,
      panelTab,
      searchOpen,
      lightboxMedia,
      channelFilter,
      selectedLibraryId,
      replyTo,
      toasts,
      pushToast,
    ],
  );

  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

export function useHatoUi(): UiContextValue {
  const ctx = useContext(UiContext);
  if (!ctx) throw new Error("useHatoUi must be used inside UiProvider");
  return ctx;
}

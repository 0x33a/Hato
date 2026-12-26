import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { AppMediaRef } from "@hato/protocol";
import { getPlatformBridge } from "../platform/index.js";
import { formatUserErrorMessage } from "../lib/format.js";
import {
  DEFAULT_APPEARANCE,
  applyAppearanceToDocument,
  clampFontSize,
  clampUiScale,
  loadAppearanceSettings,
  saveAppearanceSettings,
  type AppearanceSettings,
} from "./appearance.js";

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
  appearance: AppearanceSettings;
  updateAppearance: (patch: Partial<AppearanceSettings>) => void;
  resetAppearance: () => void;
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
  selectedLibraryId: string | null;
  setSelectedLibraryId: (id: string | null) => void;
  replyTo: { msg_id: string; preview: string } | null;
  setReplyTo: (r: { msg_id: string; preview: string } | null) => void;
  toasts: ToastItem[];
  pushToast: (title: string, tone?: ToastItem["tone"]) => void;
  httpWarningDismissed: boolean;
  dismissHttpWarning: () => void;
}

const UiContext = createContext<UiContextValue | null>(null);
(import.meta as { hot?: { decline: () => void } }).hot?.decline();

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

function readInitialHttpWarnDismissed(): boolean {
  try {
    return localStorage.getItem("hato.app.httpWarnDismissed") === "1";
  } catch {
    return false;
  }
}

export function UiProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemePref>(readInitialTheme);
  const [appearance, setAppearance] = useState<AppearanceSettings>(() => loadAppearanceSettings());
  const [activeView, setActiveView] = useState<AppView>("chat");
  const [panelOpen, setPanelOpenState] = useState<boolean>(readInitialPanelOpen);
  const [panelTab, setPanelTab] = useState<PanelTab>("activity");
  const [searchOpen, setSearchOpen] = useState(false);
  const [lightboxMedia, setLightboxMedia] = useState<AppMediaRef | null>(null);
  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<{ msg_id: string; preview: string } | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastsRef = useRef<ToastItem[]>([]);
  toastsRef.current = toasts;
  const [httpWarningDismissed, setHttpWarningDismissed] = useState<boolean>(
    readInitialHttpWarnDismissed,
  );

  const dismissHttpWarning = useCallback(() => {
    setHttpWarningDismissed(true);
    try {
      localStorage.setItem("hato.app.httpWarnDismissed", "1");
    } catch {
      // Ignore.
    }
  }, []);

  const pushToast = useCallback((title: string, tone: ToastItem["tone"] = "info") => {
    const normalized =
      tone === "danger" ? formatUserErrorMessage(title, "操作失败") : title.trim();
    if (!normalized) return;
    if (toastsRef.current.some((item) => item.title === normalized && item.tone === tone)) {
      return;
    }
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const nextItem: ToastItem = { id, title: normalized, tone };
    toastsRef.current = [...toastsRef.current.slice(-2), nextItem];
    setToasts((prev) => {
      if (prev.some((item) => item.title === normalized && item.tone === tone)) {
        return prev;
      }
      return [...prev.slice(-2), nextItem];
    });
    window.setTimeout(() => {
      toastsRef.current = toastsRef.current.filter((item) => item.id !== id);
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

  useEffect(() => {
    if (theme !== "system" || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      document.documentElement.setAttribute("data-theme", mq.matches ? "light" : "dark");
    };
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);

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

  const updateAppearance = useCallback((patch: Partial<AppearanceSettings>) => {
    setAppearance((prev) => {
      const next: AppearanceSettings = {
        uiScale: patch.uiScale !== undefined ? clampUiScale(patch.uiScale) : prev.uiScale,
        fontSize: patch.fontSize !== undefined ? clampFontSize(patch.fontSize) : prev.fontSize,
        fontPreset: patch.fontPreset ?? prev.fontPreset,
        customFont: patch.customFont !== undefined ? patch.customFont.slice(0, 120) : prev.customFont,
      };
      saveAppearanceSettings(next);
      return next;
    });
  }, []);

  const resetAppearance = useCallback(() => {
    setAppearance(DEFAULT_APPEARANCE);
    saveAppearanceSettings(DEFAULT_APPEARANCE);
  }, []);

  // Apply appearance settings (font family, chat font size, WebView/rem zoom)
  useEffect(() => {
    applyAppearanceToDocument(appearance, getPlatformBridge());
  }, [appearance]);

  // Global keyboard shortcuts (Cmd/Ctrl+K, Cmd/Ctrl +/-/0, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setActiveView("settings");
      } else if ((e.metaKey || e.ctrlKey) && (e.key === "=" || e.key === "+")) {
        e.preventDefault();
        updateAppearance({ uiScale: appearance.uiScale + 0.05 });
      } else if ((e.metaKey || e.ctrlKey) && e.key === "-") {
        e.preventDefault();
        updateAppearance({ uiScale: appearance.uiScale - 0.05 });
      } else if ((e.metaKey || e.ctrlKey) && e.key === "0") {
        e.preventDefault();
        updateAppearance({ uiScale: 1 });
      } else if (e.key === "Escape") {
        if (lightboxMedia) setLightboxMedia(null);
        else if (searchOpen) setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxMedia, searchOpen, appearance.uiScale, updateAppearance]);

  const value = useMemo<UiContextValue>(
    () => ({
      theme,
      setTheme,
      appearance,
      updateAppearance,
      resetAppearance,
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
      selectedLibraryId,
      setSelectedLibraryId,
      replyTo,
      setReplyTo,
      toasts,
      pushToast,
      httpWarningDismissed,
      dismissHttpWarning,
    }),
    [
      theme,
      setTheme,
      appearance,
      updateAppearance,
      resetAppearance,
      activeView,
      panelOpen,
      setPanelOpen,
      panelTab,
      searchOpen,
      lightboxMedia,
      selectedLibraryId,
      replyTo,
      toasts,
      pushToast,
      httpWarningDismissed,
      dismissHttpWarning,
    ],
  );

  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

export function useHatoUi(): UiContextValue {
  const ctx = useContext(UiContext);
  if (!ctx) throw new Error("useHatoUi must be used inside UiProvider");
  return ctx;
}

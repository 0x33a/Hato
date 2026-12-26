import type { PlatformBridge } from "../platform/types.js";

export type FontPreset = "system" | "sans" | "serif" | "mono" | "custom";

export interface AppearanceSettings {
  uiScale: number;
  fontSize: number;
  fontPreset: FontPreset;
  customFont: string;
}

export const APPEARANCE_STORAGE_KEY = "hato.app.appearance.v1";

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  uiScale: 1,
  fontSize: 14,
  fontPreset: "system",
  customFont: "",
};

export const FONT_PRESET_STACKS: Record<Exclude<FontPreset, "custom">, string> = {
  system:
    '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif',
  sans: '"Inter", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif',
  serif: '"Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", Georgia, serif',
  mono: '"SF Mono", "JetBrains Mono", "Maple Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
};

export function clampUiScale(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_APPEARANCE.uiScale;
  return Math.max(0.8, Math.min(1.3, Math.round(value * 20) / 20));
}

export function clampFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_APPEARANCE.fontSize;
  return Math.max(12, Math.min(18, Math.round(value)));
}

function normalizeFontPreset(raw: unknown): FontPreset {
  if (raw === "system" || raw === "sans" || raw === "serif" || raw === "mono" || raw === "custom") {
    return raw;
  }
  return DEFAULT_APPEARANCE.fontPreset;
}

export function resolveFontFamily(preset: FontPreset, customFont: string): string {
  if (preset !== "custom") {
    return FONT_PRESET_STACKS[preset];
  }
  const trimmed = customFont.trim();
  if (!trimmed) {
    return FONT_PRESET_STACKS.system;
  }
  const formatted = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((name) => {
      if ((name.startsWith('"') && name.endsWith('"')) || (name.startsWith("'") && name.endsWith("'"))) {
        return name;
      }
      return /\s/.test(name) ? `"${name.replace(/"/g, "")}"` : name;
    })
    .join(", ");
  return formatted ? `${formatted}, ${FONT_PRESET_STACKS.system}` : FONT_PRESET_STACKS.system;
}

export function loadAppearanceSettings(): AppearanceSettings {
  try {
    const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (!raw) return DEFAULT_APPEARANCE;
    const parsed = JSON.parse(raw) as Partial<AppearanceSettings>;
    return {
      uiScale: clampUiScale(Number(parsed.uiScale)),
      fontSize: clampFontSize(Number(parsed.fontSize)),
      fontPreset: normalizeFontPreset(parsed.fontPreset),
      customFont: typeof parsed.customFont === "string" ? parsed.customFont.slice(0, 120) : "",
    };
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

export function saveAppearanceSettings(settings: AppearanceSettings): void {
  try {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage error.
  }
}

export function isDefaultAppearance(settings: AppearanceSettings): boolean {
  return (
    Math.abs(settings.uiScale - DEFAULT_APPEARANCE.uiScale) < 0.001 &&
    settings.fontSize === DEFAULT_APPEARANCE.fontSize &&
    settings.fontPreset === DEFAULT_APPEARANCE.fontPreset &&
    settings.customFont.trim() === DEFAULT_APPEARANCE.customFont
  );
}

export function applyAppearanceToDocument(
  settings: AppearanceSettings,
  bridge: PlatformBridge,
): void {
  const doc = (
    globalThis as unknown as {
      document?: {
        documentElement: {
          style: {
            fontSize: string;
            setProperty: (name: string, value: string) => void;
          };
        };
      };
    }
  ).document;
  if (!doc) return;
  const root = doc.documentElement;
  root.style.setProperty("--hato-font-family", resolveFontFamily(settings.fontPreset, settings.customFont));
  root.style.setProperty("--hato-chat-font-size", `${settings.fontSize}px`);

  if (bridge.system.setZoom) {
    void bridge.system.setZoom(settings.uiScale).catch(() => {
      root.style.fontSize = `${Math.round(16 * settings.uiScale * 100) / 100}px`;
    });
  } else {
    root.style.fontSize = `${Math.round(16 * settings.uiScale * 100) / 100}px`;
  }
}

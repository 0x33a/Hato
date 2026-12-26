import { AlertTriangle, Check, Copy, ExternalLink, Minus, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
  formatMessageTimestamp,
  formatPlatformLabel,
  formatShortFingerprint,
} from "../lib/format.js";
import {
  CONSOLE_URL_KEY,
  isInsecureRemoteHttp,
  readConfiguredConsoleUrl,
} from "../lib/identity.js";
import { useAppData } from "../state/AppDataContext.js";
import {
  isDefaultAppearance,
  type FontPreset,
} from "../state/appearance.js";
import { useConnection } from "../state/ConnectionContext.js";
import { useHatoUi, type ThemePref } from "../state/UiContext.js";
import { ViewHeader } from "./ViewHeader.js";

const CLOSE_TO_TRAY_KEY = "hato.app.desktop.closeToTray";
const GLOBAL_SHORTCUT_KEY = "hato.app.desktop.globalShortcut";
const QUICK_ASK_SHORTCUT_KEY = "hato.app.desktop.quickAskShortcut";
const DEFAULT_GLOBAL_SHORTCUT = "CmdOrCtrl+Shift+H";
const DEFAULT_QUICK_ASK_SHORTCUT = "CmdOrCtrl+Shift+Space";

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return raw === "true";
  } catch {
    return fallback;
  }
}

export function SettingsView() {
  const {
    theme,
    setTheme,
    appearance,
    updateAppearance,
    resetAppearance,
    pushToast,
    httpWarningDismissed,
    dismissHttpWarning,
  } = useHatoUi();
  const { bridge, platformKind, pairing, unpairLocal, clearCache } = useConnection();
  const { devices, refreshDevices, revokeDevice } = useAppData();

  const [copiedFp, setCopiedFp] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const [closeToTray, setCloseToTray] = useState(() => readBoolPref(CLOSE_TO_TRAY_KEY, true));
  const [globalShortcutEnabled, setGlobalShortcutEnabled] = useState(() =>
    readBoolPref(GLOBAL_SHORTCUT_KEY, false),
  );
  const [quickAskShortcutEnabled, setQuickAskShortcutEnabled] = useState(() =>
    readBoolPref(QUICK_ASK_SHORTCUT_KEY, false),
  );
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<{
    currentVersion: string;
    latestVersion: string;
    hasUpdate: boolean;
    releaseUrl: string;
  } | null>(null);
  const [consoleUrlInput, setConsoleUrlInput] = useState(() => {
    try {
      return localStorage.getItem(CONSOLE_URL_KEY) ?? "";
    } catch {
      return "";
    }
  });

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  const insecureHttp = pairing ? isInsecureRemoteHttp(pairing.serverUrl) : false;
  const isDesktop = platformKind === "tauri-desktop";

  const handleToggleCloseToTray = async () => {
    const next = !closeToTray;
    setCloseToTray(next);
    try {
      await bridge.system.setCloseToTray?.(next);
      localStorage.setItem(CLOSE_TO_TRAY_KEY, String(next));
    } catch (err) {
      setCloseToTray(!next);
      pushToast(err instanceof Error ? err.message : "设置托盘行为失败", "danger");
    }
  };

  const handleToggleGlobalShortcut = async () => {
    const next = !globalShortcutEnabled;
    setGlobalShortcutEnabled(next);
    try {
      await bridge.system.setGlobalShortcut?.(next ? DEFAULT_GLOBAL_SHORTCUT : null);
      localStorage.setItem(GLOBAL_SHORTCUT_KEY, String(next));
    } catch (err) {
      setGlobalShortcutEnabled(!next);
      pushToast(err instanceof Error ? err.message : "设置全局快捷键失败", "danger");
    }
  };

  const handleToggleQuickAskShortcut = async () => {
    const next = !quickAskShortcutEnabled;
    setQuickAskShortcutEnabled(next);
    try {
      await bridge.system.setQuickAskShortcut?.(next ? DEFAULT_QUICK_ASK_SHORTCUT : null);
      localStorage.setItem(QUICK_ASK_SHORTCUT_KEY, String(next));
    } catch (err) {
      setQuickAskShortcutEnabled(!next);
      pushToast(err instanceof Error ? err.message : "设置快速提问快捷键失败", "danger");
    }
  };

  const handleCheckUpdate = async () => {
    if (!bridge.system.checkUpdate || checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const res = await bridge.system.checkUpdate();
      setUpdateStatus(res);
      pushToast(
        res.hasUpdate ? `发现新版本 v${res.latestVersion}` : `已是最新版本 v${res.currentVersion}`,
        res.hasUpdate ? "info" : "success",
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "检查更新失败", "danger");
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleSaveConsoleUrl = () => {
    const trimmed = consoleUrlInput.trim();
    if (!trimmed) {
      try {
        localStorage.removeItem(CONSOLE_URL_KEY);
      } catch {
        // Ignore storage errors.
      }
      pushToast("已清除运维控制台地址", "success");
      return;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("仅支持 http:// 或 https:// 地址");
      }
      localStorage.setItem(CONSOLE_URL_KEY, parsed.href);
      setConsoleUrlInput(parsed.href);
      pushToast("已保存运维控制台地址", "success");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "控制台地址无效", "danger");
    }
  };

  const handleOpenConsole = () => {
    const url = readConfiguredConsoleUrl();
    if (!url) {
      pushToast("请先填写有效的运维控制台地址", "info");
      return;
    }
    void bridge.system.openExternalUrl(url).catch((err) => {
      pushToast(err instanceof Error ? err.message : "打开控制台失败", "danger");
    });
  };

  const copyFp = async () => {
    if (!pairing?.serverPubkeyFp) return;
    await navigator.clipboard.writeText(pairing.serverPubkeyFp).catch(() => undefined);
    setCopiedFp(true);
    pushToast("已复制公钥指纹", "success");
    window.setTimeout(() => setCopiedFp(false), 1400);
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--canvas)]">
      <ViewHeader title="设置" />

      <div className="hato-scroll flex-1 overflow-y-auto px-4 py-6 pb-24 sm:px-6 md:pb-8">
        <div className="mx-auto max-w-[660px] space-y-6">
          {/* Appearance */}
          <section className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <h2 className="text-xs font-medium text-[var(--text-secondary)]">外观</h2>
              {!isDefaultAppearance(appearance) && (
                <button
                  type="button"
                  onClick={resetAppearance}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] transition hover:text-[var(--text)]"
                >
                  <RotateCcw className="size-3" />
                  <span>恢复默认</span>
                </button>
              )}
            </div>

            <div className="divide-y divide-[var(--border)] overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
              {/* Theme */}
              <div className="flex items-center justify-between gap-3 px-4 py-3">
                <span className="text-sm text-[var(--text)]">主题</span>
                <div className="flex items-center gap-1 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-0.5">
                  {(
                    [
                      { id: "dark", label: "深色" },
                      { id: "light", label: "浅色" },
                      { id: "system", label: "跟随系统" },
                    ] as Array<{ id: ThemePref; label: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setTheme(opt.id)}
                      className={`h-7 rounded-lg px-3 text-xs font-medium transition ${
                        theme === opt.id
                          ? "bg-[var(--surface-elevated)] text-[var(--text)]"
                          : "text-[var(--text-secondary)] hover:text-[var(--text)]"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* UI Scale / Zoom */}
              <div className="space-y-2.5 px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <span
                    className="text-sm text-[var(--text)]"
                    title="支持 ⌘+ / ⌘- / ⌘0 快捷调整"
                  >
                    界面缩放
                  </span>
                  <span className="font-mono text-xs text-[var(--text)]">
                    {Math.round(appearance.uiScale * 100)}%
                  </span>
                </div>
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    aria-label="缩小界面"
                    onClick={() => updateAppearance({ uiScale: appearance.uiScale - 0.05 })}
                    className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--panel)] text-[var(--text-secondary)] transition hover:text-[var(--text)] active:scale-95"
                  >
                    <Minus className="size-3.5" />
                  </button>
                  <input
                    type="range"
                    min={0.8}
                    max={1.3}
                    step={0.05}
                    aria-label="界面缩放比例"
                    value={appearance.uiScale}
                    onChange={(e) => updateAppearance({ uiScale: Number(e.target.value) })}
                    className="h-1.5 flex-1 cursor-pointer accent-[var(--accent)]"
                  />
                  <button
                    type="button"
                    aria-label="放大界面"
                    onClick={() => updateAppearance({ uiScale: appearance.uiScale + 0.05 })}
                    className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--panel)] text-[var(--text-secondary)] transition hover:text-[var(--text)] active:scale-95"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </div>
                <div className="flex items-center gap-1.5">
                  {[0.9, 1, 1.1, 1.2].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => updateAppearance({ uiScale: preset })}
                      className={`h-6 rounded-lg border px-2.5 font-mono text-[11px] transition ${
                        Math.abs(appearance.uiScale - preset) < 0.001
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "border-[var(--border)] bg-[var(--panel)] text-[var(--text-secondary)] hover:text-[var(--text)]"
                      }`}
                    >
                      {Math.round(preset * 100)}%
                    </button>
                  ))}
                </div>
              </div>

              {/* Font Size + live preview */}
              <div className="space-y-2.5 px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm text-[var(--text)]">正文字号</span>
                  <span className="font-mono text-xs text-[var(--text)]">{appearance.fontSize}px</span>
                </div>
                <div className="flex items-center gap-2.5">
                  <span className="text-[11px] text-[var(--text-muted)]">A</span>
                  <input
                    type="range"
                    min={12}
                    max={18}
                    step={1}
                    aria-label="正文字号"
                    value={appearance.fontSize}
                    onChange={(e) => updateAppearance({ fontSize: Number(e.target.value) })}
                    className="h-1.5 flex-1 cursor-pointer accent-[var(--accent)]"
                  />
                  <span className="text-[15px] text-[var(--text-muted)]">A</span>
                </div>
                <div className="space-y-1.5 rounded-xl bg-[var(--canvas)]/80 p-3">
                  <div className="flex justify-end">
                    <span className="rounded-[16px] bg-[var(--user-bg)] px-3 py-1.5 text-[length:var(--hato-chat-font-size)] leading-[1.54] text-[var(--user-text)]">
                      晚上好，看看今天的排版效果～
                    </span>
                  </div>
                  <div className="flex justify-start">
                    <span className="rounded-[16px] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-[length:var(--hato-chat-font-size)] leading-[1.58] text-[var(--text)]">
                      看起来挺舒服的，字号与字体都会实时生效。
                    </span>
                  </div>
                </div>
              </div>

              {/* Font Family */}
              <div className="space-y-2.5 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text)]">字体</span>
                  <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-0.5">
                    {(
                      [
                        { id: "system", label: "系统默认" },
                        { id: "sans", label: "无衬线" },
                        { id: "serif", label: "衬线" },
                        { id: "mono", label: "等宽" },
                        { id: "custom", label: "自定义" },
                      ] as Array<{ id: FontPreset; label: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => updateAppearance({ fontPreset: opt.id })}
                        className={`h-7 rounded-lg px-2.5 text-xs font-medium transition ${
                          appearance.fontPreset === opt.id
                            ? "bg-[var(--surface-elevated)] text-[var(--text)]"
                            : "text-[var(--text-secondary)] hover:text-[var(--text)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                {appearance.fontPreset === "custom" && (
                  <input
                    type="text"
                    value={appearance.customFont}
                    onChange={(e) => updateAppearance({ customFont: e.target.value })}
                    placeholder="输入本机字体名，例如：LXGW WenKai, PingFang SC"
                    className="h-9 w-full rounded-xl border border-[var(--border)] bg-[var(--panel)] px-3 text-xs text-[var(--text)] outline-none transition focus:border-[var(--accent)]"
                  />
                )}
              </div>
            </div>
          </section>

          {/* Connection & Devices */}
          <section className="space-y-2">
            <h2 className="px-1 text-xs font-medium text-[var(--text-secondary)]">连接与设备</h2>
            {insecureHttp && !httpWarningDismissed && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3.5 py-2.5 text-xs text-[var(--amber)]">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span>当前通过明文 HTTP 连接远程地址，建议部署 HTTPS 反向代理。</span>
                </div>
                <button
                  type="button"
                  onClick={dismissHttpWarning}
                  className="shrink-0 text-[11px] text-[var(--amber)] underline-offset-2 hover:underline"
                >
                  不再提示
                </button>
              </div>
            )}
            <div className="divide-y divide-[var(--border)] overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
              <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs">
                <span className="text-[var(--text-secondary)]">运行环境</span>
                <span className="text-[var(--text)]">{isDesktop ? "桌面端" : "网页版"}</span>
              </div>
              <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs">
                <span className="text-[var(--text-secondary)]">服务地址</span>
                <span className="truncate font-mono text-[var(--text)]">{pairing?.serverUrl}</span>
              </div>
              <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs">
                <span className="text-[var(--text-secondary)]">加密协议</span>
                <span className="font-mono text-[var(--text)]">hybrid-pqc-v1</span>
              </div>
              <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs">
                <span className="shrink-0 text-[var(--text-secondary)]">服务端指纹</span>
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-mono text-[var(--text)]">
                    {formatShortFingerprint(pairing?.serverPubkeyFp ?? "")}
                  </span>
                  <button
                    type="button"
                    aria-label="复制指纹"
                    onClick={() => void copyFp()}
                    className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--panel)] hover:text-[var(--text)]"
                  >
                    {copiedFp ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  </button>
                </div>
              </div>
            </div>

            {/* Paired devices */}
            <div className="divide-y divide-[var(--border)] overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
              {devices.length === 0 ? (
                <div className="px-4 py-4 text-xs text-[var(--text-muted)]">暂无设备记录</div>
              ) : (
                devices.map((dev) => (
                  <div key={dev.device_id} className="flex items-center justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm text-[var(--text)]">{dev.name}</span>
                        {dev.is_current && (
                          <span className="text-[11px] text-[var(--text-muted)]">当前</span>
                        )}
                      </div>
                      <div className="mt-0.5 flex items-center gap-3 text-[11px] text-[var(--text-secondary)]">
                        <span>{formatPlatformLabel(dev.platform)}</span>
                        <span>{formatMessageTimestamp(dev.last_seen_at)}</span>
                      </div>
                    </div>
                    {dev.is_current &&
                      (confirmRevokeId === dev.device_id ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setConfirmRevokeId(null)}
                            className="h-7 rounded-full border border-[var(--border)] px-2.5 text-[11px] text-[var(--text-secondary)]"
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              void revokeDevice(dev.device_id).then((ok) => {
                                if (ok) void unpairLocal();
                              });
                              setConfirmRevokeId(null);
                            }}
                            className="h-7 rounded-full bg-[var(--danger)] px-2.5 text-[11px] font-medium text-white"
                          >
                            确认移除
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          aria-label={`移除 ${dev.name}`}
                          onClick={() => setConfirmRevokeId(dev.device_id)}
                          className="flex size-8 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      ))}
                  </div>
                ))
              )}
              <div className="bg-[var(--panel)]/40 px-4 py-2 text-[11px] text-[var(--text-muted)]">
                如需撤销其他设备，请前往运维控制台（默认端口 3821）操作。
              </div>
            </div>

            <div className="flex items-center justify-between rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
              <span className="text-xs text-[var(--text-secondary)]">解除本机配对并退出登录</span>
              {confirmUnpair ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setConfirmUnpair(false)}
                    className="h-7 rounded-full border border-[var(--border)] px-2.5 text-xs text-[var(--text-secondary)]"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => void unpairLocal()}
                    className="h-7 rounded-full bg-[var(--danger)] px-3 text-xs font-medium text-white"
                  >
                    确认解除
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmUnpair(true)}
                  className="h-8 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text-secondary)] transition hover:border-[var(--danger)]/40 hover:text-[var(--danger)]"
                >
                  解除配对
                </button>
              )}
            </div>
          </section>

          {/* Desktop preferences */}
          {isDesktop && (
            <section className="space-y-2">
              <h2 className="px-1 text-xs font-medium text-[var(--text-secondary)]">桌面端</h2>
              <div className="divide-y divide-[var(--border)] overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                  <span
                    className="text-sm text-[var(--text)]"
                    title="点击关闭按钮时保持后台连接并驻留系统托盘"
                  >
                    关闭时最小化到托盘
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={closeToTray}
                    onClick={() => void handleToggleCloseToTray()}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition ${
                      closeToTray ? "bg-[var(--accent)]" : "bg-[var(--panel)] border border-[var(--border)]"
                    }`}
                  >
                    <span
                      className={`inline-block size-4 rounded-full bg-white shadow transition ${
                        closeToTray ? "translate-x-6" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-[var(--text)]">全局唤出快捷键</span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      Cmd+Shift+H
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={globalShortcutEnabled}
                    onClick={() => void handleToggleGlobalShortcut()}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition ${
                      globalShortcutEnabled
                        ? "bg-[var(--accent)]"
                        : "bg-[var(--panel)] border border-[var(--border)]"
                    }`}
                  >
                    <span
                      className={`inline-block size-4 rounded-full bg-white shadow transition ${
                        globalShortcutEnabled ? "translate-x-6" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-[var(--text)]">快速提问浮窗</span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      Cmd+Shift+Space
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={quickAskShortcutEnabled}
                    onClick={() => void handleToggleQuickAskShortcut()}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition ${
                      quickAskShortcutEnabled
                        ? "bg-[var(--accent)]"
                        : "bg-[var(--panel)] border border-[var(--border)]"
                    }`}
                  >
                    <span
                      className={`inline-block size-4 rounded-full bg-white shadow transition ${
                        quickAskShortcutEnabled ? "translate-x-6" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>

                {bridge.system.checkUpdate && (
                  <div className="flex items-center justify-between gap-3 px-4 py-3">
                    <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                      <span className="text-sm text-[var(--text)]">软件更新</span>
                      {updateStatus && (
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">
                          v{updateStatus.currentVersion}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {updateStatus?.hasUpdate && (
                        <button
                          type="button"
                          onClick={() => void bridge.system.openExternalUrl(updateStatus.releaseUrl)}
                          className="h-8 rounded-full bg-[var(--user-bg)] px-3 text-xs font-medium text-[var(--user-text)] transition hover:bg-[var(--user-bg-hover)]"
                        >
                          下载 v{updateStatus.latestVersion}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={checkingUpdate}
                        onClick={() => void handleCheckUpdate()}
                        className="h-8 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text)] transition hover:bg-[var(--panel)] disabled:opacity-50"
                      >
                        {checkingUpdate ? "检查中…" : "检查更新"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Local cache */}
          <section className="space-y-2">
            <h2 className="px-1 text-xs font-medium text-[var(--text-secondary)]">本地缓存</h2>
            <div className="flex items-center justify-between rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
              <span className="text-xs text-[var(--text-secondary)]">清除离线消息与列表缓存</span>
              {confirmClearCache ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setConfirmClearCache(false)}
                    className="h-7 rounded-full border border-[var(--border)] px-2.5 text-xs text-[var(--text-secondary)]"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void clearCache();
                      setConfirmClearCache(false);
                    }}
                    className="h-7 rounded-full bg-[var(--danger)] px-3 text-xs font-medium text-white"
                  >
                    确认清理
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClearCache(true)}
                  className="h-8 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text)] transition hover:bg-[var(--panel)]"
                >
                  清理缓存
                </button>
              )}
            </div>
          </section>

          {/* Ops console link */}
          <section className="space-y-2 pt-2">
            <h2 className="px-1 text-xs font-medium text-[var(--text-secondary)]">运维控制台</h2>
            <div className="flex flex-col gap-2 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 sm:flex-row sm:items-center">
              <input
                type="url"
                value={consoleUrlInput}
                onChange={(e) => setConsoleUrlInput(e.target.value)}
                placeholder="例如 http://127.0.0.1:3821"
                className="h-8 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 font-mono text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSaveConsoleUrl}
                  className="h-8 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text)] transition hover:bg-[var(--panel)]"
                >
                  保存地址
                </button>
                <button
                  type="button"
                  onClick={handleOpenConsole}
                  className="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--panel)] hover:text-[var(--text)]"
                >
                  <span>打开</span>
                  <ExternalLink className="size-3" />
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

import { AlertTriangle, Check, Copy, ExternalLink, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { formatMessageTimestamp, formatShortFingerprint } from "../lib/format.js";
import { isInsecureRemoteHttp } from "../lib/identity.js";
import { useAppData } from "../state/AppDataContext.js";
import { useConnection } from "../state/ConnectionContext.js";
import { useHatoUi, type ThemePref } from "../state/UiContext.js";
import { ViewHeader } from "./ViewHeader.js";

export function SettingsView() {
  const { theme, setTheme, pushToast } = useHatoUi();
  const { pairing, unpairLocal, clearCache } = useConnection();
  const { devices, refreshDevices, revokeDevice } = useAppData();

  const [copiedFp, setCopiedFp] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  const [confirmClearCache, setConfirmClearCache] = useState(false);

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  const insecureHttp = pairing ? isInsecureRemoteHttp(pairing.serverUrl) : false;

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
            <h2 className="px-1 text-xs font-medium text-[var(--text-secondary)]">外观</h2>
            <div className="flex items-center justify-between rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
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
                    className={`h-7 rounded-lg px-3 text-xs transition ${
                      theme === opt.id
                        ? "bg-[var(--surface-elevated)] font-medium text-[var(--text)]"
                        : "text-[var(--text-secondary)] hover:text-[var(--text)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </section>

          {/* Connection & Devices */}
          <section className="space-y-2">
            <h2 className="px-1 text-xs font-medium text-[var(--text-secondary)]">连接与设备</h2>
            {insecureHttp && (
              <div className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3.5 py-2.5 text-xs text-[var(--amber)]">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>当前通过明文 HTTP 连接远程地址，建议部署 HTTPS 反向代理。</span>
              </div>
            )}
            <div className="divide-y divide-[var(--border)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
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
            <div className="divide-y divide-[var(--border)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
              {devices.length === 0 ? (
                <div className="px-4 py-4 text-xs text-[var(--text-muted)]">暂无设备记录</div>
              ) : (
                devices.map((dev) => (
                  <div key={dev.device_id} className="flex items-center justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm text-[var(--text)]">{dev.name}</span>
                        {dev.is_current && (
                          <span className="rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">
                            当前设备
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                        {dev.platform} · {formatMessageTimestamp(dev.last_seen_at)}
                      </div>
                    </div>
                    {!dev.is_current &&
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
                              void revokeDevice(dev.device_id);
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
          <section className="pt-2">
            <a
              href="/console/"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-1 text-xs text-[var(--text-muted)] transition hover:text-[var(--text-secondary)]"
            >
              <span>打开运维控制台（内网）</span>
              <ExternalLink className="size-3" />
            </a>
          </section>
        </div>
      </div>
    </div>
  );
}

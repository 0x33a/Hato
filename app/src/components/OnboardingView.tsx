import { AlertTriangle, KeyRound, ShieldCheck } from "lucide-react";
import { useState, type FormEvent } from "react";
import { formatUserErrorMessage } from "../lib/format.js";
import {
  isInsecureRemoteHttp,
  normalizeServerUrl,
  parsePairingInput,
} from "../lib/identity.js";
import { pairWithServer, probeServerMeta } from "../lib/app-api.js";
import { useConnection } from "../state/ConnectionContext.js";

export function OnboardingView() {
  const { completePairing, platformKind } = useConnection();
  const [serverUrl, setServerUrl] = useState(() => {
    if (platformKind === "tauri-desktop") {
      return "http://127.0.0.1:3820";
    }
    return window.location.hostname ? window.location.origin : "http://127.0.0.1:3820";
  });
  const [code, setCode] = useState("");
  const [expectedFp, setExpectedFp] = useState<string | undefined>(undefined);
  const [deviceName, setDeviceName] = useState(() =>
    platformKind === "tauri-desktop" ? "Hato Desktop" : "Hato Web",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probedFp, setProbedFp] = useState<string | null>(null);

  const normalized = normalizeServerUrl(serverUrl);
  const insecureHttp = normalized ? isInsecureRemoteHttp(normalized) : false;

  const handleCodeChange = (value: string) => {
    const parsedUri = parsePairingInput(value);
    if (parsedUri) {
      setServerUrl(parsedUri.serverUrl);
      setCode(parsedUri.code);
      setExpectedFp(parsedUri.expectedFp);
      setProbedFp(parsedUri.expectedFp ?? null);
      setError(null);
      return;
    }
    setExpectedFp(undefined);
    setProbedFp(null);
    setCode(value);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!normalized || !code.trim()) {
      setError("请填写服务地址与配对码");
      return;
    }
    setBusy(true);
    try {
      const meta = await probeServerMeta(normalized);
      setProbedFp(meta.server_pubkey_fp);
      const record = await pairWithServer({
        serverUrl: normalized,
        code,
        deviceName,
        expectedFp: expectedFp ?? meta.server_pubkey_fp,
      });
      completePairing(record);
    } catch (err) {
      setError(formatUserErrorMessage(err, "配对失败"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-dvh w-full items-center justify-center bg-[var(--canvas)] p-4">
      <div className="w-full max-w-[400px] rounded-3xl border border-[var(--border)] bg-[var(--panel)] p-6 shadow-2xl">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-2xl bg-[var(--user-bg)] text-[var(--user-text)]">
            <KeyRound className="size-5" strokeWidth={1.7} />
          </div>
          <div>
            <h1 className="text-base font-medium text-[var(--text)]">连接 Hato 服务</h1>
            <p className="text-xs text-[var(--text-secondary)]">输入配对码或粘贴配对链接</p>
          </div>
        </div>

        {insecureHttp && (
          <div className="mb-4 flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 py-2 text-xs text-[var(--amber)]">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>当前为明文 HTTP 远程地址，建议改用 HTTPS。</span>
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
          <div className="space-y-1.5">
            <label className="block text-xs text-[var(--text-secondary)]" htmlFor="hato-server-url">
              服务地址
            </label>
            <input
              id="hato-server-url"
              type="text"
              value={serverUrl}
              onChange={(e) => {
                setServerUrl(e.target.value);
                setExpectedFp(undefined);
                setProbedFp(null);
              }}
              placeholder="https://hato.example.com"
              className="h-9 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 text-xs text-[var(--text)] outline-none transition focus:border-[var(--accent)]"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs text-[var(--text-secondary)]" htmlFor="hato-pair-code">
              配对码或配对链接
            </label>
            <input
              id="hato-pair-code"
              type="text"
              value={code}
              onChange={(e) => handleCodeChange(e.target.value)}
              placeholder="XXXX-XXXX 或 hato://pair?..."
              autoComplete="off"
              className="h-9 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 font-mono text-xs text-[var(--text)] outline-none transition focus:border-[var(--accent)]"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs text-[var(--text-secondary)]" htmlFor="hato-device-name">
              设备名称
            </label>
            <input
              id="hato-device-name"
              type="text"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              maxLength={80}
              className="h-9 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 text-xs text-[var(--text)] outline-none transition focus:border-[var(--accent)]"
            />
          </div>

          {probedFp && (
            <div className="flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
              <ShieldCheck className="size-3.5 shrink-0 text-[var(--ok)]" />
              <span className="truncate font-mono">{probedFp}</span>
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-[var(--danger)]/40 bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--danger)]">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="mt-2 h-10 w-full rounded-full bg-[var(--user-bg)] text-sm font-medium text-[var(--user-text)] transition hover:bg-[var(--user-bg-hover)] disabled:opacity-60"
          >
            {busy ? "正在配对…" : "配对并连接"}
          </button>
        </form>
      </div>
    </div>
  );
}

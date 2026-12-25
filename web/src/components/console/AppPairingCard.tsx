import { Check, Copy, Laptop, QrCode, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import QRCode from "qrcode";
import { useCallback, useEffect, useState } from "react";
import {
  api,
  type AppPairedDeviceRecord,
  type AppPairingCodeResponse,
} from "@/api";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/motion/card";

export interface AppPairingCardProps {
  onToast: (input: { title: string; description?: string; status?: "info" | "success" | "error" }) => void;
}

function formatCountdown(expiresAt: number, nowMs: number): string {
  const remainSec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  if (remainSec <= 0) return "已过期";
  const mins = Math.floor(remainSec / 60);
  const secs = remainSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatLastSeen(ts: number): string {
  if (!ts) return "从未连接";
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function AppPairingCard({ onToast }: AppPairingCardProps) {
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [pairing, setPairing] = useState<AppPairingCodeResponse | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<"code" | "uri" | "fp" | null>(null);
  const [devices, setDevices] = useState<AppPairedDeviceRecord[]>([]);
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadDevices = useCallback(async () => {
    setLoadingDevices(true);
    try {
      const res = await api.getAppPairingDevices();
      setDevices(res.devices ?? []);
    } catch {
      // Ignore transient errors when panel loads before auth completes.
    } finally {
      setLoadingDevices(false);
    }
  }, []);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  useEffect(() => {
    if (!pairing) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pairing]);

  const handleCopy = async (text: string, field: "code" | "uri" | "fp", title: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      onToast({ title, status: "success" });
      window.setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 1500);
    } catch {
      onToast({ title: "复制失败", description: "请手动选中文本复制。", status: "error" });
    }
  };

  const handleCreateCode = async () => {
    setCreating(true);
    try {
      const res = await api.createAppPairingCode({
        label: label.trim() || undefined,
        ttl_sec: 300,
      });
      const dataUrl = await QRCode.toDataURL(res.qr_uri, {
        margin: 2,
        width: 192,
        color: { dark: "#111827", light: "#ffffff" },
      });
      setPairing(res);
      setQrDataUrl(dataUrl);
      setNowMs(Date.now());
      onToast({ title: "配对码已生成", description: "有效期 5 分钟，单次使用。", status: "success" });
    } catch (err) {
      onToast({
        title: "生成配对码失败",
        description: err instanceof Error ? err.message : String(err),
        status: "error",
      });
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (device: AppPairedDeviceRecord) => {
    setRevokingId(device.device_id);
    try {
      await api.revokeAppPairingDevice(device.device_id);
      setDevices((prev) => prev.filter((item) => item.device_id !== device.device_id));
      onToast({
        title: "设备已吊销",
        description: device.name || device.device_id,
        status: "success",
      });
    } catch (err) {
      onToast({
        title: "吊销设备失败",
        description: err instanceof Error ? err.message : String(err),
        status: "error",
      });
    } finally {
      setRevokingId(null);
    }
  };

  const expired = pairing ? nowMs >= pairing.expires_at : false;

  return (
    <Card className="border-border/80 bg-card/90">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle className="flex items-center gap-2 text-base">
            <QrCode className="size-4 text-primary" />
            <span>配对 Hato App 设备</span>
          </CardTitle>
          <CardDescription>
            签发单次短效配对码与二维码，使用 hybrid-pqc-v1 混合后量子握手绑定桌面或移动客户端。
          </CardDescription>
        </div>
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="设备备注（如 MacBook Pro）"
            maxLength={80}
            className="h-8 w-44 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none transition focus:border-primary"
          />
          <Button
            type="button"
            size="sm"
            onClick={() => void handleCreateCode()}
            disabled={creating}
          >
            <QrCode className="size-3.5" />
            <span>{creating ? "生成中…" : "生成配对码"}</span>
          </Button>
        </div>
      </CardHeader>

      <CardContent className="space-y-5">
        {pairing && (
          <div className="flex flex-col gap-4 rounded-xl border border-border/80 bg-muted/30 p-4 sm:flex-row sm:items-start">
            {qrDataUrl && (
              <div className="shrink-0 self-center rounded-xl border border-border/60 bg-white p-2 sm:self-start">
                <img
                  src={qrDataUrl}
                  alt="Hato App pairing QR code"
                  className={`size-40 rounded-md ${expired ? "opacity-35 grayscale" : ""}`}
                />
              </div>
            )}
            <div className="min-w-0 flex-1 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-2xl font-semibold tracking-wider text-foreground">
                  {pairing.formatted_code || pairing.code}
                </span>
                <AnimatedBadge
                  status={expired ? "neutral" : "success"}
                  size="sm"
                  className="font-mono text-[11px]"
                >
                  {formatCountdown(pairing.expires_at, nowMs)}
                </AnimatedBadge>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleCopy(pairing.formatted_code || pairing.code, "code", "已复制配对码")}
                >
                  {copiedField === "code" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  <span>复制配对码</span>
                </Button>
              </div>

              <div className="space-y-1">
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <ShieldCheck className="size-3.5 text-emerald-500" />
                  <span>服务端混合后量子公钥指纹</span>
                </div>
                <div className="flex items-center gap-2">
                  <code className="truncate rounded-md bg-background/80 px-2 py-1 font-mono text-[11px] text-foreground">
                    {pairing.server_pubkey_fp}
                  </code>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleCopy(pairing.server_pubkey_fp, "fp", "已复制公钥指纹")}
                  >
                    {copiedField === "fp" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  </Button>
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-[11px] text-muted-foreground">配对链接</div>
                <div className="flex items-center gap-2">
                  <code className="truncate rounded-md bg-background/80 px-2 py-1 font-mono text-[11px] text-muted-foreground">
                    {pairing.qr_uri}
                  </code>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleCopy(pairing.qr_uri, "uri", "已复制配对链接")}
                  >
                    {copiedField === "uri" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <Laptop className="size-3.5" />
              <span>已配对设备（{devices.length}）</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void loadDevices()}
              disabled={loadingDevices}
            >
              <RefreshCw className={`size-3.5 ${loadingDevices ? "animate-spin" : ""}`} />
              <span>刷新</span>
            </Button>
          </div>

          {devices.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">
              暂无已配对的 Hato App 设备
            </div>
          ) : (
            <div className="divide-y divide-border/60 rounded-xl border border-border/70">
              {devices.map((device) => (
                <div
                  key={device.device_id}
                  className="flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {device.name || "未命名设备"}
                      </span>
                      <AnimatedBadge status={device.online ? "success" : "neutral"} size="sm" className="text-[10px]">
                        {device.online ? "在线" : "离线"}
                      </AnimatedBadge>
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {device.platform}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                      <span className="font-mono">指纹: {device.key_fingerprint.slice(0, 20)}…</span>
                      <span>最近活跃: {formatLastSeen(device.last_seen_at)}</span>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleRevoke(device)}
                    disabled={revokingId === device.device_id}
                    className="self-start text-destructive hover:bg-destructive/10 hover:text-destructive sm:self-auto"
                  >
                    <Trash2 className="size-3.5" />
                    <span>{revokingId === device.device_id ? "吊销中…" : "吊销"}</span>
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

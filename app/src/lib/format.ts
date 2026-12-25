export function formatMessageTimestamp(ts: number, nowMs = Date.now()): string {
  const d = new Date(ts);
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();

  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `今天 ${hh}:${mm}`;

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();
  if (isYesterday) return `昨天 ${hh}:${mm}`;

  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function formatShortDateGroup(ts: number, nowMs = Date.now()): string {
  const d = new Date(ts);
  const now = new Date(nowMs);
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return "今天";
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return "昨天";
  }
  return d.toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
}

export function formatElapsed(startedAt: number, nowMs = Date.now()): string {
  const sec = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}m ${rem}s`;
}

export function formatCountdown(expiresAt: number, nowMs = Date.now()): string {
  const remain = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  if (remain <= 0) return "已过期";
  const m = Math.floor(remain / 60);
  const s = remain % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatShortFingerprint(fp: string): string {
  if (!fp) return "--";
  return fp.length <= 20 ? fp : `${fp.slice(0, 12)}…${fp.slice(-8)}`;
}

const PLATFORM_LABELS: Record<string, string> = {
  macos: "macOS",
  darwin: "macOS",
  windows: "Windows",
  win32: "Windows",
  linux: "Linux",
  web: "Web",
  ios: "iOS",
  android: "Android",
};

export function formatPlatformLabel(platform: string): string {
  const trimmed = platform.trim();
  if (!trimmed) return "未知设备";
  return PLATFORM_LABELS[trimmed.toLowerCase()] ?? trimmed;
}

export function formatUserErrorMessage(input: unknown, fallback = "操作失败"): string {
  const raw =
    input instanceof Error ? input.message : typeof input === "string" ? input : "";
  const msg = raw.trim();
  if (!msg) return fallback;
  if (/^(load failed|failed to fetch|networkerror|fetch failed)/i.test(msg)) {
    return "无法连接到服务，请检查网络或服务地址";
  }
  if (/unexpected end of json input|json parse error|unexpected token.*json/i.test(msg)) {
    return "服务端返回数据异常";
  }
  if (/pairing code is invalid, expired, or already used/i.test(msg)) {
    return "配对码无效、已过期或已被使用";
  }
  if (/request timed out|timeout|aborted/i.test(msg)) {
    return "请求超时，请稍后重试";
  }
  return msg;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface TextSegment {
  type: "text" | "code";
  lang?: string;
  content: string;
}

export function splitMarkdownCodeBlocks(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const regex = /```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: "text", content: text.slice(lastIndex, match.index) });
    }
    segments.push({
      type: "code",
      lang: match[1] || undefined,
      content: match[2]!.replace(/\n$/, ""),
    });
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    segments.push({ type: "text", content: text.slice(lastIndex) });
  }
  return segments;
}

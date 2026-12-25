export interface ClientRequestMeta {
  clientIp: string;
  isHttps: boolean;
  trustedProxyHit: boolean;
}

const TAURI_ALLOWED_ORIGINS = new Set([
  "tauri://localhost",
  "https://tauri.localhost",
  "http://tauri.localhost",
  "capacitor://localhost",
]);

export function normalizeIp(ip: string): string {
  let clean = ip.trim().toLowerCase();
  // Strip IPv6 zone ID (e.g. %en0)
  const zoneIdx = clean.indexOf("%");
  if (zoneIdx !== -1) clean = clean.slice(0, zoneIdx);
  // Strip brackets around IPv6 literal
  if (clean.startsWith("[") && clean.endsWith("]")) clean = clean.slice(1, -1);
  // Strip IPv4-mapped IPv6 prefix
  if (clean.startsWith("::ffff:")) {
    const v4 = clean.slice(7);
    if (parseIpv4Uint32(v4) !== null) return v4;
  }
  return clean;
}

function parseIpv4Uint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

export function isIpInTrustedProxies(peerIp: string, trustedProxies: readonly string[]): boolean {
  const normPeer = normalizeIp(peerIp);
  if (!normPeer) return false;
  const peerV4 = parseIpv4Uint32(normPeer);

  for (const rawEntry of trustedProxies) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const slashIdx = entry.indexOf("/");
    if (slashIdx === -1) {
      if (normPeer === normalizeIp(entry)) return true;
      continue;
    }

    const baseIp = normalizeIp(entry.slice(0, slashIdx));
    const prefixStr = entry.slice(slashIdx + 1);
    const prefix = Number(prefixStr);
    const baseV4 = parseIpv4Uint32(baseIp);
    if (peerV4 !== null && baseV4 !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      if ((peerV4 & mask) === (baseV4 & mask)) return true;
    }
  }
  return false;
}

export function resolveClientRequestMeta(
  req: Request,
  peerIp: string,
  trustedProxies: readonly string[],
): ClientRequestMeta {
  const normPeer = normalizeIp(peerIp || "unknown");
  const trustedProxyHit = isIpInTrustedProxies(normPeer, trustedProxies);
  const urlIsHttps = req.url.startsWith("https://");

  if (!trustedProxyHit) {
    return {
      clientIp: normPeer,
      isHttps: urlIsHttps,
      trustedProxyHit: false,
    };
  }

  let clientIp = normPeer;
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const firstHop = xff.split(",")[0]?.trim();
    if (firstHop) {
      clientIp = normalizeIp(firstHop);
    }
  }

  const xfp = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const isHttps = xfp === "https" ? true : xfp === "http" ? false : urlIsHttps;

  return {
    clientIp,
    isHttps,
    trustedProxyHit: true,
  };
}

export function isAllowedAppOrigin(
  origin: string | null,
  requestHost: string,
  extraAllowed: readonly string[],
): boolean {
  if (!origin) return true; // Non-WebView native requests
  const trimmed = origin.trim().toLowerCase();
  if (!trimmed) return true;
  if (TAURI_ALLOWED_ORIGINS.has(trimmed)) return true;

  for (const extra of extraAllowed) {
    if (extra.trim().toLowerCase() === trimmed) return true;
  }

  try {
    const parsed = new URL(origin);
    if (parsed.host.toLowerCase() === requestHost.trim().toLowerCase()) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

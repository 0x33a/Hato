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

function parseIpv6BigInt(ip: string): bigint | null {
  if (!ip.includes(":")) return null;
  let working = ip.toLowerCase();
  // Convert trailing IPv4 dotted-quad (e.g. ::ffff:192.0.2.1) into two hex hextets.
  const lastColon = working.lastIndexOf(":");
  const tail = working.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4Uint32(tail);
    if (v4 === null) return null;
    const hi = (v4 >>> 16).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = working.split("::");
  if (dblParts.length > 2) return null;
  const left = dblParts[0] ? dblParts[0].split(":") : [];
  const right = dblParts.length === 2 && dblParts[1] ? dblParts[1].split(":") : [];
  if (dblParts.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (dblParts.length === 2 && missing === 0)) return null;

  const full = [...left, ...Array<string>(dblParts.length === 2 ? missing : 0).fill("0"), ...right];
  if (full.length !== 8) return null;
  let value = 0n;
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    value = (value << 16n) | BigInt(parseInt(part, 16));
  }
  return value;
}

export function isIpInTrustedProxies(peerIp: string, trustedProxies: readonly string[]): boolean {
  const normPeer = normalizeIp(peerIp);
  if (!normPeer) return false;
  const peerV4 = parseIpv4Uint32(normPeer);
  const peerV6 = peerV4 === null ? parseIpv6BigInt(normPeer) : null;

  for (const rawEntry of trustedProxies) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const slashIdx = entry.indexOf("/");
    if (slashIdx === -1) {
      const normEntry = normalizeIp(entry);
      if (normPeer === normEntry) return true;
      if (peerV6 !== null) {
        const entryV6 = parseIpv6BigInt(normEntry);
        if (entryV6 !== null && peerV6 === entryV6) return true;
      }
      continue;
    }

    const baseIp = normalizeIp(entry.slice(0, slashIdx));
    const prefixStr = entry.slice(slashIdx + 1).trim();
    if (!/^\d+$/.test(prefixStr)) continue;
    const prefix = Number(prefixStr);
    const baseV4 = parseIpv4Uint32(baseIp);
    if (peerV4 !== null && baseV4 !== null && prefix >= 0 && prefix <= 32) {
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      if ((peerV4 & mask) === (baseV4 & mask)) return true;
      continue;
    }
    const baseV6 = baseV4 === null ? parseIpv6BigInt(baseIp) : null;
    if (peerV6 !== null && baseV6 !== null && prefix >= 0 && prefix <= 128) {
      const shift = BigInt(128 - prefix);
      const mask = prefix === 0 ? 0n : (((1n << 128n) - 1n) >> shift) << shift;
      if ((peerV6 & mask) === (baseV6 & mask)) return true;
    }
  }
  return false;
}

function isValidIpLiteral(ip: string): boolean {
  return parseIpv4Uint32(ip) !== null || parseIpv6BigInt(ip) !== null;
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
    // Walk right-to-left skipping trusted proxy hops so attacker-injected leftmost hops are ignored.
    const hops = xff.split(",").map((h) => normalizeIp(h)).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = hops[i]!;
      if (!isValidIpLiteral(hop)) break;
      clientIp = hop;
      if (!isIpInTrustedProxies(hop, trustedProxies)) {
        break;
      }
    }
  }

  const xfpRaw = req.headers.get("x-forwarded-proto");
  const xfpHops = xfpRaw ? xfpRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : [];
  const xfp = xfpHops.length > 0 ? xfpHops[xfpHops.length - 1] : undefined;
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
  isHttps?: boolean,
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
      if (isHttps !== undefined) {
        const expectedProto = isHttps ? "https:" : "http:";
        return parsed.protocol === expectedProto;
      }
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

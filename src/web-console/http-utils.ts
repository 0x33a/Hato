import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { isLoopbackHost, type resolveWebConsoleConfig } from "../config/app.js";
import { getOptionalSecret } from "../config/secrets.js";

export interface WebConsoleReloadResult {
  slots: Array<{ slot: string; target: string; api: string; baseUrl: string }>;
  proxyCount: number;
  changes?: string[];
  warnings?: string[];
}

export class HttpStatusError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpStatusError";
  }
}

export { isLoopbackHost, LOOPBACK_HOSTS } from "../config/app.js";
const MAX_CACHE_ENTRIES = 200;
const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;

export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  if (provided.length === 0 || expected.length === 0) return false;
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

export function consoleAuthPolicy(
  cfg: ReturnType<typeof resolveWebConsoleConfig>,
  boundHost: string,
) {
  return {
    required: Boolean(cfg.authTokenEnv) || !isLoopbackHost(cfg.host) || !isLoopbackHost(boundHost),
    token: getOptionalSecret(cfg.authTokenEnv),
  };
}

export function hasConsoleAuthorization(
  req: IncomingMessage,
  policy: ReturnType<typeof consoleAuthPolicy>,
): boolean {
  if (!policy.token) return !policy.required;
  const authHeader = req.headers.authorization ?? "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (bearer && timingSafeTokenEqual(bearer, policy.token)) return true;
  const customHeader = req.headers["x-hato-token"];
  return typeof customHeader === "string" && timingSafeTokenEqual(customHeader.trim(), policy.token);
}

export function extractHostnameFromHostHeader(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    return closeIdx > 0 ? trimmed.slice(0, closeIdx + 1) : trimmed;
  }
  const colonIdx = trimmed.lastIndexOf(":");
  return colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

export function validateRequestOriginAndHost(
  req: IncomingMessage,
  method: string,
  consoleHost: string,
  requireStrictLoopback = false,
): { ok: true } | { ok: false; error: string } {
  const hostHeader = typeof req.headers.host === "string" ? req.headers.host.trim() : "";

  if (requireStrictLoopback && isLoopbackHost(consoleHost)) {
    if (!hostHeader) {
      return { ok: false, error: "Forbidden: missing Host header in anonymous loopback mode" };
    }
    const remoteAddr = req.socket?.remoteAddress;
    if (remoteAddr) {
      const cleanRemote = remoteAddr.replace(/^::ffff:/i, "").trim();
      if (!isLoopbackHost(cleanRemote)) {
        return { ok: false, error: `Forbidden non-loopback peer "${remoteAddr}"` };
      }
    }
    for (const hdr of [
      "x-forwarded-for",
      "forwarded",
      "x-real-ip",
      "cf-connecting-ip",
      "x-forwarded-host",
      "x-forwarded-proto",
    ]) {
      if (req.headers[hdr]) {
        return {
          ok: false,
          error: `Forbidden proxied request (${hdr}) in anonymous loopback mode; configure [web.console] auth_token_env`,
        };
      }
    }
  }

  // DNS rebinding defense when bound to loopback: reject unexpected Host headers.
  if (hostHeader && isLoopbackHost(consoleHost)) {
    const reqHost = extractHostnameFromHostHeader(hostHeader);
    if (!isLoopbackHost(reqHost)) {
      return { ok: false, error: `Forbidden Host header "${hostHeader}"` };
    }
  }

  const secFetchSite =
    typeof req.headers["sec-fetch-site"] === "string"
      ? req.headers["sec-fetch-site"].trim().toLowerCase()
      : "";
  if (secFetchSite === "cross-site") {
    return { ok: false, error: "Forbidden cross-site API request" };
  }

  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (originHeader) {
    try {
      const originUrl = new URL(originHeader);
      const sameHost = hostHeader && originUrl.host.toLowerCase() === hostHeader.toLowerCase();
      const isViteDevSameOrigin =
        secFetchSite === "same-origin" &&
        isLoopbackHost(consoleHost) &&
        isLoopbackHost(originUrl.hostname);
      if (!sameHost && !isViteDevSameOrigin) {
        return { ok: false, error: `Forbidden cross-origin request from "${originHeader}"` };
      }
    } catch {
      return { ok: false, error: "Malformed Origin header" };
    }
  }

  if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
    const contentType =
      typeof req.headers["content-type"] === "string"
        ? req.headers["content-type"].trim().toLowerCase()
        : "";
    const contentLength = Number(req.headers["content-length"] ?? "0");
    const hasBody =
      (Number.isFinite(contentLength) && contentLength > 0) ||
      Boolean(req.headers["transfer-encoding"]);
    if (hasBody && !contentType.startsWith("application/json")) {
      return {
        ok: false,
        error: "Unsupported Content-Type: JSON endpoints require application/json",
      };
    }
  }

  return { ok: true };
}

export function pruneCache<T extends { expiresAt: number }>(
  cache: Map<string, T>,
  nowMs = Date.now(),
): void {
  for (const [k, v] of cache.entries()) {
    if (v.expiresAt <= nowMs) {
      cache.delete(k);
    }
  }
  while (cache.size > MAX_CACHE_ENTRIES) {
    const firstKey = cache.keys().next().value;
    if (firstKey === undefined) break;
    cache.delete(firstKey);
  }
}

export const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

export function serveStaticAsset(
  staticDir: string,
  pathname: string,
  res: ServerResponse,
  headOnly: boolean,
): void {
  const indexPath = resolve(staticDir, "index.html");
  if (!existsSync(indexPath)) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (!headOnly) {
      res.end(
        `<!doctype html><html><body style="font-family:sans-serif;padding:32px;line-height:1.6">` +
          `<h2>Hato Web 控制台后端已运行</h2>` +
          `<p>前端静态产物尚未构建，请运行 <code>bun run build:web</code> 后刷新页面。</p>` +
          `</body></html>`,
      );
    } else {
      res.end();
    }
    return;
  }

  const cleanRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = resolve(staticDir, cleanRel);
  const safeCandidate =
    candidate === staticDir || candidate.startsWith(`${staticDir}${sep}`)
      ? candidate
      : indexPath;

  const targetPath =
    existsSync(safeCandidate) && statSync(safeCandidate).isFile() ? safeCandidate : indexPath;

  const ext = extname(targetPath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const bytes = readFileSync(targetPath);
  const cacheControl =
    ext === ".html"
      ? "no-store, no-cache, must-revalidate"
      : cleanRel.startsWith("assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache";

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": bytes.byteLength,
    "Cache-Control": cacheControl,
  });
  if (headOnly) {
    res.end();
    return;
  }
  res.end(bytes);
}

export function maskSecretPreview(secret: string): string {
  const clean = secret.trim();
  if (clean.length <= 8) return "***";
  return `${clean.slice(0, 4)}***${clean.slice(-4)}`;
}

export async function readJsonBody(
  req: IncomingMessage,
  options?: { signal?: AbortSignal },
): Promise<unknown> {
  const signal = options?.signal;
  if (signal?.aborted || req.destroyed) {
    throw new DOMException("Aborted", "AbortError");
  }
  if (req.readableEnded) {
    return {};
  }

  const raw = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > MAX_JSON_BODY_BYTES) {
        fail(new HttpStatusError(413, "Request body exceeds 16MB limit"));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onClose = () => {
      fail(new DOMException("Aborted", "AbortError"));
    };

    const onAbort = () => {
      req.pause();
      fail(new DOMException("Aborted", "AbortError"));
    };

    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpStatusError(400, "Invalid JSON request body");
  }
}

export const MEDIA_SESSION_COOKIE_NAME = "hato_media_session";
export const SAFE_RASTER_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/**
 * Inspects file magic bytes and returns a safe raster image MIME type, or null if unrecognized.
 */
export function detectSafeRasterImageMime(
  buf: Buffer,
): "image/png" | "image/jpeg" | "image/webp" | "image/gif" | null {
  if (buf.length >= 8) {
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return "image/png";
    }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6) {
    const sig = buf.subarray(0, 6).toString("ascii");
    if (sig === "GIF87a" || sig === "GIF89a") {
      return "image/gif";
    }
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

/**
 * Sends image bytes with strict MIME allowlisting, nosniff, and sandbox CSP headers.
 */
export function sendSafeImageBuffer(
  res: ServerResponse,
  bytes: Buffer,
  declaredMime?: string | null,
): void {
  const sniffed = detectSafeRasterImageMime(bytes);
  const normalizedDeclared = declaredMime?.trim().toLowerCase() ?? "";
  const contentType =
    sniffed ??
    (SAFE_RASTER_IMAGE_MIMES.has(normalizedDeclared)
      ? normalizedDeclared
      : "application/octet-stream");
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "private, max-age=300",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
  if (contentType === "application/octet-stream") {
    headers["Content-Disposition"] = "attachment";
  }
  res.writeHead(200, headers);
  res.end(bytes);
}

/**
 * Safely decodes a URI path segment, converting malformed percent-encoding to HTTP 400.
 */
export function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpStatusError(400, "Malformed URL path parameter");
  }
}

export function createMediaSessionCookieValue(
  secret: string,
  nowMs = Date.now(),
  ttlSec = 86_400,
): string {
  const exp = Math.floor(nowMs / 1000) + ttlSec;
  const sig = createHmac("sha256", secret)
    .update(`hato-media-session-v1:${exp}`)
    .digest("hex");
  return `${exp}.${sig}`;
}

export function verifyMediaSessionCookie(
  req: IncomingMessage,
  secret: string,
  nowMs = Date.now(),
): boolean {
  if (!secret) return false;
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader !== "string" || !cookieHeader) return false;
  let token = "";
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    if (name === MEDIA_SESSION_COOKIE_NAME) {
      token = part.slice(eqIdx + 1).trim();
      break;
    }
  }
  if (!token) return false;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return false;
  const expRaw = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  if (!/^\d+$/.test(expRaw) || !/^[a-f0-9]{64}$/i.test(providedSig)) {
    return false;
  }
  const exp = Number.parseInt(expRaw, 10);
  if (!Number.isFinite(exp) || exp < Math.floor(nowMs / 1000)) {
    return false;
  }
  const expectedSig = createHmac("sha256", secret)
    .update(`hato-media-session-v1:${expRaw}`)
    .digest("hex");
  return timingSafeTokenEqual(providedSig.toLowerCase(), expectedSig.toLowerCase());
}

export function formatMediaSessionSetCookieHeader(
  secret: string,
  req: IncomingMessage,
  ttlSec = 86_400,
): string {
  const value = createMediaSessionCookieValue(secret, Date.now(), ttlSec);
  const forwardedProto =
    typeof req.headers["x-forwarded-proto"] === "string"
      ? req.headers["x-forwarded-proto"].split(",")[0]?.trim().toLowerCase()
      : "";
  const isSecure =
    forwardedProto === "https" || Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
  return `${MEDIA_SESSION_COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/api/; Max-Age=${ttlSec}${isSecure ? "; Secure" : ""}`;
}

export function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
  });
  res.end(json);
}

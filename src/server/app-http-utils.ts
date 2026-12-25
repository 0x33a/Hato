import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { ApiErrorPayload, AppErrorCode } from "@hato/protocol";
import { inferMimeFromFilename } from "../app-sync/mappers.js";

export const MEDIA_COOKIE_NAME = "hato_app_media_session";
export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

export class AppApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppApiError";
  }
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxHits: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const prev = this.hits.get(key) ?? [];
    const kept = prev.filter((ts) => ts > cutoff);
    if (kept.length >= this.maxHits) {
      this.hits.set(key, kept);
      return false;
    }
    kept.push(now);
    this.hits.set(key, kept);
    return true;
  }
}

export function appJson(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

export function appError(
  code: AppErrorCode | string,
  message: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  const payload: { error: ApiErrorPayload } = {
    error: { code: code as AppErrorCode, message },
  };
  return appJson(payload, status, extraHeaders);
}

export async function readAppJsonBody<T = Record<string, unknown>>(req: Request): Promise<T> {
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (contentLength > MAX_JSON_BODY_BYTES) {
    throw new AppApiError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
  }
  const text = await req.text();
  if (text.length > MAX_JSON_BODY_BYTES) {
    throw new AppApiError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AppApiError(400, "INVALID_JSON", "Invalid JSON body");
  }
}

/**
 * Parse an optional JSON body: empty body yields `{}`, while oversized or malformed JSON fails fast.
 */
export async function readOptionalAppJsonBody<T = Record<string, unknown>>(req: Request): Promise<T> {
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (contentLength > MAX_JSON_BODY_BYTES) {
    throw new AppApiError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
  }
  const text = await req.text();
  if (text.length > MAX_JSON_BODY_BYTES) {
    throw new AppApiError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
  }
  if (!text.trim()) {
    return {} as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AppApiError(400, "INVALID_JSON", "Invalid JSON body");
  }
}

export function sanitizeUploadFilename(name: string): string {
  const base = name.replace(/[/\\]/g, "_").replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "_").trim();
  return base.slice(0, 120) || "upload.bin";
}

export function parseCookieValue(cookieHeader: string, targetName: string): string | null {
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === targetName) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

export function serveAppStaticAsset(appDistDir: string | undefined, pathname: string): Response {
  if (!appDistDir) {
    return new Response("Hato App frontend is not built yet.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  const root = resolve(appDistDir);
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = resolve(root, rel);
  const safePath = candidate.startsWith(root) && existsSync(candidate) && statSync(candidate).isFile()
    ? candidate
    : join(root, "index.html");

  if (!existsSync(safePath)) {
    return new Response("Hato App frontend is not built yet.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const ext = extname(safePath).toLowerCase();
  const mime = inferMimeFromFilename(safePath);
  const bytes = readFileSync(safePath);
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": mime,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
    },
  });
}

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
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
  private readonly maxKeys = 10_000;
  private opsSincePrune = 0;

  constructor(
    private readonly maxHits: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    this.opsSincePrune += 1;
    if (this.opsSincePrune >= 256 || this.hits.size >= this.maxKeys) {
      this.prune(cutoff);
      this.opsSincePrune = 0;
    }
    const prev = this.hits.get(key) ?? [];
    const kept = prev.filter((ts) => ts > cutoff);
    if (kept.length >= this.maxHits) {
      this.hits.delete(key);
      this.hits.set(key, kept);
      return false;
    }
    kept.push(now);
    this.hits.delete(key);
    this.hits.set(key, kept);
    while (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
    return true;
  }

  private prune(cutoff: number): void {
    for (const [k, list] of this.hits) {
      if (list.length === 0 || list[list.length - 1]! <= cutoff) {
        this.hits.delete(k);
      }
    }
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

async function readBoundedText(req: Request, maxBytes: number): Promise<string> {
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AppApiError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
  }
  if (!req.body) {
    return "";
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new AppApiError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (totalBytes === 0) return "";
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

export async function readAppJsonBody<T = Record<string, unknown>>(req: Request): Promise<T> {
  const text = await readBoundedText(req, MAX_JSON_BODY_BYTES);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AppApiError(400, "INVALID_REQUEST", "Invalid JSON body");
  }
}

/**
 * Parse an optional JSON body: empty body yields `{}`, while oversized or malformed JSON fails fast.
 */
export async function readOptionalAppJsonBody<T = Record<string, unknown>>(req: Request): Promise<T> {
  const text = await readBoundedText(req, MAX_JSON_BODY_BYTES);
  if (!text.trim()) {
    return {} as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AppApiError(400, "INVALID_REQUEST", "Invalid JSON body");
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
  let isSafeFile = false;
  if (candidate === root || candidate.startsWith(`${root}${sep}`)) {
    try {
      isSafeFile = existsSync(candidate) && statSync(candidate).isFile();
    } catch {
      isSafeFile = false;
    }
  }
  const safePath = isSafeFile ? candidate : join(root, "index.html");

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

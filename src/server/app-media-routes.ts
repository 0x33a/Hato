import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { inferExtFromMime, inferMediaKind, inferMimeFromFilename, toAppMediaRef } from "../app-sync/mappers.js";
import { isSensitiveFilePath } from "../utils/sensitive-path.js";
import { detectSafeRasterImageMime } from "../web-console/http-utils.js";
import type { AppBusinessRouteContext } from "./app-business-routes.js";
import { appError, appJson, sanitizeUploadFilename } from "./app-http-utils.js";
import { getOrCreateMediaThumbnail, isThumbnailableRaster } from "./app-media-thumb.js";
import type { VerifiedSession } from "./app-session-store.js";

const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;
const SAFE_INLINE_MEDIA_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "audio/mp4",
  "audio/aac",
  "video/mp4",
  "video/webm",
  "application/pdf",
]);

function normalizeMime(raw: string | undefined | null): string {
  const base = (raw ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!base || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base)) {
    return "application/octet-stream";
  }
  return base;
}

export async function handleAppMediaDownload(
  ctx: AppBusinessRouteContext,
  mediaId: string,
  preAuthSession?: VerifiedSession | null,
): Promise<Response> {
  const { req, cors, business } = ctx;
  if (!mediaId || mediaId.includes("/") || mediaId.includes("..")) {
    return appError("INVALID_REQUEST", "Invalid mediaId", 400, cors);
  }
  const session = preAuthSession ?? ctx.authenticateMedia(req);
  if (!session) return appError("UNAUTHORIZED", "Invalid or expired media session", 401, cors);
  const rec = business.repo.app.getMediaById(mediaId);
  if (!rec || rec.canonicalUserId !== session.canonicalUserId || !existsSync(rec.localPath)) {
    return appError("NOT_FOUND", "Media not found", 404, cors);
  }
  if (isSensitiveFilePath(rec.localPath)) {
    return appError("UNAUTHORIZED", "Access to sensitive file is forbidden", 403, cors);
  }

  const rawMime = normalizeMime(rec.mimeType || inferMimeFromFilename(rec.filename));
  const reqUrl = new URL(req.url);
  const wantsThumb =
    reqUrl.searchParams.get("variant") === "thumb" || reqUrl.searchParams.get("thumb") === "1";

  let servePath = rec.localPath;
  let mimeType = rawMime;
  let etag = `"sha256-${rec.sha256}"`;
  if (wantsThumb && isThumbnailableRaster(rawMime)) {
    const thumbPath =
      rec.thumbPath && existsSync(rec.thumbPath)
        ? rec.thumbPath
        : await getOrCreateMediaThumbnail(rec.localPath, rec.sha256, business.dataDir ?? resolve("data"));
    if (thumbPath) {
      servePath = thumbPath;
      mimeType = "image/jpeg";
      etag = `"thumb-sha256-${rec.sha256}"`;
    }
  }

  const isInlineSafe = SAFE_INLINE_MEDIA_MIMES.has(mimeType);
  const effectiveContentType = isInlineSafe ? mimeType : "application/octet-stream";
  const safeFilename = sanitizeUploadFilename(rec.filename || "download.bin");
  const baseHeaders: Record<string, string> = {
    ...cors,
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, max-age=31536000, immutable",
    "Accept-Ranges": "bytes",
    ...(isInlineSafe ? {} : { "Content-Disposition": `attachment; filename="${safeFilename}"` }),
  };

  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch.split(",").map((s) => s.trim()).includes(etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  const totalSize = statSync(servePath).size;
  const rangeHeader = req.headers.get("range");

  if (rangeHeader && rangeHeader.startsWith("bytes=")) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || (!match[1] && !match[2])) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${totalSize}` },
      });
    }
    let start: number;
    let end: number;
    if (!match[1] && match[2]) {
      // RFC 9110 suffix-byte-range-spec: last N bytes
      const suffix = Number.parseInt(match[2], 10);
      if (!Number.isFinite(suffix) || suffix <= 0 || totalSize === 0) {
        return new Response(null, {
          status: 416,
          headers: { ...baseHeaders, "Content-Range": `bytes */${totalSize}` },
        });
      }
      start = Math.max(0, totalSize - suffix);
      end = totalSize - 1;
    } else {
      start = Number.parseInt(match[1]!, 10);
      end = match[2] ? Math.min(totalSize - 1, Number.parseInt(match[2], 10)) : totalSize - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalSize) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${totalSize}` },
      });
    }
    const slice = Bun.file(servePath).slice(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Type": effectiveContentType,
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Content-Length": String(end - start + 1),
      },
    });
  }

  return new Response(Bun.file(servePath), {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Type": effectiveContentType,
      "Content-Length": String(totalSize),
    },
  });
}

export async function handleAppMediaUpload(
  ctx: AppBusinessRouteContext,
  uid: string,
): Promise<Response> {
  const { req, cors, business } = ctx;
  const maxBytes = ctx.mediaMaxUploadMb * 1024 * 1024;
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes + MULTIPART_OVERHEAD_BYTES) {
    return appError("PAYLOAD_TOO_LARGE", `Upload exceeds ${ctx.mediaMaxUploadMb}MB limit`, 413, cors);
  }
  const form = await req.formData();
  const fileEntry = form.get("file");
  if (!fileEntry || typeof fileEntry === "string") {
    return appError("INVALID_REQUEST", "Missing multipart field 'file'", 400, cors);
  }
  if (fileEntry.size > maxBytes) {
    return appError("PAYLOAD_TOO_LARGE", `File exceeds ${ctx.mediaMaxUploadMb}MB limit`, 413, cors);
  }
  const rawPurpose = form.get("purpose");
  const purpose = typeof rawPurpose === "string" ? rawPurpose.trim() : "chat";
  const buf = Buffer.from(await fileEntry.arrayBuffer());
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const origName = sanitizeUploadFilename(fileEntry.name || "upload.bin");
  const detectedMime = detectSafeRasterImageMime(buf);
  const candidateMime = normalizeMime(detectedMime ?? (fileEntry.type || inferMimeFromFilename(origName)));
  const mimeType = SAFE_INLINE_MEDIA_MIMES.has(candidateMime)
    ? candidateMime
    : detectedMime ?? "application/octet-stream";
  const kind = inferMediaKind(mimeType, origName, purpose === "sticker" ? "sticker" : undefined);

  const dataDir = business.dataDir ?? resolve("data");
  const inboundDir = resolve(dataDir, "media", "inbound");
  mkdirSync(inboundDir, { recursive: true });
  const sourceType = purpose === "sticker" ? "sticker" : purpose === "library" ? "notebook" : "message";
  const sourceId = `upload_${sha256.slice(0, 16)}`;

  const existing = business.repo.app
    .listMediaBySource(uid, sourceType, sourceId)
    .find((m) => m.sha256 === sha256);
  if (existing) {
    if (!existsSync(existing.localPath)) {
      const resolvedExisting = resolve(existing.localPath);
      if (resolvedExisting.startsWith(inboundDir + sep)) {
        writeFileSync(resolvedExisting, buf);
      }
    }
    if (existsSync(existing.localPath)) {
      return appJson({ media: toAppMediaRef(existing) }, 200, cors);
    }
  }

  const ext = extname(origName) || inferExtFromMime(mimeType);
  const storedPath = join(inboundDir, `${sha256.slice(0, 16)}_${randomBytes(4).toString("hex")}${ext}`);
  writeFileSync(storedPath, buf);

  const rec = business.repo.app.registerMedia({
    canonicalUserId: uid,
    sourceType,
    sourceId,
    kind,
    filename: origName,
    mimeType,
    byteSize: buf.byteLength,
    sha256,
    localPath: storedPath,
  });
  return appJson({ media: toAppMediaRef(rec) }, 201, cors);
}

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { inferExtFromMime, inferMediaKind, inferMimeFromFilename, toAppMediaRef } from "../app-sync/mappers.js";
import { detectSafeRasterImageMime } from "../web-console/http-utils.js";
import type { AppBusinessRouteContext } from "./app-business-routes.js";
import { appError, appJson, sanitizeUploadFilename } from "./app-http-utils.js";
import { getOrCreateMediaThumbnail, isThumbnailableRaster } from "./app-media-thumb.js";

export function handleAppMediaDownload(
  ctx: AppBusinessRouteContext,
  mediaId: string,
): Response {
  const { req, cors, business } = ctx;
  if (!mediaId || mediaId.includes("/")) {
    return appError("INVALID_ARGUMENT", "Invalid mediaId", 400, cors);
  }
  const session = ctx.authenticateMedia(req);
  if (!session) return appError("UNAUTHORIZED", "Invalid or expired media session", 401, cors);
  const rec = business.repo.app.getMediaById(mediaId);
  if (!rec || rec.canonicalUserId !== session.canonicalUserId || !existsSync(rec.localPath)) {
    return appError("NOT_FOUND", "Media not found", 404, cors);
  }

  const baseMime = rec.mimeType || inferMimeFromFilename(rec.filename);
  const reqUrl = new URL(req.url);
  const wantsThumb =
    reqUrl.searchParams.get("variant") === "thumb" || reqUrl.searchParams.get("thumb") === "1";

  let servePath = rec.localPath;
  let mimeType = baseMime;
  let etag = `"sha256-${rec.sha256}"`;
  if (wantsThumb && isThumbnailableRaster(baseMime)) {
    const thumbPath =
      rec.thumbPath && existsSync(rec.thumbPath)
        ? rec.thumbPath
        : getOrCreateMediaThumbnail(rec.localPath, rec.sha256, business.dataDir ?? resolve("data"));
    if (thumbPath) {
      servePath = thumbPath;
      mimeType = "image/jpeg";
      etag = `"thumb-sha256-${rec.sha256}"`;
    }
  }

  const baseHeaders: Record<string, string> = {
    ...cors,
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, max-age=31536000, immutable",
    "Accept-Ranges": "bytes",
  };

  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch.split(",").map((s) => s.trim()).includes(etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  const totalSize = statSync(servePath).size;
  const rangeHeader = req.headers.get("range");

  if (rangeHeader && rangeHeader.startsWith("bytes=")) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${totalSize}` },
      });
    }
    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(totalSize - 1, Number.parseInt(match[2], 10)) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= totalSize) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${totalSize}` },
      });
    }
    const slice = readFileSync(servePath).subarray(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Type": mimeType,
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Content-Length": String(slice.byteLength),
      },
    });
  }

  return new Response(Bun.file(servePath), {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Type": mimeType,
      "Content-Length": String(totalSize),
    },
  });
}

export async function handleAppMediaUpload(
  ctx: AppBusinessRouteContext,
  uid: string,
): Promise<Response> {
  const { req, cors, business } = ctx;
  const form = await req.formData();
  const fileEntry = form.get("file");
  if (!fileEntry || typeof fileEntry === "string") {
    return appError("INVALID_ARGUMENT", "Missing multipart field 'file'", 400, cors);
  }
  const maxBytes = ctx.mediaMaxUploadMb * 1024 * 1024;
  if (fileEntry.size > maxBytes) {
    return appError("PAYLOAD_TOO_LARGE", `File exceeds ${ctx.mediaMaxUploadMb}MB limit`, 413, cors);
  }
  const rawPurpose = form.get("purpose");
  const purpose = typeof rawPurpose === "string" ? rawPurpose.trim() : "chat";
  const buf = Buffer.from(await fileEntry.arrayBuffer());
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const origName = sanitizeUploadFilename(fileEntry.name || "upload.bin");
  const detectedMime = detectSafeRasterImageMime(buf);
  const mimeType = detectedMime ?? (fileEntry.type || inferMimeFromFilename(origName));
  const kind = inferMediaKind(mimeType, origName, purpose === "sticker" ? "sticker" : undefined);

  const dataDir = business.dataDir ?? resolve("data");
  const inboundDir = join(dataDir, "media", "inbound");
  mkdirSync(inboundDir, { recursive: true });
  const ext = extname(origName) || inferExtFromMime(mimeType);
  const storedPath = join(inboundDir, `${sha256.slice(0, 16)}_${randomBytes(4).toString("hex")}${ext}`);
  writeFileSync(storedPath, buf);

  const sourceType = purpose === "sticker" ? "sticker" : purpose === "library" ? "notebook" : "message";
  const rec = business.repo.app.registerMedia({
    canonicalUserId: uid,
    sourceType,
    sourceId: `upload_${sha256.slice(0, 16)}`,
    kind,
    filename: origName,
    mimeType,
    byteSize: buf.byteLength,
    sha256,
    localPath: storedPath,
  });
  return appJson({ media: toAppMediaRef(rec) }, 201, cors);
}

import { existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const THUMB_MAX_SIDE = 480;
const THUMB_MIME_ALLOWLIST = new Set(["image/jpeg", "image/png", "image/webp"]);

export function isThumbnailableRaster(mimeType: string): boolean {
  const normalized = mimeType.split(";", 1)[0]!.trim().toLowerCase();
  return THUMB_MIME_ALLOWLIST.has(normalized);
}

function isValidSha256(sha: string): boolean {
  return /^[a-f0-9]{16,64}$/i.test(sha);
}

/**
 * Generates (or returns cached) a <=480px JPEG thumbnail for raster images.
 * Uses macOS `sips` first on darwin, then falls back to `ffmpeg`.
 * Returns `null` if generation fails or neither tool is available.
 */
export function getOrCreateMediaThumbnail(
  origPath: string,
  sha256: string,
  dataDir: string,
): string | null {
  if (!existsSync(origPath) || !isValidSha256(sha256)) return null;

  const thumbsDir = join(dataDir, "media", "thumbs");
  mkdirSync(thumbsDir, { recursive: true });
  const targetPath = join(thumbsDir, `${sha256.toLowerCase()}.jpg`);
  if (existsSync(targetPath)) return targetPath;

  const tmpPath = join(thumbsDir, `${sha256.toLowerCase()}.tmp.${process.pid}.jpg`);
  const candidates: string[][] = [];
  if (process.platform === "darwin" && existsSync("/usr/bin/sips")) {
    candidates.push([
      "/usr/bin/sips",
      "-Z",
      String(THUMB_MAX_SIDE),
      "-s",
      "format",
      "jpeg",
      "-s",
      "formatOptions",
      "80",
      origPath,
      "--out",
      tmpPath,
    ]);
  }
  candidates.push([
    "ffmpeg",
    "-y",
    "-loglevel",
    "error",
    "-i",
    origPath,
    "-vf",
    `scale='min(${THUMB_MAX_SIDE},iw)':'min(${THUMB_MAX_SIDE},ih)':force_original_aspect_ratio=decrease`,
    "-frames:v",
    "1",
    "-q:v",
    "5",
    tmpPath,
  ]);

  for (const cmd of candidates) {
    try {
      const res = Bun.spawnSync(cmd, { stdout: "ignore", stderr: "ignore" });
      if (res.exitCode === 0 && existsSync(tmpPath)) {
        renameSync(tmpPath, targetPath);
        return targetPath;
      }
    } catch {
      // Try next candidate tool.
    } finally {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup error.
        }
      }
    }
  }
  return null;
}

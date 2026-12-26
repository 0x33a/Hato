import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const THUMB_MAX_SIDE = 480;
const THUMB_TIMEOUT_MS = 8_000;
const THUMB_MIME_ALLOWLIST = new Set(["image/jpeg", "image/png", "image/webp"]);
const inFlightThumbs = new Map<string, Promise<string | null>>();

export function isThumbnailableRaster(mimeType: string): boolean {
  const normalized = mimeType.split(";", 1)[0]!.trim().toLowerCase();
  return THUMB_MIME_ALLOWLIST.has(normalized);
}

function isValidSha256(sha: string): boolean {
  return /^[a-f0-9]{16,64}$/i.test(sha);
}

/**
 * Generates (or returns cached) a <=480px JPEG thumbnail for raster images asynchronously
 * without blocking the Bun event loop. Uses macOS `sips` on darwin, then `ffmpeg`, `magick`,
 * and `convert` as fallbacks. Returns `null` if generation fails or no tool is available.
 */
export function getOrCreateMediaThumbnail(
  origPath: string,
  sha256: string,
  dataDir: string,
): Promise<string | null> {
  if (!existsSync(origPath) || !isValidSha256(sha256)) {
    return Promise.resolve(null);
  }

  const normalizedSha = sha256.toLowerCase();
  const thumbsDir = join(dataDir, "media", "thumbs");
  mkdirSync(thumbsDir, { recursive: true });
  const targetPath = join(thumbsDir, `${normalizedSha}.jpg`);
  if (existsSync(targetPath)) {
    return Promise.resolve(targetPath);
  }

  const flightKey = `${thumbsDir}:${normalizedSha}`;
  const existing = inFlightThumbs.get(flightKey);
  if (existing) return existing;

  const job = generateThumbnailAsync(origPath, targetPath, thumbsDir, normalizedSha).finally(() => {
    inFlightThumbs.delete(flightKey);
  });
  inFlightThumbs.set(flightKey, job);
  return job;
}

async function generateThumbnailAsync(
  origPath: string,
  targetPath: string,
  thumbsDir: string,
  normalizedSha: string,
): Promise<string | null> {
  const tmpPath = join(thumbsDir, `${normalizedSha}.tmp.${process.pid}.${randomBytes(4).toString("hex")}.jpg`);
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
  candidates.push(
    [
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
    ],
    ["magick", origPath, "-auto-orient", "-thumbnail", `${THUMB_MAX_SIDE}x${THUMB_MAX_SIDE}>`, "-quality", "80", tmpPath],
    ["convert", origPath, "-auto-orient", "-thumbnail", `${THUMB_MAX_SIDE}x${THUMB_MAX_SIDE}>`, "-quality", "80", tmpPath],
  );

  for (const cmd of candidates) {
    const bin = cmd[0]!.includes("/") ? cmd[0]! : Bun.which(cmd[0]!, { PATH: process.env.PATH });
    if (!bin) continue;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const proc = Bun.spawn([bin, ...cmd.slice(1)], {
        stdout: "ignore",
        stderr: "ignore",
        env: process.env,
      });
      const timedOut = await Promise.race([
        proc.exited.then(() => false),
        new Promise<boolean>((resolveTimeout) => {
          timer = setTimeout(() => {
            try {
              proc.kill();
            } catch {
              // ignore
            }
            resolveTimeout(true);
          }, THUMB_TIMEOUT_MS);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!timedOut && (await proc.exited) === 0 && existsSync(tmpPath)) {
        renameSync(tmpPath, targetPath);
        return targetPath;
      }
    } catch {
      if (timer) clearTimeout(timer);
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

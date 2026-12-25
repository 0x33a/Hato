import { describe, expect, test } from "bun:test";
import http from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getOrCreateMediaThumbnail, isThumbnailableRaster } from "../src/server/app-media-thumb.js";
import { tryHandleHatodOpsRoute } from "../src/web-console/hatod-ops-routes.js";

describe("media thumbnails", () => {
  test("isThumbnailableRaster allows JPEG/PNG/WebP and excludes GIF/non-image", () => {
    expect(isThumbnailableRaster("image/png")).toBe(true);
    expect(isThumbnailableRaster("image/jpeg")).toBe(true);
    expect(isThumbnailableRaster("image/webp; charset=binary")).toBe(true);
    expect(isThumbnailableRaster("image/gif")).toBe(false);
    expect(isThumbnailableRaster("audio/webm")).toBe(false);
    expect(isThumbnailableRaster("application/pdf")).toBe(false);
  });

  test("getOrCreateMediaThumbnail generates and caches JPEG thumbnail for PNG", () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-thumb-"));
    try {
      // Minimal valid 1x1 PNG
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const origPath = join(dir, "sample.png");
      writeFileSync(origPath, pngBytes);
      const sha = createHash("sha256").update(pngBytes).digest("hex");

      const first = getOrCreateMediaThumbnail(origPath, sha, dir);
      expect(first).not.toBeNull();
      expect(existsSync(first!)).toBe(true);

      const second = getOrCreateMediaThumbnail(origPath, sha, dir);
      expect(second).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hatod ops routes", () => {
  test("returns 503 when hatod socket does not exist", async () => {
    const prev = process.env.HATO_HATOD_SOCKET;
    process.env.HATO_HATOD_SOCKET = join(tmpdir(), `hatod-missing-${Date.now()}.sock`);
    try {
      let statusCode = 0;
      let bodyText = "";
      const fakeReq = new http.IncomingMessage(null as never);
      const fakeRes = {
        headersSent: false,
        setHeader() {},
        writeHead(code: number) {
          statusCode = code;
          return this;
        },
        end(chunk?: string | Buffer) {
          bodyText = chunk ? chunk.toString() : "";
        },
      } as unknown as http.ServerResponse;

      const handled = await tryHandleHatodOpsRoute(
        fakeReq,
        fakeRes,
        "/api/ops/hatod/status",
        "GET",
      );
      expect(handled).toBe(true);
      expect(statusCode).toBe(503);
      const parsed = JSON.parse(bodyText) as { ok: boolean; available: boolean };
      expect(parsed.ok).toBe(false);
      expect(parsed.available).toBe(false);

      const unhandled = await tryHandleHatodOpsRoute(
        fakeReq,
        fakeRes,
        "/api/other",
        "GET",
      );
      expect(unhandled).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.HATO_HATOD_SOCKET;
      else process.env.HATO_HATOD_SOCKET = prev;
    }
  });

  test("proxies GET /api/ops/hatod/status to Unix socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hatod-sock-"));
    const sockPath = join(dir, "hatod.sock");
    const prev = process.env.HATO_HATOD_SOCKET;
    process.env.HATO_HATOD_SOCKET = sockPath;

    const server = http.createServer((req, res) => {
      if (req.url === "/v1/status" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, current_release: "v0.2.0", channel: "stable" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    try {
      let statusCode = 0;
      let bodyText = "";
      const fakeReq = new http.IncomingMessage(null as never);
      const fakeRes = {
        headersSent: false,
        setHeader() {},
        writeHead(code: number) {
          statusCode = code;
          return this;
        },
        end(chunk?: string | Buffer) {
          bodyText = chunk ? chunk.toString() : "";
        },
      } as unknown as http.ServerResponse;

      const handled = await tryHandleHatodOpsRoute(
        fakeReq,
        fakeRes,
        "/api/ops/hatod/status",
        "GET",
      );
      expect(handled).toBe(true);
      expect(statusCode).toBe(200);
      const parsed = JSON.parse(bodyText) as { ok: boolean; current_release: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.current_release).toBe("v0.2.0");
    } finally {
      server.close();
      if (prev === undefined) delete process.env.HATO_HATOD_SOCKET;
      else process.env.HATO_HATOD_SOCKET = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

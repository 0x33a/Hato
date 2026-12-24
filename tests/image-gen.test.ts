import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import {
  buildImagesGenerationsUrl,
  DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_IMAGE_GEN_TIMEOUT_MS,
  detectImageFormatFromBuffer,
  formatImageApiHttpError,
  generateOpenAiImage,
  resolveImageOutputFilename,
  validateOpenAiImageFormatOptions,
} from "../src/media/image-gen.js";
import { HatoToolsHttpMcpServer } from "../src/persona/agy/mcp-server.js";
import { ImageGenJobRunner } from "../src/persona/image-gen-runner.js";
import { createEmptyPersonaToolHost } from "../src/persona/runtime-interface.js";
import { buildPersonaToolSet } from "../src/persona/tool-registry.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { formatUserFacingTicketFallback } from "../src/utils/logger.js";
import { buildWorkerTools } from "../src/worker/builtin-pi/tools.js";

describe("OpenAI-compatible image_gen", () => {
  it("uses relaxed default generation and download timeouts", () => {
    assert.equal(DEFAULT_IMAGE_GEN_TIMEOUT_MS, 300_000);
    assert.equal(DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS, 60_000);
  });
  it("builds /v1/images/generations URLs cleanly", () => {
    assert.equal(
      buildImagesGenerationsUrl("https://claudeflare.top/v1"),
      "https://claudeflare.top/v1/images/generations",
    );
    assert.equal(
      buildImagesGenerationsUrl("https://api.openai.com"),
      "https://api.openai.com/v1/images/generations",
    );
  });

  it("saves b64_json output inside workspace and supports response_format fallback + url download", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let calls = 0;

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/images/generations") {
          calls += 1;
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          if (body.model === "image-2" && body.response_format === "b64_json") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Unknown parameter: response_format" } }));
            return;
          }
          if (body.model === "image-2") {
            const addr = server.address() as AddressInfo;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                data: [{ url: `http://127.0.0.1:${addr.port}/img/1.png` }],
              }),
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ b64_json: pngBytes.toString("base64") }],
            }),
          );
          return;
        }
        if (req.url === "/img/1.png") {
          res.writeHead(200, { "Content-Type": "image/png" });
          res.end(pngBytes);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const workspaceDir = mkdtempSync(join(tmpdir(), "hato-imggen-"));

    try {
      const proxyRouter = new ScopedProxyRouter([]);

      // 1. image-2.5 via b64_json
      const res25 = await generateOpenAiImage({
        prompt: "cute blue bird",
        model: "image-2.5",
        filename: "bird_25.png",
        workspaceDir,
        providerSlug: "claudeflare",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        proxyRouter,
      });
      assert.equal(res25.ok, true);
      assert.equal(res25.files.length, 1);
      assert.equal(res25.files[0]?.relativePath, "bird_25.png");
      assert.equal(existsSync(res25.files[0]!.path), true);
      assert.deepEqual(readFileSync(res25.files[0]!.path), pngBytes);

      // 2. image-2 via response_format 400 fallback + URL download
      const res2 = await generateOpenAiImage({
        prompt: "cute blue bird",
        model: "image-2",
        filename: "bird_2.png",
        workspaceDir,
        providerSlug: "claudeflare",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        proxyRouter,
      });
      assert.equal(res2.ok, true);
      assert.equal(res2.files[0]?.relativePath, "bird_2.png");
      assert.deepEqual(readFileSync(res2.files[0]!.path), pngBytes);
      assert.equal(calls, 3);
    } finally {
      server.close();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it("uses 'image' for single reference image and 'image[]' for multiple reference images", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const capturedBodies: string[] = [];

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/images/edits") {
          capturedBodies.push(Buffer.concat(chunks).toString("utf8"));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ b64_json: pngBytes.toString("base64") }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const workspaceDir = mkdtempSync(join(tmpdir(), "hato-imggen-edit-"));

    try {
      const ref1 = join(workspaceDir, "ref1.png");
      const ref2 = join(workspaceDir, "ref2.png");
      writeFileSync(ref1, pngBytes);
      writeFileSync(ref2, pngBytes);

      const proxyRouter = new ScopedProxyRouter([]);

      const single = await generateOpenAiImage({
        prompt: "edit single",
        model: "gpt-image-2.5",
        referenceImagePaths: [ref1],
        workspaceDir,
        providerSlug: "claudeflare",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        proxyRouter,
      });
      assert.equal(single.ok, true);
      assert.match(capturedBodies[0]!, /name="image"; filename="ref1\.png"/);
      assert.doesNotMatch(capturedBodies[0]!, /name="image\[\]"/);

      const multi = await generateOpenAiImage({
        prompt: "edit multi",
        model: "gpt-image-2.5",
        referenceImagePaths: [ref1, ref2],
        workspaceDir,
        providerSlug: "claudeflare",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        proxyRouter,
      });
      assert.equal(multi.ok, true);
      assert.match(capturedBodies[1]!, /name="image\[\]"; filename="ref1\.png"/);
      assert.match(capturedBodies[1]!, /name="image\[\]"; filename="ref2\.png"/);
    } finally {
      server.close();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

test("generateOpenAiImage retries transient 503 and socket errors but fails fast on 400", async () => {
  let mode: "503_then_ok" | "reset_then_ok" | "400_fail" = "503_then_ok";
  let attempts = 0;
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const server = createServer((req, res) => {
    attempts++;
    req.resume();
    req.on("end", () => {
      if (mode === "503_then_ok" && attempts === 1) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "No available compatible accounts" } }));
        return;
      }
      if (mode === "reset_then_ok" && attempts === 1) {
        req.socket.destroy();
        return;
      }
      if (mode === "400_fail") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Duplicate parameter: 'image'" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: pngBytes.toString("base64") }] }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const workspaceDir = mkdtempSync(join(tmpdir(), "hato-imggen-retry-"));
  const proxyRouter = new ScopedProxyRouter([]);

  try {
    mode = "503_then_ok";
    attempts = 0;
    const r1 = await generateOpenAiImage({
      prompt: "retry 503",
      workspaceDir,
      providerSlug: "claudeflare",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test-key",
      proxyRouter,
      sleepFn: async () => {},
    });
    assert.equal(r1.ok, true);
    assert.equal(attempts, 2);

    mode = "reset_then_ok";
    attempts = 0;
    const r2 = await generateOpenAiImage({
      prompt: "retry reset",
      workspaceDir,
      providerSlug: "claudeflare",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test-key",
      proxyRouter,
      sleepFn: async () => {},
    });
    assert.equal(r2.ok, true);
    assert.equal(attempts, 2);

    mode = "400_fail";
    attempts = 0;
    const r3 = await generateOpenAiImage({
      prompt: "bad request",
      workspaceDir,
      providerSlug: "claudeflare",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test-key",
      proxyRouter,
      sleepFn: async () => {},
    });
    assert.equal(r3.ok, false);
    assert.equal(attempts, 1);
    assert.match(r3.error ?? "", /HTTP 400/);
  } finally {
    server.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

describe("Image API & ticket fallback formatting", () => {
  it("extracts readable message and code from Image API JSON errors without raw JSON braces", () => {
    const raw = JSON.stringify({
      error: {
        message:
          "Your request was rejected by the safety system. safety_violations=[sexual].",
        type: "image_generation_user_error",
        param: "",
        code: "moderation_blocked",
      },
    });
    const formatted = formatImageApiHttpError(400, raw);
    assert.equal(
      formatted,
      "Image API HTTP 400 (moderation_blocked): Your request was rejected by the safety system. safety_violations=[sexual].",
    );
    assert.doesNotMatch(formatted, /\{|\}/);
  });

  it("maps ticket failures to friendly Chinese fallback messages without leaking raw errors", () => {
    const moderationFallback = formatUserFacingTicketFallback({
      status: "failed",
      briefTitle: "绘制图片: Japanese anime watercolor illust",
      narrationHint:
        "图片生成失败 (gpt-image-2): Image API HTTP 400 (moderation_blocked): Your request was rejected by the safety system. safety_violations=[sexual].",
      caveats: [],
    });
    assert.match(moderationFallback, /安全审核限制/);
    assert.doesNotMatch(moderationFallback, /Image API HTTP|moderation_blocked|Japanese anime|\{/);

    const timeoutFallback = formatUserFacingTicketFallback({
      status: "timeout",
      briefTitle: "运行脚本",
      narrationHint: "worker timed out after 120s",
    });
    assert.match(timeoutFallback, /超时/);

    const cancelledFallback = formatUserFacingTicketFallback({
      status: "cancelled",
      briefTitle: "运行脚本",
      narrationHint: "cancelled by user",
    });
    assert.match(cancelledFallback, /取消/);

    const upstreamFallback = formatUserFacingTicketFallback({
      status: "failed",
      briefTitle: "查询数据",
      narrationHint: "503 UNAVAILABLE",
    });
    assert.match(upstreamFallback, /上游服务繁忙或异常/);

    const genericFallback = formatUserFacingTicketFallback({
      status: "failed",
      briefTitle: "执行命令",
      narrationHint: "Exit code 1: ENOENT",
    });
    assert.match(genericFallback, /没有顺利完成/);
    assert.doesNotMatch(genericFallback, /ENOENT|Exit code/);

    const doneFallback = formatUserFacingTicketFallback({
      status: "done",
      briefTitle: "生成图片",
      narrationHint: "已完成图片生成",
      caveats: ["已完成图片生成", "注意查收"],
    });
    assert.equal(doneFallback, "已完成图片生成\n需要注意：注意查收");
  });
});

describe("image_gen output_format, GIF animation options, and filename resolution", () => {
  const gif89aBytes = Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b,
  ]);
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const webpBytes = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  ]);

  it("validates output_format, frame_count (2-16), and frame_duration_ms (>=20)", () => {
    assert.deepEqual(validateOpenAiImageFormatOptions({}), { ok: true, value: {} });
    assert.deepEqual(validateOpenAiImageFormatOptions({ outputFormat: "  " }), { ok: true, value: {} });
    assert.deepEqual(validateOpenAiImageFormatOptions({ outputFormat: " GIF " }), {
      ok: true,
      value: { outputFormat: "gif" },
    });
    assert.deepEqual(validateOpenAiImageFormatOptions({ outputFormat: "JPG" }), {
      ok: true,
      value: { outputFormat: "jpeg" },
    });
    assert.deepEqual(
      validateOpenAiImageFormatOptions({
        outputFormat: "gif",
        frameCount: 2,
        frameDurationMs: 20,
      }),
      { ok: true, value: { outputFormat: "gif", frameCount: 2, frameDurationMs: 20 } },
    );
    assert.deepEqual(
      validateOpenAiImageFormatOptions({
        outputFormat: "gif",
        frameCount: 16,
        frameDurationMs: 250,
      }),
      { ok: true, value: { outputFormat: "gif", frameCount: 16, frameDurationMs: 250 } },
    );

    const invalidCases = [
      { outputFormat: "mp4" },
      { outputFormat: "gif", frameCount: 1 },
      { outputFormat: "gif", frameCount: 17 },
      { outputFormat: "gif", frameCount: 4.5 },
      { outputFormat: "gif", frameCount: Number.NaN },
      { outputFormat: "gif", frameDurationMs: 19 },
      { outputFormat: "gif", frameDurationMs: 0 },
      { outputFormat: "gif", frameDurationMs: 20.5 },
      { frameCount: 4 },
      { frameDurationMs: 200 },
      { outputFormat: "png", frameCount: 4 },
      { outputFormat: "webp", frameDurationMs: 100 },
    ];
    for (const bad of invalidCases) {
      const res = validateOpenAiImageFormatOptions(bad);
      assert.equal(res.ok, false, `Expected invalid for ${JSON.stringify(bad)}`);
    }
  });

  it("detects image format magic bytes and resolves matching output extensions", () => {
    assert.equal(detectImageFormatFromBuffer(gif89aBytes), "gif");
    assert.equal(detectImageFormatFromBuffer(Buffer.from("GIF87a1234", "ascii")), "gif");
    assert.equal(detectImageFormatFromBuffer(pngBytes), "png");
    assert.equal(detectImageFormatFromBuffer(jpegBytes), "jpeg");
    assert.equal(detectImageFormatFromBuffer(webpBytes), "webp");
    assert.equal(detectImageFormatFromBuffer(Buffer.from("not-an-image")), null);

    // Default timestamp filenames match detected or requested format
    assert.equal(
      resolveImageOutputFilename({
        requestedFormat: "gif",
        detectedFormat: "gif",
        index: 0,
        total: 1,
        timestamp: 12345,
      }),
      "generated_12345.gif",
    );
    assert.equal(
      resolveImageOutputFilename({
        requestedFormat: "webp",
        detectedFormat: "webp",
        index: 1,
        total: 2,
        timestamp: 12345,
      }),
      "generated_12345_2.webp",
    );

    // Mismatched image extension is rewritten to actual format (e.g. cat.png -> cat.gif)
    assert.equal(
      resolveImageOutputFilename({
        rawFilename: "cat.png",
        requestedFormat: "gif",
        detectedFormat: "gif",
        index: 0,
        total: 1,
        timestamp: 12345,
      }),
      "cat.gif",
    );
    // Multi-output with subdirectory and mismatched extension
    assert.equal(
      resolveImageOutputFilename({
        rawFilename: "sub/cat.png",
        requestedFormat: "gif",
        detectedFormat: "gif",
        index: 0,
        total: 2,
        timestamp: 12345,
      }),
      "sub/cat_1.gif",
    );
    // Missing or non-image extension appends format extension
    assert.equal(
      resolveImageOutputFilename({
        rawFilename: "cat_dance",
        requestedFormat: "gif",
        detectedFormat: "gif",
        index: 0,
        total: 1,
        timestamp: 12345,
      }),
      "cat_dance.gif",
    );
    assert.equal(
      resolveImageOutputFilename({
        rawFilename: "cat.v1",
        requestedFormat: "gif",
        detectedFormat: "gif",
        index: 0,
        total: 1,
        timestamp: 12345,
      }),
      "cat.v1.gif",
    );
    // Equivalent JPEG extension (.jpeg vs .jpg) is preserved
    assert.equal(
      resolveImageOutputFilename({
        rawFilename: "photo.jpeg",
        requestedFormat: "jpeg",
        detectedFormat: "jpeg",
        index: 0,
        total: 1,
        timestamp: 12345,
      }),
      "photo.jpeg",
    );
    // Truthful magic bytes take priority if upstream ignored output_format="gif" and returned PNG
    assert.equal(
      resolveImageOutputFilename({
        rawFilename: "anim.gif",
        requestedFormat: "gif",
        detectedFormat: "png",
        index: 0,
        total: 1,
        timestamp: 12345,
      }),
      "anim.png",
    );
    // Falls back to requestedFormat when payload has unknown magic bytes
    assert.equal(
      resolveImageOutputFilename({
        rawFilename: "anim.png",
        requestedFormat: "gif",
        detectedFormat: null,
        index: 0,
        total: 1,
        timestamp: 12345,
      }),
      "anim.gif",
    );
  });

  it("serializes optional output_format, frame_count, frame_duration_ms for generations & edits and saves .gif", async () => {
    const capturedJsonBodies: Array<Record<string, unknown>> = [];
    const capturedMultipartBodies: string[] = [];

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/images/generations") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          capturedJsonBodies.push(body);
          if (body.model === "no-response-format-gif" && body.response_format === "b64_json") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Unknown parameter: response_format" } }));
            return;
          }
          const payload = body.output_format === "gif" ? gif89aBytes : pngBytes;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ b64_json: payload.toString("base64") }] }));
          return;
        }
        if (req.url === "/v1/images/edits") {
          capturedMultipartBodies.push(Buffer.concat(chunks).toString("utf8"));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ b64_json: gif89aBytes.toString("base64") }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const workspaceDir = mkdtempSync(join(tmpdir(), "hato-imggen-gif-"));

    try {
      const proxyRouter = new ScopedProxyRouter([]);

      // 1. Default call omits all three optional fields
      const defaultRes = await generateOpenAiImage({
        prompt: "static png",
        workspaceDir,
        providerSlug: "claudeflare",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        proxyRouter,
      });
      assert.equal(defaultRes.ok, true);
      assert.equal("output_format" in capturedJsonBodies[0]!, false);
      assert.equal("frame_count" in capturedJsonBodies[0]!, false);
      assert.equal("frame_duration_ms" in capturedJsonBodies[0]!, false);
      assert.match(defaultRes.files[0]!.relativePath, /\.png$/);

      // 2. GIF with only output_format="gif" omits frame_count and frame_duration_ms and auto-saves .gif
      const gifMinimal = await generateOpenAiImage({
        prompt: "waving chibi cat",
        model: "gpt-image-2.6-sunburst",
        outputFormat: "gif",
        workspaceDir,
        providerSlug: "claudeflare",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        proxyRouter,
      });
      assert.equal(gifMinimal.ok, true);
      assert.equal(capturedJsonBodies[1]!.output_format, "gif");
      assert.equal(capturedJsonBodies[1]!.response_format, "b64_json");
      assert.equal("frame_count" in capturedJsonBodies[1]!, false);
      assert.equal("frame_duration_ms" in capturedJsonBodies[1]!, false);
      assert.match(gifMinimal.files[0]!.relativePath, /^generated_\d+\.gif$/);
      assert.equal(readFileSync(gifMinimal.files[0]!.path).subarray(0, 6).toString("ascii"), "GIF89a");

      // 3. GIF with frame_count + frame_duration_ms + response_format 400 fallback + .png filename rewrite
      const gifFull = await generateOpenAiImage({
        prompt: "looping cat dance",
        model: "no-response-format-gif",
        outputFormat: "gif",
        frameCount: 4,
        frameDurationMs: 200,
        filename: "cat_dance.png",
        workspaceDir,
        providerSlug: "claudeflare",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        proxyRouter,
      });
      assert.equal(gifFull.ok, true);
      assert.equal(gifFull.files[0]!.relativePath, "cat_dance.gif");
      assert.equal(readFileSync(gifFull.files[0]!.path).subarray(0, 6).toString("ascii"), "GIF89a");
      // First attempt had response_format, fallback retry dropped response_format while retaining GIF options
      assert.equal(capturedJsonBodies[2]!.output_format, "gif");
      assert.equal(capturedJsonBodies[2]!.frame_count, 4);
      assert.equal(capturedJsonBodies[2]!.frame_duration_ms, 200);
      assert.equal(capturedJsonBodies[2]!.response_format, "b64_json");
      assert.equal(capturedJsonBodies[3]!.output_format, "gif");
      assert.equal(capturedJsonBodies[3]!.frame_count, 4);
      assert.equal(capturedJsonBodies[3]!.frame_duration_ms, 200);
      assert.equal("response_format" in capturedJsonBodies[3]!, false);

      // 4. Multipart /v1/images/edits also forwards output_format, frame_count, frame_duration_ms
      const refPath = join(workspaceDir, "ref.png");
      writeFileSync(refPath, pngBytes);
      const gifEdit = await generateOpenAiImage({
        prompt: "animate this cat waving",
        model: "gpt-image-2.6-sunburst",
        outputFormat: "gif",
        frameCount: 6,
        frameDurationMs: 150,
        filename: "waving_ref",
        referenceImagePaths: [refPath],
        workspaceDir,
        providerSlug: "claudeflare",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        proxyRouter,
      });
      assert.equal(gifEdit.ok, true);
      assert.equal(gifEdit.files[0]!.relativePath, "waving_ref.gif");
      assert.match(capturedMultipartBodies[0]!, /name="output_format"\r\n\r\ngif/);
      assert.match(capturedMultipartBodies[0]!, /name="frame_count"\r\n\r\n6/);
      assert.match(capturedMultipartBodies[0]!, /name="frame_duration_ms"\r\n\r\n150/);

      // 5. Invalid format options fail fast without hitting the HTTP server
      const callsBeforeInvalid = capturedJsonBodies.length;
      const badRes = await generateOpenAiImage({
        prompt: "missing gif format",
        frameCount: 4,
        workspaceDir,
        providerSlug: "claudeflare",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        proxyRouter,
      });
      assert.equal(badRes.ok, false);
      assert.match(badRes.error ?? "", /output_format="gif"/);
      assert.equal(capturedJsonBodies.length, callsBeforeInvalid);
    } finally {
      server.close();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it("wires output_format, frame_count, and frame_duration_ms across Persona tools, AGY MCP, ImageGenJobRunner, and builtin-pi Worker", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/images/generations") {
          capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ b64_json: gif89aBytes.toString("base64") }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const tempDir = mkdtempSync(join(tmpdir(), "hato-imggen-wire-"));
    const dbHandle = openDatabase(":memory:");
    const repo = new HatoRepository(dbHandle.db);
    const prevKey = process.env.TEST_IMAGE_GIF_API_KEY;
    process.env.TEST_IMAGE_GIF_API_KEY = "test-gif-key";

    try {
      const cfg = createDefaultHatoConfig();
      cfg.paths.workspaces_dir = join(tempDir, "workspaces");
      const proxyRouter = new ScopedProxyRouter([]);
      const fakeModelRegistry = {
        listProviders: () => [
          {
            slug: "mock-openai",
            api: "openai-completions",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKeyEnv: "TEST_IMAGE_GIF_API_KEY",
          },
        ],
        resolveSlot: () => ({
          target: "mock-openai/gpt-image-2.6-sunburst",
          providerSlug: "mock-openai",
          model: { id: "gpt-image-2.6-sunburst", reasoning: false },
        }),
        resolveSlotThinkingLevel: () => "off",
        listTargets: () => ["mock-openai/gpt-image-2.6-sunburst"],
        resolveTarget: () => ({
          target: "mock-openai/gpt-image-2.6-sunburst",
          providerSlug: "mock-openai",
          model: { id: "gpt-image-2.6-sunburst", reasoning: false },
        }),
      } as any;

      const emitted: any[] = [];
      const runner = new ImageGenJobRunner({
        getHatoConfig: () => cfg,
        repo,
        bus: {
          emit: async (evt: any) => {
            emitted.push(evt);
          },
        } as any,
        getModelRegistry: () => fakeModelRegistry,
        proxyRouter,
      });

      // 1. Persona buildPersonaToolSet -> tool-registry -> tickets -> ImageGenJobRunner
      let forwardedInput: Record<string, unknown> | null = null;
      const dispatchedIds = new Set<string>();
      const toolHost = createEmptyPersonaToolHost({
        imageGen: (input) => {
          forwardedInput = input as unknown as Record<string, unknown>;
          return runner.enqueue(input);
        },
      });
      const personaTools = buildPersonaToolSet({
        repo,
        modelRegistry: fakeModelRegistry,
        proxyRouter,
        mcpPool: null,
        hatoConfigPath: join(tempDir, "hato.toml"),
        getHatoConfig: () => cfg,
        getMemoryStore: () => null,
        getPersonalSkills: () => [],
        getEffectiveTimezone: () => "Asia/Shanghai",
        getActiveTurnOriginChannel: () => "qq",
        getActivePhotoSender: () => null,
        getToolHost: () => toolHost,
        turnGuards: {
          getWebToolCallCount: () => 0,
          incrementWebToolCallCount: () => {},
          getConsecutiveWebFailures: () => 0,
          resetConsecutiveWebFailures: () => {},
          incrementConsecutiveWebFailures: () => {},
          getDispatchedTicketIds: () => dispatchedIds,
          getInspectTicketsCount: () => 0,
          incrementInspectTicketsCount: () => 1,
        },
        onDispatchedTask: () => {},
        onSentFile: () => {},
        onPersonaThinkingLevelChanged: () => {},
        onReloadRuntimeFallback: () => {},
        isTurnActive: () => false,
        markPendingTranscriptRefresh: () => {},
        onMemoryRecalled: () => {},
        onBeforeToolExecute: async () => {},
      });
      const personaImageGen = personaTools.find((t) => t.name === "image_gen")!;
      assert.ok(personaImageGen);

      // Verify JSON Schema exposed to both builtin Persona and AGY MCP server
      const mcpServer = new HatoToolsHttpMcpServer({ getTools: () => personaTools });
      try {
        const exposed = mcpServer.listExposedTools().find((t) => t.name === "image_gen")!;
        const schema = exposed.parameters as {
          properties?: Record<string, { enum?: unknown[]; type?: string }>;
          required?: string[];
        };
        assert.deepEqual(schema.properties?.output_format?.enum, ["png", "jpeg", "webp", "gif"]);
        assert.equal(schema.properties?.frame_count?.type, "number");
        assert.equal(schema.properties?.frame_duration_ms?.type, "number");
        assert.deepEqual(schema.required, ["prompt"]);
      } finally {
        await mcpServer.close();
      }

      // Invalid Persona tool input fails synchronously without enqueuing a ticket
      const rejected = await personaImageGen.execute(
        "call_bad",
        { prompt: "bad gif", output_format: "gif", frame_count: 99 },
        undefined,
        undefined,
      );
      assert.equal(forwardedInput, null);
      assert.match((rejected.content[0] as { text: string }).text, /Invalid image_gen parameters/);

      // Valid Persona tool input enqueues and completes end-to-end with a .gif artifact
      await personaImageGen.execute(
        "call_ok",
        {
          prompt: "animated cat sticker",
          model: "gpt-image-2.6-sunburst",
          output_format: "gif",
          frame_count: 4,
          frame_duration_ms: 200,
          filename: "sticker.png",
        },
        undefined,
        undefined,
      );
      await runner.drainPending();

      assert.equal((forwardedInput as any)?.outputFormat, "gif");
      assert.equal((forwardedInput as any)?.frameCount, 4);
      assert.equal((forwardedInput as any)?.frameDurationMs, 200);
      assert.equal(capturedBodies[0]!.output_format, "gif");
      assert.equal(capturedBodies[0]!.frame_count, 4);
      assert.equal(capturedBodies[0]!.frame_duration_ms, 200);
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0].result.status, "done");
      assert.equal(emitted[0].result.artifacts[0].filename, "sticker.gif");
      assert.equal(
        readFileSync(emitted[0].result.artifacts[0].path).subarray(0, 6).toString("ascii"),
        "GIF89a",
      );
      assert.equal(emitted[0].result.trace.steps[0].args.outputFormat, "gif");
      assert.equal(emitted[0].result.trace.steps[0].args.frameCount, 4);
      assert.equal(emitted[0].result.trace.steps[0].args.frameDurationMs, 200);

      // 2. Builtin-pi Worker image_gen forwards GIF options and writes .gif in worker workspace
      const workerWs = join(tempDir, "worker-ws");
      const workerTools = await buildWorkerTools({
        deps: {
          repo,
          modelRegistry: fakeModelRegistry,
          proxyRouter,
          activeChildren: new Map(),
          terminateChildProcess: () => ({
            cleanup: () => {},
            done: Promise.resolve({ confirmed: true, forceKilled: false }),
          }),
        },
        ticket: {
          ticketId: "t_worker_gif",
          canonicalUserId: "owner",
          backend: "builtin-pi",
          briefTitle: "worker gif",
          contextId: "ctx_worker_gif",
          externalSessionId: null,
        },
        mandate: {
          workspace_mode: "isolated",
          workspace_dir: workerWs,
          is_host_repo: false,
          network: "egress",
          timeout_ms: 10_000,
          skills: [],
          allowed_mcp_servers: [],
          confirm_before: [],
        },
        hatoConfig: cfg,
        state: { lookedBackTotal: 0, approvedConfirmKeys: new Set() },
        onAskUser: () => {},
        onRequestConfirm: () => {},
        onFinishTask: () => {},
      });
      const workerImageGen = workerTools.find((t) => t.name === "image_gen")!;
      assert.ok(workerImageGen);
      const workerOut = await workerImageGen.execute(
        "worker_call_1",
        {
          prompt: "worker animated cat",
          model: "gpt-image-2.6-sunburst",
          output_format: "gif",
          frame_count: 8,
          frame_duration_ms: 120,
        },
        undefined,
        undefined,
      );
      const workerDetails = workerOut.details as {
        ok: boolean;
        files: Array<{ path: string; relativePath: string }>;
      };
      assert.equal(workerDetails.ok, true);
      assert.match(workerDetails.files[0]!.relativePath, /^generated_\d+\.gif$/);
      assert.equal(capturedBodies[1]!.output_format, "gif");
      assert.equal(capturedBodies[1]!.frame_count, 8);
      assert.equal(capturedBodies[1]!.frame_duration_ms, 120);
      assert.equal(readFileSync(workerDetails.files[0]!.path).subarray(0, 6).toString("ascii"), "GIF89a");
    } finally {
      if (prevKey === undefined) {
        delete process.env.TEST_IMAGE_GIF_API_KEY;
      } else {
        process.env.TEST_IMAGE_GIF_API_KEY = prevKey;
      }
      dbHandle.close();
      server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

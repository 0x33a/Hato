import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ActorLock } from "../src/bus/actor-bus.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { ScopedContextHttpMcpServer } from "../src/dispatch/context-server.js";
import { ProactiveCareScheduler } from "../src/dispatch/proactive-care.js";
import { persistExtractedOpenLoops } from "../src/memory/open-loop-extractor.js";
import { buildBatchUserPreview } from "../src/persona/agent.js";
import {
  evaluateAcpPermissionRequest,
  isHatoToolsPermissionRequest,
} from "../src/persona/agy/acp-session.js";
import { parseLocalDateTimeToEpochMs } from "../src/time/clock.js";
import { authorizePersonaFilePath } from "../src/utils/sensitive-path.js";
import {
  createMediaSessionCookieValue,
  detectSafeRasterImageMime,
  verifyMediaSessionCookie,
} from "../src/web-console/http-utils.js";
import { WebConsoleServer } from "../src/web-console/server.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";

describe("Phase 1 & 2 hardening regressions", () => {
  test("ProactiveCareScheduler pauses immediately on no_reply after sent message and backs off/pauses on repeated deferred no_reply/failed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-p1-proactive-"));
    try {
      const dbHandle = openDatabase(join(dir, "test.db"));
      const repo = new HatoRepository(dbHandle.db);
      repo.ensureOwner({
        canonicalUserId: "u1",
        timezone: "Asia/Singapore",
        proactiveChannel: "last_active",
      });

      const cfg = createDefaultHatoConfig();
      expect(cfg.owner.proactive_channel).toBe("last_active");
      cfg.owner.timezone = "Asia/Singapore";
      cfg.owner.quiet_hours = { start: "00:00", end: "00:00" };
      cfg.memory.open_loops = { defer_after_chat_minutes: 5, max_unanswered_streak: 3 };

      const now = parseLocalDateTimeToEpochMs("2026-12-23 10:00", "Asia/Singapore")!;
      const alreadySentLoop = repo.createOpenLoop({
        canonicalUserId: "u1",
        content: "落枕好点了吗",
        dueAt: now - 1000,
        notifyChannel: "qq",
      });
      repo.updateOpenLoop(alreadySentLoop.id, { unansweredStreak: 1 });

      const deferredLoop = repo.createOpenLoop({
        canonicalUserId: "u1",
        content: "喝水提醒",
        dueAt: now - 1000,
        notifyChannel: "tg",
      });

      let calls = 0;
      const scheduler = new ProactiveCareScheduler({
        getHatoConfig: () => cfg,
        repo,
        actorLock: new ActorLock(),
        deliverOpenLoop: async () => {
          calls += 1;
          return "no_reply";
        },
      });

      await scheduler.tick(now);
      expect(calls).toBe(2);
      expect(repo.getOpenLoop(alreadySentLoop.id)!.status).toBe("paused");
      const firstBackoff = repo.getOpenLoop(deferredLoop.id)!;
      expect(firstBackoff.status).toBe("pending");
      expect(firstBackoff.dueAt).toBe(now + 30 * 60_000);

      // Second deferred no_reply -> 60 min backoff
      await scheduler.tick(firstBackoff.dueAt);
      const secondBackoff = repo.getOpenLoop(deferredLoop.id)!;
      expect(secondBackoff.status).toBe("pending");
      expect(secondBackoff.dueAt).toBe(firstBackoff.dueAt + 60 * 60_000);

      // Third deferred no_reply -> paused
      await scheduler.tick(secondBackoff.dueAt);
      expect(repo.getOpenLoop(deferredLoop.id)!.status).toBe("paused");

      // dispose() awaits in-flight tick
      let releaseTick!: () => void;
      const tickGate = new Promise<void>((r) => {
        releaseTick = r;
      });
      let markStarted!: () => void;
      const deliverStarted = new Promise<void>((r) => {
        markStarted = r;
      });
      let tickFinished = false;
      const slowLoop = repo.createOpenLoop({
        canonicalUserId: "u1",
        content: "慢任务",
        dueAt: now - 1000,
        notifyChannel: "qq",
      });
      const slowScheduler = new ProactiveCareScheduler({
        getHatoConfig: () => cfg,
        repo,
        actorLock: new ActorLock(),
        deliverOpenLoop: async () => {
          markStarted();
          await tickGate;
          tickFinished = true;
          return "sent";
        },
      });
      const tickPromise = slowScheduler.tick(now);
      await deliverStarted;
      const disposePromise = slowScheduler.dispose();
      await Bun.sleep(20);
      expect(tickFinished).toBe(false);
      releaseTick();
      await Promise.all([tickPromise, disposePromise]);
      expect(tickFinished).toBe(true);
      expect(repo.getOpenLoop(slowLoop.id)!.unansweredStreak).toBe(1);

      dbHandle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persistExtractedOpenLoops records source IM channel (qq/tg) and falls back to default", () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-p1-openloop-ch-"));
    try {
      const dbHandle = openDatabase(join(dir, "test.db"));
      const repo = new HatoRepository(dbHandle.db);
      repo.ensureOwner({
        canonicalUserId: "u1",
        timezone: "Asia/Singapore",
        proactiveChannel: "last_active",
      });
      const now = parseLocalDateTimeToEpochMs("2026-12-23 10:00", "Asia/Singapore")!;
      persistExtractedOpenLoops({
        repo,
        canonicalUserId: "u1",
        timezone: "Asia/Singapore",
        openLoops: [{ content: "晚上记得复查脖子", dueAt: "2026-12-23 20:00" }],
        sourceMsgId: "msg_qq_1",
        notifyChannel: "qq",
        nowMs: now,
      });
      persistExtractedOpenLoops({
        repo,
        canonicalUserId: "u1",
        timezone: "Asia/Singapore",
        openLoops: [{ content: "Web 提醒", dueAt: "2026-12-23 21:00" }],
        sourceMsgId: "msg_web_1",
        notifyChannel: "web",
        nowMs: now,
      });
      const loops = repo.listOpenLoops("u1", 10);
      expect(loops.find((l) => l.sourceMsgId === "msg_qq_1")?.notifyChannel).toBe("qq");
      expect(loops.find((l) => l.sourceMsgId === "msg_web_1")?.notifyChannel).toBe("default");
      dbHandle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildBatchUserPreview returns non-empty summary for sticker and image-only batches", () => {
    const stickerPreview = buildBatchUserPreview({
      canonicalUserId: "u1",
      originChannel: "tg",
      originPlatformUserId: "123",
      platformMsgIds: ["m1"],
      latestPlatformMsgId: "m1",
      combinedText: "   ",
      attachments: [{ kind: "sticker" }],
      firstTimestampMs: Date.now(),
      lastTimestampMs: Date.now(),
    });
    expect(stickerPreview).toBe("[贴纸]");

    const imgPreview = buildBatchUserPreview({
      canonicalUserId: "u1",
      originChannel: "qq",
      originPlatformUserId: "456",
      platformMsgIds: ["m2"],
      latestPlatformMsgId: "m2",
      combinedText: "",
      attachments: [],
      images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
      firstTimestampMs: Date.now(),
      lastTimestampMs: Date.now(),
    });
    expect(imgPreview).toBe("[图片]");
  });

  test("isHatoToolsPermissionRequest blocks substring bypass, dangerous kinds, and unexposed tools", () => {
    const allowed = new Set(["reply", "no_reply", "web_search"]);
    expect(
      isHatoToolsPermissionRequest(
        { title: "Run cat ~/.hato/.env # mcp_hato_tools_reply", kind: "other" },
        allowed,
      ),
    ).toBe(false);
    expect(
      isHatoToolsPermissionRequest(
        { title: "Run mcp_hato_tools_reply", kind: "execute" },
        allowed,
      ),
    ).toBe(false);
    expect(
      isHatoToolsPermissionRequest(
        {
          title: "MCP Tool secret_exec",
          kind: "other",
          rawInput: { ServerName: "hato_tools", ToolName: "secret_exec" },
        },
        allowed,
      ),
    ).toBe(false);
    expect(
      isHatoToolsPermissionRequest(
        {
          title: "MCP Tool reply",
          kind: "other",
          rawInput: { ServerName: "hato_tools", ToolName: "reply" },
        },
        allowed,
      ),
    ).toBe(true);
    expect(
      evaluateAcpPermissionRequest({
        toolCall: { title: "Run cat ~/.hato/.env # mcp_hato_tools_reply", kind: "execute" },
        allowBuiltinTools: false,
        allowedReadonlyPaths: [],
        workspaceDir: "/tmp",
        allowedHatoToolNames: allowed,
      }).allowed,
    ).toBe(false);
  });

  test("authorizePersonaFilePath does not expose implicit homedir when vm_workdir is unset", () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-p2-vmwd-"));
    const homeFile = join(homedir(), `.hato-test-guard-${Date.now()}.txt`);
    try {
      writeFileSync(homeFile, "private-note", "utf8");
      const cfg = createDefaultHatoConfig();
      cfg.paths.sqlite = join(dir, "hato.db");
      cfg.paths.workspaces_dir = join(dir, "workspaces");
      cfg.worker.execution_mode = "vm_unrestricted";
      cfg.worker.vm_workdir = "";
      const res = authorizePersonaFilePath({
        rawPath: homeFile,
        hatoConfig: cfg,
        canonicalUserId: "u1",
        action: "read",
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe("outside_allowed_dirs");
      }
    } finally {
      rmSync(homeFile, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detectSafeRasterImageMime and HMAC media session cookie helpers enforce strict validation", () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    expect(detectSafeRasterImageMime(png)).toBe("image/png");
    expect(detectSafeRasterImageMime(Buffer.from("<svg><script>alert(1)</script></svg>"))).toBeNull();

    const secret = "test-secret-value";
    const now = 1_700_000_000_000;
    const valid = createMediaSessionCookieValue(secret, now, 60);
    expect(
      verifyMediaSessionCookie(
        { headers: { cookie: `hato_media_session=${valid}` } } as any,
        secret,
        now + 10_000,
      ),
    ).toBe(true);
    expect(
      verifyMediaSessionCookie(
        { headers: { cookie: `hato_media_session=${valid}` } } as any,
        secret,
        now + 120_000,
      ),
    ).toBe(false);
    expect(
      verifyMediaSessionCookie(
        { headers: { cookie: `hato_media_session=${valid}` } } as any,
        "wrong-secret",
        now + 10_000,
      ),
    ).toBe(false);
  });

  test("POST /api/internal/events requires internal event token even on loopback with no auth_token_env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-p2-events-"));
    mkdirSync(join(dir, "prompts"), { recursive: true });
    const modelsPath = join(dir, "models.toml");
    writeFileSync(modelsPath, "[slots]\n", "utf8");
    const dbHandle = openDatabase(join(dir, "hato.db"));
    const repo = new HatoRepository(dbHandle.db);
    const cfg = createDefaultHatoConfig();
    cfg.paths.sqlite = join(dir, "hato.db");
    cfg.paths.workspaces_dir = join(dir, "workspaces");
    cfg.paths.prompts_dir = join(dir, "prompts");
    cfg.web = {
      console: { enabled: true, host: "127.0.0.1", port: 0 },
    };
    const received: string[] = [];
    const server = new WebConsoleServer({
      hatoConfigPath: join(dir, "hato.toml"),
      modelsConfigPath: modelsPath,
      envPath: join(dir, ".env"),
      staticDir: join(dir, "dist"),
      getConfig: () => cfg,
      getRepo: () => repo,
      getModelRegistry: () => new ModelRegistry(modelsPath),
      getProxyRouter: () => new ScopedProxyRouter([]),
      getBrowserRuntime: () => ({ isPendingTakeover: () => false }) as never,
      getPersonaRuntime: () => ({}) as never,
      getCompactionManager: () => ({}) as never,
      getActorLock: () => new ActorLock(),
      getSlashDeps: () => ({}) as never,
      reloadAll: async () => ({ slots: [], proxyCount: 0 }),
      onExternalEvent: async (evt) => {
        received.push(evt.title);
      },
    });
    try {
      const addr = await server.start();
      const base = `http://${addr!.host}:${addr!.port}`;
      const body = JSON.stringify({
        source: "cron",
        title: "backup done",
        status: "done",
        summary: "ok",
      });
      const unauth = await fetch(`${base}/api/internal/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      expect(unauth.status).toBe(401);
      expect(received).toEqual([]);

      const okRes = await fetch(`${base}/api/internal/events`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hato-Event-Token": server.getInternalEventToken(),
        },
        body,
      });
      expect(okRes.status).toBe(200);
      expect(received).toEqual(["backup done"]);
    } finally {
      await server.stop();
      dbHandle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ScopedContextHttpMcpServer authenticates Bearer token, returns 404 for unknown session, and does not expose DB/secret", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-p2-ctxhttp-"));
    const dbHandle = openDatabase(join(dir, "hato.db"));
    const repo = new HatoRepository(dbHandle.db);
    const srv = new ScopedContextHttpMcpServer({
      repo,
      allowedContextId: "ctx_1",
      timezone: "UTC",
    });
    try {
      const spec = srv.getSpec();
      expect(spec.type).toBe("http");
      expect("env" in spec).toBe(false);
      expect(spec.url).toContain("http://127.0.0.1:");

      const unauth = await fetch(spec.url, { method: "POST" });
      expect(unauth.status).toBe(401);

      const unknownSid = await fetch(spec.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srv.getBearerToken()}`,
          "mcp-session-id": "nonexistent-session-id",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(unknownSid.status).toBe(404);
    } finally {
      await srv.close();
      dbHandle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

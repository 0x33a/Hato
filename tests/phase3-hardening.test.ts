import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeReloader } from "../src/bootstrap/reloader.js";
import type { McpConfig } from "../src/config/mcp.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { ScriptScheduler } from "../src/dispatch/script-scheduler.js";
import { cleanupExpiredRuntimeStorage } from "../src/dispatch/workspace-gc.js";
import { AGY_CORE_TOOL_NAMES, HatoToolsHttpMcpServer } from "../src/persona/agy/mcp-server.js";
import { validateSelfConfigInput } from "../src/persona/self-config.js";
import { recallAutoMemoriesForTurn } from "../src/persona/turn-persistence.js";
import { isBlockedIpAddress } from "../src/persona/web-fetch.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import type { MemoryStore } from "../src/memory/store.js";

const MINIMAL_MODELS_TOML = `[slots]
persona = "mock/m1"
router = "mock/m1"
curator = "mock/m1"
worker = "mock/m1"

[providers.mock]
api = "openai-completions"
base_url = "https://example.invalid/v1"
[[providers.mock.models]]
id = "m1"
name = "Mock 1"
context_window = 128000
max_tokens = 4096
`;

describe("Phase 3 hardening regressions", () => {
  test("AGY_CORE_TOOL_NAMES includes image_gen, read_skill, and notebook tools, and HatoToolsHttpMcpServer returns 404 on unknown session", async () => {
    for (const tool of ["image_gen", "read_skill", "notebook_save", "notebook_search", "render_markdown_image", "browser_task"]) {
      expect(AGY_CORE_TOOL_NAMES.has(tool)).toBe(true);
    }

    const mcpServer = new HatoToolsHttpMcpServer({
      getTools: () => [],
      coreToolsOnly: true,
    });
    try {
      const unknownSid = await fetch(mcpServer.getUrl(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mcpServer.getBearerToken()}`,
          "mcp-session-id": "does-not-exist",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(unknownSid.status).toBe(404);
    } finally {
      await mcpServer.close();
    }
  });

  test("ScriptScheduler settles immediately on spawn ENOENT without hanging", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-p3-script-enoent-"));
    const dbHandle = openDatabase(join(dir, "hato.db"));
    const repo = new HatoRepository(dbHandle.db);
    const badScript = join(dir, "run.noext");
    writeFileSync(badScript, "#!/nonexistent/interpreter-xyz\necho hi\n", { mode: 0o755 });
    const cfg = createDefaultHatoConfig();
    const script = repo.registerScript({
      ticketId: "t_enoent",
      name: "bad-bin",
      cronExpr: "* * * * *",
      scriptPath: badScript,
      notifyChannel: "qq",
    });
    const scheduler = new ScriptScheduler({
      getHatoConfig: () => cfg,
      repo,
      scriptTimeoutMs: 5_000,
    });
    try {
      const started = Date.now();
      await scheduler.tick(Date.now());
      expect(Date.now() - started).toBeLessThan(3_000);
      const runs = repo.listJobRuns(script.id, 5);
      expect(runs.length).toBe(1);
      expect(runs[0]?.exitCode).not.toBe(0);
    } finally {
      await scheduler.dispose();
      dbHandle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createRuntimeReloader does not mutate hatoConfig when mcp.toml fails to parse and emits host/enabled restart warnings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-p3-reload-"));
    const hatoPath = join(dir, "hato.toml");
    const modelsPath = join(dir, "models.toml");
    const mcpPath = join(dir, "mcp.toml");
    const envPath = join(dir, ".env");
    writeFileSync(envPath, "", "utf8");
    writeFileSync(modelsPath, MINIMAL_MODELS_TOML, "utf8");

    const initialCfg = createDefaultHatoConfig();
    initialCfg.paths.sqlite = join(dir, "hato.db");
    initialCfg.owner.timezone = "UTC";
    initialCfg.web = { console: { enabled: true, host: "127.0.0.1", port: 3820 } };
    writeHatoConfig(hatoPath, initialCfg, { backup: false });
    writeFileSync(mcpPath, "[servers]\n", "utf8");

    const nextCfg = structuredClone(initialCfg);
    nextCfg.owner.timezone = "Asia/Tokyo";
    nextCfg.web = { console: { enabled: true, host: "0.0.0.0", port: 3820, auth_token_env: "TEST_CONSOLE_TOK" } };
    process.env.TEST_CONSOLE_TOK = "tok-123";

    let activeCfg = initialCfg;
    let activeMcp: McpConfig = { servers: {} };
    const reload = createRuntimeReloader({
      envPath,
      hatoConfigPath: hatoPath,
      mcpConfigPath: mcpPath,
      getHatoConfig: () => activeCfg,
      setHatoConfig: (c) => {
        activeCfg = c;
      },
      setMcpConfig: (m) => {
        activeMcp = m;
      },
      modelRegistry: new ModelRegistry(modelsPath),
      proxyRouter: new ScopedProxyRouter([]),
      debouncer: { updateDelay: () => undefined } as never,
      compactionManager: { syncScheduleMode: () => undefined } as never,
      memoryStoreFactory: { syncActiveStore: () => undefined } as never,
      mcpPool: { syncConfig: async () => undefined } as never,
      getPersonaRuntime: () =>
        ({
          getBasePersonaPrompt: () => "persona",
          onConfigReloaded: () => undefined,
        }) as never,
      memoryCurator: { onConfigReloaded: () => undefined } as never,
      markdownRenderer: { onConfigReloaded: () => undefined } as never,
      getWebConsoleServer: () => null,
      getTelegramAdapter: () => null,
      clearTelegramAdapter: () => undefined,
      ensureTelegramStarted: async () => undefined,
      getQqAdapter: () => null,
      clearQqAdapter: () => undefined,
      ensureQqStarted: async () => undefined,
    });

    try {
      // 1. Broken mcp.toml must NOT mutate activeCfg
      writeHatoConfig(hatoPath, nextCfg, { backup: false });
      writeFileSync(mcpPath, "this is = [invalid toml", "utf8");
      await expect(reload()).rejects.toThrow();
      expect(activeCfg.owner.timezone).toBe("UTC");

      // 2. Valid mcp.toml applies reload and warns about web.console.host restart
      writeFileSync(mcpPath, "[servers]\n", "utf8");
      const res = await reload();
      expect(activeCfg.owner.timezone).toBe("Asia/Tokyo");
      expect(res.changes.some((c) => c.includes("web.console.host"))).toBe(true);
      expect(activeMcp).toBeDefined();
    } finally {
      delete process.env.TEST_CONSOLE_TOK;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validateSelfConfigInput rejects empty nested config_patch objects", () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-p3-selfcfg-"));
    try {
      const cfg = createDefaultHatoConfig();
      const modelsPath = join(dir, "models.toml");
      writeFileSync(modelsPath, MINIMAL_MODELS_TOML, "utf8");
      const res = validateSelfConfigInput(
        {
          hatoConfigPath: join(dir, "hato.toml"),
          getHatoConfig: () => cfg,
          getModelRegistry: () => new ModelRegistry(modelsPath),
          repo: {} as never,
          onReloadRuntime: async () => undefined,
        },
        {
          action: "patch_hato",
          config_patch: { paths: {} },
        },
      );
      expect(res.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recallAutoMemoriesForTurn enforces independent short timeout", async () => {
    const cfg = createDefaultHatoConfig();
    cfg.memory.recall = { mode: "auto", max_results: 3, min_query_chars: 2 };
    const slowStore = {
      isConfigured: () => true,
      recall: async (_uid: string, opts: { signal?: AbortSignal }) => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        if (opts.signal?.aborted) {
          throw new Error("aborted");
        }
        return {
          ok: true,
          items: [{ id: "m1", bank: "persona" as const, text: "fact" }],
        };
      },
    } as unknown as MemoryStore;
    const started = Date.now();
    const items = await recallAutoMemoriesForTurn(
      { hatoConfig: cfg, memoryStore: slowStore },
      { canonicalUserId: "u1", queryText: "帮我查一下记忆内容", timeoutMs: 80 },
    );
    expect(items).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("isBlockedIpAddress blocks multicast, NAT64, SIIT, IPv4-compatible, and non-canonical IPv6 loopback", () => {
    expect(isBlockedIpAddress("ff02::1")).toBe(true);
    expect(isBlockedIpAddress("64:ff9b::127.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("::ffff:0:127.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("::127.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("0000:0000:0000:0000:0000:0000:0000:0001")).toBe(true);
    expect(isBlockedIpAddress("2606:4700:4700::1111")).toBe(false);
  });

  test("cleanupExpiredRuntimeStorage honors independent mediaTtlDays", () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-p3-gc-"));
    try {
      const inboundDir = join(dir, "media", "inbound");
      const logsDir = join(dir, "worker-cli", "logs");
      mkdirSync(inboundDir, { recursive: true });
      mkdirSync(logsDir, { recursive: true });

      const inboundFile = join(inboundDir, "photo.png");
      const logFile = join(logsDir, "old.log");
      writeFileSync(inboundFile, "img", "utf8");
      writeFileSync(logFile, "log", "utf8");

      const nowMs = Date.now();
      const thirtyDaysAgo = new Date(nowMs - 30 * 86_400_000);
      utimesSync(inboundFile, thirtyDaysAgo, thirtyDaysAgo);
      utimesSync(logFile, thirtyDaysAgo, thirtyDaysAgo);

      const res = cleanupExpiredRuntimeStorage({
        dataDir: dir,
        ttlDays: 14,
        mediaTtlDays: 90,
        nowMs,
      });
      expect(res.removedFiles).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

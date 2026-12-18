import { expect } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { str, obj } from "@earendil-works/pi-schema";
import { createOutboundRouter } from "../src/bootstrap/outbound-router.js";
import { registerBusEventHandlers } from "../src/bootstrap/ticket-notifier.js";
import { ActorLock, EventBus } from "../src/bus/actor-bus.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { ConfirmationService } from "../src/gateway/confirmation.js";
import {
  buildSanitizedScriptEnv,
  isValidCronExpression,
  matchesCronExpression,
  nextCronTime,
  ScriptScheduler,
} from "../src/dispatch/script-scheduler.js";
import { renderAgyPersonaAgentsMd } from "../src/persona/agy/agent-profile.js";
import { AGY_CORE_TOOL_NAMES, HatoToolsHttpMcpServer } from "../src/persona/agy/mcp-server.js";
import { AgyPersonaRuntime } from "../src/persona/agy/runtime.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { parseLocalDateTimeToEpochMs } from "../src/time/clock.js";
import { ModelRegistry } from "../src/config/models.js";
import { BrowserRuntime } from "../src/browser/runtime.js";
import { WebConsoleServer } from "../src/web-console/server.js";

test("Phase 2: POST /api/internal/events requires auth when configured and triggers external_event -> QQ fallback to TG", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hato-p2-events-"));
  const dbHandle = openDatabase(":memory:");
  const prevToken = process.env.HATO_TEST_EVENT_TOKEN;
  process.env.HATO_TEST_EVENT_TOKEN = "secret-event-token-123";
  let server: WebConsoleServer | null = null;

  try {
    const repo = new HatoRepository(dbHandle.db);
    repo.ensureOwner({ canonicalUserId: "owner", timezone: "UTC", proactiveChannel: "qq" });
    const cfg = createDefaultHatoConfig();
    cfg.paths.prompts_dir = dir;
    cfg.paths.workspaces_dir = join(dir, "workspaces");
    cfg.paths.sqlite = join(dir, "hato.db");
    cfg.owner.channels.qq.open_ids = ["qq-open-1"];
    cfg.owner.channels.tg.user_ids = [123456];
    cfg.gateway.qq.fallback_channel = "tg";
    cfg.gateway.bubbles.delay_ms_range = [0, 0];
    cfg.web = {
      ...cfg.web,
      console: {
        enabled: true,
        host: "127.0.0.1",
        port: 0,
        auth_token_env: "HATO_TEST_EVENT_TOKEN",
      },
    };

    const modelsPath = join(dir, "models.toml");
    writeFileSync(
      modelsPath,
      `[slots]
persona = "p/m"
router = "p/m"
curator = "p/m"
worker = "p/m"
hindsight_llm = "p/m"

[providers.p]
api = "openai-completions"
base_url = "http://127.0.0.1:0/v1"
api_key_env = "HATO_TEST_EVENT_TOKEN"

[[providers.p.models]]
id = "m"
name = "M"
`,
    );

    const bus = new EventBus();
    const actorLock = new ActorLock();
    const tgSent: string[] = [];
    const qqAdapter = {
      name: "qq" as const,
      capabilities: { channel: "qq" as const, supportsInlineConfirm: false, supportsDirectFileUpload: false },
      getStatus: () => ({ running: true, online: true }),
      sendText: async () => "qq-id",
      sendBubbles: async () => {
        throw new Error("QQ 500 down");
      },
    };
    const tgAdapter = {
      name: "tg" as const,
      capabilities: { channel: "tg" as const, supportsInlineConfirm: true, supportsDirectFileUpload: true },
      getStatus: () => ({ running: true, online: true }),
      sendText: async (_id: string, text: string) => {
        tgSent.push(text);
        return "tg-id-1";
      },
      sendBubbles: async (_id: string, bubbles: string[]) => {
        tgSent.push(...bubbles);
        return ["tg-id-1"];
      },
    };

    const outboundRouter = createOutboundRouter({
      getConfig: () => cfg,
      getTelegramAdapter: () => tgAdapter as never,
      getQqAdapter: () => qqAdapter as never,
      repo,
    });

    const seenNarratePrompts: string[] = [];
    const fakePersona = {
      narrateBackgroundEvent: async (p: { promptInstruction: string }) => {
        seenNarratePrompts.push(p.promptInstruction);
        return ["任务已跑完，通知已送到~"];
      },
      refreshTranscriptFromDb: () => {},
    };

    registerBusEventHandlers({
      bus,
      actorLock,
      repo,
      getConfig: () => cfg,
      getPersonaRuntime: () => fakePersona as never,
      getTurnOrchestrator: () => ({}) as never,
      getWebConsoleServer: () => server,
      confirmationService: new ConfirmationService({
        repo,
        bus,
        onFallbackConfirmDetailed: async () => ({ outcome: "not_found", message: "" }),
      }),
      outboundRouter,
      narrationSentFilesByTarget: new Map(),
    });

    const registry = new ModelRegistry(modelsPath);
    const proxyRouter = new ScopedProxyRouter([]);
    server = new WebConsoleServer({
      hatoConfigPath: join(dir, "hato.toml"),
      modelsConfigPath: modelsPath,
      getConfig: () => cfg,
      getModelRegistry: () => registry,
      getProxyRouter: () => proxyRouter,
      getRepo: () => repo,
      getPersonaRuntime: () => fakePersona as never,
      getBrowserRuntime: () => ({}) as BrowserRuntime,
      getCompactionManager: () => ({}) as never,
      getActorLock: () => actorLock,
      getSlashDeps: () => ({}) as never,
      reloadAll: async () => ({ slots: [], proxyCount: 0 }),
      onExternalEvent: async (evt) => {
        await bus.emit({
          type: "external_event",
          canonicalUserId: "owner",
          source: evt.source,
          title: evt.title,
          status: evt.status,
          summary: evt.summary,
          occurredAtMs: Date.now(),
        });
      },
    });
    const addr = await server.start();
    assert.ok(addr);
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Unauthorized fails 401
    const unauth = await fetch(`${baseUrl}/api/internal/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "loomis", title: "OCR", status: "done", summary: "ok" }),
    });
    assert.equal(unauth.status, 401);

    // Authorized succeeds and routes QQ failure -> TG fallback
    const okRes = await fetch(`${baseUrl}/api/internal/events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-event-token-123",
      },
      body: JSON.stringify({
        source: "loomis_retry",
        title: "向大师学插画 PDF",
        status: "done",
        summary: "313页已全部编译完成",
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(tgSent.length, 1);
    assert.match(tgSent[0]!, /通知已送到/);
    assert.ok(seenNarratePrompts[0]!.includes("313页已全部编译完成"));

    // ticket_needs_input also falls back from QQ -> TG cleanly without throwing
    await bus.emit({
      type: "ticket_needs_input",
      canonicalUserId: "owner",
      originChannel: "qq",
      ticketId: "t_ni_1",
      briefTitle: "确认参数",
      question: "请确认是否继续",
    });
    assert.equal(tgSent.length, 2);

    // ticket_result promptInstruction discourages redundant inspect_tickets calls
    await bus.emit({
      type: "ticket_result",
      canonicalUserId: "owner",
      originChannel: "qq",
      briefTitle: "生成成品",
      result: {
        ticket_id: "t_done_1",
        status: "done",
        narration_hint: "成品已生成完毕",
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [],
      },
    });
    assert.ok(seenNarratePrompts.at(-1)!.includes("不要重复调用 inspect_tickets"));
  } finally {
    await server?.stop();
    if (prevToken === undefined) delete process.env.HATO_TEST_EVENT_TOKEN;
    else process.env.HATO_TEST_EVENT_TOKEN = prevToken;
    dbHandle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2: ScriptScheduler supports once:YYYY-MM-DD HH:MM one-shot jobs, auto-disables, and injects safe proxy env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hato-p2-sched-"));
  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    const cfg = createDefaultHatoConfig();
    cfg.owner.timezone = "Asia/Singapore";

    expect(isValidCronExpression("once:2026-12-18 18:30")).toBe(true);
    expect(isValidCronExpression("once:2026-02-30 18:30")).toBe(false);
    expect(isValidCronExpression("once:invalid")).toBe(false);

    const tsDue = parseLocalDateTimeToEpochMs("2026-12-18 18:30", "Asia/Singapore")!;
    const tsBefore = tsDue - 60_000;
    const tsAfter = tsDue + 60_000;
    expect(matchesCronExpression("once:2026-12-18 18:30", tsDue, "Asia/Singapore")).toBe(true);
    expect(matchesCronExpression("once:2026-12-18 18:30", tsAfter, "Asia/Singapore")).toBe(false);
    expect(nextCronTime("once:2026-12-18 18:30", tsBefore, "Asia/Singapore")).toBe(tsDue);
    expect(nextCronTime("once:2026-12-18 18:30", tsAfter, "Asia/Singapore")).toBeNull();

    const env = buildSanitizedScriptEnv(
      [],
      { PATH: "/usr/bin" },
      new Set(),
      { HTTP_PROXY: "http://127.0.0.1:19270", TG_BOT_TOKEN: "must-ignore" },
    );
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:19270");
    expect(env.TG_BOT_TOKEN).toBeUndefined();

    const scriptPath = join(dir, "one_shot.sh");
    writeFileSync(scriptPath, "#!/bin/sh\necho \"$HTTP_PROXY\"\n");
    const rec = repo.registerScript({
      ticketId: "t_once",
      name: "one-shot-job",
      scriptPath,
      cronExpr: "once:2026-12-18 18:30",
      notifyChannel: "qq",
    });

    const outputs: string[] = [];
    const scheduler = new ScriptScheduler({
      repo,
      getHatoConfig: () => cfg,
      getProxyEnv: () => ({ HTTP_PROXY: "http://127.0.0.1:19270" }),
      scriptTimeoutMs: 5_000,
      onScriptOutput: async ({ stdoutTail }) => {
        outputs.push(stdoutTail.trim());
      },
    });

    await scheduler.tick(tsDue);
    expect(outputs).toEqual(["http://127.0.0.1:19270"]);
    expect(repo.getScript(rec.id)?.enabled).toBe(false);
    expect(repo.listJobRuns(rec.id)).toHaveLength(1);

    // Subsequent tick must not re-fire
    await scheduler.tick(tsAfter);
    expect(repo.listJobRuns(rec.id)).toHaveLength(1);
    await scheduler.dispose(500);
  } finally {
    dbHandle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2: AGY core tools, personal MCP passthrough, keepalive, AGENTS.md guardrail & narration compliance", async () => {
  expect(AGY_CORE_TOOL_NAMES.has("schedule_care")).toBe(true);
  expect(AGY_CORE_TOOL_NAMES.has("list_schedules")).toBe(true);
  expect(AGY_CORE_TOOL_NAMES.has("read_artifact")).toBe(true);

  const agentsMd = renderAgyPersonaAgentsMd({
    basePersonaPrompt: "Test Persona",
    personalSkillsIndexText: "",
  });
  expect(agentsMd).toContain("schedule_care");
  expect(agentsMd).toContain("NEVER call AGY's own built-in `schedule`");

  const makeTool = (name: string): AgentTool<any> => ({
    name,
    label: name,
    description: name,
    parameters: obj({ x: str() }),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
  });

  let activityHits = 0;
  const mcpServer = new HatoToolsHttpMcpServer({
    getTools: () => [makeTool("schedule_care"), makeTool("personal_custom_mcp"), makeTool("calc")],
    coreToolsOnly: true,
    getAlwaysExposedToolNames: () => new Set(["personal_custom_mcp"]),
    onToolActivity: () => {
      activityHits += 1;
    },
  });
  try {
    const exposedNames = mcpServer.listExposedTools().map((t) => t.name);
    expect(exposedNames).toContain("schedule_care");
    expect(exposedNames).toContain("personal_custom_mcp");
    expect(exposedNames).not.toContain("calc");

    // Verify activity callback fires on MCP tool call
    const initRes = await fetch(mcpServer.getUrl(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mcpServer.getBearerToken()}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      }),
    });
    const sid = initRes.headers.get("mcp-session-id")!;
    assert.ok(sid);
    await fetch(mcpServer.getUrl(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mcpServer.getBearerToken()}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": sid,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "personal_custom_mcp", arguments: { x: "hi" } },
      }),
    });
    expect(activityHits).toBeGreaterThanOrEqual(2);
  } finally {
    await mcpServer.close();
  }
});

test("Phase 2: narrateBackgroundEvent sends compliance nudge on missing reply and persists fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hato-p2-narr-"));
  const hatoTomlPath = join(dir, "hato.toml");
  const modelsPath = join(dir, "models.toml");
  const sqlitePath = join(dir, "hato.db");
  let dbHandle: ReturnType<typeof openDatabase> | null = null;
  let browserRuntime: BrowserRuntime | null = null;
  let runtime: AgyPersonaRuntime | null = null;

  try {
    const cfg = createDefaultHatoConfig();
    cfg.paths.sqlite = sqlitePath;
    cfg.paths.workspaces_dir = join(dir, "workspaces");
    cfg.paths.prompts_dir = join(dir, "prompts");
    cfg.persona = {
      loop: "agy",
      agy: {
        command: process.execPath,
        model: "gemini-4-hydrogen-low",
      },
    };
    writeFileSync(
      modelsPath,
      `[slots]
persona = "p/m"
router = "p/m"
curator = "p/m"
worker = "p/m"
hindsight_llm = "p/m"

[providers.p]
api = "openai-completions"
base_url = "http://127.0.0.1:0/v1"
api_key_env = "OPENAI_API_KEY"

[[providers.p.models]]
id = "m"
name = "M"
`,
    );

    const fakeAgyPath = join(dir, "fake-agy.ts");
    writeFileSync(
      fakeAgyPath,
      `import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

let mcpClient = null;
let lastPrompt = "";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "fake", version: "1" } } });
    return;
  }
  if (msg.method === "session/new") {
    const srv = msg.params.mcpServers[0];
    const headers = Object.fromEntries((srv.headers || []).map((h) => [h.name, h.value]));
    const transport = new StreamableHTTPClientTransport(new URL(srv.url), { requestInit: { headers } });
    mcpClient = new Client({ name: "fake", version: "1" });
    await mcpClient.connect(transport);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1", configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params.prompt.map((p) => p.text || "").join("\\n");
    if (text.includes("[system_notice]")) {
      if (!lastPrompt.includes("HARD_FAIL")) {
        await mcpClient.callTool({ name: "reply", arguments: { text: "nudged narration ok" } });
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 8, outputTokens: 5, totalTokens: 13 } } });
      return;
    }
    lastPrompt = text;
    if (text.includes("TRIGGER_NUDGE") || text.includes("HARD_FAIL")) {
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
      return;
    }
    await mcpClient.callTool({ name: "reply", arguments: { text: "normal ok" } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } } });
  }
});
`,
    );

    dbHandle = openDatabase(sqlitePath);
    const repo = new HatoRepository(dbHandle.db);
    repo.ensureOwner({ canonicalUserId: "owner", timezone: "UTC", proactiveChannel: "qq" });
    const modelRegistry = new ModelRegistry(modelsPath);
    const proxyRouter = new ScopedProxyRouter([]);
    browserRuntime = new BrowserRuntime(() => cfg, modelRegistry, proxyRouter, undefined, repo);
    runtime = new AgyPersonaRuntime(
      () => cfg,
      modelRegistry,
      proxyRouter,
      repo,
      browserRuntime,
      null,
      hatoTomlPath,
      null,
      {
        workspaceDir: join(dir, "agy-ws"),
        extraAcpArgs: [fakeAgyPath],
      },
    );

    // 1) Initial narration drops reply -> 1-time compliance nudge succeeds
    const nudged = await runtime.narrateBackgroundEvent({
      canonicalUserId: "owner",
      channel: "qq",
      eventSummary: "nudge test",
      promptInstruction: "TRIGGER_NUDGE",
      fallbackMessage: "should not fallback",
    });
    expect(nudged).toEqual(["nudged narration ok"]);

    // 2) Both initial & nudge drop reply -> fallbackMessage returned AND persisted in raw_messages
    const persistedIds: string[] = [];
    const fallbackOut = await runtime.narrateBackgroundEvent({
      canonicalUserId: "owner",
      channel: "qq",
      eventSummary: "hard fail test",
      promptInstruction: "HARD_FAIL",
      fallbackMessage: "persisted fallback notice",
      onAssistantMessagePersisted: (id) => persistedIds.push(id),
    });
    expect(fallbackOut).toEqual(["persisted fallback notice"]);
    expect(persistedIds.length).toBe(1);
    const recent = repo.listRecentMessages("owner", 5);
    expect(recent.some((m) => m.role === "assistant" && m.content === "persisted fallback notice")).toBe(true);
  } finally {
    await runtime?.dispose();
    await browserRuntime?.dispose();
    dbHandle?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

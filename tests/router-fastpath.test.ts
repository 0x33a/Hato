import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import {
  createAssistantMessageEventStream,
  fauxProvider,
  type AssistantMessage,
  type Context,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import type { McpConfig } from "../src/config/mcp.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { NeutralRouter } from "../src/dispatch/router.js";
import { McpClientPool } from "../src/mcp/pool.js";
import { buildTicketTools } from "../src/persona/tools/tickets.js";

function createTestModelsToml(dir: string, provider: string, modelId: string): string {
  const modelsPath = join(dir, "models.toml");
  writeFileSync(
    modelsPath,
    [
      "[slots]",
      `persona = "${provider}/${modelId}"`,
      `router = "${provider}/${modelId}"`,
      `curator = "${provider}/${modelId}"`,
      `worker = "${provider}/${modelId}"`,
      `hindsight_llm = "${provider}/${modelId}"`,
      "[providers]",
    ].join("\n"),
    "utf8",
  );
  return modelsPath;
}

function writeWorkerSkill(skillsDir: string, name: string, description: string): void {
  const dir = join(skillsDir, "worker", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    ["---", `name: ${name}`, `description: ${description}`, "---", `# ${name}`].join("\n"),
    "utf8",
  );
}

function makeOkStream(jsonPayload: unknown, api: string, provider: string, model: string) {
  const s = createAssistantMessageEventStream();
  const text = JSON.stringify(jsonPayload);
  const okMsg: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    api,
    provider,
    model,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    s.push({ type: "start", partial: okMsg });
    s.push({ type: "text_start", contentIndex: 0, partial: okMsg });
    s.push({ type: "text_delta", contentIndex: 0, delta: text, partial: okMsg });
    s.push({ type: "text_end", contentIndex: 0, content: text, partial: okMsg });
    s.push({ type: "done", reason: "stop", message: okMsg });
    s.end();
  });
  return s;
}

function setupRouterHarness(opts?: {
  routingMode?: "smart" | "always_default";
  withSkills?: boolean;
  mcpConfig?: McpConfig;
  canonicalUserId?: string;
}) {
  const tempRoot = mkdtempSync(join(tmpdir(), "hato-router-fp-"));
  const canonicalUserId = opts?.canonicalUserId ?? "owner-42";
  const skillsDir = join(tempRoot, "skills");
  if (opts?.withSkills) {
    writeWorkerSkill(skillsDir, "pdf-tools", "Handle PDF workflows");
    writeWorkerSkill(skillsDir, "repo-audit", "Audit repository layout");
  }

  const faux = fauxProvider({
    api: "hato-router-fp-api",
    provider: "faux-fp",
    models: [{ id: "r1", name: "R1" }],
  });
  const modelsPath = createTestModelsToml(tempRoot, "faux-fp", "r1");
  const modelRegistry = new ModelRegistry(modelsPath, { extraProviders: [faux.provider] });

  const captured: Array<{ context: Context; options?: SimpleStreamOptions }> = [];
  let nextResponse: unknown = {
    decision: "ticket",
    backend: "builtin-pi",
    brief_title: "router decided",
    context_range: { from_msg_id: "msg_1", to_msg_id: "msg_1" },
    workspace_mode: "isolated",
    skills: [],
    allowed_mcp_servers: [],
  };

  (
    modelRegistry.models as unknown as {
      streamSimple: (
        model: unknown,
        context: Context,
        options?: SimpleStreamOptions,
      ) => ReturnType<typeof createAssistantMessageEventStream>;
    }
  ).streamSimple = (_model, context, options) => {
    captured.push({ context, options });
    return makeOkStream(nextResponse, "hato-router-fp-api", "faux-fp", "r1");
  };

  const handle = openDatabase(":memory:");
  const repo = new HatoRepository(handle.db);
  repo.ensureOwner({
    canonicalUserId,
    tgUserId: "1",
    qqOpenId: null,
    timezone: "Asia/Shanghai",
    proactiveChannel: "tg",
  });
  repo.appendRawMessage({
    canonicalUserId,
    channel: "tg",
    role: "user",
    content: "帮我处理一下任务",
    createdAt: Date.now(),
  });

  const cfg = createDefaultHatoConfig();
  cfg.paths.skills_dir = skillsDir;
  cfg.worker.routing_mode = opts?.routingMode ?? "always_default";
  cfg.worker.default_backend = "antigravity-cli";
  cfg.worker.execution_mode = "vm_unrestricted";

  const mcpConfig: McpConfig = opts?.mcpConfig ?? { servers: {} };
  const router = new NeutralRouter({
    getHatoConfig: () => cfg,
    getMcpConfig: () => mcpConfig,
    modelRegistry,
    proxyRouter: new ScopedProxyRouter([]),
    repo,
  });

  return {
    canonicalUserId,
    cfg,
    repo,
    router,
    captured,
    setNextResponse: (val: unknown) => {
      nextResponse = val;
    },
    cleanup: () => {
      handle.close();
      rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

function getLastUserPrompt(ctx: Context): string {
  const msg = ctx.messages[0];
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

const SAMPLE_MCP_CONFIG: McpConfig = {
  servers: {
    github: {
      zone: "worker",
      enabled: true,
      transport: "stdio",
      command: "node",
      description: "GitHub API tools",
    },
    notion: {
      zone: "worker",
      enabled: true,
      transport: "http",
      url: "https://example.com/mcp",
      description: "Notion docs",
    },
    disabled_worker: {
      zone: "worker",
      enabled: false,
      transport: "stdio",
      command: "node",
      description: "Should not be allowed",
    },
    personal_notes: {
      zone: "personal",
      enabled: true,
      transport: "stdio",
      command: "node",
      description: "Personal zone only",
    },
  },
};

test("always_default fast-path bypasses Router LLM even with worker skills and MCPs, and allowlist-filters mcpServers", async () => {
  const h = setupRouterHarness({
    routingMode: "always_default",
    withSkills: true,
    mcpConfig: SAMPLE_MCP_CONFIG,
  });
  try {
    const decision = await h.router.routeDelegation({
      canonicalUserId: h.canonicalUserId,
      hint: "检查仓库并整理 PDF",
      mcpServers: ["github", "disabled_worker", "personal_notes", "unknown_srv", " github "],
    });

    assert.equal(h.captured.length, 0);
    assert.equal(decision.decision, "ticket");
    if (decision.decision === "ticket") {
      assert.equal(decision.backend, "antigravity-cli");
      assert.deepEqual(decision.skills, ["pdf-tools", "repo-audit"]);
      assert.deepEqual(decision.allowed_mcp_servers, ["github"]);
    }
  } finally {
    h.cleanup();
  }
});

test("always_default fast-path defaults allowed_mcp_servers to [] when mcpServers is omitted", async () => {
  const h = setupRouterHarness({
    routingMode: "always_default",
    withSkills: true,
    mcpConfig: SAMPLE_MCP_CONFIG,
  });
  try {
    const decision = await h.router.routeDelegation({
      canonicalUserId: h.canonicalUserId,
      hint: "本地跑一个检查脚本",
    });

    assert.equal(h.captured.length, 0);
    assert.equal(decision.decision, "ticket");
    if (decision.decision === "ticket") {
      assert.deepEqual(decision.skills, ["pdf-tools", "repo-audit"]);
      assert.deepEqual(decision.allowed_mcp_servers, []);
    }
  } finally {
    h.cleanup();
  }
});

test("always_default still calls Router LLM for schedule-op hints when open loops exist, forwarding sessionId and requested_mcp_servers", async () => {
  const h = setupRouterHarness({
    routingMode: "always_default",
    withSkills: true,
    mcpConfig: SAMPLE_MCP_CONFIG,
  });
  try {
    h.repo.createOpenLoop({
      canonicalUserId: h.canonicalUserId,
      content: "每天早上提醒",
      dueAt: Date.now() + 3_600_000,
      notifyChannel: "tg",
    });

    h.setNextResponse({
      decision: "ticket",
      backend: "builtin-pi",
      brief_title: "调整定时任务",
      context_range: { from_msg_id: "msg_1", to_msg_id: "msg_1" },
      workspace_mode: "isolated",
      skills: ["pdf-tools"],
      allowed_mcp_servers: ["notion", "unknown"],
    });

    const decision = await h.router.routeDelegation({
      canonicalUserId: h.canonicalUserId,
      hint: "把那个定时提醒改到晚上",
      mcpServers: ["github", "disabled_worker"],
    });

    assert.equal(h.captured.length, 1);
    assert.equal(h.captured[0]?.options?.sessionId, `${h.canonicalUserId}:router`);
    const prompt = getLastUserPrompt(h.captured[0]!.context);
    assert.match(prompt, /\[requested_mcp_servers\]: github, disabled_worker/);

    assert.equal(decision.decision, "ticket");
    if (decision.decision === "ticket") {
      assert.equal(decision.backend, "antigravity-cli");
      assert.deepEqual(decision.allowed_mcp_servers, ["notion", "github"]);
    }
  } finally {
    h.cleanup();
  }
});

test("callRouterSlot propagates sticky sessionId for classifyNeedsInputReply", async () => {
  const h = setupRouterHarness({
    routingMode: "smart",
    canonicalUserId: "user-abc",
  });
  try {
    h.setNextResponse({ route: "persona_chat" });
    const res = await h.router.classifyNeedsInputReply({
      canonicalUserId: "user-abc",
      latestUserText: "今天天气不错",
      needsInputTickets: [{ id: "t_1", briefTitle: "部署服务", question: "用哪个端口？" }],
    });

    assert.equal(res.route, "persona_chat");
    assert.equal(h.captured.length, 1);
    assert.equal(h.captured[0]?.options?.sessionId, "user-abc:router");
  } finally {
    h.cleanup();
  }
});

test("McpClientPool.listEnabledServers returns enabled servers sorted by name and filtered by zone", async () => {
  const pool = new McpClientPool();
  await pool.syncConfig(SAMPLE_MCP_CONFIG, { eagerZones: [] });

  assert.deepEqual(pool.listEnabledServers("worker"), [
    { name: "github", description: "GitHub API tools", transport: "stdio" },
    { name: "notion", description: "Notion docs", transport: "http" },
  ]);
  assert.deepEqual(pool.listEnabledServers("personal"), [
    { name: "personal_notes", description: "Personal zone only", transport: "stdio" },
  ]);
  assert.deepEqual(
    pool.listEnabledServers().map((s) => s.name),
    ["github", "notion", "personal_notes"],
  );
});

test("delegate tool includes compact worker MCP summary and forwards mcp_servers", async () => {
  const h = setupRouterHarness();
  try {
    let delegated: unknown = null;
    const tools = buildTicketTools({
      repo: h.repo,
      canonicalUserId: h.canonicalUserId,
      getTimezone: () => "Asia/Shanghai",
      getHatoConfig: () => h.cfg,
      proxyRouter: new ScopedProxyRouter([]),
      workerMcpServers: [
        { name: "github", description: "GitHub API", transport: "stdio" },
        { name: "notion", description: "", transport: "http" },
      ],
      onDelegate: (input) => {
        delegated = input;
        return { ticketId: "t_test", status: "routing" };
      },
    });
    const delegateTool = tools.find((t) => t.name === "delegate");
    assert.ok(delegateTool);
    assert.match(
      delegateTool.description,
      /Available worker MCP servers: github \(GitHub API\), notion — pass mcp_servers only when the task explicitly needs one\./,
    );

    await delegateTool.execute("call-1", {
      hint: "查询 PR 列表",
      mcp_servers: ["github"],
    });
    assert.deepEqual(delegated, {
      hint: "查询 PR 列表",
      urgency: undefined,
      deliverFiles: undefined,
      mcpServers: ["github"],
    });
  } finally {
    h.cleanup();
  }
});

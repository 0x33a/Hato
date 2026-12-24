import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "bun:test";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { EventBus } from "../src/bus/actor-bus.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { TicketCoordinator } from "../src/dispatch/coordinator.js";
import { NeutralRouter } from "../src/dispatch/router.js";
import { parseWorkerMandate, type WorkerMandate } from "../src/dispatch/schema.js";
import { PersonaRuntime } from "../src/persona/agent.js";
import { HatoToolsHttpMcpServer } from "../src/persona/agy/mcp-server.js";
import { createEmptyPersonaToolHost } from "../src/persona/runtime-interface.js";
import { buildPersonaToolSet } from "../src/persona/tool-registry.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { resolveAcpModelSelection } from "../src/worker/acp/client.js";
import { WorkerDispatcher } from "../src/worker/backend.js";
import { BuiltinPiRunner } from "../src/worker/builtin-pi.js";
import { clearExternalCliCapabilityCache } from "../src/worker/cli-probe.js";
import { ExternalCliRunner } from "../src/worker/external-cli.js";
import {
  buildWorkerModelCatalog,
  collapseAgyModelFamilies,
  formatPersonaWorkerModelSummary,
  matchClosestEffortOption,
  validateWorkerModelForBackend,
} from "../src/worker/model-catalog.js";
import { prepareExternalCliOverlay } from "../src/worker/overlay.js";

const FAKE_AGENT_PATH = resolve(process.cwd(), "tests/fixtures/fake-acp-agent.ts");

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
      input: 12,
      output: 8,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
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

function writeMultiModelToml(dir: string): string {
  const modelsPath = join(dir, "models.toml");
  writeFileSync(
    modelsPath,
    `[slots]
persona = "faux-persona/p1"
router = "faux-router/r1"
curator = "faux-router/r1"
worker = "faux-worker/fast-1"
hindsight_llm = "faux-router/r1"

[slot_thinking]
worker = "low"

[providers]
`,
    "utf8",
  );
  return modelsPath;
}

test("model-catalog collapses AGY model families, clamps efforts, and validates per-backend models", () => {
  const collapsed = collapseAgyModelFamilies([
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
    "gemini-4-neon-medium",
    "gemini-4-neon-low",
    "claude-opus-5-5-low",
    "claude-opus-5-5-high",
    "gemini-pro-orchestrator-neon",
  ]);

  assert.deepEqual(
    collapsed.families.map((f) => f.display),
    [
      "gemini-4-neon (low/medium/high/xhigh)",
      "claude-opus-5-5 (low/high)",
      "gemini-pro-orchestrator-neon",
    ],
  );
  assert.deepEqual(collapsed.thinkingLevels, ["low", "medium", "high", "xhigh"]);

  assert.equal(matchClosestEffortOption("xhigh", ["low", "medium", "high"]), "high");
  assert.equal(matchClosestEffortOption("max", ["low", "medium", "high", "xhigh"]), "xhigh");
  assert.equal(matchClosestEffortOption("minimal", ["low", "medium", "high"]), "low");
  assert.equal(matchClosestEffortOption("HIGH", ["low", "medium", "high"]), "high");
  assert.equal(matchClosestEffortOption("extra", ["low", "medium", "high", "xhigh"]), "xhigh");

  const tempDir = mkdtempSync(join(tmpdir(), "hato-catalog-"));
  const db = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(db.db);
    repo.setRuntimeSetting("console.worker_cli_probes_cache", [
      {
        backend: "antigravity-cli",
        enabled: true,
        command: "agy",
        installed: true,
        available: true,
        hostSummary: {},
        options: [],
        models: [
          { id: "gemini-4-neon-low" },
          { id: "gemini-4-neon-high" },
          { id: "gemini-4-neon-xhigh" },
          { id: "claude-opus-5-5-high" },
          { id: "gemini-pro-orchestrator-neon" },
        ],
        effectiveArgsPreview: ["acp"],
        probedAtMs: Date.now(),
      },
    ]);

    const fauxPersona = fauxProvider({
      api: "hato-cat-p",
      provider: "faux-persona",
      models: [{ id: "p1", name: "P1", reasoning: true }],
    });
    const fauxRouter = fauxProvider({
      api: "hato-cat-r",
      provider: "faux-router",
      models: [{ id: "r1", name: "R1", reasoning: false }],
    });
    const fauxWorker = fauxProvider({
      api: "hato-cat-w",
      provider: "faux-worker",
      models: [
        { id: "fast-1", name: "Fast", reasoning: true },
        { id: "strong-1", name: "Strong", reasoning: true },
      ],
    });
    const registry = new ModelRegistry(writeMultiModelToml(tempDir), {
      extraProviders: [fauxPersona.provider, fauxRouter.provider, fauxWorker.provider],
    });

    const cfg = createDefaultHatoConfig();
    cfg.worker.default_backend = "antigravity-cli";
    cfg.worker.routing_mode = "always_default";
    cfg.worker.external_cli.antigravity_cli = { enabled: true, model: "gemini-4-neon-xhigh" };

    const agyCat = buildWorkerModelCatalog({
      backend: "antigravity-cli",
      config: cfg,
      modelRegistry: registry,
      repo,
      skipHostFs: true,
    });
    assert.equal(agyCat.defaultModel, "gemini-4-neon-xhigh");
    assert.equal(agyCat.defaultThinkingLevel, "xhigh");
    assert.ok(agyCat.displayModels.includes("gemini-4-neon (low/high/xhigh)"));

    // AGY validation accepts base family, raw suffixed, and valid family-level, rejects builtin-pi targets
    assert.equal(
      validateWorkerModelForBackend("gemini-4-neon", "antigravity-cli", agyCat, registry),
      "gemini-4-neon",
    );
    assert.equal(
      validateWorkerModelForBackend("gemini-4-neon-low", "antigravity-cli", agyCat, registry),
      "gemini-4-neon-low",
    );
    assert.equal(
      validateWorkerModelForBackend("gemini-4-neon-medium", "antigravity-cli", agyCat, registry),
      "gemini-4-neon-medium",
    );
    assert.equal(
      validateWorkerModelForBackend("faux-worker/fast-1", "antigravity-cli", agyCat, registry),
      undefined,
    );
    assert.equal(
      validateWorkerModelForBackend("nonexistent-model", "antigravity-cli", agyCat, registry),
      undefined,
    );

    // Builtin-pi validation resolves exact target and unique bare suffix
    const piCat = buildWorkerModelCatalog({
      backend: "builtin-pi",
      config: cfg,
      modelRegistry: registry,
      repo,
      skipHostFs: true,
    });
    assert.equal(
      validateWorkerModelForBackend("faux-worker/strong-1", "builtin-pi", piCat, registry),
      "faux-worker/strong-1",
    );
    assert.equal(
      validateWorkerModelForBackend("strong-1", "builtin-pi", piCat, registry),
      "faux-worker/strong-1",
    );
    assert.equal(
      validateWorkerModelForBackend("gemini-4-neon", "builtin-pi", piCat, registry),
      undefined,
    );

    const alwaysDefaultSummary = formatPersonaWorkerModelSummary({
      config: cfg,
      modelRegistry: registry,
      repo,
      skipHostFs: true,
    });
    assert.match(alwaysDefaultSummary, /Worker models \(always_default\): antigravity-cli/);
    assert.match(alwaysDefaultSummary, /gemini-4-neon \(low\/high\/xhigh\)/);
    assert.equal(alwaysDefaultSummary.includes("builtin-pi"), false);

    cfg.worker.routing_mode = "smart";
    const smartSummary = formatPersonaWorkerModelSummary({
      config: cfg,
      modelRegistry: registry,
      repo,
      skipHostFs: true,
    });
    assert.match(smartSummary, /antigravity-cli/);
    assert.match(smartSummary, /builtin-pi/);
    assert.match(smartSummary, /faux-worker\/strong-1/);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolveAcpModelSelection handles base options, suffixed-only agents, and effort overrides", () => {
  // Modern ACP agent with base models + separate thought_level
  assert.deepEqual(
    resolveAcpModelSelection(
      "gemini-4-neon-xhigh",
      undefined,
      ["gemini-4-neon", "claude-opus-5-5"],
      true,
    ),
    { modelValue: "gemini-4-neon", inferredEffort: "xhigh" },
  );

  // Older suffixed-only ACP agent without separate thought_level
  assert.deepEqual(
    resolveAcpModelSelection(
      "gemini-4-neon-xhigh",
      "low",
      ["gemini-4-neon-low", "gemini-4-neon-high", "gemini-4-neon-xhigh"],
      false,
    ),
    { modelValue: "gemini-4-neon-low" },
  );

  // Base model requested against suffixed-only agent
  assert.deepEqual(
    resolveAcpModelSelection(
      "gemini-4-neon",
      "high",
      ["gemini-4-neon-low", "gemini-4-neon-high", "gemini-4-neon-xhigh"],
      false,
    ),
    { modelValue: "gemini-4-neon-high" },
  );
});

test("ExternalCliRunner applies per-ticket model & thinking_level over ACP, clamps narrowed effort, and respects suffixed model override", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "hato-acp-model-sel-"));
  const workspaceDir = join(tempRoot, "ws");
  const wrapperPath = join(tempRoot, "fake-agy-wrapper.sh");
  writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGENT_PATH}"\n`,
    "utf8",
  );
  chmodSync(wrapperPath, 0o755);

  const makeRunner = (agyCfg: { model?: string; effort?: string }) => {
    const config = createDefaultHatoConfig();
    config.paths.workspaces_dir = join(tempRoot, "workspaces");
    config.paths.sqlite = join(tempRoot, "hato.db");
    config.worker.external_cli.antigravity_cli = {
      enabled: true,
      command: wrapperPath,
      ...agyCfg,
    };
    config.worker.external_cli.env = {
      FAKE_ACP_SCENARIO: "config_options_echo",
    };

    const runner = new ExternalCliRunner({
      getHatoConfig: () => config,
      getMcpConfig: () => ({ servers: {} }),
      proxyRouter: new ScopedProxyRouter([]),
      verifyBackendCapabilities: async () => ({ ok: true }),
    });
    return { config, runner };
  };

  const baseMandate = (extra?: Partial<WorkerMandate>): WorkerMandate => ({
    workspace_mode: "isolated",
    workspace_dir: workspaceDir,
    is_host_repo: false,
    network: "none",
    timeout_ms: 8000,
    skills: [],
    allowed_mcp_servers: [],
    confirm_before: [],
    ...extra,
  });

  try {
    // 1. Model switch to claude-opus-5-5 + thinking_level="xhigh" -> clamps xhigh to high after updated configOptions
    const r1 = makeRunner({ model: "gemini-4-neon-xhigh" });
    try {
      const res1 = await r1.runner.execute(
        {
          ticketId: "t_acp_m1",
          canonicalUserId: "u1",
          backend: "antigravity-cli",
          briefTitle: "test opus clamp",
          contextId: "ctx_1",
          externalSessionId: null,
        },
        baseMandate({ model: "claude-opus-5-5", thinking_level: "xhigh" }),
      );
      assert.equal(res1.status, "done");
      const echo1 = JSON.parse(res1.narration_hint.replace(/^CONFIG_ECHO:/, "")) as {
        calls: Array<{ configId: string; value: string }>;
        model: string;
        thoughtLevel: string | null;
      };
      assert.equal(echo1.model, "claude-opus-5-5");
      assert.equal(echo1.thoughtLevel, "high");
      assert.deepEqual(echo1.calls, [
        { configId: "model", value: "claude-opus-5-5" },
        { configId: "thought_level", value: "high" },
      ]);
      assert.equal(res1.trace?.modelId, "claude-opus-5-5");
    } finally {
      await r1.runner.abortAll();
    }

    // 2. Only thinking_level="low" overridden while hato.toml default model is gemini-4-neon-xhigh
    const r2 = makeRunner({ model: "gemini-4-neon-xhigh" });
    try {
      const res2 = await r2.runner.execute(
        {
          ticketId: "t_acp_m2",
          canonicalUserId: "u1",
          backend: "antigravity-cli",
          briefTitle: "test low effort only",
          contextId: "ctx_2",
          externalSessionId: null,
        },
        baseMandate({ thinking_level: "low" }),
      );
      assert.equal(res2.status, "done");
      const echo2 = JSON.parse(res2.narration_hint.replace(/^CONFIG_ECHO:/, "")) as {
        calls: Array<{ configId: string; value: string }>;
        model: string;
        thoughtLevel: string | null;
      };
      assert.equal(echo2.model, "gemini-4-neon");
      assert.equal(echo2.thoughtLevel, "low");
      assert.deepEqual(echo2.calls, [
        { configId: "model", value: "gemini-4-neon" },
        { configId: "thought_level", value: "low" },
      ]);
    } finally {
      await r2.runner.abortAll();
    }

    // 3. Explicit suffixed model override ("gemini-4-carbon-low") must NOT be clobbered by static config effort="high"
    const r3 = makeRunner({ model: "gemini-4-neon-xhigh", effort: "high" });
    try {
      const overlay = prepareExternalCliOverlay({
        backend: "antigravity-cli",
        ticketId: "t_acp_m3",
        workspaceDir,
        isHostRepo: false,
        hatoConfig: r3.config,
        mcpConfig: { servers: {} },
        allowedMcpServers: [],
        selectedSkills: [],
        modelOverride: "gemini-4-carbon-low",
      });
      assert.equal(overlay.desiredModel, "gemini-4-carbon-low");
      assert.equal(overlay.desiredEffort, undefined);

      const res3 = await r3.runner.execute(
        {
          ticketId: "t_acp_m3",
          canonicalUserId: "u1",
          backend: "antigravity-cli",
          briefTitle: "test suffixed model override",
          contextId: "ctx_3",
          externalSessionId: null,
        },
        baseMandate({ model: "gemini-4-carbon-low" }),
      );
      assert.equal(res3.status, "done");
      const echo3 = JSON.parse(res3.narration_hint.replace(/^CONFIG_ECHO:/, "")) as {
        calls: Array<{ configId: string; value: string }>;
        model: string;
        thoughtLevel: string | null;
      };
      assert.equal(echo3.model, "gemini-4-carbon");
      assert.equal(echo3.thoughtLevel, "low");
    } finally {
      await r3.runner.abortAll();
    }

    // 4. Model without thought_level (gemini-pro-orchestrator-neon) ignores effort gracefully
    const r4 = makeRunner({ model: "gemini-4-neon-xhigh" });
    try {
      const res4 = await r4.runner.execute(
        {
          ticketId: "t_acp_m4",
          canonicalUserId: "u1",
          backend: "antigravity-cli",
          briefTitle: "test orchestrator no thought",
          contextId: "ctx_4",
          externalSessionId: null,
        },
        baseMandate({ model: "gemini-pro-orchestrator-neon", thinking_level: "high" }),
      );
      assert.equal(res4.status, "done");
      const echo4 = JSON.parse(res4.narration_hint.replace(/^CONFIG_ECHO:/, "")) as {
        calls: Array<{ configId: string; value: string }>;
        model: string;
        thoughtLevel: string | null;
      };
      assert.equal(echo4.model, "gemini-pro-orchestrator-neon");
      assert.equal(echo4.thoughtLevel, null);
      assert.deepEqual(echo4.calls, [{ configId: "model", value: "gemini-pro-orchestrator-neon" }]);
    } finally {
      await r4.runner.abortAll();
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("NeutralRouter selects worker model/thinking in smart mode, sanitizes noisy outputs, and forwards Persona overrides in always_default fast-path", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "hato-router-model-sel-"));
  const db = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(db.db);
    repo.ensureOwner({
      canonicalUserId: "owner",
      timezone: "Asia/Shanghai",
      proactiveChannel: "qq",
    });
    repo.appendRawMessage({
      id: "msg_1",
      canonicalUserId: "owner",
      channel: "qq",
      role: "user",
      content: "帮我做一个复杂的多模块重构",
      createdAt: Date.now(),
    });
    repo.setRuntimeSetting("console.worker_cli_probes_cache", [
      {
        backend: "antigravity-cli",
        enabled: true,
        command: "agy",
        installed: true,
        available: true,
        hostSummary: {},
        options: [],
        models: [
          { id: "gemini-4-neon-low" },
          { id: "gemini-4-neon-high" },
          { id: "gemini-4-neon-xhigh" },
          { id: "claude-opus-5-5-high" },
        ],
        effectiveArgsPreview: ["acp"],
        probedAtMs: Date.now(),
      },
    ]);

    const fauxPersona = fauxProvider({
      api: "hato-rm-p",
      provider: "faux-persona",
      models: [{ id: "p1", name: "P1", reasoning: true }],
    });
    const fauxRouter = fauxProvider({
      api: "hato-rm-r",
      provider: "faux-router",
      models: [{ id: "r1", name: "R1", reasoning: false }],
    });
    const fauxWorker = fauxProvider({
      api: "hato-rm-w",
      provider: "faux-worker",
      models: [
        { id: "fast-1", name: "Fast", reasoning: true },
        { id: "strong-1", name: "Strong", reasoning: true },
      ],
    });
    const registry = new ModelRegistry(writeMultiModelToml(tempRoot), {
      extraProviders: [fauxPersona.provider, fauxRouter.provider, fauxWorker.provider],
    });

    let nextRouterJson: unknown = {};
    const routerPrompts: string[] = [];
    (
      registry.models as unknown as {
        streamSimple: (
          model: Model<any>,
          context: Context,
          options?: SimpleStreamOptions,
        ) => ReturnType<typeof createAssistantMessageEventStream>;
      }
    ).streamSimple = (_model, context) => {
      const text = context.messages
        .map((m) =>
          typeof m.content === "string"
            ? m.content
            : m.content.map((b) => (b.type === "text" ? b.text : "")).join("\n"),
        )
        .join("\n");
      routerPrompts.push(text);
      return makeOkStream(nextRouterJson, "hato-rm-r", "faux-router", "r1");
    };

    const cfg = createDefaultHatoConfig();
    cfg.worker.default_backend = "antigravity-cli";
    cfg.worker.execution_mode = "vm_unrestricted";
    cfg.worker.routing_mode = "always_default";
    cfg.worker.external_cli.antigravity_cli = { enabled: true, model: "gemini-4-neon-xhigh" };

    const router = new NeutralRouter({
      getHatoConfig: () => cfg,
      getMcpConfig: () => ({ servers: {} }),
      modelRegistry: registry,
      proxyRouter: new ScopedProxyRouter([]),
      repo,
    });

    // 1. always_default fast-path forwards Persona's model + thinkingLevel without invoking Router LLM
    const fpDecision = await router.routeDelegation({
      canonicalUserId: "owner",
      hint: "快速查一下当前目录",
      model: "gemini-4-neon",
      thinkingLevel: "low",
    });
    assert.equal(routerPrompts.length, 0);
    assert.equal(fpDecision.decision, "ticket");
    if (fpDecision.decision === "ticket") {
      assert.equal(fpDecision.backend, "antigravity-cli");
      assert.equal(fpDecision.model, "gemini-4-neon");
      assert.equal(fpDecision.thinking_level, "low");
    }

    // 2. always_default fast-path drops cross-backend invalid model while keeping valid thinking_level
    const fpInvalidModel = await router.routeDelegation({
      canonicalUserId: "owner",
      hint: "检查磁盘空间",
      model: "faux-worker/fast-1",
      thinkingLevel: "minimal",
    });
    assert.equal(routerPrompts.length, 0);
    assert.equal(fpInvalidModel.decision, "ticket");
    if (fpInvalidModel.decision === "ticket") {
      assert.equal(fpInvalidModel.model, undefined);
      assert.equal(fpInvalidModel.thinking_level, "minimal");
    }

    // 3. smart mode: Router LLM sees [worker_model_catalog] and picks model & thinking_level itself
    cfg.worker.routing_mode = "smart";
    nextRouterJson = {
      decision: "ticket",
      backend: "builtin-pi",
      brief_title: "深度分析脚本",
      context_range: { from_msg_id: "msg_1", to_msg_id: "msg_1" },
      workspace_mode: "isolated",
      skills: [],
      allowed_mcp_servers: [],
      model: "faux-worker/strong-1",
      thinking_level: "high",
    };
    const smartDecision = await router.routeDelegation({
      canonicalUserId: "owner",
      hint: "写一个复杂分析脚本",
    });
    assert.equal(routerPrompts.length, 1);
    assert.match(routerPrompts[0]!, /\[worker_model_catalog\]/);
    assert.match(routerPrompts[0]!, /faux-worker\/strong-1/);
    assert.match(routerPrompts[0]!, /claude-opus-5-5/);
    assert.equal(smartDecision.decision, "ticket");
    if (smartDecision.decision === "ticket") {
      assert.equal(smartDecision.backend, "builtin-pi");
      assert.equal(smartDecision.model, "faux-worker/strong-1");
      assert.equal(smartDecision.thinking_level, "high");
    }

    // 4. smart mode: Router LLM outputs "auto"/null/unknown thinking_level -> sanitized without schema failure
    nextRouterJson = {
      decision: "ticket",
      backend: "antigravity-cli",
      brief_title: "默认参数任务",
      context_range: { from_msg_id: "msg_1", to_msg_id: "msg_1" },
      workspace_mode: "isolated",
      skills: [],
      allowed_mcp_servers: [],
      model: "auto",
      thinking_level: "ultra_mega_invalid",
    };
    const sanitizedDecision = await router.routeDelegation({
      canonicalUserId: "owner",
      hint: "常规重构",
    });
    assert.equal(sanitizedDecision.decision, "ticket");
    if (sanitizedDecision.decision === "ticket") {
      assert.equal(sanitizedDecision.backend, "antigravity-cli");
      assert.equal(sanitizedDecision.model, undefined);
      assert.equal(sanitizedDecision.thinking_level, undefined);
    }

    // 5. smart mode: Persona explicitly passes model & thinkingLevel -> shown to Router and preserved
    nextRouterJson = {
      decision: "ticket",
      backend: "antigravity-cli",
      brief_title: "高强度代码审查",
      context_range: { from_msg_id: "msg_1", to_msg_id: "msg_1" },
      workspace_mode: "isolated",
      skills: [],
      allowed_mcp_servers: [],
      model: "gemini-4-neon",
      thinking_level: "low",
    };
    const personaOverrideDecision = await router.routeDelegation({
      canonicalUserId: "owner",
      hint: "全面审查核心代码",
      model: "claude-opus-5-5",
      thinkingLevel: "high",
    });
    assert.match(routerPrompts[routerPrompts.length - 1]!, /\[requested_worker_model\]: claude-opus-5-5/);
    assert.match(routerPrompts[routerPrompts.length - 1]!, /\[requested_worker_thinking_level\]: high/);
    assert.equal(personaOverrideDecision.decision, "ticket");
    if (personaOverrideDecision.decision === "ticket") {
      assert.equal(personaOverrideDecision.model, "claude-opus-5-5");
      assert.equal(personaOverrideDecision.thinking_level, "high");
    }
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("End-to-end Persona delegate(model, thinking_level) -> Coordinator -> BuiltinPiRunner uses overridden model & thinking level and preserves prefs across needs_input", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-e2e-worker-model-"));
  const db = openDatabase(":memory:");

  const fauxPersona = fauxProvider({
    api: "hato-e2e-wm-p",
    provider: "faux-persona",
    models: [{ id: "p1", name: "Persona", reasoning: true }],
    tokensPerSecond: 10_000,
  });
  const fauxRouter = fauxProvider({
    api: "hato-e2e-wm-r",
    provider: "faux-router",
    models: [{ id: "r1", name: "Router", reasoning: false }],
    tokensPerSecond: 10_000,
  });
  const fauxWorker = fauxProvider({
    api: "hato-e2e-wm-w",
    provider: "faux-worker",
    models: [
      { id: "fast-1", name: "Fast Worker", reasoning: true },
      { id: "strong-1", name: "Strong Worker", reasoning: true },
    ],
    tokensPerSecond: 10_000,
  });

  try {
    const repo = new HatoRepository(db.db);
    repo.ensureOwner({
      canonicalUserId: "owner",
      timezone: "Asia/Shanghai",
      proactiveChannel: "tg",
    });

    const cfg = createDefaultHatoConfig();
    cfg.paths.prompts_dir = tempDir;
    cfg.paths.workspaces_dir = join(tempDir, "workspaces");
    cfg.worker.default_backend = "builtin-pi";
    cfg.worker.routing_mode = "smart";

    const registry = new ModelRegistry(writeMultiModelToml(tempDir), {
      extraProviders: [fauxPersona.provider, fauxRouter.provider, fauxWorker.provider],
    });
    const proxyRouter = new ScopedProxyRouter([]);
    const bus = new EventBus();

    // Spy on worker streamSimple calls to verify actual model ID and reasoning level
    const observedWorkerCalls: Array<{ modelId: string; reasoning: unknown }> = [];
    const origStreamSimple = registry.models.streamSimple.bind(registry.models);
    (
      registry.models as unknown as {
        streamSimple: (
          model: Model<any>,
          context: Context,
          options?: SimpleStreamOptions,
        ) => ReturnType<typeof origStreamSimple>;
      }
    ).streamSimple = (model, context, options) => {
      if (model.provider === "faux-worker") {
        observedWorkerCalls.push({ modelId: model.id, reasoning: options?.reasoning });
      }
      return origStreamSimple(model, context, options);
    };

    const router = new NeutralRouter({
      getHatoConfig: () => cfg,
      getMcpConfig: () => ({ servers: {} }),
      modelRegistry: registry,
      proxyRouter,
      repo,
    });
    const builtinRunner = new BuiltinPiRunner({
      getHatoConfig: () => cfg,
      modelRegistry: registry,
      proxyRouter,
      repo,
    });
    const externalRunner = new ExternalCliRunner({
      getHatoConfig: () => cfg,
      getMcpConfig: () => ({ servers: {} }),
      proxyRouter,
    });
    const coordinator = new TicketCoordinator({
      getHatoConfig: () => cfg,
      repo,
      router,
      dispatcher: new WorkerDispatcher(builtinRunner, externalRunner),
      bus,
    });

    const personaRuntime = new PersonaRuntime(
      cfg,
      registry,
      proxyRouter,
      repo,
      undefined,
      null,
      join(tempDir, "hato.toml"),
      null,
      {
        delegate: (input) => coordinator.enqueueDelegation(input),
      },
    );

    // Verify delegate tool description includes builtin-pi worker models
    const delegateTool = (
      personaRuntime as unknown as { allTools: Array<{ name: string; description: string }> }
    ).allTools.find((t) => t.name === "delegate");
    assert.ok(delegateTool);
    assert.match(delegateTool.description, /faux-worker\/strong-1/);
    assert.match(delegateTool.description, /faux-worker\/fast-1/);

    // Persona calls delegate with model="faux-worker/strong-1" and thinking_level="high"
    fauxPersona.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall("delegate", {
              hint: "设计并实现复杂状态机",
              model: "faux-worker/strong-1",
              thinking_level: "high",
            }),
          ],
          { stopReason: "toolUse" },
        ),
      () => fauxAssistantMessage("好的，我用强模型深度思考帮你写。"),
    ]);

    // First Router pass returns needs_input; second pass (after user clarifies) returns ticket without repeating model/thinking
    let routerPass = 0;
    fauxRouter.setResponses([
      () => {
        routerPass += 1;
        return fauxAssistantMessage(
          JSON.stringify({
            decision: "needs_input",
            brief_title: "确认状态机目标语言",
            question: "请问用 TypeScript 还是 Python 实现？",
          }),
        );
      },
      () =>
        fauxAssistantMessage(
          JSON.stringify({
            route: "reply_ticket",
            ticket_id: repo.listTickets("owner", 5)[0]!.id,
            objective_reply: "用 TypeScript 实现",
          }),
        ),
      () => {
        routerPass += 1;
        const recent = repo.listRecentMessages("owner", 10);
        return fauxAssistantMessage(
          JSON.stringify({
            decision: "ticket",
            backend: "builtin-pi",
            brief_title: "实现 TS 状态机",
            context_range: {
              from_msg_id: recent[0]!.id,
              to_msg_id: recent[recent.length - 1]!.id,
            },
            workspace_mode: "isolated",
            skills: [],
            allowed_mcp_servers: [],
          }),
        );
      },
    ]);

    fauxWorker.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall("finish_task", {
              status: "done",
              narration_hint: "已完成 TypeScript 状态机实现。",
            }),
          ],
          { stopReason: "toolUse" },
        ),
    ]);

    const now = Date.now();
    await personaRuntime.handleUserBatch({
      canonicalUserId: "owner",
      originChannel: "tg",
      originPlatformUserId: "1",
      platformMsgIds: ["m1"],
      latestPlatformMsgId: "m1",
      combinedText: "帮我设计一个复杂状态机",
      attachments: [],
      firstTimestampMs: now,
      lastTimestampMs: now,
    });
    await coordinator.waitForIdle();

    const waitingTicket = repo.listTickets("owner", 5)[0]!;
    assert.equal(waitingTicket.status, "needs_input");
    assert.equal(routerPass, 1);

    // User replies to needs_input -> re-routes and preserves Persona's model + thinking_level!
    const routed = await coordinator.tryRouteInboundToTicket({
      canonicalUserId: "owner",
      originChannel: "tg",
      originPlatformUserId: "1",
      platformMsgIds: ["m2"],
      latestPlatformMsgId: "m2",
      combinedText: "用 TypeScript",
      attachments: [],
      firstTimestampMs: now + 1000,
      lastTimestampMs: now + 1000,
    });
    assert.equal(routed.handledByTicket, true);
    await coordinator.waitForIdle();

    assert.equal(routerPass, 2);
    const finishedTicket = repo.getTicket(waitingTicket.id)!;
    assert.equal(finishedTicket.status, "done");

    const savedMandate = parseWorkerMandate(finishedTicket.mandateJson);
    assert.equal(savedMandate?.model, "faux-worker/strong-1");
    assert.equal(savedMandate?.thinking_level, "high");

    assert.ok(finishedTicket.modelSnapshotJson);
    const snapshot = JSON.parse(finishedTicket.modelSnapshotJson!) as {
      target: string;
      thinkingLevel: string;
    };
    assert.equal(snapshot.target, "faux-worker/strong-1");
    assert.equal(snapshot.thinkingLevel, "high");

    assert.ok(observedWorkerCalls.length >= 1);
    assert.equal(observedWorkerCalls[0]!.modelId, "strong-1");
    assert.equal(observedWorkerCalls[0]!.reasoning, "high");

    const workerTraces = repo.listTurnTraces({ canonicalUserId: "owner", slot: "worker", limit: 5 });
    assert.ok(workerTraces.length >= 1);
    assert.equal(workerTraces[0]!.modelId, "strong-1");
    assert.match(workerTraces[0]!.timeCardText, /model_override: faux-worker\/strong-1/);
    assert.match(workerTraces[0]!.timeCardText, /thinking_level: high/);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("HatoToolsHttpMcpServer exposes delegate model & thinking_level parameters and worker model summary for AGY Persona", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-agy-delegate-schema-"));
  const db = openDatabase(":memory:");
  clearExternalCliCapabilityCache();

  const fauxPersona = fauxProvider({
    api: "hato-agy-del-p",
    provider: "faux-persona",
    models: [{ id: "p1", name: "Persona", reasoning: true }],
  });
  const fauxRouter = fauxProvider({
    api: "hato-agy-del-r",
    provider: "faux-router",
    models: [{ id: "r1", name: "Router", reasoning: false }],
  });
  const fauxWorker = fauxProvider({
    api: "hato-agy-del-w",
    provider: "faux-worker",
    models: [{ id: "fast-1", name: "Fast", reasoning: true }],
  });

  try {
    const repo = new HatoRepository(db.db);
    repo.setRuntimeSetting("console.worker_cli_probes_cache", [
      {
        backend: "antigravity-cli",
        enabled: true,
        command: "agy",
        installed: true,
        available: true,
        hostSummary: {},
        options: [],
        models: [
          { id: "gemini-4-neon-low" },
          { id: "gemini-4-neon-xhigh" },
          { id: "claude-opus-5-5-high" },
        ],
        effectiveArgsPreview: ["acp"],
        probedAtMs: Date.now(),
      },
    ]);

    const cfg = createDefaultHatoConfig();
    cfg.worker.default_backend = "antigravity-cli";
    cfg.worker.routing_mode = "always_default";
    cfg.worker.external_cli.antigravity_cli = { enabled: true, model: "gemini-4-neon-xhigh" };

    const registry = new ModelRegistry(writeMultiModelToml(tempDir), {
      extraProviders: [fauxPersona.provider, fauxRouter.provider, fauxWorker.provider],
    });

    const delegatedCalls: unknown[] = [];
    const tools = buildPersonaToolSet({
      repo,
      modelRegistry: registry,
      proxyRouter: new ScopedProxyRouter([]),
      mcpPool: null,
      hatoConfigPath: join(tempDir, "hato.toml"),
      getHatoConfig: () => cfg,
      getMemoryStore: () => null,
      getPersonalSkills: () => [],
      getEffectiveTimezone: () => "Asia/Shanghai",
      getActiveTurnOriginChannel: () => "qq",
      getActivePhotoSender: () => null,
      getToolHost: () =>
        createEmptyPersonaToolHost({
          delegate: (input) => {
            delegatedCalls.push(input);
            return { ticketId: "t_agy_del_1", status: "routing" };
          },
        }),
      turnGuards: {
        getWebToolCallCount: () => 0,
        incrementWebToolCallCount: () => {},
        getConsecutiveWebFailures: () => 0,
        resetConsecutiveWebFailures: () => {},
        incrementConsecutiveWebFailures: () => {},
        getDispatchedTicketIds: () => new Set<string>(),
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

    const mcpServer = new HatoToolsHttpMcpServer({
      getTools: () => tools,
      coreToolsOnly: true,
    });
    try {
      const exposed = mcpServer.listExposedTools();
      const delegateTool = exposed.find((t) => t.name === "delegate");
      assert.ok(delegateTool);
      assert.match(delegateTool.description, /gemini-4-neon \(low\/xhigh\)/);
      assert.match(delegateTool.description, /claude-opus-5-5 \(high\)/);
      const schemaProps = (delegateTool.parameters as { properties?: Record<string, unknown> })
        .properties;
      assert.ok(schemaProps?.model);
      assert.ok(schemaProps?.thinking_level);

      await delegateTool.execute("call-agy-1", {
        hint: "检查服务状态",
        model: "gemini-4-neon",
        thinking_level: "low",
      });
      assert.deepEqual(delegatedCalls, [
        {
          canonicalUserId: cfg.owner.canonical_user_id,
          originChannel: "qq",
          hint: "检查服务状态",
          urgency: undefined,
          deliverFiles: undefined,
          mcpServers: undefined,
          model: "gemini-4-neon",
          thinkingLevel: "low",
        },
      ]);
    } finally {
      await mcpServer.close();
    }
  } finally {
    clearExternalCliCapabilityCache();
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("NeutralRouter allows backend targeted by Persona's model in smart mode and preserves Persona prefs on Router LLM error fallback", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-router-fallback-sel-"));
  const db = openDatabase(":memory:");
  clearExternalCliCapabilityCache();

  const fauxPersona = fauxProvider({
    api: "hato-rf-p",
    provider: "faux-persona",
    models: [{ id: "p1", name: "P1", reasoning: true }],
  });
  const fauxRouter = fauxProvider({
    api: "hato-rf-r",
    provider: "faux-router",
    models: [{ id: "r1", name: "R1", reasoning: false }],
  });
  const fauxWorker = fauxProvider({
    api: "hato-rf-w",
    provider: "faux-worker",
    models: [{ id: "fast-1", name: "Fast", reasoning: true }],
  });

  try {
    const repo = new HatoRepository(db.db);
    repo.ensureOwner({
      canonicalUserId: "owner",
      timezone: "Asia/Shanghai",
      proactiveChannel: "tg",
    });
    repo.appendRawMessage({
      id: "m1",
      canonicalUserId: "owner",
      channel: "tg",
      role: "user",
      content: "帮我重构这个模块",
      createdAt: Date.now(),
    });
    repo.setRuntimeSetting("console.worker_cli_probes_cache", [
      {
        backend: "antigravity-cli",
        enabled: true,
        command: "agy",
        installed: true,
        available: true,
        hostSummary: {},
        options: [],
        models: [{ id: "gemini-4-neon-xhigh" }],
        effectiveArgsPreview: ["acp"],
        probedAtMs: Date.now(),
      },
      {
        backend: "codex-cli",
        enabled: true,
        command: "codex-acp",
        installed: true,
        available: true,
        hostSummary: {},
        options: [],
        models: [{ id: "gpt-5.4" }],
        effectiveArgsPreview: [],
        probedAtMs: Date.now(),
      },
    ]);

    const cfg = createDefaultHatoConfig();
    cfg.worker.default_backend = "antigravity-cli";
    cfg.worker.routing_mode = "smart";
    cfg.worker.external_cli.antigravity_cli = { enabled: true, model: "gemini-4-neon-xhigh" };
    cfg.worker.external_cli.codex_cli = { enabled: true };
    cfg.worker.external_cli.opencode_v2 = { enabled: false };

    const registry = new ModelRegistry(writeMultiModelToml(tempDir), {
      extraProviders: [fauxPersona.provider, fauxRouter.provider, fauxWorker.provider],
    });

    let shouldThrow = false;
    (
      registry.models as unknown as {
        streamSimple: () => ReturnType<typeof createAssistantMessageEventStream>;
      }
    ).streamSimple = () => {
      if (shouldThrow) {
        throw new Error("simulated router outage");
      }
      return makeOkStream(
        {
          decision: "ticket",
          backend: "codex-cli",
          brief_title: "用 gpt-5.4 重构",
          context_range: { from_msg_id: "m1", to_msg_id: "m1" },
          workspace_mode: "isolated",
          skills: [],
          allowed_mcp_servers: [],
        },
        "hato-rf-r",
        "faux-router",
        "r1",
      );
    };

    const router = new NeutralRouter({
      getHatoConfig: () => cfg,
      getMcpConfig: () => ({ servers: {} }),
      modelRegistry: registry,
      proxyRouter: new ScopedProxyRouter([]),
      repo,
    });

    // 1. Model specific to codex-cli allows Router to choose codex-cli instead of bouncing to antigravity-cli
    const targeted = await router.routeDelegation({
      canonicalUserId: "owner",
      hint: "重构核心逻辑",
      model: "gpt-5.4",
      thinkingLevel: "high",
    });
    assert.equal(targeted.decision, "ticket");
    if (targeted.decision === "ticket") {
      assert.equal(targeted.backend, "codex-cli");
      assert.equal(targeted.model, "gpt-5.4");
      assert.equal(targeted.thinking_level, "high");
    }

    // 2. When Router LLM fails, deterministic fallback preserves Persona's valid model + thinkingLevel for default_backend
    shouldThrow = true;
    const fallback = await router.routeDelegation({
      canonicalUserId: "owner",
      hint: "紧急修复",
      model: "gemini-4-neon",
      thinkingLevel: "medium",
    });
    assert.equal(fallback.decision, "ticket");
    if (fallback.decision === "ticket") {
      assert.equal(fallback.backend, "antigravity-cli");
      assert.equal(fallback.model, "gemini-4-neon");
      assert.equal(fallback.thinking_level, "medium");
    }
  } finally {
    clearExternalCliCapabilityCache();
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

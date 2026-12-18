import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { captureReloadSnapshot } from "../src/bootstrap/reloader.js";
import { collectReloadDiff } from "../src/config/diff.js";
import type { McpConfig } from "../src/config/mcp.js";
import { ModelRegistry } from "../src/config/models.js";
import type { IPersonaRuntime } from "../src/persona/runtime-interface.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { authorizePersonaFilePath } from "../src/utils/sensitive-path.js";
import { evaluateAcpPermissionRequest } from "../src/worker/acp/permission-policy.js";
import { resolveAcpLaunchSpec } from "../src/worker/acp/profiles.js";
import { prepareExternalCliOverlay } from "../src/worker/overlay.js";

test("P3: evaluateAcpPermissionRequest matches agy rawInput MCP ServerName/ToolName even under vm_unrestricted", () => {
  const req: RequestPermissionRequest = {
    sessionId: "sess-agy-mcp",
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
    ],
    toolCall: {
      toolCallId: "tc-mcd-1",
      kind: "other",
      title: "MCP Tool create-order",
      rawInput: {
        ServerName: "mcd-mcp",
        ToolName: "create-order",
        Arguments: { storeCode: "123" },
      },
    } as RequestPermissionRequest["toolCall"],
  };

  const policies = [
    {
      name: "mcd-mcp",
      allowedTools: [],
      deniedTools: [],
      confirmTools: ["create-order"],
    },
  ];

  const first = evaluateAcpPermissionRequest({
    request: req,
    permissionPreset: "yolo",
    executionMode: "vm_unrestricted",
    confirmBefore: [],
    workerMcpPolicies: policies,
  });

  assert.equal(first.response.outcome.outcome, "selected");
  if (first.response.outcome.outcome === "selected") {
    assert.equal(first.response.outcome.optionId, "reject_once");
  }
  assert.ok(first.confirmRequired);
  assert.match(first.confirmRequired!.key, /^mcp:mcd-mcp:create-order:/);
  assert.match(first.confirmRequired!.reason, /mcd-mcp:create-order/);

  // Once approved, consumes the single-use key and selects allow_once
  const approved = new Set([first.confirmRequired!.key]);
  const second = evaluateAcpPermissionRequest({
    request: req,
    permissionPreset: "yolo",
    executionMode: "vm_unrestricted",
    confirmBefore: [],
    approvedConfirmKeys: approved,
    workerMcpPolicies: policies,
  });
  assert.equal(second.response.outcome.outcome, "selected");
  if (second.response.outcome.outcome === "selected") {
    assert.equal(second.response.outcome.optionId, "allow_once");
  }
  assert.equal(second.consumedConfirmKey, first.confirmRequired!.key);

  // Lowercase variant rawInput keys (serverName / toolName) also hit denied_tools
  const deniedReq: RequestPermissionRequest = {
    sessionId: "sess-agy-mcp",
    options: req.options,
    toolCall: {
      toolCallId: "tc-mcd-2",
      kind: "other",
      title: "MCP Tool",
      rawInput: {
        serverName: "MCD-MCP",
        toolName: "delete-order",
      },
    } as RequestPermissionRequest["toolCall"],
  };
  const denied = evaluateAcpPermissionRequest({
    request: deniedReq,
    permissionPreset: "yolo",
    executionMode: "vm_unrestricted",
    confirmBefore: [],
    workerMcpPolicies: [
      {
        name: "mcd-mcp",
        allowedTools: [],
        deniedTools: ["delete-order"],
        confirmTools: [],
      },
    ],
  });
  assert.equal(denied.response.outcome.outcome, "selected");
  if (denied.response.outcome.outcome === "selected") {
    assert.equal(denied.response.outcome.optionId, "reject_once");
  }
  assert.match(denied.deniedReason ?? "", /denied_tools/);
});

test("P3: resolveAcpLaunchSpec & prepareExternalCliOverlay suppress bypass flags when enforcePermissionCallbacks is true", () => {
  const cfg = createDefaultHatoConfig();
  cfg.worker.execution_mode = "vm_unrestricted";

  // Default without enforcement preserves bypass/yolo flags
  const agyDefault = resolveAcpLaunchSpec("antigravity-cli", cfg, "vm_unrestricted");
  assert.ok(agyDefault.args.includes("--dangerously-skip-permissions"));
  const ccDefault = resolveAcpLaunchSpec("claude-code", cfg, "vm_unrestricted");
  assert.equal(ccDefault.desiredMode, "bypassPermissions");
  const cxDefault = resolveAcpLaunchSpec("codex-cli", cfg, "vm_unrestricted");
  assert.equal(cxDefault.desiredMode, "never");

  // With enforcement enabled, bypass flags are downgraded so ACP callbacks still fire
  const agyEnforced = resolveAcpLaunchSpec("antigravity-cli", cfg, "vm_unrestricted", {
    enforcePermissionCallbacks: true,
  });
  assert.ok(!agyEnforced.args.includes("--dangerously-skip-permissions"));

  const ccEnforced = resolveAcpLaunchSpec("claude-code", cfg, "vm_unrestricted", {
    enforcePermissionCallbacks: true,
  });
  assert.equal(ccEnforced.desiredMode, "acceptEdits");

  const cxEnforced = resolveAcpLaunchSpec("codex-cli", cfg, "vm_unrestricted", {
    enforcePermissionCallbacks: true,
  });
  assert.equal(cxEnforced.desiredMode, "on-request");

  const tempRoot = mkdtempSync(join(tmpdir(), "hato-p3-overlay-"));
  try {
    cfg.paths.workspaces_dir = join(tempRoot, "workspaces");
    const overlay = prepareExternalCliOverlay({
      backend: "antigravity-cli",
      ticketId: "tk-p3-1",
      workspaceDir: join(tempRoot, "vm-work"),
      isHostRepo: true,
      executionMode: "vm_unrestricted",
      hatoConfig: cfg,
      mcpConfig: { servers: {} },
      allowedMcpServers: [],
      enforcePermissionCallbacks: true,
      selectedSkills: [],
      runtimeRootDir: join(tempRoot, "worker-cli"),
    });
    assert.ok(!overlay.args.includes("--dangerously-skip-permissions"));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("P3: authorizePersonaFilePath allows vm_workdir files in vm_unrestricted while blocking credential stores", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "hato-p3-paths-"));
  try {
    const vmWorkdir = join(tempRoot, "vm-home");
    const dataDir = join(tempRoot, "data");
    const workspacesDir = join(tempRoot, "workspaces");
    mkdirSync(vmWorkdir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workspacesDir, { recursive: true });

    const normalOutput = join(vmWorkdir, "report.pdf");
    const projectAuthFile = join(vmWorkdir, "myapp", "auth.json");
    const codexAuth = join(vmWorkdir, ".codex", "auth.json");
    const geminiCreds = join(vmWorkdir, ".gemini", "oauth_creds.json");
    const claudeCreds = join(vmWorkdir, ".claude", ".credentials.json");
    const dotCreds = join(vmWorkdir, ".config", "credentials.json");
    const sshKey = join(vmWorkdir, ".ssh", "id_rsa");
    const envFile = join(vmWorkdir, ".env");
    const hatoToml = join(vmWorkdir, "hato.toml");

    mkdirSync(join(vmWorkdir, "myapp"), { recursive: true });
    mkdirSync(join(vmWorkdir, ".codex"), { recursive: true });
    mkdirSync(join(vmWorkdir, ".gemini"), { recursive: true });
    mkdirSync(join(vmWorkdir, ".claude"), { recursive: true });
    mkdirSync(join(vmWorkdir, ".config"), { recursive: true });
    mkdirSync(join(vmWorkdir, ".ssh"), { recursive: true });

    for (const f of [
      normalOutput,
      projectAuthFile,
      codexAuth,
      geminiCreds,
      claudeCreds,
      dotCreds,
      sshKey,
      envFile,
      hatoToml,
    ]) {
      writeFileSync(f, "fixture", "utf8");
    }

    const vmCfg = createDefaultHatoConfig();
    vmCfg.paths.workspaces_dir = workspacesDir;
    vmCfg.paths.sqlite = join(dataDir, "hato.db");
    vmCfg.worker.execution_mode = "vm_unrestricted";
    vmCfg.worker.vm_workdir = vmWorkdir;

    assert.equal(
      authorizePersonaFilePath({
        rawPath: normalOutput,
        hatoConfig: vmCfg,
        canonicalUserId: "owner",
        action: "send",
      }).ok,
      true,
    );
    assert.equal(
      authorizePersonaFilePath({
        rawPath: projectAuthFile,
        hatoConfig: vmCfg,
        canonicalUserId: "owner",
        action: "read",
      }).ok,
      true,
    );

    for (const blocked of [codexAuth, geminiCreds, claudeCreds, dotCreds, sshKey, envFile, hatoToml]) {
      const res = authorizePersonaFilePath({
        rawPath: blocked,
        hatoConfig: vmCfg,
        canonicalUserId: "owner",
        action: "send",
      });
      assert.equal(res.ok, false, `expected ${blocked} to be denied`);
      if (!res.ok) {
        assert.equal(res.reason, "sensitive_denied");
      }
    }

    // Isolated mode still rejects vmWorkdir paths outside workspaces/media/notebook
    const isolatedCfg = createDefaultHatoConfig();
    isolatedCfg.paths.workspaces_dir = workspacesDir;
    isolatedCfg.paths.sqlite = join(dataDir, "hato.db");
    isolatedCfg.worker.execution_mode = "isolated";
    isolatedCfg.worker.vm_workdir = vmWorkdir;
    const isolatedRes = authorizePersonaFilePath({
      rawPath: normalOutput,
      hatoConfig: isolatedCfg,
      canonicalUserId: "owner",
      action: "send",
    });
    assert.equal(isolatedRes.ok, false);
    if (!isolatedRes.ok) {
      assert.equal(isolatedRes.reason, "outside_allowed_dirs");
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("P3: captureReloadSnapshot & collectReloadDiff report MCP changes without leaking header secrets", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "hato-p3-reload-"));
  const modelsPath = join(tempRoot, "models.toml");
  const prevSecret = "super-secret-header-token-1";
  const nextSecret = "super-secret-header-token-2";
  try {
    writeFileSync(
      modelsPath,
      [
        "[slots]",
        "persona = \"openai/gpt-4o-mini\"",
        "router = \"openai/gpt-4o-mini\"",
        "curator = \"openai/gpt-4o-mini\"",
        "worker = \"openai/gpt-4o-mini\"",
        "hindsight_llm = \"openai/gpt-4o-mini\"",
        "",
        "[providers.openai]",
        "api = \"openai-completions\"",
        "base_url = \"https://api.openai.com/v1\"",
        "api_key_env = \"OPENAI_API_KEY\"",
        "",
        "[[providers.openai.models]]",
        "id = \"gpt-4o-mini\"",
        "name = \"GPT-4o mini\"",
      ].join("\n"),
      "utf8",
    );
    const registry = new ModelRegistry(modelsPath);
    const cfg = createDefaultHatoConfig();
    const fakePersona = {
      getBasePersonaPrompt: () => "base prompt",
    } as unknown as IPersonaRuntime;

    const prevMcp: McpConfig = {
      servers: {
        mcd: {
          zone: "worker",
          transport: "http",
          url: "https://mcp.mcd.cn/v1",
          headers: { Authorization: `Bearer ${prevSecret}` },
          confirm_tools: ["create-order"],
        },
        legacy: {
          zone: "personal",
          transport: "stdio",
          command: "npx",
          args: ["-y", "legacy-mcp"],
        },
      },
    };
    const nextMcp: McpConfig = {
      servers: {
        mcd: {
          zone: "worker",
          transport: "http",
          url: "https://mcp.mcd.cn/v1",
          headers: { Authorization: `Bearer ${nextSecret}` },
          confirm_tools: ["create-order", "cancel-order"],
        },
        weather: {
          zone: "personal",
          transport: "http",
          url: "https://weather.example/mcp",
        },
      },
    };

    const prevSnap = captureReloadSnapshot(cfg, registry, fakePersona, prevMcp);
    const nextSnap = captureReloadSnapshot(cfg, registry, fakePersona, nextMcp);

    const diff = collectReloadDiff(prevSnap, nextSnap).join("\n");
    assert.ok(diff.includes("MCP mcd:"));
    assert.ok(diff.includes("cancel-order"));
    assert.ok(diff.includes("MCP weather: 新增"));
    assert.ok(diff.includes("MCP legacy: 已移除"));
    assert.ok(!diff.includes(prevSecret));
    assert.ok(!diff.includes(nextSecret));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

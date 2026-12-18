import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { EventBus } from "../src/bus/actor-bus.js";
import {
  HATO_CONFIG_DEFAULTS,
  resolveWorkerExternalCliConfig,
} from "../src/config/app.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { TicketCoordinator } from "../src/dispatch/coordinator.js";
import type { NeutralRouter } from "../src/dispatch/router.js";
import { TIER1_SELF_CONFIG_PATHS } from "../src/persona/self-config.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { AcpSessionConnection } from "../src/worker/acp/client.js";
import type { TicketExecutionHandle } from "../src/worker/backend.js";
import { ExternalCliRunner } from "../src/worker/external-cli.js";

const FAKE_AGENT_PATH = resolve(process.cwd(), "tests/fixtures/fake-acp-agent.ts");

test("Phase 1: external_cli timeout config splits wall timeout (1800s) and idle timeout (600s)", () => {
  assert.equal(HATO_CONFIG_DEFAULTS.worker.externalCli.timeoutMs, 1_800_000);
  assert.equal(HATO_CONFIG_DEFAULTS.worker.externalCli.idleTimeoutMs, 600_000);
  assert.ok(TIER1_SELF_CONFIG_PATHS.has("worker.external_cli.timeout_ms"));
  assert.ok(TIER1_SELF_CONFIG_PATHS.has("worker.external_cli.idle_timeout_ms"));

  const cfg = createDefaultHatoConfig();
  const resolvedDefault = resolveWorkerExternalCliConfig(cfg);
  assert.equal(resolvedDefault.timeoutMs, 1_800_000);
  assert.equal(resolvedDefault.idleTimeoutMs, 600_000);

  cfg.worker.external_cli.timeout_ms = 90_000;
  cfg.worker.external_cli.idle_timeout_ms = 120_000;
  const resolvedCapped = resolveWorkerExternalCliConfig(cfg);
  assert.equal(resolvedCapped.timeoutMs, 90_000);
  assert.equal(resolvedCapped.idleTimeoutMs, 90_000);
});

test("Phase 1: ACP activity extends idle timeout while wall timeout and idle hang both trigger cleanly", async () => {
  // 1) Active updates every 50ms x 4 steps (~200ms) survive idleTimeoutMs=110ms under timeoutMs=1200ms
  const activeConn = new AcpSessionConnection({
    command: process.execPath,
    args: [FAKE_AGENT_PATH],
    cwd: process.cwd(),
    env: {
      ...process.env,
      FAKE_ACP_SCENARIO: "active_stream_then_done",
      FAKE_ACP_STEPS: "4",
      FAKE_ACP_INTERVAL_MS: "50",
    } as Record<string, string>,
  });
  try {
    await activeConn.initialize(5000);
    await activeConn.startSession({ cwd: process.cwd(), mcpServers: [] });
    const okRes = await activeConn.prompt("run", 1500, { idleTimeoutMs: 110 });
    assert.equal(okRes.timedOut, false);
    assert.equal(okRes.finalText, "ACTIVE_STREAM_DONE");
    assert.equal(okRes.usage?.inputTokens, 120);
    assert.equal(okRes.usage?.outputTokens, 45);
  } finally {
    await activeConn.close();
  }

  // 2) Silent hang triggers idle timeout
  const idleConn = new AcpSessionConnection({
    command: process.execPath,
    args: [FAKE_AGENT_PATH],
    cwd: process.cwd(),
    env: { ...process.env, FAKE_ACP_SCENARIO: "silent_hang" } as Record<string, string>,
  });
  try {
    await idleConn.initialize(5000);
    await idleConn.startSession({ cwd: process.cwd(), mcpServers: [] });
    const idleRes = await idleConn.prompt("hang", 1500, { idleTimeoutMs: 90 });
    assert.equal(idleRes.timedOut, true);
    assert.equal(idleRes.timeoutKind, "idle");
  } finally {
    await idleConn.close();
  }

  // 3) Continuously active past wall-clock limit triggers wall timeout
  const wallConn = new AcpSessionConnection({
    command: process.execPath,
    args: [FAKE_AGENT_PATH],
    cwd: process.cwd(),
    env: {
      ...process.env,
      FAKE_ACP_SCENARIO: "active_stream_then_done",
      FAKE_ACP_STEPS: "10",
      FAKE_ACP_INTERVAL_MS: "45",
    } as Record<string, string>,
  });
  try {
    await wallConn.initialize(5000);
    await wallConn.startSession({ cwd: process.cwd(), mcpServers: [] });
    const wallRes = await wallConn.prompt("long", 170, { idleTimeoutMs: 140 });
    assert.equal(wallRes.timedOut, true);
    assert.equal(wallRes.timeoutKind, "wall");
  } finally {
    await wallConn.close();
  }
});

test("Phase 1: ExternalCliRunner discards pre-tool chatter and populates trace usage/toolCalls", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "hato-p1-trace-"));
  const cfg = createDefaultHatoConfig();
  cfg.paths.workspaces_dir = join(tempRoot, "workspaces");
  cfg.paths.sqlite = join(tempRoot, "hato.db");
  cfg.worker.external_cli.claude_code = {
    enabled: true,
    command: process.execPath,
    acp_args: [FAKE_AGENT_PATH],
  };
  cfg.worker.external_cli.env = { FAKE_ACP_SCENARIO: "preamble_before_tool" };

  const runner = new ExternalCliRunner({
    getHatoConfig: () => cfg,
    getMcpConfig: () => ({ servers: {} }),
    proxyRouter: new ScopedProxyRouter([]),
    verifyBackendCapabilities: async () => ({ ok: true }),
  });

  const ticket: TicketExecutionHandle = {
    ticketId: "t_pre_1",
    canonicalUserId: "owner",
    backend: "claude-code",
    briefTitle: "清理前导废话",
    contextId: "ctx_t_pre_1",
    externalSessionId: null,
  };

  try {
    const res = await runner.execute(ticket, {
      workspace_mode: "isolated",
      workspace_dir: join(tempRoot, "ws"),
      is_host_repo: false,
      network: "none",
      timeout_ms: 8000,
      idle_timeout_ms: 4000,
      skills: [],
      allowed_mcp_servers: [],
      confirm_before: [],
    });
    assert.equal(res.status, "done");
    assert.equal(res.narration_hint, "FINAL_CLEAN_ANSWER");
    assert.ok(!res.narration_hint.includes("Waiting for intermediate tool"));
    assert.equal(res.trace?.inputTokens, 320);
    assert.equal(res.trace?.outputTokens, 88);
    assert.deepEqual(res.trace?.toolCalls, ["Check status"]);
  } finally {
    await runner.abortAll();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Phase 1: TicketCoordinator serializes shared vm_workdir tickets and honors abort while queued", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hato-p1-lock-"));
  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    repo.ensureOwner({ canonicalUserId: "owner", timezone: "UTC", proactiveChannel: "qq" });
    const cfg = createDefaultHatoConfig();
    cfg.worker.execution_mode = "vm_unrestricted";
    cfg.worker.vm_workdir = join(dir, "shared-workdir");

    let activeCount = 0;
    let maxActive = 0;
    const executedHints: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });

    const coordinator = new TicketCoordinator({
      repo,
      bus: new EventBus(),
      getHatoConfig: () => cfg,
      router: {
        routeDelegation: async ({ hint }: { hint: string }) => ({
          decision: "ticket",
          backend: "antigravity-cli",
          brief_title: hint.slice(0, 30),
          context_range: { from_msg_id: "m1", to_msg_id: "m1" },
          workspace_mode: "host_repo",
          skills: [],
          allowed_mcp_servers: [],
          confirm_before: [],
        }),
        classifyNeedsInputReply: async () => ({ route: "persona_chat" }),
      } as unknown as NeutralRouter,
      dispatcher: {
        execute: async (ticket) => {
          activeCount += 1;
          maxActive = Math.max(maxActive, activeCount);
          executedHints.push(ticket.briefTitle);
          if (ticket.briefTitle === "task-1") {
            firstStarted();
            await firstGate;
          } else {
            await new Promise((r) => setTimeout(r, 20));
          }
          activeCount -= 1;
          return {
            ticket_id: ticket.ticketId,
            status: "done",
            narration_hint: `${ticket.briefTitle} ok`,
            verbatim_blocks: [],
            artifacts: [],
            required_secrets: [],
            caveats: [],
          };
        },
        resume: async () => {
          throw new Error("unexpected resume");
        },
        abort: async () => ({ processExitUnconfirmed: false }),
        abortAll: async () => ({ processExitUnconfirmed: false }),
      },
    });

    const t1 = coordinator.enqueueDelegation({
      canonicalUserId: "owner",
      originChannel: "qq",
      hint: "task-1",
    });
    await firstStartedPromise;

    const t2 = coordinator.enqueueDelegation({
      canonicalUserId: "owner",
      originChannel: "qq",
      hint: "task-2",
    });
    const t3 = coordinator.enqueueDelegation({
      canonicalUserId: "owner",
      originChannel: "qq",
      hint: "task-3",
    });

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(maxActive, 1);
    assert.deepEqual(executedHints, ["task-1"]);
    assert.equal(repo.getTicket(t2.ticketId)?.progressNote, "等待同工作区前序任务完成");

    const abortRes = await coordinator.abortTicketDetailed(t3.ticketId);
    assert.equal(abortRes.outcome, "stopped");

    releaseFirst();
    await coordinator.waitForIdle();

    assert.equal(maxActive, 1);
    assert.deepEqual(executedHints, ["task-1", "task-2"]);
    assert.equal(repo.getTicket(t1.ticketId)?.status, "done");
    assert.equal(repo.getTicket(t2.ticketId)?.status, "done");
    assert.equal(repo.getTicket(t3.ticketId)?.status, "cancelled");
  } finally {
    dbHandle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

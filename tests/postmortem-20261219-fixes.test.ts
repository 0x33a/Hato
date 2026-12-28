import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxProvider } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BrowserRuntime } from "../src/browser/runtime.js";
import { loadHatoConfig } from "../src/config/app.js";
import { collectReloadDiff, type ReloadSnapshot } from "../src/config/diff.js";
import { ModelRegistry } from "../src/config/models.js";
import { ConfigMutationService } from "../src/config/mutation.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { QqAdapter } from "../src/gateway/qq.js";
import { QqOpenApiClient } from "../src/gateway/qq-client.js";
import { TurnOrchestrator } from "../src/gateway/turn-orchestrator.js";
import type { InboundBatch, InboundMessage } from "../src/gateway/types.js";
import { MemoryCurator } from "../src/memory/curator.js";
import type { MemoryStore } from "../src/memory/store.js";
import {
  AGY_RULE_FILE_HARD_LIMIT_BYTES,
  inspectAgyWorkspaceRuleBudgets,
  renderAgyPersonaWorkspaceFiles,
  syncAgyPersonaWorkspace,
} from "../src/persona/agy/agent-profile.js";
import { AGY_CORE_TOOL_NAMES, HatoToolsHttpMcpServer } from "../src/persona/agy/mcp-server.js";
import {
  AgyPersonaRuntime,
  EXPLICIT_STOP_RE,
  mergeAcpPromptOutcomes,
} from "../src/persona/agy/runtime.js";
import { loadLayeredPrompts } from "../src/persona/prompts.js";
import { runSelfConfigAction, type SelfConfigDeps } from "../src/persona/self-config.js";
import { buildMemoryTools } from "../src/persona/tools/memory.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { retryWithBackoff } from "../src/utils/retry.js";
import { handleSaveHato, type ConfigRoutesDeps } from "../src/web-console/config-routes.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "hato-pm20261219-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("Postmortem 2026-12-19 P0 fixes", () => {
  test("P0-1 & P2-1: splits layered prompts into .agents/rules/hato-*.md with auto-chunking, stale cleanup, and budget warnings", () => {
    const dir = makeTempDir();
    const promptsDir = join(dir, "prompts");
    const blocksDir = join(promptsDir, "blocks");
    const wsDir = join(dir, "agy-ws");
    mkdirSync(blocksDir, { recursive: true });

    // Create an oversized block (> 20,000 B UTF-8) with headings & Chinese text
    const bigBlock = [
      "# 第一部分：背景规范",
      "这是一段用于测试自动按字节分片的长提示词段落。".repeat(250),
      "# 第二部分：补充规范",
      "这是第二段用于验证分片后每个文件都不超过 24KB 硬上限的内容。".repeat(250),
    ].join("\n\n");
    writeFileSync(join(blocksDir, "01-user.md"), bigBlock, "utf8");
    writeFileSync(join(promptsDir, "system.md"), "# System\n核心运行规则", "utf8");
    writeFileSync(join(promptsDir, "soul.md"), "# Soul\n反 AI 腔禁区与日常口吻", "utf8");

    const layered = loadLayeredPrompts(promptsDir, ["block:01-user.md", "system", "soul"], []);
    expect(layered.sections.map((s) => s.key)).toEqual(["block:01-user.md", "system", "soul"]);

    const rendered = renderAgyPersonaWorkspaceFiles({
      layeredSections: layered.sections,
      personalSkillsIndexText: "<available_skills>\n- hato-self-ops\n</available_skills>",
    });

    // AGENTS.md stays lean with protocol + skills only (never truncated)
    expect(Buffer.byteLength(rendered.agentsMdContent, "utf8")).toBeLessThan(6_000);
    expect(rendered.agentsMdContent).toContain("## Conversation & Tool Protocol (Strictly Enforced)");
    expect(rendered.agentsMdContent).toContain("<available_skills>");
    expect(rendered.agentsMdContent).not.toContain("第一部分：背景规范");

    // Oversized 01-user.md is auto-chunked into part01/part02, every file strictly < 24,000 B
    const userParts = rendered.ruleFiles.filter((f) => f.layerKey === "block:01-user.md");
    expect(userParts.length).toBeGreaterThanOrEqual(2);
    for (const file of rendered.ruleFiles) {
      expect(file.bytes).toBeLessThan(AGY_RULE_FILE_HARD_LIMIT_BYTES);
      expect(file.content).toContain("trigger: always_on");
    }

    // Order is strictly preserved lexicographically: 01-user parts < 02-system < 03-soul
    const filenames = rendered.ruleFiles.map((f) => f.filename);
    expect([...filenames].sort((a, b) => a.localeCompare(b))).toEqual(filenames);
    expect(filenames[filenames.length - 1]).toContain("soul.md");

    // Pre-seed a stale managed rule and a user-authored custom rule
    const rulesDir = join(wsDir, ".agents", "rules");
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(join(rulesDir, "hato-99-stale.md"), "---\ntrigger: always_on\n---\nstale\n", "utf8");
    writeFileSync(join(rulesDir, "custom-user-rule.md"), "---\ntrigger: always_on\n---\ncustom\n", "utf8");

    const syncRes = syncAgyPersonaWorkspace({
      workspaceDir: wsDir,
      agentsMdContent: rendered.agentsMdContent,
      ruleFiles: rendered.ruleFiles,
    });
    expect(syncRes.removedRuleFiles).toEqual(["hato-99-stale.md"]);
    expect(existsSync(join(rulesDir, "hato-99-stale.md"))).toBe(false);
    expect(existsSync(join(rulesDir, "custom-user-rule.md"))).toBe(true);
    expect(syncRes.warnings).toEqual([]);

    // Budget inspection warns when a file approaches/exceeds 24,000 B or total tokens approach 20,000
    const warnCheck = inspectAgyWorkspaceRuleBudgets([
      { relativePath: "AGENTS.md", bytes: 25_000 },
      { relativePath: ".agents/rules/hato-01-huge.md", bytes: 22_500 },
      { relativePath: ".agents/rules/hato-02-huge.md", bytes: 20_000 },
    ]);
    expect(warnCheck.warnings.some((w) => w.includes("24000 B 硬上限") && w.includes("AGENTS.md"))).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("逼近") && w.includes("hato-01-huge.md"))).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("20000 tokens"))).toBe(true);
  });

  test("P0-2: AGY core tools include send_message, reply returns delivered_to+bubbles, and search_past_sessions includes channel", async () => {
    expect(AGY_CORE_TOOL_NAMES.has("send_message")).toBe(true);

    // 1. MCP reply returns channel & bubble count when provided by turnSink
    const mcp = new HatoToolsHttpMcpServer({
      getTools: () => [],
      coreToolsOnly: true,
    });
    mcp.setTurnSink({
      onReply: () => ({ deliveredTo: "web", bubbles: 2 }),
      onNoReply: () => undefined,
    });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(mcp.getUrl()), {
        requestInit: { headers: { Authorization: `Bearer ${mcp.getBearerToken()}` } },
      });
      const client = new Client({ name: "p02-test", version: "1.0.0" });
      await client.connect(transport);
      const res: any = await client.callTool({ name: "reply", arguments: { text: "链接在这" } });
      expect(res.content[0].text).toBe("ok (delivered_to=web, bubbles=2)");
      await client.close();
    } finally {
      await mcp.close();
    }

    // 2. search_past_sessions formats channel tag for archived messages
    const dir = makeTempDir();
    const dbHandle = openDatabase(join(dir, "hato.db"));
    const repo = new HatoRepository(dbHandle.db);
    try {
      const cfg = createDefaultHatoConfig();
      const baseTs = Date.now() - 10_000;
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "app",
        role: "assistant",
        content: "扫描链接在 http://192.168.2.231:8765/",
        createdAt: baseTs,
      });
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "在 qq 发给我吧",
        createdAt: baseTs + 1000,
      });
      repo.resetWorkingContext("owner");

      const memoryTools = buildMemoryTools({
        repo,
        canonicalUserId: "owner",
        getTimezone: () => "UTC",
        getHatoConfig: () => cfg,
        proxyRouter: new ScopedProxyRouter([]),
      });
      const searchTool = memoryTools.find((t) => t.name === "search_past_sessions")!;
      const out = await searchTool.execute("c1", { query: "192.168.2.231" });
      const text = (out.content[0] as { text: string }).text;
      expect(text).toContain("· app]");
    } finally {
      dbHandle.close();
    }
  });

  test("P0-3: mergeAcpPromptOutcomes merges deniedBuiltinTools and sums usage across primary + steer", () => {
    const merged = mergeAcpPromptOutcomes(
      {
        seq: 1,
        stopReason: "end_turn",
        rawText: "first",
        usage: {
          inputTokens: 27608,
          outputTokens: 609,
          cachedReadTokens: 100,
          cachedWriteTokens: 50,
          thoughtTokens: 10,
          totalTokens: 28377,
          costTotal: 0.01,
        },
        ttftMs: 120,
        supersededBySteer: true,
        timedOut: false,
        deniedBuiltinTools: ["run_command (ls -la)"],
      },
      {
        seq: 2,
        stopReason: "end_turn",
        rawText: "",
        usage: {
          inputTokens: 14959,
          outputTokens: 1868,
          cachedReadTokens: 200,
          cachedWriteTokens: 0,
          thoughtTokens: 20,
          totalTokens: 17047,
          costTotal: 0.02,
        },
        ttftMs: 450,
        supersededBySteer: false,
        timedOut: false,
        deniedBuiltinTools: ["read_file (/root/outside)", "run_command (ls -la)"],
      },
    );

    expect(merged.deniedBuiltinTools).toEqual([
      "run_command (ls -la)",
      "read_file (/root/outside)",
    ]);
    expect(merged.usage.inputTokens).toBe(27608 + 14959);
    expect(merged.usage.outputTokens).toBe(609 + 1868);
    expect(merged.usage.cachedReadTokens).toBe(300);
    expect(merged.ttftMs).toBe(120);
  });
});

describe("Postmortem 2026-12-19 P1 fixes", () => {
  test("P1-1: EXPLICIT_STOP_RE matches colloquial stop/veto phrases without false positives", () => {
    for (const stopPhrase of [
      "停",
      "停下",
      "停一下",
      "不不不",
      "不不不！",
      "别发了",
      "先别发",
      "不要发了",
      "住手",
      "等一下",
      "stop",
      "cancel",
    ]) {
      expect(EXPLICIT_STOP_RE.test(stopPhrase)).toBe(true);
    }

    for (const normalText of [
      "不用了谢谢",
      "不是这个意思，我是说链接",
      "今天小区停电了",
      "等一下我去找找链接再发你",
      "如何 cancel 一个订单",
    ]) {
      expect(EXPLICIT_STOP_RE.test(normalText)).toBe(false);
    }
  });

  test("P1-1: MCP abortInFlightTools aborts in-flight tool AbortSignal and QqAdapter.sendFile aborts chunked upload immediately", async () => {
    // 1. MCP server aborts in-flight tool signal
    let receivedAborted = false;
    let startedResolve!: () => void;
    const started = new Promise<void>((r) => {
      startedResolve = r;
    });
    const slowTool: AgentTool<any> = {
      name: "send_file",
      label: "send_file",
      description: "slow send_file",
      parameters: { type: "object", properties: {} } as any,
      execute: async (_id, _args, signal) => {
        startedResolve();
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              receivedAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        return { content: [{ type: "text", text: "sent" }], details: {} };
      },
    };

    const mcp = new HatoToolsHttpMcpServer({
      getTools: () => [slowTool],
      coreToolsOnly: true,
    });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(mcp.getUrl()), {
        requestInit: { headers: { Authorization: `Bearer ${mcp.getBearerToken()}` } },
      });
      const client = new Client({ name: "abort-test", version: "1.0.0" });
      await client.connect(transport);

      const callPromise = client.callTool({ name: "send_file", arguments: {} });
      await started;
      expect(mcp.abortInFlightTools(new Error("user stopped"))).toBe(1);
      const res: any = await callPromise;
      expect(receivedAborted).toBe(true);
      expect(res.content[0].text).toContain("aborted");
      await client.close();
    } finally {
      await mcp.close();
    }

    // 2. QqOpenApiClient.uploadC2CMediaChunked + QqAdapter.sendFile abort mid-upload
    const dir = makeTempDir();
    const sampleFile = join(dir, "big.pdf");
    writeFileSync(sampleFile, Buffer.alloc(16, 0x41));

    let partPutCount = 0;
    let partFinishCount = 0;
    let filesCompleteCount = 0;
    let sendMsgCount = 0;
    let firstPutStartedResolve!: () => void;
    const firstPutStarted = new Promise<void>((r) => {
      firstPutStartedResolve = r;
    });

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/app/getAppAccessToken") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: "tok_abort", expires_in: 7200 }));
          return;
        }
        if (req.url === "/v2/users/qq_owner/upload_prepare") {
          const port = (server.address() as AddressInfo).port;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              upload_id: "up_1",
              block_size: 8,
              parts: [
                { index: 1, presigned_url: `http://127.0.0.1:${port}/upload-part/1` },
                { index: 2, presigned_url: `http://127.0.0.1:${port}/upload-part/2` },
              ],
            }),
          );
          return;
        }
        if (req.url?.startsWith("/upload-part/")) {
          partPutCount += 1;
          if (partPutCount === 1) {
            firstPutStartedResolve();
            // Hang until client aborts
            setTimeout(() => {
              if (!res.writableEnded) {
                res.writeHead(200);
                res.end();
              }
            }, 5_000).unref();
            return;
          }
          res.writeHead(200);
          res.end();
          return;
        }
        if (req.url === "/v2/users/qq_owner/upload_part_finish") {
          partFinishCount += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
          return;
        }
        if (req.url === "/v2/users/qq_owner/files") {
          filesCompleteCount += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ file_info: "fi_1" }));
          return;
        }
        if (req.url === "/v2/users/qq_owner/messages") {
          sendMsgCount += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "msg_1" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      const cfg = createDefaultHatoConfig();
      cfg.gateway.qq.base_url = `http://127.0.0.1:${port}`;
      cfg.gateway.retry = {
        max_retries: 3,
        initial_delay_ms: 500,
        backoff_multiplier: 2,
        max_delay_ms: 2000,
        jitter: false,
      };
      const adapter = new QqAdapter({
        getConfig: () => cfg,
        appId: "app_1",
        clientSecret: "sec_1",
        proxyRouter: new ScopedProxyRouter([]),
        tokenUrl: `http://127.0.0.1:${port}/app/getAppAccessToken`,
        onInboundMessage: () => {},
      });

      const controller = new AbortController();
      const uploadPromise = adapter.sendFile(
        "qq_owner",
        sampleFile,
        "big.pdf",
        "caption",
        controller.signal,
      );
      await firstPutStarted;
      controller.abort(new Error("user stopped upload"));
      await expect(uploadPromise).rejects.toThrow();

      expect(partPutCount).toBe(1);
      expect(partFinishCount).toBe(0);
      expect(filesCompleteCount).toBe(0);
      expect(sendMsgCount).toBe(0);

      // Verify retryWithBackoff immediately respects AbortSignal without retrying
      let attempts = 0;
      const retryAbort = new AbortController();
      await expect(
        retryWithBackoff(
          async () => {
            attempts += 1;
            retryAbort.abort(new Error("cancelled"));
            throw new Error("transient");
          },
          {
            policy: {
              maxRetries: 3,
              initialDelayMs: 500,
              backoffMultiplier: 2,
              maxDelayMs: 2000,
              jitter: false,
            },
            signal: retryAbort.signal,
          },
        ),
      ).rejects.toThrow(/transient|cancelled/);
      expect(attempts).toBe(1);
      expect(QqOpenApiClient).toBeDefined();
    } finally {
      server.close();
    }
  });

  test("P1-1/P1-2/P1-3/P1-4/P1-5 + P0-3: AGY runtime pauses batch send_file on steer, suppresses stale reply, persists /stop bubbles, refreshes rules on /new, syncs deferred tools, and permits vm_workdir readonly", async () => {
    const dir = makeTempDir("hato-agy-pm-");
    const hatoTomlPath = join(dir, "hato.toml");
    const modelsTomlPath = join(dir, "models.toml");
    const sqlitePath = join(dir, "hato.db");
    const promptsDir = join(dir, "prompts");
    const vmWorkdir = join(dir, "vm-workdir");
    const wsDir = join(dir, "agy-ws");
    const seenPath = join(dir, "seen.json");
    const toolResultsPath = join(dir, "tool-results.json");
    mkdirSync(promptsDir, { recursive: true });
    mkdirSync(vmWorkdir, { recursive: true });
    writeFileSync(join(promptsDir, "system.md"), "SYSTEM_V1", "utf8");
    writeFileSync(join(promptsDir, "soul.md"), "SOUL_V1", "utf8");
    writeFileSync(join(vmWorkdir, "batch.json"), '{"ok":true}', "utf8");
    writeFileSync(join(vmWorkdir, ".env"), "SECRET=1", "utf8");
    writeFileSync(join(vmWorkdir, "file1.pdf"), "pdf1", "utf8");
    writeFileSync(join(vmWorkdir, "file2.pdf"), "pdf2", "utf8");

    const cfg = createDefaultHatoConfig();
    cfg.paths.sqlite = sqlitePath;
    cfg.paths.prompts_dir = promptsDir;
    cfg.worker.execution_mode = "vm_unrestricted";
    cfg.worker.vm_workdir = vmWorkdir;
    cfg.persona = {
      loop: "agy",
      agy: {
        command: "bun",
        model: "gemini-4-hydrogen-low",
        steer_debounce_ms: 40,
      },
    };
    writeHatoConfig(hatoTomlPath, cfg, { backup: false });

    const faux = fauxProvider({
      api: "hato-faux-api",
      provider: "faux-provider",
      models: [{ id: "faux-persona-1", name: "Faux Persona" }],
      tokensPerSecond: 10000,
    });
    writeFileSync(
      modelsTomlPath,
      `
[slots]
persona = "faux-provider/faux-persona-1"
router = "faux-provider/faux-persona-1"
curator = "faux-provider/faux-persona-1"
worker = "faux-provider/faux-persona-1"
hindsight_llm = "faux-provider/faux-persona-1"
[providers]
`,
      "utf8",
    );

    const sdkClientPath = join(
      process.cwd(),
      "node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js",
    );
    const sdkHttpPath = join(
      process.cwd(),
      "node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js",
    );
    const mockScriptPath = join(dir, "mock-acp-pm.ts");
    writeFileSync(
      mockScriptPath,
      `
import { createInterface } from "node:readline";
import { existsSync, writeFileSync } from "node:fs";
import { Client } from ${JSON.stringify(sdkClientPath)};
import { StreamableHTTPClientTransport } from ${JSON.stringify(sdkHttpPath)};

const seenPath = ${JSON.stringify(seenPath)};
const toolResultsPath = ${JSON.stringify(toolResultsPath)};
const file1 = ${JSON.stringify(join(vmWorkdir, "file1.pdf"))};
const file2 = ${JSON.stringify(join(vmWorkdir, "file2.pdf"))};
const vmFile = ${JSON.stringify(join(vmWorkdir, "batch.json"))};
const vmEnv = ${JSON.stringify(join(vmWorkdir, ".env"))};
const seen: string[] = [];
const toolResults: Record<string, unknown> = {};
let mcpSpec: any = null;
let mcpClient: Client | null = null;
let reqId = 5000;
const pendingRpc = new Map<number, (m: any) => void>();
let cancelled = false;

function send(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
function waitRpc(id: number): Promise<any> {
  return new Promise((r) => pendingRpc.set(id, r));
}
async function ensureMcp() {
  if (mcpClient || !mcpSpec) return;
  const headers: Record<string, string> = {};
  for (const h of mcpSpec.headers ?? []) headers[h.name] = h.value;
  const transport = new StreamableHTTPClientTransport(new URL(mcpSpec.url), { requestInit: { headers } });
  mcpClient = new Client({ name: "mock-pm", version: "1.0.0" });
  await mcpClient.connect(transport);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && pendingRpc.has(msg.id)) {
    const r = pendingRpc.get(msg.id)!;
    pendingRpc.delete(msg.id);
    r(msg);
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Mock", version: "1.6.1" }, agentCapabilities: { loadSession: true }, authMethods: [] } });
    return;
  }
  if (msg.method === "session/new") {
    mcpSpec = msg.params?.mcpServers?.[0] ?? null;
    await ensureMcp();
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "pm_sess_1", configOptions: [] } });
    return;
  }
  if (msg.method === "session/cancel") {
    cancelled = true;
    return;
  }
  if (msg.method === "session/prompt") {
    cancelled = false;
    const text = (msg.params?.prompt ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\\n");
    seen.push(text);
    writeFileSync(seenPath, JSON.stringify(seen), "utf8");
    await ensureMcp();

    if (text.includes("BATCH_SEND_AND_STALE_REPLY")) {
      // Send file 1 (blocks until test sends steer), then attempt file 2 & stale reply
      const r1: any = await mcpClient!.callTool({ name: "send_file", arguments: { path: file1 } });
      toolResults.file1 = r1.content?.[0]?.text;
      const r2: any = await mcpClient!.callTool({ name: "send_file", arguments: { path: file2 } });
      toolResults.file2 = r2.content?.[0]?.text;
      const staleReply: any = await mcpClient!.callTool({ name: "reply", arguments: { text: "过时气泡" } });
      toolResults.staleReply = staleReply.content?.[0]?.text;
      writeFileSync(toolResultsPath, JSON.stringify(toolResults), "utf8");
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } } });
      return;
    }

    if (text.includes("CLARIFY_TEXT_ONLY")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "reading clarification" } } },
      });
      const r: any = await mcpClient!.callTool({ name: "reply", arguments: { text: "明白啦，这是网页链接" } });
      toolResults.clarifiedReply = r.content?.[0]?.text;
      writeFileSync(toolResultsPath, JSON.stringify(toolResults), "utf8");
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 8, totalTokens: 58 } } });
      return;
    }

    if (text.includes("CANCEL_AND_PERSIST")) {
      await mcpClient!.callTool({ name: "reply", arguments: { text: "已发出但随后被停掉的气泡" } });
      writeFileSync(seenPath + ".cancel-ready", "");
      for (let i = 0; i < 60; i++) {
        if (cancelled) {
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
          return;
        }
        await Bun.sleep(25);
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("CHECK_VM_READONLY")) {
      const id1 = ++reqId;
      send({
        jsonrpc: "2.0",
        id: id1,
        method: "session/request_permission",
        params: {
          sessionId: msg.params?.sessionId,
          toolCall: { toolCallId: "t1", title: "Read batch.json", name: "read_file", kind: "read", locations: [{ path: vmFile }] },
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow" },
            { optionId: "reject", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      const res1 = await waitRpc(id1);
      const id2 = ++reqId;
      send({
        jsonrpc: "2.0",
        id: id2,
        method: "session/request_permission",
        params: {
          sessionId: msg.params?.sessionId,
          toolCall: { toolCallId: "t2", title: "Read .env", name: "read_file", kind: "read", locations: [{ path: vmEnv }] },
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow" },
            { optionId: "reject", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      const res2 = await waitRpc(id2);
      toolResults.vmBatchPerm = res1.result?.outcome?.optionId;
      toolResults.vmEnvPerm = res2.result?.outcome?.optionId;
      writeFileSync(toolResultsPath, JSON.stringify(toolResults), "utf8");
      await mcpClient!.callTool({ name: "reply", arguments: { text: "权限核查完成" } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } } });
      return;
    }

    if (text.includes("CONCURRENT_DENY_PRIMARY")) {
      writeFileSync(seenPath + ".deny-primary-ready", "");
      await Bun.sleep(90);
      const idDeny = ++reqId;
      send({
        jsonrpc: "2.0",
        id: idDeny,
        method: "session/request_permission",
        params: {
          sessionId: msg.params?.sessionId,
          toolCall: { toolCallId: "t-deny-race", title: "ls -la /secret", name: "run_command", kind: "execute" },
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow" },
            { optionId: "reject", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      await waitRpc(idDeny);
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 } } });
      return;
    }

    if (text.includes("CONCURRENT_DENY_STEER")) {
      // Settles earlier than primary prompt without reply (reproducing 20:34:09 steer race)
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 } } });
      return;
    }

    if (text.includes("[system_notice]") && text.includes("ls -la /secret")) {
      await mcpClient!.callTool({ name: "reply", arguments: { text: "收到拒权提醒，已改用合规方式回复" } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 } } });
      return;
    }

    await mcpClient!.callTool({ name: "reply", arguments: { text: "正常回复" } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
  }
});
`,
      "utf8",
    );

    const hatoConfig = loadHatoConfig(hatoTomlPath);
    const dbHandle = openDatabase(sqlitePath);
    const repo = new HatoRepository(dbHandle.db);
    const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
    const proxyRouter = new ScopedProxyRouter([]);
    const browserRuntime = new BrowserRuntime(() => hatoConfig, modelRegistry, proxyRouter, undefined, repo);

    let sentFilesCount = 0;
    let file1StartedResolve!: () => void;
    const file1Started = new Promise<void>((r) => {
      file1StartedResolve = r;
    });
    let releaseFile1!: () => void;
    const file1Gate = new Promise<void>((r) => {
      releaseFile1 = r;
    });

    const runtime = new AgyPersonaRuntime(
      () => hatoConfig,
      modelRegistry,
      proxyRouter,
      repo,
      browserRuntime,
      null,
      hatoTomlPath,
      null,
      {
        workspaceDir: wsDir,
        extraAcpArgs: [mockScriptPath],
        toolHost: {
          sendFile: async ({ path }) => {
            sentFilesCount += 1;
            if (sentFilesCount === 1) {
              file1StartedResolve();
              await file1Gate;
            }
            return { ok: true, message: `sent:${path}` };
          },
        },
      },
    );

    const makeChannelBatch = (channel: "qq" | "app", text: string, id: string): InboundBatch => ({
      canonicalUserId: "owner",
      originChannel: channel,
      originPlatformUserId: "u1",
      platformMsgIds: [id],
      latestPlatformMsgId: id,
      combinedText: text,
      attachments: [],
      firstTimestampMs: Date.now(),
      lastTimestampMs: Date.now(),
    });

    try {
      // Check TurnOrchestrator.hasPendingInput integrates hasPendingSteer (P1-2)
      const orchestrator = new TurnOrchestrator({
        getConfig: () => hatoConfig,
        getPersonaRuntime: () => runtime,
        getAdapter: () => null,
        repo,
        actorLock: { run: async (_k, fn) => fn(), runDetached: (fn) => fn() },
        debouncer: { enqueue: () => {}, hasPending: () => false, discardUser: () => false },
        confirmationService: { tryHandleConfirmText: async () => ({ handled: false }) },
        compactionManager: {
          markTurnStarted: () => {},
          beginTurn: () => () => {},
          checkHighWatermark: async () => false,
        },
        ticketCoordinator: {
          tryRouteInboundToTicket: async () => ({ handledByTicket: false }),
        },
        stickerService: { isCollectMode: () => false, saveFromLocalFile: async () => ({} as any) },
        memoryCurator: { recordInteraction: () => {} },
      });

      // 1. P1-1 & P1-2 & P1-5: Steer pauses 2nd send_file, suppresses stale reply, triggers deferred tool sync
      const delivered1: string[] = [];
      const turn1 = runtime.handleUserBatch(
        makeChannelBatch("qq", "BATCH_SEND_AND_STALE_REPLY", "m1"),
        [],
        {
          sendBubblesToUser: async (b) => {
            delivered1.push(...b);
          },
          shouldSuppressSend: () => orchestrator.hasPendingInput("owner"),
        },
      );
      await file1Started;

      // Trigger onConfigReloaded mid-turn to verify pendingToolSync (P1-5)
      const prevToolsRef = (runtime as unknown as { allTools: unknown[] }).allTools;
      runtime.onConfigReloaded();
      expect((runtime as unknown as { allTools: unknown[] }).allTools).toBe(prevToolsRef);

      // User sends clarifying steer while file1 is uploading
      const steerMsg: InboundMessage = {
        canonicalUserId: "owner",
        channel: "qq",
        platformUserId: "u1",
        platformMsgId: "m1_steer",
        text: "CLARIFY_TEXT_ONLY",
        attachments: [],
        timestampMs: Date.now(),
      };
      expect(runtime.handleIncomingDuringActiveTurn(steerMsg).action).toBe("steered");
      expect(runtime.hasPendingSteer("owner")).toBe(true);
      expect(orchestrator.hasPendingInput("owner")).toBe(true);

      releaseFile1();
      await turn1;

      // Deferred tool sync flushed once turn finished (P1-5)
      expect((runtime as unknown as { allTools: unknown[] }).allTools).not.toBe(prevToolsRef);

      // Only file1 actually sent; file2 was short-circuited; stale reply suppressed; clarified reply delivered!
      expect(sentFilesCount).toBe(1);
      expect(delivered1).toEqual(["明白啦，这是网页链接"]);
      const results = JSON.parse(readFileSync(toolResultsPath, "utf8")) as Record<string, string>;
      expect(results.file2).toContain("[paused_by_user_message]");
      expect(results.staleReply).toContain("[not_sent]");
      expect(results.clarifiedReply).toBe("ok (delivered_to=qq, bubbles=1)");

      const prompts1 = JSON.parse(readFileSync(seenPath, "utf8")) as string[];
      expect(prompts1[0]).toContain("[via QQ] BATCH_SEND_AND_STALE_REPLY");
      expect(prompts1[0]).toContain("当前触发渠道: QQ");
      expect(prompts1[1]).toBe("[via QQ] CLARIFY_TEXT_ONLY");

      // 2. P1-3: /stop cancellation persists already-sent bubble to raw_messages without external replay duplication
      const delivered2: string[] = [];
      const turn2 = runtime.handleUserBatch(
        makeChannelBatch("app", "CANCEL_AND_PERSIST", "m2"),
        [],
        {
          sendBubblesToUser: async (b) => {
            delivered2.push(...b);
          },
        },
      );
      const readyDeadline = Date.now() + 3000;
      while (!existsSync(seenPath + ".cancel-ready") && Date.now() < readyDeadline) {
        await Bun.sleep(10);
      }
      expect(
        runtime.handleIncomingDuringActiveTurn({
          canonicalUserId: "owner",
          channel: "app",
          platformUserId: "u1",
          platformMsgId: "m2_stop",
          text: "不不不",
          attachments: [],
          timestampMs: Date.now(),
        }).action,
      ).toBe("aborted");
      const out2 = await turn2;
      expect(out2.abortedByStop).toBe(true);
      expect(delivered2).toEqual(["已发出但随后被停掉的气泡"]);

      const persistedAssistant = repo
        .listRecentMessages("owner", 20)
        .filter((m) => m.role === "assistant" && m.content.includes("已发出但随后被停掉的气泡"));
      expect(persistedAssistant).toHaveLength(1);
      expect(persistedAssistant[0]!.channel).toBe("app");

      // 3. P0-3: vm_unrestricted allows builtin read_file in vm_workdir while blocking .env
      await runtime.handleUserBatch(makeChannelBatch("qq", "CHECK_VM_READONLY", "m3"), [], {
        sendBubblesToUser: async () => {},
      });
      const resultsAfterVm = JSON.parse(readFileSync(toolResultsPath, "utf8")) as Record<string, string>;
      expect(resultsAfterVm.vmBatchPerm).toBe("allow");
      expect(resultsAfterVm.vmEnvPerm).toBe("reject");

      // 3b. P0-3 end-to-end: concurrent steer settling early does NOT drop primary deniedBuiltinTools or usage
      const deliveredRace: string[] = [];
      const raceTurn = runtime.handleUserBatch(
        makeChannelBatch("qq", "CONCURRENT_DENY_PRIMARY", "m3b"),
        [],
        {
          sendBubblesToUser: async (b) => {
            deliveredRace.push(...b);
          },
        },
      );
      const raceReadyDeadline = Date.now() + 3000;
      while (!existsSync(seenPath + ".deny-primary-ready") && Date.now() < raceReadyDeadline) {
        await Bun.sleep(5);
      }
      expect(
        runtime.handleIncomingDuringActiveTurn({
          canonicalUserId: "owner",
          channel: "qq",
          platformUserId: "u1",
          platformMsgId: "m3b_steer",
          text: "CONCURRENT_DENY_STEER",
          attachments: [],
          timestampMs: Date.now(),
        }).action,
      ).toBe("steered");
      const raceOut = await raceTurn;
      expect(deliveredRace).toEqual(["收到拒权提醒，已改用合规方式回复"]);
      expect(raceOut.usage.input).toBe(1000 + 50 + 200);
      expect(raceOut.usage.output).toBe(100 + 5 + 20);

      // 4. P1-4: resetSession() refreshes disk prompt changes into .agents/rules/hato-*.md
      writeFileSync(join(promptsDir, "soul.md"), "SOUL_V2_AFTER_NEW", "utf8");
      runtime.resetSession();
      const ruleNames = readdirSync(join(wsDir, ".agents", "rules"));
      const soulRule = ruleNames.find((f) => f.includes("soul"));
      expect(soulRule).toBeDefined();
      expect(readFileSync(join(wsDir, ".agents", "rules", soulRule!), "utf8")).toContain(
        "SOUL_V2_AFTER_NEW",
      );
    } finally {
      await runtime.dispose();
      await browserRuntime.dispose();
      dbHandle.close();
    }
  });

  test("P1-6: PUT /api/config/hato with preserveSections=['prompts'] preserves latest on-disk prompts.disabled", async () => {
    const dir = makeTempDir("hato-p16-");
    const hatoTomlPath = join(dir, "hato.toml");
    const envPath = join(dir, ".env");

    // Disk has prompts.disabled = ["block:01-user.md"] (updated via Prompt panel or disk edit)
    const diskCfg = createDefaultHatoConfig();
    diskCfg.prompts = {
      order: ["block:01-user.md", "system", "soul"],
      disabled: ["block:01-user.md"],
    };
    writeHatoConfig(hatoTomlPath, diskCfg, { backup: false });

    let currentConfig = loadHatoConfig(hatoTomlPath);
    const configMutation = new ConfigMutationService({
      hatoConfigPath: hatoTomlPath,
      getFallbackConfig: () => currentConfig,
      onReload: async () => {
        currentConfig = loadHatoConfig(hatoTomlPath);
        return { slots: [], proxyCount: 0, changes: ["gateway.debounce_ms"] };
      },
    });

    // Stale browser Settings tab draft lacks `disabled` and changes debounce_ms
    const staleDraft = structuredClone(diskCfg);
    staleDraft.prompts = { order: ["block:01-user.md", "system", "soul"] };
    staleDraft.gateway.debounce_ms = 2500;

    const bodyJson = JSON.stringify({
      config: staleDraft,
      preserveSections: ["prompts"],
    });
    const fakeReq = Readable.from([Buffer.from(bodyJson, "utf8")]) as unknown as IncomingMessage;

    let statusCode = 0;
    let responseBody = "";
    const fakeRes = {
      writeHead: (code: number) => {
        statusCode = code;
      },
      end: (chunk?: string) => {
        responseBody = chunk ?? "";
      },
    } as unknown as ServerResponse;

    await handleSaveHato(
      {
        hatoConfigPath: hatoTomlPath,
        envPath,
        getConfig: () => currentConfig,
        getModelRegistry: () => ({}) as any,
        getRepo: () => ({}) as any,
        configMutation,
        modelsDevRegistry: {} as any,
        reloadAll: async () => ({ slots: [], proxyCount: 0 }),
        getBoundHost: () => "127.0.0.1",
      } as ConfigRoutesDeps,
      fakeReq,
      fakeRes,
    );

    expect(statusCode).toBe(200);
    const parsed = JSON.parse(responseBody);
    expect(parsed.ok).toBe(true);
    expect(parsed.hatoConfig.gateway.debounce_ms).toBe(2500);
    expect(parsed.hatoConfig.prompts.disabled).toEqual(["block:01-user.md"]);

    // Verify persisted on-disk hato.toml preserved prompts.disabled
    const reloaded = loadHatoConfig(hatoTomlPath);
    expect(reloaded.gateway.debounce_ms).toBe(2500);
    expect(reloaded.prompts?.disabled).toEqual(["block:01-user.md"]);
  });
});

describe("Postmortem 2026-12-19 P2 fixes", () => {
  test("P2-1: collectReloadDiff reports UTF-8 byte deltas and surfaces promptRuleWarnings", () => {
    const cfg = createDefaultHatoConfig();
    const prev: ReloadSnapshot = {
      hatoConfig: cfg,
      slots: [],
      availableTargets: [],
      promptText: "旧提示词",
    };
    const next: ReloadSnapshot = {
      hatoConfig: cfg,
      slots: [],
      availableTargets: [],
      promptText: "更新后的提示词内容",
      promptRuleWarnings: ["[规则体积告警] AGENTS.md 体积 22500 B 逼近 agy 单文件 24000 B 硬上限"],
    };

    const diff = collectReloadDiff(prev, next);
    expect(diff.some((line) => line.includes("人设提示词: 已更新") && line.includes(" B）"))).toBe(true);
    expect(diff.some((line) => line.includes("[规则体积告警]") && line.includes("22500 B"))).toBe(true);
  });

  test("P2-2: self_config upsert_prompt_block and delete_prompt_block sync prompts.order and prompts.disabled in hato.toml", async () => {
    const dir = makeTempDir("hato-p22-");
    const hatoTomlPath = join(dir, "hato.toml");
    const modelsTomlPath = join(dir, "models.toml");
    const sqlitePath = join(dir, "hato.db");
    const promptsDir = join(dir, "prompts");
    mkdirSync(join(promptsDir, "blocks"), { recursive: true });
    writeFileSync(join(promptsDir, "blocks", "01-user.md"), "USER_01", "utf8");
    writeFileSync(join(promptsDir, "system.md"), "SYS", "utf8");
    writeFileSync(join(promptsDir, "soul.md"), "SOUL", "utf8");

    const cfg = createDefaultHatoConfig();
    cfg.paths.sqlite = sqlitePath;
    cfg.paths.prompts_dir = promptsDir;
    cfg.prompts = {
      order: ["block:01-user.md", "system", "soul"],
      disabled: ["block:02-extra.md"],
    };
    writeHatoConfig(hatoTomlPath, cfg, { backup: false });
    writeFileSync(
      modelsTomlPath,
      `
[slots]
persona = "faux/m1"
router = "faux/m1"
curator = "faux/m1"
worker = "faux/m1"
hindsight_llm = "faux/m1"
[providers.faux]
api = "openai-completions"
base_url = "https://example.invalid/v1"
api_key_env = "FAUX_KEY"
[[providers.faux.models]]
id = "m1"
name = "M1"
`,
      "utf8",
    );

    const dbHandle = openDatabase(sqlitePath);
    const repo = new HatoRepository(dbHandle.db);
    const registry = new ModelRegistry(modelsTomlPath);
    let activeCfg = loadHatoConfig(hatoTomlPath);

    const deps: SelfConfigDeps = {
      hatoConfigPath: hatoTomlPath,
      getHatoConfig: () => activeCfg,
      getModelRegistry: () => registry,
      repo,
      onReloadRuntime: async () => {
        activeCfg = loadHatoConfig(hatoTomlPath);
      },
    };

    try {
      const upRes = await runSelfConfigAction(deps, {
        action: "upsert_prompt_block",
        block_name: "02-extra.md",
        content: "EXTRA_BLOCK",
      });
      expect(upRes.ok).toBe(true);
      expect(activeCfg.prompts?.order).toEqual([
        "block:01-user.md",
        "system",
        "soul",
        "block:02-extra.md",
      ]);

      const delRes = await runSelfConfigAction(deps, {
        action: "delete_prompt_block",
        block_name: "02-extra",
      });
      expect(delRes.ok).toBe(true);
      expect(activeCfg.prompts?.order).toEqual(["block:01-user.md", "system", "soul"]);
      expect(activeCfg.prompts?.disabled).toBeUndefined();
    } finally {
      dbHandle.close();
    }
  });

  test("P2-3: MemoryCurator defers immediate batch extraction after /stop interruption or user denial", async () => {
    const dir = makeTempDir("hato-p23-");
    const sqlitePath = join(dir, "hato.db");
    const modelsTomlPath = join(dir, "models.toml");
    const dbHandle = openDatabase(sqlitePath);
    const repo = new HatoRepository(dbHandle.db);

    const faux = fauxProvider({
      api: "hato-faux-api",
      provider: "faux-provider",
      models: [{ id: "faux-curator-1", name: "Faux Curator" }],
      tokensPerSecond: 10000,
    });
    writeFileSync(
      modelsTomlPath,
      `
[slots]
persona = "faux-provider/faux-curator-1"
router = "faux-provider/faux-curator-1"
curator = "faux-provider/faux-curator-1"
worker = "faux-provider/faux-curator-1"
hindsight_llm = "faux-provider/faux-curator-1"
[providers]
`,
      "utf8",
    );
    const registry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
    const cfg = createDefaultHatoConfig();
    cfg.paths.sqlite = sqlitePath;
    cfg.memory.curator = {
      enabled: true,
      idle_retain_after_minutes: 10,
      batch_message_threshold: 2,
      max_batch_messages: 10,
    };

    let retainCalls = 0;
    const fakeStore: MemoryStore = {
      providerName: "fake",
      endpointKey: "fake://local",
      isConfigured: () => true,
      resolveVaultId: async () => "v1",
      retain: async () => {
        retainCalls += 1;
        return { ok: true, status: "synced", externalMemoryId: `ext_${retainCalls}`, vaultId: "v1" };
      },
      recall: async () => ({ ok: true, bank: "persona", items: [], degraded: false }),
      erase: async () => ({
        ok: true,
        erased: [],
        alreadyErased: [],
        missing: [],
        unmapped: [],
        derivedCleanupFailed: false,
      }),
    };

    const now = 1_800_000_000_000;
    const curator = new MemoryCurator(
      cfg,
      registry,
      new ScopedProxyRouter([]),
      repo,
      fakeStore,
      undefined,
      undefined,
      { volatileCooldownMs: 60_000, nowFn: () => now },
    );

    try {
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "其实把文本信息发给我就好了",
        createdAt: now - 5_000,
      });
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "不是不是吧，搞错了",
        createdAt: now - 1_000,
      });

      // Triggering recordInteraction right after a denial/interruption MUST defer instead of extracting immediately
      curator.recordInterruption("owner", now);
      curator.recordInteraction("owner");
      await Bun.sleep(60);
      expect(retainCalls).toBe(0);

      // Even without explicit recordInterruption, recent denial phrasing in pending tail defers immediate extraction
      const curator2 = new MemoryCurator(
        cfg,
        registry,
        new ScopedProxyRouter([]),
        repo,
        fakeStore,
        undefined,
        undefined,
        { volatileCooldownMs: 60_000, nowFn: () => now },
      );
      try {
        curator2.recordInteraction("owner");
        await Bun.sleep(60);
        expect(retainCalls).toBe(0);
      } finally {
        await curator2.dispose();
      }
    } finally {
      await curator.dispose();
      dbHandle.close();
    }
  });
});

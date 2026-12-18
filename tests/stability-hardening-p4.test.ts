import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { ActorLock } from "../src/bus/actor-bus.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { NeutralRouter } from "../src/dispatch/router.js";
import { CompactionManager } from "../src/memory/compaction.js";
import { parseCuratorExtractionJson } from "../src/memory/curator.js";
import { shouldAutoRecall } from "../src/memory/store.js";
import { PersonaAcpSession } from "../src/persona/agy/acp-session.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import {
  clearReasoningFallbackCache,
  rememberReasoningFallback,
  resolveCachedReasoningFallback,
  streamSimpleWithRetry,
} from "../src/utils/llm-retry.js";

test("P4: searchPastSessions({ sessionId }) without query returns latest limit messages in chronological order", () => {
  const handle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handle.db);
    for (let i = 1; i <= 10; i++) {
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "tg",
        role: i % 2 === 1 ? "user" : "assistant",
        content: `message-${i}`,
        createdAt: i * 1000,
      });
    }
    const reset = repo.resetWorkingContext("owner", 15_000, {
      summaryOverride: "强制保存的归纳摘要",
    });
    assert.ok(reset.archivedSessionId);
    assert.equal(reset.hadSummary, true);
    const archived = repo.getChatSession(reset.archivedSessionId!);
    assert.equal(archived?.summaryText, "强制保存的归纳摘要");

    const tail = repo.searchPastSessions("owner", {
      sessionId: reset.archivedSessionId!,
      limit: 3,
    });
    assert.deepEqual(
      tail.matches.map((m) => m.content),
      ["message-8", "message-9", "message-10"],
    );

    const querySearch = repo.searchPastSessions("owner", {
      sessionId: reset.archivedSessionId!,
      query: "message-",
      limit: 2,
    });
    assert.deepEqual(
      querySearch.matches.map((m) => m.content),
      ["message-1", "message-2"],
    );
  } finally {
    handle.close();
  }
});

test("P4: CompactionManager defers silent idle clear during active tickets and clears when idle", async () => {
  const handle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handle.db);
    const lock = new ActorLock();
    repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "tg",
      role: "user",
      content: "等后台任务跑完再清",
      createdAt: Date.now() - 120_000,
    });
    repo.getWorkingMemory("owner");

    let activeTicket = true;
    let cleared = 0;
    const manager = new CompactionManager(
      {
        hotMessagesHighWatermark: 60,
        hotMessagesKeepAfterCompact: 10,
        minMessagesToCompact: 10,
        preCompactAfterMinutes: 30,
        idleCommitAfterMinutes: 1,
        clearMode: "idle",
        activeTicketDeferMs: 50,
      },
      repo,
      lock,
      {
        async summarizeBlock() {
          return "";
        },
        hasActiveTickets: () => activeTicket,
        clearHotZoneAndArchive: async (uid) => {
          cleared += 1;
          const res = repo.resetWorkingContext(uid, Date.now(), { summaryOverride: "fallback" });
          return res.clearedHotMessages > 0 || res.hadSummary;
        },
      },
    );

    const firstAttempt = await manager.runSilentIdleClear("owner");
    assert.equal(firstAttempt, false);
    assert.equal(cleared, 0);

    // Wait past activeTicketDeferMs; activeTicket flips to false and deferred timer executes
    activeTicket = false;
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(cleared, 1);

    manager.dispose();
  } finally {
    handle.close();
  }
});

test("P4: PersonaAcpSession.resetSession() respawns child process on next ensureSession()", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "hato-p4-agy-respawn-"));
  const pidLog = join(tempRoot, "pids.log");
  const mockAcp = join(tempRoot, "mock-acp.ts");

  writeFileSync(
    mockAcp,
    `
import { appendFileSync } from "node:fs";
import * as readline from "node:readline";
appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n", "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } }) + "\\n");
  } else if (msg.method === "session/new") {
    seq += 1;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-" + process.pid + "-" + seq } }) + "\\n");
  }
});
`,
    "utf8",
  );

  const session = new PersonaAcpSession({
    command: process.execPath,
    extraArgs: [mockAcp],
    acpArgs: [],
    appDataDir: "antigravity-test",
    workspaceDir: tempRoot,
    model: "test-model",
    allowBuiltinTools: false,
    allowedReadonlyPaths: [],
  });

  try {
    const s1 = await session.ensureSession([]);
    assert.ok(s1.startsWith("sess-"));

    // Calling resetSession marks respawn required; next ensureSession replaces the PID
    session.resetSession();
    const s2 = await session.ensureSession([]);
    assert.ok(s2.startsWith("sess-"));
    assert.notEqual(s1, s2);

    const pids = readFileSync(pidLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.equal(pids.length, 2);
    assert.notEqual(pids[0], pids[1]);
  } finally {
    await session.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("P4: parseCuratorExtractionJson repairs unescaped inner quotes, trailing commas, and raw newlines", () => {
  const broken = `{
  "persona": [
    {"fact": "用户说 "这个脚本很稳", 然后笑了", "occurred_at": "2026-12-18"},
    {"fact": "第一行
第二行",},
  ],
  "tech": [
    {"fact": "设置 "timeout" 为 1800000ms",}
  ],
  "open_loops": [],
}`;

  const parsed = parseCuratorExtractionJson(broken);
  assert.equal(parsed.persona.length, 2);
  assert.equal(parsed.persona[0]?.fact, '用户说 "这个脚本很稳", 然后笑了');
  assert.equal(parsed.persona[0]?.occurredAt, "2026-12-18");
  assert.equal(parsed.persona[1]?.fact, "第一行\n第二行");
  assert.equal(parsed.tech.length, 1);
  assert.equal(parsed.tech[0]?.fact, '设置 "timeout" 为 1800000ms');
});

test("P4: process-wide reasoning fallback cache avoids repeat 400 calls and resets on clearReasoningFallbackCache()", async () => {
  clearReasoningFallbackCache();
  const model = {
    api: "openai-completions" as const,
    provider: "relay",
    id: "deepseek-v4.1-flash",
    baseUrl: "https://relay.example/v1",
  };

  assert.equal(resolveCachedReasoningFallback(model, "medium"), "medium");

  let callCount = 0;
  let capturedLevel: string | undefined;
  const runCall = async () => {
    const requested = "medium" as const;
    let effective = resolveCachedReasoningFallback(model, requested);
    const stream = streamSimpleWithRetry(
      () => {
        callCount += 1;
        const inner = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (effective === "medium") {
            const errMsg: AssistantMessage = {
              role: "assistant",
              content: [],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "error",
              errorMessage:
                '400 Bad Request: reasoning_effort "medium" is not supported; supported values: ["low", "high"]',
              timestamp: Date.now(),
            };
            inner.push({ type: "error", reason: "error", error: errMsg });
            inner.end(errMsg);
          } else {
            capturedLevel = effective;
            const ok = fauxAssistantMessage("ok", { stopReason: "stop" });
            inner.push({ type: "done", reason: "stop", message: ok });
            inner.end(ok);
          }
        });
        return inner;
      },
      {
        model,
        slot: "TEST",
        onReasoningFallback: (fallbackLevel) => {
          if (fallbackLevel === effective) return false;
          effective = fallbackLevel;
          rememberReasoningFallback(model, requested, fallbackLevel);
          return true;
        },
      },
    );
    for await (const _ev of stream) {
      // drain
    }
    return stream.result();
  };

  await runCall();
  assert.equal(callCount, 2);
  assert.equal(capturedLevel, "low");
  assert.equal(resolveCachedReasoningFallback(model, "medium"), "low");

  // Subsequent call uses cached fallback ("low") directly on attempt 1 (only 1 call added!)
  await runCall();
  assert.equal(callCount, 3);

  clearReasoningFallbackCache();
  assert.equal(resolveCachedReasoningFallback(model, "medium"), "medium");
});

test("P4: NeutralRouter skips Router LLM in always_default mode when no worker skills/MCP are configured", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "hato-p4-router-"));
  const modelsPath = join(tempRoot, "models.toml");
  const handle = openDatabase(":memory:");
  try {
    let llmCalls = 0;
    const faux = fauxProvider({
      api: "hato-router-fastpath-api",
      provider: "faux-router",
      models: [{ id: "m1", name: "M1" }],
    });
    faux.setResponses([
      () => {
        llmCalls += 1;
        return fauxAssistantMessage('{"decision":"needs_input","question":"should not call"}');
      },
    ]);
    writeFileSync(
      modelsPath,
      [
        "[slots]",
        'persona = "faux-router/m1"',
        'router = "faux-router/m1"',
        'curator = "faux-router/m1"',
        'worker = "faux-router/m1"',
        'hindsight_llm = "faux-router/m1"',
        "[providers]",
      ].join("\n"),
      "utf8",
    );

    const cfg = createDefaultHatoConfig();
    cfg.paths.skills_dir = join(tempRoot, "empty-skills");
    cfg.worker.routing_mode = "always_default";
    cfg.worker.default_backend = "antigravity-cli";
    cfg.worker.execution_mode = "vm_unrestricted";

    const repo = new HatoRepository(handle.db);
    repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "tg",
      role: "user",
      content: "帮我下载这个论文并生成中文摘要 PDF",
      createdAt: Date.now(),
    });

    const router = new NeutralRouter({
      getHatoConfig: () => cfg,
      getMcpConfig: () => ({ servers: {} }),
      modelRegistry: new ModelRegistry(modelsPath, { extraProviders: [faux.provider] }),
      proxyRouter: new ScopedProxyRouter([]),
      repo,
    });

    const decision = await router.routeDelegation({
      canonicalUserId: "owner",
      hint: "下载论文并生成摘要 PDF",
    });

    assert.equal(llmCalls, 0);
    assert.equal(decision.decision, "ticket");
    if (decision.decision === "ticket") {
      assert.equal(decision.backend, "antigravity-cli");
    }
  } finally {
    handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("P4: shouldAutoRecall skips short status-check and pronoun-only follow-ups while keeping substantive queries", () => {
  for (const filler of [
    "什么情况了",
    "跑完了嘛？",
    "搞完了嘛",
    "怎么样了",
    "好了吗",
    "下好了吗",
    "进展呢",
    "完成了吗",
    "那这个新的呢",
    "那个呢",
    "继续",
    "看看进度",
  ]) {
    assert.equal(shouldAutoRecall(filler, 2), false, `expected "${filler}" to skip recall`);
  }

  for (const query of [
    "之前那个 PDF 翻译脚本怎么样了",
    "我上次说的显卡型号是什么",
    "帮我找一下上周备份的麦当劳脚本位置",
  ]) {
    assert.equal(shouldAutoRecall(query, 2), true, `expected "${query}" to trigger recall`);
  }
});

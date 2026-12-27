import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { ModelRegistry } from "../src/config/models.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { chatSessions, workingMemoryBlocks } from "../src/db/schema.js";
import type { MemoryRecallItem, MemoryStore } from "../src/memory/store.js";
import type { AcpPromptBlock, AcpPromptOutcome, PersonaAcpSession } from "../src/persona/agy/acp-session.js";
import { AgyExternalContextSyncer } from "../src/persona/agy/external-context-syncer.js";
import type { HatoToolsHttpMcpServer } from "../src/persona/agy/mcp-server.js";
import {
  narrateAgyBackgroundEvent,
  type AgyComplianceFailureInfo,
  type AgyNarratorDeps,
} from "../src/persona/agy/narrator.js";
import { narratePersonaBackgroundEvent, type BackgroundNarratorDeps } from "../src/persona/background-narrator.js";
import { buildRecentSessionsContextBlock } from "../src/persona/context.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

function withTempRepo(
  fn: (ctx: { repo: HatoRepository; db: ReturnType<typeof openDatabase>["db"] }) => Promise<void> | void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "hato-care-ctx-"));
  const handle = openDatabase(join(dir, "test.db"));
  const repo = new HatoRepository(handle.db);
  repo.ensureOwner({
    canonicalUserId: "u1",
    timezone: "Asia/Shanghai",
    proactiveChannel: "tg",
  });
  return Promise.resolve(fn({ repo, db: handle.db })).finally(() => {
    try {
      handle.sqlite.close();
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });
}

function insertSession(
  db: ReturnType<typeof openDatabase>["db"],
  row: {
    id: string;
    canonicalUserId?: string;
    title: string;
    summaryText: string;
    startedAt: number;
    endedAt: number;
  },
): void {
  db.insert(chatSessions)
    .values({
      id: row.id,
      canonicalUserId: row.canonicalUserId ?? "u1",
      title: row.title,
      summaryText: row.summaryText,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      messageCount: 4,
      traceCount: 2,
      createdAt: row.endedAt,
    })
    .run();
}

function createRecallConfig() {
  const cfg = createDefaultHatoConfig();
  cfg.owner.timezone = "Asia/Shanghai";
  cfg.memory.recall = {
    mode: "hybrid",
    max_results: 6,
    min_query_chars: 2,
  };
  return cfg;
}

function createMockMemoryStore(items: MemoryRecallItem[]) {
  const recallCalls: Array<{ canonicalUserId: string; query: string }> = [];
  const store = {
    providerName: "mock",
    isConfigured: () => true,
    recall: async (canonicalUserId: string, params: { query: string }) => {
      recallCalls.push({ canonicalUserId, query: params.query });
      return {
        ok: true,
        bank: "persona" as const,
        items,
        degraded: false,
      };
    },
  } as unknown as MemoryStore;
  return { store, recallCalls };
}

function createMockAgyDeps(params: {
  repo: HatoRepository;
  memoryStore: MemoryStore | null;
  prompts: string[];
  outcomeQueue?: Array<Partial<AcpPromptOutcome>>;
  suppressAutoReply?: boolean;
}) {
  let sessionId: string | null = null;
  let closeCalls = 0;
  let complianceSuccessCalls = 0;
  const complianceFailureCalls: AgyComplianceFailureInfo[] = [];
  let currentTurnSink: {
    onReply?: (text: string) => unknown;
    onNoReply?: () => void;
  } | null = null;
  const sessionInjectedMemoryIds = new Set<string>();
  const sessionInjectedSessionIds = new Set<string>();
  const externalContextSyncer = new AgyExternalContextSyncer();
  const hatoConfig = createRecallConfig();

  const acpSession = {
    get sessionId() {
      return sessionId;
    },
    ensureSession: async () => {
      if (!sessionId) {
        sessionId = "sess_agy_1";
      }
    },
    close: async () => {
      sessionId = null;
      closeCalls += 1;
    },
    sendPrompt: async (blocks: AcpPromptBlock[]) => {
      const text = blocks
        .filter((b): b is Extract<AcpPromptBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      params.prompts.push(text);
      const next = params.outcomeQueue?.shift();
      const outcome: AcpPromptOutcome = {
        seq: params.prompts.length,
        stopReason: next?.stopReason ?? "end_turn",
        rawText: next?.rawText ?? "",
        usage: next?.usage ?? {
          inputTokens: 100,
          outputTokens: 20,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 120,
          costTotal: 0,
        },
        supersededBySteer: false,
        timedOut: next?.timedOut ?? false,
        deniedBuiltinTools: next?.deniedBuiltinTools ?? [],
        error: next?.error,
      };
      if (
        !params.suppressAutoReply &&
        !outcome.timedOut &&
        !outcome.error &&
        outcome.stopReason !== "cancelled"
      ) {
        currentTurnSink?.onReply?.("好呀，脖子好点了吗？");
      }
      return outcome;
    },
  } as unknown as PersonaAcpSession;

  const mcpServer = {
    getAcpMcpServerSpec: () => ({ name: "hato_tools", url: "http://127.0.0.1:0/mcp" }),
    setTurnSink: (sink: typeof currentTurnSink) => {
      currentTurnSink = sink;
    },
  } as unknown as HatoToolsHttpMcpServer;

  const deps: AgyNarratorDeps = {
    repo: params.repo,
    browserRuntime: { setPhotoSender: () => {} } as unknown as AgyNarratorDeps["browserRuntime"],
    getHatoConfig: () => hatoConfig,
    getMemoryStore: () => params.memoryStore,
    getEffectiveTimezone: () => "Asia/Shanghai",
    sessionInjectedMemoryIds,
    sessionInjectedSessionIds,
    mcpServer,
    acpSession,
    externalContextSyncer,
    getLiveTraceTracker: () => null,
    setActiveTurnOriginChannel: () => {},
    setActivePhotoSender: () => {},
    setActiveNarrationToolCalls: () => {},
    resetTurnCounters: () => {},
    collectExternalContextBlock: () => null,
    splitAgyReplyText: (text) => (text.trim() ? [text.trim()] : []),
    flushPendingToolSyncIfIdle: () => {},
    onComplianceSuccess: () => {
      complianceSuccessCalls += 1;
    },
    onComplianceFailure: (info) => {
      complianceFailureCalls.push(info);
    },
  };

  return {
    deps,
    sessionInjectedMemoryIds,
    sessionInjectedSessionIds,
    getCloseCalls: () => closeCalls,
    getComplianceSuccessCalls: () => complianceSuccessCalls,
    getComplianceFailureCalls: () => complianceFailureCalls,
    resetSession: () => {
      sessionId = null;
      sessionInjectedMemoryIds.clear();
      sessionInjectedSessionIds.clear();
    },
  };
}

function createMockBuiltinDeps(params: {
  repo: HatoRepository;
  memoryStore: MemoryStore | null;
  prompts: string[];
}) {
  const messages: AgentMessage[] = [];
  const sessionInjectedMemoryIds = new Set<string>();
  const sessionInjectedSessionIds = new Set<string>();
  const hatoConfig = createRecallConfig();

  const agent = {
    state: {
      model: undefined,
      thinkingLevel: undefined,
      tools: [],
      messages,
      errorMessage: undefined as string | undefined,
    },
    prompt: async (msg: { content: Array<{ type: string; text?: string }> }) => {
      const text = msg.content
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text!)
        .join("\n---\n");
      params.prompts.push(text);
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: "今天脖子好点没呀？" }],
        api: "openai-completions",
        provider: "mock",
        model: "mock-model",
        usage: {
          input: 120,
          output: 18,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 138,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      } as AgentMessage);
    },
  } as unknown as Agent;

  const modelRegistry = {
    resolveSlot: () => ({
      providerSlug: "mock",
      model: { id: "mock-model", api: "openai-completions" },
    }),
    resolveSlotThinkingLevel: () => "off",
  } as unknown as ModelRegistry;

  const deps: BackgroundNarratorDeps = {
    agent,
    modelRegistry,
    repo: params.repo,
    getHatoConfig: () => hatoConfig,
    getMemoryStore: () => params.memoryStore,
    getEffectiveTimezone: () => "Asia/Shanghai",
    sessionInjectedMemoryIds,
    sessionInjectedSessionIds,
    getAllTools: () => [],
    getLiveTraceTracker: () => null,
    setActiveTurnOriginChannel: () => {},
    setActivePhotoSender: () => {},
    setActiveTurnTailPinnedOnMessage: () => {},
    setLastTimeCardSnapshot: () => {},
    getActiveTurnEphemeralTail: () => null,
    setActiveTurnEphemeralTail: () => {},
    setLastCompletedEphemeralTail: () => {},
    clearActiveCallTiming: () => {},
    clearTurnDispatchedTicketIds: () => {},
    clearTurnPendingExecutedEvents: () => {},
    resetTurnCounters: () => {},
    syncTranscriptIfDrifted: () => {},
    subscribeTurnTelemetry: () => ({
      unsubscribe: () => {},
      getTiming: () => ({ turnFirstDeltaPerf: null, totalDecodeMs: 0 }),
    }),
    isPendingTranscriptRefresh: () => false,
    isPendingToolSync: () => false,
    clearPendingToolSync: () => {},
    syncTools: () => {},
    refreshTranscriptFromDb: () => {},
    pruneTurnPayloadBloat: () => {},
    flushTurnPendingExecutedEvents: () => {},
  };

  return { deps, sessionInjectedMemoryIds, sessionInjectedSessionIds };
}

describe("proactive-care context pre-injection", () => {
  test("buildRecentSessionsContextBlock filters, orders chronologically, formats timezone, truncates, and respects excludeSessionIds", async () => {
    await withTempRepo(({ repo, db }) => {
      const nowMs = Date.parse("2026-12-23T06:00:00.000Z"); // 14:00 Asia/Shanghai
      expect(
        buildRecentSessionsContextBlock({
          repo,
          canonicalUserId: "u1",
          nowMs,
          timezone: "Asia/Shanghai",
        }),
      ).toBeNull();

      insertSession(db, {
        id: "s_old",
        title: "很久以前",
        summaryText: "超过 36 小时的记录",
        startedAt: nowMs - 40 * 3_600_000,
        endedAt: nowMs - 38 * 3_600_000,
      });
      insertSession(db, {
        id: "s_blank",
        title: "空摘要",
        summaryText: "   ",
        startedAt: nowMs - 5 * 3_600_000,
        endedAt: nowMs - 4 * 3_600_000,
      });
      insertSession(db, {
        id: "s_earlier",
        title: "昨晚睡觉",
        summaryText: "昨晚脖子疼后睡下，约定早上看恢复情况。",
        startedAt: nowMs - 16 * 3_600_000,
        endedAt: Date.parse("2026-12-22T14:30:00.000Z"), // 12-22 22:30 Asia/Shanghai
      });
      insertSession(db, {
        id: "s_mid",
        title: "凌晨聊了会儿",
        summaryText: "中间有一条普通对话。",
        startedAt: nowMs - 10 * 3_600_000,
        endedAt: Date.parse("2026-12-22T20:00:00.000Z"), // 12-23 04:00 Asia/Shanghai
      });
      insertSession(db, {
        id: "s_latest",
        title: "早上反馈",
        summaryText: `醒来更疼了。${"长".repeat(120)}`,
        startedAt: nowMs - 4 * 3_600_000,
        endedAt: Date.parse("2026-12-23T02:15:00.000Z"), // 12-23 10:15 Asia/Shanghai
      });

      const block = buildRecentSessionsContextBlock({
        repo,
        canonicalUserId: "u1",
        nowMs,
        timezone: "Asia/Shanghai",
        maxCharsPerSummary: 80,
      });
      expect(block).not.toBeNull();
      expect(block!.sessionIds).toEqual(["s_mid", "s_latest"]);
      expect(block!.text).toContain("<recent_sessions>");
      expect(block!.text).toContain("[12-23 04:00] (凌晨聊了会儿)");
      expect(block!.text).toContain("[12-23 10:15] (早上反馈)");
      expect(block!.text).toContain("…");
      expect(block!.text.indexOf("凌晨聊了会儿")).toBeLessThan(
        block!.text.indexOf("早上反馈"),
      );
      expect(block!.text).not.toContain("很久以前");
      expect(block!.text).not.toContain("空摘要");

      const excluded = buildRecentSessionsContextBlock({
        repo,
        canonicalUserId: "u1",
        nowMs,
        timezone: "Asia/Shanghai",
        excludeSessionIds: new Set(["s_latest", "s_mid"]),
      });
      expect(excluded).not.toBeNull();
      expect(excluded!.sessionIds).toEqual(["s_earlier"]);
      expect(excluded!.text).toContain("[12-22 22:30] (昨晚睡觉)");
    });
  });

  test("narrateAgyBackgroundEvent pre-injects summary, recent sessions, and recalled memory on cold sessions, deduplicates when warm, re-injects after reset, and rolls back on timeout", async () => {
    await withTempRepo(async ({ repo, db }) => {
      const nowMs = Date.now();
      db.insert(workingMemoryBlocks)
        .values({
          canonicalUserId: "u1",
          summaryText: "工作记忆摘要：用户昨晚落枕。",
          compactedUntilTs: nowMs - 7_200_000,
          updatedAt: nowMs - 7_200_000,
        })
        .onConflictDoUpdate({
          target: workingMemoryBlocks.canonicalUserId,
          set: { summaryText: "工作记忆摘要：用户昨晚落枕。", updatedAt: nowMs - 7_200_000 },
        })
        .run();
      insertSession(db, {
        id: "s_morning",
        title: "早上反馈",
        summaryText: "用户早上说脖子更疼了。",
        startedAt: nowMs - 3_600_000,
        endedAt: nowMs - 1_800_000,
      });

      const memory = createMockMemoryStore([
        { id: "m1", bank: "persona", content: "用户容易落枕，怕冷风直吹。" },
      ]);
      const prompts: string[] = [];
      const mock = createMockAgyDeps({
        repo,
        memoryStore: memory.store,
        prompts,
        outcomeQueue: [
          { timedOut: true }, // 1st call fails -> rollback
          { stopReason: "end_turn" }, // 2nd call succeeds -> marks injected
          { stopReason: "end_turn" }, // 3rd call warm -> deduped
          { stopReason: "end_turn" }, // 4th call after reset -> re-injected
        ],
      });

      // 1. Cold session timeout -> injects all blocks, rolls back memory & doesn't mark session
      const first = await narrateAgyBackgroundEvent(mock.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[主动关怀 ol_1] 关心脖子恢复情况",
        promptInstruction: "主动关怀提示",
        fallbackToSummary: false,
        persistEvent: false,
        autoRecallQuery: "关心脖子恢复情况",
        includeRecentSessions: true,
      });
      expect(first).toEqual([]);
      expect(mock.getCloseCalls()).toBe(1);
      expect(prompts[0]).toContain("<compaction_summary>");
      expect(prompts[0]).toContain("工作记忆摘要：用户昨晚落枕。");
      expect(prompts[0]).toContain("<recent_sessions>");
      expect(prompts[0]).toContain("用户早上说脖子更疼了。");
      expect(prompts[0]).toContain("<recalled_memory>");
      expect(prompts[0]).toContain("用户容易落枕，怕冷风直吹。");
      expect(mock.sessionInjectedMemoryIds.size).toBe(0);
      expect(mock.sessionInjectedSessionIds.size).toBe(0);

      // 2. Retry succeeds -> still receives context, records recalledIds in turn_traces, marks dedupe sets
      const second = await narrateAgyBackgroundEvent(mock.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[主动关怀 ol_1] 关心脖子恢复情况",
        promptInstruction: "主动关怀提示",
        fallbackToSummary: false,
        persistEvent: false,
        autoRecallQuery: "关心脖子恢复情况",
        includeRecentSessions: true,
      });
      expect(second).toEqual(["好呀，脖子好点了吗？"]);
      expect(prompts[1]).toContain("<recent_sessions>");
      expect(prompts[1]).toContain("<recalled_memory>");
      expect(mock.sessionInjectedMemoryIds.has("persona:m1")).toBe(true);
      expect(mock.sessionInjectedSessionIds.has("s_morning")).toBe(true);
      const traces = repo.listTurnTraces({ canonicalUserId: "u1", limit: 5 });
      expect(JSON.parse(traces[0]!.recalledIdsJson)).toEqual(["persona:m1"]);

      // 3. Same warm session -> skips compaction_summary, recent_sessions, and recalled_memory
      await narrateAgyBackgroundEvent(mock.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[主动关怀 ol_2] 再关心一次",
        promptInstruction: "主动关怀提示2",
        fallbackToSummary: false,
        persistEvent: false,
        autoRecallQuery: "关心脖子恢复情况",
        includeRecentSessions: true,
      });
      expect(prompts[2]).not.toContain("<compaction_summary>");
      expect(prompts[2]).not.toContain("<recent_sessions>");
      expect(prompts[2]).not.toContain("<recalled_memory>");

      // 4. After resetSession -> cold again, injects recent_sessions & recalled_memory again
      mock.resetSession();
      await narrateAgyBackgroundEvent(mock.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[主动关怀 ol_3] 再次提醒",
        promptInstruction: "主动关怀提示3",
        fallbackToSummary: false,
        persistEvent: false,
        autoRecallQuery: "关心脖子恢复情况",
        includeRecentSessions: true,
      });
      expect(prompts[3]).toContain("<compaction_summary>");
      expect(prompts[3]).toContain("<recent_sessions>");
      expect(prompts[3]).toContain("<recalled_memory>");

      // 5. Regular narration without opt-in flags does not recall memory or inject recent_sessions
      const callsBefore = memory.recallCalls.length;
      await narrateAgyBackgroundEvent(mock.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[工单完成 t_1]",
        promptInstruction: "播报工单结果",
        fallbackToSummary: false,
        persistEvent: false,
      });
      expect(memory.recallCalls.length).toBe(callsBefore);
      expect(prompts[4]).not.toContain("<recent_sessions>");
      expect(prompts[4]).not.toContain("<recalled_memory>");
    });
  });

  test("narratePersonaBackgroundEvent pre-injects recent sessions and recalled memory when opted in, deduplicates on repeat, and skips otherwise", async () => {
    await withTempRepo(async ({ repo, db }) => {
      const nowMs = Date.now();
      insertSession(db, {
        id: "s_builtin",
        title: "昨晚聊天",
        summaryText: "用户昨晚说肩膀和脖子酸痛。",
        startedAt: nowMs - 3_600_000,
        endedAt: nowMs - 1_200_000,
      });
      const memory = createMockMemoryStore([
        { id: "m2", bank: "persona", content: "用户偏好简短温柔的安慰。" },
      ]);
      const prompts: string[] = [];
      const mock = createMockBuiltinDeps({ repo, memoryStore: memory.store, prompts });

      await narratePersonaBackgroundEvent(mock.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[主动关怀 ol_10] 关心肩颈",
        promptInstruction: "主动关怀内置",
        fallbackToSummary: false,
        persistEvent: false,
        autoRecallQuery: "关心肩颈",
        includeRecentSessions: true,
      });
      expect(prompts[0]).toContain("<recent_sessions>");
      expect(prompts[0]).toContain("用户昨晚说肩膀和脖子酸痛。");
      expect(prompts[0]).toContain("<recalled_memories>");
      expect(prompts[0]).toContain("用户偏好简短温柔的安慰。");
      const traces = repo.listTurnTraces({ canonicalUserId: "u1", limit: 5 });
      expect(JSON.parse(traces[0]!.recalledIdsJson)).toEqual(["persona:m2"]);

      // Second call in same session deduplicates both
      await narratePersonaBackgroundEvent(mock.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[主动关怀 ol_11] 再次关心",
        promptInstruction: "主动关怀内置2",
        fallbackToSummary: false,
        persistEvent: false,
        autoRecallQuery: "关心肩颈",
        includeRecentSessions: true,
      });
      expect(prompts[1]).not.toContain("<recent_sessions>");
      expect(prompts[1]).not.toContain("<recalled_memories>");

      // Regular narration without flags skips recall and recent_sessions
      const callsBefore = memory.recallCalls.length;
      await narratePersonaBackgroundEvent(mock.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[工单完成 t_2]",
        promptInstruction: "播报工单",
        fallbackToSummary: false,
        persistEvent: false,
      });
      expect(memory.recallCalls.length).toBe(callsBefore);
      expect(prompts[2]).not.toContain("<recent_sessions>");
      expect(prompts[2]).not.toContain("<recalled_memories>");
    });
  });

  test("narrateAgyBackgroundEvent closes ACP session on nudge timeout and reports compliance outcomes", async () => {
    await withTempRepo(async ({ repo }) => {
      // 1. Nudge timeout closes ACP session and reports compliance failure
      const prompts1: string[] = [];
      const mockTimeout = createMockAgyDeps({
        repo,
        memoryStore: null,
        prompts: prompts1,
        suppressAutoReply: true,
        outcomeQueue: [
          { stopReason: "end_turn" }, // initial turn drops reply/no_reply -> triggers nudge
          { timedOut: true }, // nudge times out
        ],
      });
      const out1 = await narrateAgyBackgroundEvent(mockTimeout.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[主动关怀 ol_timeout] 超时测试",
        promptInstruction: "主动关怀超时",
        fallbackToSummary: false,
        persistEvent: false,
      });
      expect(out1).toEqual([]);
      expect(mockTimeout.getCloseCalls()).toBe(1);
      expect(mockTimeout.getComplianceFailureCalls()).toEqual([
        { source: "narration", toolCallCount: 0, deniedBuiltinCount: 0 },
      ]);
      expect(mockTimeout.getComplianceSuccessCalls()).toBe(0);

      // 2. Both initial turn and nudge drop reply/no_reply -> reports compliance failure without closing
      const prompts2: string[] = [];
      const mockDrop = createMockAgyDeps({
        repo,
        memoryStore: null,
        prompts: prompts2,
        suppressAutoReply: true,
        outcomeQueue: [
          { stopReason: "end_turn" },
          { stopReason: "end_turn" },
        ],
      });
      const out2 = await narrateAgyBackgroundEvent(mockDrop.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[主动关怀 ol_drop] 漏发测试",
        promptInstruction: "主动关怀漏发",
        fallbackToSummary: false,
        persistEvent: false,
      });
      expect(out2).toEqual([]);
      expect(mockDrop.getCloseCalls()).toBe(0);
      expect(mockDrop.getComplianceFailureCalls()).toEqual([
        { source: "narration", toolCallCount: 0, deniedBuiltinCount: 0 },
      ]);
      expect(mockDrop.getComplianceSuccessCalls()).toBe(0);

      // 3. Normal reply reports compliance success
      const prompts3: string[] = [];
      const mockOk = createMockAgyDeps({
        repo,
        memoryStore: null,
        prompts: prompts3,
      });
      const out3 = await narrateAgyBackgroundEvent(mockOk.deps, {
        canonicalUserId: "u1",
        channel: "tg",
        eventSummary: "[主动关怀 ol_ok] 正常测试",
        promptInstruction: "主动关怀正常",
        fallbackToSummary: false,
        persistEvent: false,
      });
      expect(out3).toEqual(["好呀，脖子好点了吗？"]);
      expect(mockOk.getComplianceSuccessCalls()).toBe(1);
      expect(mockOk.getComplianceFailureCalls()).toEqual([]);
    });
  });
});

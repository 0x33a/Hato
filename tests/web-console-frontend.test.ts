import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { parsePromptBlockFilename } from "../src/contracts/console-api.js";
import {
  formatClock,
  formatTicketStatusLabel,
  mapStoredToUi,
} from "../web/src/lib/chat-panel-helpers.js";
import {
  buildTestDetailState,
  isTestOutcomeEmptyWarning,
  PROVIDER_DRAFT_STORAGE_KEY,
  readStoredProviderDraft,
  resolveInitialSelection,
  SELECTED_MODEL_STORAGE_KEY,
} from "../web/src/lib/models-config-helpers.js";
import {
  fetchLatestTicketSummaryWith,
  mergeTicketSummary,
  resolveConfirmToastMeta,
  resolveTicketAbortToast,
  type TicketSummary,
} from "../web/src/lib/ticket-toasts.js";
import {
  buildApiModelsConfig,
  generateUniqueModelId,
  normalizeSlotThinkingMap,
  parseHeadersJson,
  serializeComparableState,
  toUiProviders,
  type UiProviderConfig,
} from "../web/src/components/console/models/types.js";

describe("console-api shared contract", () => {
  it("parsePromptBlockFilename accepts valid names and normalizes .md suffix", () => {
    assert.deepEqual(parsePromptBlockFilename("01-tone"), {
      ok: true,
      filename: "01-tone.md",
    });
    assert.deepEqual(parsePromptBlockFilename("  02_rules.md  "), {
      ok: true,
      filename: "02_rules.md",
    });
  });

  it("parsePromptBlockFilename rejects traversal, separators, spaces, and empty names", () => {
    for (const bad of ["", "   ", ".md", "../secret", "a/b", "a\\b", "bad name", "-leading"]) {
      const res = parsePromptBlockFilename(bad);
      assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(bad)}`);
    }
  });
});

describe("ticket-toasts helpers", () => {
  const baseTicket: TicketSummary = {
    id: "t1",
    status: "running",
    backend: "builtin-pi",
    briefTitle: "Demo",
    originChannel: "web",
    progressNote: null,
    createdAt: 100,
    updatedAt: 200,
    revision: 1,
  };

  it("mergeTicketSummary enforces revision then updatedAt ordering", () => {
    const rev2 = { ...baseTicket, revision: 2, updatedAt: 150, status: "done" };
    assert.equal(mergeTicketSummary(baseTicket, rev2).status, "done");
    assert.equal(mergeTicketSummary(rev2, baseTicket).status, "done");

    const other = { ...baseTicket, id: "t2", status: "pending" };
    assert.equal(mergeTicketSummary(rev2, other).id, "t2");

    const noRevOld = { ...baseTicket, revision: undefined, updatedAt: 100, status: "pending" };
    const noRevNew = { ...baseTicket, revision: undefined, updatedAt: 250, status: "running" };
    assert.equal(mergeTicketSummary(noRevNew, noRevOld).status, "running");
  });

  it("fetchLatestTicketSummaryWith extracts matching ticket or returns null", async () => {
    const found = await fetchLatestTicketSummaryWith("t1", async () => ({
      tickets: [{ ...baseTicket, id: "t0" }, baseTicket],
    }));
    assert.equal(found?.id, "t1");
    const missing = await fetchLatestTicketSummaryWith("t99", async () => ({
      tickets: [baseTicket],
    }));
    assert.equal(missing, null);
  });

  it("resolveTicketAbortToast maps explicit outcomes and inferred messages", () => {
    assert.deepEqual(resolveTicketAbortToast({ outcome: "stopped", message: "" }), {
      title: "已中止后台任务",
      status: "info",
    });
    assert.deepEqual(resolveTicketAbortToast({ message: "进程退出尚未确认" }), {
      title: "工单已中止，进程退出待确认",
      status: "error",
    });
    assert.deepEqual(resolveTicketAbortToast({ message: "当前阶段不可取消" }), {
      title: "当前阶段无法中止",
      status: "error",
    });
    assert.deepEqual(resolveTicketAbortToast({ message: "未找到工单" }), {
      title: "工单已结束",
      status: "info",
    });
  });

  it("resolveConfirmToastMeta maps explicit outcomes and inferred messages", () => {
    assert.deepEqual(resolveConfirmToastMeta({ outcome: "approved", message: "" }, true), {
      title: "已确认执行",
      status: "info",
    });
    assert.deepEqual(resolveConfirmToastMeta({ message: "确认按钮已过期" }, true), {
      title: "确认按钮已过期",
      status: "error",
    });
    assert.deepEqual(resolveConfirmToastMeta({ message: "工单无需确认" }, false), {
      title: "工单状态已变更",
      status: "info",
    });
    assert.deepEqual(resolveConfirmToastMeta({ message: "执行失败" }, true), {
      title: "操作未生效",
      status: "error",
    });
  });
});

describe("chat-panel-helpers", () => {
  it("mapStoredToUi normalizes executed_event role, bubbles fallback, and image mapping", () => {
    const out = mapStoredToUi(
      [
        {
          id: "m1",
          canonicalUserId: "owner",
          channel: "web",
          role: "executed_event",
          content: "dispatched",
          images: ["/api/chat/media?p=1"],
          createdAt: 1000,
        },
        {
          id: "m2",
          canonicalUserId: "owner",
          channel: "web",
          role: "assistant",
          content: "joined",
          bubbles: ["first", "second"],
          createdAt: 2000,
        },
      ],
      (url) => `${url}&mapped=1`,
    );
    assert.equal(out[0]?.role, "system");
    assert.deepEqual(out[0]?.bubbles, ["dispatched"]);
    assert.deepEqual(out[0]?.images, ["/api/chat/media?p=1&mapped=1"]);
    assert.equal(out[1]?.role, "assistant");
    assert.deepEqual(out[1]?.bubbles, ["first", "second"]);
    assert.equal(out[1]?.images, undefined);
  });

  it("formatTicketStatusLabel and formatClock handle known and edge values", () => {
    assert.equal(formatTicketStatusLabel("running"), "后台执行中");
    assert.equal(formatTicketStatusLabel("awaiting_confirm"), "等待确认执行");
    assert.equal(formatTicketStatusLabel("custom_state"), "custom_state");
    assert.equal(formatClock(0), "");
    assert.equal(formatClock(Number.NaN), "");
    assert.ok(formatClock(Date.UTC(2026, 0, 1, 12, 30)).length > 0);
  });
});

describe("models-config-helpers & pure transforms", () => {
  const sampleProviders: UiProviderConfig[] = toUiProviders({
    slots: {
      persona: "openai/gpt-4o-mini",
      router: "openai/gpt-4o-mini",
      curator: "openai/gpt-4o-mini",
      worker: "openai/gpt-4.1",
      hindsight_llm: "openai/gpt-4o-mini",
    },
    providers: {
      openai: {
        name: "OpenAI",
        api: "openai-completions",
        base_url: "https://api.openai.com/v1",
        api_key_env: "OPENAI_API_KEY",
        models: [
          { id: "gpt-4o-mini", name: "GPT-4o mini", reasoning: false, context_window: 128000, max_tokens: 4096 },
          { id: "gpt-4.1", name: "GPT-4.1", reasoning: true, context_window: 128000, max_tokens: 4096 },
        ],
      },
    },
  });

  it("resolveInitialSelection prefers hash, then storage, then first model", () => {
    const store = new Map<string, string>([
      [SELECTED_MODEL_STORAGE_KEY, "openai/gpt-4o-mini"],
    ]);
    const storage = { getItem: (k: string) => store.get(k) ?? null };

    assert.deepEqual(
      resolveInitialSelection(sampleProviders, {
        hash: "#models?model=openai%2Fgpt-4.1",
        storage,
      }),
      { providerUid: sampleProviders[0]!.uid, modelUid: sampleProviders[0]!.models[1]!.uid },
    );
    assert.deepEqual(
      resolveInitialSelection(sampleProviders, { hash: "#models", storage }),
      { providerUid: sampleProviders[0]!.uid, modelUid: sampleProviders[0]!.models[0]!.uid },
    );
    assert.deepEqual(
      resolveInitialSelection(sampleProviders, { hash: "", storage: { getItem: () => null } }),
      { providerUid: sampleProviders[0]!.uid, modelUid: sampleProviders[0]!.models[0]!.uid },
    );
    assert.deepEqual(
      resolveInitialSelection([], { hash: "", storage: { getItem: () => null } }),
      { providerUid: null, modelUid: null },
    );
  });

  it("isTestOutcomeEmptyWarning, buildTestDetailState, and readStoredProviderDraft work cleanly", () => {
    assert.equal(isTestOutcomeEmptyWarning({ ok: true, latencyMs: 10, replyPreview: "" }), true);
    assert.equal(
      isTestOutcomeEmptyWarning({ ok: true, latencyMs: 10, replyPreview: "(empty text response)" }),
      true,
    );
    assert.equal(isTestOutcomeEmptyWarning({ ok: true, latencyMs: 10, replyPreview: "pong" }), false);
    assert.equal(isTestOutcomeEmptyWarning({ ok: false, latencyMs: 10, error: "boom" }), false);

    const detail = buildTestDetailState(sampleProviders[0]!, sampleProviders[0]!.models[0]!, {
      ok: true,
      latencyMs: 123,
      replyPreview: "pong",
    });
    assert.equal(detail.target, "openai/gpt-4o-mini");
    assert.equal(detail.providerLabel, "OpenAI");
    assert.equal(detail.modelLabel, "GPT-4o mini");
    assert.equal(detail.latencyMs, 123);
    assert.equal(detail.isEmptyWarn, false);

    const validStorage = {
      getItem: (k: string) =>
        k === PROVIDER_DRAFT_STORAGE_KEY ? JSON.stringify({ name: "draft-p" }) : null,
    };
    assert.equal(readStoredProviderDraft(validStorage)?.name, "draft-p");
    assert.equal(readStoredProviderDraft({ getItem: () => "{bad json" }), null);
  });

  it("models/types.ts pure helpers round-trip and normalize configs cleanly", () => {
    assert.equal(
      generateUniqueModelId([{ id: "m" }, { id: "m-2" }], "m"),
      "m-3",
    );
    const parsedHeaders = parseHeadersJson('{"X-Test":"1"}');
    assert.equal(parsedHeaders.ok, true);
    if (parsedHeaders.ok) {
      assert.deepEqual(parsedHeaders.headers, { "X-Test": "1" });
    }
    assert.equal(parseHeadersJson("not-json").ok, false);

    const slots = {
      persona: "openai/gpt-4o-mini",
      router: "openai/gpt-4o-mini",
      curator: "openai/gpt-4o-mini",
      worker: "openai/gpt-4.1",
      hindsight_llm: "openai/gpt-4o-mini",
    };
    const normalizedThinking = normalizeSlotThinkingMap({ persona: "high", worker: undefined });
    assert.deepEqual(normalizedThinking, { persona: "high" });

    const apiCfg = buildApiModelsConfig(slots, sampleProviders, normalizedThinking);
    assert.equal(apiCfg.ok, true);
    if (apiCfg.ok) {
      assert.equal(apiCfg.config.providers.openai?.models.length, 2);
      assert.deepEqual(apiCfg.config.slot_thinking, { persona: "high" });
    }

    const snapA = serializeComparableState(slots, sampleProviders, normalizedThinking);
    const snapB = serializeComparableState(slots, sampleProviders, { persona: "high" });
    assert.equal(snapA, snapB);
  });
});

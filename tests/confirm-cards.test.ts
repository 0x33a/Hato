import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { GrammyError } from "grammy";
import { ActorLock, EventBus } from "../src/bus/actor-bus.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { registerBusEventHandlers } from "../src/bootstrap/ticket-notifier.js";
import { QqAdapter } from "../src/gateway/qq.js";
import { TelegramAdapter, buildConfirmCallbackData } from "../src/gateway/tg.js";
import type { OutboundConfirmAction } from "../src/gateway/types.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

function createTestTelegramAdapter() {
  const cfg = createDefaultHatoConfig();
  cfg.owner.canonical_user_id = "owner_1";
  cfg.owner.channels.tg.user_ids = [12345];
  const adapter = new TelegramAdapter({
    config: cfg,
    botToken: "123456:TEST_TOKEN",
    proxyRouter: new ScopedProxyRouter([]),
    onInboundMessage: () => {},
  });
  return adapter;
}

describe("Telegram confirmation cards", () => {
  it("renders structured HTML card with inline keyboard and preserves callback data", async () => {
    const adapter = createTestTelegramAdapter();
    const calls: Array<{ chatId: number; text: string; extra: Record<string, unknown> }> = [];
    const bot = (adapter as unknown as { bot: { api: { sendMessage: Function } } }).bot;
    bot.api.sendMessage = async (chatId: number, text: string, extra: Record<string, unknown>) => {
      calls.push({ chatId, text, extra });
      return { message_id: 99 };
    };

    await adapter.sendConfirm("12345", {
      ticketId: "tkt_abc",
      briefTitle: "清理日志 <prod>",
      promptText: "将执行 `rm -rf /var/log/old`",
      confirmToken: "tok123",
      requireTextToken: true,
    });

    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.chatId, 12345);
    assert.equal(call.extra.parse_mode, "HTML");
    assert.ok(call.text.includes("⚠️ <b>高危操作确认</b>"));
    assert.ok(call.text.includes("清理日志 &lt;prod&gt;"));
    assert.ok(call.text.includes("<code>tkt_abc</code>"));
    assert.ok(call.text.includes("<code>rm -rf /var/log/old</code>"));
    assert.ok(call.text.includes("5 分钟内有效"));
    assert.ok(!call.text.includes("<blockquote expandable>"));

    const markup = call.extra.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    assert.equal(markup.inline_keyboard[0]?.[0]?.text, "✅ 确认执行");
    assert.equal(
      markup.inline_keyboard[0]?.[0]?.callback_data,
      buildConfirmCallbackData(true, "tkt_abc", "tok123"),
    );
    assert.equal(markup.inline_keyboard[0]?.[1]?.text, "❌ 取消");
    assert.equal(
      markup.inline_keyboard[0]?.[1]?.callback_data,
      buildConfirmCallbackData(false, "tkt_abc", "tok123"),
    );
  });

  it("wraps long prompt bodies and multiline diffs in expandable blockquote", async () => {
    const adapter = createTestTelegramAdapter();
    const calls: Array<{ text: string; extra: Record<string, unknown> }> = [];
    const bot = (adapter as unknown as { bot: { api: { sendMessage: Function } } }).bot;
    bot.api.sendMessage = async (_chatId: number, text: string, extra: Record<string, unknown>) => {
      calls.push({ text, extra });
      return { message_id: 100 };
    };

    await adapter.sendConfirm("12345", {
      ticketId: "tkt_long",
      briefTitle: "长内容",
      promptText: "x".repeat(520),
    });
    assert.ok(calls[0]!.text.includes("<blockquote expandable>"));
    assert.ok(calls[0]!.text.includes("</blockquote>"));

    await adapter.sendConfirm("12345", {
      ticketId: "tkt_diff",
      briefTitle: "变更预览",
      promptText: "```diff\n-old line\n+new line\n```",
    });
    assert.ok(calls[1]!.text.includes("<blockquote expandable>"));
    assert.ok(calls[1]!.text.includes("</blockquote>"));
  });

  it("falls back to plain text on Telegram 400 HTML parse error while keeping keyboard", async () => {
    const adapter = createTestTelegramAdapter();
    const calls: Array<{ text: string; extra: Record<string, unknown> }> = [];
    const bot = (adapter as unknown as { bot: { api: { sendMessage: Function } } }).bot;
    bot.api.sendMessage = async (_chatId: number, text: string, extra: Record<string, unknown>) => {
      calls.push({ text, extra });
      if (calls.length === 1) {
        throw new GrammyError(
          "Bad Request: can't parse entities",
          { ok: false, error_code: 400, description: "Bad Request: can't parse entities" },
          "sendMessage",
          {},
        );
      }
      return { message_id: 101 };
    };

    await adapter.sendConfirm("12345", {
      ticketId: "tkt_fb",
      briefTitle: "测试回退",
      promptText: "删除临时文件",
      confirmToken: "tok_fb",
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.extra.parse_mode, "HTML");
    assert.equal(calls[1]!.extra.parse_mode, undefined);
    assert.ok(calls[1]!.text.includes("⚠️ 高危操作确认"));
    assert.ok(calls[1]!.text.includes("tkt_fb"));
    assert.ok(calls[1]!.extra.reply_markup);
  });
});

async function withMockQqServer(
  handler: (reqBody: Record<string, unknown>, callIndex: number) => { status: number; body: Record<string, unknown> },
  run: (adapter: QqAdapter, sent: Array<Record<string, unknown>>) => Promise<void>,
) {
  const sent: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/app/getAppAccessToken") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "tok_ok", expires_in: 7200 }));
        return;
      }
      if (req.url === "/v2/users/owner_qq_1/messages") {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        sent.push(parsed);
        const resp = handler(parsed, sent.length);
        res.writeHead(resp.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(resp.body));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const cfg = createDefaultHatoConfig();
    cfg.gateway.qq.base_url = baseUrl;
    cfg.owner.channels.qq.open_ids = ["owner_qq_1"];
    const adapter = new QqAdapter({
      config: cfg,
      appId: "102000001",
      clientSecret: "sec_xyz",
      proxyRouter: new ScopedProxyRouter([]),
      onInboundMessage: () => {},
      tokenUrl: `${baseUrl}/app/getAppAccessToken`,
    });
    // Seed passive reply window
    (adapter as unknown as { passiveState: Map<string, { msgId: string; receivedAtMs: number }> }).passiveState.set(
      "owner_qq_1",
      { msgId: "inbound_msg_1", receivedAtMs: Date.now() },
    );
    await run(adapter, sent);
  } finally {
    server.close();
  }
}

describe("QQ progressive confirm cards", () => {
  const sampleConfirm: OutboundConfirmAction = {
    ticketId: "tkt_q1",
    briefTitle: "重启服务",
    promptText: "将重启 **api-gateway** 服务",
    confirmToken: "9876",
    requireTextToken: true,
    confirmCommand: "确认 tkt_q1 9876",
    cancelCommand: "取消 tkt_q1",
  };

  it("Level 1: sends msg_type=2 markdown card with input-command keyboard and passive reply", async () => {
    await withMockQqServer(
      () => ({ status: 200, body: { id: "m_1" } }),
      async (adapter, sent) => {
        await adapter.sendConfirm("owner_qq_1", sampleConfirm);
        assert.equal(sent.length, 1);
        const req = sent[0]!;
        assert.equal(req.msg_type, 2);
        assert.equal(req.msg_id, "inbound_msg_1");
        assert.equal(req.msg_seq, 1);
        const kb = req.keyboard as { content: { rows: Array<{ buttons: Array<Record<string, unknown>> }> } };
        const buttons = kb.content.rows[0]!.buttons;
        assert.equal(buttons.length, 2);
        assert.equal((buttons[0]!.render_data as { label: string }).label, "✅ 确认执行");
        assert.deepEqual(buttons[0]!.action, {
          type: 2,
          permission: { type: 2 },
          data: "确认 tkt_q1 9876",
          enter: true,
        });
        assert.equal((buttons[1]!.render_data as { label: string }).label, "❌ 取消");
        assert.deepEqual(buttons[1]!.action, {
          type: 2,
          permission: { type: 2 },
          data: "取消 tkt_q1",
          enter: true,
        });
      },
    );
  });

  it("Level 2: falls back from keyboard to markdown-only and caches confirmKeyboardSupported=false", async () => {
    await withMockQqServer(
      (body) => {
        if (body.keyboard) {
          return { status: 400, body: { code: 304023, message: "keyboard not allowed" } };
        }
        return { status: 200, body: { id: "m_ok" } };
      },
      async (adapter, sent) => {
        await adapter.sendConfirm("owner_qq_1", sampleConfirm);
        assert.equal(sent.length, 2);
        assert.equal(sent[0]!.msg_type, 2);
        assert.ok(sent[0]!.keyboard);
        assert.equal(sent[0]!.msg_seq, 1);
        assert.equal(sent[1]!.msg_type, 2);
        assert.equal(sent[1]!.keyboard, undefined);
        assert.equal(sent[1]!.msg_seq, 2);
        assert.ok(((sent[1]!.markdown as { content: string }).content).includes("确认 tkt_q1 9876"));

        // Second call skips keyboard attempt directly
        await adapter.sendConfirm("owner_qq_1", sampleConfirm);
        assert.equal(sent.length, 3);
        assert.equal(sent[2]!.msg_type, 2);
        assert.equal(sent[2]!.keyboard, undefined);
        assert.equal(sent[2]!.msg_seq, 3);
      },
    );
  });

  it("Level 3: falls back to ark card (template_id=23) and caches markdownSupported=false", async () => {
    await withMockQqServer(
      (body) => {
        if (body.msg_type === 2) {
          return { status: 400, body: { code: 304022, message: "markdown not allowed" } };
        }
        return { status: 200, body: { id: "m_ark" } };
      },
      async (adapter, sent) => {
        await adapter.sendConfirm("owner_qq_1", sampleConfirm);
        assert.equal(sent.length, 3);
        assert.equal(sent[0]!.msg_type, 2);
        assert.ok(sent[0]!.keyboard);
        assert.equal(sent[1]!.msg_type, 2);
        assert.equal(sent[1]!.keyboard, undefined);
        assert.equal(sent[2]!.msg_type, 3);
        const ark = sent[2]!.ark as { template_id: number; kv: Array<{ key: string }> };
        assert.equal(ark.template_id, 23);
        assert.deepEqual(
          ark.kv.map((item) => item.key),
          ["#DESC#", "#PROMPT#", "#LIST#"],
        );

        // Second call goes directly to Ark
        await adapter.sendConfirm("owner_qq_1", sampleConfirm);
        assert.equal(sent.length, 4);
        assert.equal(sent[3]!.msg_type, 3);
      },
    );
  });

  it("Level 4: falls back to plain-text card via sendText and caches all card flags as false", async () => {
    await withMockQqServer(
      (body) => {
        if (body.msg_type === 2 || body.msg_type === 3) {
          return { status: 400, body: { code: 304099, message: "rich card disabled" } };
        }
        return { status: 200, body: { id: "m_plain" } };
      },
      async (adapter, sent) => {
        await adapter.sendConfirm("owner_qq_1", sampleConfirm);
        assert.equal(sent.length, 4);
        assert.equal(sent[0]!.msg_type, 2);
        assert.equal(sent[1]!.msg_type, 2);
        assert.equal(sent[2]!.msg_type, 3);
        assert.equal(sent[3]!.msg_type, 0);
        const content = String(sent[3]!.content);
        assert.ok(content.includes("⚠️ 高危操作确认"));
        assert.ok(content.includes("重启服务 (tkt_q1)"));
        assert.ok(content.includes("5 分钟内有效"));
        assert.ok(content.includes("确认 tkt_q1 9876"));
        assert.ok(content.includes("取消 tkt_q1"));
        assert.equal(sent[3]!.msg_id, "inbound_msg_1");
        assert.equal(sent[3]!.msg_seq, 4);

        // Second call goes straight to msg_type=0 in 1 request
        await adapter.sendConfirm("owner_qq_1", sampleConfirm);
        assert.equal(sent.length, 5);
        assert.equal(sent[4]!.msg_type, 0);
      },
    );
  });
});

describe("ticket-notifier confirm dispatch & prompt tightening", () => {
  function setupNotifierHarness(params: {
    channel: "tg" | "qq";
    supportsInlineConfirm: boolean;
    hasSendConfirm?: boolean;
    sendConfirmImpl?: (targetId: string, confirm: OutboundConfirmAction) => Promise<void>;
    resultJson?: string;
  }) {
    const bus = new EventBus();
    const actorLock = new ActorLock();
    const appendedMessages: Array<Record<string, unknown>> = [];
    const sentConfirms: Array<{ targetId: string; confirm: OutboundConfirmAction }> = [];
    const sentTexts: Array<{ targetId: string; text: string }> = [];
    const webNotifications: Array<{ event: string; ticketId: string }> = [];
    const capturedPromptInstructions: string[] = [];
    let refreshedCount = 0;

    const repo = {
      getTicket: () => ({ resultJson: params.resultJson ?? null }),
      appendRawMessage: (msg: Record<string, unknown>) => {
        appendedMessages.push(msg);
      },
    };
    const personaRuntime = {
      refreshTranscriptFromDb: () => {
        refreshedCount += 1;
      },
      narrateBackgroundEvent: async (opts: { promptInstruction: string }) => {
        capturedPromptInstructions.push(opts.promptInstruction);
        return ["done"];
      },
    };
    const adapter: Record<string, unknown> = {
      capabilities: {
        channel: params.channel,
        supportsInlineConfirm: params.supportsInlineConfirm,
        supportsDirectFileUpload: true,
      },
      sendText: async (targetId: string, text: string) => {
        sentTexts.push({ targetId, text });
        return "msg_txt";
      },
      sendBubbles: async (_targetId: string, bubbles: string[]) => bubbles,
      ...(params.hasSendConfirm === false
        ? {}
        : {
            sendConfirm: async (targetId: string, confirm: OutboundConfirmAction) => {
              sentConfirms.push({ targetId, confirm });
              if (params.sendConfirmImpl) {
                await params.sendConfirmImpl(targetId, confirm);
              }
            },
          }),
    };
    const outboundRouter = {
      resolveOutboundTarget: () => ({
        channel: params.channel,
        targetId: params.channel === "tg" ? "12345" : "owner_qq_1",
        adapter,
      }),
      deliverBubblesWithFallback: async () => undefined,
    };
    const webConsoleServer = {
      notifyChatHistoryUpdated: (event: string, ticketId: string) => {
        webNotifications.push({ event, ticketId });
      },
    };

    registerBusEventHandlers({
      bus,
      actorLock,
      repo: repo as never,
      getConfig: () => createDefaultHatoConfig(),
      getPersonaRuntime: () => personaRuntime as never,
      getTurnOrchestrator: () => ({}) as never,
      getWebConsoleServer: () => webConsoleServer as never,
      confirmationService: {} as never,
      outboundRouter: outboundRouter as never,
      narrationSentFilesByTarget: new Map(),
    });

    return {
      bus,
      appendedMessages,
      sentConfirms,
      sentTexts,
      webNotifications,
      capturedPromptInstructions,
      getRefreshedCount: () => refreshedCount,
    };
  }

  it("invokes sendConfirm on TG, records executed_event, and notifies Web Console", async () => {
    const h = setupNotifierHarness({
      channel: "tg",
      supportsInlineConfirm: true,
      resultJson: JSON.stringify({ confirm_token: "tk1", require_text_token: false }),
    });

    await h.bus.emit({
      type: "ticket_confirm_required",
      canonicalUserId: "owner",
      originChannel: "tg",
      ticketId: "tkt_tg",
      briefTitle: "删除缓存",
      promptText: "确定删除?",
    });

    assert.equal(h.sentConfirms.length, 1);
    assert.deepEqual(h.sentConfirms[0]!.confirm, {
      ticketId: "tkt_tg",
      briefTitle: "删除缓存",
      promptText: "确定删除?",
      confirmToken: "tk1",
      requireTextToken: false,
      confirmCommand: "确认 tkt_tg",
      cancelCommand: "取消 tkt_tg",
    });
    assert.equal(h.appendedMessages.length, 1);
    assert.equal(h.appendedMessages[0]!.role, "executed_event");
    assert.equal(h.appendedMessages[0]!.channel, "tg");
    assert.equal(h.getRefreshedCount(), 1);
    assert.deepEqual(h.webNotifications, [{ event: "ticket_confirm_required", ticketId: "tkt_tg" }]);
  });

  it("invokes sendConfirm on QQ even with supportsInlineConfirm=false and includes token command", async () => {
    const h = setupNotifierHarness({
      channel: "qq",
      supportsInlineConfirm: false,
      resultJson: JSON.stringify({ confirm_token: "abcd", require_text_token: true }),
    });

    await h.bus.emit({
      type: "ticket_confirm_required",
      canonicalUserId: "owner",
      originChannel: "qq",
      ticketId: "tkt_qq",
      briefTitle: "部署变更",
      promptText: "推送到生产?",
    });

    assert.equal(h.sentConfirms.length, 1);
    assert.equal(h.sentTexts.length, 0);
    assert.deepEqual(h.sentConfirms[0]!.confirm, {
      ticketId: "tkt_qq",
      briefTitle: "部署变更",
      promptText: "推送到生产?",
      confirmToken: "abcd",
      requireTextToken: true,
      confirmCommand: "确认 tkt_qq abcd",
      cancelCommand: "取消 tkt_qq",
    });
    assert.equal(h.appendedMessages.length, 1);
    assert.equal(h.appendedMessages[0]!.role, "executed_event");
    assert.equal(h.appendedMessages[0]!.channel, "qq");
    assert.equal(h.getRefreshedCount(), 1);
    assert.deepEqual(h.webNotifications, [{ event: "ticket_confirm_required", ticketId: "tkt_qq" }]);
  });

  it("falls back to sendText when adapter has no sendConfirm, records executed_event, and notifies Web Console", async () => {
    const h = setupNotifierHarness({
      channel: "qq",
      supportsInlineConfirm: false,
      hasSendConfirm: false,
      resultJson: JSON.stringify({ confirm_token: "9999", require_text_token: true }),
    });

    await h.bus.emit({
      type: "ticket_confirm_required",
      canonicalUserId: "owner",
      originChannel: "qq",
      ticketId: "tkt_txt",
      briefTitle: "无卡片适配器",
      promptText: "继续吗?",
    });

    assert.equal(h.sentConfirms.length, 0);
    assert.equal(h.sentTexts.length, 1);
    assert.ok(h.sentTexts[0]!.text.includes("确认 tkt_txt 9999"));
    assert.ok(h.sentTexts[0]!.text.includes("取消 tkt_txt"));
    assert.equal(h.appendedMessages.length, 1);
    assert.equal(h.appendedMessages[0]!.role, "executed_event");
    assert.deepEqual(h.webNotifications, [{ event: "ticket_confirm_required", ticketId: "tkt_txt" }]);
  });

  it("handles sendConfirm errors gracefully and still logs event + notifies Web Console", async () => {
    const h = setupNotifierHarness({
      channel: "tg",
      supportsInlineConfirm: true,
      sendConfirmImpl: async () => {
        throw new Error("network down");
      },
    });

    await h.bus.emit({
      type: "ticket_confirm_required",
      canonicalUserId: "owner",
      originChannel: "tg",
      ticketId: "tkt_err",
      briefTitle: "失败测试",
      promptText: "确认?",
    });

    assert.equal(h.sentConfirms.length, 1);
    assert.equal(h.appendedMessages.length, 1);
    assert.deepEqual(h.webNotifications, [{ event: "ticket_confirm_required", ticketId: "tkt_err" }]);
  });

  it("tightens ticket_result promptInstruction to discourage redundant lookups while keeping file tools", async () => {
    const h = setupNotifierHarness({ channel: "tg", supportsInlineConfirm: true });

    await h.bus.emit({
      type: "ticket_result",
      canonicalUserId: "owner",
      originChannel: "tg",
      briefTitle: "导出报表",
      result: {
        ticket_id: "tkt_res",
        status: "done",
        narration_hint: "导出完成",
        summary: "已导出",
        caveats: [],
        artifacts: [],
        verbatim_blocks: [],
        required_secrets: [],
      },
    } as never);

    assert.equal(h.capturedPromptInstructions.length, 1);
    const instruction = h.capturedPromptInstructions[0]!;
    assert.ok(instruction.includes("inspect_tickets"));
    assert.ok(instruction.includes("search_past_sessions"));
    assert.ok(instruction.includes("recall_memory"));
    assert.ok(instruction.includes("read_artifact"));
    assert.ok(instruction.includes("send_file"));
  });
});

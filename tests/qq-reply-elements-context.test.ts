import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { workingMemoryBlocks } from "../src/db/schema.js";
import { readTaskContext } from "../src/dispatch/context-slice.js";
import { MessageDebouncer } from "../src/gateway/debouncer.js";
import {
  QqAdapter,
  extractQqInboundMsgElements,
  extractQqInboundReplyIds,
  formatQqArkDataSummary,
  formatQqMsgElement,
} from "../src/gateway/qq.js";
import {
  prepareInboundReplyPersistence,
  resolveReplyMessageText,
} from "../src/gateway/reply-context.js";
import type { InboundBatch, InboundMessage } from "../src/gateway/types.js";
import { AgyExternalContextSyncer } from "../src/persona/agy/external-context-syncer.js";
import { AgySteerController } from "../src/persona/agy/steer-controller.js";
import { rawRecordToAgentMessage } from "../src/persona/context.js";
import { persistUserInboundBatch } from "../src/persona/turn-persistence.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

describe("QQ C2C msg_elements decoding & ark_data extraction", () => {
  it("decodes message_type=103 quoted msg_elements, falls back to element msg_idx, and skips own msg_idx", () => {
    // 1. Standard quote with ref_msg_idx + msg_elements (official OpenAPI v2 example 3)
    const stdEvt = {
      id: "ROBOT1.0_z1",
      content: "这个建议很有帮助，谢谢你！",
      message_type: 103,
      msg_elements: [
        {
          msg_idx: "REFIDX_aaa==",
          message_type: 103,
          content: "每天坚持阅读半小时，一个月后你会发现自己的变化",
        },
        // Own element echoed alongside quoted element must not contaminate replyToText or duplicate content
        {
          msg_idx: "REFIDX_zzz==",
          message_type: 0,
          content: "这个建议很有帮助，谢谢你！",
        },
      ],
      message_scene: {
        source: "default",
        ext: ["ref_msg_idx=REFIDX_aaa==", "msg_idx=REFIDX_zzz=="],
      },
    };
    const extractedStd = extractQqInboundMsgElements(stdEvt);
    assert.equal(extractedStd.replyToText, "每天坚持阅读半小时，一个月后你会发现自己的变化");
    assert.equal(extractedStd.replyToElementMsgIdx, "REFIDX_aaa==");
    assert.deepEqual(extractedStd.supplementalNotes, []);
    assert.deepEqual(extractQqInboundReplyIds(stdEvt), {
      msgIdx: "REFIDX_zzz==",
      replyToPlatformMsgId: "REFIDX_aaa==",
    });

    // 2. Quote where message_scene.ext omits ref_msg_idx: falls back to quoted element msg_idx
    const fallbackEvt = {
      id: "ROBOT1.0_z2",
      content: "展开讲讲",
      message_type: 103,
      msg_elements: [
        {
          msg_idx: "REFIDX_from_el==",
          message_type: 103,
          content: "前文原话",
        },
      ],
      message_scene: {
        source: "default",
        ext: ["msg_idx=REFIDX_self_2=="],
      },
    };
    assert.deepEqual(extractQqInboundReplyIds(fallbackEvt), {
      msgIdx: "REFIDX_self_2==",
      replyToPlatformMsgId: "REFIDX_from_el==",
    });
    assert.equal(extractQqInboundMsgElements(fallbackEvt).replyToText, "前文原话");
  });

  it("formats rich msg_elements (face tags, ark_data, voice ASR, attachments, nested quotes, cycle guard)", () => {
    const faceExt = Buffer.from(JSON.stringify({ text: "/微笑" }), "utf8").toString("base64");
    const rich = formatQqMsgElement({
      msg_idx: "REFIDX_outer==",
      message_type: 103,
      content: `看看这个 <faceType=1,faceId="14",ext="${faceExt}">`,
      ark_data: {
        ark_type: "miniapp",
        ark_name: "小程序",
        prompt: "[每日打卡]快来完成今日学习打卡",
        fields: {
          title: "快来完成今日学习打卡",
          source: "学习助手",
          jump_url: "https://example.com/checkin",
        },
      },
      attachments: [
        {
          content_type: "voice",
          filename: "voice.slk",
          voice_wav_url: "https://cdn.example.com/voice.wav",
          asr_refer_text: "帮我查一下今天的报错",
        },
        {
          content_type: "image/png",
          filename: "error.png",
        },
      ],
      msg_elements: [
        {
          msg_idx: "REFIDX_inner==",
          message_type: 103,
          content: "更早之前被引用的原话",
        },
        // Cycle back to outer msg_idx must terminate safely
        {
          msg_idx: "REFIDX_outer==",
          message_type: 103,
          content: "SHOULD_NOT_LOOP",
        },
      ],
    });

    assert.ok(rich);
    assert.ok(rich.includes("看看这个 [表情:微笑]"));
    assert.ok(rich.includes("快来完成今日学习打卡"));
    assert.ok(rich.includes("来源:学习助手"));
    assert.ok(rich.includes("链接:https://example.com/checkin"));
    assert.ok(rich.includes('[语音: "帮我查一下今天的报错"]'));
    assert.ok(rich.includes("[图片: error.png]"));
    assert.ok(rich.includes("[内嵌引用: 更早之前被引用的原话]"));
    assert.ok(!rich.includes("SHOULD_NOT_LOOP"));
  });

  it("handles top-level ark_data deduplication, chat history (102), and parallel messages (101)", () => {
    // Official example 2: content already contains title & prompt, ark_data only adds non-redundant fields
    const extraCardNote = formatQqArkDataSummary(
      {
        ark_type: "miniapp",
        ark_name: "小程序",
        prompt: "[每日打卡]快来完成今日学习打卡",
        fields: {
          title: "快来完成今日学习打卡",
          source: "学习助手",
          tag: "微信小程序",
          jump_url: "https://example.com/app",
        },
      },
      "[卡片消息] 小程序\n摘要: [每日打卡]快来完成今日学习打卡",
    );
    assert.ok(extraCardNote);
    assert.ok(extraCardNote.startsWith("[卡片补充(小程序):"));
    assert.ok(extraCardNote.includes("来源:学习助手"));
    assert.ok(extraCardNote.includes("链接:https://example.com/app"));
    assert.ok(!extraCardNote.includes("快来完成今日学习打卡"));

    // Chat history (message_type=102)
    const historyRes = extractQqInboundMsgElements({
      id: "ROBOT1.0_hist",
      content: "",
      message_type: 102,
      msg_elements: [
        { msg_idx: "REFIDX_h1==", message_type: 0, content: "Alice: 部署失败了" },
        { msg_idx: "REFIDX_h2==", message_type: 0, content: "Bob: 看下 502 日志" },
      ],
      message_scene: { source: "default", ext: ["msg_idx=REFIDX_hist=="] },
    });
    assert.equal(historyRes.replyToText, undefined);
    assert.equal(historyRes.supplementalNotes.length, 1);
    assert.ok(historyRes.supplementalNotes[0]!.includes("[合并转发聊天记录]"));
    assert.ok(historyRes.supplementalNotes[0]!.includes("Alice: 部署失败了"));
    assert.ok(historyRes.supplementalNotes[0]!.includes("Bob: 看下 502 日志"));

    // Parallel message (message_type=101) with embedded quote (103) + extra card
    const parallelRes = extractQqInboundMsgElements({
      id: "ROBOT1.0_par",
      content: "帮我看看",
      message_type: 101,
      msg_elements: [
        { msg_idx: "REFIDX_q==", message_type: 103, content: "被引用的那条" },
        {
          msg_idx: "REFIDX_card==",
          message_type: 3,
          ark_data: {
            ark_name: "图文 H5",
            fields: { title: "更新公告", jump_url: "https://example.com/news" },
          },
        },
      ],
      message_scene: { source: "default", ext: ["msg_idx=REFIDX_par=="] },
    });
    assert.equal(parallelRes.replyToText, "被引用的那条");
    assert.equal(parallelRes.replyToElementMsgIdx, "REFIDX_q==");
    assert.equal(parallelRes.supplementalNotes.length, 1);
    assert.ok(parallelRes.supplementalNotes[0]!.includes("更新公告"));
  });
});

describe("Same-hotzone nearby messages & quoted-text fallback", () => {
  it("enforces strict hotzone/session isolation, edge rebalancing, causal ceiling, and read-only safety", () => {
    const handle = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(handle.db);

      // Session 1: 5 messages (t = 1000..5000)
      const s1m1 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "S1-1 帮我画张图",
        createdAt: 1_000,
      });
      const s1m2 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "executed_event",
        content: "S1-2 [工单 t_img] (failed): Image API HTTP 500 (request id: req_999)",
        createdAt: 2_000,
      });
      const s1m3 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        platformMsgId: "ROBOT1.0_s1_3,REFIDX_s1_3==",
        role: "assistant",
        content: "S1-3 生图失败了，返回 HTTP 500",
        createdAt: 3_000,
      });
      const s1m4 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "S1-4 晚点再试",
        createdAt: 4_000,
      });
      const s1m5 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "assistant",
        content: "S1-5 好的",
        createdAt: 5_000,
      });
      repo.resetWorkingContext("owner", 5_000);

      // Session 2: 5 messages (t = 10000..14000)
      const s2m1 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "S2-1 查一下天气",
        createdAt: 10_000,
      });
      const s2m2 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "assistant",
        content: "S2-2 今天晴天",
        createdAt: 11_000,
      });
      const s2m3 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "S2-3 明天呢",
        createdAt: 12_000,
      });
      const s2m4 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "assistant",
        content: "S2-4 明天多云",
        createdAt: 13_000,
      });
      const s2m5 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "S2-5 收到",
        createdAt: 14_000,
      });
      repo.resetWorkingContext("owner", 14_000);

      // Current hotzone: 4 messages (t = 20000..23000)
      const _c1 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "C-1 新话题开始",
        createdAt: 20_000,
      });
      const _c2 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        platformMsgId: "REFIDX_c2==",
        role: "assistant",
        content: "C-2 好的请说",
        createdAt: 21_000,
      });
      const _c3 = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "C-3 看看日志",
        createdAt: 22_000,
      });
      const c4Reply = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        replyToId: "REFIDX_c2==",
        role: "user",
        content: "C-4 回复当前热区里的 C-2",
        createdAt: 23_000,
      });

      // 1. Middle of Session 1 -> 2 before + 2 after, strictly inside Session 1
      const midS1 = repo.getSameHotzoneNearbyMessages(s1m3, { beforeRow: c4Reply });
      assert.equal(midS1.hotzoneKind, "archived_session");
      assert.ok(midS1.sessionTitle?.includes("S1-1"));
      assert.deepEqual(
        midS1.before.map((m) => m.id),
        [s1m1.id, s1m2.id],
      );
      assert.deepEqual(
        midS1.after.map((m) => m.id),
        [s1m4.id, s1m5.id],
      );

      // 2. End of Session 1 (s1m5) -> rebalances to 3 before, 0 after; NEVER leaks s2m1
      const endS1 = repo.getSameHotzoneNearbyMessages(s1m5, { beforeRow: c4Reply });
      assert.equal(endS1.hotzoneKind, "archived_session");
      assert.deepEqual(
        endS1.before.map((m) => m.id),
        [s1m2.id, s1m3.id, s1m4.id],
      );
      assert.deepEqual(endS1.after, []);

      // 3. Start of Session 2 (s2m1) -> rebalances to 0 before, 3 after; NEVER leaks s1m5
      const startS2 = repo.getSameHotzoneNearbyMessages(s2m1, { beforeRow: c4Reply });
      assert.equal(startS2.hotzoneKind, "archived_session");
      assert.deepEqual(startS2.before, []);
      assert.deepEqual(
        startS2.after.map((m) => m.id),
        [s2m2.id, s2m3.id, s2m4.id],
      );
      assert.ok(!startS2.after.some((m) => m.id === s2m5.id)); // capped to 3

      // 4. Current hotzone (c2) with causal ceiling c4Reply -> [c1] before, [c3] after; NEVER leaks s2m5 or c4Reply
      const curBeforeFuture = rawRecordToAgentMessage(c4Reply, repo);
      assert.equal(curBeforeFuture.role, "hato_user_batch");
      if (curBeforeFuture.role === "hato_user_batch") {
        assert.ok(curBeforeFuture.text.includes('<reply_hotzone_context scope="current_hotzone">'));
        assert.ok(curBeforeFuture.text.includes("C-1 新话题开始"));
        assert.ok(curBeforeFuture.text.includes("C-3 看看日志"));
        assert.ok(!curBeforeFuture.text.includes("S2-5"));
      }

      // 5. Inserting future messages after c4Reply must NOT change rendered text of c4Reply (KV-cache prefix stability)
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "assistant",
        content: "C-5 未来回复不应泄漏进历史引用",
        createdAt: 24_000,
      });
      const curAfterFuture = rawRecordToAgentMessage(c4Reply, repo);
      assert.deepEqual(curAfterFuture, curBeforeFuture);

      // 6. Read-only guarantee: querying a user without working_memory_blocks does not insert a row
      const freshMsg = repo.appendRawMessage({
        canonicalUserId: "fresh_user",
        channel: "qq",
        role: "user",
        content: "hello",
        createdAt: 30_000,
      });
      const freshNearby = repo.getSameHotzoneNearbyMessages(freshMsg);
      assert.equal(freshNearby.hotzoneKind, "current_hotzone");
      const wmRows = handle.db.select().from(workingMemoryBlocks).all();
      assert.ok(!wmRows.some((r) => r.canonicalUserId === "fresh_user"));
    } finally {
      handle.close();
    }
  });

  it("partitions intra-session compacted messages separately from active hotzone and handles equal timestamps", () => {
    const handle = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(handle.db);
      const t = 50_000;
      const m1 = repo.appendRawMessage({
        id: "msg_a1",
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "同毫秒 1",
        createdAt: t,
      });
      const m2 = repo.appendRawMessage({
        id: "msg_a2",
        canonicalUserId: "owner",
        channel: "qq",
        role: "assistant",
        content: "同毫秒 2",
        createdAt: t,
      });
      const m3 = repo.appendRawMessage({
        id: "msg_a3",
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "同毫秒 3",
        createdAt: t,
      });
      const m4 = repo.appendRawMessage({
        id: "msg_a4",
        canonicalUserId: "owner",
        channel: "qq",
        role: "assistant",
        content: "同毫秒 4",
        createdAt: t,
      });

      repo.commitCompaction({
        canonicalUserId: "owner",
        summaryText: "前两条摘要",
        compactedUntilMsgId: m2.id,
        compactedUntilTs: m2.createdAt,
      });

      const compactedNearby = repo.getSameHotzoneNearbyMessages(m1);
      assert.equal(compactedNearby.hotzoneKind, "compacted_hotzone");
      assert.deepEqual(compactedNearby.before, []);
      assert.deepEqual(
        compactedNearby.after.map((m) => m.id),
        [m2.id],
      );

      const hotNearby = repo.getSameHotzoneNearbyMessages(m3);
      assert.equal(hotNearby.hotzoneKind, "current_hotzone");
      assert.deepEqual(hotNearby.before, []);
      assert.deepEqual(
        hotNearby.after.map((m) => m.id),
        [m4.id],
      );
    } finally {
      handle.close();
    }
  });

  it("guards quoted-text fallback against short/synthetic strings and avoids duplicating single-bubble or pure-image previews", () => {
    const handle = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(handle.db);
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        platformMsgId: "ROBOT1.0_short",
        role: "assistant",
        content: "好的",
        createdAt: 1_000,
      });
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        platformMsgId: "REFIDX_single==",
        role: "assistant",
        content: "这是一条单气泡普通消息",
        createdAt: 2_000,
      });
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        platformMsgId: "REFIDX_img==",
        role: "user",
        content: "",
        attachments: [
          {
            kind: "image",
            filename: "ref.png",
            mimeType: "image/png",
            localPath: "/tmp/hato/ref.png",
          },
        ],
        createdAt: 3_000,
      });

      // Short generic text (< 6 chars) must NOT match DB row by text
      const shortPlan = prepareInboundReplyPersistence(repo, {
        canonicalUserId: "owner",
        channel: "qq",
        content: "嗯？",
        replyToPlatformMsgId: "REFIDX_missing_short==",
        replyToText: "好的",
      });
      assert.equal(shortPlan.matchSource, "none");
      assert.ok(shortPlan.content.includes('[Reply to quoted message: "好的"]'));

      // Synthetic pure media placeholder must NOT match unrelated rows by text
      const mediaMissPlan = prepareInboundReplyPersistence(repo, {
        canonicalUserId: "owner",
        channel: "qq",
        content: "这是哪张",
        replyToPlatformMsgId: "REFIDX_missing_img==",
        replyToText: "[图片: ref.png]",
      });
      assert.equal(mediaMissPlan.matchSource, "none");
      assert.ok(mediaMissPlan.content.includes('[Reply to quoted message: "[图片: ref.png]"]'));

      // Exact single-bubble DB hit must NOT duplicate `[Quoted message element: ...]`
      const singleHitPlan = prepareInboundReplyPersistence(repo, {
        canonicalUserId: "owner",
        channel: "qq",
        content: "明白",
        replyToPlatformMsgId: "REFIDX_single==",
        replyToText: "这是一条单气泡普通消息",
      });
      assert.equal(singleHitPlan.matchSource, "platform_id");
      assert.equal(singleHitPlan.content, "明白");

      // Pure-image DB hit must NOT duplicate `[Quoted message element: "[图片: ref.png]"]`
      const imgHitPlan = prepareInboundReplyPersistence(repo, {
        canonicalUserId: "owner",
        channel: "qq",
        content: "按这张画",
        replyToPlatformMsgId: "REFIDX_img==",
        replyToText: "[图片: ref.png]",
      });
      assert.equal(imgHitPlan.matchSource, "platform_id");
      assert.equal(imgHitPlan.content, "按这张画");
    } finally {
      handle.close();
    }
  });
});

describe("End-to-end QQ C2C msg_elements + same-hotzone context across Persona, Steer, and Worker", () => {
  it("resolves pre-patch archived QQ quote via msg_elements + same-hotzone nearby messages, handles total DB miss, and feeds /render2img", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-qq-elements-e2e-"));
    const server = createServer((req, res) => {
      if (req.url === "/app/getAppAccessToken") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "tok_elem", expires_in: 7200 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const handle = openDatabase(join(tempDir, "hato.db"));
    const repo = new HatoRepository(handle.db);

    try {
      const cfg = createDefaultHatoConfig();
      cfg.paths.sqlite = join(tempDir, "hato.db");
      cfg.gateway.qq.base_url = baseUrl;
      cfg.owner.channels.qq.open_ids = ["owner_qq_1"];

      const batches: InboundBatch[] = [];
      const debouncer = new MessageDebouncer(50, (batch) => {
        batches.push(batch);
      });

      const adapter = new QqAdapter({
        config: cfg,
        appId: "102000001",
        clientSecret: "sec_xyz",
        proxyRouter: new ScopedProxyRouter([]),
        tokenUrl: `${baseUrl}/app/getAppAccessToken`,
        onInboundMessage: (msg) => {
          debouncer.enqueue(msg);
        },
      });
      const dispatchC2C = (evt: unknown) =>
        (adapter as unknown as { handleC2CMessage: (e: unknown) => Promise<void> }).handleC2CMessage(
          evt,
        );

      // 1. Pre-patch archived hotzone (no REFIDX_ stored, only old ROBOT1.0_ IDs)
      const baseTs = Date.now() - 3_600_000;
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        platformMsgId: "ROBOT1.0_old_u1",
        role: "user",
        content: "帮我用 gpt-image-2 画一张小鸠",
        createdAt: baseTs + 1_000,
      });
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "executed_event",
        content:
          "[工单 t_img_0920 · image_gen] (failed): 图片生成失败 (gpt-image-2): Image API HTTP 500 (request id: req_0920_xyz)",
        createdAt: baseTs + 2_000,
      });
      const prePatchBotRow = repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        platformMsgId: "ROBOT1.0_old_bot1,ROBOT1.0_old_bot2",
        role: "assistant",
        content: "先看了下通道状态，这边重试了两次都没过\n\n[SPLIT]\n\n早上 09:20 生图挂掉了，上游返回 HTTP 500",
        createdAt: baseTs + 3_000,
      });
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        platformMsgId: "ROBOT1.0_old_u2",
        role: "user",
        content: "好吧先不管了",
        createdAt: baseTs + 4_000,
      });

      // Clear hotzone (archives Hotzone #1 into chat_sessions)
      repo.resetWorkingContext("owner", baseTs + 5_000);

      // 2. Unrelated Hotzone #2 (archived) to prove no cross-hotzone bleed
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "无关话题：晚饭吃什么",
        createdAt: baseTs + 100_000,
      });
      repo.resetWorkingContext("owner", baseTs + 101_000);

      // 3. In fresh Hotzone #3, user quotes pre-patch Bubble #2 with msg_elements!
      await dispatchC2C({
        id: "ROBOT1.0_new_u1",
        content: "这个这个 详细的报错是什么",
        timestamp: new Date().toISOString(),
        message_type: 103,
        msg_elements: [
          {
            msg_idx: "REFIDX_prepatch_bot2==",
            message_type: 103,
            content: "早上 09:20 生图挂掉了，上游返回 HTTP 500",
          },
        ],
        message_scene: {
          source: "default",
          ext: ["msg_idx=REFIDX_new_u1==", "ref_msg_idx=REFIDX_prepatch_bot2=="],
        },
        author: { user_openid: "owner_qq_1" },
      });
      await debouncer.flushNow("owner");

      assert.equal(batches.length, 1);
      assert.equal(batches[0]!.replyToPlatformMsgId, "REFIDX_prepatch_bot2==");
      assert.equal(batches[0]!.replyToText, "早上 09:20 生图挂掉了，上游返回 HTTP 500");

      // /render2img resolves directly from platform msg_elements text even before DB match
      const renderRes = resolveReplyMessageText({
        channel: "qq",
        replyToPlatformMsgId: batches[0]!.replyToPlatformMsgId,
        replyToText: batches[0]!.replyToText,
        repo,
      });
      assert.equal(renderRes.source, "platform");
      assert.equal(renderRes.text, "早上 09:20 生图挂掉了，上游返回 HTTP 500");

      const { savedUserMsg } = persistUserInboundBatch(repo, batches[0]!);
      // Content-fallback linked to the pre-patch row's internal ID
      assert.equal(savedUserMsg.replyToId, prePatchBotRow.id);

      const agentMsg = rawRecordToAgentMessage(savedUserMsg, repo);
      assert.equal(agentMsg.role, "hato_user_batch");
      if (agentMsg.role === "hato_user_batch") {
        assert.ok(agentMsg.text.includes("[Reply to your message:"));
        assert.ok(agentMsg.text.includes('<reply_hotzone_context scope="archived_session"'));
        // Includes earlier user prompt + executed_event with request id + later user follow-up
        assert.ok(agentMsg.text.includes("帮我用 gpt-image-2 画一张小鸠"));
        assert.ok(agentMsg.text.includes("req_0920_xyz"));
        assert.ok(agentMsg.text.includes("好吧先不管了"));
        // Preserves exact quoted bubble from msg_elements because prePatchBotRow was multi-bubble [SPLIT]
        assert.ok(
          agentMsg.text.includes(
            '[Quoted message element: "早上 09:20 生图挂掉了，上游返回 HTTP 500"]',
          ),
        );
        // Must NOT leak unrelated Hotzone #2
        assert.ok(!agentMsg.text.includes("晚饭吃什么"));
      }

      // 4. Total DB miss (message never existed in Hato DB): msg_elements still enters context
      await dispatchC2C({
        id: "ROBOT1.0_new_u2",
        content: "这条我也想问问",
        timestamp: new Date().toISOString(),
        message_type: 103,
        msg_elements: [
          {
            msg_idx: "REFIDX_external_never_stored==",
            message_type: 103,
            content: "一条本地库里完全不存在的远古历史消息内容，用来验证 msg_elements 完整兜底注入",
          },
        ],
        message_scene: {
          source: "default",
          ext: ["msg_idx=REFIDX_new_u2==", "ref_msg_idx=REFIDX_external_never_stored=="],
        },
        author: { user_openid: "owner_qq_1" },
      });
      await debouncer.flushNow("owner");

      const { savedUserMsg: missRow } = persistUserInboundBatch(repo, batches[1]!);
      const missAgentMsg = rawRecordToAgentMessage(missRow, repo);
      assert.equal(missAgentMsg.role, "hato_user_batch");
      if (missAgentMsg.role === "hato_user_batch") {
        assert.ok(
          missAgentMsg.text.includes(
            '[Reply to quoted message: "一条本地库里完全不存在的远古历史消息内容，用来验证 msg_elements 完整兜底注入"]',
          ),
        );
        assert.ok(missAgentMsg.text.includes("这条我也想问问"));
      }

      // 5. Worker readTaskContext also penetrates the linked quote + same-hotzone nearby messages
      repo.createTicket({
        id: "t_worker_nearby",
        canonicalUserId: "owner",
        status: "running",
        backend: "codex-cli",
        briefTitle: "查 09:20 报错",
        originChannel: "qq",
        contextId: "ctx_t_worker_nearby",
        contextFromMsgId: savedUserMsg.id,
        contextToMsgId: savedUserMsg.id,
      });
      const slice = readTaskContext({
        repo,
        contextId: "ctx_t_worker_nearby",
        timezone: "Asia/Shanghai",
        lookback: { maxStepCount: 5, maxTotalMessages: 10, maxHours: 24 },
      });
      assert.equal(slice.messages.length, 1);
      assert.equal(slice.messages[0]?.replyTo?.msgId, prePatchBotRow.id);
      assert.ok((slice.messages[0]?.replyTo?.nearby?.length ?? 0) >= 3);
      assert.ok(slice.formattedText.includes("同一热区附近消息"));
      assert.ok(slice.formattedText.includes("req_0920_xyz"));

      debouncer.dispose();
    } finally {
      handle.close();
      server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("injects msg_elements fallback and same-hotzone nearby context during mid-turn AGY steer", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-qq-steer-elements-"));
    const handle = openDatabase(join(tempDir, "hato.db"));
    const repo = new HatoRepository(handle.db);

    try {
      const cfg = createDefaultHatoConfig();
      cfg.persona = {
        loop: "agy",
        agy: { command: "bun", model: "gemini-4-hydrogen-low", steer_debounce_ms: 0 },
      };

      const t0 = Date.now() - 600_000;
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "先看下 Nginx 502 配置",
        createdAt: t0 + 1_000,
      });
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        platformMsgId: "ROBOT1.0_prepatch_nginx",
        role: "assistant",
        content: "Nginx upstream 超时配的是 30s，建议调到 120s",
        createdAt: t0 + 2_000,
      });
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "回头再改",
        createdAt: t0 + 3_000,
      });
      repo.resetWorkingContext("owner", t0 + 4_000);

      const steeredPrompts: string[] = [];
      const fakeAcpSession = {
        hasInFlightPrompt: true,
        inFlightPromptCount: 1,
        sendPrompt: async (blocks: Array<{ type: string; text?: string }>) => {
          steeredPrompts.push(blocks.map((b) => b.text ?? "").join("\n"));
          return {
            rawText: "",
            timedOut: false,
            deniedBuiltinTools: [],
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              thoughtTokens: 0,
              totalTokens: 0,
              costTotal: 0,
            },
          };
        },
        cancelActiveTurn: async () => {},
      };

      const controller = new AgySteerController({
        repo,
        getHatoConfig: () => cfg,
        getAcpSession: () => fakeAcpSession as never,
        getMcpServer: () => ({ abortInFlightTools: () => {} }) as never,
        externalContextSyncer: new AgyExternalContextSyncer(),
      });

      const turn = controller.createTurn({
        canonicalUserId: "owner",
        originChannel: "qq",
        latestPlatformMsgId: "ROBOT1.0_init",
        lastUserCreatedAt: Date.now() - 1000,
      });
      turn.promptStarted = true;
      controller.activeTurn = turn;

      // Steer 1: pre-patch quote with msg_elements -> content-matched -> gets archived hotzone nearby context
      const steer1: InboundMessage = {
        channel: "qq",
        platformUserId: "owner_qq_1",
        platformMsgId: "ROBOT1.0_steer_prepatch",
        platformMsgAliases: ["REFIDX_steer_prepatch=="],
        canonicalUserId: "owner",
        replyToPlatformMsgId: "REFIDX_prepatch_nginx==",
        replyToText: "Nginx upstream 超时配的是 30s，建议调到 120s",
        text: "顺便把刚才那个超时也改一下",
        attachments: [],
        timestampMs: Date.now(),
      };
      assert.equal(controller.handleIncomingDuringActiveTurn(steer1).action, "steered");

      // Steer 2: total DB miss with msg_elements -> gets [Reply to quoted message: ...]
      const steer2: InboundMessage = {
        channel: "qq",
        platformUserId: "owner_qq_1",
        platformMsgId: "ROBOT1.0_steer_ext",
        platformMsgAliases: ["REFIDX_steer_ext=="],
        canonicalUserId: "owner",
        replyToPlatformMsgId: "REFIDX_never_in_db==",
        replyToText: "来自历史外部会话的一段完整说明文本",
        text: "还有这条也一起处理",
        attachments: [],
        timestampMs: Date.now() + 10,
      };
      assert.equal(controller.handleIncomingDuringActiveTurn(steer2).action, "steered");

      await Promise.all(turn.inFlightSteerPromises);
      assert.equal(steeredPrompts.length, 2);

      assert.ok(
        steeredPrompts[0]!.includes(
          '[Reply to your message: "Nginx upstream 超时配的是 30s，建议调到 120s"]',
        ),
      );
      assert.ok(steeredPrompts[0]!.includes('<reply_hotzone_context scope="archived_session"'));
      assert.ok(steeredPrompts[0]!.includes("先看下 Nginx 502 配置"));
      assert.ok(steeredPrompts[0]!.includes("回头再改"));

      assert.ok(
        steeredPrompts[1]!.includes(
          '[Reply to quoted message: "来自历史外部会话的一段完整说明文本"]',
        ),
      );
      assert.ok(steeredPrompts[1]!.includes("还有这条也一起处理"));
    } finally {
      handle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

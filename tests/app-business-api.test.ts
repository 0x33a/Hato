import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PQC_SUITE,
  PROTOCOL_VERSION,
  b64urlDecode,
  b64urlEncode,
  buildClientProveSigningMessage,
  buildHandshakeTranscript,
  createEphemeralKem,
  decapsulateHybrid,
  deriveEpochBearerToken,
  deriveHybridIdentityKeypair,
  deriveSessionKey,
  generateHybridIdentitySeed,
  generatePairingCode,
  hashPairingCodeHex,
  randomBytes,
  signHybrid,
  type AppActiveTasksResponse,
  type AppFeedListResponse,
  type AppLibraryListResponse,
  type AppMediaRef,
  type AppProfileResponse,
  type AppSendMessageResponse,
  type AppStickerListResponse,
  type AppTimelineResponse,
  type ServerWsFrame,
} from "@hato/protocol";
import { AppEventHub } from "../src/app-sync/event-hub.js";
import { ActorLock } from "../src/bus/actor-bus.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { NotebookService } from "../src/notebook/service.js";
import { NotebookStore } from "../src/notebook/store.js";
import type { IPersonaRuntime } from "../src/persona/runtime-interface.js";
import { AppServer } from "../src/server/app-server.js";
import { executeConfirmRespond, executeTaskAbort } from "../src/server/app-actions.js";
import { loadOrCreateServerIdentity } from "../src/server/pqc-identity.js";
import { StickerService } from "../src/stickers/service.js";
import { StickerStore } from "../src/stickers/store.js";

const tempDirs: string[] = [];
const servers: AppServer[] = [];

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function makeBusinessEnv() {
  const dir = mkdtempSync(join(tmpdir(), "hato-app-biz-"));
  tempDirs.push(dir);
  const handle = openDatabase(join(dir, "hato.db"));
  const repo = new HatoRepository(handle.db);
  const eventHub = new AppEventHub(repo.app);
  const identity = loadOrCreateServerIdentity(join(dir, "server-identity.key"));
  const actorLock = new ActorLock();
  const cfg = createDefaultHatoConfig();
  cfg.paths.sqlite = join(dir, "hato.db");

  const stickerStore = new StickerStore(handle.db);
  const stickerService = new StickerService({
    store: stickerStore,
    getHatoConfig: () => cfg,
    getModelRegistry: () => ({} as never),
    getProxyRouter: () => ({} as never),
    getTelegramAdapter: () => null,
  });
  const notebookStore = new NotebookStore(handle.db);
  const notebookService = new NotebookService({
    store: notebookStore,
    getHatoConfig: () => cfg,
    getMemoryStore: () => null,
  });

  let abortedCount = 0;
  const confirmCalls: Array<{ ticketId: string; approved: boolean; token?: string }> = [];
  const stopCalls: string[] = [];

  const mockPersona: IPersonaRuntime = {
    onConfigReloaded() {},
    setLiveTraceTracker() {},
    getBasePersonaPrompt: () => "",
    getActiveTurnOriginChannel: () => "app",
    sendPhotoInActiveTurn: async () => false,
    refreshTranscriptFromDb() {},
    resetSession() {},
    handleIncomingDuringActiveTurn: () => ({ action: "queued" }) as never,
    abortActiveTurn: () => {
      abortedCount++;
      return true;
    },
    handleUserBatch: async (batch, _images, opts) => {
      if (batch.combinedText === "__slow__") {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 2000);
          opts?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            resolve(undefined);
          });
        });
        if (opts?.signal?.aborted) {
          return {
            rawText: "",
            bubbles: [],
            earlyBubbles: [],
            silent: false,
            superseded: false,
            abortedByStop: true,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            toolCalls: [],
            latencyMs: 1,
            ttftMs: 1,
            cacheHitRate: 0,
            tps: null,
          };
        }
      }
      if (batch.combinedText === "__early_and_final__") {
        const early = ["先说一句"];
        if (opts?.sendBubblesToUser) {
          await opts.sendBubblesToUser(early);
        }
        return {
          rawText: "再收尾",
          bubbles: ["再收尾"],
          earlyBubbles: early,
          silent: false,
          superseded: false,
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          toolCalls: [],
          latencyMs: 5,
          ttftMs: 2,
          cacheHitRate: 0,
          tps: 100,
        };
      }
      const reply = `回复:${batch.combinedText || "附件"}`;
      return {
        rawText: reply,
        bubbles: [reply],
        earlyBubbles: [],
        silent: false,
        superseded: false,
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        toolCalls: [],
        latencyMs: 5,
        ttftMs: 2,
        cacheHitRate: 0,
        tps: 100,
      };
    },
    narrateBackgroundEvent: async () => [],
    summarizeCompactionBlock: async () => "",
  };

  const server = new AppServer({
    host: "127.0.0.1",
    port: 0,
    serverVersion: "0.2.0-test",
    canonicalUserId: "owner",
    companionName: "小鸠",
    trustedProxies: ["127.0.0.1", "::1"],
    appRepo: repo.app,
    eventHub,
    serverIdentity: identity,
    mediaMaxUploadMb: 5,
    business: {
      getConfig: () => cfg,
      repo,
      actorLock,
      getPersonaRuntime: () => mockPersona,
      getStickerService: () => stickerService,
      getNotebookService: () => notebookService,
      onConfirmActionDetailed: async (ticketId, approved, token) => {
        confirmCalls.push({ ticketId, approved, token });
        repo.updateTicket(ticketId, { status: approved ? "done" : "cancelled" });
        return {
          outcome: approved ? "approved" : "cancelled",
          message: approved ? "已批准" : "已取消",
        };
      },
      stopTicket: async (_uid, ticketId) => {
        stopCalls.push(ticketId);
        repo.updateTicket(ticketId, { status: "cancelled" });
        return { outcome: "stopped", message: "已中止" };
      },
      dataDir: dir,
    },
  });
  server.start();
  servers.push(server);

  return {
    dir,
    handle,
    repo,
    eventHub,
    identity,
    server,
    getAbortedCount: () => abortedCount,
    confirmCalls,
    stopCalls,
  };
}

afterEach(() => {
  while (servers.length) servers.pop()!.stop();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function pairAndHandshake(env: ReturnType<typeof makeBusinessEnv>, afterSeq = 0) {
  const code = generatePairingCode();
  env.repo.app.createPairingToken({
    canonicalUserId: "owner",
    codeHash: hashPairingCodeHex(code),
    label: "TestApp",
    expiresAt: Date.now() + 60_000,
  });
  const deviceKeys = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
  const pairRes = await fetch(`${env.server.url}/api/app/v1/auth/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      device_name: "TestApp",
      platform: "macos",
      app_version: "0.2.0",
      suite: PQC_SUITE,
      device_ed25519_pk: b64urlEncode(deviceKeys.ed25519Pk),
      device_mldsa65_pk: b64urlEncode(deviceKeys.mldsa65Pk),
    }),
  });
  expect(pairRes.status).toBe(201);
  const pairBody = (await pairRes.json()) as {
    device_id: string;
    server_ed25519_pk: string;
    server_mldsa65_pk: string;
  };

  const wsUrl = env.server.url.replace(/^http/, "ws") + "/api/app/v1/ws";
  const ws = new WebSocket(wsUrl);
  const frames: ServerWsFrame[] = [];
  const waiters: Array<(f: ServerWsFrame) => void> = [];
  ws.onmessage = (ev) => {
    const f = JSON.parse(String(ev.data)) as ServerWsFrame;
    const w = waiters.shift();
    if (w) w(f);
    else frames.push(f);
  };
  const nextFrame = () =>
    frames.length > 0
      ? Promise.resolve(frames.shift()!)
      : new Promise<ServerWsFrame>((resolve) => waiters.push(resolve));

  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(e);
  });

  const clientNonce = randomBytes(32);
  const kem = createEphemeralKem();
  ws.send(
    JSON.stringify({
      type: "auth.hello",
      suite: PQC_SUITE,
      protocol_version: PROTOCOL_VERSION,
      device_id: pairBody.device_id,
      client_nonce: b64urlEncode(clientNonce),
      eph_x25519_pk: b64urlEncode(kem.x25519Pk),
      eph_mlkem768_ek: b64urlEncode(kem.mlkem768Ek),
    }),
  );

  const challenge = (await nextFrame()) as Extract<ServerWsFrame, { type: "auth.challenge" }>;
  expect(challenge.type).toBe("auth.challenge");

  const serverNonce = b64urlDecode(challenge.server_nonce);
  const serverEphX25519Pk = b64urlDecode(challenge.eph_x25519_pk);
  const mlkem768Ct = b64urlDecode(challenge.mlkem768_ct);
  const sharedSecret = decapsulateHybrid(kem, serverEphX25519Pk, mlkem768Ct);
  const host = new URL(env.server.url).host;
  const transcriptHash = buildHandshakeTranscript({
    suite: PQC_SUITE,
    host,
    serverId: env.identity.serverId,
    deviceId: pairBody.device_id,
    clientNonce,
    serverNonce,
    clientEphX25519Pk: kem.x25519Pk,
    clientEphMlkem768Ek: kem.mlkem768Ek,
    serverEphX25519Pk,
    mlkem768Ct,
  });
  const proveSig = signHybrid(deviceKeys, buildClientProveSigningMessage(transcriptHash));
  ws.send(
    JSON.stringify({
      type: "auth.prove",
      sig_ed25519: proveSig.sigEd25519,
      sig_mldsa65: proveSig.sigMldsa65,
      after_seq: afterSeq,
      client: { app_version: "0.2.0", platform: "macos" },
    }),
  );

  const welcome = (await nextFrame()) as Extract<ServerWsFrame, { type: "auth.welcome" }>;
  expect(welcome.type).toBe("auth.welcome");
  const sessionKey = deriveSessionKey(sharedSecret, clientNonce, serverNonce, transcriptHash);
  const bearerToken = deriveEpochBearerToken(sessionKey, welcome.session_id, welcome.session_epoch);

  const waitForType = async <T extends ServerWsFrame["type"]>(
    type: T,
    timeoutMs = 3000,
  ): Promise<Extract<ServerWsFrame, { type: T }>> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = frames.findIndex((f) => f.type === type);
      if (idx >= 0) return frames.splice(idx, 1)[0] as Extract<ServerWsFrame, { type: T }>;
      const f = await new Promise<ServerWsFrame | null>((resolve) => {
        const timer = setTimeout(() => {
          const pos = waiters.indexOf(onFrame);
          if (pos >= 0) waiters.splice(pos, 1);
          resolve(null);
        }, Math.max(20, deadline - Date.now()));
        const onFrame = (frame: ServerWsFrame) => {
          clearTimeout(timer);
          resolve(frame);
        };
        waiters.push(onFrame);
      });
      if (!f) break;
      if (f.type === type) return f as Extract<ServerWsFrame, { type: T }>;
      frames.push(f);
    }
    throw new Error(`Timed out waiting for WS frame ${type}`);
  };

  return {
    ws,
    welcome,
    bearerToken,
    authHeaders: { Authorization: `Bearer ${bearerToken}` },
    waitForType,
  };
}

describe("Phase 1.1 App business REST & WS API", () => {
  test("profile, unified timeline pagination (zero sessionId leak), and auth.welcome snapshot", async () => {
    const env = makeBusinessEnv();
    env.repo.appendRawMessage({ canonicalUserId: "owner", channel: "qq", role: "user", content: "qq 1", createdAt: 1000 });
    env.repo.appendRawMessage({ canonicalUserId: "owner", channel: "tg", role: "assistant", content: "tg 2", createdAt: 2000 });
    env.repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "app",
      role: "executed_event",
      content: "[工单 t1 · test] (done): 内部日志",
      createdAt: 2500,
    });
    env.repo.appendRawMessage({ canonicalUserId: "owner", channel: "app", role: "user", content: "app 3", createdAt: 3000 });

    env.repo.createTicket({
      id: "t_confirm_1",
      canonicalUserId: "owner",
      status: "awaiting_confirm",
      backend: "confirmation",
      briefTitle: "修改配置",
      originChannel: "qq",
      progressNote: "等待确认",
    });
    env.repo.updateTicket("t_confirm_1", {
      resultJson: JSON.stringify({ confirm_token: "tk_123", confirm_action: "确认修改？", tier: 2 }),
    });
    env.repo.app.createFeedItem({
      canonicalUserId: "owner",
      kind: "briefing",
      title: "早报",
      summary: "今日摘要",
    });

    const client = await pairAndHandshake(env);
    expect(client.welcome.active_tasks.length).toBe(1);
    expect(client.welcome.pending_confirmations.length).toBe(1);
    expect(client.welcome.pending_confirmations[0]?.confirm_token).toBe("tk_123");
    expect(client.welcome.unread_feed_count).toBe(1);

    const profileRes = await fetch(`${env.server.url}/api/app/v1/profile`, { headers: client.authHeaders });
    expect(profileRes.status).toBe(200);
    const profile = (await profileRes.json()) as AppProfileResponse;
    expect(profile.companion.name).toBe("小鸠");
    expect(profile.companion.status).toBe("working");
    expect(profile.unread_feed_count).toBe(1);

    const page1Res = await fetch(`${env.server.url}/api/app/v1/timeline?limit=2`, { headers: client.authHeaders });
    expect(page1Res.status).toBe(200);
    const page1Raw = await page1Res.text();
    expect(page1Raw).not.toContain("sessionId");
    const page1 = JSON.parse(page1Raw) as AppTimelineResponse;
    expect(page1.messages.map((m) => m.bubbles[0])).toEqual(["tg 2", "app 3"]);
    expect(page1.has_more).toBe(true);
    expect(page1.next_before_id).toBeTruthy();

    const page2Res = await fetch(
      `${env.server.url}/api/app/v1/timeline?limit=2&before_id=${encodeURIComponent(page1.next_before_id!)}`,
      { headers: client.authHeaders },
    );
    const page2 = (await page2Res.json()) as AppTimelineResponse;
    expect(page2.messages.map((m) => m.bubbles[0])).toEqual(["qq 1"]);

    client.ws.close();
  });

  test("media upload & download supports Bearer, cookie, ETag 304, Range 206, and sandbox headers", async () => {
    const env = makeBusinessEnv();
    const client = await pairAndHandshake(env);

    const form = new FormData();
    form.append("file", new File([PNG_1X1], "dot.png", { type: "image/png" }));
    const uploadRes = await fetch(`${env.server.url}/api/app/v1/media/upload`, {
      method: "POST",
      headers: client.authHeaders,
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const { media } = (await uploadRes.json()) as { media: AppMediaRef };
    expect(media.kind).toBe("image");
    expect(media.mime_type).toBe("image/png");

    // Unauth rejected
    const unauth = await fetch(`${env.server.url}/api/app/v1/media/${media.media_id}`);
    expect(unauth.status).toBe(401);

    // Bearer + headers
    const dl = await fetch(`${env.server.url}/api/app/v1/media/${media.media_id}`, { headers: client.authHeaders });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dl.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    const etag = dl.headers.get("etag")!;
    expect(etag).toBeTruthy();

    // 304 Not Modified
    const notMod = await fetch(`${env.server.url}/api/app/v1/media/${media.media_id}`, {
      headers: { ...client.authHeaders, "If-None-Match": etag },
    });
    expect(notMod.status).toBe(304);

    // 206 Range
    const partial = await fetch(`${env.server.url}/api/app/v1/media/${media.media_id}`, {
      headers: { ...client.authHeaders, Range: "bytes=0-7" },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toMatch(/^bytes 0-7\/\d+$/);
    expect((await partial.arrayBuffer()).byteLength).toBe(8);

    // Cookie auth
    const cookieRes = await fetch(`${env.server.url}/api/app/v1/auth/session-cookie`, {
      method: "POST",
      headers: client.authHeaders,
    });
    const cookiePair = (cookieRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const cookieDl = await fetch(`${env.server.url}/api/app/v1/media/${media.media_id}`, {
      headers: { Cookie: cookiePair },
    });
    expect(cookieDl.status).toBe(200);

    client.ws.close();
  });

  test("idempotent HTTP send, WS chat.send/turn events, and chat.stop", async () => {
    const env = makeBusinessEnv();
    const client = await pairAndHandshake(env);

    // HTTP idempotency
    const r1 = await fetch(`${env.server.url}/api/app/v1/messages`, {
      method: "POST",
      headers: { ...client.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ client_msg_id: "cmsg_1", text: "你好" }),
    });
    expect(r1.status).toBe(202);
    const b1 = (await r1.json()) as AppSendMessageResponse;

    const r2 = await fetch(`${env.server.url}/api/app/v1/messages`, {
      method: "POST",
      headers: { ...client.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ client_msg_id: "cmsg_1", text: "你好" }),
    });
    const b2 = (await r2.json()) as AppSendMessageResponse;
    expect(b2.turn_id).toBe(b1.turn_id);
    expect(b2.message.id).toBe(b1.message.id);

    const finished1 = await client.waitForType("turn.finished");
    expect(finished1.turn_id).toBe(b1.turn_id);

    // WS chat.send + chat.stop
    client.ws.send(JSON.stringify({ type: "chat.send", client_msg_id: "cmsg_slow", text: "__slow__" }));
    const ack = await client.waitForType("chat.ack");
    expect(ack.accepted).toBe(true);
    await client.waitForType("turn.started");

    client.ws.send(JSON.stringify({ type: "chat.stop", turn_id: ack.turn_id! }));
    const aborted = await client.waitForType("turn.aborted");
    expect(aborted.turn_id).toBe(ack.turn_id!);
    expect(env.getAbortedCount()).toBeGreaterThanOrEqual(1);

    client.ws.close();
  });

  test("tasks/confirmations/stickers/library/feed CRUD & durable events", async () => {
    const env = makeBusinessEnv();
    const client = await pairAndHandshake(env);

    // Confirm card + abort task
    env.repo.createTicket({
      id: "t_conf",
      canonicalUserId: "owner",
      status: "awaiting_confirm",
      backend: "confirmation",
      briefTitle: "危险操作",
      originChannel: "app",
    });
    env.repo.updateTicket("t_conf", {
      resultJson: JSON.stringify({ confirm_token: "tok99", confirm_action: "删除?" }),
    });
    env.repo.createTicket({
      id: "t_run",
      canonicalUserId: "owner",
      status: "running",
      backend: "builtin-pi",
      briefTitle: "长任务",
      originChannel: "app",
    });

    const activeRes = await fetch(`${env.server.url}/api/app/v1/tasks/active`, { headers: client.authHeaders });
    const active = (await activeRes.json()) as AppActiveTasksResponse;
    expect(active.active_tasks.length).toBe(2);
    expect(active.pending_confirmations.length).toBe(1);

    const confRes = await fetch(`${env.server.url}/api/app/v1/confirmations/t_conf/respond`, {
      method: "POST",
      headers: { ...client.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true, confirm_token: "tok99" }),
    });
    expect(confRes.status).toBe(200);
    expect(env.confirmCalls).toEqual([{ ticketId: "t_conf", approved: true, token: "tok99" }]);
    const resolvedEv = await client.waitForType("confirm.resolved");
    expect(resolvedEv.ticket_id).toBe("t_conf");
    expect(resolvedEv.outcome).toBe("approved");

    const abortRes = await fetch(`${env.server.url}/api/app/v1/tasks/t_run/abort`, {
      method: "POST",
      headers: client.authHeaders,
    });
    expect(abortRes.status).toBe(200);
    expect(env.stopCalls).toEqual(["t_run"]);

    // Upload image once for stickers & library
    const form = new FormData();
    form.append("file", new File([PNG_1X1], "art.png", { type: "image/png" }));
    const up = await fetch(`${env.server.url}/api/app/v1/media/upload`, {
      method: "POST",
      headers: client.authHeaders,
      body: form,
    });
    const { media } = (await up.json()) as { media: AppMediaRef };

    // Stickers CRUD
    const stCreate = await fetch(`${env.server.url}/api/app/v1/stickers`, {
      method: "POST",
      headers: { ...client.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ media_id: media.media_id, note: "开心" }),
    });
    expect(stCreate.status).toBe(201);
    const { sticker } = (await stCreate.json()) as { sticker: { id: string } };
    const stList = (await (
      await fetch(`${env.server.url}/api/app/v1/stickers`, { headers: client.authHeaders })
    ).json()) as AppStickerListResponse;
    expect(stList.stickers.some((s) => s.id === sticker.id)).toBe(true);
    const stDel = await fetch(`${env.server.url}/api/app/v1/stickers/${sticker.id}`, {
      method: "DELETE",
      headers: client.authHeaders,
    });
    expect(stDel.status).toBe(200);

    // Library CRUD
    const libCreate = await fetch(`${env.server.url}/api/app/v1/library`, {
      method: "POST",
      headers: { ...client.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "作品一",
        summary: "测试作品",
        content: "# 标题",
        tags: ["art"],
        media_id: media.media_id,
      }),
    });
    expect(libCreate.status).toBe(201);
    const { item: libItem } = (await libCreate.json()) as { item: { id: string } };
    const libList = (await (
      await fetch(`${env.server.url}/api/app/v1/library?tag=art`, { headers: client.authHeaders })
    ).json()) as AppLibraryListResponse;
    expect(libList.items.some((x) => x.id === libItem.id)).toBe(true);
    const libPatch = await fetch(`${env.server.url}/api/app/v1/library/${libItem.id}`, {
      method: "PATCH",
      headers: { ...client.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "作品一（改）" }),
    });
    expect(libPatch.status).toBe(200);
    const libDel = await fetch(`${env.server.url}/api/app/v1/library/${libItem.id}`, {
      method: "DELETE",
      headers: client.authHeaders,
    });
    expect(libDel.status).toBe(200);

    // Feed read / archive / read-all
    const f1 = env.repo.app.createFeedItem({ canonicalUserId: "owner", kind: "event", title: "f1", summary: "s1" });
    env.repo.app.createFeedItem({ canonicalUserId: "owner", kind: "event", title: "f2", summary: "s2" });
    const feed1 = (await (
      await fetch(`${env.server.url}/api/app/v1/feed`, { headers: client.authHeaders })
    ).json()) as AppFeedListResponse;
    expect(feed1.unread_count).toBe(2);
    expect(feed1.items.length).toBe(2);

    await fetch(`${env.server.url}/api/app/v1/feed/${f1.id}/read`, { method: "POST", headers: client.authHeaders });
    const readAll = (await (
      await fetch(`${env.server.url}/api/app/v1/feed/read-all`, {
        method: "POST",
        headers: { ...client.authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).json()) as { unread_count: number };
    expect(readAll.unread_count).toBe(0);

    await fetch(`${env.server.url}/api/app/v1/feed/${f1.id}/archive`, {
      method: "POST",
      headers: { ...client.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ archived: true }),
    });
    const archivedList = (await (
      await fetch(`${env.server.url}/api/app/v1/feed?filter=archived`, { headers: client.authHeaders })
    ).json()) as AppFeedListResponse;
    expect(archivedList.items.map((x) => x.id)).toEqual([f1.id]);

    // Regression: feed/read-all allows empty body (200) and rejects malformed JSON (400)
    const emptyReadAll = await fetch(`${env.server.url}/api/app/v1/feed/read-all`, {
      method: "POST",
      headers: client.authHeaders,
    });
    expect(emptyReadAll.status).toBe(200);
    const badReadAll = await fetch(`${env.server.url}/api/app/v1/feed/read-all`, {
      method: "POST",
      headers: { ...client.authHeaders, "Content-Type": "application/json" },
      body: "{bad-json",
    });
    expect(badReadAll.status).toBe(400);

    client.ws.close();
  });

  test("regression: toAppMediaRef reports has_thumb honestly", async () => {
    const { toAppMediaRef } = await import("../src/app-sync/mappers.js");
    const base = {
      id: "m_1",
      canonicalUserId: "owner",
      sourceType: "message",
      sourceId: "s_1",
      kind: "image",
      filename: "pic.png",
      mimeType: "image/png",
      byteSize: 123,
      width: 100,
      height: 100,
      durationMs: null,
      sha256: "abc",
      localPath: "/tmp/pic.png",
      thumbPath: null as string | null,
      createdAt: 1000,
    };
    expect(toAppMediaRef(base).has_thumb).toBe(true);
    expect(toAppMediaRef({ ...base, mimeType: "image/gif" }).has_thumb).toBe(false);
    expect(toAppMediaRef({ ...base, thumbPath: "/tmp/pic.thumb.png" }).has_thumb).toBe(true);
  });

  test("regression: media download blocks sensitive .env, supports suffix Range, rejects bad Range with 416, and forces attachment on SVG/HTML", async () => {
    const env = makeBusinessEnv();
    const client = await pairAndHandshake(env);

    // 1. Sensitive .env file registered directly in DB must return 403
    const envFile = join(env.dir, ".env");
    writeFileSync(envFile, "SECRET=123\n");
    const envMedia = env.repo.app.registerMedia({
      canonicalUserId: "owner",
      sourceType: "message",
      sourceId: "s_env",
      kind: "file",
      filename: ".env",
      mimeType: "text/plain",
      byteSize: 11,
      sha256: "0".repeat(64),
      localPath: envFile,
    });
    const envRes = await fetch(`${env.server.url}/api/app/v1/media/${envMedia.id}`, {
      headers: client.authHeaders,
    });
    expect(envRes.status).toBe(403);

    // 2. Suffix Range bytes=-4 and empty bytes=- -> 416
    const txtFile = join(env.dir, "hello.txt");
    writeFileSync(txtFile, "0123456789");
    const txtMedia = env.repo.app.registerMedia({
      canonicalUserId: "owner",
      sourceType: "message",
      sourceId: "s_txt",
      kind: "file",
      filename: "hello.txt",
      mimeType: "text/plain",
      byteSize: 10,
      sha256: "1".repeat(64),
      localPath: txtFile,
    });
    const suffixRes = await fetch(`${env.server.url}/api/app/v1/media/${txtMedia.id}`, {
      headers: { ...client.authHeaders, Range: "bytes=-4" },
    });
    expect(suffixRes.status).toBe(206);
    expect(await suffixRes.text()).toBe("6789");
    const badRangeRes = await fetch(`${env.server.url}/api/app/v1/media/${txtMedia.id}`, {
      headers: { ...client.authHeaders, Range: "bytes=-" },
    });
    expect(badRangeRes.status).toBe(416);

    // 3. Unsafe SVG/HTML MIME forced to application/octet-stream + attachment
    const svgFile = join(env.dir, "xss.svg");
    writeFileSync(svgFile, "<svg onload=alert(1)></svg>");
    const svgMedia = env.repo.app.registerMedia({
      canonicalUserId: "owner",
      sourceType: "message",
      sourceId: "s_svg",
      kind: "file",
      filename: "xss.svg",
      mimeType: "image/svg+xml",
      byteSize: 27,
      sha256: "2".repeat(64),
      localPath: svgFile,
    });
    const svgRes = await fetch(`${env.server.url}/api/app/v1/media/${svgMedia.id}`, {
      headers: client.authHeaders,
    });
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgRes.headers.get("content-disposition")).toContain("attachment");

    client.ws.close();
  });

  test("round2: needs_input resume reuses persisted App message without unique-index failure", () => {
    const env = makeBusinessEnv();
    const userMsg = env.repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "app",
      platformMsgId: "c_resume_1",
      role: "user",
      content: "继续执行，参数用 42",
    });
    const ticket = env.repo.createTicket({
      canonicalUserId: "owner",
      backend: "builtin-pi",
      briefTitle: "等待补充参数",
      originChannel: "app",
      status: "needs_input",
      contextFromMsgId: userMsg.id,
      contextToMsgId: null,
    });
    const claimed = env.repo.claimNeedsInputTicket({
      ticketId: ticket.id,
      canonicalUserId: "owner",
      expectedUpdatedAt: ticket.updatedAt,
      expectedResultJson: ticket.resultJson ?? null,
      expectedContextToMsgId: null,
      existingReplyMsgId: userMsg.id,
      replyMessage: {
        channel: "app",
        platformMsgId: "c_resume_1",
        content: "继续执行，参数用 42",
      },
    });
    expect(claimed).not.toBeNull();
    expect(claimed!.ticket.status).toBe("routing");
    expect(claimed!.ticket.contextToMsgId).toBe(userMsg.id);
    expect(claimed!.replyMessage.id).toBe(userMsg.id);
    const matchingRows = env.handle.sqlite
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM raw_messages WHERE platform_msg_id = 'c_resume_1'")
      .get();
    expect(matchingRows?.c).toBe(1);
  });

  test("round2: early bubble and trailing final bubble both emit turn.bubble_commit in order", async () => {
    const env = makeBusinessEnv();
    const client = await pairAndHandshake(env);

    client.ws.send(
      JSON.stringify({
        type: "chat.send",
        client_msg_id: "c_early_final",
        thread_id: "main",
        text: "__early_and_final__",
      }),
    );

    const firstCommit = await client.waitForType("turn.bubble_commit");
    const secondCommit = await client.waitForType("turn.bubble_commit");
    await client.waitForType("turn.finished");
    expect([
      { bubble_index: firstCommit.bubble_index, text: firstCommit.text },
      { bubble_index: secondCommit.bubble_index, text: secondCommit.text },
    ]).toEqual([
      { bubble_index: 0, text: "先说一句" },
      { bubble_index: 1, text: "再收尾" },
    ]);

    client.ws.close();
  });

  test("round2: executeConfirmRespond and executeTaskAbort reject tickets owned by another user", async () => {
    const env = makeBusinessEnv();
    const foreignTicket = env.repo.createTicket({
      canonicalUserId: "other-owner",
      backend: "confirmation",
      briefTitle: "他人审批",
      originChannel: "app",
      status: "awaiting_confirm",
      resultJson: JSON.stringify({ confirm_token: "tok_1" }),
    });
    let confirmInvoked = false;
    let stopInvoked = false;
    const deps = {
      getConfig: () => createDefaultHatoConfig(),
      repo: env.repo,
      actorLock: new ActorLock(),
      getPersonaRuntime: () => ({} as never),
      getStickerService: () => ({} as never),
      getNotebookService: () => ({} as never),
      onConfirmActionDetailed: async () => {
        confirmInvoked = true;
        return { outcome: "approved" as const, message: "ok" };
      },
      stopTicket: async () => {
        stopInvoked = true;
        return { outcome: "stopped" as const, message: "ok" };
      },
      dataDir: env.dir,
    };

    const confirmRes = await executeConfirmRespond({
      business: deps,
      eventHub: env.eventHub,
      canonicalUserId: "owner",
      ticketId: foreignTicket.id,
      approved: true,
      confirmToken: "tok_1",
    });
    expect(confirmRes.ok).toBe(false);
    expect(confirmRes.outcome).toBe("failed");
    expect(confirmInvoked).toBe(false);

    const abortRes = await executeTaskAbort({
      business: deps,
      eventHub: env.eventHub,
      canonicalUserId: "owner",
      ticketId: foreignTicket.id,
    });
    expect(abortRes.ok).toBe(false);
    expect(abortRes.outcome).toBe("not_found");
    expect(stopInvoked).toBe(false);
  });
});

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
  buildServerChallengeSigningMessage,
  decapsulateHybrid,
  deriveEpochBearerToken,
  deriveHybridIdentityKeypair,
  deriveSessionKey,
  createEphemeralKem,
  generateHybridIdentitySeed,
  generatePairingCode,
  hashPairingCodeHex,
  randomBytes,
  signHybrid,
  verifyHybrid,
  type ServerWsFrame,
} from "@hato/protocol";
import { AppEventHub } from "../src/app-sync/event-hub.js";
import { LiveTurnBridge } from "../src/app-sync/live-turn-bridge.js";
import { toAppMessage } from "../src/app-sync/mappers.js";
import { createAuditedPhotoSender } from "../src/app-sync/omnichannel-projector.js";
import { ActorLock, EventBus } from "../src/bus/actor-bus.js";
import { registerBusEventHandlers } from "../src/bootstrap/ticket-notifier.js";
import type { OutboundRouter } from "../src/bootstrap/outbound-router.js";
import type { HatoConfig } from "../src/config/app.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { deliverTicketFiles } from "../src/dispatch/artifact-delivery.js";
import { resolveImOutboundTarget } from "../src/dispatch/proactive-care.js";
import { ConfirmationService } from "../src/gateway/confirmation.js";
import { TurnOrchestrator } from "../src/gateway/turn-orchestrator.js";
import type { ChannelAdapter, InboundBatch } from "../src/gateway/types.js";
import type { IPersonaRuntime } from "../src/persona/runtime-interface.js";
import { AppServer } from "../src/server/app-server.js";
import { loadOrCreateServerIdentity } from "../src/server/pqc-identity.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const tempDirs: string[] = [];
const servers: AppServer[] = [];

function createFrameQueue(ws: WebSocket) {
  const frames: ServerWsFrame[] = [];
  const waiters: Array<(f: ServerWsFrame) => void> = [];
  ws.addEventListener("message", (ev) => {
    const frame = JSON.parse(String(ev.data)) as ServerWsFrame;
    const w = waiters.shift();
    if (w) w(frame);
    else frames.push(frame);
  });
  return {
    nextFrame(timeoutMs = 3000): Promise<ServerWsFrame> {
      const f = frames.shift();
      if (f) return Promise.resolve(f);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WS frame")), timeoutMs);
        waiters.push((frame) => {
          clearTimeout(timer);
          resolve(frame);
        });
      });
    },
    async waitForType<T extends ServerWsFrame["type"]>(
      type: T,
      timeoutMs = 3000,
    ): Promise<Extract<ServerWsFrame, { type: T }>> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const f = await this.nextFrame(Math.max(50, deadline - Date.now()));
        if (f.type === type) return f as Extract<ServerWsFrame, { type: T }>;
      }
      throw new Error(`Timed out waiting for frame type=${type}`);
    },
  };
}

function makeEnv(personaOverrides?: Partial<IPersonaRuntime>) {
  const dir = mkdtempSync(join(tmpdir(), "hato-omni-"));
  tempDirs.push(dir);
  const handle = openDatabase(join(dir, "hato.db"));
  const repo = new HatoRepository(handle.db);
  repo.ensureOwner({
    canonicalUserId: "owner",
    tgUserId: "tg_1",
    qqOpenId: "qq_1",
    timezone: "Asia/Shanghai",
    proactiveChannel: "last_active",
  });
  const cfg: HatoConfig = createDefaultHatoConfig();
  cfg.paths.sqlite = join(dir, "hato.db");
  cfg.paths.workspaces_dir = dir;
  const eventHub = new AppEventHub(repo.app);
  const liveTurnBridge = new LiveTurnBridge();
  const identity = loadOrCreateServerIdentity(join(dir, "server-identity.key"));
  const actorLock = new ActorLock();

  const persona: IPersonaRuntime = {
    onConfigReloaded() {},
    setLiveTraceTracker() {},
    getBasePersonaPrompt: () => "test",
    getActiveTurnOriginChannel: () => "app",
    sendPhotoInActiveTurn: async () => true,
    refreshTranscriptFromDb() {},
    resetSession() {},
    handleIncomingDuringActiveTurn: () => ({ action: "none" }),
    abortActiveTurn: () => false,
    handleUserBatch: async (_batch, _imgs, opts) => {
      opts?.onActivityPhase?.("working", "正在调用 search");
      opts?.onTextDelta?.("你");
      opts?.onTextDelta?.("好");
      return {
        bubbles: ["你好"],
        rawText: "你好",
        earlyBubbles: [],
        silent: false,
        superseded: false,
        abortedByStop: false,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd: 0 },
        toolCalls: [],
        dispatchedTicketIds: [],
        durationMs: 1,
        steps: 1,
        contextTokens: 0,
      } as never;
    },
    narrateBackgroundEvent: async () => ["任务已完成"],
    summarizeCompactionBlock: async () => "",
    ...personaOverrides,
  };

  const server = new AppServer({
    host: "127.0.0.1",
    port: 0,
    serverVersion: "0.2.0",
    canonicalUserId: "owner",
    companionName: "小鸠",
    trustedProxies: ["127.0.0.1"],
    appRepo: repo.app,
    eventHub,
    liveTurnBridge,
    serverIdentity: identity,
    business: {
      getConfig: () => cfg,
      repo,
      actorLock,
      getPersonaRuntime: () => persona,
      dataDir: dir,
    },
  });
  server.start();
  servers.push(server);

  return { dir, handle, repo, cfg, eventHub, liveTurnBridge, identity, actorLock, persona, server };
}

async function pairAndConnect(env: ReturnType<typeof makeEnv>) {
  const code = generatePairingCode();
  env.repo.app.createPairingToken({
    canonicalUserId: "owner",
    codeHash: hashPairingCodeHex(code),
    label: "OmniApp",
    expiresAt: Date.now() + 60_000,
  });
  const deviceKeys = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
  const pairRes = await fetch(`${env.server.url}/api/app/v1/auth/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      device_name: "OmniApp",
      platform: "macos",
      app_version: "0.2.0",
      suite: PQC_SUITE,
      device_ed25519_pk: b64urlEncode(deviceKeys.ed25519Pk),
      device_mldsa65_pk: b64urlEncode(deviceKeys.mldsa65Pk),
    }),
  });
  const pairBody = (await pairRes.json()) as {
    device_id: string;
    server_id: string;
    server_ed25519_pk: string;
    server_mldsa65_pk: string;
  };
  const host = `127.0.0.1:${env.server.port}`;
  const ws = new WebSocket(`ws://${host}/api/app/v1/ws`);
  const q = createFrameQueue(ws);
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res(), { once: true });
    ws.addEventListener("error", (e) => rej(e), { once: true });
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
  const challenge = await q.waitForType("auth.challenge");
  const serverNonce = b64urlDecode(challenge.server_nonce);
  const serverEphX = b64urlDecode(challenge.eph_x25519_pk);
  const mlkemCt = b64urlDecode(challenge.mlkem768_ct);
  const transcript = buildHandshakeTranscript({
    suite: PQC_SUITE,
    host,
    serverId: pairBody.server_id,
    deviceId: pairBody.device_id,
    clientNonce,
    serverNonce,
    clientEphX25519Pk: kem.x25519Pk,
    clientEphMlkem768Ek: kem.mlkem768Ek,
    serverEphX25519Pk: serverEphX,
    mlkem768Ct: mlkemCt,
  });
  expect(
    verifyHybrid(
      {
        ed25519Pk: b64urlDecode(pairBody.server_ed25519_pk),
        mldsa65Pk: b64urlDecode(pairBody.server_mldsa65_pk),
      },
      buildServerChallengeSigningMessage(transcript),
      { sigEd25519: challenge.sig_ed25519, sigMldsa65: challenge.sig_mldsa65 },
    ),
  ).toBe(true);
  const ss = decapsulateHybrid(kem, serverEphX, mlkemCt);
  const sessionKey = deriveSessionKey(ss, clientNonce, serverNonce, transcript);
  const sigs = signHybrid(deviceKeys, buildClientProveSigningMessage(transcript));
  ws.send(
    JSON.stringify({
      type: "auth.prove",
      sig_ed25519: sigs.sigEd25519,
      sig_mldsa65: sigs.sigMldsa65,
      after_seq: 0,
      client: { app_version: "0.2.0", platform: "macos" },
    }),
  );
  const welcome = await q.waitForType("auth.welcome");
  await q.waitForType("sync.caught_up");
  const bearerToken = deriveEpochBearerToken(sessionKey, welcome.session_id, welcome.session_epoch);
  return { ws, q, welcome, authHeaders: { Authorization: `Bearer ${bearerToken}` } };
}

afterEach(() => {
  while (servers.length) servers.pop()!.stop();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Milestone 1.3 omnichannel real-time sync", () => {
  test("Gap 1 & Gap 2: write-time app_media registration, pure-read toAppMessage, audited photo, and artifact delivery", async () => {
    const env = makeEnv();
    const client = await pairAndConnect(env);

    // Gap 1: QQ inbound image auto-registers app_media at write time and projects to App WS
    const imgPath = join(env.dir, "inbound_qq.png");
    writeFileSync(imgPath, PNG_1X1);
    const saved = env.repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "qq",
      role: "user",
      content: "看看这张图",
      attachments: [{ kind: "image", localPath: imgPath, mimeType: "image/png", filename: "inbound_qq.png" }],
    });
    expect(saved.attachments[0]?.mediaId).toBeTruthy();

    const createdEv = await client.q.waitForType("message.created");
    expect(createdEv.message.origin_channel).toBe("qq");
    expect(createdEv.message.attachments[0]?.media_id).toBe(saved.attachments[0]!.mediaId!);

    const dl = await fetch(`${env.server.url}/api/app/v1/media/${saved.attachments[0]!.mediaId!}`, {
      headers: client.authHeaders,
    });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("image/png");

    // Verify toAppMessage is pure read (unregistered localPath is NOT lazily inserted)
    const orphanPath = join(env.dir, "orphan.png");
    writeFileSync(orphanPath, PNG_1X1);
    const mediaBefore = env.repo.app.listMediaBySource("owner", "message", "msg_orphan");
    const pureMsg = toAppMessage(
      {
        id: "msg_orphan",
        canonicalUserId: "owner",
        channel: "tg",
        platformMsgId: null,
        replyToId: null,
        role: "user",
        content: "hi",
        attachments: [{ kind: "image", localPath: orphanPath }],
        createdAt: Date.now(),
      },
      {
        appRepo: env.repo.app,
        bubbleCfg: { enabled: true, maxPerTurn: 4, delimiter: "\n\n" },
      },
    );
    expect(pureMsg.attachments).toEqual([]);
    expect(env.repo.app.listMediaBySource("owner", "message", "msg_orphan").length).toBe(mediaBefore.length);

    // Gap 2: createAuditedPhotoSender saves outbound QQ photo, registers app_media, broadcasts to App
    const imPhotos: Buffer[] = [];
    const auditedPhoto = createAuditedPhotoSender({
      repo: env.repo,
      dataDir: env.dir,
      canonicalUserId: "owner",
      channel: "qq",
      imSendPhoto: async (buf) => {
        imPhotos.push(buf);
      },
    });
    await auditedPhoto(PNG_1X1, "生成的图片");
    expect(imPhotos.length).toBe(1);
    const photoEv = await client.q.waitForType("message.created");
    expect(photoEv.message.origin_channel).toBe("qq");
    expect(photoEv.message.attachments[0]?.kind).toBe("image");

    // Gap 2: deliverTicketFiles for App (outbound = null) persists attachment & broadcasts
    const artifactPath = join(env.dir, "report.txt");
    writeFileSync(artifactPath, "hello artifact", "utf-8");
    const deliveredCount = await deliverTicketFiles({
      ticketId: "t_art_1",
      canonicalUserId: "owner",
      outbound: null,
      artifacts: [{ path: artifactPath, filename: "report.txt", send_as: "file" }],
      confirmationService: { requestConfirm: async () => ({ ticketId: "t_c", status: "awaiting_confirm" }) } as unknown as ConfirmationService,
      repo: env.repo,
    });
    expect(deliveredCount).toBe(1);
    const artEv = await client.q.waitForType("message.created");
    expect(artEv.message.origin_channel).toBe("app");
    expect(artEv.message.attachments[0]?.filename).toBe("report.txt");

    client.ws.close();
  });

  test("Gap 3 & Gap 5: QQ ticket verbatim_blocks persist to App, confirm resolves across channels, and Feed + 3-channel last_active work", async () => {
    const env = makeEnv();
    const client = await pairAndConnect(env);
    const bus = new EventBus();
    const sentTexts: string[] = [];
    const fakeQqAdapter: ChannelAdapter = {
      capabilities: { channel: "qq", supportsInlineConfirm: true, supportsDirectFileUpload: true },
      start: async () => {},
      stop: async () => {},
      sendText: async (_t, text) => {
        sentTexts.push(text);
        return "qq_msg_1";
      },
      sendBubbles: async (_t, bubbles) => {
        sentTexts.push(...bubbles);
        return bubbles.map((_, i) => `qq_b_${i}`);
      },
    };
    const outboundRouter: OutboundRouter = {
      resolveTgTarget: () => null,
      resolveQqTarget: () => "qq_1",
      resolveStrictOutboundTarget: () => ({ channel: "qq", adapter: fakeQqAdapter, targetId: "qq_1" }),
      resolveOutboundTarget: () => ({ channel: "qq", adapter: fakeQqAdapter, targetId: "qq_1" }),
      deliverBubblesWithFallback: async (_out, bubbles) => {
        sentTexts.push(...bubbles);
        return { deliveredChannel: "qq", sentIds: ["qq_b_0"] };
      },
    };
    const confirmationService = new ConfirmationService({ repo: env.repo, bus });

    registerBusEventHandlers({
      bus,
      actorLock: env.actorLock,
      repo: env.repo,
      getConfig: () => env.cfg,
      getPersonaRuntime: () => env.persona,
      getTurnOrchestrator: () => ({} as TurnOrchestrator),
      getWebConsoleServer: () => null,
      confirmationService,
      outboundRouter,
      narrationSentFilesByTarget: new Map(),
      dataDir: env.dir,
      publishFeedItem: (input) => env.server.getProjector()?.publishFeedItem(input),
    });

    // Gap 5: Ticket lifecycle projects task.card.upsert -> confirm.required -> confirm.resolved
    env.repo.createTicket({
      id: "t_omni_1",
      canonicalUserId: "owner",
      status: "awaiting_confirm",
      backend: "confirmation",
      briefTitle: "修改配置",
      originChannel: "qq",
      progressNote: "等待确认",
    });
    const taskEv = await client.q.waitForType("task.card.upsert");
    expect(taskEv.task.ticket_id).toBe("t_omni_1");
    const confirmEv = await client.q.waitForType("confirm.required");
    expect(confirmEv.confirm.ticket_id).toBe("t_omni_1");

    env.repo.transitionTicketStatus("t_omni_1", {
      fromStatuses: ["awaiting_confirm"],
      toStatus: "done",
      patch: { progressNote: "已完成确认" },
    });
    const resolvedEv = await client.q.waitForType("confirm.resolved");
    expect(resolvedEv.ticket_id).toBe("t_omni_1");
    expect(resolvedEv.outcome).toBe("approved");

    // Gap 3: ticket_result with code verbatim_block delivered to QQ ALSO persists to App + Feed
    bus.emit({
      type: "ticket_result",
      canonicalUserId: "owner",
      originChannel: "qq",
      briefTitle: "修复 BUG",
      result: {
        ticket_id: "t_omni_1",
        status: "done",
        narration_hint: "已修复问题",
        caveats: [],
        required_secrets: [],
        artifacts: [],
        verbatim_blocks: [{ title: "git diff", format: "code", content: "+const fixed = true;" }],
      },
    });
    const verbEv = await client.q.waitForType("message.created");
    expect(verbEv.message.origin_channel).toBe("qq");
    expect(verbEv.message.bubbles[0]).toContain("+const fixed = true;");
    const feedEv = await client.q.waitForType("feed.item.created");
    expect(feedEv.item.origin_channel).toBe("qq");
    expect(feedEv.item.title).toBe("修复 BUG");

    // Three-channel last_active routing: when lastActiveChannel === "app", resolveImOutboundTarget returns null
    const imTarget = resolveImOutboundTarget({
      preferredChannel: "last_active",
      hatoConfig: env.cfg,
      lastActiveChannel: "app",
      lastActiveImChannel: "qq",
      tg: { adapter: null, targetId: null },
      qq: { adapter: fakeQqAdapter, targetId: "qq_1", online: true },
    });
    expect(imTarget).toBeNull();

    client.ws.close();
  });

  test("Gap 4: TurnOrchestrator streams live QQ turn events to App WS", async () => {
    const env = makeEnv();
    const client = await pairAndConnect(env);
    const fakeQqAdapter: ChannelAdapter = {
      capabilities: { channel: "qq", supportsInlineConfirm: true, supportsDirectFileUpload: true },
      start: async () => {},
      stop: async () => {},
      sendText: async () => "qq_1",
      sendBubbles: async (_t, bubbles) => bubbles.map((_, i) => `qq_b_${i}`),
    };

    const orchestrator = new TurnOrchestrator({
      getConfig: () => env.cfg,
      getPersonaRuntime: () => env.persona,
      getAdapter: (ch) => (ch === "qq" ? fakeQqAdapter : null),
      repo: env.repo,
      actorLock: env.actorLock,
      debouncer: {
        enqueue: () => {},
        hasPending: () => false,
        discardUser: () => false,
      },
      confirmationService: { tryHandleConfirmText: async () => ({ handled: false }) },
      compactionManager: {
        markTurnStarted: () => {},
        beginTurn: () => () => {},
        checkHighWatermark: async () => false,
      },
      ticketCoordinator: {
        tryRouteInboundToTicket: async () => ({ handledByTicket: false }),
      },
      stickerService: {
        isCollectMode: () => false,
        saveFromLocalFile: async () => ({ record: {} as never, deduplicated: false }),
      },
      memoryCurator: { recordInteraction: () => {} },
      liveTurnBridge: env.liveTurnBridge,
      dataDir: env.dir,
    });

    const batch: InboundBatch = {
      canonicalUserId: "owner",
      originChannel: "qq",
      originPlatformUserId: "qq_1",
      platformMsgIds: ["m1"],
      latestPlatformMsgId: "m1",
      combinedText: "嗨",
      attachments: [],
      firstTimestampMs: Date.now(),
      lastTimestampMs: Date.now(),
    };

    await orchestrator.enqueueUserBatch(batch);

    const started = await client.q.waitForType("turn.started");
    expect(started.origin_channel).toBe("qq");
    const delta = await client.q.waitForType("turn.delta");
    expect(delta.delta).toBe("你");
    const committed = await client.q.waitForType("turn.bubble_commit");
    expect(committed.text).toBe("你好");
    await client.q.waitForType("turn.finished");

    client.ws.close();
  });
});

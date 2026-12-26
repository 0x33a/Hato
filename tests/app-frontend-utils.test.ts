import { describe, expect, test } from "bun:test";
import {
  PQC_SUITE,
  b64urlDecode,
  b64urlEncode,
  buildHandshakeTranscript,
  buildPairingQrUri,
  buildPairingReceiptTranscript,
  buildServerChallengeSigningMessage,
  computeHybridKeyFingerprintHex,
  computeHybridPubkeyFingerprint,
  deriveHybridIdentityKeypair,
  encapsulateHybrid,
  generateHybridIdentitySeed,
  hashPairingCodeHex,
  randomBytes,
  signHybrid,
} from "@hato/protocol";
import { WebPlatformAdapter, isTauriRuntime } from "../app/src/platform/index.js";
import {
  FONT_PRESET_STACKS,
  clampFontSize,
  clampUiScale,
  resolveFontFamily,
} from "../app/src/state/appearance.js";
import {
  formatPlatformLabel,
  formatUserErrorMessage,
} from "../app/src/lib/format.js";
import { saveStoredPairingAsync } from "../app/src/lib/identity.js";
import {
  isInsecureRemoteHttp,
  normalizeServerUrl,
  parsePairingInput,
} from "../app/src/lib/identity.js";
import {
  consumeStreamDelta,
  createStreamSplitState,
  flushStream,
} from "../app/src/lib/stream-splitter.js";
import {
  applyDurableEventToData,
  applyEphemeralTurnFrame,
  upsertMessage,
  type AppSyncData,
} from "../app/src/state/reducers.js";

describe("Hato App frontend utils", () => {
  test("stream-splitter holds back partial [SPLIT] prefixes and splits complete bubbles", () => {
    let state = createStreamSplitState();
    let res = consumeStreamDelta(state, "你好");
    state = res.state;
    expect(state.committedBubbles).toEqual([]);
    expect(res.visibleBubble).toBe("你好");

    // Partial marker "[SPL" must not flicker into visibleBubble
    res = consumeStreamDelta(state, "[SPL");
    state = res.state;
    expect(state.committedBubbles).toEqual([]);
    expect(res.visibleBubble).toBe("你好");

    // Completing marker commits first bubble and resets visible buffer
    res = consumeStreamDelta(state, "IT] 第二句");
    state = res.state;
    expect(state.committedBubbles).toEqual(["你好"]);
    expect(res.visibleBubble).toBe("第二句");

    // Flush emits final bubble
    expect(flushStream(state)).toEqual(["你好", "第二句"]);

    // [SPLIT] inside fenced code blocks must NOT split bubbles
    let fenced = createStreamSplitState();
    const fenceRes = consumeStreamDelta(fenced, "前文\n```txt\na [SPLIT] b\n```\n[SPLIT] 后文");
    fenced = fenceRes.state;
    expect(fenced.committedBubbles).toEqual(["前文\n```txt\na [SPLIT] b\n```"]);
    expect(fenceRes.visibleBubble).toBe("后文");

    // [NO_REPLY] prefix stays suppressed
    let silent = createStreamSplitState();
    const sr1 = consumeStreamDelta(silent, "[NO_R");
    silent = sr1.state;
    expect(sr1.visibleBubble).toBe("");
    const sr2 = consumeStreamDelta(silent, "EPLY]");
    silent = sr2.state;
    expect(sr2.visibleBubble).toBe("");
    expect(flushStream(silent)).toEqual([]);
  });

  test("parsePairingInput parses valid hato://pair URI and rejects invalid strings", () => {
    const kp = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
    const fp = computeHybridPubkeyFingerprint(kp.ed25519Pk, kp.mldsa65Pk);
    const uri = buildPairingQrUri({
      publicUrl: "https://hato.example.com/",
      code: "ABCD-EFGH",
      serverPubkeyFp: fp,
    });
    const parsed = parsePairingInput(uri);
    expect(parsed).not.toBeNull();
    expect(parsed?.serverUrl).toBe("https://hato.example.com");
    expect(parsed?.code).toBe("ABCDEFGH");
    expect(parsed?.expectedFp).toBe(fp);

    expect(parsePairingInput("ABCD-EFGH")).toBeNull();
    expect(parsePairingInput("")).toBeNull();
  });

  test("isInsecureRemoteHttp flags remote http:// and allows https:// and loopback http://", () => {
    expect(normalizeServerUrl("hato.example.com/")).toBe("https://hato.example.com");
    expect(isInsecureRemoteHttp("http://hato.example.com:3820")).toBe(true);
    expect(isInsecureRemoteHttp("https://hato.example.com")).toBe(false);
    expect(isInsecureRemoteHttp("http://127.0.0.1:3820")).toBe(false);
    expect(isInsecureRemoteHttp("http://localhost:3820")).toBe(false);
    expect(isInsecureRemoteHttp("http://[::1]:3820")).toBe(false);
  });

  test("app state reducers dedupe messages by client_msg_id and apply durable/ephemeral events", () => {
    const baseData: AppSyncData = {
      messages: [],
      activeTasks: [],
      pendingConfirmations: [],
      feedItems: [],
      unreadFeedCount: 0,
      libraryItems: [],
      stickers: [],
      devices: [],
    };

    const optimistic = {
      id: "c_1",
      client_msg_id: "c_1",
      thread_id: "main",
      role: "user" as const,
      origin_channel: "app" as const,
      bubbles: ["hi"],
      attachments: [],
      created_at: 1000,
    };
    const serverMsg = { ...optimistic, id: "msg_srv_1", bubbles: ["hi"] };
    const merged = upsertMessage([optimistic], serverMsg);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe("msg_srv_1");

    const afterConfirm = applyDurableEventToData(baseData, {
      seq: 1,
      ts: 1000,
      type: "confirm.required",
      confirm: {
        ticket_id: "t1",
        origin_channel: "qq",
        title: "审批",
        tier: 2,
        prompt_text: "允许？",
        confirm_token: "tok",
        status: "pending",
        created_at: 1000,
      },
    });
    expect(afterConfirm.pendingConfirmations).toHaveLength(1);
    const afterResolved = applyDurableEventToData(afterConfirm, {
      seq: 2,
      ts: 1001,
      type: "confirm.resolved",
      ticket_id: "t1",
      outcome: "approved",
    });
    expect(afterResolved.pendingConfirmations).toHaveLength(0);

    const started = applyEphemeralTurnFrame(null, {
      type: "turn.started",
      turn_id: "turn_1",
      thread_id: "main",
      origin_channel: "app",
    });
    expect(started?.phase).toBe("thinking");
    const streamed = applyEphemeralTurnFrame(
      started,
      { type: "turn.delta", turn_id: "turn_1", bubble_index: 0, delta: "你好" },
      { committedBubbles: [], visibleBubble: "你好" },
    );
    expect(streamed?.streaming_bubble).toBe("你好");
    expect(applyEphemeralTurnFrame(streamed, { type: "turn.finished", turn_id: "turn_1" })).toBeNull();
  });

  test("isTauriRuntime detects __TAURI_INTERNALS__ on window", () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = undefined;
      expect(isTauriRuntime()).toBe(false);

      (globalThis as { window?: unknown }).window = {};
      expect(isTauriRuntime()).toBe(false);

      (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: {} };
      expect(isTauriRuntime()).toBe(true);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  test("WebPlatformAdapter manages pairing and PQC session lifecycle without leaking seedB64", async () => {
    const store = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };

    try {
      const adapter = new WebPlatformAdapter();
      expect(adapter.kind).toBe("web");
      expect(await adapter.identity.getPairingRecord()).toBeNull();

      // Prepare device identity
      const prepared = await adapter.identity.preparePairingIdentity();
      expect(prepared.pendingHandle.length).toBeGreaterThan(0);

      // Simulate server signing the pairing receipt
      const serverKp = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
      const serverFp = computeHybridPubkeyFingerprint(serverKp.ed25519Pk, serverKp.mldsa65Pk);
      const codeHashHex = hashPairingCodeHex("ABCDEFGH");
      const issuedAt = Date.now();
      const receiptTranscript = buildPairingReceiptTranscript({
        serverId: serverFp,
        deviceId: "dev_1",
        deviceKeyFingerprintHex: prepared.devicePubkeyFp,
        codeHashHex,
        issuedAt,
      });
      const receiptSig = signHybrid(serverKp, receiptTranscript);

      const rec = await adapter.identity.commitPairingIdentity({
        pendingHandle: prepared.pendingHandle,
        serverUrl: "https://hato.example.com",
        deviceId: "dev_1",
        deviceName: "Test Web",
        serverId: serverFp,
        serverEd25519Pk: b64urlEncode(serverKp.ed25519Pk),
        serverMldsa65Pk: b64urlEncode(serverKp.mldsa65Pk),
        serverPubkeyFp: serverFp,
        codeHashHex,
        issuedAt,
        pairingSigEd25519: receiptSig.sigEd25519,
        pairingSigMldsa65: receiptSig.sigMldsa65,
        expectedFp: serverFp,
      });

      expect("seedB64" in (rec as unknown as Record<string, unknown>)).toBe(false);
      expect(rec.deviceId).toBe("dev_1");
      expect(rec.serverPubkeyFp).toBe(serverFp);

      const loaded = await adapter.identity.getPairingRecord();
      expect(loaded).not.toBeNull();
      expect("seedB64" in (loaded as unknown as Record<string, unknown>)).toBe(false);

      // Handshake challenge -> prove -> activate -> refresh epoch
      const kemInit = await adapter.identity.createEphemeralKem();
      const serverNonce = randomBytes(32);
      const encap = encapsulateHybrid(
        b64urlDecode(kemInit.ephX25519Pk),
        b64urlDecode(kemInit.ephMlkem768Ek),
      );
      const transcript = buildHandshakeTranscript({
        suite: PQC_SUITE,
        host: "hato.example.com",
        serverId: serverFp,
        deviceId: "dev_1",
        clientNonce: b64urlDecode(kemInit.clientNonce),
        serverNonce,
        clientEphX25519Pk: b64urlDecode(kemInit.ephX25519Pk),
        clientEphMlkem768Ek: b64urlDecode(kemInit.ephMlkem768Ek),
        serverEphX25519Pk: encap.serverEphX25519Pk,
        mlkem768Ct: encap.mlkem768Ct,
      });
      const srvChallengeSig = signHybrid(serverKp, buildServerChallengeSigningMessage(transcript));

      const proved = await adapter.identity.completeHandshakeChallenge({
        kemHandle: kemInit.kemHandle,
        host: "hato.example.com",
        serverNonce: b64urlEncode(serverNonce),
        serverEphX25519Pk: b64urlEncode(encap.serverEphX25519Pk),
        mlkem768Ct: b64urlEncode(encap.mlkem768Ct),
        sigEd25519: srvChallengeSig.sigEd25519,
        sigMldsa65: srvChallengeSig.sigMldsa65,
      });
      expect(proved.deviceSigEd25519.length).toBeGreaterThan(0);

      const activated = await adapter.identity.activateSession({
        pendingSessionHandle: proved.pendingSessionHandle,
        sessionId: "sess_1",
        sessionEpoch: 1,
        sessionExpiresAt: Date.now() + 60_000,
      });
      expect(await adapter.identity.getBearerToken()).toBe(activated.bearerToken);

      const refreshed = await adapter.identity.refreshSessionEpoch({
        sessionEpoch: 2,
        sessionExpiresAt: Date.now() + 120_000,
      });
      expect(refreshed.bearerToken).not.toBe(activated.bearerToken);
      expect(await adapter.identity.getBearerToken()).toBe(refreshed.bearerToken);

      await adapter.identity.clearIdentity();
      expect(await adapter.identity.getPairingRecord()).toBeNull();
      expect(await adapter.identity.getBearerToken()).toBeNull();
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }
  });

  test("appearance helpers clamp zoom/fontSize and resolve custom fonts safely", () => {
    expect(clampUiScale(0.5)).toBe(0.8);
    expect(clampUiScale(2.0)).toBe(1.3);
    expect(clampUiScale(1.07)).toBe(1.05);
    expect(clampUiScale(Number.NaN)).toBe(1);

    expect(clampFontSize(8)).toBe(12);
    expect(clampFontSize(32)).toBe(18);
    expect(clampFontSize(14.6)).toBe(15);

    expect(resolveFontFamily("serif", "")).toBe(FONT_PRESET_STACKS.serif);
    expect(resolveFontFamily("custom", "")).toBe(FONT_PRESET_STACKS.system);
    expect(resolveFontFamily("custom", "LXGW WenKai, PingFang SC")).toContain('"LXGW WenKai", "PingFang SC"');
  });

  test("formatPlatformLabel normalizes platform ids and falls back cleanly", () => {
    expect(formatPlatformLabel("macos")).toBe("macOS");
    expect(formatPlatformLabel("DARWIN")).toBe("macOS");
    expect(formatPlatformLabel("windows")).toBe("Windows");
    expect(formatPlatformLabel("win32")).toBe("Windows");
    expect(formatPlatformLabel("linux")).toBe("Linux");
    expect(formatPlatformLabel("web")).toBe("Web");
    expect(formatPlatformLabel("ios")).toBe("iOS");
    expect(formatPlatformLabel("android")).toBe("Android");
    expect(formatPlatformLabel("  CustomOS  ")).toBe("CustomOS");
    expect(formatPlatformLabel("")).toBe("未知设备");
  });

  test("formatUserErrorMessage translates raw network/JSON errors and preserves custom messages", () => {
    expect(formatUserErrorMessage(new Error("Load failed"))).toBe(
      "无法连接到服务，请检查网络或服务地址",
    );
    expect(formatUserErrorMessage(new Error("Failed to fetch"))).toBe(
      "无法连接到服务，请检查网络或服务地址",
    );
    expect(formatUserErrorMessage(new Error("Unexpected end of JSON input"))).toBe(
      "服务端返回数据异常",
    );
    expect(
      formatUserErrorMessage(new Error("Pairing code is invalid, expired, or already used")),
    ).toBe("配对码无效、已过期或已被使用");
    expect(formatUserErrorMessage(new Error("Request timed out"))).toBe("请求超时，请稍后重试");
    expect(formatUserErrorMessage("自定义报错")).toBe("自定义报错");
    expect(formatUserErrorMessage("", "操作失败")).toBe("操作失败");
    expect(formatUserErrorMessage(null, "兜底提示")).toBe("兜底提示");
  });

  test("round2: browser mode fails closed when IndexedDB/WebCrypto keystore is unavailable", async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    const prevStorage = g.localStorage;
    const prevIndexedDb = g.indexedDB;
    const store = new Map<string, string>();
    try {
      g.window = {};
      g.document = {};
      g.indexedDB = undefined;
      g.localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      };
      await expect(
        saveStoredPairingAsync({
          serverUrl: "https://hato.example.com",
          serverId: "srv_1",
          serverPubkeyFp: "srv_fp_1",
          serverEd25519Pk: "ed_pk",
          serverMldsa65Pk: "ml_pk",
          deviceId: "dev_1",
          deviceName: "Browser",
          devicePubkeyFp: "dev_fp_1",
          seedB64: b64urlEncode(generateHybridIdentitySeed()),
          pairedAt: Date.now(),
        }),
      ).rejects.toThrow(/IndexedDB\/WebCrypto/);
      expect(store.size).toBe(0);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
      g.localStorage = prevStorage;
      g.indexedDB = prevIndexedDb;
    }
  });
});

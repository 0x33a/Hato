import { describe, expect, test } from "bun:test";
import {
  buildPairingQrUri,
  computeHybridKeyFingerprintHex,
  deriveHybridIdentityKeypair,
  generateHybridIdentitySeed,
} from "@hato/protocol";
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
  });

  test("parsePairingInput parses valid hato://pair URI and rejects invalid strings", () => {
    const kp = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
    const fp = computeHybridKeyFingerprintHex(kp.ed25519Pk, kp.mldsa65Pk);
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
});

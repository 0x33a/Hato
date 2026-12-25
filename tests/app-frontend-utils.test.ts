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
});

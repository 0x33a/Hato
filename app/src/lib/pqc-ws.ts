import {
  PQC_SUITE,
  PROTOCOL_VERSION,
  b64urlDecode,
  b64urlEncode,
  buildClientProveSigningMessage,
  buildHandshakeTranscript,
  buildServerChallengeSigningMessage,
  createEphemeralKem,
  decapsulateHybrid,
  deriveEpochBearerToken,
  deriveSessionKey,
  randomBytes,
  signHybrid,
  verifyHybrid,
  type ActiveView,
  type ClientWsFrame,
  type ServerWsFrame,
} from "@hato/protocol";
import { getLastAckSeq, setLastAckSeq } from "./db.js";
import { restoreDeviceKeypair, type StoredPairingRecord } from "./identity.js";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "revoked";

export interface PqcWsCallbacks {
  onConnectionChange: (state: ConnectionState, reason?: string) => void;
  onFrame: (frame: ServerWsFrame) => void;
  onSessionTokenReady?: () => void;
}

const BACKOFF_STEPS_MS = [500, 1000, 2000, 4000, 8000, 15000];
const HEARTBEAT_MS = 25_000;

export class PqcWsTransport {
  private ws: WebSocket | null = null;
  private sessionKey: Uint8Array | null = null;
  private sessionId: string | null = null;
  private bearerToken = "";
  private retryCount = 0;
  private retryTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private disposed = false;
  private readonly onlineHandler: () => void;
  private readonly visibilityHandler: () => void;

  constructor(
    private readonly pairing: StoredPairingRecord,
    private readonly callbacks: PqcWsCallbacks,
  ) {
    this.onlineHandler = () => {
      if (!this.disposed && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
        this.retryCount = 0;
        this.connect();
      }
    };
    this.visibilityHandler = () => {
      if (!this.disposed && document.visibilityState === "visible") {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.sendFrame({ type: "ping", ts: Date.now() });
        } else {
          this.retryCount = 0;
          this.connect();
        }
      }
    };
    window.addEventListener("online", this.onlineHandler);
    document.addEventListener("visibilitychange", this.visibilityHandler);
  }

  getBearerToken(): string {
    return this.bearerToken;
  }

  connect(): void {
    if (this.disposed) return;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close error.
      }
      this.ws = null;
    }

    this.callbacks.onConnectionChange(this.retryCount > 0 ? "reconnecting" : "connecting");

    const parsed = new URL(this.pairing.serverUrl);
    const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${wsProto}//${parsed.host}/api/app/v1/ws`);
    this.ws = ws;

    const deviceKeys = restoreDeviceKeypair(this.pairing.seedB64);
    const serverEdPk = b64urlDecode(this.pairing.serverEd25519Pk);
    const serverPqPk = b64urlDecode(this.pairing.serverMldsa65Pk);
    const clientNonce = randomBytes(32);
    const kem = createEphemeralKem();
    let pendingSessionKey: Uint8Array | null = null;

    ws.onopen = () => {
      if (this.ws !== ws || this.disposed) return;
      this.sendFrame({
        type: "auth.hello",
        suite: PQC_SUITE,
        protocol_version: PROTOCOL_VERSION,
        device_id: this.pairing.deviceId,
        client_nonce: b64urlEncode(clientNonce),
        eph_x25519_pk: b64urlEncode(kem.x25519Pk),
        eph_mlkem768_ek: b64urlEncode(kem.mlkem768Ek),
      });
    };

    ws.onmessage = async (ev) => {
      if (this.ws !== ws || this.disposed) return;
      let frame: ServerWsFrame;
      try {
        frame = JSON.parse(String(ev.data)) as ServerWsFrame;
        if (!frame || typeof frame !== "object" || typeof frame.type !== "string") {
          throw new Error("Invalid server frame shape");
        }
      } catch (err) {
        if (!this.sessionId) {
          this.callbacks.onConnectionChange("disconnected", "服务端返回了无效握手帧");
          try {
            ws.close(1003, "INVALID_JSON");
          } catch {
            // Ignore close error.
          }
        } else {
          console.warn("[pqc-ws] malformed server frame", err);
        }
        return;
      }

      if (frame.type === "auth.challenge") {
        try {
          const serverNonce = b64urlDecode(frame.server_nonce);
          const serverEphX = b64urlDecode(frame.eph_x25519_pk);
          const mlkemCt = b64urlDecode(frame.mlkem768_ct);
          const transcript = buildHandshakeTranscript({
            suite: PQC_SUITE,
            host: parsed.host,
            serverId: this.pairing.serverId,
            deviceId: this.pairing.deviceId,
            clientNonce,
            serverNonce,
            clientEphX25519Pk: kem.x25519Pk,
            clientEphMlkem768Ek: kem.mlkem768Ek,
            serverEphX25519Pk: serverEphX,
            mlkem768Ct: mlkemCt,
          });

          const ok = verifyHybrid(
            { ed25519Pk: serverEdPk, mldsa65Pk: serverPqPk },
            buildServerChallengeSigningMessage(transcript),
            { sigEd25519: frame.sig_ed25519, sigMldsa65: frame.sig_mldsa65 },
          );
          if (!ok) {
            this.callbacks.onConnectionChange("disconnected", "服务端签名验证失败");
            ws.close(4001, "HANDSHAKE_FAILED");
            return;
          }

          const ss = decapsulateHybrid(kem, serverEphX, mlkemCt);
          pendingSessionKey = deriveSessionKey(ss, clientNonce, serverNonce, transcript);
          const sigs = signHybrid(deviceKeys, buildClientProveSigningMessage(transcript));
          const afterSeq = await getLastAckSeq().catch(() => 0);

          this.sendFrame({
            type: "auth.prove",
            sig_ed25519: sigs.sigEd25519,
            sig_mldsa65: sigs.sigMldsa65,
            after_seq: afterSeq,
            client: { app_version: "0.2.0", platform: "web" },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "握手验证异常";
          console.warn("[pqc-ws] handshake error", err);
          this.callbacks.onConnectionChange("disconnected", msg);
          try {
            ws.close(4001, "HANDSHAKE_FAILED");
          } catch {
            // Ignore close error.
          }
        }
        return;
      }

      if (frame.type === "auth.welcome") {
        if (!pendingSessionKey) return;
        this.sessionKey = pendingSessionKey;
        this.sessionId = frame.session_id;
        this.bearerToken = deriveEpochBearerToken(
          pendingSessionKey,
          frame.session_id,
          frame.session_epoch,
        );
        this.retryCount = 0;
        this.callbacks.onSessionTokenReady?.();
        this.heartbeatTimer = window.setInterval(() => {
          if (this.ws?.readyState === WebSocket.OPEN) {
            this.sendFrame({ type: "ping", ts: Date.now() });
          }
        }, HEARTBEAT_MS);
        this.callbacks.onConnectionChange("connected");
        this.callbacks.onFrame(frame);
        return;
      }

      if (frame.type === "auth.session_refresh") {
        if (this.sessionKey && this.sessionId) {
          this.bearerToken = deriveEpochBearerToken(
            this.sessionKey,
            this.sessionId,
            frame.session_epoch,
          );
          this.callbacks.onSessionTokenReady?.();
        }
        return;
      }

      if (frame.type === "auth.error") {
        if (frame.code === "DEVICE_REVOKED") {
          this.callbacks.onConnectionChange("revoked", frame.message);
          this.dispose();
          return;
        }
        this.callbacks.onConnectionChange("disconnected", frame.message);
        return;
      }

      if (frame.type === "sync.caught_up") {
        void setLastAckSeq(frame.seq).catch(() => undefined);
        this.sendFrame({ type: "sync.ack", seq: frame.seq });
      } else if ("seq" in frame && typeof frame.seq === "number") {
        void setLastAckSeq(frame.seq).catch(() => undefined);
      }

      this.callbacks.onFrame(frame);
    };

    ws.onclose = () => {
      if (this.ws !== ws || this.disposed) return;
      this.ws = null;
      this.clearHeartbeat();
      const delay = BACKOFF_STEPS_MS[Math.min(this.retryCount, BACKOFF_STEPS_MS.length - 1)]!;
      const jitter = Math.floor(Math.random() * 250);
      this.retryCount += 1;
      this.callbacks.onConnectionChange("reconnecting");
      this.retryTimer = window.setTimeout(() => this.connect(), delay + jitter);
    };
  }

  sendFrame(frame: ClientWsFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  sendFocus(focused: boolean, activeView: ActiveView): void {
    this.sendFrame({ type: "presence.focus", focused, active_view: activeView });
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    window.removeEventListener("online", this.onlineHandler);
    document.removeEventListener("visibilitychange", this.visibilityHandler);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close error.
      }
      this.ws = null;
    }
  }
}

import {
  PQC_SUITE,
  PROTOCOL_VERSION,
  type ActiveView,
  type ClientWsFrame,
  type ServerWsFrame,
} from "@hato/protocol";
import { getPlatformBridge, type PairingRecord, type PlatformBridge } from "../platform/index.js";
import { getLastAckSeq, setLastAckSeq } from "./db.js";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "revoked";

export interface PqcWsCallbacks {
  onConnectionChange: (state: ConnectionState, reason?: string) => void;
  onFrame: (frame: ServerWsFrame) => void;
  onSessionTokenReady?: () => void;
}

const BACKOFF_STEPS_MS = [500, 1000, 2000, 4000, 8000, 15000];
const HEARTBEAT_MS = 25_000;
const DRIFT_CHECK_INTERVAL_MS = 5_000;
const DRIFT_THRESHOLD_MS = 15_000;
const PONG_TIMEOUT_MS = 3_000;

export class PqcWsTransport {
  private ws: WebSocket | null = null;
  private sessionId: string | null = null;
  private bearerToken = "";
  private retryCount = 0;
  private retryTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private driftTimer: number | null = null;
  private pongTimer: number | null = null;
  private lastTickAt = Date.now();
  private disposed = false;
  private readonly onlineHandler: () => void;
  private readonly focusHandler: () => void;
  private readonly visibilityHandler: () => void;

  constructor(
    private readonly pairing: PairingRecord,
    private readonly callbacks: PqcWsCallbacks,
    private readonly bridge: PlatformBridge = getPlatformBridge(),
  ) {
    this.onlineHandler = () => {
      if (!this.disposed && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
        this.retryCount = 0;
        this.connect();
      }
    };
    this.focusHandler = () => {
      if (this.disposed) return;
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.probeLiveness();
      } else {
        this.retryCount = 0;
        this.connect();
      }
    };
    this.visibilityHandler = () => {
      if (!this.disposed && document.visibilityState === "visible") {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.probeLiveness();
        } else {
          this.retryCount = 0;
          this.connect();
        }
      }
    };
    window.addEventListener("online", this.onlineHandler);
    window.addEventListener("focus", this.focusHandler);
    document.addEventListener("visibilitychange", this.visibilityHandler);
  }

  getBearerToken(): string {
    return this.bearerToken;
  }

  private probeLiveness(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.disposed) return;
    if (this.pongTimer !== null) return;
    const activeWs = this.ws;
    this.sendFrame({ type: "ping", ts: Date.now() });
    this.pongTimer = window.setTimeout(() => {
      this.pongTimer = null;
      if (this.ws === activeWs && !this.disposed) {
        console.warn("[pqc-ws] pong timeout after wake/focus probe; reconnecting");
        this.retryCount = 0;
        try {
          activeWs.close(4002, "PING_TIMEOUT");
        } catch {
          // Ignore close error.
        }
      }
    }, PONG_TIMEOUT_MS);
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== null) {
      window.clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private startDriftDetector(): void {
    this.clearDriftTimer();
    this.lastTickAt = Date.now();
    this.driftTimer = window.setInterval(() => {
      const now = Date.now();
      const elapsed = now - this.lastTickAt;
      this.lastTickAt = now;
      if (elapsed > DRIFT_CHECK_INTERVAL_MS + DRIFT_THRESHOLD_MS) {
        this.probeLiveness();
      }
    }, DRIFT_CHECK_INTERVAL_MS);
  }

  private clearDriftTimer(): void {
    if (this.driftTimer !== null) {
      window.clearInterval(this.driftTimer);
      this.driftTimer = null;
    }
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

    let kemHandle: string | null = null;
    let pendingSessionHandle: string | null = null;

    ws.onopen = () => {
      if (this.ws !== ws || this.disposed) return;
      void this.bridge.identity
        .createEphemeralKem()
        .then((init) => {
          if (this.ws !== ws || this.disposed || ws.readyState !== WebSocket.OPEN) return;
          kemHandle = init.kemHandle;
          this.sendFrame({
            type: "auth.hello",
            suite: PQC_SUITE,
            protocol_version: PROTOCOL_VERSION,
            device_id: this.pairing.deviceId,
            client_nonce: init.clientNonce,
            eph_x25519_pk: init.ephX25519Pk,
            eph_mlkem768_ek: init.ephMlkem768Ek,
          });
        })
        .catch((err) => {
          if (this.ws !== ws || this.disposed) return;
          const msg = err instanceof Error ? err.message : "握手初始化异常";
          console.warn("[pqc-ws] createEphemeralKem error", err);
          this.callbacks.onConnectionChange("disconnected", msg);
          try {
            ws.close(4001, "HANDSHAKE_FAILED");
          } catch {
            // Ignore close error.
          }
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

      if (frame.type === "pong") {
        this.clearPongTimer();
        return;
      }

      if (frame.type === "auth.challenge") {
        try {
          if (!kemHandle) {
            throw new Error("握手临时密钥尚未就绪");
          }
          const res = await this.bridge.identity.completeHandshakeChallenge({
            kemHandle,
            host: parsed.host,
            serverNonce: frame.server_nonce,
            serverEphX25519Pk: frame.eph_x25519_pk,
            mlkem768Ct: frame.mlkem768_ct,
            sigEd25519: frame.sig_ed25519,
            sigMldsa65: frame.sig_mldsa65,
          });
          if (this.ws !== ws || this.disposed) return;
          pendingSessionHandle = res.pendingSessionHandle;
          const afterSeq = await getLastAckSeq().catch(() => 0);
          if (this.ws !== ws || this.disposed) return;

          this.sendFrame({
            type: "auth.prove",
            sig_ed25519: res.deviceSigEd25519,
            sig_mldsa65: res.deviceSigMldsa65,
            after_seq: afterSeq,
            client: { app_version: "0.2.0", platform: this.bridge.clientPlatform },
          });
        } catch (err) {
          if (this.ws !== ws || this.disposed) return;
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
        if (!pendingSessionHandle) return;
        const handle = pendingSessionHandle;
        pendingSessionHandle = null;
        try {
          const activated = await this.bridge.identity.activateSession({
            pendingSessionHandle: handle,
            sessionId: frame.session_id,
            sessionEpoch: frame.session_epoch,
            sessionExpiresAt: frame.session_expires_at,
          });
          if (this.ws !== ws || this.disposed) return;
          this.sessionId = frame.session_id;
          this.bearerToken = activated.bearerToken;
          this.retryCount = 0;
          this.callbacks.onSessionTokenReady?.();
          this.heartbeatTimer = window.setInterval(() => {
            if (this.ws?.readyState === WebSocket.OPEN) {
              this.sendFrame({ type: "ping", ts: Date.now() });
            }
          }, HEARTBEAT_MS);
          this.startDriftDetector();
          this.callbacks.onConnectionChange("connected");
          this.callbacks.onFrame(frame);
        } catch (err) {
          if (this.ws !== ws || this.disposed) return;
          const msg = err instanceof Error ? err.message : "会话激活失败";
          console.warn("[pqc-ws] activateSession error", err);
          this.callbacks.onConnectionChange("disconnected", msg);
          try {
            ws.close(4001, "SESSION_ACTIVATION_FAILED");
          } catch {
            // Ignore close error.
          }
        }
        return;
      }

      if (frame.type === "auth.session_refresh") {
        if (!this.sessionId) return;
        try {
          const refreshed = await this.bridge.identity.refreshSessionEpoch({
            sessionEpoch: frame.session_epoch,
            sessionExpiresAt: frame.session_expires_at,
          });
          if (this.ws !== ws || this.disposed) return;
          this.bearerToken = refreshed.bearerToken;
          this.callbacks.onSessionTokenReady?.();
        } catch (err) {
          console.warn("[pqc-ws] refreshSessionEpoch error", err);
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
      this.clearDriftTimer();
      this.clearPongTimer();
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
    this.clearDriftTimer();
    this.clearPongTimer();
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    window.removeEventListener("online", this.onlineHandler);
    window.removeEventListener("focus", this.focusHandler);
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

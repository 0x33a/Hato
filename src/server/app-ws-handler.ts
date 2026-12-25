import type { ServerWebSocket } from "bun";
import {
  MLKEM768_EK_BYTES,
  PQC_SUITE,
  PROTOCOL_VERSION,
  X25519_PK_BYTES,
  b64urlDecode,
  b64urlEncode,
  buildClientProveSigningMessage,
  buildHandshakeTranscript,
  buildServerChallengeSigningMessage,
  deriveSessionKey,
  encapsulateHybrid,
  randomBytes,
  signHybrid,
  verifyHybrid,
  type ActiveView,
  type ClientWsFrame,
  type ServerDurableEvent,
  type ServerEphemeralFrame,
  type ServerWsFrame,
} from "@hato/protocol";
import type { AppEventHub, CatchupSubscription } from "../app-sync/event-hub.js";
import type { AppRepo } from "../db/repos/app-repo.js";
import {
  buildActiveTasksSnapshot,
  executeConfirmRespond,
  executeTaskAbort,
} from "./app-actions.js";
import type { AppBusinessDeps } from "./app-business-routes.js";
import { AppApiError } from "./app-http-utils.js";
import type { AppSessionStore } from "./app-session-store.js";
import type { AppTurnRunner } from "./app-turn-runner.js";
import type { ServerIdentity } from "./pqc-identity.js";

export interface SecurityAlertEvent {
  kind:
    | "device_paired"
    | "pair_rate_limited"
    | "pair_invalid_code"
    | "handshake_failed"
    | "device_revoked"
    | "origin_rejected";
  clientIp: string;
  deviceId?: string;
  deviceName?: string;
  platform?: string;
}

interface PendingHandshake {
  deviceId: string;
  host: string;
  clientNonce: Uint8Array;
  serverNonce: Uint8Array;
  clientEphX25519Pk: Uint8Array;
  clientEphMlkem768Ek: Uint8Array;
  serverEphX25519Pk: Uint8Array;
  mlkem768Ct: Uint8Array;
  sharedSecret: Uint8Array;
  transcriptHash: Uint8Array;
  deviceEd25519Pk: Uint8Array;
  deviceMldsa65Pk: Uint8Array;
}

export interface WsData {
  connId: string;
  requestHost: string;
  clientIp: string;
  authenticated: boolean;
  deviceId: string | null;
  sessionId: string | null;
  canonicalUserId: string | null;
  focused: boolean;
  activeView: ActiveView;
  pendingHandshake: PendingHandshake | null;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  refreshTimer: ReturnType<typeof setInterval> | null;
  subscription: CatchupSubscription | null;
}

export interface AppWsHandlerOptions {
  canonicalUserId: string;
  serverVersion: string;
  companionName: string;
  avatarMediaId: string | null;
  appRepo: AppRepo;
  eventHub: AppEventHub;
  serverIdentity: ServerIdentity;
  sessionStore: AppSessionStore;
  handshakeTimeoutMs: number;
  sessionTtlMs: number;
  sessionRefreshIntervalMs: number;
  getPendingTakeover: () => boolean;
  getBusiness: () => AppBusinessDeps | undefined;
  getTurnRunner: () => AppTurnRunner | null;
  onSecurityAlert?: (event: SecurityAlertEvent) => void;
}

export class AppWsHandler {
  private readonly socketsByDevice = new Map<string, Set<ServerWebSocket<WsData>>>();

  constructor(private readonly opts: AppWsHandlerOptions) {}

  isDeviceOnline(deviceId: string): boolean {
    const set = this.socketsByDevice.get(deviceId);
    return Boolean(set && set.size > 0);
  }

  broadcastEphemeral(frame: ServerEphemeralFrame): void {
    for (const set of this.socketsByDevice.values()) {
      for (const ws of set) {
        if (ws.data.authenticated && ws.data.canonicalUserId === this.opts.canonicalUserId) {
          this.sendWs(ws, frame);
        }
      }
    }
  }

  kickDevice(deviceId: string): void {
    const activeSet = this.socketsByDevice.get(deviceId);
    if (!activeSet) return;
    for (const ws of [...activeSet]) {
      this.sendWs(ws, {
        type: "auth.error",
        code: "DEVICE_REVOKED",
        message: "Device has been revoked",
      });
      this.cleanupWsData(ws.data);
      try {
        ws.close(4003, "DEVICE_REVOKED");
      } catch {
        // Ignore close errors.
      }
    }
    this.socketsByDevice.delete(deviceId);
  }

  closeAll(): void {
    for (const set of this.socketsByDevice.values()) {
      for (const ws of set) {
        this.cleanupWsData(ws.data);
        try {
          ws.close(1001, "server shutting down");
        } catch {
          // Ignore close errors during shutdown.
        }
      }
    }
    this.socketsByDevice.clear();
  }

  handleOpen(ws: ServerWebSocket<WsData>): void {
    ws.data.handshakeTimer = setTimeout(() => {
      if (!ws.data.authenticated) {
        this.sendWs(ws, {
          type: "auth.error",
          code: "HANDSHAKE_FAILED",
          message: "Handshake timeout",
        });
        try {
          ws.close(4001, "HANDSHAKE_TIMEOUT");
        } catch {
          // Ignore close error.
        }
      }
    }, this.opts.handshakeTimeoutMs);
  }

  handleClose(ws: ServerWebSocket<WsData>): void {
    this.cleanupWsData(ws.data);
    if (ws.data.deviceId) {
      const set = this.socketsByDevice.get(ws.data.deviceId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) this.socketsByDevice.delete(ws.data.deviceId);
      }
    }
  }

  handleMessage(ws: ServerWebSocket<WsData>, rawMessage: string | Buffer | Uint8Array): void {
    let frame: ClientWsFrame;
    try {
      const text = typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage);
      frame = JSON.parse(text) as ClientWsFrame;
    } catch {
      this.failAuth(ws, "HANDSHAKE_FAILED", "Invalid JSON frame", 4001);
      return;
    }

    if (!ws.data.authenticated) {
      if (frame.type === "auth.hello") this.handleHello(ws, frame);
      else if (frame.type === "auth.prove") this.handleProve(ws, frame);
      else this.failAuth(ws, "UNAUTHORIZED", "Authentication required", 4001);
      return;
    }

    const turnRunner = this.opts.getTurnRunner();
    const business = this.opts.getBusiness();
    const uid = ws.data.canonicalUserId;

    switch (frame.type) {
      case "ping":
        this.sendWs(ws, { type: "pong", ts: frame.ts, server_ts: Date.now() });
        break;
      case "sync.ack":
        if (ws.data.deviceId && Number.isFinite(frame.seq) && frame.seq > 0) {
          this.opts.appRepo.updateDeviceAckSeq(ws.data.deviceId, Math.floor(frame.seq));
        }
        break;
      case "presence.focus":
        ws.data.focused = Boolean(frame.focused);
        ws.data.activeView = frame.active_view;
        break;
      case "chat.send": {
        if (!turnRunner || !uid) {
          this.sendWs(ws, {
            type: "chat.ack",
            client_msg_id: frame.client_msg_id,
            accepted: false,
            error: { code: "UNAVAILABLE", message: "Chat backend not configured" },
          });
          break;
        }
        void turnRunner
          .sendMessage(uid, {
            client_msg_id: frame.client_msg_id,
            thread_id: frame.thread_id,
            text: frame.text,
            media_ids: frame.media_ids,
            sticker_id: frame.sticker_id,
            reply_to_msg_id: frame.reply_to_msg_id,
          })
          .then((res) => {
            this.sendWs(ws, {
              type: "chat.ack",
              client_msg_id: frame.client_msg_id,
              accepted: true,
              msg_id: res.message.id,
              turn_id: res.turnId,
            });
          })
          .catch((err) => {
            const code = err instanceof AppApiError ? err.code : "INTERNAL_ERROR";
            this.sendWs(ws, {
              type: "chat.ack",
              client_msg_id: frame.client_msg_id,
              accepted: false,
              error: { code, message: err instanceof Error ? err.message : String(err) },
            });
          });
        break;
      }
      case "chat.stop":
        if (turnRunner && uid) turnRunner.stopTurn(uid, frame.turn_id);
        break;
      case "confirm.respond":
        if (business && uid) {
          void executeConfirmRespond({
            business,
            eventHub: this.opts.eventHub,
            canonicalUserId: uid,
            ticketId: frame.ticket_id,
            approved: frame.approved,
            confirmToken: frame.confirm_token,
          });
        }
        break;
      case "task.abort":
        if (business && uid) {
          void executeTaskAbort({
            business,
            eventHub: this.opts.eventHub,
            canonicalUserId: uid,
            ticketId: frame.ticket_id,
          });
        }
        break;
    }
  }

  private handleHello(
    ws: ServerWebSocket<WsData>,
    frame: Extract<ClientWsFrame, { type: "auth.hello" }>,
  ): void {
    if (frame.protocol_version !== PROTOCOL_VERSION) {
      this.failAuth(ws, "PROTOCOL_UNSUPPORTED", `Expected protocol_version ${PROTOCOL_VERSION}`, 4002);
      return;
    }
    if (frame.suite !== PQC_SUITE) {
      this.failAuth(ws, "SUITE_UNSUPPORTED", `Expected suite ${PQC_SUITE}`, 4002);
      return;
    }
    if (ws.data.pendingHandshake) {
      this.failAuth(ws, "HANDSHAKE_FAILED", "Duplicate auth.hello", 4001);
      return;
    }
    const device = this.opts.appRepo.getDeviceById(frame.device_id);
    if (!device) {
      this.failAuth(ws, "UNAUTHORIZED", "Unknown device", 4001);
      return;
    }
    if (device.revokedAt !== null) {
      this.failAuth(ws, "DEVICE_REVOKED", "Device has been revoked", 4003);
      return;
    }

    let clientNonce: Uint8Array;
    let clientEphX: Uint8Array;
    let clientEphEk: Uint8Array;
    let deviceEdPk: Uint8Array;
    let devicePqPk: Uint8Array;
    try {
      clientNonce = b64urlDecode(frame.client_nonce);
      clientEphX = b64urlDecode(frame.eph_x25519_pk);
      clientEphEk = b64urlDecode(frame.eph_mlkem768_ek);
      deviceEdPk = b64urlDecode(device.ed25519Pk);
      devicePqPk = b64urlDecode(device.mldsa65Pk);
    } catch {
      this.failAuth(ws, "HANDSHAKE_FAILED", "Malformed base64url fields in auth.hello", 4001);
      return;
    }

    if (
      clientNonce.length !== 32 ||
      clientEphX.length !== X25519_PK_BYTES ||
      clientEphEk.length !== MLKEM768_EK_BYTES
    ) {
      this.failAuth(ws, "HANDSHAKE_FAILED", "Invalid key or nonce length in auth.hello", 4001);
      return;
    }

    const serverNonce = randomBytes(32);
    let encap: ReturnType<typeof encapsulateHybrid>;
    try {
      encap = encapsulateHybrid(clientEphX, clientEphEk);
    } catch {
      this.failAuth(ws, "HANDSHAKE_FAILED", "Hybrid KEM encapsulation failed", 4001);
      return;
    }

    const transcriptHash = buildHandshakeTranscript({
      suite: PQC_SUITE,
      host: ws.data.requestHost,
      serverId: this.opts.serverIdentity.serverId,
      deviceId: device.deviceId,
      clientNonce,
      serverNonce,
      clientEphX25519Pk: clientEphX,
      clientEphMlkem768Ek: clientEphEk,
      serverEphX25519Pk: encap.serverEphX25519Pk,
      mlkem768Ct: encap.mlkem768Ct,
    });

    const sigs = signHybrid(
      this.opts.serverIdentity.keypair,
      buildServerChallengeSigningMessage(transcriptHash),
    );

    ws.data.pendingHandshake = {
      deviceId: device.deviceId,
      host: ws.data.requestHost,
      clientNonce,
      serverNonce,
      clientEphX25519Pk: clientEphX,
      clientEphMlkem768Ek: clientEphEk,
      serverEphX25519Pk: encap.serverEphX25519Pk,
      mlkem768Ct: encap.mlkem768Ct,
      sharedSecret: encap.sharedSecret,
      transcriptHash,
      deviceEd25519Pk: deviceEdPk,
      deviceMldsa65Pk: devicePqPk,
    };

    this.sendWs(ws, {
      type: "auth.challenge",
      server_nonce: b64urlEncode(serverNonce),
      eph_x25519_pk: b64urlEncode(encap.serverEphX25519Pk),
      mlkem768_ct: b64urlEncode(encap.mlkem768Ct),
      sig_ed25519: sigs.sigEd25519,
      sig_mldsa65: sigs.sigMldsa65,
    });
  }

  private handleProve(
    ws: ServerWebSocket<WsData>,
    frame: Extract<ClientWsFrame, { type: "auth.prove" }>,
  ): void {
    const hs = ws.data.pendingHandshake;
    if (!hs) {
      this.failAuth(ws, "HANDSHAKE_FAILED", "auth.hello required before auth.prove", 4001);
      return;
    }

    const ok = verifyHybrid(
      { ed25519Pk: hs.deviceEd25519Pk, mldsa65Pk: hs.deviceMldsa65Pk },
      buildClientProveSigningMessage(hs.transcriptHash),
      { sigEd25519: frame.sig_ed25519, sigMldsa65: frame.sig_mldsa65 },
    );
    if (!ok) {
      this.failAuth(ws, "HANDSHAKE_FAILED", "Client hybrid signature verification failed", 4001, hs.deviceId);
      return;
    }

    const device = this.opts.appRepo.getDeviceById(hs.deviceId);
    if (!device || device.revokedAt !== null) {
      this.failAuth(ws, "DEVICE_REVOKED", "Device has been revoked", 4003, hs.deviceId);
      return;
    }

    if (ws.data.handshakeTimer) {
      clearTimeout(ws.data.handshakeTimer);
      ws.data.handshakeTimer = null;
    }

    const sessionKey = deriveSessionKey(hs.sharedSecret, hs.clientNonce, hs.serverNonce, hs.transcriptHash);
    const session = this.opts.sessionStore.createSession({
      deviceId: device.deviceId,
      canonicalUserId: device.canonicalUserId,
      sessionKey,
      ttlMs: this.opts.sessionTtlMs,
    });

    ws.data.pendingHandshake = null;
    ws.data.authenticated = true;
    ws.data.deviceId = device.deviceId;
    ws.data.sessionId = session.sessionId;
    ws.data.canonicalUserId = device.canonicalUserId;

    this.opts.appRepo.touchDeviceLastSeen(device.deviceId);
    this.opts.appRepo.updateDevice(device.deviceId, {
      appVersion: frame.client.app_version.slice(0, 40),
    });

    let set = this.socketsByDevice.get(device.deviceId);
    if (!set) {
      set = new Set();
      this.socketsByDevice.set(device.deviceId, set);
    }
    set.add(ws);

    const sub = this.opts.eventHub.subscribeWithCatchup(
      device.canonicalUserId,
      frame.after_seq,
      (ev: ServerDurableEvent) => this.sendWs(ws, ev),
    );
    ws.data.subscription = sub;

    const business = this.opts.getBusiness();
    const turnRunner = this.opts.getTurnRunner();
    const taskSnap = business
      ? buildActiveTasksSnapshot(business.repo, device.canonicalUserId)
      : { activeTasks: [], pendingConfirmations: [] };
    const activeTurn = turnRunner?.getActiveTurn() ?? null;
    const status = turnRunner?.getPresenceStatus(taskSnap.activeTasks.length > 0) ?? "online";

    this.sendWs(ws, {
      type: "auth.welcome",
      protocol_version: PROTOCOL_VERSION,
      server_version: this.opts.serverVersion,
      device_id: device.deviceId,
      session_id: session.sessionId,
      session_epoch: session.epoch,
      session_expires_at: session.expiresAt,
      current_seq: sub.currentSeq,
      min_retained_seq: sub.minRetainedSeq,
      sync_mode: sub.syncMode,
      companion: {
        name: this.opts.companionName,
        avatar_media_id: this.opts.avatarMediaId,
        status,
      },
      active_turn: activeTurn,
      active_tasks: taskSnap.activeTasks,
      pending_confirmations: taskSnap.pendingConfirmations,
      pending_takeover: this.opts.getPendingTakeover(),
      unread_feed_count: this.opts.appRepo.countUnreadFeed(device.canonicalUserId),
    });

    if (sub.syncMode === "delta" && sub.batch.length > 0) {
      this.sendWs(ws, { type: "sync.batch", events: sub.batch });
    }
    if (sub.syncMode !== "reset_required") {
      this.sendWs(ws, { type: "sync.caught_up", seq: sub.currentSeq });
    }
    sub.releaseBuffer();

    ws.data.refreshTimer = setInterval(() => {
      if (!ws.data.sessionId) return;
      const current = this.opts.appRepo.getDeviceById(device.deviceId);
      if (!current || current.revokedAt !== null) {
        this.failAuth(ws, "DEVICE_REVOKED", "Device has been revoked", 4003, device.deviceId);
        return;
      }
      const rotated = this.opts.sessionStore.refreshSession(ws.data.sessionId, {
        ttlMs: this.opts.sessionTtlMs,
      });
      if (rotated) {
        this.sendWs(ws, {
          type: "auth.session_refresh",
          session_epoch: rotated.epoch,
          session_expires_at: rotated.expiresAt,
        });
      }
    }, this.opts.sessionRefreshIntervalMs);
  }

  private failAuth(
    ws: ServerWebSocket<WsData>,
    code:
      | "UNAUTHORIZED"
      | "DEVICE_REVOKED"
      | "HANDSHAKE_FAILED"
      | "SUITE_UNSUPPORTED"
      | "PROTOCOL_UNSUPPORTED",
    message: string,
    closeCode: number,
    deviceId?: string,
  ): void {
    this.opts.onSecurityAlert?.({
      kind: code === "DEVICE_REVOKED" ? "device_revoked" : "handshake_failed",
      clientIp: ws.data.clientIp,
      deviceId,
    });
    this.sendWs(ws, { type: "auth.error", code, message });
    this.cleanupWsData(ws.data);
    try {
      ws.close(closeCode, code);
    } catch {
      // Ignore close errors.
    }
  }

  private cleanupWsData(data: WsData): void {
    if (data.handshakeTimer) {
      clearTimeout(data.handshakeTimer);
      data.handshakeTimer = null;
    }
    if (data.refreshTimer) {
      clearInterval(data.refreshTimer);
      data.refreshTimer = null;
    }
    if (data.subscription) {
      data.subscription.unsubscribe();
      data.subscription = null;
    }
    if (data.sessionId) {
      this.opts.sessionStore.deleteSession(data.sessionId);
      data.sessionId = null;
    }
    data.pendingHandshake = null;
    data.authenticated = false;
  }

  private sendWs(ws: ServerWebSocket<WsData>, frame: ServerWsFrame): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // Socket likely closed.
    }
  }
}

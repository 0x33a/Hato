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
  hashPairingCodeHex,
  normalizePairingCode,
  randomBytes,
  signHybrid,
  verifyHybrid,
  type ActiveView,
  type AppActiveTasksResponse,
  type AppChannel,
  type AppConfirmRespondResponse,
  type AppDeviceSummary,
  type AppFeedListResponse,
  type AppLibraryItem,
  type AppLibraryListResponse,
  type AppMediaRef,
  type AppMetaResponse,
  type AppPairResponse,
  type AppProfileResponse,
  type AppSendMessageRequest,
  type AppSendMessageResponse,
  type AppStickerItem,
  type AppStickerListResponse,
  type AppTimelineResponse,
  type ClientWsFrame,
  type ServerWsFrame,
} from "@hato/protocol";
import { getLastAckSeq, setLastAckSeq } from "./db.js";
import {
  createDeviceIdentity,
  normalizeServerUrl,
  restoreDeviceKeypair,
  verifyPairingReceiptSignature,
  type StoredPairingRecord,
} from "./identity.js";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "revoked";

export interface HatoClientCallbacks {
  onConnectionChange: (state: ConnectionState, reason?: string) => void;
  onFrame: (frame: ServerWsFrame) => void;
}

const BACKOFF_STEPS_MS = [500, 1000, 2000, 4000, 8000, 15000];
const HEARTBEAT_MS = 25_000;

export async function probeServerMeta(serverUrl: string): Promise<AppMetaResponse> {
  const base = normalizeServerUrl(serverUrl);
  const res = await fetch(`${base}/api/app/v1/meta`);
  if (!res.ok) {
    throw new Error(`无法连接服务（HTTP ${res.status}）`);
  }
  return (await res.json()) as AppMetaResponse;
}

export async function pairWithServer(params: {
  serverUrl: string;
  code: string;
  deviceName: string;
  expectedFp?: string;
}): Promise<StoredPairingRecord> {
  const base = normalizeServerUrl(params.serverUrl);
  const normalizedCode = normalizePairingCode(params.code);
  if (!normalizedCode) throw new Error("配对码格式无效");

  const identity = createDeviceIdentity();
  const res = await fetch(`${base}/api/app/v1/auth/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code: normalizedCode,
      device_name: params.deviceName.trim() || "Hato Web",
      platform: "web",
      app_version: "0.2.0",
      suite: PQC_SUITE,
      device_ed25519_pk: b64urlEncode(identity.keypair.ed25519Pk),
      device_mldsa65_pk: b64urlEncode(identity.keypair.mldsa65Pk),
    }),
  });

  const payload = (await res.json().catch(() => ({}))) as AppPairResponse & {
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(payload.error?.message || `配对失败（HTTP ${res.status}）`);
  }

  const verified = verifyPairingReceiptSignature({
    receipt: payload,
    deviceEd25519Pk: identity.keypair.ed25519Pk,
    deviceMldsa65Pk: identity.keypair.mldsa65Pk,
    codeHashHex: hashPairingCodeHex(normalizedCode),
    expectedFp: params.expectedFp,
  });
  if (!verified.ok) {
    throw new Error(verified.error);
  }

  return {
    serverUrl: base,
    deviceId: payload.device_id,
    deviceName: params.deviceName.trim() || "Hato Web",
    serverId: payload.server_id,
    serverEd25519Pk: payload.server_ed25519_pk,
    serverMldsa65Pk: payload.server_mldsa65_pk,
    serverPubkeyFp: verified.serverPubkeyFp,
    devicePubkeyFp: identity.fingerprint,
    seedB64: identity.seedB64,
    pairedAt: Date.now(),
  };
}

export class HatoAppClient {
  private ws: WebSocket | null = null;
  private sessionKey: Uint8Array | null = null;
  private sessionId: string | null = null;
  private bearerToken = "";
  private retryCount = 0;
  private retryTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private disposed = false;
  private sameOriginCookieReady = false;
  private readonly blobCache = new Map<string, string>();
  private readonly onlineHandler: () => void;
  private readonly visibilityHandler: () => void;

  constructor(
    private readonly pairing: StoredPairingRecord,
    private readonly callbacks: HatoClientCallbacks,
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

  get baseUrl(): string {
    return this.pairing.serverUrl;
  }

  get isSameOrigin(): boolean {
    try {
      return new URL(this.pairing.serverUrl).origin === window.location.origin;
    } catch {
      return false;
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
    const wsUrl = `${wsProto}//${parsed.host}/api/app/v1/ws`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    const deviceKeys = restoreDeviceKeypair(this.pairing.seedB64);
    const serverEdPk = b64urlDecode(this.pairing.serverEd25519Pk);
    const serverPqPk = b64urlDecode(this.pairing.serverMldsa65Pk);
    const clientNonce = randomBytes(32);
    const kem = createEphemeralKem();
    let pendingTranscript: Uint8Array | null = null;
    let pendingServerNonce: Uint8Array | null = null;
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
      } catch {
        return;
      }

      if (frame.type === "auth.challenge") {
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
          ws.close();
          return;
        }

        const ss = decapsulateHybrid(kem, serverEphX, mlkemCt);
        pendingTranscript = transcript;
        pendingServerNonce = serverNonce;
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
        return;
      }

      if (frame.type === "auth.welcome") {
        if (!pendingSessionKey || !pendingTranscript || !pendingServerNonce) return;
        this.sessionKey = pendingSessionKey;
        this.sessionId = frame.session_id;
        this.bearerToken = deriveEpochBearerToken(
          pendingSessionKey,
          frame.session_id,
          frame.session_epoch,
        );
        this.retryCount = 0;
        if (this.isSameOrigin) {
          void this.refreshMediaCookie().catch(() => undefined);
        }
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
          if (this.isSameOrigin) {
            void this.refreshMediaCookie().catch(() => undefined);
          }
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
    for (const url of this.blobCache.values()) {
      URL.revokeObjectURL(url);
    }
    this.blobCache.clear();
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    if (!this.bearerToken) {
      throw new Error("尚未建立加密会话");
    }
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${this.bearerToken}`);
    if (init?.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    if (res.status === 401) {
      this.connect();
    }
    const data = (await res.json().catch(() => ({}))) as T & {
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(data.error?.message || `请求失败（HTTP ${res.status}）`);
    }
    return data;
  }

  private async refreshMediaCookie(): Promise<void> {
    await this.request("/api/app/v1/auth/session-cookie", { method: "POST" });
    this.sameOriginCookieReady = true;
  }

  getProfile(): Promise<AppProfileResponse> {
    return this.request("/api/app/v1/profile");
  }

  getTimeline(opts?: {
    beforeId?: string;
    limit?: number;
    channel?: AppChannel;
  }): Promise<AppTimelineResponse> {
    const q = new URLSearchParams();
    q.set("limit", String(opts?.limit ?? 40));
    if (opts?.beforeId) q.set("before_id", opts.beforeId);
    if (opts?.channel) q.set("channel", opts.channel);
    return this.request(`/api/app/v1/timeline?${q.toString()}`);
  }

  sendMessageHttp(body: AppSendMessageRequest): Promise<AppSendMessageResponse> {
    return this.request("/api/app/v1/messages", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  stopTurnHttp(turnId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/app/v1/turns/${encodeURIComponent(turnId)}/stop`, { method: "POST" });
  }

  getActiveTasks(): Promise<AppActiveTasksResponse> {
    return this.request("/api/app/v1/tasks/active");
  }

  respondConfirmation(
    ticketId: string,
    approved: boolean,
    confirmToken: string,
  ): Promise<{ ok: boolean } & AppConfirmRespondResponse> {
    return this.request(`/api/app/v1/confirmations/${encodeURIComponent(ticketId)}/respond`, {
      method: "POST",
      body: JSON.stringify({ approved, confirm_token: confirmToken }),
    });
  }

  abortTask(ticketId: string): Promise<{ ok: boolean; message: string }> {
    return this.request(`/api/app/v1/tasks/${encodeURIComponent(ticketId)}/abort`, {
      method: "POST",
    });
  }

  async uploadMedia(file: File, purpose: "chat" | "library" | "sticker" = "chat"): Promise<AppMediaRef> {
    const form = new FormData();
    form.append("file", file);
    form.append("purpose", purpose);
    const res = await this.request<{ media: AppMediaRef }>("/api/app/v1/media/upload", {
      method: "POST",
      body: form,
    });
    return res.media;
  }

  async resolveMediaUrl(mediaId: string): Promise<string> {
    if (this.isSameOrigin && this.sameOriginCookieReady) {
      return `${this.baseUrl}/api/app/v1/media/${encodeURIComponent(mediaId)}`;
    }
    const cached = this.blobCache.get(mediaId);
    if (cached) return cached;
    if (!this.bearerToken) throw new Error("会话未就绪");
    const res = await fetch(`${this.baseUrl}/api/app/v1/media/${encodeURIComponent(mediaId)}`, {
      headers: { Authorization: `Bearer ${this.bearerToken}` },
    });
    if (!res.ok) throw new Error(`媒体加载失败（HTTP ${res.status}）`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    if (this.blobCache.size > 120) {
      const oldest = this.blobCache.keys().next().value;
      if (oldest) {
        URL.revokeObjectURL(this.blobCache.get(oldest)!);
        this.blobCache.delete(oldest);
      }
    }
    this.blobCache.set(mediaId, url);
    return url;
  }

  getStickers(opts?: {
    q?: string;
    emotion?: string;
    sort?: "recent" | "popular" | "newest";
  }): Promise<AppStickerListResponse> {
    const q = new URLSearchParams();
    q.set("limit", "60");
    if (opts?.q) q.set("q", opts.q);
    if (opts?.emotion) q.set("emotion", opts.emotion);
    if (opts?.sort) q.set("sort", opts.sort);
    return this.request(`/api/app/v1/stickers?${q.toString()}`);
  }

  saveSticker(mediaId: string, note?: string): Promise<{ sticker: AppStickerItem }> {
    return this.request("/api/app/v1/stickers", {
      method: "POST",
      body: JSON.stringify({ media_id: mediaId, note }),
    });
  }

  getLibrary(opts?: {
    q?: string;
    kind?: "all" | "image" | "mixed" | "text";
    tag?: string;
  }): Promise<AppLibraryListResponse> {
    const q = new URLSearchParams();
    q.set("limit", "50");
    if (opts?.q) q.set("q", opts.q);
    if (opts?.kind) q.set("kind", opts.kind);
    if (opts?.tag) q.set("tag", opts.tag);
    return this.request(`/api/app/v1/library?${q.toString()}`);
  }

  createLibraryItem(input: {
    title?: string;
    summary: string;
    reason?: string;
    content?: string;
    tags?: string[];
    media_id?: string;
  }): Promise<{ item: AppLibraryItem }> {
    return this.request("/api/app/v1/library", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  updateLibraryItem(
    id: string,
    input: {
      title?: string;
      summary?: string;
      reason?: string;
      content?: string;
      tags?: string[];
      media_id?: string | null;
    },
  ): Promise<{ item: AppLibraryItem }> {
    return this.request(`/api/app/v1/library/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }

  deleteLibraryItem(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/app/v1/library/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  getFeed(opts?: {
    filter?: "all" | "unread" | "archived";
    limit?: number;
  }): Promise<AppFeedListResponse> {
    const q = new URLSearchParams();
    q.set("limit", String(opts?.limit ?? 40));
    if (opts?.filter) q.set("filter", opts.filter);
    return this.request(`/api/app/v1/feed?${q.toString()}`);
  }

  markFeedRead(id: string): Promise<{ ok: boolean; unread_count: number }> {
    return this.request(`/api/app/v1/feed/${encodeURIComponent(id)}/read`, { method: "POST" });
  }

  markAllFeedRead(): Promise<{ ok: boolean; marked: number; unread_count: number }> {
    return this.request("/api/app/v1/feed/read-all", {
      method: "POST",
      body: JSON.stringify({ until_ts: Date.now() }),
    });
  }

  archiveFeedItem(id: string, archived: boolean): Promise<{ ok: boolean; unread_count: number }> {
    return this.request(`/api/app/v1/feed/${encodeURIComponent(id)}/archive`, {
      method: "POST",
      body: JSON.stringify({ archived }),
    });
  }

  getDevices(): Promise<{ devices: AppDeviceSummary[] }> {
    return this.request("/api/app/v1/devices");
  }

  revokeDevice(deviceId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/app/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
    });
  }
}

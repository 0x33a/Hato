import {
  PQC_SUITE,
  b64urlDecode,
  computeHybridPubkeyFingerprint,
  hashPairingCodeHex,
  normalizePairingCode,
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
  type AppSendMessageRequest,
  type AppSendMessageResponse,
  type AppStickerListResponse,
  type AppTimelineResponse,
} from "@hato/protocol";
import { getPlatformBridge, type PairingRecord, type PlatformBridge } from "../platform/index.js";
import { normalizeServerUrl } from "./identity.js";

export async function probeServerMeta(serverUrl: string): Promise<AppMetaResponse> {
  const base = normalizeServerUrl(serverUrl);
  const res = await fetch(`${base}/api/app/v1/meta`);
  if (!res.ok) throw new Error(`无法连接服务（HTTP ${res.status}）`);
  return (await res.json()) as AppMetaResponse;
}

export async function pairWithServer(params: {
  serverUrl: string;
  code: string;
  deviceName: string;
  expectedFp?: string;
  bridge?: PlatformBridge;
}): Promise<PairingRecord> {
  const bridge = params.bridge ?? getPlatformBridge();
  const base = normalizeServerUrl(params.serverUrl);
  const normalizedCode = normalizePairingCode(params.code);
  if (!normalizedCode) throw new Error("配对码格式无效");

  const defaultName = bridge.kind === "tauri-desktop" ? "Hato Desktop" : "Hato Web";
  const deviceName = params.deviceName.trim() || defaultName;
  const prepared = await bridge.identity.preparePairingIdentity();
  const res = await fetch(`${base}/api/app/v1/auth/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code: normalizedCode,
      device_name: deviceName,
      platform: bridge.clientPlatform,
      app_version: "0.2.0",
      suite: PQC_SUITE,
      device_ed25519_pk: prepared.deviceEd25519Pk,
      device_mldsa65_pk: prepared.deviceMldsa65Pk,
    }),
  });

  const payload = (await res.json().catch(() => ({}))) as AppPairResponse & {
    error?: { message?: string };
  };
  if (!res.ok) throw new Error(payload.error?.message || `配对失败（HTTP ${res.status}）`);

  const serverPubkeyFp = computeHybridPubkeyFingerprint(
    b64urlDecode(payload.server_ed25519_pk),
    b64urlDecode(payload.server_mldsa65_pk),
  );

  return bridge.identity.commitPairingIdentity({
    pendingHandle: prepared.pendingHandle,
    serverUrl: base,
    deviceId: payload.device_id,
    deviceName,
    serverId: payload.server_id,
    serverEd25519Pk: payload.server_ed25519_pk,
    serverMldsa65Pk: payload.server_mldsa65_pk,
    serverPubkeyFp,
    codeHashHex: hashPairingCodeHex(normalizedCode),
    issuedAt: payload.issued_at,
    pairingSigEd25519: payload.pairing_sig_ed25519,
    pairingSigMldsa65: payload.pairing_sig_mldsa65,
    expectedFp: params.expectedFp ?? null,
  });
}

export class HatoAppApi {
  private sameOriginCookieReady = false;
  private readonly blobCache = new Map<string, string>();
  private readonly inFlightBlobs = new Map<string, Promise<string>>();
  private readonly abortController = new AbortController();
  private blobGen = 0;
  private lastUnauthorizedAt = 0;

  constructor(
    readonly baseUrl: string,
    private readonly getToken: () => string,
    private readonly onUnauthorized: () => void,
    private readonly bridge: PlatformBridge = getPlatformBridge(),
  ) {}

  private notifyUnauthorized(failedToken: string): void {
    if (!failedToken || this.getToken() !== failedToken) return;
    const now = Date.now();
    if (now - this.lastUnauthorizedAt < 1000) return;
    this.lastUnauthorizedAt = now;
    this.onUnauthorized();
  }

  get isSameOrigin(): boolean {
    try {
      return new URL(this.baseUrl).origin === window.location.origin;
    } catch {
      return false;
    }
  }

  clearBlobCache(): void {
    this.blobGen += 1;
    for (const url of this.blobCache.values()) {
      URL.revokeObjectURL(url);
    }
    this.blobCache.clear();
    this.inFlightBlobs.clear();
  }

  dispose(): void {
    this.abortController.abort();
    this.clearBlobCache();
  }

  async refreshMediaCookie(): Promise<void> {
    if (this.bridge.kind === "tauri-desktop" || !this.isSameOrigin) return;
    try {
      await this.request("/api/app/v1/auth/session-cookie", { method: "POST" });
      this.sameOriginCookieReady = true;
    } catch (err) {
      this.sameOriginCookieReady = false;
      throw err;
    }
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const token = this.getToken();
    if (!token) throw new Error("尚未建立加密会话");
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init?.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const signal = init?.signal
      ? AbortSignal.any([this.abortController.signal, init.signal])
      : this.abortController.signal;
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers, signal });
    if (res.status === 401) this.notifyUnauthorized(token);
    const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
    if (!res.ok) throw new Error(data.error?.message || `请求失败（HTTP ${res.status}）`);
    return data;
  }

  getTimeline(opts?: { beforeId?: string; limit?: number; channel?: AppChannel }): Promise<AppTimelineResponse> {
    const q = new URLSearchParams({ limit: String(opts?.limit ?? 40) });
    if (opts?.beforeId) q.set("before_id", opts.beforeId);
    if (opts?.channel) q.set("channel", opts.channel);
    return this.request(`/api/app/v1/timeline?${q.toString()}`);
  }

  sendMessageHttp(body: AppSendMessageRequest): Promise<AppSendMessageResponse> {
    return this.request("/api/app/v1/messages", { method: "POST", body: JSON.stringify(body) });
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
    return this.request(`/api/app/v1/tasks/${encodeURIComponent(ticketId)}/abort`, { method: "POST" });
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

  async resolveMediaUrl(mediaId: string, opts?: { variant?: "thumb" | "orig" }): Promise<string> {
    const nativeUrl = this.bridge.media.resolveMediaUrl(mediaId, opts);
    if (nativeUrl) {
      return nativeUrl;
    }
    const query = opts?.variant === "thumb" ? "?variant=thumb" : "";
    if (this.isSameOrigin && this.sameOriginCookieReady) {
      return `${this.baseUrl}/api/app/v1/media/${encodeURIComponent(mediaId)}${query}`;
    }
    const cacheKey = opts?.variant === "thumb" ? `${mediaId}__thumb` : mediaId;
    const cached = this.blobCache.get(cacheKey);
    if (cached) {
      this.blobCache.delete(cacheKey);
      this.blobCache.set(cacheKey, cached);
      return cached;
    }
    const existingFlight = this.inFlightBlobs.get(cacheKey);
    if (existingFlight) return existingFlight;

    const reqGen = this.blobGen;
    const task = (async () => {
      const token = this.getToken();
      if (!token) throw new Error("会话未就绪");
      const res = await fetch(
        `${this.baseUrl}/api/app/v1/media/${encodeURIComponent(mediaId)}${query}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: this.abortController.signal,
        },
      );
      if (res.status === 401) this.notifyUnauthorized(token);
      if (!res.ok) throw new Error(`媒体加载失败（HTTP ${res.status}）`);
      const url = URL.createObjectURL(await res.blob());
      if (reqGen !== this.blobGen || this.abortController.signal.aborted) {
        URL.revokeObjectURL(url);
        throw new Error("媒体请求已取消");
      }
      const prev = this.blobCache.get(cacheKey);
      if (prev && prev !== url) {
        URL.revokeObjectURL(prev);
        this.blobCache.delete(cacheKey);
      }
      if (this.blobCache.size >= 120) {
        const oldest = this.blobCache.keys().next().value;
        if (oldest) {
          URL.revokeObjectURL(this.blobCache.get(oldest)!);
          this.blobCache.delete(oldest);
        }
      }
      this.blobCache.set(cacheKey, url);
      return url;
    })().finally(() => {
      if (this.inFlightBlobs.get(cacheKey) === task) {
        this.inFlightBlobs.delete(cacheKey);
      }
    });
    this.inFlightBlobs.set(cacheKey, task);
    return task;
  }

  getStickers(opts?: { q?: string; emotion?: string; sort?: "recent" | "popular" | "newest" }): Promise<AppStickerListResponse> {
    const q = new URLSearchParams({ limit: "60" });
    if (opts?.q) q.set("q", opts.q);
    if (opts?.emotion) q.set("emotion", opts.emotion);
    if (opts?.sort) q.set("sort", opts.sort);
    return this.request(`/api/app/v1/stickers?${q.toString()}`);
  }

  getLibrary(opts?: { q?: string; kind?: "all" | "image" | "mixed" | "text"; tag?: string }): Promise<AppLibraryListResponse> {
    const q = new URLSearchParams({ limit: "50" });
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
    return this.request("/api/app/v1/library", { method: "POST", body: JSON.stringify(input) });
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
    return this.request(`/api/app/v1/library/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  getFeed(opts?: { filter?: "all" | "unread" | "archived"; limit?: number }): Promise<AppFeedListResponse> {
    const q = new URLSearchParams({ limit: String(opts?.limit ?? 40) });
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
    return this.request(`/api/app/v1/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
  }
}

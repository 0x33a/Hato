import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import {
  ED25519_PK_BYTES,
  MLDSA65_PK_BYTES,
  MLKEM768_EK_BYTES,
  PQC_SUITE,
  PROTOCOL_VERSION,
  X25519_PK_BYTES,
  b64urlDecode,
  b64urlEncode,
  buildClientProveSigningMessage,
  buildHandshakeTranscript,
  computeHybridKeyFingerprintHex,
  deriveSessionKey,
  encapsulateHybrid,
  hashPairingCodeHex,
  normalizePairingCode,
  randomBytes,
  verifyHybrid,
  type ActiveView,
  type ApiErrorPayload,
  type AppDeviceSummary,
  type AppErrorCode,
  type AppMetaResponse,
  type AppPairRequest,
  type AppPairResponse,
  type ClientWsFrame,
  type ServerDurableEvent,
  type ServerEphemeralFrame,
  type ServerWsFrame,
} from "@hato/protocol";
import type { AppEventHub, CatchupSubscription } from "../app-sync/event-hub.js";
import { toAppTaskCard } from "../app-sync/mappers.js";
import type { AppRepo } from "../db/repos/app-repo.js";
import {
  buildActiveTasksSnapshot,
  handleAppBusinessRoute,
  type AppBusinessDeps,
} from "./app-business-routes.js";
import { AppSessionStore, type VerifiedSession } from "./app-session-store.js";
import { AppApiError, AppTurnRunner } from "./app-turn-runner.js";
import type { ServerIdentity } from "./pqc-identity.js";
import { isAllowedAppOrigin, resolveClientRequestMeta } from "./trusted-proxy.js";

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const PAIR_RATE_LIMIT_MAX = 5;
const PAIR_RATE_LIMIT_WINDOW_MS = 60_000;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_SESSION_TTL_MS = 20 * 60_000;
const DEFAULT_SESSION_REFRESH_INTERVAL_MS = 15 * 60_000;
const MEDIA_COOKIE_NAME = "hato_app_media_session";

export interface SecurityAlertEvent {
  kind: "device_paired" | "device_revoked" | "pair_rate_limited";
  clientIp: string;
  deviceId?: string;
  deviceName?: string;
  platform?: string;
}

export interface AppServerOptions {
  host: string;
  port: number;
  serverVersion: string;
  canonicalUserId: string;
  companionName: string;
  avatarMediaId?: string | null;
  trustedProxies: readonly string[];
  allowedOrigins?: readonly string[];
  exposeMinimalHealth?: boolean;
  appDistDir?: string;
  appRepo: AppRepo;
  eventHub: AppEventHub;
  serverIdentity: ServerIdentity;
  sessionStore?: AppSessionStore;
  handshakeTimeoutMs?: number;
  sessionTtlMs?: number;
  sessionRefreshIntervalMs?: number;
  onSecurityAlert?: (event: SecurityAlertEvent) => void;
  getPendingTakeover?: () => boolean;
  business?: AppBusinessDeps;
  mediaMaxUploadMb?: number;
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

interface WsData {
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

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxHits: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const prev = this.hits.get(key) ?? [];
    const kept = prev.filter((ts) => ts > cutoff);
    if (kept.length >= this.maxHits) {
      this.hits.set(key, kept);
      return false;
    }
    kept.push(now);
    this.hits.set(key, kept);
    return true;
  }
}

function jsonResponse(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function errorResponse(
  code: AppErrorCode,
  message: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  const err: ApiErrorPayload = { code, message };
  return jsonResponse({ ok: false, error: err }, status, extraHeaders);
}

function buildCorsHeaders(req: Request, allowedOrigins: readonly string[], requestHost: string): Record<string, string> {
  const origin = req.headers.get("origin");
  if (!origin) return {};
  if (!isAllowedAppOrigin(origin, requestHost, allowedOrigins)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Credentials": "true",
    "Vary": "Origin",
  };
}

function staticMimeType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".woff2":
      return "font/woff2";
    case ".ico":
      return "image/x-icon";
    default:
      return "application/octet-stream";
  }
}

export class AppServer {
  readonly sessionStore: AppSessionStore;
  private server: Bun.Server<WsData> | null = null;
  private readonly pairLimiter = new SlidingWindowRateLimiter(PAIR_RATE_LIMIT_MAX, PAIR_RATE_LIMIT_WINDOW_MS);
  private readonly socketsByDevice = new Map<string, Set<ServerWebSocket<WsData>>>();
  private readonly allowedOrigins: readonly string[];
  private readonly handshakeTimeoutMs: number;
  private readonly sessionTtlMs: number;
  private readonly sessionRefreshIntervalMs: number;
  private readonly turnRunner: AppTurnRunner | null;
  private readonly mediaMaxUploadMb: number;

  constructor(private readonly opts: AppServerOptions) {
    this.sessionStore = opts.sessionStore ?? new AppSessionStore();
    this.allowedOrigins = opts.allowedOrigins ?? [];
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.sessionRefreshIntervalMs = opts.sessionRefreshIntervalMs ?? DEFAULT_SESSION_REFRESH_INTERVAL_MS;
    this.mediaMaxUploadMb = opts.mediaMaxUploadMb ?? 25;
    this.turnRunner = opts.business
      ? new AppTurnRunner({
          getConfig: opts.business.getConfig,
          repo: opts.business.repo,
          actorLock: opts.business.actorLock,
          getPersonaRuntime: opts.business.getPersonaRuntime,
          compactionManager: opts.business.compactionManager,
          getTicketCoordinator: opts.business.getTicketCoordinator,
          getStickerStore: () => opts.business?.getStickerService?.()?.getStore() ?? null,
          tryHandleConfirmText: opts.business.tryHandleConfirmText,
          eventHub: opts.eventHub,
          broadcastEphemeral: (frame) => this.broadcastEphemeral(frame),
        })
      : null;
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

  private authenticateMedia(req: Request): VerifiedSession | null {
    const bearer = this.authenticateBearer(req);
    if (bearer) return bearer;
    const cookieHeader = req.headers.get("cookie") ?? "";
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      if (key === MEDIA_COOKIE_NAME) {
        const val = part.slice(idx + 1).trim();
        return this.sessionStore.verifyMediaCookie(val);
      }
    }
    return null;
  }

  get port(): number {
    if (!this.server) throw new Error("AppServer is not started");
    return this.server.port ?? this.opts.port;
  }

  get url(): string {
    const host = this.opts.host.includes(":") ? `[${this.opts.host}]` : this.opts.host;
    return `http://${host}:${this.port}`;
  }

  start(): void {
    if (this.server) return;
    this.server = Bun.serve<WsData>({
      hostname: this.opts.host,
      port: this.opts.port,
      fetch: (req, server) => this.handleHttp(req, server),
      websocket: {
        maxPayloadLength: 1024 * 1024,
        open: (ws) => this.handleWsOpen(ws),
        message: (ws, message) => this.handleWsMessage(ws, message),
        close: (ws) => this.handleWsClose(ws),
      },
    });
  }

  stop(closeActiveConnections = true): void {
    this.turnRunner?.stopAll();
    if (!this.server) return;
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
    this.server.stop(closeActiveConnections);
    this.server = null;
  }

  /**
   * Revokes a device in DB, purges in-memory sessions, emits durable event,
   * and immediately kicks all active WebSocket connections for that device.
   */
  revokeDevice(deviceId: string, clientIp = "internal"): boolean {
    const revoked = this.opts.appRepo.revokeDevice(deviceId);
    this.sessionStore.revokeDevice(deviceId);

    if (revoked) {
      this.opts.eventHub.publish(this.opts.canonicalUserId, {
        type: "device.revoked",
        device_id: deviceId,
      });
      this.opts.onSecurityAlert?.({
        kind: "device_revoked",
        clientIp,
        deviceId,
      });
    }

    const activeSet = this.socketsByDevice.get(deviceId);
    if (activeSet) {
      for (const ws of [...activeSet]) {
        this.sendWs(ws, {
          type: "auth.error",
          code: "DEVICE_REVOKED",
          message: "This device has been revoked",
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
    return revoked;
  }

  isDeviceOnline(deviceId: string): boolean {
    const set = this.socketsByDevice.get(deviceId);
    return Boolean(set && set.size > 0);
  }

  private async handleHttp(req: Request, server: Bun.Server<WsData>): Promise<Response | undefined> {
    const parsedUrl = new URL(req.url);
    const pathname = parsedUrl.pathname;
    const requestHost = req.headers.get("host") ?? parsedUrl.host;
    const peerIp = server.requestIP(req)?.address ?? "";
    const meta = resolveClientRequestMeta(req, peerIp, this.opts.trustedProxies);
    const origin = req.headers.get("origin");

    if (!isAllowedAppOrigin(origin, requestHost, this.allowedOrigins)) {
      return errorResponse("UNAUTHORIZED", "Origin not allowed", 403);
    }
    const cors = buildCorsHeaders(req, this.allowedOrigins, requestHost);

    if (req.method === "OPTIONS" && pathname.startsWith("/api/app/v1/")) {
      return new Response(null, { status: 204, headers: cors });
    }

    // Minimal optional health endpoint (never exposes version/schema details)
    if (pathname === "/api/health" && req.method === "GET") {
      if (!this.opts.exposeMinimalHealth) {
        return errorResponse("NOT_FOUND", "Not found", 404, cors);
      }
      return jsonResponse({ ok: true }, 200, cors);
    }

    // Physical route isolation: never expose Console or internal routes on App Listener.
    if (
      pathname === "/console" ||
      pathname.startsWith("/console/") ||
      (pathname.startsWith("/api/") && !pathname.startsWith("/api/app/v1/"))
    ) {
      return errorResponse("NOT_FOUND", "Not found", 404, cors);
    }

    // WebSocket upgrade (NO URL token allowed)
    if (pathname === "/api/app/v1/ws") {
      if (parsedUrl.searchParams.has("token")) {
        return errorResponse("UNAUTHORIZED", "URL token query parameter is forbidden", 401, cors);
      }
      const upgraded = server.upgrade(req, {
        data: {
          connId: `ws_${b64urlEncode(randomBytes(6))}`,
          requestHost,
          clientIp: meta.clientIp,
          authenticated: false,
          deviceId: null,
          sessionId: null,
          canonicalUserId: null,
          focused: false,
          activeView: "chat",
          pendingHandshake: null,
          handshakeTimer: null,
          refreshTimer: null,
          subscription: null,
        },
      });
      if (upgraded) return undefined;
      return errorResponse("INVALID_REQUEST", "WebSocket upgrade failed", 400, cors);
    }

    if (pathname === "/api/app/v1/meta" && req.method === "GET") {
      const payload: AppMetaResponse = {
        server_id: this.opts.serverIdentity.serverId,
        server_version: this.opts.serverVersion,
        server_pubkey_fp: this.opts.serverIdentity.serverPubkeyFp,
        supported_suites: [PQC_SUITE],
        protocol_range: [PROTOCOL_VERSION, PROTOCOL_VERSION],
        companion: {
          name: this.opts.companionName,
          avatar_media_id: this.opts.avatarMediaId ?? null,
        },
        pairing_required: true,
      };
      return jsonResponse({ ok: true, ...payload }, 200, cors);
    }

    if (pathname === "/api/app/v1/auth/pair" && req.method === "POST") {
      return this.handlePair(req, meta.clientIp, cors);
    }

    if (pathname === "/api/app/v1/auth/session-cookie" && req.method === "POST") {
      const session = this.authenticateBearer(req);
      if (!session) return errorResponse("UNAUTHORIZED", "Invalid or expired session token", 401, cors);
      const expiresAt = Date.now() + this.sessionTtlMs;
      const cookieVal = this.sessionStore.signMediaCookie(session.sessionId, session.deviceId, expiresAt);
      const attrs = [
        `${MEDIA_COOKIE_NAME}=${cookieVal}`,
        "HttpOnly",
        "SameSite=Strict",
        "Path=/api/app/v1/media/",
        `Max-Age=${Math.floor(this.sessionTtlMs / 1000)}`,
      ];
      if (meta.isHttps) attrs.push("Secure");
      return jsonResponse(
        { ok: true, expires_at: expiresAt },
        200,
        { ...cors, "Set-Cookie": attrs.join("; ") },
      );
    }

    if (pathname === "/api/app/v1/devices" && req.method === "GET") {
      const session = this.authenticateBearer(req);
      if (!session) return errorResponse("UNAUTHORIZED", "Invalid or expired session token", 401, cors);
      const rows = this.opts.appRepo.listDevices(session.canonicalUserId);
      const devices: AppDeviceSummary[] = rows.map((r) => ({
        device_id: r.deviceId,
        name: r.name,
        platform: r.platform as AppDeviceSummary["platform"],
        app_version: r.appVersion,
        suite: PQC_SUITE,
        key_fingerprint: r.keyFingerprint,
        is_current: r.deviceId === session.deviceId,
        online: this.isDeviceOnline(r.deviceId),
        last_ack_seq: r.lastAckSeq,
        last_seen_at: r.lastSeenAt,
        created_at: r.createdAt,
      }));
      return jsonResponse({ ok: true, devices }, 200, cors);
    }

    const deviceMatch = /^\/api\/app\/v1\/devices\/([^/]+)$/.exec(pathname);
    if (deviceMatch) {
      const session = this.authenticateBearer(req);
      if (!session) return errorResponse("UNAUTHORIZED", "Invalid or expired session token", 401, cors);
      const targetId = decodeURIComponent(deviceMatch[1]!);
      const existing = this.opts.appRepo.getDeviceById(targetId);
      if (!existing || existing.canonicalUserId !== session.canonicalUserId || existing.revokedAt !== null) {
        return errorResponse("NOT_FOUND", "Device not found", 404, cors);
      }

      if (req.method === "PATCH") {
        const body = await this.readJsonBody(req);
        if (!body.ok) return errorResponse("INVALID_REQUEST", body.error, 400, cors);
        const obj = body.value as Record<string, unknown>;
        const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 80) : undefined;
        const pushToken =
          obj.push_token === null
            ? null
            : typeof obj.push_token === "string"
              ? obj.push_token.trim()
              : undefined;
        const updated = this.opts.appRepo.updateDevice(targetId, { name, pushToken });
        return jsonResponse({ ok: true, device_id: updated?.deviceId ?? targetId, name: updated?.name }, 200, cors);
      }

      if (req.method === "DELETE") {
        this.revokeDevice(targetId, meta.clientIp);
        return jsonResponse({ ok: true, device_id: targetId, revoked: true }, 200, cors);
      }
    }

    if (pathname.startsWith("/api/app/v1/") && this.opts.business && this.turnRunner) {
      const handled = await handleAppBusinessRoute({
        req,
        url: new URL(req.url),
        pathname,
        cors,
        business: this.opts.business,
        eventHub: this.opts.eventHub,
        turnRunner: this.turnRunner,
        companionName: this.opts.companionName,
        avatarMediaId: this.opts.avatarMediaId ?? null,
        mediaMaxUploadMb: this.mediaMaxUploadMb,
        getPendingTakeover: () => this.opts.getPendingTakeover?.() ?? false,
        authenticateBearer: (r) => this.authenticateBearer(r),
        authenticateMedia: (r) => this.authenticateMedia(r),
      });
      if (handled) return handled;
    }

    if (pathname.startsWith("/api/app/v1/")) {
      return errorResponse("NOT_FOUND", "Not found", 404, cors);
    }

    return this.serveStatic(pathname);
  }

  private async handlePair(
    req: Request,
    clientIp: string,
    cors: Record<string, string>,
  ): Promise<Response> {
    if (!this.pairLimiter.allow(clientIp)) {
      this.opts.onSecurityAlert?.({ kind: "pair_rate_limited", clientIp });
      return errorResponse("RATE_LIMITED", "Too many pairing attempts; try again later", 429, cors);
    }

    const body = await this.readJsonBody(req);
    if (!body.ok) return errorResponse("INVALID_REQUEST", body.error, 400, cors);

    const reqData = body.value as Partial<AppPairRequest>;
    if (reqData.suite !== PQC_SUITE) {
      return errorResponse("SUITE_UNSUPPORTED", `Unsupported suite; expected ${PQC_SUITE}`, 400, cors);
    }

    const normalizedCode = typeof reqData.code === "string" ? normalizePairingCode(reqData.code) : null;
    if (!normalizedCode) {
      return errorResponse("PAIRING_INVALID", "Invalid pairing code format", 400, cors);
    }

    const deviceName = typeof reqData.device_name === "string" ? reqData.device_name.trim().slice(0, 80) : "";
    const platform = typeof reqData.platform === "string" ? reqData.platform.trim() : "";
    const appVersion = typeof reqData.app_version === "string" ? reqData.app_version.trim().slice(0, 40) : "";
    if (!deviceName || !platform) {
      return errorResponse("INVALID_REQUEST", "device_name and platform are required", 400, cors);
    }

    let edPk: Uint8Array;
    let pqPk: Uint8Array;
    try {
      edPk = b64urlDecode(String(reqData.device_ed25519_pk ?? ""));
      pqPk = b64urlDecode(String(reqData.device_mldsa65_pk ?? ""));
    } catch {
      return errorResponse("INVALID_REQUEST", "Invalid device public key encoding", 400, cors);
    }
    if (edPk.length !== ED25519_PK_BYTES || pqPk.length !== MLDSA65_PK_BYTES) {
      return errorResponse("INVALID_REQUEST", "Invalid hybrid public key lengths", 400, cors);
    }

    const codeHashHex = hashPairingCodeHex(normalizedCode);
    const keyFingerprintHex = computeHybridKeyFingerprintHex(edPk, pqPk);
    const issuedAt = Date.now();

    const result = this.opts.appRepo.consumePairingTokenAndCreateDevice({
      codeHash: codeHashHex,
      now: issuedAt,
      device: {
        name: deviceName,
        platform,
        appVersion,
        suite: PQC_SUITE,
        ed25519Pk: b64urlEncode(edPk),
        mldsa65Pk: b64urlEncode(pqPk),
        keyFingerprint: keyFingerprintHex,
      },
    });

    if (!result.ok) {
      if (result.reason === "expired") {
        return errorResponse("PAIRING_EXPIRED", "Pairing code has expired", 410, cors);
      }
      if (result.reason === "duplicate_key") {
        return errorResponse("CONFLICT", "Device public key is already registered", 409, cors);
      }
      return errorResponse("PAIRING_INVALID", "Invalid or already used pairing code", 401, cors);
    }

    const sigs = this.opts.serverIdentity.signPairingReceipt({
      codeHashHex,
      deviceKeyFingerprintHex: keyFingerprintHex,
      deviceId: result.device.deviceId,
      issuedAt,
    });

    this.opts.onSecurityAlert?.({
      kind: "device_paired",
      clientIp,
      deviceId: result.device.deviceId,
      deviceName: result.device.name,
      platform: result.device.platform,
    });

    const resp: AppPairResponse = {
      device_id: result.device.deviceId,
      server_id: this.opts.serverIdentity.serverId,
      server_ed25519_pk: this.opts.serverIdentity.serverEd25519PkB64,
      server_mldsa65_pk: this.opts.serverIdentity.serverMldsa65PkB64,
      pairing_sig_ed25519: sigs.sigEd25519,
      pairing_sig_mldsa65: sigs.sigMldsa65,
      issued_at: issuedAt,
    };
    return jsonResponse({ ok: true, ...resp }, 201, cors);
  }

  private authenticateBearer(req: Request): VerifiedSession | null {
    const auth = req.headers.get("authorization") ?? "";
    if (!auth.toLowerCase().startsWith("bearer ")) return null;
    const token = auth.slice(7).trim();
    const verified = this.sessionStore.verifyBearerToken(token);
    if (!verified) return null;
    const device = this.opts.appRepo.getDeviceById(verified.deviceId);
    if (!device || device.revokedAt !== null) {
      this.sessionStore.revokeDevice(verified.deviceId);
      return null;
    }
    return verified;
  }

  private async readJsonBody(
    req: Request,
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
    const ct = (req.headers.get("content-type") ?? "").toLowerCase();
    if (!ct.includes("application/json")) {
      return { ok: false, error: "Content-Type must be application/json" };
    }
    const raw = await req.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_JSON_BODY_BYTES) {
      return { ok: false, error: "Request body exceeds maximum JSON limit" };
    }
    try {
      return { ok: true, value: JSON.parse(raw) };
    } catch {
      return { ok: false, error: "Malformed JSON body" };
    }
  }

  private serveStatic(pathname: string): Response {
    if (!this.opts.appDistDir) {
      return new Response(
        "Hato App frontend (app/dist) is not configured. Build app/ and restart.",
        { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } },
      );
    }
    const distRoot = resolve(this.opts.appDistDir);
    const indexHtml = join(distRoot, "index.html");
    if (!existsSync(indexHtml)) {
      return new Response(
        "Hato App frontend (app/dist/index.html) is not built yet.",
        { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } },
      );
    }

    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const candidate = resolve(distRoot, rel);
    if (!candidate.startsWith(distRoot + "/") && candidate !== distRoot) {
      return new Response("Forbidden", { status: 403 });
    }

    let filePath = indexHtml;
    if (existsSync(candidate)) {
      const st = statSync(candidate);
      if (st.isFile()) filePath = candidate;
    }

    return new Response(readFileSync(filePath), {
      status: 200,
      headers: {
        "Content-Type": staticMimeType(filePath),
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  // --- WebSocket Handlers ---

  private handleWsOpen(ws: ServerWebSocket<WsData>): void {
    ws.data.handshakeTimer = setTimeout(() => {
      if (!ws.data.authenticated) {
        this.sendWs(ws, {
          type: "auth.error",
          code: "UNAUTHORIZED",
          message: "Handshake timeout",
        });
        try {
          ws.close(4001, "HANDSHAKE_TIMEOUT");
        } catch {
          // Ignore close error.
        }
      }
    }, this.handshakeTimeoutMs);
  }

  private handleWsMessage(ws: ServerWebSocket<WsData>, rawMessage: string | Buffer | Uint8Array): void {
    let frame: ClientWsFrame;
    try {
      const text = typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage);
      frame = JSON.parse(text) as ClientWsFrame;
    } catch {
      this.failWsAuth(ws, "HANDSHAKE_FAILED", "Invalid JSON frame", 4001);
      return;
    }

    if (!ws.data.authenticated) {
      if (frame.type === "auth.hello") {
        this.handleWsHello(ws, frame);
      } else if (frame.type === "auth.prove") {
        this.handleWsProve(ws, frame);
      } else {
        this.failWsAuth(ws, "UNAUTHORIZED", "Authentication required", 4001);
      }
      return;
    }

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
        if (!this.turnRunner || !ws.data.canonicalUserId) {
          this.sendWs(ws, {
            type: "chat.ack",
            client_msg_id: frame.client_msg_id,
            accepted: false,
            error: { code: "UNAVAILABLE", message: "Chat backend not configured" },
          });
          break;
        }
        void this.turnRunner
          .sendMessage(ws.data.canonicalUserId, {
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
            const message = err instanceof Error ? err.message : String(err);
            this.sendWs(ws, {
              type: "chat.ack",
              client_msg_id: frame.client_msg_id,
              accepted: false,
              error: { code, message },
            });
          });
        break;
      }
      case "chat.stop":
        if (this.turnRunner && ws.data.canonicalUserId) {
          this.turnRunner.stopTurn(ws.data.canonicalUserId, frame.turn_id);
        }
        break;
      case "confirm.respond": {
        const business = this.opts.business;
        if (business?.onConfirmActionDetailed && ws.data.canonicalUserId) {
          const uid = ws.data.canonicalUserId;
          void business
            .onConfirmActionDetailed(frame.ticket_id, frame.approved, frame.confirm_token, {
              requireConfirmToken: true,
            })
            .then((result) => {
              const outcome =
                result.outcome === "approved" ||
                result.outcome === "cancelled" ||
                result.outcome === "expired"
                  ? result.outcome
                  : "failed";
              this.opts.eventHub.publish(uid, {
                type: "confirm.resolved",
                ticket_id: frame.ticket_id,
                outcome,
                summary: result.message,
              });
            });
        }
        break;
      }
      case "task.abort": {
        const business = this.opts.business;
        if (business?.stopTicket && ws.data.canonicalUserId) {
          const uid = ws.data.canonicalUserId;
          void business.stopTicket(uid, frame.ticket_id).then(() => {
            const updated = business.repo.getTicket(frame.ticket_id);
            if (updated) {
              this.opts.eventHub.publish(uid, {
                type: "task.card.upsert",
                task: toAppTaskCard(updated),
              });
            }
          });
        }
        break;
      }
    }
  }

  private handleWsHello(
    ws: ServerWebSocket<WsData>,
    frame: Extract<ClientWsFrame, { type: "auth.hello" }>,
  ): void {
    if (frame.protocol_version !== PROTOCOL_VERSION) {
      this.failWsAuth(ws, "PROTOCOL_UNSUPPORTED", `Expected protocol_version ${PROTOCOL_VERSION}`, 4002);
      return;
    }
    if (frame.suite !== PQC_SUITE) {
      this.failWsAuth(ws, "SUITE_UNSUPPORTED", `Expected suite ${PQC_SUITE}`, 4002);
      return;
    }
    if (ws.data.pendingHandshake) {
      this.failWsAuth(ws, "HANDSHAKE_FAILED", "Duplicate auth.hello", 4001);
      return;
    }

    const device = this.opts.appRepo.getDeviceById(frame.device_id);
    if (!device) {
      this.failWsAuth(ws, "UNAUTHORIZED", "Unknown device", 4001);
      return;
    }
    if (device.revokedAt !== null) {
      this.failWsAuth(ws, "DEVICE_REVOKED", "Device has been revoked", 4003);
      return;
    }

    let clientNonce: Uint8Array;
    let clientEphX25519Pk: Uint8Array;
    let clientEphMlkem768Ek: Uint8Array;
    let deviceEd25519Pk: Uint8Array;
    let deviceMldsa65Pk: Uint8Array;
    try {
      clientNonce = b64urlDecode(frame.client_nonce);
      clientEphX25519Pk = b64urlDecode(frame.eph_x25519_pk);
      clientEphMlkem768Ek = b64urlDecode(frame.eph_mlkem768_ek);
      deviceEd25519Pk = b64urlDecode(device.ed25519Pk);
      deviceMldsa65Pk = b64urlDecode(device.mldsa65Pk);
    } catch {
      this.failWsAuth(ws, "HANDSHAKE_FAILED", "Malformed handshake key encoding", 4001);
      return;
    }

    if (
      clientNonce.length !== 32 ||
      clientEphX25519Pk.length !== X25519_PK_BYTES ||
      clientEphMlkem768Ek.length !== MLKEM768_EK_BYTES
    ) {
      this.failWsAuth(ws, "HANDSHAKE_FAILED", "Invalid handshake key lengths", 4001);
      return;
    }

    const serverNonce = randomBytes(32);
    const encaps = encapsulateHybrid(clientEphX25519Pk, clientEphMlkem768Ek);
    const transcriptHash = buildHandshakeTranscript({
      suite: PQC_SUITE,
      host: ws.data.requestHost,
      serverId: this.opts.serverIdentity.serverId,
      deviceId: device.deviceId,
      clientNonce,
      serverNonce,
      clientEphX25519Pk,
      clientEphMlkem768Ek,
      serverEphX25519Pk: encaps.serverEphX25519Pk,
      mlkem768Ct: encaps.mlkem768Ct,
    });
    const serverSigs = this.opts.serverIdentity.signChallenge(transcriptHash);

    ws.data.pendingHandshake = {
      deviceId: device.deviceId,
      host: ws.data.requestHost,
      clientNonce,
      serverNonce,
      clientEphX25519Pk,
      clientEphMlkem768Ek,
      serverEphX25519Pk: encaps.serverEphX25519Pk,
      mlkem768Ct: encaps.mlkem768Ct,
      sharedSecret: encaps.sharedSecret,
      transcriptHash,
      deviceEd25519Pk,
      deviceMldsa65Pk,
    };

    this.sendWs(ws, {
      type: "auth.challenge",
      server_nonce: b64urlEncode(serverNonce),
      eph_x25519_pk: b64urlEncode(encaps.serverEphX25519Pk),
      mlkem768_ct: b64urlEncode(encaps.mlkem768Ct),
      sig_ed25519: serverSigs.sigEd25519,
      sig_mldsa65: serverSigs.sigMldsa65,
    });
  }

  private handleWsProve(
    ws: ServerWebSocket<WsData>,
    frame: Extract<ClientWsFrame, { type: "auth.prove" }>,
  ): void {
    const hs = ws.data.pendingHandshake;
    if (!hs) {
      this.failWsAuth(ws, "HANDSHAKE_FAILED", "auth.prove received before auth.hello", 4001);
      return;
    }

    const proveMsg = buildClientProveSigningMessage(hs.transcriptHash);
    const valid = verifyHybrid(
      { ed25519Pk: hs.deviceEd25519Pk, mldsa65Pk: hs.deviceMldsa65Pk },
      proveMsg,
      { sigEd25519: frame.sig_ed25519, sigMldsa65: frame.sig_mldsa65 },
    );
    if (!valid) {
      this.failWsAuth(ws, "HANDSHAKE_FAILED", "Invalid device hybrid signature", 4001);
      return;
    }

    const device = this.opts.appRepo.getDeviceById(hs.deviceId);
    if (!device || device.revokedAt !== null) {
      this.failWsAuth(ws, "DEVICE_REVOKED", "Device has been revoked", 4003);
      return;
    }

    if (ws.data.handshakeTimer) {
      clearTimeout(ws.data.handshakeTimer);
      ws.data.handshakeTimer = null;
    }

    const sessionKey = deriveSessionKey(
      hs.sharedSecret,
      hs.clientNonce,
      hs.serverNonce,
      hs.transcriptHash,
    );
    const session = this.sessionStore.createSession({
      deviceId: device.deviceId,
      canonicalUserId: device.canonicalUserId,
      sessionKey,
      ttlMs: this.sessionTtlMs,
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

    const taskSnap = this.opts.business
      ? buildActiveTasksSnapshot(this.opts.business.repo, device.canonicalUserId)
      : { activeTasks: [], pendingConfirmations: [] };
    const activeTurn = this.turnRunner?.getActiveTurn() ?? null;
    const status = this.turnRunner?.getPresenceStatus(taskSnap.activeTasks.length > 0) ?? "online";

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
        avatar_media_id: this.opts.avatarMediaId ?? null,
        status,
      },
      active_turn: activeTurn,
      active_tasks: taskSnap.activeTasks,
      pending_confirmations: taskSnap.pendingConfirmations,
      pending_takeover: this.opts.getPendingTakeover?.() ?? false,
      unread_feed_count: this.opts.appRepo.countUnreadFeed(device.canonicalUserId),
    });

    if (sub.syncMode === "delta") {
      if (sub.batch.length > 0) {
        this.sendWs(ws, { type: "sync.batch", events: sub.batch });
      }
      this.sendWs(ws, { type: "sync.caught_up", seq: sub.currentSeq });
    } else if (sub.syncMode === "reset_required") {
      this.sendWs(ws, {
        type: "sync.reset_required",
        current_seq: sub.currentSeq,
        reason: frame.after_seq <= 0 ? "initial" : "compacted",
      });
    }

    sub.releaseBuffer();

    ws.data.refreshTimer = setInterval(() => {
      if (!ws.data.sessionId) return;
      const refreshed = this.sessionStore.refreshSession(ws.data.sessionId, {
        ttlMs: this.sessionTtlMs,
      });
      if (refreshed) {
        this.sendWs(ws, {
          type: "auth.session_refresh",
          session_epoch: refreshed.epoch,
          session_expires_at: refreshed.expiresAt,
        });
      }
    }, this.sessionRefreshIntervalMs);
  }

  private handleWsClose(ws: ServerWebSocket<WsData>): void {
    this.cleanupWsData(ws.data);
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
      this.sessionStore.deleteSession(data.sessionId);
      data.sessionId = null;
    }
    if (data.deviceId) {
      const set = this.socketsByDevice.get(data.deviceId);
      if (set) {
        for (const ws of set) {
          if (ws.data.connId === data.connId) {
            set.delete(ws);
          }
        }
        if (set.size === 0) this.socketsByDevice.delete(data.deviceId);
      }
    }
    data.pendingHandshake = null;
  }

  private failWsAuth(
    ws: ServerWebSocket<WsData>,
    code: Extract<ServerWsFrame, { type: "auth.error" }>["code"],
    message: string,
    closeCode: number,
  ): void {
    this.sendWs(ws, { type: "auth.error", code, message });
    this.cleanupWsData(ws.data);
    try {
      ws.close(closeCode, code);
    } catch {
      // Ignore close error.
    }
  }

  private sendWs(ws: ServerWebSocket<WsData>, frame: ServerWsFrame): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // Ignore send errors on closing sockets.
    }
  }
}

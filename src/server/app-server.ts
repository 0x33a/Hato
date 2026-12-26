import {
  ED25519_PK_BYTES,
  MLDSA65_PK_BYTES,
  PQC_SUITE,
  PROTOCOL_VERSION,
  b64urlDecode,
  computeHybridKeyFingerprintHex,
  hashPairingCodeHex,
  normalizePairingCode,
  randomBytes,
  type AppMetaResponse,
  type AppPairRequest,
  type AppPairResponse,
  type ServerEphemeralFrame,
} from "@hato/protocol";
import type { AppEventHub } from "../app-sync/event-hub.js";
import { LiveTurnBridge } from "../app-sync/live-turn-bridge.js";
import { AppOmnichannelProjector } from "../app-sync/omnichannel-projector.js";
import { toAppDeviceSummary } from "../app-sync/mappers.js";
import type { AppRepo } from "../db/repos/app-repo.js";
import { summarizeError } from "../utils/logger.js";
import { handleAppBusinessRoute, type AppBusinessDeps } from "./app-business-routes.js";
import {
  AppApiError,
  MEDIA_COOKIE_NAME,
  SlidingWindowRateLimiter,
  appError,
  appJson,
  parseCookieValue,
  readAppJsonBody,
  serveAppStaticAsset,
} from "./app-http-utils.js";
import { dispatchAppRoutes, type AppRouteDef } from "./app-router.js";
import { AppSessionStore, type VerifiedSession } from "./app-session-store.js";
import { AppTurnRunner } from "./app-turn-runner.js";
import { AppWsHandler, type SecurityAlertEvent, type WsData } from "./app-ws-handler.js";
import type { ServerIdentity } from "./pqc-identity.js";
import { isAllowedAppOrigin, resolveClientRequestMeta } from "./trusted-proxy.js";

export type { SecurityAlertEvent };

const PAIR_RATE_LIMIT_MAX = 5;
const PAIR_RATE_LIMIT_WINDOW_MS = 60_000;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_SESSION_TTL_MS = 20 * 60_000;
const DEFAULT_SESSION_REFRESH_INTERVAL_MS = 15 * 60_000;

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
  liveTurnBridge?: LiveTurnBridge;
}

export class AppServer {
  readonly sessionStore: AppSessionStore;
  private server: Bun.Server<WsData> | null = null;
  private readonly pairLimiter = new SlidingWindowRateLimiter(PAIR_RATE_LIMIT_MAX, PAIR_RATE_LIMIT_WINDOW_MS);
  private readonly allowedOrigins: readonly string[];
  private readonly sessionTtlMs: number;
  private readonly mediaMaxUploadMb: number;
  private readonly liveTurnBridge: LiveTurnBridge;
  private readonly projector: AppOmnichannelProjector | null;
  private readonly turnRunner: AppTurnRunner | null;
  private readonly wsHandler: AppWsHandler;

  constructor(private readonly opts: AppServerOptions) {
    this.sessionStore = opts.sessionStore ?? new AppSessionStore();
    this.allowedOrigins = opts.allowedOrigins ?? [];
    this.sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.mediaMaxUploadMb = opts.mediaMaxUploadMb ?? 50;
    this.liveTurnBridge = opts.liveTurnBridge ?? new LiveTurnBridge();
    this.liveTurnBridge.setBroadcaster((frame) => this.broadcastEphemeral(frame));

    this.projector = opts.business
      ? new AppOmnichannelProjector({
          repo: opts.business.repo,
          eventHub: opts.eventHub,
          getBubbleCfg: () => {
            const raw = opts.business!.getConfig().gateway.bubbles;
            return {
              enabled: raw.enabled,
              maxPerTurn: raw.max_per_turn,
              delimiter: raw.delimiter,
            };
          },
        })
      : null;
    this.projector?.start();

    this.wsHandler = new AppWsHandler({
      canonicalUserId: opts.canonicalUserId,
      serverVersion: opts.serverVersion,
      companionName: opts.companionName,
      avatarMediaId: opts.avatarMediaId ?? null,
      appRepo: opts.appRepo,
      eventHub: opts.eventHub,
      serverIdentity: opts.serverIdentity,
      sessionStore: this.sessionStore,
      handshakeTimeoutMs: opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
      sessionTtlMs: this.sessionTtlMs,
      sessionRefreshIntervalMs: opts.sessionRefreshIntervalMs ?? DEFAULT_SESSION_REFRESH_INTERVAL_MS,
      getPendingTakeover: () => opts.getPendingTakeover?.() ?? false,
      getBusiness: () => opts.business,
      getTurnRunner: () => this.turnRunner,
      onSecurityAlert: opts.onSecurityAlert,
    });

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
          liveTurnBridge: this.liveTurnBridge,
          dataDir: opts.business.dataDir,
          broadcastEphemeral: (frame) => this.broadcastEphemeral(frame),
        })
      : null;
  }

  getLiveTurnBridge(): LiveTurnBridge {
    return this.liveTurnBridge;
  }

  getProjector(): AppOmnichannelProjector | null {
    return this.projector;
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
      maxRequestBodySize: ((this.opts.mediaMaxUploadMb ?? 50) + 2) * 1024 * 1024,
      fetch: (req, server) => this.handleHttp(req, server),
      websocket: {
        maxPayloadLength: 1024 * 1024,
        open: (ws) => this.wsHandler.handleOpen(ws),
        message: (ws, message) => this.wsHandler.handleMessage(ws, message),
        close: (ws) => this.wsHandler.handleClose(ws),
      },
    });
  }

  stop(closeActiveConnections = true): void {
    this.turnRunner?.stopAll();
    this.projector?.stop();
    if (!this.server) return;
    this.wsHandler.closeAll();
    this.server.stop(closeActiveConnections);
    this.server = null;
  }

  broadcastEphemeral(frame: ServerEphemeralFrame): void {
    this.wsHandler.broadcastEphemeral(frame);
  }

  isDeviceOnline(deviceId: string): boolean {
    return this.wsHandler.isDeviceOnline(deviceId);
  }

  revokeDevice(deviceId: string, clientIp = "internal"): boolean {
    const revoked = this.opts.appRepo.revokeDevice(deviceId);
    this.sessionStore.revokeDevice(deviceId);
    if (revoked) {
      this.opts.eventHub.publish(this.opts.canonicalUserId, {
        type: "device.revoked",
        device_id: deviceId,
      });
      this.opts.onSecurityAlert?.({ kind: "device_revoked", clientIp, deviceId });
    }
    this.wsHandler.kickDevice(deviceId);
    return revoked;
  }

  private authenticateBearer(req: Request): VerifiedSession | null {
    const auth = req.headers.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return null;
    const token = auth.slice(7).trim();
    const session = token ? this.sessionStore.verifyBearerToken(token) : null;
    if (!session || session.canonicalUserId !== this.opts.canonicalUserId) return null;
    return session;
  }

  private authenticateMedia(req: Request): VerifiedSession | null {
    const bearer = this.authenticateBearer(req);
    if (bearer) return bearer;
    const cookieVal = parseCookieValue(req.headers.get("cookie") ?? "", MEDIA_COOKIE_NAME);
    const session = cookieVal ? this.sessionStore.verifyMediaCookie(cookieVal) : null;
    if (!session || session.canonicalUserId !== this.opts.canonicalUserId) return null;
    return session;
  }

  private buildCorsHeaders(
    origin: string | null,
    requestHost: string,
    isHttps: boolean,
  ): Record<string, string> {
    if (!origin || !isAllowedAppOrigin(origin, requestHost, this.allowedOrigins, isHttps)) return {};
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      Vary: "Origin",
    };
  }

  private async handleHttp(req: Request, server: Bun.Server<WsData>): Promise<Response> {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const requestHost = req.headers.get("host") ?? url.host;
    const peerIp = server.requestIP(req)?.address ?? "unknown";
    const meta = resolveClientRequestMeta(req, peerIp, this.opts.trustedProxies);
    const origin = req.headers.get("origin");
    const cors = this.buildCorsHeaders(origin, requestHost, meta.isHttps);

    if (req.method === "OPTIONS" && pathname.startsWith("/api/app/v1/")) {
      if (origin && !isAllowedAppOrigin(origin, requestHost, this.allowedOrigins, meta.isHttps)) {
        return appError("UNAUTHORIZED", "Origin not allowed", 403);
      }
      return new Response(null, { status: 204, headers: cors });
    }

    if (pathname.startsWith("/api/app/v1/") && origin && !isAllowedAppOrigin(origin, requestHost, this.allowedOrigins, meta.isHttps)) {
      this.opts.onSecurityAlert?.({ kind: "origin_rejected", clientIp: meta.clientIp });
      return appError("UNAUTHORIZED", "Origin not allowed", 403);
    }

    if (
      pathname.startsWith("/api/app/v1/") &&
      pathname !== "/api/app/v1/media/upload" &&
      (req.method === "POST" || req.method === "PATCH" || req.method === "PUT")
    ) {
      const ct = (req.headers.get("content-type") ?? "").trim().toLowerCase();
      const cl = Number(req.headers.get("content-length") ?? "0");
      const hasBody = (Number.isFinite(cl) && cl > 0) || req.headers.has("transfer-encoding");
      if (hasBody && !ct.startsWith("application/json")) {
        return appError("INVALID_REQUEST", "Expected Content-Type: application/json", 415);
      }
    }

    if (pathname === "/api/health" && req.method === "GET") {
      if (this.opts.exposeMinimalHealth) return appJson({ ok: true }, 200);
      return appError("NOT_FOUND", "Not found", 404);
    }

    // Physical split-listener isolation: Console and non-App APIs strictly return 404.
    if (
      pathname === "/console" ||
      pathname.startsWith("/console/") ||
      (pathname.startsWith("/api/") && !pathname.startsWith("/api/app/v1/"))
    ) {
      return appError("NOT_FOUND", "Not found", 404);
    }

    if (pathname === "/api/app/v1/ws") {
      if (url.searchParams.has("token") || url.searchParams.has("access_token")) {
        return appError("UNAUTHORIZED", "URL token query parameters are forbidden on WebSocket upgrade", 401);
      }
      if (!this.wsHandler.allowUpgrade(meta.clientIp)) {
        return appError("RATE_LIMITED", "Too many WebSocket connections; try again later", 429);
      }
      const upgraded = server.upgrade(req, {
        data: {
          connId: Buffer.from(randomBytes(8)).toString("hex"),
          requestHost,
          clientIp: meta.clientIp,
          authenticated: false,
          deviceId: null,
          sessionId: null,
          canonicalUserId: null,
          focused: true,
          activeView: "chat",
          pendingHandshake: null,
          handshakeTimer: null,
          refreshTimer: null,
          subscription: null,
        },
      });
      return upgraded ? new Response(null) : appError("INVALID_REQUEST", "WebSocket upgrade failed", 400);
    }

    try {
      const coreRouteCtx = { req, url, meta, cors };
      const coreRoutes: AppRouteDef<typeof coreRouteCtx>[] = [
        {
          method: "GET",
          pattern: "/api/app/v1/meta",
          auth: "none",
          handler: () => {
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
            return appJson({ ok: true, ...payload }, 200, cors);
          },
        },
        {
          method: "POST",
          pattern: "/api/app/v1/auth/pair",
          auth: "none",
          handler: () => this.handlePair(req, meta.clientIp, cors),
        },
        {
          method: "POST",
          pattern: "/api/app/v1/auth/session-cookie",
          auth: "bearer",
          handler: (_ctx, _params, session) => {
            const s = session!;
            const expiresAt = Date.now() + this.sessionTtlMs;
            const cookieVal = this.sessionStore.signMediaCookie(s.sessionId, s.deviceId, expiresAt);
            const attrs = [
              `${MEDIA_COOKIE_NAME}=${cookieVal}`,
              "HttpOnly",
              "SameSite=Strict",
              "Path=/api/app/v1/media/",
              `Max-Age=${Math.floor(this.sessionTtlMs / 1000)}`,
            ];
            if (meta.isHttps) attrs.push("Secure");
            return appJson({ ok: true, expires_at: expiresAt }, 200, {
              ...cors,
              "Set-Cookie": attrs.join("; "),
            });
          },
        },
        {
          method: "GET",
          pattern: "/api/app/v1/devices",
          auth: "bearer",
          handler: (_ctx, _params, session) => {
            const s = session!;
            const rows = this.opts.appRepo.listDevices(s.canonicalUserId);
            const devices = rows.map((r) =>
              toAppDeviceSummary(r, {
                isCurrent: r.deviceId === s.deviceId,
                online: this.isDeviceOnline(r.deviceId),
              }),
            );
            return appJson({ ok: true, devices }, 200, cors);
          },
        },
        {
          method: "PATCH",
          pattern: "/api/app/v1/devices/:deviceId",
          auth: "bearer",
          handler: async (_ctx, params, session) => {
            const s = session!;
            const targetId = params.deviceId!;
            if (targetId !== s.deviceId) {
              return appError("UNAUTHORIZED", "App devices may only update themselves; manage other devices in Console", 403, cors);
            }
            const existing = this.opts.appRepo.getDeviceById(targetId);
            if (!existing || existing.canonicalUserId !== s.canonicalUserId || existing.revokedAt !== null) {
              return appError("NOT_FOUND", "Device not found", 404, cors);
            }
            const body = await readAppJsonBody<{ name?: string; push_token?: string | null }>(req);
            const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : undefined;
            const pushToken =
              body.push_token === null
                ? null
                : typeof body.push_token === "string"
                  ? body.push_token.trim().slice(0, 512)
                  : undefined;
            const updated = this.opts.appRepo.updateDevice(targetId, { name, pushToken });
            return appJson({ ok: true, device_id: updated?.deviceId ?? targetId, name: updated?.name }, 200, cors);
          },
        },
        {
          method: "DELETE",
          pattern: "/api/app/v1/devices/:deviceId",
          auth: "bearer",
          handler: (_ctx, params, session) => {
            const s = session!;
            const targetId = params.deviceId!;
            if (targetId !== s.deviceId) {
              return appError("UNAUTHORIZED", "App devices may only revoke themselves; revoke other devices in Console", 403, cors);
            }
            const existing = this.opts.appRepo.getDeviceById(targetId);
            if (!existing || existing.canonicalUserId !== s.canonicalUserId || existing.revokedAt !== null) {
              return appError("NOT_FOUND", "Device not found", 404, cors);
            }
            this.revokeDevice(targetId, meta.clientIp);
            const clearCookieAttrs = [
              `${MEDIA_COOKIE_NAME}=`,
              "HttpOnly",
              "SameSite=Strict",
              "Path=/api/app/v1/media/",
              "Max-Age=0",
            ];
            if (meta.isHttps) clearCookieAttrs.push("Secure");
            return appJson({ ok: true, device_id: targetId, revoked: true }, 200, {
              ...cors,
              "Set-Cookie": clearCookieAttrs.join("; "),
            });
          },
        },
      ];

      const coreHandled = await dispatchAppRoutes(
        coreRoutes,
        coreRouteCtx,
        req,
        pathname,
        { bearer: (r) => this.authenticateBearer(r) },
        cors,
      );
      if (coreHandled) return coreHandled;

      if (pathname.startsWith("/api/app/v1/") && this.opts.business && this.turnRunner) {
        const handled = await handleAppBusinessRoute({
          req,
          url,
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
        return appError("NOT_FOUND", "Not found", 404, cors);
      }

      return serveAppStaticAsset(this.opts.appDistDir, pathname);
    } catch (err) {
      if (err instanceof AppApiError) {
        return appError(err.code, err.message, err.status, cors);
      }
      if (err instanceof URIError) {
        return appError("INVALID_REQUEST", "Malformed URL encoding", 400, cors);
      }
      console.error("[hato-app] unhandled HTTP error", err);
      return appError("INTERNAL_ERROR", summarizeError(err), 500, cors);
    }
  }

  private async handlePair(
    req: Request,
    clientIp: string,
    cors: Record<string, string>,
  ): Promise<Response> {
    if (!this.pairLimiter.allow(clientIp)) {
      this.opts.onSecurityAlert?.({ kind: "pair_rate_limited", clientIp });
      return appError("RATE_LIMITED", "Too many pairing attempts; try again later", 429, cors);
    }

    const body = await readAppJsonBody<Partial<AppPairRequest>>(req);
    const rawCode = typeof body.code === "string" ? body.code : "";
    const rawDeviceName = typeof body.device_name === "string" ? body.device_name : "";
    const rawAppVersion = typeof body.app_version === "string" ? body.app_version : "";
    const rawEdPk = typeof body.device_ed25519_pk === "string" ? body.device_ed25519_pk : "";
    const rawPqPk = typeof body.device_mldsa65_pk === "string" ? body.device_mldsa65_pk : "";
    const rawPlatform = typeof body.platform === "string" ? body.platform : "web";

    const normalizedCode = normalizePairingCode(rawCode);
    if (!normalizedCode) return appError("INVALID_REQUEST", "Invalid pairing code format", 400, cors);
    if (body.suite !== PQC_SUITE) return appError("SUITE_UNSUPPORTED", `Expected suite ${PQC_SUITE}`, 400, cors);

    let edPk: Uint8Array;
    let pqPk: Uint8Array;
    try {
      edPk = b64urlDecode(rawEdPk);
      pqPk = b64urlDecode(rawPqPk);
    } catch {
      return appError("INVALID_REQUEST", "Invalid base64url public keys", 400, cors);
    }
    if (edPk.length !== ED25519_PK_BYTES || pqPk.length !== MLDSA65_PK_BYTES) {
      return appError("INVALID_REQUEST", "Invalid hybrid public key length", 400, cors);
    }

    const codeHash = hashPairingCodeHex(normalizedCode);
    const keyFingerprint = computeHybridKeyFingerprintHex(edPk, pqPk);
    const consumed = this.opts.appRepo.consumePairingTokenAndCreateDevice({
      codeHash,
      expectedCanonicalUserId: this.opts.canonicalUserId,
      device: {
        name: rawDeviceName.trim().slice(0, 80) || "Hato App",
        platform: rawPlatform,
        appVersion: rawAppVersion.trim().slice(0, 40),
        suite: PQC_SUITE,
        ed25519Pk: rawEdPk,
        mldsa65Pk: rawPqPk,
        keyFingerprint,
      },
    });
    if (!consumed.ok) {
      this.opts.onSecurityAlert?.({
        kind: "pair_invalid_code",
        clientIp,
        deviceName: rawDeviceName,
        platform: rawPlatform,
      });
      return appError("UNAUTHORIZED", "Pairing code is invalid, expired, or already used", 401, cors);
    }

    const device = consumed.device;
    this.opts.onSecurityAlert?.({
      kind: "device_paired",
      clientIp,
      deviceId: device.deviceId,
      deviceName: device.name,
      platform: device.platform,
    });
    const issuedAt = device.createdAt;
    const sigs = this.opts.serverIdentity.signPairingReceipt({
      codeHashHex: codeHash,
      deviceKeyFingerprintHex: keyFingerprint,
      deviceId: device.deviceId,
      issuedAt,
    });

    const payload: AppPairResponse = {
      device_id: device.deviceId,
      server_id: this.opts.serverIdentity.serverId,
      server_ed25519_pk: this.opts.serverIdentity.serverEd25519PkB64,
      server_mldsa65_pk: this.opts.serverIdentity.serverMldsa65PkB64,
      pairing_sig_ed25519: sigs.sigEd25519,
      pairing_sig_mldsa65: sigs.sigMldsa65,
      issued_at: issuedAt,
    };
    return appJson({ ok: true, ...payload }, 201, cors);
  }
}

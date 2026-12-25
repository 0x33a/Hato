import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { BrowserRuntime } from "../browser/runtime.js";
import type { ActorLock } from "../bus/actor-bus.js";
import type { SlashCommandDeps } from "../commands/slash.js";
import { resolveWebConsoleConfig, type HatoConfig } from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import { ModelsDevRegistry } from "../config/models-dev.js";
import { ConfigMutationService } from "../config/mutation.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { PlatformHomeBinding } from "../config/store.js";
import type { HatoRepository } from "../db/repo.js";
import type { TicketAbortOutcome, TicketCoordinator } from "../dispatch/coordinator.js";
import type { ConfirmActionDetailedResult } from "../gateway/confirmation.js";
import type { HomeChannelPlatform, ProactiveChannelOption } from "../gateway/types.js";
import type { CompactionManager } from "../memory/compaction.js";
import type { MemoryCurator } from "../memory/curator.js";
import type { MemoryStore } from "../memory/store.js";
import type { NotebookService } from "../notebook/service.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import type { StickerService } from "../stickers/service.js";
import { logError, logInfo, logWarn, summarizeError } from "../utils/logger.js";
import type { ServerIdentity } from "../server/pqc-identity.js";
import type { ExternalCliProbeEntry } from "../worker/cli-probe.js";
import {
  handleCreateAppPairingCode,
  handleListAppDevices,
  handleRevokeAppDevice,
} from "./app-pairing-routes.js";
import { createWebChatCoordinator, type WebChatCoordinator } from "./chat-routes.js";
import {
  handleBrowserAction,
  handleBrowserInput,
  handleBrowserScreenshot,
  handleBrowserStatus,
  handleBrowserStream,
} from "./browser-routes.js";
import {
  handleDeletePromptBlock,
  handleGetConfig,
  handleModelsDevLookup,
  handleModelsDevSearch,
  handleSaveHato,
  handleSaveModels,
  handleSavePrompt,
  handleSavePromptOrder,
  handleSaveSecrets,
  handleSaveThinking,
  handleUpsertPromptBlock,
  type ConfigRoutesDeps,
} from "./config-routes.js";
import {
  buildHomeBindingsSnapshot,
  createHomeRoutesState,
  handleChatMedia,
  handleGetOverview,
  handleListSessions,
  handleSetProactiveChannel,
  handleToggleGateway,
  handleUnbindHome,
  invalidateBotProfileCache,
  type HomeRoutesDeps,
} from "./home-routes.js";
import {
  HttpStatusError,
  consoleAuthPolicy,
  formatMediaSessionSetCookieHeader,
  hasConsoleAuthorization,
  readJsonBody,
  sendJson,
  serveStaticAsset,
  timingSafeTokenEqual,
  validateRequestOriginAndHost,
  verifyMediaSessionCookie,
  type WebConsoleReloadResult,
} from "./http-utils.js";
import { tryHandleMediaNotebookRoute } from "./media-notebook-routes.js";
import {
  handleMemoryForget,
  handleMemoryOverview,
  handleMemoryRecall,
  handleMemoryRecords,
  handleMemorySync,
} from "./memory-routes.js";
import {
  createProbeRoutesState,
  handleFetchUpstreamModels,
  handlePersonaAgyModels,
  handleProbe,
  handleTelegramUsersLookup,
  handleTestModel,
  handleWorkerCliModels,
  handleWorkerCliProbe,
  type ProbeRoutesDeps,
} from "./probe-routes.js";
import { SseHub } from "./sse-hub.js";
import { handleAgyUsage, handleGetLogs, handleHealth, handleStatics } from "./stats-routes.js";
import { handleListTickets, handleTicketAbort, handleTicketConfirm } from "./ticket-routes.js";

export type { WebConsoleReloadResult } from "./http-utils.js";

export interface WebConsoleServerDeps {
  hatoConfigPath: string;
  modelsConfigPath: string;
  envPath?: string;
  staticDir?: string;
  getConfig: () => HatoConfig;
  getModelRegistry: () => ModelRegistry;
  getProxyRouter: () => ScopedProxyRouter;
  getStickerService?: () => StickerService;
  getNotebookService?: () => NotebookService | null;
  getRepo: () => HatoRepository;
  getPersonaRuntime: () => IPersonaRuntime;
  getBrowserRuntime: () => BrowserRuntime;
  getCompactionManager: () => CompactionManager;
  getMemoryCurator?: () => MemoryCurator;
  getMemoryStore?: () => MemoryStore | null;
  getTicketCoordinator?: () => TicketCoordinator;
  stopTicket?: (
    canonicalUserId: string,
    ticketId: string,
  ) => Promise<{
    outcome?: TicketAbortOutcome;
    stopped?: Array<{ id: string; briefTitle: string }>;
    nonCancellable?: Array<{ id: string; briefTitle: string; message: string }>;
    message: string;
  }>;
  onConfirmAction?: (
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
    options?: { requireConfirmToken?: boolean },
  ) => Promise<string>;
  onConfirmActionDetailed?: (
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
    options?: { requireConfirmToken?: boolean },
  ) => Promise<ConfirmActionDetailedResult>;
  getLiveTraceTracker?: () => LiveTraceTracker;
  getActorLock: () => ActorLock;
  getSlashDeps: (canonicalUserId: string) => SlashCommandDeps;
  reloadAll: () => Promise<WebConsoleReloadResult>;
  configMutation?: ConfigMutationService<WebConsoleReloadResult>;
  modelsDevRegistry?: ModelsDevRegistry;
  probeExternalClis?: (config: HatoConfig) => Promise<ExternalCliProbeEntry[]>;
  getGatewayStatus?: () => {
    telegram: { enabled: boolean; running: boolean; online: boolean; username?: string };
    qq: { enabled: boolean; running: boolean; online: boolean; sessionId?: string };
  };
  toggleGateway?: (channel: "tg" | "qq", enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
  unbindHome?: (options: {
    channel: HomeChannelPlatform;
    clearChannelWhitelist?: boolean;
  }) => Promise<{
    ok: boolean;
    previousHome: PlatformHomeBinding;
    home: PlatformHomeBinding;
    clearedWhitelist: boolean;
    error?: string;
  }>;
  setProactiveChannel?: (proactiveChannel: ProactiveChannelOption) => Promise<{
    ok: boolean;
    proactiveChannel: ProactiveChannelOption;
    error?: string;
  }>;
  tryHandleConfirmText?: (
    canonicalUserId: string,
    text: string,
  ) => Promise<{ handled: boolean; reply?: string }>;
  onExternalEvent?: (evt: {
    source: string;
    title: string;
    status: "done" | "failed" | "info";
    summary: string;
    channel?: "tg" | "qq" | "web" | "last_active";
  }) => Promise<void>;
  getServerIdentity?: () => ServerIdentity;
  isAppDeviceOnline?: (deviceId: string) => boolean;
  revokeAppDevice?: (deviceId: string) => boolean;
}

/**
 * Embedded HTTP/SSE console server exposing config, diagnostics, telemetry, and live chat APIs
 * alongside the built Vite + beUI SPA bundle.
 */
export class WebConsoleServer {
  private server: http.Server | null = null;
  private boundAddress: { host: string; port: number } | null = null;
  private readonly startedAtMs = Date.now();
  private readonly envPath: string;
  private readonly staticDir: string;
  private readonly modelsDevRegistry: ModelsDevRegistry;
  private readonly configMutation: ConfigMutationService<WebConsoleReloadResult>;
  private readonly chatCoordinator: WebChatCoordinator;
  private readonly sseHub = new SseHub();
  private readonly homeState = createHomeRoutesState();
  private readonly probeState = createProbeRoutesState();
  private readonly internalEventToken = randomBytes(24).toString("hex");

  constructor(private readonly deps: WebConsoleServerDeps) {
    this.envPath = deps.envPath ?? ".env";
    this.staticDir = resolve(deps.staticDir ?? "web/dist");
    this.modelsDevRegistry =
      deps.modelsDevRegistry ??
      new ModelsDevRegistry({
        cacheFilePath: resolve("data/models-dev-cache.json"),
        getProxyRouter: deps.getProxyRouter,
      });
    this.configMutation =
      deps.configMutation ??
      new ConfigMutationService<WebConsoleReloadResult>({
        hatoConfigPath: deps.hatoConfigPath,
        modelsConfigPath: deps.modelsConfigPath,
        envPath: this.envPath,
        getFallbackConfig: deps.getConfig,
        getModelRegistry: deps.getModelRegistry,
        onReload: deps.reloadAll,
      });
    this.chatCoordinator = createWebChatCoordinator({
      getConfig: deps.getConfig,
      getModelRegistry: deps.getModelRegistry,
      getRepo: deps.getRepo,
      getActorLock: deps.getActorLock,
      getPersonaRuntime: deps.getPersonaRuntime,
      getCompactionManager: deps.getCompactionManager,
      getMemoryCurator: deps.getMemoryCurator,
      getBrowserRuntime: deps.getBrowserRuntime,
      getTicketCoordinator: deps.getTicketCoordinator,
      tryHandleConfirmText: deps.tryHandleConfirmText,
      getSlashDeps: deps.getSlashDeps,
      sseHub: this.sseHub,
    });
  }

  private get homeRoutesDeps(): HomeRoutesDeps {
    return {
      hatoConfigPath: this.deps.hatoConfigPath,
      envPath: this.envPath,
      startedAtMs: this.startedAtMs,
      getConfig: this.deps.getConfig,
      getModelRegistry: this.deps.getModelRegistry,
      getProxyRouter: this.deps.getProxyRouter,
      getRepo: this.deps.getRepo,
      getBrowserRuntime: this.deps.getBrowserRuntime,
      configMutation: this.configMutation,
      reloadAll: this.deps.reloadAll,
      getGatewayStatus: this.deps.getGatewayStatus,
      toggleGateway: this.deps.toggleGateway,
      unbindHome: this.deps.unbindHome,
      setProactiveChannel: this.deps.setProactiveChannel,
    };
  }

  private get configRoutesDeps(): ConfigRoutesDeps {
    return {
      hatoConfigPath: this.deps.hatoConfigPath,
      envPath: this.envPath,
      getConfig: this.deps.getConfig,
      getModelRegistry: this.deps.getModelRegistry,
      getRepo: this.deps.getRepo,
      configMutation: this.configMutation,
      modelsDevRegistry: this.modelsDevRegistry,
      reloadAll: this.deps.reloadAll,
      getBoundHost: () => this.boundAddress?.host,
    };
  }

  private get probeRoutesDeps(): ProbeRoutesDeps {
    return {
      envPath: this.envPath,
      getConfig: this.deps.getConfig,
      getModelRegistry: this.deps.getModelRegistry,
      getProxyRouter: this.deps.getProxyRouter,
      getRepo: this.deps.getRepo,
      modelsDevRegistry: this.modelsDevRegistry,
      probeExternalClis: this.deps.probeExternalClis,
    };
  }

  private get statsRoutesDeps() {
    return {
      startedAtMs: this.startedAtMs,
      getConfig: this.deps.getConfig,
      getModelRegistry: this.deps.getModelRegistry,
      getProxyRouter: this.deps.getProxyRouter,
      getRepo: this.deps.getRepo,
      getBrowserRuntime: this.deps.getBrowserRuntime,
      getBoundAddress: () => this.boundAddress,
    };
  }

  getInternalEventToken(): string {
    return this.internalEventToken;
  }

  getAddress(): { host: string; port: number } | null {
    return this.boundAddress ? { ...this.boundAddress } : null;
  }

  invalidateBotProfileCache(channel?: "tg" | "qq"): void {
    invalidateBotProfileCache(this.homeState, channel);
  }

  notifyChatHistoryUpdated(reason: string, ticketId?: string): void {
    this.sseHub.notifyChatHistoryUpdated(reason, ticketId);
  }

  refreshStreamAuthorization(): void {
    this.sseHub.refreshStreamAuthorization(this.boundAddress?.host ?? null, this.deps.getConfig());
  }

  async start(): Promise<{ host: string; port: number } | null> {
    const cfg = resolveWebConsoleConfig(this.deps.getConfig());
    if (!cfg.enabled) return null;
    if (this.server) return this.getAddress();
    const auth = consoleAuthPolicy(cfg, cfg.host);
    if (auth.required && !auth.token) {
      throw new Error(
        "Web Console authentication requires a configured auth_token_env and a non-empty token.",
      );
    }
    this.chatCoordinator.resetForStart();
    this.modelsDevRegistry.warmCache();

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res, cfg.host);
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(cfg.port, cfg.host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    const addr = server.address();
    this.server = server;
    const port = addr && typeof addr !== "string" ? addr.port : cfg.port;
    this.boundAddress = { host: cfg.host, port };
    logInfo("WEB", `console listening on http://${cfg.host}:${port}`);
    return { host: cfg.host, port };
  }

  async stop(options?: { drainTimeoutMs?: number }): Promise<{ drained: boolean }> {
    this.chatCoordinator.beginStopping();
    const drainTimeoutMs = options?.drainTimeoutMs ?? 10_000;
    const srv = this.server;
    this.server = null;
    this.boundAddress = null;

    const closePromise = srv
      ? new Promise<void>((resolveClose) => srv.close(() => resolveClose()))
      : Promise.resolve();

    const drained = await this.chatCoordinator.drainActiveTurns(drainTimeoutMs);
    this.chatCoordinator.markStopped();
    this.sseHub.closeAll();

    if (!srv) return { drained };
    srv.closeAllConnections?.();
    if (drained) {
      await closePromise;
    } else {
      await Promise.race([
        closePromise,
        new Promise<void>((resolveWait) => setTimeout(resolveWait, 200)),
      ]);
    }
    return { drained };
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    boundHost: string,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const pathname = parsedUrl.pathname;

    try {
      if (pathname.startsWith("/api/")) {
        const csrfCheck = validateRequestOriginAndHost(req, method, boundHost);
        if (!csrfCheck.ok) {
          sendJson(res, 403, { ok: false, error: csrfCheck.error });
          return;
        }
      }

      if (pathname === "/api/health" && method === "GET") {
        handleHealth(this.statsRoutesDeps, boundHost, res);
        return;
      }

      if (pathname.startsWith("/api/")) {
        if (pathname === "/api/internal/events" && method === "POST") {
          const consoleCfg = resolveWebConsoleConfig(this.deps.getConfig());
          const policy = consoleAuthPolicy(consoleCfg, boundHost);
          if (!this.isInternalEventAuthorized(req, policy)) {
            sendJson(res, 401, { ok: false, error: "Unauthorized: invalid or missing internal event token" });
            return;
          }
          await this.handleInternalEvent(req, res);
          return;
        }

        if (!this.isAuthorized(req, pathname, boundHost)) {
          sendJson(res, 401, { ok: false, error: "Unauthorized: invalid or missing console token" });
          return;
        }

        if (pathname === "/api/auth/session" && method === "POST") {
          const consoleCfg = resolveWebConsoleConfig(this.deps.getConfig());
          const policy = consoleAuthPolicy(consoleCfg, boundHost);
          if (policy.token) {
            res.setHeader("Set-Cookie", formatMediaSessionSetCookieHeader(policy.token, req));
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === "GET" && (pathname.endsWith("/stream") || pathname === "/api/chat/events")) {
          this.sseHub.trackProtectedStream(req, res);
        }

        if (pathname === "/api/overview" && method === "GET") {
          await handleGetOverview(this.homeRoutesDeps, this.homeState, res);
          return;
        }
        if (pathname === "/api/pairing-code" && method === "GET") {
          const refresh = parsedUrl.searchParams.get("refresh") === "1";
          const chParam = parsedUrl.searchParams.get("channel");
          const refreshChannel: HomeChannelPlatform | undefined =
            chParam === "tg" || chParam === "qq" ? chParam : undefined;
          sendJson(res, 200, buildHomeBindingsSnapshot(this.homeRoutesDeps, { refresh, refreshChannel }));
          return;
        }
        if (pathname === "/api/app-pairing/codes" && method === "POST") {
          await handleCreateAppPairingCode(this.deps, req, res);
          return;
        }
        if (pathname === "/api/app-pairing/devices" && method === "GET") {
          handleListAppDevices(this.deps, res);
          return;
        }
        if (pathname.startsWith("/api/app-pairing/devices/") && method === "DELETE") {
          const deviceId = decodeURIComponent(pathname.slice("/api/app-pairing/devices/".length));
          handleRevokeAppDevice(this.deps, deviceId, res);
          return;
        }
        if (pathname === "/api/home/unbind" && method === "POST") {
          await handleUnbindHome(this.homeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/home/proactive-channel" && method === "PUT") {
          await handleSetProactiveChannel(this.homeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/gateway/toggle" && method === "POST") {
          await handleToggleGateway(this.homeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/sessions" && method === "GET") {
          handleListSessions(this.homeRoutesDeps, res);
          return;
        }
        if (pathname === "/api/chat/history" && method === "GET") {
          await this.chatCoordinator.handleHistory(parsedUrl, res);
          return;
        }
        if (pathname === "/api/chat/media" && method === "GET") {
          handleChatMedia(this.homeRoutesDeps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/chat/send" && method === "POST") {
          await this.chatCoordinator.handleChatSend(req, res);
          return;
        }
        if (pathname === "/api/chat/stop" && method === "POST") {
          await this.chatCoordinator.handleChatStop(req, res);
          return;
        }
        if (pathname === "/api/chat/events" && method === "GET") {
          this.sseHub.handleChatEventsStream(req, res);
          return;
        }
        if (pathname === "/api/config" && method === "GET") {
          const consoleCfg = resolveWebConsoleConfig(this.deps.getConfig());
          const policy = consoleAuthPolicy(consoleCfg, boundHost);
          if (policy.token && hasConsoleAuthorization(req, policy)) {
            res.setHeader("Set-Cookie", formatMediaSessionSetCookieHeader(policy.token, req));
          }
          await handleGetConfig(this.configRoutesDeps, res);
          return;
        }
        if (pathname === "/api/config/hato" && method === "PUT") {
          await handleSaveHato(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/models" && method === "PUT") {
          await handleSaveModels(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/thinking" && method === "PUT") {
          await handleSaveThinking(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/models/test" && method === "POST") {
          await handleTestModel(this.probeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/models/upstream" && method === "POST") {
          await handleFetchUpstreamModels(this.probeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/models-dev/lookup" && method === "GET") {
          await handleModelsDevLookup(this.configRoutesDeps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/models-dev/search" && method === "GET") {
          await handleModelsDevSearch(this.configRoutesDeps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/config/prompt" && method === "PUT") {
          await handleSavePrompt(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/prompts/order" && method === "PUT") {
          await handleSavePromptOrder(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/prompts/block" && method === "PUT") {
          await handleUpsertPromptBlock(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/prompts/block" && method === "DELETE") {
          await handleDeletePromptBlock(this.configRoutesDeps, parsedUrl, req, res);
          return;
        }
        if (pathname === "/api/config/secrets" && method === "PUT") {
          await handleSaveSecrets(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/reload" && method === "POST") {
          const reloadRes = await this.configMutation.reloadRuntime();
          sendJson(res, 200, { ok: true, ...reloadRes });
          return;
        }
        if (pathname === "/api/config/probe" && method === "POST") {
          await handleProbe(this.probeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/gateway/telegram/users" && method === "POST") {
          await handleTelegramUsersLookup(this.probeRoutesDeps, this.probeState, req, res);
          return;
        }
        if (pathname === "/api/worker/cli-probe" && (method === "GET" || method === "POST")) {
          await handleWorkerCliProbe(this.probeRoutesDeps, this.probeState, method, parsedUrl, res);
          return;
        }
        if (pathname === "/api/worker/cli-models" && method === "GET") {
          await handleWorkerCliModels(this.probeRoutesDeps, this.probeState, parsedUrl, res);
          return;
        }
        if (pathname === "/api/persona/agy/models" && method === "GET") {
          await handlePersonaAgyModels(this.probeRoutesDeps, this.probeState, parsedUrl, res);
          return;
        }
        if (pathname === "/api/memory/overview" && method === "GET") {
          await handleMemoryOverview(this.deps, res);
          return;
        }
        if (pathname === "/api/memory/records" && method === "GET") {
          await handleMemoryRecords(this.deps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/memory/recall" && method === "POST") {
          await handleMemoryRecall(this.deps, req, res);
          return;
        }
        if (pathname === "/api/memory/sync" && method === "POST") {
          await handleMemorySync(this.deps, req, res);
          return;
        }
        if (pathname === "/api/memory/forget" && method === "POST") {
          await handleMemoryForget(this.deps, req, res);
          return;
        }
        if (pathname === "/api/statics" && method === "GET") {
          handleStatics(this.statsRoutesDeps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/agy/usage" && method === "GET") {
          await handleAgyUsage(this.statsRoutesDeps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/traces/stream" && method === "GET") {
          this.sseHub.handleTracesStream(this.deps, req, res);
          return;
        }
        if (pathname === "/api/logs" && method === "GET") {
          handleGetLogs(parsedUrl, res);
          return;
        }
        if (pathname === "/api/logs/stream" && method === "GET") {
          this.sseHub.handleLogsStream(req, res);
          return;
        }
        if (await tryHandleMediaNotebookRoute(this.deps, req, res, pathname, method, parsedUrl)) {
          return;
        }
        if (res.writableEnded) return;
        if (pathname === "/api/tickets" && method === "GET") {
          handleListTickets(this.deps, res, parsedUrl);
          return;
        }
        if (pathname === "/api/tickets/stream" && method === "GET") {
          this.sseHub.handleTicketActivityStream(this.deps, parsedUrl, req, res);
          return;
        }
        if (pathname === "/api/tickets/confirm" && method === "POST") {
          await handleTicketConfirm(this.deps, req, res);
          return;
        }
        if (pathname === "/api/tickets/abort" && method === "POST") {
          await handleTicketAbort(this.deps, req, res);
          return;
        }
        if (pathname === "/api/browser/status" && method === "GET") {
          await handleBrowserStatus(this.deps, res);
          return;
        }
        if (pathname === "/api/browser/stream" && method === "GET") {
          handleBrowserStream(this.deps, req, res);
          return;
        }
        if (pathname === "/api/browser/screenshot" && method === "GET") {
          await handleBrowserScreenshot(this.deps, res);
          return;
        }
        if (pathname === "/api/browser/action" && method === "POST") {
          await handleBrowserAction(this.deps, req, res);
          return;
        }
        if (pathname === "/api/browser/input" && method === "POST") {
          await handleBrowserInput(this.deps, req, res);
          return;
        }
        if (pathname === "/api/internal/events" && method === "POST") {
          await this.handleInternalEvent(req, res);
          return;
        }

        sendJson(res, 404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
        return;
      }

      if (method === "GET" || method === "HEAD") {
        serveStaticAsset(this.staticDir, pathname, res, method === "HEAD");
        return;
      }

      sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
    } catch (err) {
      const statusCode = err instanceof HttpStatusError ? err.statusCode : 500;
      const msg = err instanceof HttpStatusError ? err.message : summarizeError(err);
      if (statusCode >= 500) {
        logError("WEB", `${method} ${pathname} (${statusCode})`, err);
      } else if (statusCode >= 400 && statusCode !== 401) {
        logWarn("WEB", `${method} ${pathname} (${statusCode}): ${msg}`);
      }
      if (!res.headersSent) {
        sendJson(res, statusCode, { ok: false, error: msg });
      } else {
        res.end();
      }
    }
  }

  private async handleInternalEvent(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.deps.onExternalEvent) {
      sendJson(res, 503, { ok: false, error: "External event callback handler is unavailable" });
      return;
    }
    const rawBody = (await readJsonBody(req)) as Record<string, unknown> | null;
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      sendJson(res, 400, { ok: false, error: "Request body must be a JSON object" });
      return;
    }

    const source = typeof rawBody.source === "string" ? rawBody.source.trim() : "";
    const title = typeof rawBody.title === "string" ? rawBody.title.trim() : "";
    const summary = typeof rawBody.summary === "string" ? rawBody.summary.trim() : "";
    const status =
      rawBody.status === "done" || rawBody.status === "failed" || rawBody.status === "info"
        ? rawBody.status
        : null;
    const rawChannel = rawBody.channel;
    const channel =
      rawChannel === undefined
        ? undefined
        : rawChannel === "tg" || rawChannel === "qq" || rawChannel === "web" || rawChannel === "last_active"
          ? rawChannel
          : null;

    if (!source || source.length > 64) {
      sendJson(res, 400, { ok: false, error: "source must be a non-empty string (<= 64 chars)" });
      return;
    }
    if (!title || title.length > 120) {
      sendJson(res, 400, { ok: false, error: "title must be a non-empty string (<= 120 chars)" });
      return;
    }
    if (!status) {
      sendJson(res, 400, { ok: false, error: "status must be one of: done, failed, info" });
      return;
    }
    if (!summary || summary.length > 4000) {
      sendJson(res, 400, { ok: false, error: "summary must be a non-empty string (<= 4000 chars)" });
      return;
    }
    if (channel === null) {
      sendJson(res, 400, { ok: false, error: "channel must be one of: tg, qq, web, last_active" });
      return;
    }

    await this.deps.onExternalEvent({
      source,
      title,
      status,
      summary,
      ...(channel ? { channel } : {}),
    });
    sendJson(res, 200, { ok: true });
  }

  private isInternalEventAuthorized(
    req: IncomingMessage,
    policy: ReturnType<typeof consoleAuthPolicy>,
  ): boolean {
    if (policy.token && hasConsoleAuthorization(req, policy)) {
      return true;
    }
    const eventHeader = req.headers["x-hato-event-token"];
    if (
      typeof eventHeader === "string" &&
      timingSafeTokenEqual(eventHeader.trim(), this.internalEventToken)
    ) {
      return true;
    }
    const authHeader = req.headers.authorization ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    return Boolean(bearer && timingSafeTokenEqual(bearer, this.internalEventToken));
  }

  private isAuthorized(
    req: IncomingMessage,
    pathname: string,
    boundHost: string,
  ): boolean {
    const consoleCfg = resolveWebConsoleConfig(this.deps.getConfig());
    const policy = consoleAuthPolicy(consoleCfg, boundHost);
    if (hasConsoleAuthorization(req, policy)) return true;
    const requiredToken = policy.token;
    if (!requiredToken) return false;

    // Support HttpOnly HMAC session cookie exclusively for image <img> tags on chat media, sticker & notebook thumbnails.
    if (
      (req.method ?? "GET").toUpperCase() === "GET" &&
      (pathname === "/api/chat/media" ||
        /^\/api\/stickers\/[^/]+\/image$/.test(pathname) ||
        /^\/api\/notebook\/[^/]+\/image$/.test(pathname))
    ) {
      return verifyMediaSessionCookie(req, requiredToken);
    }

    return false;
  }
}

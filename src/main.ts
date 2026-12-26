import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { AppEventHub } from "./app-sync/event-hub.js";
import { LiveTurnBridge } from "./app-sync/live-turn-bridge.js";
import {
  createHotZoneCompaction,
  createTicketStopper,
} from "./bootstrap/compaction-setup.js";
import { createGateways, type GatewaysController } from "./bootstrap/gateways.js";
import { createOutboundRouter } from "./bootstrap/outbound-router.js";
import { createRuntimeReloader } from "./bootstrap/reloader.js";
import { startSchedulers } from "./bootstrap/schedulers.js";
import { registerBusEventHandlers } from "./bootstrap/ticket-notifier.js";
import { ActorLock, EventBus } from "./bus/actor-bus.js";
import { BrowserRuntime } from "./browser/runtime.js";
import {
  assertAgyPersonaCompliance,
  loadHatoConfig,
  resolveAppServerConfig,
  resolvePersonaLoopConfig,
  resolveWebBrowserConfig,
  type HatoConfig,
} from "./config/app.js";
import { loadMcpConfig, type McpConfig } from "./config/mcp.js";
import { ModelRegistry } from "./config/models.js";
import { ScopedProxyRouter } from "./config/proxy.js";
import { loadSecretEnv } from "./config/secrets.js";
import { resolvePackageRoot } from "./version.js";
import { isSensitiveEnvFilePath } from "./utils/sensitive-path.js";
import { augmentPathWithUserBins, ensureHatoHomeConfig, resolveSystemHomeDir } from "./config/paths.js";
import { ConfigMutationService } from "./config/mutation.js";
import {
  resolvePlatformHomeBinding,
  unbindHomeChannel,
  writeHatoConfig,
} from "./config/store.js";
import { openDatabase } from "./db/client.js";
import { HatoRepository } from "./db/repo.js";
import {
  runSelfConfigAction,
  type SelfConfigDiffEntry,
  type SelfConfigInput,
  type SelfConfigTier,
} from "./persona/self-config.js";
import { ImageGenJobRunner } from "./persona/image-gen-runner.js";
import { TicketCoordinator } from "./dispatch/coordinator.js";
import { NeutralRouter } from "./dispatch/router.js";
import { MessageDebouncer } from "./gateway/debouncer.js";
import { TurnOrchestrator } from "./gateway/turn-orchestrator.js";
import { ConfirmationService } from "./gateway/confirmation.js";
import type { QqAdapter } from "./gateway/qq.js";
import type { TelegramAdapter } from "./gateway/tg.js";
import type {
  ChannelName,
  ProactiveChannelOption,
} from "./gateway/types.js";
import { MarkdownImageRenderer } from "./render/markdown-image.js";
import { McpClientPool } from "./mcp/pool.js";
import { MemoryCurator } from "./memory/curator.js";
import { MemoryStoreFactory } from "./memory/factory.js";
import { PersonaRuntime } from "./persona/agent.js";
import { AgyPersonaRuntime } from "./persona/agy/runtime.js";
import type { IPersonaRuntime } from "./persona/runtime-interface.js";
import { createPersonaToolHost } from "./persona/tool-host-factory.js";
import { NotebookService } from "./notebook/service.js";
import { NotebookStore } from "./notebook/store.js";
import { StickerService } from "./stickers/service.js";
import { StickerStore } from "./stickers/store.js";
import { LiveTraceTracker } from "./stats/live-trace.js";
import {
  logError,
  logInfo,
  logWarn,
  setLogTimezone,
  summarizeError,
} from "./utils/logger.js";
import { AppServer } from "./server/app-server.js";
import { loadOrCreateServerIdentity } from "./server/pqc-identity.js";
import { readCurrentHatoVersion } from "./utils/update-check.js";
import { WebConsoleServer } from "./web-console/server.js";
import { workerActivityHub } from "./worker/activity-stream.js";
import { WorkerDispatcher } from "./worker/backend.js";
import { BuiltinPiRunner } from "./worker/builtin-pi.js";
import {
  getCachedExternalCliAvailability,
  warmExternalCliCapabilities,
} from "./worker/cli-probe.js";
import { ExternalCliRunner } from "./worker/external-cli.js";
import { resolveBackendCommand } from "./worker/overlay.js";

const APP_PATHS = ensureHatoHomeConfig();
const HATO_CONFIG_PATH = APP_PATHS.hatoConfigPath;
const MODELS_CONFIG_PATH = APP_PATHS.modelsConfigPath;
const MCP_CONFIG_PATH = APP_PATHS.mcpConfigPath;

async function main(): Promise<void> {
  if (!process.env.HOME?.trim()) {
    const fallbackHome = resolveSystemHomeDir();
    if (fallbackHome) {
      process.env.HOME = fallbackHome;
    }
  }
  loadSecretEnv(APP_PATHS.envPath);

  let hatoConfig = loadHatoConfig(HATO_CONFIG_PATH);
  setLogTimezone(hatoConfig.owner.timezone);
  const proxyRouter = new ScopedProxyRouter(hatoConfig.network?.proxies ?? []);
  proxyRouter.installGlobalFetchHook();

  const dbHandle = openDatabase(hatoConfig.paths.sqlite);
  const repo = new HatoRepository(dbHandle.db);
  const stickerStore = new StickerStore(dbHandle.db);
  const notebookStore = new NotebookStore(dbHandle.db);

  repo.ensureOwner({
    canonicalUserId: hatoConfig.owner.canonical_user_id,
    tgUserId: hatoConfig.owner.channels.tg.user_ids[0]
      ? String(hatoConfig.owner.channels.tg.user_ids[0])
      : null,
    qqOpenId: hatoConfig.owner.channels.qq.open_ids[0] ?? null,
    timezone: hatoConfig.owner.timezone,
    proactiveChannel: hatoConfig.owner.proactive_channel,
  });

  const modelRegistry = new ModelRegistry(MODELS_CONFIG_PATH);
  let mcpConfig: McpConfig = loadMcpConfig(MCP_CONFIG_PATH);
  const mcpPool = new McpClientPool(proxyRouter);
  await mcpPool.syncConfig(mcpConfig, { eagerZones: ["personal"] });
  const browserRuntime = new BrowserRuntime(() => hatoConfig, modelRegistry, proxyRouter, undefined, repo);
  const liveTraceTracker = new LiveTraceTracker();
  const memoryStoreFactory = new MemoryStoreFactory({
    getConfig: () => hatoConfig,
    proxyRouter,
    repo,
  });
  memoryStoreFactory.syncActiveStore();
  const personaLoopCfg = resolvePersonaLoopConfig(hatoConfig);
  if (personaLoopCfg.loop === "agy") {
    assertAgyPersonaCompliance(hatoConfig);
    logInfo("PERSONA", `starting Persona with agy ACP loop (model=${personaLoopCfg.agy.model})`);
  }
  let personaRuntime!: IPersonaRuntime;
  let tgAdapter: TelegramAdapter | null = null;
  let qqAdapter: QqAdapter | null = null;
  let webConsoleServer: WebConsoleServer | null = null;
  let appServer: AppServer | null = null;
  const serverIdentity = loadOrCreateServerIdentity(
    join(dirname(resolve(hatoConfig.paths.sqlite)), "server-identity.key"),
  );
  const appEventHub = new AppEventHub(repo.app);
  const liveTurnBridge = new LiveTurnBridge();
  const outboundRouter = createOutboundRouter({
    getConfig: () => hatoConfig,
    getTelegramAdapter: () => tgAdapter,
    getQqAdapter: () => qqAdapter,
    repo,
  });
  const memoryCurator = new MemoryCurator(
    () => hatoConfig,
    modelRegistry,
    proxyRouter,
    repo,
    () => memoryStoreFactory.getActiveStore(),
    undefined,
    memoryStoreFactory,
  );
  const actorLock = new ActorLock();
  const bus = new EventBus();

  const neutralRouter = new NeutralRouter({
    getHatoConfig: () => hatoConfig,
    getMcpConfig: () => mcpConfig,
    modelRegistry,
    proxyRouter,
    repo,
    getMemoryStore: () => memoryStoreFactory.getActiveStore(),
    filterAvailableBackends: (backends, cfg) => {
      const customEnv = cfg.worker.external_cli.env ?? {};
      const searchPath = augmentPathWithUserBins(
        customEnv.PATH ?? process.env.PATH,
        customEnv.HOME?.trim() || resolveSystemHomeDir(),
      );
      return backends.filter((backend) => {
        if (backend === "builtin-pi") return true;
        const cmd = resolveBackendCommand(backend, cfg);
        const exists = cmd.includes("/")
          ? existsSync(cmd)
          : Bun.which(cmd, { PATH: searchPath }) !== null;
        if (!exists) return false;
        const cachedCap = getCachedExternalCliAvailability(backend, cmd);
        return cachedCap ? cachedCap.available : true;
      });
    },
  });
  void warmExternalCliCapabilities(hatoConfig).then(() => {
    personaRuntime?.syncToolsIfIdle?.();
  });
  const builtinRunner = new BuiltinPiRunner({
    getHatoConfig: () => hatoConfig,
    modelRegistry,
    proxyRouter,
    repo,
    mcpPool,
    liveTraceTracker,
  });
  const externalRunner = new ExternalCliRunner({
    getHatoConfig: () => hatoConfig,
    getMcpConfig: () => mcpConfig,
    proxyRouter,
    repo,
    getInternalEventToken: () => webConsoleServer?.getInternalEventToken() ?? null,
  });
  const workerDispatcher = new WorkerDispatcher(builtinRunner, externalRunner);
  const stickerService = new StickerService({
    store: stickerStore,
    getHatoConfig: () => hatoConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getTelegramAdapter: () => tgAdapter,
  });
  const notebookService = new NotebookService({
    store: notebookStore,
    getHatoConfig: () => hatoConfig,
    getMemoryStore: () => memoryStoreFactory.getActiveStore(),
  });
  const configMutation = new ConfigMutationService({
    hatoConfigPath: HATO_CONFIG_PATH,
    modelsConfigPath: MODELS_CONFIG_PATH,
    envPath: APP_PATHS.envPath,
    getFallbackConfig: () => hatoConfig,
    getModelRegistry: () => modelRegistry,
    onReload: () => reloadAll(),
  });
  let confirmationService: ConfirmationService;
  const ticketCoordinator = new TicketCoordinator({
    getHatoConfig: () => hatoConfig,
    repo,
    router: neutralRouter,
    dispatcher: workerDispatcher,
    activitySink: workerActivityHub,
    bus,
    getModelRegistry: () => modelRegistry,
    proxyRouter,
    liveTraceTracker,
    runDetached: (fn) => actorLock.runDetached(fn),
    onAbortGenericConfirm: (ticketId) => confirmationService.abortTicket(ticketId),
  });
  const imageGenRunner = new ImageGenJobRunner({
    getHatoConfig: () => hatoConfig,
    repo,
    bus,
    getModelRegistry: () => modelRegistry,
    proxyRouter,
    liveTraceTracker,
    activitySink: workerActivityHub,
    runDetached: (fn) => actorLock.runDetached(fn),
  });
  confirmationService = new ConfirmationService({
    repo,
    bus,
    onFallbackConfirm: (ticketId, approved, tokenOrOptions) =>
      ticketCoordinator.handleConfirmAction(ticketId, approved, tokenOrOptions),
    onFallbackConfirmDetailed: (ticketId, approved, tokenOrOptions) =>
      ticketCoordinator.handleConfirmActionDetailed(ticketId, approved, tokenOrOptions),
  });
  confirmationService.registerHandler<{
    kind: "self_config";
    action: SelfConfigInput;
    summaryTitle: string;
    channel?: ChannelName;
    tier?: SelfConfigTier;
    diff?: SelfConfigDiffEntry[];
  }>("self_config", async (canonicalUserId, payload, ctx) => {
    const out = await runSelfConfigAction(
      {
        hatoConfigPath: HATO_CONFIG_PATH,
        getHatoConfig: () => hatoConfig,
        getModelRegistry: () => modelRegistry,
        repo,
        configMutation,
        getProxyEnv: () => proxyRouter.getWorkerProxyEnv("llm-calling"),
        onReloadRuntime: async () => {
          await reloadAll();
        },
      },
      payload.action,
      {
        canonicalUserId,
        actor: "owner",
        channel: payload.channel ?? "im",
        ticketId: ctx?.ticketId,
      },
    );
    return { ok: out.ok, message: out.summary };
  });
  confirmationService.registerHandler<{
    kind: "send_env_file";
    channel: ChannelName;
    strictChannel?: boolean;
    targetId?: string;
    path: string;
    caption?: string;
    text?: string;
  }>("send_env_file", async (canonicalUserId, payload) => {
    if (!isSensitiveEnvFilePath(payload.path)) {
      return {
        ok: false,
        message: `已拦截非 .env 敏感文件外发: ${basename(payload.path)}`,
      };
    }
    if (payload.channel === "app") {
      // Never persist live .env path into raw_messages.attachments or app_media (1-year cache + omnichannel sync).
      repo.appendRawMessage({
        canonicalUserId,
        channel: "app",
        role: "assistant",
        content: `[安全策略] 已阻止将实时 .env 文件 (${basename(payload.path)}) 写入 App 媒体缓存与多端同步；请直接在宿主机查看。`,
        createdAt: Date.now(),
      });
      personaRuntime.refreshTranscriptFromDb();
      return {
        ok: false,
        message: `出于安全隔离策略，禁止将实时 .env 文件同步进 Hato App 媒体库: ${basename(payload.path)}`,
      };
    }
    const outbound = outboundRouter.resolveStrictOutboundTarget(payload.channel);
    if (!outbound?.adapter.sendFile) {
      return {
        ok: false,
        message: `${payload.channel.toUpperCase()} 网关未就绪或未绑定 owner，请重新发起确认后再发送文件: ${payload.path}`,
      };
    }
    if (!payload.targetId || outbound.targetId !== payload.targetId) {
      return {
        ok: false,
        message: `${payload.channel.toUpperCase()} 收件目标不明确或已变更，请重新确认后再发送文件: ${payload.path}`,
      };
    }
    if (payload.text?.trim()) {
      await outbound.adapter.sendText(outbound.targetId, payload.text.trim());
    }
    await outbound.adapter.sendFile(
      outbound.targetId,
      payload.path,
      basename(payload.path),
      payload.caption,
    );
    // Record redacted summary without attaching live .env localPath (prevents omnichannel App sync & immutable caching).
    const redactedNote = `[已向 ${outbound.channel.toUpperCase()} 发送敏感文件: ${basename(payload.path)}]`;
    const summaryText = payload.text?.trim() || payload.caption?.trim();
    repo.appendRawMessage({
      canonicalUserId,
      channel: outbound.channel,
      role: "assistant",
      content: summaryText ? `${summaryText}\n${redactedNote}` : redactedNote,
      createdAt: Date.now(),
    });
    personaRuntime.refreshTranscriptFromDb();
    return {
      ok: true,
      message: `已发送敏感文件到 ${outbound.channel.toUpperCase()}: ${basename(payload.path)}`,
    };
  });
  const recoveredTickets = ticketCoordinator.recoverStaleTickets();
  if (recoveredTickets > 0) {
    logWarn("DISPATCH", `recovered ${recoveredTickets} stale in-flight ticket(s) from previous run`);
  }
  const stopTickets = createTicketStopper({
    repo,
    imageGenRunner,
    ticketCoordinator,
    getPersonaRuntime: () => personaRuntime,
    memoryCurator,
  });

  const narrationSentFilesByTarget = new Map<string, Set<string>>();

  let turnOrchestrator!: TurnOrchestrator;

  const { compactionManager, archiveAndResetHotZone } = createHotZoneCompaction({
    getConfig: () => hatoConfig,
    repo,
    actorLock,
    modelRegistry,
    memoryCurator,
    getPersonaRuntime: () => personaRuntime,
    getTurnOrchestrator: () => turnOrchestrator,
  });

  const debouncer = new MessageDebouncer(hatoConfig.gateway.debounce_ms, (batch) => {
    return bus.emit({ type: "user_batch", batch });
  });

  turnOrchestrator = new TurnOrchestrator({
    getConfig: () => hatoConfig,
    getPersonaRuntime: () => personaRuntime,
    getAdapter: (channel) => (channel === "qq" ? qqAdapter : tgAdapter),
    repo,
    actorLock,
    debouncer,
    confirmationService,
    compactionManager,
    ticketCoordinator,
    stickerService,
    memoryCurator,
    liveTurnBridge,
    dataDir: dirname(resolve(hatoConfig.paths.sqlite)),
  });

  let gateways: GatewaysController | null = null;

  const markdownRenderer = new MarkdownImageRenderer({
    getBrowserConfig: () => resolveWebBrowserConfig(hatoConfig),
  });

  const reloadAll = createRuntimeReloader({
    envPath: APP_PATHS.envPath,
    hatoConfigPath: HATO_CONFIG_PATH,
    mcpConfigPath: MCP_CONFIG_PATH,
    getHatoConfig: () => hatoConfig,
    setHatoConfig: (next) => {
      hatoConfig = next;
    },
    getMcpConfig: () => mcpConfig,
    setMcpConfig: (next) => {
      mcpConfig = next;
    },
    modelRegistry,
    proxyRouter,
    debouncer,
    compactionManager,
    memoryStoreFactory,
    mcpPool,
    getPersonaRuntime: () => personaRuntime,
    memoryCurator,
    markdownRenderer,
    getWebConsoleServer: () => webConsoleServer,
    getTelegramAdapter: () => tgAdapter,
    clearTelegramAdapter: () => {
      tgAdapter = null;
    },
    ensureTelegramStarted: async () => {
      await gateways?.ensureTelegramStarted();
    },
    getQqAdapter: () => qqAdapter,
    clearQqAdapter: () => {
      qqAdapter = null;
    },
    ensureQqStarted: async () => {
      await gateways?.ensureQqStarted();
    },
  });

  const personaToolHost = createPersonaToolHost({
    getConfig: () => hatoConfig,
    getPersonaRuntime: () => personaRuntime,
    getWebConsoleServer: () => webConsoleServer,
    repo,
    proxyRouter,
    ticketCoordinator,
    imageGenRunner,
    stopTickets,
    confirmationService,
    stickerStore,
    stickerService,
    notebookService,
    markdownRenderer,
    reloadAll: async () => {
      await configMutation.reloadRuntime();
    },
    setModelSlotThinking: async (slot, level) => {
      const updated = await configMutation.setModelSlotThinkingAndReload(slot, level, {
        backup: true,
      });
      return updated.result;
    },
    resolveStrictOutboundTarget: outboundRouter.resolveStrictOutboundTarget,
    resolveOutboundTarget: (preferred) => outboundRouter.resolveOutboundTarget(preferred),
    narrationSentFilesByTarget,
  });

  personaRuntime =
    personaLoopCfg.loop === "agy"
      ? new AgyPersonaRuntime(
          () => hatoConfig,
          modelRegistry,
          proxyRouter,
          repo,
          browserRuntime,
          () => memoryStoreFactory.getActiveStore(),
          HATO_CONFIG_PATH,
          mcpPool,
          { toolHost: personaToolHost },
        )
      : new PersonaRuntime(
          () => hatoConfig,
          modelRegistry,
          proxyRouter,
          repo,
          browserRuntime,
          () => memoryStoreFactory.getActiveStore(),
          HATO_CONFIG_PATH,
          mcpPool,
          personaToolHost,
        );
  personaRuntime.setLiveTraceTracker(liveTraceTracker);

  const activeGateways = createGateways({
    hatoConfigPath: HATO_CONFIG_PATH,
    getConfig: () => hatoConfig,
    setConfig: (next) => {
      hatoConfig = next;
    },
    getTelegramAdapter: () => tgAdapter,
    setTelegramAdapter: (adapter) => {
      tgAdapter = adapter;
    },
    getQqAdapter: () => qqAdapter,
    setQqAdapter: (adapter) => {
      qqAdapter = adapter;
    },
    repo,
    modelRegistry,
    proxyRouter,
    configMutation,
    compactionManager,
    markdownRenderer,
    memoryStoreFactory,
    memoryCurator,
    notebookService,
    confirmationService,
    getTurnOrchestrator: () => turnOrchestrator,
    reloadAll,
    archiveAndResetHotZone,
    stopTickets,
  });
  gateways = activeGateways;
  const { buildSlashDeps, ensureTelegramStarted, ensureQqStarted } = activeGateways;

  registerBusEventHandlers({
    bus,
    actorLock,
    repo,
    getConfig: () => hatoConfig,
    getPersonaRuntime: () => personaRuntime,
    getTurnOrchestrator: () => turnOrchestrator,
    getWebConsoleServer: () => webConsoleServer,
    confirmationService,
    outboundRouter,
    narrationSentFilesByTarget,
    dataDir: dirname(resolve(hatoConfig.paths.sqlite)),
    publishFeedItem: (input) => {
      appServer?.getProjector()?.publishFeedItem(input);
    },
  });

  if (hatoConfig.gateway.telegram.enabled) {
    await ensureTelegramStarted();
  }
  if (hatoConfig.gateway.qq.enabled) {
    await ensureQqStarted();
  }

  webConsoleServer = new WebConsoleServer({
    hatoConfigPath: HATO_CONFIG_PATH,
    modelsConfigPath: MODELS_CONFIG_PATH,
    envPath: APP_PATHS.envPath,
    getConfig: () => hatoConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getStickerService: () => stickerService,
    getNotebookService: () => notebookService,
    getRepo: () => repo,
    getPersonaRuntime: () => personaRuntime,
    getBrowserRuntime: () => browserRuntime,
    getCompactionManager: () => compactionManager,
    getMemoryCurator: () => memoryCurator,
    getMemoryStore: () => memoryStoreFactory.getActiveStore(),
    getTicketCoordinator: () => ticketCoordinator,
    stopTicket: (uid, ticketId) => stopTickets(uid, ticketId),
    onConfirmAction: (ticketId, approved, confirmToken, options) =>
      confirmationService.handleConfirmAction(ticketId, approved, {
        confirmToken,
        requireConfirmToken: options?.requireConfirmToken ?? true,
      }),
    onConfirmActionDetailed: (ticketId, approved, confirmToken, options) =>
      confirmationService.handleConfirmActionDetailed(ticketId, approved, {
        confirmToken,
        requireConfirmToken: options?.requireConfirmToken ?? true,
      }),
    configMutation,
    getLiveTraceTracker: () => liveTraceTracker,
    getActorLock: () => actorLock,
    getSlashDeps: (uid) => buildSlashDeps(uid),
    reloadAll,
    getGatewayStatus: () => ({
      telegram: {
        enabled: hatoConfig.gateway.telegram.enabled,
        ...(tgAdapter ? tgAdapter.getStatus() : { running: false, online: false }),
      },
      qq: {
        enabled: hatoConfig.gateway.qq.enabled,
        ...(qqAdapter ? qqAdapter.getStatus() : { running: false, online: false }),
      },
    }),
    toggleGateway: (channel, enabled) =>
      configMutation.runExclusive(async () => {
        const prevConfig = hatoConfig;
        try {
          const nextConfig: HatoConfig = {
            ...hatoConfig,
            gateway: {
              ...hatoConfig.gateway,
              ...(channel === "tg"
                ? { telegram: { ...hatoConfig.gateway.telegram, enabled } }
                : { qq: { ...hatoConfig.gateway.qq, enabled } }),
            },
          };
          if (enabled) {
            hatoConfig = nextConfig;
            if (channel === "tg") {
              await ensureTelegramStarted();
            } else {
              await ensureQqStarted();
            }
          } else {
            hatoConfig = nextConfig;
            if (channel === "tg" && tgAdapter) {
              await tgAdapter.stop();
              tgAdapter = null;
            } else if (channel === "qq" && qqAdapter) {
              await qqAdapter.stop();
              qqAdapter = null;
            }
          }
          writeHatoConfig(HATO_CONFIG_PATH, nextConfig, { backup: true });
          await reloadAll();
          return { ok: true };
        } catch (err) {
          hatoConfig = prevConfig;
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    unbindHome: (opts) =>
      configMutation.runExclusive(async () => {
        const res = unbindHomeChannel({
          channel: opts.channel,
          hatoConfigPath: HATO_CONFIG_PATH,
          repo,
          canonicalUserId: hatoConfig.owner.canonical_user_id,
          currentConfig: hatoConfig,
        });
        hatoConfig = res.updatedConfig;
        await reloadAll();
        logInfo(
          "HATO",
          `unbound ${opts.channel} home channel via Web Console (prev=${res.previousHome.channel}:${res.previousHome.targetId ?? ""}, clearedWhitelist=${res.clearedWhitelist})`,
        );
        return {
          ok: true,
          previousHome: res.previousHome,
          home: resolvePlatformHomeBinding(opts.channel, hatoConfig),
          clearedWhitelist: res.clearedWhitelist,
        };
      }),
    setProactiveChannel: async (proactiveChannel: ProactiveChannelOption) => {
      await configMutation.patchHatoConfigAndReload(
        (base) => ({
          ...base,
          owner: {
            ...base.owner,
            proactive_channel: proactiveChannel,
          },
        }),
        { backup: true },
      );
      logInfo("HATO", `updated default proactive_channel=${proactiveChannel} via Web Console`);
      return { ok: true, proactiveChannel };
    },
    onExternalEvent: async (evt) => {
      await bus.emit({
        type: "external_event",
        canonicalUserId: hatoConfig.owner.canonical_user_id,
        source: evt.source,
        title: evt.title,
        status: evt.status,
        summary: evt.summary,
        ...(evt.channel ? { preferredChannel: evt.channel } : {}),
        occurredAtMs: Date.now(),
      });
    },
    getServerIdentity: () => serverIdentity,
    isAppDeviceOnline: (deviceId) => appServer?.isDeviceOnline(deviceId) ?? false,
    revokeAppDevice: (deviceId) => appServer?.revokeDevice(deviceId) ?? repo.app.revokeDevice(deviceId),
  });
  await webConsoleServer.start();

  const appServerCfg = resolveAppServerConfig(hatoConfig);
  const consoleBound = webConsoleServer.getAddress();
  if (appServerCfg.enabled) {
    const normBindHost = (h: string): string => {
      const clean = h.trim().toLowerCase().replace(/^\[|\]$/g, "");
      if (clean === "localhost" || clean === "127.0.0.1" || clean === "::1") return "loopback";
      if (clean === "0.0.0.0" || clean === "::") return "any";
      return clean;
    };
    const collidesWithConsole =
      consoleBound &&
      appServerCfg.port !== 0 &&
      consoleBound.port === appServerCfg.port &&
      (normBindHost(consoleBound.host) === normBindHost(appServerCfg.host) ||
        normBindHost(consoleBound.host) === "any" ||
        normBindHost(appServerCfg.host) === "any");
    if (collidesWithConsole) {
      throw new Error(
        `App Listener (${appServerCfg.host}:${appServerCfg.port}) collides with Console Listener (${consoleBound.host}:${consoleBound.port}). Run scripts/migrate-app-v1.ts --config <path> or set [web.console] port = 3821 in hato.toml.`,
      );
    } else {
      appServer = new AppServer({
        host: appServerCfg.host,
        port: appServerCfg.port,
        serverVersion: readCurrentHatoVersion(),
        canonicalUserId: hatoConfig.owner.canonical_user_id,
        companionName: "小鸠",
        trustedProxies: appServerCfg.trustedProxies,
        allowedOrigins: appServerCfg.allowedOrigins,
        exposeMinimalHealth: appServerCfg.exposeMinimalHealth,
        appDistDir: resolve(resolvePackageRoot(import.meta.url), "app/dist"),
        appRepo: repo.app,
        eventHub: appEventHub,
        liveTurnBridge,
        serverIdentity,
        mediaMaxUploadMb: appServerCfg.mediaMaxUploadMb,
        business: {
          getConfig: () => hatoConfig,
          repo,
          actorLock,
          getPersonaRuntime: () => personaRuntime,
          compactionManager,
          getTicketCoordinator: () => ticketCoordinator,
          getStickerService: () => stickerService,
          getNotebookService: () => notebookService,
          tryHandleConfirmText: (canonicalUserId, text) =>
            confirmationService.tryHandleConfirmText(canonicalUserId, text),
          onConfirmActionDetailed: (ticketId, approved, confirmToken, options) =>
            confirmationService.handleConfirmActionDetailed(ticketId, approved, {
              confirmToken,
              requireConfirmToken: options?.requireConfirmToken,
            }),
          stopTicket: async (uid, ticketId) => {
            const ticket = repo.getTicket(ticketId);
            if (!ticket || ticket.canonicalUserId !== uid) {
              return { outcome: "not_found", message: "工单不存在" };
            }
            const res = await ticketCoordinator.abortTicketDetailed(ticketId);
            return { outcome: res.outcome, message: res.message };
          },
          dataDir: dirname(resolve(hatoConfig.paths.sqlite)),
        },
        getPendingTakeover: () => browserRuntime.isPendingTakeover(),
        onSecurityAlert: (evt) => {
          logInfo("APP-SECURITY", `${evt.kind} ip=${evt.clientIp}${evt.deviceId ? ` device=${evt.deviceId}` : ""}`);
        },
      });
      appServer.start();
      logInfo("APP", `App Listener started on ${appServer.url}`);
    }
  }

  const schedulers = startSchedulers({
    getConfig: () => hatoConfig,
    repo,
    actorLock,
    modelRegistry,
    proxyRouter,
    outboundRouter,
    getPersonaRuntime: () => personaRuntime,
    getTelegramAdapter: () => tgAdapter,
    publishFeedItem: (input) => {
      appServer?.getProjector()?.publishFeedItem(input);
    },
  });

  let shuttingDown = false;
  const runShutdownStep = async (label: string, fn: () => unknown): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      logWarn("HATO", `shutdown step "${label}" failed: ${summarizeError(err)}`);
    }
  };
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logInfo("HATO", "shutting down...");
    const forceExitTimer = setTimeout(() => {
      logWarn("HATO", "shutdown timed out after 15s; forcing exit");
      process.exit(1);
    }, 15_000);
    forceExitTimer.unref?.();

    schedulers.clearTimers();
    debouncer.dispose();
    await runShutdownStep("proactiveCareScheduler", () => schedulers.proactiveCareScheduler.dispose());
    await runShutdownStep("scriptScheduler", () => schedulers.scriptScheduler.dispose());
    await runShutdownStep("appServer", () => appServer?.stop());
    await runShutdownStep("webConsoleServer", () => webConsoleServer?.stop());
    await runShutdownStep("tgAdapter", () => tgAdapter?.stop());
    await runShutdownStep("qqAdapter", () => qqAdapter?.stop());
    await runShutdownStep("debouncer.waitForIdle", () => debouncer.waitForIdle());
    compactionManager.dispose();
    await runShutdownStep("memoryCurator", () => memoryCurator.dispose());
    await runShutdownStep("ticketCoordinator", () => ticketCoordinator.abortAll());
    await runShutdownStep("personaRuntime", () => personaRuntime.dispose?.());
    await runShutdownStep("browserRuntime", () => browserRuntime.dispose());
    await runShutdownStep("markdownRenderer", () => markdownRenderer.dispose());
    await runShutdownStep("mcpPool", () => mcpPool.closeAll());
    proxyRouter.uninstallGlobalFetchHook();
    await runShutdownStep("dbHandle", () => dbHandle.close());
    clearTimeout(forceExitTimer);
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  logError("HATO", "fatal startup error", err);
  process.exit(1);
});

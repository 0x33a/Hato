import {
  assertAgyPersonaCompliance,
  loadHatoConfig,
  resolveHindsightConfig,
  resolveMemoryEchoConfig,
  resolvePersonaLoopConfig,
  resolveTavilySearchConfig,
  resolveWebConsoleConfig,
  type HatoConfig,
} from "../config/app.js";
import { collectReloadDiff, fingerprintSecret, type ReloadSnapshot } from "../config/diff.js";
import { resolveEffectiveSlotViews } from "../config/effective-slots.js";
import { loadMcpConfig, resolveMcpServerEntries, type McpConfig, type ResolvedMcpServerConfig } from "../config/mcp.js";
import type { ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import { reloadSecretEnv } from "../config/secrets.js";
import type { MessageDebouncer } from "../gateway/debouncer.js";
import type { QqAdapter } from "../gateway/qq.js";
import type { TelegramAdapter } from "../gateway/tg.js";
import type { McpClientPool } from "../mcp/pool.js";
import type { CompactionManager } from "../memory/compaction.js";
import type { MemoryCurator } from "../memory/curator.js";
import type { MemoryStoreFactory } from "../memory/factory.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import type { MarkdownImageRenderer } from "../render/markdown-image.js";
import { logWarn, setLogTimezone, summarizeError } from "../utils/logger.js";
import { clearReasoningFallbackCache } from "../utils/llm-retry.js";
import type { WebConsoleServer } from "../web-console/server.js";
import {
  clearExternalCliCapabilityCache,
  warmExternalCliCapabilities,
} from "../worker/cli-probe.js";

export interface RuntimeReloaderDeps {
  envPath: string;
  hatoConfigPath: string;
  mcpConfigPath: string;
  getHatoConfig: () => HatoConfig;
  setHatoConfig: (config: HatoConfig) => void;
  getMcpConfig?: () => McpConfig;
  setMcpConfig: (config: McpConfig) => void;
  modelRegistry: ModelRegistry;
  proxyRouter: ScopedProxyRouter;
  debouncer: MessageDebouncer;
  compactionManager: CompactionManager;
  memoryStoreFactory: MemoryStoreFactory;
  mcpPool: McpClientPool;
  getPersonaRuntime: () => IPersonaRuntime;
  memoryCurator: MemoryCurator;
  markdownRenderer: MarkdownImageRenderer;
  getWebConsoleServer: () => WebConsoleServer | null;
  getTelegramAdapter: () => TelegramAdapter | null;
  clearTelegramAdapter: () => void;
  ensureTelegramStarted: () => Promise<void>;
  getQqAdapter: () => QqAdapter | null;
  clearQqAdapter: () => void;
  ensureQqStarted: () => Promise<void>;
}

function buildMcpServerSignature(entry: ResolvedMcpServerConfig): string {
  const endpoint =
    entry.transport === "http"
      ? (entry.url ?? "")
      : [entry.command ?? "", ...entry.args].filter(Boolean).join(" ");
  const headerSigs = Object.keys(entry.headers)
    .sort()
    .map((k) => `${k}:${fingerprintSecret(entry.headers[k])}`);
  const envSigs = Object.keys(entry.env)
    .sort()
    .map((k) => `${k}:${fingerprintSecret(entry.env[k])}`);
  const envRefSigs = Object.keys(entry.envRefs)
    .sort()
    .map((k) => `${k}->${entry.envRefs[k]}`);
  const parts = [
    `zone=${entry.zone}`,
    `enabled=${entry.enabled}`,
    `transport=${entry.transport}`,
    endpoint ? `target=${endpoint}` : "",
    entry.proxyScope ? `proxy=${entry.proxyScope}` : "",
    entry.confirmTools.length > 0 ? `confirm=[${entry.confirmTools.join(",")}]` : "",
    entry.allowedTools.length > 0 ? `allow=[${entry.allowedTools.join(",")}]` : "",
    entry.disabledTools.length > 0 ? `deny=[${entry.disabledTools.join(",")}]` : "",
    entry.bearerTokenEnv ? `bearer=${entry.bearerTokenEnv}` : "",
    headerSigs.length > 0 ? `headers=[${headerSigs.join(",")}]` : "",
    envSigs.length > 0 ? `env=[${envSigs.join(",")}]` : "",
    envRefSigs.length > 0 ? `envRefs=[${envRefSigs.join(",")}]` : "",
  ].filter(Boolean);
  return parts.join("; ");
}

/**
 * Captures comparable config, slot, prompt, and secret-fingerprint state for reload diffs.
 */
export function captureReloadSnapshot(
  config: HatoConfig,
  modelRegistry: ModelRegistry,
  personaRuntime: IPersonaRuntime,
  mcpConfig?: McpConfig,
): ReloadSnapshot {
  const hindsightApiKeyEnv = resolveHindsightConfig(config).apiKeyEnv;
  const mcpEntries = mcpConfig ? resolveMcpServerEntries(mcpConfig) : [];
  const envNames = new Set<string>([
    config.gateway.telegram.bot_token_env,
    config.gateway.qq.client_secret_env,
    resolveTavilySearchConfig(config).apiKeyEnv,
    resolveMemoryEchoConfig(config).apiKeyEnv,
    ...(hindsightApiKeyEnv ? [hindsightApiKeyEnv] : []),
    ...modelRegistry.listProviders().map((p) => p.apiKeyEnv),
    ...mcpEntries.map((entry) => entry.bearerTokenEnv ?? "").filter(Boolean),
  ]);
  const secretFingerprints: Record<string, string> = {};
  for (const name of envNames) {
    if (name.trim()) {
      secretFingerprints[name] = fingerprintSecret(process.env[name]);
    }
  }
  const mcpServers = mcpConfig
    ? Object.fromEntries(mcpEntries.map((entry) => [entry.name, buildMcpServerSignature(entry)]))
    : undefined;
  const promptRuleWarnings = personaRuntime.getPromptBudgetWarnings?.() ?? [];
  return {
    hatoConfig: config,
    slots: resolveEffectiveSlotViews(config, modelRegistry).map((s) => ({
      slot: s.slot,
      target: s.target,
      api: s.api,
      baseUrl: s.baseUrl,
      reasoning: s.reasoning,
      thinkingLevel: s.thinkingLevel,
      input: s.input,
    })),
    availableTargets: modelRegistry.listTargets(),
    promptText: personaRuntime.getBasePersonaPrompt(),
    ...(promptRuleWarnings.length > 0 ? { promptRuleWarnings } : {}),
    secretFingerprints,
    ...(mcpServers !== undefined ? { mcpServers } : {}),
  };
}

/**
 * Creates the full runtime hot-reload coordinator (`reloadAll`).
 */
export function createRuntimeReloader(deps: RuntimeReloaderDeps) {
  return async () => {
    const personaRuntime = deps.getPersonaRuntime();
    const prevSnapshot = captureReloadSnapshot(
      deps.getHatoConfig(),
      deps.modelRegistry,
      personaRuntime,
      deps.getMcpConfig?.(),
    );

    let nextConfig: HatoConfig;
    let nextMcpConfig: McpConfig;
    try {
      reloadSecretEnv(deps.envPath);
      nextConfig = loadHatoConfig(deps.hatoConfigPath);
      assertAgyPersonaCompliance(nextConfig);
      nextMcpConfig = loadMcpConfig(deps.mcpConfigPath);
      deps.modelRegistry.reload();
      setLogTimezone(nextConfig.owner.timezone);
      clearReasoningFallbackCache();
      deps.proxyRouter.reload(nextConfig.network?.proxies ?? []);
      deps.setHatoConfig(nextConfig);
      deps.setMcpConfig(nextMcpConfig);
    } finally {
      // A credentials reload can succeed even when parsing the next configuration fails.
      deps.getWebConsoleServer()?.refreshStreamAuthorization();
    }

    clearExternalCliCapabilityCache();
    void warmExternalCliCapabilities(nextConfig).then(() => {
      deps.getPersonaRuntime()?.syncToolsIfIdle?.();
    });
    deps.debouncer.updateDelay(nextConfig.gateway.debounce_ms);
    deps.compactionManager.syncScheduleMode();
    deps.memoryStoreFactory.syncActiveStore();

    await deps.mcpPool.syncConfig(nextMcpConfig, { eagerZones: ["personal"] });

    personaRuntime.onConfigReloaded();
    deps.memoryCurator.onConfigReloaded();
    deps.markdownRenderer.onConfigReloaded();

    const currentTg = deps.getTelegramAdapter();
    currentTg?.onConfigReloaded();
    const currentQq = deps.getQqAdapter();
    currentQq?.onConfigReloaded();

    if (nextConfig.gateway.telegram.enabled && !deps.getTelegramAdapter()) {
      await deps.ensureTelegramStarted().catch((err) => {
        logWarn("TG", `hot-reload start failed: ${summarizeError(err)}`);
      });
    } else if (!nextConfig.gateway.telegram.enabled && currentTg) {
      await currentTg.stop().catch(() => undefined);
      deps.clearTelegramAdapter();
    }

    if (nextConfig.gateway.qq.enabled && !deps.getQqAdapter()) {
      await deps.ensureQqStarted().catch((err) => {
        logWarn("QQ", `hot-reload start failed: ${summarizeError(err)}`);
      });
    } else if (!nextConfig.gateway.qq.enabled && currentQq) {
      await currentQq.stop().catch(() => undefined);
      deps.clearQqAdapter();
    }

    const nextSnapshot = captureReloadSnapshot(
      nextConfig,
      deps.modelRegistry,
      personaRuntime,
      nextMcpConfig,
    );
    const changes = collectReloadDiff(prevSnapshot, nextSnapshot);
    const prevLoopCfg = resolvePersonaLoopConfig(prevSnapshot.hatoConfig);
    const nextLoopCfg = resolvePersonaLoopConfig(nextConfig);
    if (prevLoopCfg.loop !== nextLoopCfg.loop) {
      changes.push("[需重启生效] persona.loop 已变更，请重启 hato 进程以切换对话引擎");
    } else if (
      nextLoopCfg.loop === "agy" &&
      (prevLoopCfg.agy.command !== nextLoopCfg.agy.command ||
        prevLoopCfg.agy.appDataDir !== nextLoopCfg.agy.appDataDir ||
        JSON.stringify(prevLoopCfg.agy.acpArgs) !== JSON.stringify(nextLoopCfg.agy.acpArgs))
    ) {
      changes.push(
        "[需重启生效] persona.agy 启动参数 (command/app_data_dir/acp_args) 已变更，请重启 hato 进程",
      );
    }
    if (prevSnapshot.hatoConfig.paths.sqlite !== nextConfig.paths.sqlite) {
      changes.push("[需重启生效] paths.sqlite 已变更，请重启 hato 进程");
    }
    const prevWebCfg = resolveWebConsoleConfig(prevSnapshot.hatoConfig);
    const nextWebCfg = resolveWebConsoleConfig(nextConfig);
    if (prevWebCfg.port !== nextWebCfg.port) {
      changes.push("[需重启生效] web.console.port 已变更，请重启 hato 进程");
    }
    if (prevWebCfg.host !== nextWebCfg.host) {
      changes.push("[需重启生效] web.console.host 已变更，请重启 hato 进程");
    }
    if (prevWebCfg.enabled !== nextWebCfg.enabled) {
      changes.push("[需重启生效] web.console.enabled 已变更，请重启 hato 进程");
    }
    if (JSON.stringify(prevSnapshot.hatoConfig.app ?? {}) !== JSON.stringify(nextConfig.app ?? {})) {
      changes.push("[需重启生效] [app] 配置已变更，请重启 hato 进程以应用 App Listener 设置");
    }

    return {
      slots: resolveEffectiveSlotViews(nextConfig, deps.modelRegistry).map((s) => ({
        slot: s.slot,
        target: s.target,
        api: s.api,
        baseUrl: s.baseUrl,
      })),
      proxyCount: nextConfig.network?.proxies?.length ?? 0,
      changes,
      ...(nextSnapshot.promptRuleWarnings?.length
        ? { warnings: [...nextSnapshot.promptRuleWarnings] }
        : {}),
    };
  };
}

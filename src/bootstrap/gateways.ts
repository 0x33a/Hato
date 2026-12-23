import { queryAgyUsage } from "../agy/usage.js";
import {
  tryExecuteSlashCommand,
  type ModelSlotView,
  type SlashCommandDeps,
} from "../commands/slash.js";
import {
  resolveMemoryCuratorConfig,
  resolveMemoryProvider,
  resolveMemoryRecallConfig,
  type HatoConfig,
} from "../config/app.js";
import {
  AGY_PERSONA_SLOT_ERROR,
  isAgyPersonaActive,
  resolveEffectiveSlotViews,
} from "../config/effective-slots.js";
import type { ModelRegistry } from "../config/models.js";
import type { ConfigMutationService } from "../config/mutation.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import { requireSecret } from "../config/secrets.js";
import {
  bindQqHomeChannel,
  bindTelegramHomeChannel,
  resolvePlatformHomeBinding,
} from "../config/store.js";
import type { HatoRepository } from "../db/repo.js";
import type { ConfirmationService } from "../gateway/confirmation.js";
import { QqAdapter } from "../gateway/qq.js";
import { TelegramAdapter } from "../gateway/tg.js";
import type { TurnOrchestrator } from "../gateway/turn-orchestrator.js";
import type { HomeChannelPlatform } from "../gateway/types.js";
import type { CompactionManager } from "../memory/compaction.js";
import type { MemoryCurator } from "../memory/curator.js";
import type { MemoryStoreFactory } from "../memory/factory.js";
import type { NotebookService } from "../notebook/service.js";
import type { MarkdownImageRenderer } from "../render/markdown-image.js";
import { logInfo } from "../utils/logger.js";
import type { ArchiveAndResetHotZoneFn, StopTicketsFn } from "./compaction-setup.js";

export interface GatewaysDeps {
  hatoConfigPath: string;
  getConfig: () => HatoConfig;
  setConfig: (next: HatoConfig) => void;
  getTelegramAdapter: () => TelegramAdapter | null;
  setTelegramAdapter: (adapter: TelegramAdapter | null) => void;
  getQqAdapter: () => QqAdapter | null;
  setQqAdapter: (adapter: QqAdapter | null) => void;
  repo: HatoRepository;
  modelRegistry: ModelRegistry;
  proxyRouter: ScopedProxyRouter;
  configMutation: ConfigMutationService<{
    slots: ModelSlotView[];
    proxyCount: number;
    changes?: string[];
  }>;
  compactionManager: CompactionManager;
  markdownRenderer: MarkdownImageRenderer;
  memoryStoreFactory: MemoryStoreFactory;
  memoryCurator: MemoryCurator;
  notebookService: NotebookService;
  confirmationService: ConfirmationService;
  getTurnOrchestrator: () => TurnOrchestrator;
  reloadAll: () => Promise<{
    slots: ModelSlotView[];
    proxyCount: number;
    changes?: string[];
  }>;
  archiveAndResetHotZone: ArchiveAndResetHotZoneFn;
  stopTickets: StopTicketsFn;
}

export interface GatewaysController {
  buildSlashDeps(
    canonicalUserId: string,
    platformInfo?: { channel: "tg" | "qq" | "web"; platformUserId: string },
  ): SlashCommandDeps;
  ensureTelegramStarted(): Promise<void>;
  ensureQqStarted(): Promise<void>;
}

/**
 * Wires slash-command dependencies and lazy Telegram/QQ gateway startup handlers.
 */
export function createGateways(deps: GatewaysDeps): GatewaysController {
  const {
    hatoConfigPath,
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
    reloadAll,
    archiveAndResetHotZone,
    stopTickets,
  } = deps;

  const buildSlashDeps = (
    canonicalUserId: string,
    platformInfo?: { channel: "tg" | "qq" | "web"; platformUserId: string },
  ): SlashCommandDeps => ({
    repo,
    listModelSlots: () =>
      resolveEffectiveSlotViews(deps.getConfig(), modelRegistry).map((s) => ({
        slot: s.slot,
        target: s.target,
        api: s.api,
        baseUrl: s.baseUrl,
      })),
    listAvailableModels: () => modelRegistry.listTargets(),
    setModelSlot: async (slot: string, target: string) => {
      if (slot === "persona" && isAgyPersonaActive(deps.getConfig())) {
        throw new Error(AGY_PERSONA_SLOT_ERROR);
      }
      const { resolved: updated } = await configMutation.setModelSlotAndReload(slot, target, {
        backup: true,
      });
      return {
        slot: updated.slot,
        target: updated.target,
        api: String(updated.model.api),
        baseUrl: updated.model.baseUrl,
      };
    },
    reloadAll: () => configMutation.reloadRuntime(),
    forceCompact: (uid: string) => compactionManager.runIdleCommit(uid),
    renderMarkdownImage: (markdown: string, options?: { theme?: "light" | "dark" }) =>
      markdownRenderer.render(markdown, options),
    resetContext: archiveAndResetHotZone,
    getMemoryStatus: async (uid: string) => {
      const hatoConfig = deps.getConfig();
      const provider = resolveMemoryProvider(hatoConfig);
      const recallCfg = resolveMemoryRecallConfig(hatoConfig);
      const curatorCfg = resolveMemoryCuratorConfig(hatoConfig);
      const activeMemoryStore = memoryStoreFactory.getActiveStore();
      const [personaVault, techVault, notebookVault, usage] = activeMemoryStore
        ? await Promise.all([
            activeMemoryStore.resolveVaultId(uid, "persona", { createIfMissing: false }).catch(() => null),
            activeMemoryStore.resolveVaultId(uid, "tech", { createIfMissing: false }).catch(() => null),
            activeMemoryStore.resolveVaultId(uid, "notebook", { createIfMissing: false }).catch(() => null),
            activeMemoryStore.getUsage?.().catch(() => null) ?? Promise.resolve(null),
          ])
        : [null, null, null, null];
      return {
        provider,
        configured: Boolean(activeMemoryStore?.isConfigured()),
        recallMode: recallCfg.mode,
        curatorEnabled: curatorCfg.enabled,
        vaultIds: { persona: personaVault, tech: techVault, notebook: notebookVault },
        usage,
      };
    },
    syncMemory: (uid: string, opts?: { includeDenied?: boolean }) =>
      memoryCurator.retainPending(uid, { includeDeniedRetries: opts?.includeDenied ?? true }),
    forgetMemory: (uid: string, query: string) => memoryCurator.forgetByQuery(uid, query),
    notebookService,
    getAgyUsage: (opts?: { refresh?: boolean; force?: boolean }) =>
      queryAgyUsage(deps.getConfig(), opts),
    getTimezone: () => deps.getConfig().owner.timezone,
    stopTickets,
    ...(platformInfo?.channel === "tg" || platformInfo?.channel === "qq"
      ? {
          setHomeChannel: () =>
            configMutation.runExclusive(async () => {
              const hatoConfig = deps.getConfig();
              const platformChannel: HomeChannelPlatform =
                platformInfo.channel === "tg" ? "tg" : "qq";
              const activeHome = resolvePlatformHomeBinding(platformChannel, hatoConfig);
              if (activeHome.bound) {
                const channelLabel = platformInfo.channel === "tg" ? "Telegram" : "QQ";
                throw new Error(
                  `当前 ${channelLabel} 已绑定原 Home Channel（${activeHome.targetId ?? ""}），必须先前往 Web 控制台解绑该平台原 Home 后，/sethome 才能生效。`,
                );
              }
              if (platformInfo.channel === "tg") {
                const bound = bindTelegramHomeChannel({
                  hatoConfigPath,
                  repo,
                  canonicalUserId,
                  tgUserId: platformInfo.platformUserId,
                  currentConfig: hatoConfig,
                });
                deps.setConfig(bound.updatedConfig);
                await reloadAll();
                return {
                  channel: platformInfo.channel,
                  targetId: platformInfo.platformUserId,
                  addedToWhitelist: bound.addedToWhitelist,
                  savedToConfig: bound.savedToConfig,
                };
              }
              const bound = bindQqHomeChannel({
                hatoConfigPath,
                repo,
                canonicalUserId,
                qqOpenId: platformInfo.platformUserId,
                currentConfig: hatoConfig,
              });
              deps.setConfig(bound.updatedConfig);
              await reloadAll();
              return {
                channel: platformInfo.channel,
                targetId: platformInfo.platformUserId,
                addedToWhitelist: bound.addedToWhitelist,
                savedToConfig: bound.savedToConfig,
              };
            }),
        }
      : {}),
  });

  const ensureTelegramStarted = async () => {
    if (deps.getTelegramAdapter()) return;
    const hatoConfig = deps.getConfig();
    const activeHome = resolvePlatformHomeBinding("tg", hatoConfig);
    if (!activeHome.bound) {
      const pairingCode = repo.getOrCreateHomePairingCode("tg");
      logInfo(
        "TG",
        `Telegram 尚未绑定 Home Channel。请在 Telegram 私聊 Bot 发送: /sethome ${pairingCode}`,
      );
    }

    const botToken = requireSecret(hatoConfig.gateway.telegram.bot_token_env, "Telegram gateway");
    const adapter = new TelegramAdapter({
      getConfig: deps.getConfig,
      botToken,
      proxyRouter,
      onConfirmAction: (ticketId, approved, _platformUserId, confirmToken, options) =>
        confirmationService.handleConfirmAction(ticketId, approved, {
          confirmToken,
          requireConfirmToken: options?.requireConfirmToken ?? true,
        }),
      onClaimHome: ({ platformUserId, code, username }) =>
        configMutation.runExclusive(async () => {
          const currentConfig = deps.getConfig();
          const currentHome = resolvePlatformHomeBinding("tg", currentConfig);
          if (currentHome.bound) {
            return {
              ok: false,
              reply: `当前 Telegram 已绑定原 Home Channel（${currentHome.targetId ?? ""}），必须先在 Web 控制台解绑 Telegram 原 Home 后，/sethome 才能生效。`,
            };
          }
          if (!repo.verifyAndConsumeHomePairingCode("tg", code)) {
            return {
              ok: false,
              reply: "配对码无效、已过期或尝试次数过多，请前往 Web 控制台查看最新 Telegram `/sethome <配对码>`。",
            };
          }
          const bound = bindTelegramHomeChannel({
            hatoConfigPath,
            repo,
            canonicalUserId: currentConfig.owner.canonical_user_id,
            tgUserId: platformUserId,
            currentConfig,
          });
          deps.setConfig(bound.updatedConfig);
          await reloadAll();
          logInfo(
            "TG",
            `owner paired via /sethome: tgUserId=${platformUserId}${username ? ` (@${username})` : ""}`,
          );
          return {
            ok: true,
            reply: [
              `认领成功！已绑定主人 Telegram ID \`${platformUserId}\`，并将当前私聊设为 Home Channel。`,
              bound.savedToConfig ? "已自动同步写入 `config/hato.toml`（原配置已备份为 `.bak`）。" : "",
              "现在可以直接开始聊天，或发送 `/help` 查看系统指令。",
            ]
              .filter(Boolean)
              .join("\n"),
          };
        }),
      onInboundMessage: async (msg) => {
        if (msg.text.trim().startsWith("/")) {
          const slashOut = await tryExecuteSlashCommand({
            canonicalUserId: msg.canonicalUserId,
            text: msg.text,
            channel: msg.channel,
            platformUserId: msg.platformUserId,
            platformMsgId: msg.platformMsgId,
            replyToPlatformMsgId: msg.replyToPlatformMsgId,
            replyToText: msg.replyToText,
            deps: buildSlashDeps(msg.canonicalUserId, {
              channel: msg.channel,
              platformUserId: msg.platformUserId,
            }),
          });

          if (slashOut !== null) {
            if (slashOut.photo) {
              await deps.getTelegramAdapter()?.sendPhoto(
                msg.platformUserId,
                slashOut.photo.buffer,
                slashOut.photo.caption,
              );
            }
            if (slashOut.text !== undefined) {
              await deps.getTelegramAdapter()?.sendText(msg.platformUserId, slashOut.text, msg.platformMsgId);
            }
            return;
          }
        }

        await deps.getTurnOrchestrator().handleInboundMessage({
          msg,
          channel: "tg",
          sendText: async (text, replyToMsgId) => {
            await deps.getTelegramAdapter()?.sendText(msg.platformUserId, text, replyToMsgId);
          },
        });
      },
    });

    await adapter.start();
    deps.setTelegramAdapter(adapter);
  };

  const ensureQqStarted = async () => {
    if (deps.getQqAdapter()) return;
    const hatoConfig = deps.getConfig();
    const activeHome = resolvePlatformHomeBinding("qq", hatoConfig);
    if (!activeHome.bound) {
      const pairingCode = repo.getOrCreateHomePairingCode("qq");
      logInfo(
        "QQ",
        `QQ 尚未绑定 Home Channel。请在 QQ 私聊机器人发送: /sethome ${pairingCode}`,
      );
    }
    const appId = hatoConfig.gateway.qq.app_id.trim();
    if (!appId) {
      throw new Error("QQ gateway is enabled, but gateway.qq.app_id is empty in config/hato.toml.");
    }
    const clientSecret = requireSecret(hatoConfig.gateway.qq.client_secret_env, "QQ gateway");
    const adapter = new QqAdapter({
      getConfig: deps.getConfig,
      appId,
      clientSecret,
      proxyRouter,
      onClaimHome: ({ platformUserId, code }) =>
        configMutation.runExclusive(async () => {
          const currentConfig = deps.getConfig();
          const currentHome = resolvePlatformHomeBinding("qq", currentConfig);
          if (currentHome.bound) {
            return {
              ok: false,
              reply: `当前 QQ 已绑定原 Home Channel（${currentHome.targetId ?? ""}），必须先在 Web 控制台解绑 QQ 原 Home 后，/sethome 才能生效。`,
            };
          }
          if (!repo.verifyAndConsumeHomePairingCode("qq", code)) {
            return {
              ok: false,
              reply: "配对码无效、已过期或尝试次数过多，请前往 Web 控制台查看最新 QQ /sethome <配对码>。",
            };
          }
          const bound = bindQqHomeChannel({
            hatoConfigPath,
            repo,
            canonicalUserId: currentConfig.owner.canonical_user_id,
            qqOpenId: platformUserId,
            currentConfig,
          });
          deps.setConfig(bound.updatedConfig);
          await reloadAll();
          logInfo("QQ", `owner paired via /sethome: qqOpenId=${platformUserId}`);
          return {
            ok: true,
            reply: [
              `认领成功！已绑定主人 QQ OpenID ${platformUserId}，并将当前私聊设为 Home Channel。`,
              bound.savedToConfig ? "已同步写入 config/hato.toml。" : "",
            ]
              .filter(Boolean)
              .join("\n"),
          };
        }),
      onInboundMessage: async (msg) => {
        if (msg.text.trim().startsWith("/")) {
          const slashOut = await tryExecuteSlashCommand({
            canonicalUserId: msg.canonicalUserId,
            text: msg.text,
            channel: msg.channel,
            platformUserId: msg.platformUserId,
            platformMsgId: msg.platformMsgId,
            replyToPlatformMsgId: msg.replyToPlatformMsgId,
            replyToText: msg.replyToText,
            deps: buildSlashDeps(msg.canonicalUserId, {
              channel: msg.channel,
              platformUserId: msg.platformUserId,
            }),
          });
          if (slashOut !== null) {
            if (slashOut.photo) {
              await deps.getQqAdapter()?.sendPhoto(
                msg.platformUserId,
                slashOut.photo.buffer,
                slashOut.photo.caption,
              );
            }
            if (slashOut.text !== undefined) {
              await deps.getQqAdapter()?.sendText(msg.platformUserId, slashOut.text, msg.platformMsgId);
            }
            return;
          }
        }

        await deps.getTurnOrchestrator().handleInboundMessage({
          msg,
          channel: "qq",
          sendText: async (text, replyToMsgId) => {
            await deps.getQqAdapter()?.sendText(msg.platformUserId, text, replyToMsgId);
          },
        });
      },
    });

    await adapter.start();
    deps.setQqAdapter(adapter);
  };

  return {
    buildSlashDeps,
    ensureTelegramStarted,
    ensureQqStarted,
  };
}

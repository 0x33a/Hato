import { dirname, resolve } from "node:path";
import type { PublishFeedItemInput } from "../app-sync/omnichannel-projector.js";
import type { ActorLock } from "../bus/actor-bus.js";
import { resolveUpdatesConfig, type HatoConfig } from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository } from "../db/repo.js";
import {
  deliverProactiveBubblesWithFallback,
  ProactiveCareScheduler,
} from "../dispatch/proactive-care.js";
import { ScriptScheduler } from "../dispatch/script-scheduler.js";
import { cleanupExpiredRuntimeStorage, cleanupExpiredWorkspaces } from "../dispatch/workspace-gc.js";
import type { TelegramAdapter } from "../gateway/tg.js";
import type { ChannelName } from "../gateway/types.js";
import { isNoReplyOutput } from "../persona/agent.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import { logInfo, logWarn, summarizeError } from "../utils/logger.js";
import { buildUpdateNotificationKey, checkForUpdates } from "../utils/update-check.js";
import type { OutboundRouter } from "./outbound-router.js";

export interface SchedulersDeps {
  getConfig: () => HatoConfig;
  repo: HatoRepository;
  actorLock: ActorLock;
  modelRegistry: ModelRegistry;
  proxyRouter: ScopedProxyRouter;
  outboundRouter: OutboundRouter;
  getPersonaRuntime: () => IPersonaRuntime;
  getTelegramAdapter: () => TelegramAdapter | null;
  publishFeedItem?: (input: PublishFeedItemInput) => void;
}

export interface SchedulersHandle {
  proactiveCareScheduler: ProactiveCareScheduler;
  scriptScheduler: ScriptScheduler;
  clearTimers(): void;
}

const UPDATE_STARTUP_DELAY_MS = 15_000;
const PERIODIC_TASK_INTERVAL_MS = 6 * 3600 * 1000;
const PROACTIVE_CARE_INTERVAL_MS = 60_000;
const SCRIPT_SCHEDULER_INTERVAL_MS = 15_000;

/**
 * Starts background update checks, storage GC, proactive care scheduling, and script scheduling.
 */
export function startSchedulers(deps: SchedulersDeps): SchedulersHandle {
  const { repo, actorLock, modelRegistry, proxyRouter, outboundRouter } = deps;

  const runUpdateNotificationCheck = async () => {
    const hatoConfig = deps.getConfig();
    const updatesCfg = resolveUpdatesConfig(hatoConfig);
    if (!updatesCfg.checkEnabled || !updatesCfg.imNotifyEnabled) return;
    const res = await checkForUpdates({
      channel: updatesCfg.channel,
      ttlHours: updatesCfg.checkIntervalHours,
      fetchFn: proxyRouter.createScopedFetch("updates.github"),
    });
    const notifyKey = buildUpdateNotificationKey(res);
    if (!notifyKey || !res.latestTag) return;
    if (repo.getRuntimeSetting("last_notified_update_key") === notifyKey) return;

    const ownerUid = hatoConfig.owner.canonical_user_id;
    const outbound = outboundRouter.resolveOutboundTarget();
    const hasAppDevice = repo.app.listDevices(ownerUid).length > 0;
    if (!outbound && !hasAppDevice) return;
    const lines = [
      `Hato 发现新版本 ${res.latestTag}（当前 v${res.currentVersion}，渠道 ${res.channel}）`,
      `发布页: ${res.releaseUrl}`,
    ];
    if (res.notesPreview) {
      lines.push(`更新摘要:\n${res.notesPreview}`);
    }
    const text = lines.join("\n");
    if (outbound) {
      await outbound.adapter.sendText(outbound.targetId, text);
    }
    deps.publishFeedItem?.({
      canonicalUserId: ownerUid,
      kind: "update",
      originChannel: outbound?.channel ?? "app",
      title: `发现新版本 ${res.latestTag}`,
      summary: text.slice(0, 240),
      bodyMd: text,
    });
    repo.setRuntimeSetting("last_notified_update_key", notifyKey);
  };

  const updateStartupTimer = setTimeout(() => {
    void runUpdateNotificationCheck().catch((err) => {
      logWarn("UPDATE", `update check failed: ${summarizeError(err)}`);
    });
  }, UPDATE_STARTUP_DELAY_MS);
  updateStartupTimer.unref?.();

  const runStorageGc = (phase: "startup" | "periodic") => {
    const hatoConfig = deps.getConfig();
    try {
      const gc = cleanupExpiredWorkspaces({
        repo,
        workspacesDir: hatoConfig.paths.workspaces_dir,
      });
      if (gc.removedCount > 0) {
        logInfo("HATO", `cleaned up ${gc.removedCount} expired workspace(s)`);
      }
    } catch (err) {
      logWarn("HATO", `${phase} workspace cleanup failed: ${summarizeError(err)}`);
    }

    try {
      const runtimeGc = cleanupExpiredRuntimeStorage({
        dataDir: dirname(resolve(hatoConfig.paths.sqlite)),
        ttlDays: hatoConfig.worker.workspace_ttl_days ?? 14,
        mediaTtlDays: 90,
      });
      if (runtimeGc.removedFiles > 0) {
        logInfo(
          "HATO",
          `cleaned up ${runtimeGc.removedFiles} expired runtime file(s) (${runtimeGc.freedBytes} bytes)`,
        );
      }
    } catch (err) {
      logWarn("HATO", `${phase} runtime storage cleanup failed: ${summarizeError(err)}`);
    }

    try {
      const retentionDays = Math.max(1, hatoConfig.app?.event_retention_days ?? 30);
      const prunedEvents = repo.app.pruneEvents(hatoConfig.owner.canonical_user_id, {
        maxAgeMs: retentionDays * 86_400_000,
        maxKeepCount: 50_000,
      });
      const prunedTokens = repo.app.pruneExpiredPairingTokens(Date.now());
      if (prunedEvents > 0 || prunedTokens > 0) {
        logInfo(
          "HATO",
          `pruned ${prunedEvents} expired app event(s) and ${prunedTokens} expired pairing token(s)`,
        );
      }
    } catch (err) {
      logWarn("HATO", `${phase} app event/token cleanup failed: ${summarizeError(err)}`);
    }
  };

  const updatePeriodicTimer = setInterval(() => {
    void runUpdateNotificationCheck().catch((err) => {
      logWarn("UPDATE", `periodic update check failed: ${summarizeError(err)}`);
    });
    runStorageGc("periodic");
  }, PERIODIC_TASK_INTERVAL_MS);
  updatePeriodicTimer.unref?.();

  runStorageGc("startup");

  const proactiveCareScheduler = new ProactiveCareScheduler({
    getHatoConfig: deps.getConfig,
    repo,
    actorLock,
    deliverOpenLoop: async ({ canonicalUserId, notifyChannel, loopId, content }) => {
      const hatoConfig = deps.getConfig();
      const preferred: ChannelName | "last_active" | undefined =
        notifyChannel === "tg" ||
        notifyChannel === "qq" ||
        notifyChannel === "app" ||
        notifyChannel === "last_active"
          ? notifyChannel
          : undefined;
      const outbound = outboundRouter.resolveOutboundTarget(preferred);
      const hasAppDevice = repo.app.listDevices(canonicalUserId).length > 0;
      if (!outbound && !hasAppDevice) {
        return "no_outbound";
      }
      const deliveryChannel: ChannelName = outbound ? outbound.channel : "app";
      let persistedMessageId: string | undefined;
      const bubbles = await deps.getPersonaRuntime().narrateBackgroundEvent({
        canonicalUserId,
        channel: deliveryChannel,
        eventSummary: `[主动关怀 ${loopId}] ${content}`,
        promptInstruction: `[系统事件：现在到了主动关怀/跟进时间：${content}。系统已为你附带近期会话摘要与相关记忆，请结合这些上下文，用自然、温暖、不生硬的日常口吻决定是否调用 reply 主动发消息关心或提醒用户（不要提“工单”“open_loop”“系统提醒”等词汇）；如果此刻不适合打扰（例如刚才已经聊过或问题已解决），输出 [NO_REPLY]。上下文已足够时请直接回复，仅在仍明显缺少关键背景时再补充调用 recall_memory 或 search_past_sessions。]`,
        fallbackToSummary: false,
        persistEvent: false,
        autoRecallQuery: content,
        includeRecentSessions: true,
        onAssistantMessagePersisted: (id) => {
          persistedMessageId = id;
        },
      });
      if (bubbles.length === 0) {
        return "failed";
      }
      const nonEmpty = bubbles.filter((b) => b.trim() && !isNoReplyOutput(b));
      if (nonEmpty.length === 0) {
        return "no_reply";
      }
      let finalChannel: ChannelName = deliveryChannel;
      if (outbound) {
        const { deliveredChannel, sentIds } = await deliverProactiveBubblesWithFallback({
          bubbles: nonEmpty,
          outbound,
          delayMsRange: hatoConfig.gateway.bubbles.delay_ms_range,
          canFallbackToTg: hatoConfig.gateway.qq.fallback_channel === "tg",
          tgAdapter: deps.getTelegramAdapter(),
          tgTargetId: outboundRouter.resolveTgTarget(),
        });
        finalChannel = deliveredChannel;
        if (persistedMessageId && Array.isArray(sentIds) && sentIds.length > 0) {
          repo.updateMessageDeliveryMapping(persistedMessageId, deliveredChannel, sentIds);
        }
      }
      deps.publishFeedItem?.({
        canonicalUserId,
        kind: "reminder",
        originChannel: finalChannel,
        title: "小鸠主动关心",
        summary: nonEmpty.join("\n").slice(0, 240),
        bodyMd: nonEmpty.join("\n\n"),
        ...(persistedMessageId ? { relatedMsgId: persistedMessageId } : {}),
      });
      return "sent";
    },
  });
  proactiveCareScheduler.start(PROACTIVE_CARE_INTERVAL_MS);

  const scriptScheduler = new ScriptScheduler({
    getHatoConfig: deps.getConfig,
    repo,
    getProtectedSecretNames: () => new Set(modelRegistry.listProviders().map((p) => p.apiKeyEnv)),
    getProxyEnv: () => {
      const hatoConfig = deps.getConfig();
      const proxyEnv: Record<string, string> = {
        ...proxyRouter.getWorkerProxyEnv("worker"),
      };
      const extEnv = hatoConfig.worker.external_cli.env ?? {};
      for (const k of [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
      ]) {
        const val = extEnv[k];
        if (typeof val === "string" && val.trim()) {
          proxyEnv[k] = val.trim();
        }
      }
      return proxyEnv;
    },
    onScriptOutput: async ({ name, notifyChannel, exitCode, stdoutTail, stderrTail, signal }) => {
      const hatoConfig = deps.getConfig();
      const preferred: ChannelName | "last_active" | undefined =
        notifyChannel === "tg" ||
        notifyChannel === "qq" ||
        notifyChannel === "app" ||
        notifyChannel === "last_active"
          ? notifyChannel
          : undefined;
      const ownerUid = hatoConfig.owner.canonical_user_id;
      const outbound = outboundRouter.resolveOutboundTarget(preferred);
      const hasAppDevice = repo.app.listDevices(ownerUid).length > 0;
      if (!outbound && !hasAppDevice) return;
      const body =
        exitCode === 0
          ? stdoutTail.trim()
          : `退出码=${exitCode}\n${(stderrTail || stdoutTail).trim()}`;
      if (!body) return;
      const deliveredText = `[定时脚本: ${name}] ${exitCode === 0 ? "执行输出" : "执行异常"}\n${body}`;
      let deliveredChannel: ChannelName = outbound ? outbound.channel : "app";
      let sentMsgId: string | undefined;
      if (outbound) {
        try {
          sentMsgId = await outbound.adapter.sendText(outbound.targetId, deliveredText);
        } catch (err) {
          if (signal.aborted) return;
          const tgAdapter = deps.getTelegramAdapter();
          const tgTargetId = outboundRouter.resolveTgTarget();
          if (
            outbound.channel === "qq" &&
            hatoConfig.gateway.qq.fallback_channel === "tg" &&
            tgAdapter &&
            tgTargetId
          ) {
            logWarn("QQ", `script output send failed, falling back to TG: ${summarizeError(err)}`);
            deliveredChannel = "tg";
            sentMsgId = await tgAdapter.sendText(tgTargetId, deliveredText);
          } else {
            throw err;
          }
        }
      }
      if (signal.aborted) return;
      const maxContextChars = 2000;
      const persistedContent =
        deliveredText.length > maxContextChars
          ? `${deliveredText.slice(0, maxContextChars)}…(truncated)`
          : deliveredText;
      repo.appendRawMessage({
        canonicalUserId: ownerUid,
        channel: deliveredChannel,
        platformMsgId: sentMsgId ?? null,
        role: "executed_event",
        content: persistedContent,
        createdAt: Date.now(),
      });
      deps.publishFeedItem?.({
        canonicalUserId: ownerUid,
        kind: "briefing",
        originChannel: deliveredChannel,
        title: `定时脚本: ${name}`,
        summary: body.slice(0, 240),
        bodyMd: deliveredText,
      });
      deps.getPersonaRuntime().refreshTranscriptFromDb();
    },
  });
  scriptScheduler.start(SCRIPT_SCHEDULER_INTERVAL_MS);

  return {
    proactiveCareScheduler,
    scriptScheduler,
    clearTimers() {
      clearTimeout(updateStartupTimer);
      clearInterval(updatePeriodicTimer);
    },
  };
}

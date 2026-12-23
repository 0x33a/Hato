import type { ActorLock } from "../bus/actor-bus.js";
import { resolveContextClearConfig, type HatoConfig } from "../config/app.js";
import { isAgyPersonaActive } from "../config/effective-slots.js";
import type { ModelRegistry } from "../config/models.js";
import type { HatoRepository } from "../db/repo.js";
import { formatBulkStopMessage, type TicketCoordinator } from "../dispatch/coordinator.js";
import type { TurnOrchestrator } from "../gateway/turn-orchestrator.js";
import { CompactionManager, type CompactionConfig } from "../memory/compaction.js";
import type { MemoryCurator } from "../memory/curator.js";
import type { ImageGenJobRunner } from "../persona/image-gen-runner.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import { logError, logWarn, summarizeError } from "../utils/logger.js";

export interface StopTicketsResult {
  stopped: Array<{ id: string; briefTitle: string }>;
  nonCancellable?: Array<{ id: string; briefTitle: string; message: string }>;
  exitUnconfirmed?: Array<{ id: string; briefTitle: string; message: string }>;
  message: string;
}

export type StopTicketsFn = (
  canonicalUserId: string,
  ticketId?: string,
) => Promise<StopTicketsResult>;

export type ArchiveAndResetHotZoneFn = (
  uid: string,
  options?: { discardPendingInbound?: boolean; generateSummary?: boolean },
) => ReturnType<HatoRepository["resetWorkingContext"]> extends infer R ? Promise<R> : never;

export interface TicketStopperDeps {
  repo: HatoRepository;
  imageGenRunner: ImageGenJobRunner;
  ticketCoordinator: TicketCoordinator;
  getPersonaRuntime: () => IPersonaRuntime;
  memoryCurator: MemoryCurator;
}

/**
 * Creates a ticket/turn cancellation helper covering image jobs, worker tickets, and persona turns.
 */
export function createTicketStopper(deps: TicketStopperDeps): StopTicketsFn {
  const { repo, imageGenRunner, ticketCoordinator, memoryCurator } = deps;
  return async (canonicalUserId: string, ticketId?: string): Promise<StopTicketsResult> => {
    if (ticketId) {
      const row = repo.getTicket(ticketId);
      if (!row) {
        return { stopped: [], message: `未找到工单 ${ticketId}` };
      }
      if (row.status === "done" || row.status === "failed" || row.status === "cancelled") {
        return { stopped: [], message: `工单 ${ticketId} 已结束（${row.status}）。` };
      }
      if (imageGenRunner.ownsTicket(ticketId)) {
        const msg = await imageGenRunner.abortTicket(ticketId);
        return {
          stopped: [{ id: row.id, briefTitle: row.briefTitle }],
          message: msg,
        };
      }
      const res = await ticketCoordinator.abortTicketDetailed(ticketId);
      const isStopped =
        res.outcome === "stopped" || res.outcome === "process_exit_unconfirmed";
      return {
        stopped: isStopped ? [{ id: row.id, briefTitle: row.briefTitle }] : [],
        ...(res.outcome === "non_cancellable"
          ? { nonCancellable: [{ id: row.id, briefTitle: row.briefTitle, message: res.message }] }
          : {}),
        ...(res.outcome === "process_exit_unconfirmed"
          ? { exitUnconfirmed: [{ id: row.id, briefTitle: row.briefTitle, message: res.message }] }
          : {}),
        message: res.message,
      };
    }
    const [imgStopped, coordRes] = await Promise.all([
      imageGenRunner.abortActiveForUser(canonicalUserId),
      ticketCoordinator.abortActiveForUserDetailed(canonicalUserId),
    ]);
    const abortedPersonaTurn = deps.getPersonaRuntime().abortActiveTurn(canonicalUserId);
    const dedup = new Map<string, { id: string; briefTitle: string }>();
    for (const item of [...imgStopped, ...coordRes.stopped]) {
      dedup.set(item.id, item);
    }
    if (abortedPersonaTurn) {
      dedup.set("persona_turn", { id: "persona_turn", briefTitle: "当前主脑回复/工具调用" });
    }
    const stopped = [...dedup.values()];
    if (stopped.length > 0) {
      memoryCurator.recordInterruption(canonicalUserId);
    }
    const nonCancellable = coordRes.nonCancellable;
    const exitUnconfirmed = coordRes.exitUnconfirmed ?? [];
    const message = formatBulkStopMessage(stopped, nonCancellable, exitUnconfirmed);
    return {
      stopped,
      ...(nonCancellable.length > 0 ? { nonCancellable } : {}),
      ...(exitUnconfirmed.length > 0 ? { exitUnconfirmed } : {}),
      message,
    };
  };
}

export function buildCompactionConfig(cfg: HatoConfig): CompactionConfig {
  const clearCfg = resolveContextClearConfig(cfg);
  return {
    hotMessagesHighWatermark: cfg.context.hot_messages_high_watermark,
    hotMessagesKeepAfterCompact: cfg.context.hot_messages_keep_after_compact,
    minMessagesToCompact: cfg.context.min_messages_to_compact,
    preCompactAfterMinutes: cfg.context.pre_compact_after_minutes,
    idleCommitAfterMinutes: cfg.context.idle_commit_after_minutes,
    clearMode: clearCfg.clearMode,
    scheduledClearTime: clearCfg.scheduledClearTime,
    scheduledDeferMinutes: clearCfg.scheduledDeferMinutes,
    timezone: cfg.owner.timezone,
  };
}

export function buildFallbackArchiveSummary(
  msgs: ReadonlyArray<{ role: string; content: string }>,
): string {
  const snippets = msgs
    .filter((m) => (m.role === "user" || m.role === "assistant") && m.content.trim().length > 0)
    .slice(-4)
    .map((m) => {
      const speaker = m.role === "user" ? "用户" : "助手";
      const body = m.content.replace(/\s+/g, " ").trim().slice(0, 100);
      return `${speaker}: ${body}`;
    });
  return snippets.join(" | ").slice(0, 400);
}

export interface HotZoneCompactionDeps {
  getConfig: () => HatoConfig;
  repo: HatoRepository;
  actorLock: ActorLock;
  modelRegistry: ModelRegistry;
  memoryCurator: MemoryCurator;
  getPersonaRuntime: () => IPersonaRuntime;
  getTurnOrchestrator: () => TurnOrchestrator;
}

export interface HotZoneCompactionHandle {
  compactionManager: CompactionManager;
  archiveAndResetHotZone: ArchiveAndResetHotZoneFn;
}

/**
 * Sets up hot-zone compaction scheduling and the archive-and-reset context helper.
 */
export function createHotZoneCompaction(deps: HotZoneCompactionDeps): HotZoneCompactionHandle {
  const { repo, actorLock, modelRegistry, memoryCurator } = deps;

  let compactionManager!: CompactionManager;

  const archiveAndResetHotZone: ArchiveAndResetHotZoneFn = async (uid, options) => {
    if (options?.discardPendingInbound !== false) {
      deps.getTurnOrchestrator().discardPendingUser(uid);
    }
    const res = await actorLock.run(uid, async () => {
      compactionManager.resetUser(uid);
      let summaryOverride: string | undefined;
      if (options?.generateSummary) {
        const wm = repo.getWorkingMemory(uid);
        const hot = repo.getHotMessages(uid, wm.compactedUntilTs, wm.compactedUntilMsgId);
        if (!wm.summaryText.trim() && hot.length > 0) {
          try {
            const generated = await deps.getPersonaRuntime().summarizeCompactionBlock({
              canonicalUserId: uid,
              previousSummary: "",
              messagesToSummarize: hot,
            });
            summaryOverride = generated.trim() || buildFallbackArchiveSummary(hot);
          } catch (err) {
            logWarn("COMPACTION", `archive summary fallback for ${uid}: ${summarizeError(err)}`);
            summaryOverride = buildFallbackArchiveSummary(hot);
          }
        }
      }
      const resetRes = repo.resetWorkingContext(
        uid,
        undefined,
        summaryOverride ? { summaryOverride } : undefined,
      );
      deps.getPersonaRuntime().resetSession();
      return resetRes;
    });
    void memoryCurator.retainPending(uid).catch((err) => {
      logError("CURATOR", `post-reset background retain failed for ${uid}`, err);
    });
    return res;
  };

  compactionManager = new CompactionManager(
    () => buildCompactionConfig(deps.getConfig()),
    repo,
    actorLock,
    {
      summarizeBlock: (params) => deps.getPersonaRuntime().summarizeCompactionBlock(params),
      onCompactionCommitted: (canonicalUserId) => {
        void memoryCurator.retainPending(canonicalUserId).catch((err) => {
          logError("CURATOR", `post-compaction background retain failed for ${canonicalUserId}`, err);
        });
      },
      resolvePreCompactAfterMinutes: () => {
        const hatoConfig = deps.getConfig();
        if (isAgyPersonaActive(hatoConfig)) {
          return undefined;
        }
        try {
          const ttl = modelRegistry.resolveSlot("persona").cacheTtlMinutes;
          const configured = buildCompactionConfig(hatoConfig).preCompactAfterMinutes;
          if (Number.isFinite(ttl) && ttl > 0) {
            return Math.min(configured, Math.max(1, Math.floor(ttl * 0.85)));
          }
        } catch {
          // ignore if slot temporarily unavailable
        }
        return undefined;
      },
      clearHotZoneAndArchive: async (canonicalUserId) => {
        if (deps.getTurnOrchestrator().hasPendingInput(canonicalUserId)) {
          return false;
        }
        const res = await archiveAndResetHotZone(canonicalUserId, {
          discardPendingInbound: false,
          generateSummary: true,
        });
        return res.clearedHotMessages > 0 || res.hadSummary;
      },
      listActiveUserIds: () => repo.listWorkingMemoryUserIds(),
      hasActiveTickets: (canonicalUserId) => repo.listActiveTickets(canonicalUserId, 1).length > 0,
    },
  );

  return {
    compactionManager,
    archiveAndResetHotZone,
  };
}

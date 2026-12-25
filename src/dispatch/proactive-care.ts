import type { ActorLock } from "../bus/actor-bus.js";
import type { HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import type { ChannelAdapter, ChannelName, HomeChannelPlatform } from "../gateway/types.js";
import { isWithinQuietHours } from "../time/clock.js";
import { logWarn, summarizeError } from "../utils/logger.js";

export type ProactiveDeliveryOutcome = "sent" | "no_reply" | "no_outbound" | "failed";

/**
 * Resolve which IM channel & adapter should receive outbound delivery, strictly
 * honoring `gateway.qq.fallback_channel` (never forcing QQ -> TG fallback silently).
 */
export function resolveImOutboundTarget(params: {
  preferredChannel?: ChannelName | "last_active";
  hatoConfig: HatoConfig;
  lastActiveImChannel?: HomeChannelPlatform | null;
  lastActiveChannel?: ChannelName | null;
  tg: { adapter: ChannelAdapter | null; targetId: string | null };
  qq: { adapter: ChannelAdapter | null; targetId: string | null; online?: boolean };
}): { channel: "tg" | "qq"; adapter: ChannelAdapter; targetId: string } | null {
  const { preferredChannel, hatoConfig, lastActiveImChannel, lastActiveChannel, tg, qq } = params;
  const allowFallbackFromQq = hatoConfig.gateway.qq.fallback_channel === "tg";
  const resolvedLastActive = lastActiveChannel ?? lastActiveImChannel ?? undefined;

  let effectivePreferred: HomeChannelPlatform | undefined;
  if (preferredChannel === "app") {
    return null;
  } else if (preferredChannel === "tg" || preferredChannel === "qq") {
    effectivePreferred = preferredChannel;
  } else if (preferredChannel === "last_active") {
    if (resolvedLastActive === "app") return null;
    effectivePreferred = resolvedLastActive;
  } else {
    const configured = hatoConfig.owner.proactive_channel;
    if (configured === "app") {
      return null;
    } else if (configured === "tg" || configured === "qq") {
      effectivePreferred = configured;
    } else {
      if (resolvedLastActive === "app") return null;
      effectivePreferred = resolvedLastActive;
    }
  }

  if (effectivePreferred === "qq") {
    if (qq.adapter && qq.targetId && qq.online !== false) {
      return { channel: "qq", adapter: qq.adapter, targetId: qq.targetId };
    }
    if (allowFallbackFromQq && tg.adapter && tg.targetId) {
      logWarn("QQ", "QQ gateway unavailable, falling back outbound delivery to TG");
      return { channel: "tg", adapter: tg.adapter, targetId: tg.targetId };
    }
    if (qq.adapter && qq.targetId) {
      return { channel: "qq", adapter: qq.adapter, targetId: qq.targetId };
    }
    return null;
  }

  if (tg.adapter && tg.targetId) {
    return { channel: "tg", adapter: tg.adapter, targetId: tg.targetId };
  }
  if (qq.adapter && qq.targetId) {
    return { channel: "qq", adapter: qq.adapter, targetId: qq.targetId };
  }
  return null;
}

/**
 * Deliver proactive-care bubbles sequentially so if a later bubble fails on QQ and
 * `fallback_channel === "tg"`, only unsent bubbles fall back to TG without duplicating earlier ones.
 */
export async function deliverProactiveBubblesWithFallback(params: {
  bubbles: string[];
  outbound: { channel: "tg" | "qq"; adapter: ChannelAdapter; targetId: string };
  delayMsRange: [number, number];
  canFallbackToTg: boolean;
  tgAdapter: ChannelAdapter | null;
  tgTargetId: string | null;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<{ deliveredChannel: "tg" | "qq"; sentIds: string[] }> {
  let activeChannel = params.outbound.channel;
  let activeAdapter = params.outbound.adapter;
  let activeTargetId = params.outbound.targetId;
  let sentIds: string[] = [];

  const rawMin = params.delayMsRange[0] ?? 0;
  const rawMax = params.delayMsRange[1] ?? rawMin;
  const delayMin = Math.max(0, Math.min(rawMin, rawMax));
  const delayMax = Math.max(0, Math.max(rawMin, rawMax));
  const sleep =
    params.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let i = 0; i < params.bubbles.length; i++) {
    if (i > 0 && delayMax > 0) {
      const waitMs =
        delayMax > delayMin
          ? Math.floor(delayMin + Math.random() * (delayMax - delayMin + 1))
          : delayMin;
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    }

    const bubble = params.bubbles[i]!;
    try {
      const ids = await activeAdapter.sendBubbles(activeTargetId, [bubble], [0, 0]);
      if (Array.isArray(ids)) {
        sentIds.push(...ids);
      }
    } catch (err) {
      if (activeChannel === "qq" && params.canFallbackToTg && params.tgAdapter && params.tgTargetId) {
        logWarn(
          "QQ",
          `proactive send failed at bubble ${i + 1}/${params.bubbles.length}, falling back remaining bubbles to TG: ${summarizeError(err)}`,
        );
        activeChannel = "tg";
        activeAdapter = params.tgAdapter;
        activeTargetId = params.tgTargetId;
        sentIds = [];
        const fallbackIds = await activeAdapter.sendBubbles(activeTargetId, [bubble], [0, 0]);
        if (Array.isArray(fallbackIds)) {
          sentIds.push(...fallbackIds);
        }
      } else {
        throw err;
      }
    }
  }

  return { deliveredChannel: activeChannel, sentIds };
}

export interface ProactiveCareSchedulerDeps {
  getHatoConfig: () => HatoConfig;
  repo: HatoRepository;
  actorLock: ActorLock;
  deliverOpenLoop: (params: {
    canonicalUserId: string;
    notifyChannel: string;
    loopId: string;
    content: string;
  }) => Promise<ProactiveDeliveryOutcome>;
}

/**
 * Periodically polls due `open_loops` and triggers proactive care messages
 * while respecting quiet hours, post-chat deferrals, and unanswered streak limits.
 */
export class ProactiveCareScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private disposed = false;
  private activeTickPromise: Promise<void> | null = null;
  private readonly nonSentAttempts = new Map<string, number>();

  constructor(private readonly deps: ProactiveCareSchedulerDeps) {}

  start(intervalMs = 60_000): void {
    if (this.timer || this.disposed) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        logWarn("PROACTIVE", `tick failed: ${summarizeError(err)}`);
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeTickPromise) {
      await this.activeTickPromise.catch(() => undefined);
    }
  }

  async tick(nowMs = Date.now()): Promise<void> {
    if (this.running || this.disposed) return;
    this.running = true;
    const run = this.runTick(nowMs);
    this.activeTickPromise = run;
    try {
      await run;
    } finally {
      if (this.activeTickPromise === run) {
        this.activeTickPromise = null;
      }
      this.running = false;
    }
  }

  private scheduleNonSentBackoff(loopId: string, nowMs: number, snoozeDelayMs: number): void {
    const nextAttempts = (this.nonSentAttempts.get(loopId) ?? 0) + 1;
    if (nextAttempts >= 3) {
      this.nonSentAttempts.delete(loopId);
      this.deps.repo.updateOpenLoop(loopId, { status: "paused" });
      return;
    }
    this.nonSentAttempts.set(loopId, nextAttempts);
    this.deps.repo.updateOpenLoop(loopId, {
      dueAt: nowMs + snoozeDelayMs * 2 ** (nextAttempts - 1),
    });
  }

  private async runTick(nowMs: number): Promise<void> {
    const cfg = this.deps.getHatoConfig();
    const dueLoops = this.deps.repo.listDueOpenLoops(nowMs, 10);
    if (dueLoops.length === 0) return;

    const deferMs = Math.max(0, cfg.memory.open_loops.defer_after_chat_minutes) * 60_000;
    const maxStreak = Math.max(1, cfg.memory.open_loops.max_unanswered_streak);
    const retryDelayMs = Math.max(60, cfg.memory.open_loops.defer_after_chat_minutes * 12) * 60_000;
    const snoozeDelayMs = Math.max(30, cfg.memory.open_loops.defer_after_chat_minutes * 6) * 60_000;

    for (const loop of dueLoops) {
      if (this.disposed) break;
      try {
        const override = this.deps.repo.getActiveScheduleOverride(loop.canonicalUserId, nowMs);
        const tz = override?.tempTimezone || cfg.owner.timezone;

        if (isWithinQuietHours(nowMs, tz, cfg.owner.quiet_hours.start, cfg.owner.quiet_hours.end)) {
          continue;
        }

        const lastUserTs = this.deps.repo.getLastUserMessageTimestamp(loop.canonicalUserId);
        if (lastUserTs !== null && deferMs > 0 && nowMs - lastUserTs < deferMs) {
          continue;
        }

        if (loop.unansweredStreak >= maxStreak) {
          this.nonSentAttempts.delete(loop.id);
          this.deps.repo.updateOpenLoop(loop.id, { status: "paused" });
          continue;
        }

        await this.deps.actorLock.run(loop.canonicalUserId, async () => {
          if (this.disposed) return;
          const latest = this.deps.repo.getOpenLoop(loop.id);
          if (!latest || latest.status !== "pending" || latest.dueAt > nowMs) {
            return;
          }

          const freshLastUserTs = this.deps.repo.getLastUserMessageTimestamp(
            latest.canonicalUserId,
          );
          if (freshLastUserTs !== null && deferMs > 0 && Date.now() - freshLastUserTs < deferMs) {
            return;
          }

          const outcome = await this.deps.deliverOpenLoop({
            canonicalUserId: latest.canonicalUserId,
            notifyChannel: latest.notifyChannel,
            loopId: latest.id,
            content: latest.content,
          });

          if (outcome === "no_outbound") {
            return;
          }

          if (outcome === "no_reply") {
            if (latest.unansweredStreak > 0) {
              this.nonSentAttempts.delete(latest.id);
              this.deps.repo.updateOpenLoop(latest.id, { status: "paused" });
            } else {
              this.scheduleNonSentBackoff(latest.id, nowMs, snoozeDelayMs);
            }
            return;
          }

          if (outcome === "failed") {
            this.scheduleNonSentBackoff(latest.id, nowMs, snoozeDelayMs);
            return;
          }

          this.nonSentAttempts.delete(latest.id);
          const nextStreak = latest.unansweredStreak + 1;
          if (nextStreak >= maxStreak) {
            this.deps.repo.updateOpenLoop(latest.id, {
              status: "paused",
              unansweredStreak: nextStreak,
            });
          } else {
            this.deps.repo.updateOpenLoop(latest.id, {
              status: "pending",
              unansweredStreak: nextStreak,
              dueAt: nowMs + retryDelayMs,
            });
          }
        });
      } catch (err) {
        logWarn("PROACTIVE", `open_loop ${loop.id} delivery failed: ${summarizeError(err)}`);
        // Back off failed loop to prevent 60s retry storms while allowing other due loops to proceed.
        this.scheduleNonSentBackoff(loop.id, nowMs, snoozeDelayMs);
      }
    }
  }
}

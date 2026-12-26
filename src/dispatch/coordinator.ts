import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { EventBus } from "../bus/actor-bus.js";
import type { HatoConfig } from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { TicketActivitySink, WorkerExecutionDispatcher } from "../contracts/worker.js";
import type { HatoRepository } from "../db/repo.js";
import {
  buildTicketSummaryView,
  type ConfirmActionDetailedResult,
  type ConfirmActionOptions,
  type GenericConfirmAbortResult,
} from "../gateway/confirmation.js";
import {
  formatInboundBatchPlatformMsgId,
  prepareInboundReplyPersistence,
} from "../gateway/reply-context.js";
import type { ChannelName, InboundBatch } from "../gateway/types.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import { logError, logInfo, summarizeError } from "../utils/logger.js";
import {
  abortActiveForUserDetailed as runAbortActiveForUserDetailed,
  abortTicketDetailed as runAbortTicketDetailed,
  formatBulkStopMessage,
  handleConfirmActionDetailed as runConfirmActionDetailed,
  type BulkTicketAbortResult,
  type CoordinatorAbortDeps,
  type TicketAbortOutcome,
  type TicketAbortResult,
} from "./coordinator-abort.js";
import {
  applyNeedsInputDecision,
  applyScheduleOpDecision,
  buildDefaultMandate,
  buildMandateFromRouterDecision,
  handleWorkerOutcome as runHandleWorkerOutcome,
  parseDelegationPrefsFromResultJson,
  recordWorkerTrace as writeWorkerTrace,
  resolveExternalCliModelId,
  type RecordWorkerTraceParams,
} from "./coordinator-mandate.js";
import type { NeutralRouter } from "./router.js";
import {
  parseWorkerMandate,
  type RouterDecision,
  type WorkerMandate,
  type WorkerResult,
  type WorkerThinkingLevel,
} from "./schema.js";

export {
  formatBulkStopMessage,
  type BulkTicketAbortResult,
  type TicketAbortOutcome,
  type TicketAbortResult,
};

export interface TicketCoordinatorDeps {
  getHatoConfig: () => HatoConfig;
  repo: HatoRepository;
  router: NeutralRouter;
  dispatcher: WorkerExecutionDispatcher;
  activitySink?: TicketActivitySink;
  bus: EventBus;
  getModelRegistry?: () => ModelRegistry;
  proxyRouter?: ScopedProxyRouter;
  liveTraceTracker?: LiveTraceTracker;
  maxConcurrentTickets?: number;
  runDetached?: <T>(fn: () => T) => T;
  onAbortGenericConfirm?: (ticketId: string) => Promise<GenericConfirmAbortResult>;
}

const DEFAULT_MAX_CONCURRENT_TICKETS = 5;

/**
 * Coordinates fast `delegate()` queueing, asynchronous Neutral Router boundary setting,
 * Worker execution/resumption, `needs_input` reply classification, and confirmation callbacks.
 */
export class TicketCoordinator {
  private readonly pendingRuns = new Set<Promise<void>>();
  private readonly sharedWorkspaceLocks = new Map<string, Promise<void>>();
  private readonly waitingWorkspaceAbort = new Map<string, () => void>();
  private readonly maxConcurrentTickets: number;

  constructor(private readonly deps: TicketCoordinatorDeps) {
    this.maxConcurrentTickets = Math.max(1, deps.maxConcurrentTickets ?? DEFAULT_MAX_CONCURRENT_TICKETS);
  }

  /**
   * Mark tickets left in `routing`/`running` from a previous crashed/restarted process as failed.
   */
  recoverStaleTickets(): number {
    return this.deps.repo.failStaleInFlightTickets();
  }

  async abortAll(): Promise<void> {
    await this.deps.dispatcher.abortAll();
  }

  private emitTicketLiveMeta(ticketId: string): void {
    const row = this.deps.repo.getTicket(ticketId);
    if (!row) return;
    const mandate = parseWorkerMandate(row.mandateJson);
    this.deps.activitySink?.emitTicketUpdate(
      buildTicketSummaryView(row, mandate?.workspace_dir),
    );
  }

  private getAbortDeps(): CoordinatorAbortDeps {
    return {
      repo: this.deps.repo,
      dispatcher: this.deps.dispatcher,
      onAbortGenericConfirm: this.deps.onAbortGenericConfirm,
      emitTicketLiveMeta: (ticketId) => this.emitTicketLiveMeta(ticketId),
      abortWaitingWorkspace: (ticketId) => {
        this.waitingWorkspaceAbort.get(ticketId)?.();
      },
    };
  }

  async abortTicketDetailed(ticketId: string): Promise<TicketAbortResult> {
    return runAbortTicketDetailed(this.getAbortDeps(), ticketId);
  }

  async abortTicket(ticketId: string): Promise<string> {
    return (await this.abortTicketDetailed(ticketId)).message;
  }

  async abortActiveForUserDetailed(canonicalUserId: string): Promise<BulkTicketAbortResult> {
    return runAbortActiveForUserDetailed(this.getAbortDeps(), canonicalUserId);
  }

  async abortActiveForUser(
    canonicalUserId: string,
  ): Promise<Array<{ id: string; briefTitle: string }>> {
    return (await this.abortActiveForUserDetailed(canonicalUserId)).stopped;
  }

  enqueueDelegation(params: {
    canonicalUserId: string;
    originChannel: ChannelName;
    hint: string;
    urgency?: "normal" | "high";
    deliverFiles?: boolean;
    mcpServers?: string[];
    model?: string;
    thinkingLevel?: WorkerThinkingLevel;
  }): { ticketId: string; status: "routing" } {
    if (this.pendingRuns.size >= this.maxConcurrentTickets) {
      throw new Error(
        `当前后台并发任务已达上限 (${this.maxConcurrentTickets})，请等待已有任务完成后再派发。`,
      );
    }
    const cfg = this.deps.getHatoConfig();
    const ticketId = `t_${randomBytes(4).toString("hex")}`;
    const briefTitle = params.hint.trim().slice(0, 48) || "后台任务";

    this.deps.repo.createTicket({
      id: ticketId,
      canonicalUserId: params.canonicalUserId,
      status: "routing",
      backend: cfg.worker.default_backend,
      briefTitle,
      originChannel: params.originChannel,
      progressNote: "正在分析任务上下文与边界",
    });

    const detach = this.deps.runDetached ?? (<T>(fn: () => T) => fn());
    const job = detach(() =>
      this.processDelegation(ticketId, params).catch((err) => {
        logError("DISPATCH", `delegation ${ticketId} crashed`, err);
      }),
    );
    this.trackPending(job);

    return { ticketId, status: "routing" };
  }

  /**
   * Check whether an incoming user batch answers an active `needs_input` ticket.
   */
  async tryRouteInboundToTicket(
    batch: InboundBatch,
    options?: { signal?: AbortSignal; existingReplyMsgId?: string },
  ): Promise<{
    handledByTicket: boolean;
    ticketId?: string;
  }> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return { handledByTicket: false };
    }

    const waitingTickets = this.deps.repo.listTicketsByStatus(
      batch.canonicalUserId,
      "needs_input",
      20,
    );
    if (waitingTickets.length === 0) {
      return { handledByTicket: false };
    }

    const candidateSnapshots = new Map<
      string,
      { updatedAt: number; resultJson: string | null; contextToMsgId: string | null }
    >();
    const parsedQuestions = waitingTickets.map((t) => {
      candidateSnapshots.set(t.id, {
        updatedAt: t.updatedAt,
        resultJson: t.resultJson ?? null,
        contextToMsgId: t.contextToMsgId ?? null,
      });
      let question: string | undefined;
      if (t.resultJson) {
        try {
          const parsed = JSON.parse(t.resultJson) as { question?: string };
          question = parsed.question;
        } catch {
          question = undefined;
        }
      }
      return { id: t.id, briefTitle: t.briefTitle, question };
    });

    if (signal?.aborted) {
      return { handledByTicket: false };
    }

    const classifyPromise = this.deps.router.classifyNeedsInputReply({
      canonicalUserId: batch.canonicalUserId,
      latestUserText: batch.combinedText,
      needsInputTickets: parsedQuestions,
      signal,
    });
    let decision: Awaited<typeof classifyPromise> | null;
    if (signal) {
      classifyPromise.catch(() => undefined);
      let onAbort: (() => void) | undefined;
      decision = await Promise.race([
        classifyPromise,
        new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]).finally(() => {
        if (onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      });
    } else {
      decision = await classifyPromise;
    }

    if (!decision || signal?.aborted) {
      return { handledByTicket: false };
    }

    if (decision.route !== "reply_ticket" || !decision.ticket_id) {
      return { handledByTicket: false };
    }

    const snapshot = candidateSnapshots.get(decision.ticket_id);
    if (!snapshot) {
      return { handledByTicket: false };
    }

    const replyPlan = prepareInboundReplyPersistence(this.deps.repo, {
      canonicalUserId: batch.canonicalUserId,
      channel: batch.originChannel,
      content: batch.combinedText,
      replyToPlatformMsgId: batch.replyToPlatformMsgId,
      replyToText: batch.replyToText,
    });

    const claimed = this.deps.repo.claimNeedsInputTicket({
      ticketId: decision.ticket_id,
      canonicalUserId: batch.canonicalUserId,
      expectedUpdatedAt: snapshot.updatedAt,
      expectedResultJson: snapshot.resultJson,
      expectedContextToMsgId: snapshot.contextToMsgId,
      ...(options?.existingReplyMsgId ? { existingReplyMsgId: options.existingReplyMsgId } : {}),
      replyMessage: {
        channel: batch.originChannel,
        platformMsgId: formatInboundBatchPlatformMsgId(batch),
        replyToId: replyPlan.replyToId,
        content: replyPlan.content,
        attachments: batch.attachments,
        createdAt: batch.lastTimestampMs,
      },
    });
    if (!claimed) {
      return { handledByTicket: false };
    }

    const target = claimed.ticket;
    const cfg = this.deps.getHatoConfig();
    const replyText = decision.objective_reply?.trim() || batch.combinedText;

    if (!target.mandateJson) {
      const prevPrefs = parseDelegationPrefsFromResultJson(claimed.previousResultJson);
      const detach = this.deps.runDetached ?? (<T>(fn: () => T) => fn());
      const job = detach(() =>
        this.processDelegation(target.id, {
          canonicalUserId: target.canonicalUserId,
          originChannel: target.originChannel as ChannelName,
          hint: `${target.briefTitle}\n用户补充：${replyText}`,
          deliverFiles: prevPrefs.deliverFiles,
          ...(prevPrefs.model ? { model: prevPrefs.model } : {}),
          ...(prevPrefs.thinkingLevel ? { thinkingLevel: prevPrefs.thinkingLevel } : {}),
        }).catch((err) => {
          logError("DISPATCH", `re-route ${target.id} failed`, err);
        }),
      );
      this.trackPending(job);
      return { handledByTicket: true, ticketId: target.id };
    }

    const mandate =
      parseWorkerMandate(target.mandateJson) ??
      buildDefaultMandate(cfg, target.id);

    const detach = this.deps.runDetached ?? (<T>(fn: () => T) => fn());
    const job = detach(() =>
      this.runTicketResume(
        {
          ticketId: target.id,
          canonicalUserId: target.canonicalUserId,
          backend: target.backend as WorkerMandate extends never ? never : any,
          briefTitle: target.briefTitle,
          contextId: target.contextId || `ctx_${target.id}`,
          externalSessionId: target.externalSessionId,
        },
        mandate,
        target.originChannel as ChannelName,
        replyText,
      ).catch((err) => {
        logError("DISPATCH", `resume ${target.id} failed`, err);
      }),
    );
    this.trackPending(job);

    return { handledByTicket: true, ticketId: target.id };
  }

  async handleConfirmActionDetailed(
    ticketId: string,
    approved: boolean,
    tokenOrOptions?: string | ConfirmActionOptions,
  ): Promise<ConfirmActionDetailedResult> {
    return runConfirmActionDetailed(
      {
        repo: this.deps.repo,
        getHatoConfig: this.deps.getHatoConfig,
        runDetached: this.deps.runDetached,
        emitTicketLiveMeta: (id) => this.emitTicketLiveMeta(id),
        trackPending: (p) => this.trackPending(p),
        runTicketResume: (ctx, mandate, originChannel, userReply, isConfirmed) =>
          this.runTicketResume(ctx, mandate, originChannel, userReply, isConfirmed),
      },
      ticketId,
      approved,
      tokenOrOptions,
    );
  }

  async handleConfirmAction(
    ticketId: string,
    approved: boolean,
    tokenOrOptions?: string | ConfirmActionOptions,
  ): Promise<string> {
    return (await this.handleConfirmActionDetailed(ticketId, approved, tokenOrOptions)).message;
  }

  async waitForIdle(): Promise<void> {
    while (this.pendingRuns.size > 0) {
      await Promise.all([...this.pendingRuns]);
    }
  }

  private trackPending(p: Promise<void>): void {
    this.pendingRuns.add(p);
    void p.finally(() => {
      this.pendingRuns.delete(p);
    });
  }

  private async processDelegation(
    ticketId: string,
    params: {
      canonicalUserId: string;
      originChannel: ChannelName;
      hint: string;
      urgency?: "normal" | "high";
      deliverFiles?: boolean;
      mcpServers?: string[];
      model?: string;
      thinkingLevel?: WorkerThinkingLevel;
    },
  ): Promise<void> {
    const decision = await this.deps.router.routeDelegation({
      canonicalUserId: params.canonicalUserId,
      hint: params.hint,
      urgency: params.urgency,
      mcpServers: params.mcpServers,
      model: params.model,
      thinkingLevel: params.thinkingLevel,
    });

    const latest = this.deps.repo.getTicket(ticketId);
    if (!latest || latest.status === "cancelled") {
      return;
    }

    await this.applyRouterDecision(
      ticketId,
      params.canonicalUserId,
      params.originChannel,
      decision,
      {
        deliverFiles: params.deliverFiles,
        model: params.model,
        thinkingLevel: params.thinkingLevel,
      },
    );
  }

  private async applyRouterDecision(
    ticketId: string,
    canonicalUserId: string,
    originChannel: ChannelName,
    decision: RouterDecision,
    delegationPrefs?: {
      deliverFiles?: boolean;
      model?: string;
      thinkingLevel?: WorkerThinkingLevel;
    },
  ): Promise<void> {
    const preCheck = this.deps.repo.getTicket(ticketId);
    if (!preCheck || preCheck.status === "cancelled") {
      return;
    }

    if (decision.decision === "schedule_op") {
      await applyScheduleOpDecision(
        {
          repo: this.deps.repo,
          bus: this.deps.bus,
          getHatoConfig: this.deps.getHatoConfig,
        },
        ticketId,
        canonicalUserId,
        originChannel,
        decision,
      );
      return;
    }

    if (decision.decision === "needs_input") {
      await applyNeedsInputDecision(
        {
          repo: this.deps.repo,
          bus: this.deps.bus,
        },
        ticketId,
        canonicalUserId,
        originChannel,
        decision,
        delegationPrefs,
      );
      return;
    }

    const cfg = this.deps.getHatoConfig();
    const contextId = `ctx_${ticketId}`;
    const mandate = buildMandateFromRouterDecision(cfg, ticketId, decision);
    if (delegationPrefs?.deliverFiles) {
      mandate.deliver_files = true;
    }

    const dispatched = this.deps.repo.transitionTicketStatus(ticketId, {
      fromStatuses: ["routing"],
      toStatus: "running",
      patch: {
        backend: decision.backend,
        briefTitle: decision.brief_title,
        contextId,
        contextFromMsgId: decision.context_range.from_msg_id,
        contextToMsgId: decision.context_range.to_msg_id,
        progressNote: `已派发给 ${decision.backend} 执行`,
        mandateJson: JSON.stringify(mandate),
        workspaceExpiresAt: Date.now() + cfg.worker.workspace_ttl_days * 24 * 60 * 60 * 1000,
      },
    });
    if (!dispatched) {
      return;
    }
    this.emitTicketLiveMeta(ticketId);

    logInfo(
      "DISPATCH",
      `ticket=${ticketId} backend=${decision.backend}${mandate.model ? ` model=${mandate.model}` : ""}${mandate.thinking_level ? ` thinking=${mandate.thinking_level}` : ""} ctx=${contextId}`,
    );

    const outcome = await this.runTicketExecutionUnderWorkspaceLock({
      ticketId,
      canonicalUserId,
      backend: decision.backend,
      briefTitle: decision.brief_title,
      mandate,
      initialProgressNote: `已派发给 ${decision.backend} 执行`,
      failurePrefix: "后台执行异常",
      contextRange: decision.context_range,
      execute: (callbacks) =>
        this.deps.dispatcher.execute(
          {
            ticketId,
            canonicalUserId,
            backend: decision.backend,
            briefTitle: decision.brief_title,
            contextId,
            externalSessionId: null,
          },
          mandate,
          callbacks,
        ),
    });

    if (!outcome.executed) {
      return;
    }

    await this.handleWorkerOutcome(
      ticketId,
      canonicalUserId,
      originChannel,
      decision.brief_title,
      outcome.result,
    );
  }

  private async runTicketResume(
    ticket: Parameters<WorkerExecutionDispatcher["resume"]>[0],
    mandate: WorkerMandate,
    originChannel: ChannelName,
    userReply: string,
    approvedConfirm = false,
  ): Promise<void> {
    this.emitTicketLiveMeta(ticket.ticketId);
    const outcome = await this.runTicketExecutionUnderWorkspaceLock({
      ticketId: ticket.ticketId,
      canonicalUserId: ticket.canonicalUserId,
      backend: ticket.backend,
      briefTitle: ticket.briefTitle,
      mandate,
      initialProgressNote: "正在续跑后台任务",
      failurePrefix: "工单续跑失败",
      userReply,
      execute: (callbacks) => {
        let approvedConfirmKey: string | undefined;
        if (approvedConfirm) {
          const row = this.deps.repo.getTicket(ticket.ticketId);
          if (row?.resultJson) {
            try {
              const parsed = JSON.parse(row.resultJson) as { confirm_key?: unknown };
              if (typeof parsed.confirm_key === "string" && parsed.confirm_key.trim()) {
                approvedConfirmKey = parsed.confirm_key.trim();
              }
            } catch {
              // ignore malformed stored resultJson
            }
          }
        }
        return this.deps.dispatcher.resume(ticket, mandate, userReply, {
          ...(approvedConfirm
            ? {
                approvedConfirm: true,
                ...(approvedConfirmKey ? { approvedConfirmKey } : {}),
              }
            : {}),
          ...callbacks,
        });
      },
    });

    if (!outcome.executed) {
      return;
    }

    await this.handleWorkerOutcome(
      ticket.ticketId,
      ticket.canonicalUserId,
      originChannel,
      ticket.briefTitle,
      outcome.result,
    );
  }

  private async runTicketExecutionUnderWorkspaceLock(params: {
    ticketId: string;
    canonicalUserId: string;
    backend: string;
    briefTitle: string;
    mandate: WorkerMandate;
    initialProgressNote: string;
    failurePrefix: string;
    contextRange?: { from_msg_id: string; to_msg_id: string };
    userReply?: string;
    execute: (callbacks: {
      onSessionId: (sid: string) => void;
      onProgress: (note: string) => void;
    }) => Promise<WorkerResult>;
  }): Promise<{ executed: true; result: WorkerResult } | { executed: false }> {
    const cfg = this.deps.getHatoConfig();
    return this.withSharedWorkspaceLock(
      params.ticketId,
      params.mandate,
      async (waited) => {
        if (waited) {
          this.deps.repo.updateTicketIfStatus(params.ticketId, ["running"], {
            progressNote: params.initialProgressNote,
          });
          this.emitTicketLiveMeta(params.ticketId);
        }

        const extLiveTraceId =
          params.backend !== "builtin-pi" ? `live_worker_${params.ticketId}` : null;
        if (extLiveTraceId) {
          this.deps.liveTraceTracker?.start({
            id: extLiveTraceId,
            canonicalUserId: params.canonicalUserId,
            slot: "worker",
            provider: params.backend,
            modelId: resolveExternalCliModelId(cfg, params.backend, params.mandate),
            api: "worker-cli",
            userPreview: `[工单 ${params.ticketId}] ${params.briefTitle}`,
            startedAt: Date.now(),
            progressNote: params.initialProgressNote,
          });
        }

        let result: WorkerResult;
        const workerStartPerf = performance.now();
        try {
          result = await params.execute({
            onSessionId: (sid) => {
              this.deps.repo.updateTicketIfStatus(params.ticketId, ["running"], {
                externalSessionId: sid,
              });
            },
            onProgress: (note) => {
              if (
                !this.deps.repo.updateTicketIfStatus(params.ticketId, ["running"], {
                  progressNote: note,
                })
              ) {
                return;
              }
              this.emitTicketLiveMeta(params.ticketId);
              if (extLiveTraceId) {
                this.deps.liveTraceTracker?.update(extLiveTraceId, { progressNote: note });
              }
            },
          });
        } catch (err) {
          result = {
            ticket_id: params.ticketId,
            status: "failed",
            narration_hint: `${params.failurePrefix}：${summarizeError(err)}`,
            verbatim_blocks: [],
            artifacts: [],
            required_secrets: [],
            caveats: [summarizeError(err)],
          };
        } finally {
          if (extLiveTraceId) {
            this.deps.liveTraceTracker?.finish(extLiveTraceId);
          }
        }

        this.recordWorkerTrace({
          ticketId: params.ticketId,
          canonicalUserId: params.canonicalUserId,
          backend: params.backend,
          briefTitle: params.briefTitle,
          mandate: params.mandate,
          ...(params.contextRange ? { contextRange: params.contextRange } : {}),
          ...(params.userReply !== undefined ? { userReply: params.userReply } : {}),
          result,
          latencyMs: Math.max(1, Math.round(performance.now() - workerStartPerf)),
        });

        return result;
      },
    );
  }

  private async withSharedWorkspaceLock(
    ticketId: string,
    mandate: WorkerMandate,
    fn: (waited: boolean) => Promise<WorkerResult>,
  ): Promise<{ executed: true; result: WorkerResult } | { executed: false }> {
    const isSharedWorkspace =
      mandate.workspace_mode === "host_repo" || mandate.execution_mode === "vm_unrestricted";
    if (!isSharedWorkspace) {
      if (this.deps.repo.getTicket(ticketId)?.status === "cancelled") {
        return { executed: false };
      }
      return { executed: true, result: await fn(false) };
    }

    const lockKey = resolve(mandate.workspace_dir);
    const prev = this.sharedWorkspaceLocks.get(lockKey);
    let releaseMine!: () => void;
    const mineDone = new Promise<void>((r) => {
      releaseMine = r;
    });
    const tail = prev ? prev.then(() => mineDone, () => mineDone) : mineDone;
    this.sharedWorkspaceLocks.set(lockKey, tail);

    let waited = false;
    try {
      if (prev) {
        waited = true;
        if (
          this.deps.repo.updateTicketIfStatus(ticketId, ["running"], {
            progressNote: "等待同工作区前序任务完成",
          })
        ) {
          this.emitTicketLiveMeta(ticketId);
        }
        const abortPromise = new Promise<void>((resolveAbort) => {
          this.waitingWorkspaceAbort.set(ticketId, resolveAbort);
        });
        await Promise.race([prev, abortPromise]);
        this.waitingWorkspaceAbort.delete(ticketId);
      }

      if (this.deps.repo.getTicket(ticketId)?.status === "cancelled") {
        return { executed: false };
      }

      return { executed: true, result: await fn(waited) };
    } finally {
      this.waitingWorkspaceAbort.delete(ticketId);
      releaseMine();
      if (this.sharedWorkspaceLocks.get(lockKey) === tail) {
        this.sharedWorkspaceLocks.delete(lockKey);
      }
    }
  }

  private recordWorkerTrace(params: RecordWorkerTraceParams): void {
    writeWorkerTrace(this.deps.repo, this.deps.getHatoConfig(), params);
  }

  private async handleWorkerOutcome(
    ticketId: string,
    canonicalUserId: string,
    originChannel: ChannelName,
    briefTitle: string,
    result: WorkerResult,
  ): Promise<void> {
    await runHandleWorkerOutcome(
      {
        repo: this.deps.repo,
        bus: this.deps.bus,
        emitTicketLiveMeta: (id) => this.emitTicketLiveMeta(id),
      },
      ticketId,
      canonicalUserId,
      originChannel,
      briefTitle,
      result,
    );
  }
}

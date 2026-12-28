import type { HatoConfig } from "../config/app.js";
import type { WorkerBackend, WorkerExecutionDispatcher } from "../contracts/worker.js";
import {
  ACTIVE_TICKET_STATUSES,
  type ActiveTicketsCursor,
  type HatoRepository,
} from "../db/repo.js";
import {
  EXPIRED_CONFIRM_MESSAGE,
  resolveConfirmActionOptions,
  resolveFailedConfirmTransition,
  validateConfirmToken,
  type ConfirmActionDetailedResult,
  type ConfirmActionOptions,
  type GenericConfirmAbortResult,
} from "../gateway/confirmation.js";
import type { ChannelName } from "../gateway/types.js";
import { logError } from "../utils/logger.js";
import { buildDefaultMandate } from "./coordinator-mandate.js";
import { parseWorkerMandate, type WorkerMandate } from "./schema.js";

export type TicketAbortOutcome =
  | "stopped"
  | "process_exit_unconfirmed"
  | "non_cancellable"
  | "already_finished"
  | "not_found";

export interface TicketAbortResult {
  ticketId: string;
  outcome: TicketAbortOutcome;
  message: string;
}

export interface BulkTicketAbortResult {
  stopped: Array<{ id: string; briefTitle: string }>;
  nonCancellable: Array<{ id: string; briefTitle: string; message: string }>;
  exitUnconfirmed?: Array<{ id: string; briefTitle: string; message: string }>;
}

export function formatBulkStopMessage(
  stopped: ReadonlyArray<{ id: string; briefTitle: string }>,
  nonCancellable: ReadonlyArray<{ id: string; briefTitle: string }>,
  exitUnconfirmed: ReadonlyArray<{ id: string; briefTitle: string }> = [],
): string {
  if (stopped.length === 0 && nonCancellable.length === 0) {
    return "当前没有运行中的后台任务。";
  }
  const parts: string[] = [];
  if (stopped.length > 0) {
    parts.push(
      `已停止 ${stopped.length} 个后台任务：${stopped.map((t) => `${t.id} (${t.briefTitle})`).join("、")}`,
    );
  }
  if (exitUnconfirmed.length > 0) {
    const label = exitUnconfirmed.map((t) => `${t.id} (${t.briefTitle})`).join("、");
    parts.push(`其中 ${exitUnconfirmed.length} 个任务后台进程退出尚未确认（${label}），请留意残留进程`);
  }
  if (nonCancellable.length > 0) {
    const label = nonCancellable.map((t) => `${t.id} (${t.briefTitle})`).join("、");
    parts.push(
      stopped.length > 0
        ? `另有 ${nonCancellable.length} 个任务已进入不可取消的确认执行阶段（${label}），请等待其完成`
        : `未停止任何任务：${nonCancellable.length} 个任务已进入不可取消的确认执行阶段（${label}），请等待其完成`,
    );
  }
  return parts.length === 1 && stopped.length > 0 ? parts[0]! : `${parts.join("；")}。`;
}

export interface CoordinatorAbortDeps {
  repo: HatoRepository;
  dispatcher: WorkerExecutionDispatcher;
  onAbortGenericConfirm?: (ticketId: string) => Promise<GenericConfirmAbortResult>;
  emitTicketLiveMeta: (ticketId: string) => void;
  abortWaitingWorkspace: (ticketId: string) => void;
}

export async function abortTicketDetailed(
  deps: CoordinatorAbortDeps,
  ticketId: string,
): Promise<TicketAbortResult> {
  if (deps.onAbortGenericConfirm) {
    const genericResult = await deps.onAbortGenericConfirm(ticketId);
    if (genericResult.handled) {
      deps.emitTicketLiveMeta(ticketId);
      const outcome: TicketAbortOutcome = genericResult.cancelled
        ? "stopped"
        : genericResult.reason === "non_cancellable"
          ? "non_cancellable"
          : "already_finished";
      return {
        ticketId,
        outcome,
        message: genericResult.message,
      };
    }
  }
  const cancelled = deps.repo.transitionTicketStatus(ticketId, {
    fromStatuses: ACTIVE_TICKET_STATUSES,
    toStatus: "cancelled",
    patch: {
      progressNote: "已手动中止任务",
    },
  });
  if (!cancelled) {
    const row = deps.repo.getTicket(ticketId);
    if (!row) {
      return {
        ticketId,
        outcome: "not_found",
        message: `未找到工单 ${ticketId}`,
      };
    }
    return {
      ticketId,
      outcome: "already_finished",
      message: `工单 ${ticketId} 已结束（${row.status}）。`,
    };
  }
  deps.emitTicketLiveMeta(ticketId);
  deps.abortWaitingWorkspace(ticketId);
  let processExitUnconfirmed = false;
  try {
    const abortRes = await deps.dispatcher.abort(ticketId);
    if (abortRes && abortRes.processExitUnconfirmed === true) {
      processExitUnconfirmed = true;
    }
  } catch (err) {
    logError("DISPATCH", `abort backend cleanup failed for ${ticketId}`, err);
    processExitUnconfirmed = true;
  }
  if (processExitUnconfirmed) {
    return {
      ticketId,
      outcome: "process_exit_unconfirmed",
      message: `已中止工单 ${ticketId}，但后台进程退出尚未确认，请留意残留进程。`,
    };
  }
  return {
    ticketId,
    outcome: "stopped",
    message: `已中止工单 ${ticketId}`,
  };
}

export async function abortActiveForUserDetailed(
  deps: CoordinatorAbortDeps,
  canonicalUserId: string,
): Promise<BulkTicketAbortResult> {
  const snapshot: Array<{ id: string; briefTitle: string }> = [];
  const seenIds = new Set<string>();

  if (typeof deps.repo.listAllActiveTickets === "function") {
    for (const row of deps.repo.listAllActiveTickets(canonicalUserId)) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      snapshot.push({ id: row.id, briefTitle: row.briefTitle });
    }
  } else {
    const pageSize = 50;
    let cursor: ActiveTicketsCursor | undefined;
    while (true) {
      const page = deps.repo.listActiveTickets(canonicalUserId, pageSize, cursor);
      if (page.length === 0) break;
      for (const row of page) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
        snapshot.push({ id: row.id, briefTitle: row.briefTitle });
      }
      if (page.length < pageSize) break;
      const last = page[page.length - 1]!;
      cursor = { updatedAt: last.updatedAt, id: last.id };
    }
  }

  const stopped: Array<{ id: string; briefTitle: string }> = [];
  const nonCancellable: Array<{ id: string; briefTitle: string; message: string }> = [];
  const exitUnconfirmed: Array<{ id: string; briefTitle: string; message: string }> = [];

  for (const row of snapshot) {
    const res = await abortTicketDetailed(deps, row.id);
    if (res.outcome === "stopped") {
      stopped.push({ id: row.id, briefTitle: row.briefTitle });
    } else if (res.outcome === "process_exit_unconfirmed") {
      stopped.push({ id: row.id, briefTitle: row.briefTitle });
      exitUnconfirmed.push({
        id: row.id,
        briefTitle: row.briefTitle,
        message: res.message,
      });
    } else if (res.outcome === "non_cancellable") {
      nonCancellable.push({
        id: row.id,
        briefTitle: row.briefTitle,
        message: res.message,
      });
    }
  }

  return { stopped, nonCancellable, exitUnconfirmed };
}

export interface CoordinatorConfirmDeps {
  repo: HatoRepository;
  getHatoConfig: () => HatoConfig;
  runDetached?: <T>(fn: () => T) => T;
  emitTicketLiveMeta: (ticketId: string) => void;
  trackPending: (p: Promise<void>) => void;
  runTicketResume: (
    ctx: {
      ticketId: string;
      canonicalUserId: string;
      backend: WorkerBackend;
      briefTitle: string;
      contextId: string;
      externalSessionId: string | null;
    },
    mandate: WorkerMandate,
    originChannel: ChannelName,
    userReply: string,
    isConfirmed: boolean,
  ) => Promise<void>;
}

export async function handleConfirmActionDetailed(
  deps: CoordinatorConfirmDeps,
  ticketId: string,
  approved: boolean,
  tokenOrOptions?: string | ConfirmActionOptions,
): Promise<ConfirmActionDetailedResult> {
  const options = resolveConfirmActionOptions(tokenOrOptions);
  const current = deps.repo.getTicket(ticketId);
  if (!current) {
    return {
      outcome: "not_found",
      message: `未找到工单 ${ticketId}`,
    };
  }
  if (current.status !== "awaiting_confirm") {
    return {
      outcome: "already_finished",
      message: `工单 ${ticketId} 当前状态为 ${current.status}，无需确认。`,
    };
  }
  if (!validateConfirmToken(current.resultJson, options)) {
    return {
      outcome: "expired",
      message: EXPIRED_CONFIRM_MESSAGE,
    };
  }

  if (!approved) {
    const cancelled = deps.repo.transitionTicketStatus(ticketId, {
      fromStatuses: ["awaiting_confirm"],
      toStatus: "cancelled",
      expectedResultJson: current.resultJson ?? null,
      patch: {
        progressNote: "用户已取消执行",
      },
    });
    if (!cancelled) {
      return resolveFailedConfirmTransition(deps.repo, ticketId);
    }
    deps.emitTicketLiveMeta(ticketId);
    return {
      outcome: "cancelled",
      message: `已取消工单 ${ticketId}`,
    };
  }

  const claimed = deps.repo.transitionTicketStatus(ticketId, {
    fromStatuses: ["awaiting_confirm"],
    toStatus: "running",
    expectedResultJson: current.resultJson ?? null,
    patch: {
      progressNote: "用户已确认，恢复执行",
    },
  });
  if (!claimed) {
    return resolveFailedConfirmTransition(deps.repo, ticketId);
  }

  const cfg = deps.getHatoConfig();
  const mandate =
    parseWorkerMandate(claimed.mandateJson) ?? buildDefaultMandate(cfg, claimed.id);

  const detach = deps.runDetached ?? (<T>(fn: () => T) => fn());
  const job = detach(() =>
    deps
      .runTicketResume(
        {
          ticketId: claimed.id,
          canonicalUserId: claimed.canonicalUserId,
          backend: claimed.backend as WorkerBackend,
          briefTitle: claimed.briefTitle,
          contextId: claimed.contextId || `ctx_${claimed.id}`,
          externalSessionId: claimed.externalSessionId,
        },
        mandate,
        claimed.originChannel as ChannelName,
        "用户已确认批准该高危操作，请继续完成任务。",
        true,
      )
      .catch((err) => {
        logError("DISPATCH", `confirmed resume ${ticketId} failed`, err);
      }),
  );
  deps.trackPending(job);

  return {
    outcome: "approved",
    message: `已确认执行工单 ${ticketId}`,
  };
}

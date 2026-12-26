import type {
  AppConfirmCard,
  AppConfirmRespondResponse,
  AppTaskCard,
} from "@hato/protocol";
import type { AppEventHub } from "../app-sync/event-hub.js";
import { toAppConfirmCard, toAppTaskCard } from "../app-sync/mappers.js";
import type { HatoRepository } from "../db/repo.js";
import type { ConfirmActionDetailedResult } from "../gateway/confirmation.js";
import type { AppBusinessDeps } from "./app-business-routes.js";

export function buildActiveTasksSnapshot(
  repo: HatoRepository,
  canonicalUserId: string,
): { activeTasks: AppTaskCard[]; pendingConfirmations: AppConfirmCard[] } {
  const rows = repo.listAllActiveTickets(canonicalUserId);
  const activeTasks: AppTaskCard[] = [];
  const pendingConfirmations: AppConfirmCard[] = [];
  for (const row of rows) {
    activeTasks.push(toAppTaskCard(row));
    if (row.status === "awaiting_confirm") {
      const card = toAppConfirmCard(row);
      if (card) pendingConfirmations.push(card);
    }
  }
  return { activeTasks, pendingConfirmations };
}

export function mapConfirmOutcome(
  raw: ConfirmActionDetailedResult["outcome"],
): AppConfirmRespondResponse["outcome"] {
  if (raw === "approved") return "approved";
  if (raw === "cancelled") return "cancelled";
  if (raw === "expired") return "expired";
  return "failed";
}

/**
 * Shared SSOT confirmation handler invoked by both REST (`POST /confirmations/:id/respond`)
 * and WebSocket (`confirm.respond`).
 */
export async function executeConfirmRespond(params: {
  business: AppBusinessDeps;
  eventHub: AppEventHub;
  canonicalUserId: string;
  ticketId: string;
  approved: boolean;
  confirmToken: string;
}): Promise<{ ok: boolean; outcome: AppConfirmRespondResponse["outcome"]; message: string }> {
  const ticket = params.business.repo.getTicket(params.ticketId);
  if (!ticket || ticket.canonicalUserId !== params.canonicalUserId) {
    return { ok: false, outcome: "failed", message: "Ticket not found" };
  }
  const handler = params.business.onConfirmActionDetailed;
  if (!handler) {
    return { ok: false, outcome: "failed", message: "Confirmation handler not configured" };
  }
  const result = await handler(params.ticketId, params.approved, params.confirmToken, {
    requireConfirmToken: true,
  });
  const outcome = mapConfirmOutcome(result.outcome);
  // Real ticket status transitions (approved/cancelled/expired) are projected by
  // AppOmnichannelProjector; never emit confirm.resolved on invalid token / failed checks.
  return {
    ok: outcome === "approved" || outcome === "cancelled",
    outcome,
    message: result.message,
  };
}

/**
 * Shared SSOT task abort handler invoked by both REST (`POST /tasks/:id/abort`)
 * and WebSocket (`task.abort`).
 */
export async function executeTaskAbort(params: {
  business: AppBusinessDeps;
  eventHub: AppEventHub;
  canonicalUserId: string;
  ticketId: string;
}): Promise<{ ok: boolean; outcome?: string; message: string }> {
  const ticket = params.business.repo.getTicket(params.ticketId);
  if (!ticket || ticket.canonicalUserId !== params.canonicalUserId) {
    return { ok: false, outcome: "not_found", message: "Ticket not found" };
  }
  const handler = params.business.stopTicket;
  if (!handler) {
    return { ok: false, message: "Ticket stop handler not configured" };
  }
  const result = await handler(params.canonicalUserId, params.ticketId);
  return {
    ok: result.outcome !== "not_found" && result.outcome !== "non_cancellable",
    outcome: result.outcome,
    message: result.message,
  };
}

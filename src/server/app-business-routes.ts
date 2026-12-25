import type {
  AppActiveTasksResponse,
  AppChannel,
  AppConfirmRespondRequest,
  AppProfileResponse,
  AppSendMessageRequest,
  AppSendMessageResponse,
  AppTimelineResponse,
} from "@hato/protocol";
import type { ActorLock } from "../bus/actor-bus.js";
import type { HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import type { TicketAbortOutcome, TicketCoordinator } from "../dispatch/coordinator.js";
import type { ConfirmActionDetailedResult } from "../gateway/confirmation.js";
import type { CompactionManager } from "../memory/compaction.js";
import type { NotebookService } from "../notebook/service.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import type { StickerService } from "../stickers/service.js";
import { summarizeError } from "../utils/logger.js";
import type { AppEventHub } from "../app-sync/event-hub.js";
import { toAppMessage } from "../app-sync/mappers.js";
import {
  buildActiveTasksSnapshot,
  executeConfirmRespond,
  executeTaskAbort,
} from "./app-actions.js";
import { handleAppContentRoute } from "./app-content-routes.js";
import { AppApiError, appError, appJson, readAppJsonBody } from "./app-http-utils.js";
import { handleAppMediaDownload, handleAppMediaUpload } from "./app-media-routes.js";
import type { VerifiedSession } from "./app-session-store.js";
import type { AppTurnRunner } from "./app-turn-runner.js";

export { buildActiveTasksSnapshot };

export interface AppBusinessDeps {
  getConfig: () => HatoConfig;
  repo: HatoRepository;
  actorLock: ActorLock;
  getPersonaRuntime: () => IPersonaRuntime;
  compactionManager?: CompactionManager;
  getTicketCoordinator?: () => TicketCoordinator;
  getStickerService?: () => StickerService | null;
  getNotebookService?: () => NotebookService | null;
  onConfirmActionDetailed?: (
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
    options?: { requireConfirmToken?: boolean },
  ) => Promise<ConfirmActionDetailedResult>;
  stopTicket?: (
    canonicalUserId: string,
    ticketId: string,
  ) => Promise<{
    outcome?: TicketAbortOutcome;
    message: string;
  }>;
  tryHandleConfirmText?: (
    canonicalUserId: string,
    text: string,
  ) => Promise<{ handled: boolean; reply?: string }>;
  dataDir?: string;
}

export interface AppBusinessRouteContext {
  req: Request;
  url: URL;
  pathname: string;
  cors: Record<string, string>;
  business: AppBusinessDeps;
  eventHub: AppEventHub;
  turnRunner: AppTurnRunner;
  companionName: string;
  avatarMediaId: string | null;
  mediaMaxUploadMb: number;
  getPendingTakeover: () => boolean;
  authenticateBearer: (req: Request) => VerifiedSession | null;
  authenticateMedia: (req: Request) => VerifiedSession | null;
}

export async function handleAppBusinessRoute(ctx: AppBusinessRouteContext): Promise<Response | null> {
  const { req, url, pathname, cors, business, eventHub, turnRunner } = ctx;
  const method = req.method.toUpperCase();

  try {
    // Media download accepts Bearer token OR HttpOnly media cookie
    if (pathname.startsWith("/api/app/v1/media/") && method === "GET") {
      const mediaId = decodeURIComponent(pathname.slice("/api/app/v1/media/".length));
      return handleAppMediaDownload(ctx, mediaId);
    }

    const session = ctx.authenticateBearer(req);
    if (!session) {
      return appError("UNAUTHORIZED", "Invalid or expired session token", 401, cors);
    }
    const uid = session.canonicalUserId;

    if (pathname === "/api/app/v1/profile" && method === "GET") {
      const { activeTasks } = buildActiveTasksSnapshot(business.repo, uid);
      const body: AppProfileResponse = {
        companion: {
          name: ctx.companionName,
          avatar_media_id: ctx.avatarMediaId,
          status: turnRunner.getPresenceStatus(activeTasks.length > 0),
        },
        pending_takeover: ctx.getPendingTakeover(),
        unread_feed_count: business.repo.app.countUnreadFeed(uid),
      };
      return appJson(body, 200, cors);
    }

    if (pathname === "/api/app/v1/timeline" && method === "GET") {
      const beforeId = url.searchParams.get("before_id")?.trim() || undefined;
      const limitRaw = Number(url.searchParams.get("limit") ?? "40");
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.round(limitRaw))) : 40;
      const chRaw = url.searchParams.get("channel")?.trim();
      const channel: AppChannel | undefined =
        chRaw === "app" || chRaw === "qq" || chRaw === "tg" ? chRaw : undefined;

      const page = business.repo.listUnifiedTimeline(uid, { beforeId, limit, channel });
      const bubbleRaw = business.getConfig().gateway.bubbles;
      const bubbleCfg = {
        enabled: bubbleRaw.enabled,
        maxPerTurn: bubbleRaw.max_per_turn,
        delimiter: bubbleRaw.delimiter,
      };
      const bounds = eventHub.getSeqBounds(uid);
      const body: AppTimelineResponse = {
        messages: page.messages.map((m) =>
          toAppMessage(m, {
            appRepo: business.repo.app,
            bubbleCfg,
            lookupReplyPreview: (id) => business.repo.getRawMessageById(uid, id)?.content ?? null,
          }),
        ),
        has_more: page.hasMore,
        next_before_id: page.nextBeforeId,
        current_seq: bounds.currentSeq,
      };
      return appJson(body, 200, cors);
    }

    if (pathname === "/api/app/v1/messages" && method === "POST") {
      const payload = await readAppJsonBody<AppSendMessageRequest>(req);
      const sent = await turnRunner.sendMessage(uid, payload);
      const body: AppSendMessageResponse = {
        accepted: sent.accepted,
        message: sent.message,
        turn_id: sent.turnId,
        seq: sent.seq,
      };
      return appJson(body, 202, cors);
    }

    if (pathname.startsWith("/api/app/v1/turns/") && pathname.endsWith("/stop") && method === "POST") {
      const turnId = decodeURIComponent(
        pathname.slice("/api/app/v1/turns/".length, pathname.length - "/stop".length),
      );
      const res = turnRunner.stopTurn(uid, turnId);
      return appJson({ ok: res.ok, turn_id: res.turnId, status: res.status }, 200, cors);
    }

    if (pathname === "/api/app/v1/tasks/active" && method === "GET") {
      const snap = buildActiveTasksSnapshot(business.repo, uid);
      return appJson(
        {
          active_tasks: snap.activeTasks,
          pending_confirmations: snap.pendingConfirmations,
        } satisfies AppActiveTasksResponse,
        200,
        cors,
      );
    }

    if (
      pathname.startsWith("/api/app/v1/confirmations/") &&
      pathname.endsWith("/respond") &&
      method === "POST"
    ) {
      const ticketId = decodeURIComponent(
        pathname.slice("/api/app/v1/confirmations/".length, pathname.length - "/respond".length),
      );
      if (!business.onConfirmActionDetailed) {
        return appError("UNAVAILABLE", "Confirmation handler not configured", 503, cors);
      }
      const payload = await readAppJsonBody<AppConfirmRespondRequest>(req);
      if (typeof payload.approved !== "boolean" || typeof payload.confirm_token !== "string") {
        return appError("INVALID_ARGUMENT", "approved (boolean) and confirm_token (string) required", 400, cors);
      }
      const res = await executeConfirmRespond({
        business,
        eventHub,
        canonicalUserId: uid,
        ticketId,
        approved: payload.approved,
        confirmToken: payload.confirm_token,
      });
      return appJson(res, 200, cors);
    }

    if (pathname.startsWith("/api/app/v1/tasks/") && pathname.endsWith("/abort") && method === "POST") {
      const ticketId = decodeURIComponent(
        pathname.slice("/api/app/v1/tasks/".length, pathname.length - "/abort".length),
      );
      if (!business.stopTicket) {
        return appError("UNAVAILABLE", "Ticket stop handler not configured", 503, cors);
      }
      const res = await executeTaskAbort({ business, eventHub, canonicalUserId: uid, ticketId });
      return appJson(res, 200, cors);
    }

    if (pathname === "/api/app/v1/sync/ack" && method === "POST") {
      const payload = await readAppJsonBody<{ seq?: number }>(req);
      const seq = Number(payload.seq);
      if (!Number.isFinite(seq) || seq < 0) {
        return appError("INVALID_ARGUMENT", "seq must be a non-negative number", 400, cors);
      }
      business.repo.app.updateDeviceAckSeq(session.deviceId, Math.floor(seq));
      return appJson({ ok: true, seq: Math.floor(seq) }, 200, cors);
    }

    if (pathname === "/api/app/v1/media/upload" && method === "POST") {
      return await handleAppMediaUpload(ctx, uid);
    }

    return await handleAppContentRoute(ctx, uid);
  } catch (err) {
    if (err instanceof AppApiError) {
      return appError(err.code, err.message, err.status, cors);
    }
    return appError("INTERNAL_ERROR", summarizeError(err), 500, cors);
  }
}

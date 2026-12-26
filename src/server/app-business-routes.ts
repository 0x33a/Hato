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
import type { AppEventHub } from "../app-sync/event-hub.js";
import { toAppMessage } from "../app-sync/mappers.js";
import {
  buildActiveTasksSnapshot,
  executeConfirmRespond,
  executeTaskAbort,
} from "./app-actions.js";
import { APP_CONTENT_ROUTES } from "./app-content-routes.js";
import { appError, appJson, readAppJsonBody } from "./app-http-utils.js";
import { handleAppMediaDownload, handleAppMediaUpload } from "./app-media-routes.js";
import { dispatchAppRoutes, type AppRouteDef } from "./app-router.js";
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

const APP_BUSINESS_ROUTES: ReadonlyArray<AppRouteDef<AppBusinessRouteContext>> = [
  // Static media upload must precede parameterized media download.
  {
    method: "POST",
    pattern: "/api/app/v1/media/upload",
    auth: "bearer",
    handler: (ctx, _params, session) => handleAppMediaUpload(ctx, session!.canonicalUserId),
  },
  // Media download accepts Bearer token OR HttpOnly media cookie.
  {
    method: "GET",
    pattern: "/api/app/v1/media/:mediaId",
    auth: "media",
    handler: (ctx, params, session) => handleAppMediaDownload(ctx, params.mediaId!, session),
  },
  {
    method: "GET",
    pattern: "/api/app/v1/profile",
    handler: (ctx, _params, session) => {
      const uid = session!.canonicalUserId;
      const { activeTasks } = buildActiveTasksSnapshot(ctx.business.repo, uid);
      const body: AppProfileResponse = {
        companion: {
          name: ctx.companionName,
          avatar_media_id: ctx.avatarMediaId,
          status: ctx.turnRunner.getPresenceStatus(activeTasks.length > 0),
        },
        pending_takeover: ctx.getPendingTakeover(),
        unread_feed_count: ctx.business.repo.app.countUnreadFeed(uid),
      };
      return appJson(body, 200, ctx.cors);
    },
  },
  {
    method: "GET",
    pattern: "/api/app/v1/timeline",
    handler: (ctx, _params, session) => {
      const uid = session!.canonicalUserId;
      const beforeId = ctx.url.searchParams.get("before_id")?.trim() || undefined;
      const limitRaw = Number(ctx.url.searchParams.get("limit") ?? "40");
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.round(limitRaw))) : 40;
      const chRaw = ctx.url.searchParams.get("channel")?.trim();
      const channel: AppChannel | undefined =
        chRaw === "app" || chRaw === "qq" || chRaw === "tg" ? chRaw : undefined;

      const page = ctx.business.repo.listUnifiedTimeline(uid, { beforeId, limit, channel });
      const bubbleRaw = ctx.business.getConfig().gateway.bubbles;
      const bubbleCfg = {
        enabled: bubbleRaw.enabled,
        maxPerTurn: bubbleRaw.max_per_turn,
        delimiter: bubbleRaw.delimiter,
      };
      const bounds = ctx.eventHub.getSeqBounds(uid);
      const body: AppTimelineResponse = {
        messages: page.messages.map((m) =>
          toAppMessage(m, {
            appRepo: ctx.business.repo.app,
            bubbleCfg,
            lookupReplyPreview: (id) => {
              const direct = ctx.business.repo.getRawMessageById(uid, id);
              if (direct) return direct.content;
              const byPlatform = ctx.business.repo.findMessageByPlatformId(m.channel, id);
              return byPlatform && byPlatform.canonicalUserId === uid ? byPlatform.content : null;
            },
          }),
        ),
        has_more: page.hasMore,
        next_before_id: page.nextBeforeId,
        current_seq: bounds.currentSeq,
      };
      return appJson(body, 200, ctx.cors);
    },
  },
  {
    method: "POST",
    pattern: "/api/app/v1/messages",
    handler: async (ctx, _params, session) => {
      const payload = await readAppJsonBody<AppSendMessageRequest>(ctx.req);
      const sent = await ctx.turnRunner.sendMessage(session!.canonicalUserId, payload);
      const body: AppSendMessageResponse = {
        accepted: sent.accepted,
        message: sent.message,
        turn_id: sent.turnId,
        seq: sent.seq,
      };
      return appJson(body, 202, ctx.cors);
    },
  },
  {
    method: "POST",
    pattern: "/api/app/v1/turns/:turnId/stop",
    handler: (ctx, params, session) => {
      const res = ctx.turnRunner.stopTurn(session!.canonicalUserId, params.turnId!);
      return appJson({ ok: res.ok, turn_id: res.turnId, status: res.status }, 200, ctx.cors);
    },
  },
  {
    method: "GET",
    pattern: "/api/app/v1/tasks/active",
    handler: (ctx, _params, session) => {
      const snap = buildActiveTasksSnapshot(ctx.business.repo, session!.canonicalUserId);
      return appJson(
        {
          active_tasks: snap.activeTasks,
          pending_confirmations: snap.pendingConfirmations,
        } satisfies AppActiveTasksResponse,
        200,
        ctx.cors,
      );
    },
  },
  {
    method: "POST",
    pattern: "/api/app/v1/confirmations/:ticketId/respond",
    handler: async (ctx, params, session) => {
      if (!ctx.business.onConfirmActionDetailed) {
        return appError("UNAVAILABLE", "Confirmation handler not configured", 503, ctx.cors);
      }
      const payload = await readAppJsonBody<AppConfirmRespondRequest>(ctx.req);
      if (typeof payload.approved !== "boolean" || typeof payload.confirm_token !== "string") {
        return appError("INVALID_REQUEST", "approved (boolean) and confirm_token (string) required", 400, ctx.cors);
      }
      const res = await executeConfirmRespond({
        business: ctx.business,
        eventHub: ctx.eventHub,
        canonicalUserId: session!.canonicalUserId,
        ticketId: params.ticketId!,
        approved: payload.approved,
        confirmToken: payload.confirm_token,
      });
      return appJson(res, 200, ctx.cors);
    },
  },
  {
    method: "POST",
    pattern: "/api/app/v1/tasks/:ticketId/abort",
    handler: async (ctx, params, session) => {
      if (!ctx.business.stopTicket) {
        return appError("UNAVAILABLE", "Ticket stop handler not configured", 503, ctx.cors);
      }
      const res = await executeTaskAbort({
        business: ctx.business,
        eventHub: ctx.eventHub,
        canonicalUserId: session!.canonicalUserId,
        ticketId: params.ticketId!,
      });
      return appJson(res, 200, ctx.cors);
    },
  },
  {
    method: "POST",
    pattern: "/api/app/v1/sync/ack",
    handler: async (ctx, _params, session) => {
      const payload = await readAppJsonBody<{ seq?: number }>(ctx.req);
      const seq = Number(payload.seq);
      if (!Number.isFinite(seq) || seq < 0) {
        return appError("INVALID_REQUEST", "seq must be a non-negative number", 400, ctx.cors);
      }
      ctx.business.repo.app.updateDeviceAckSeq(session!.deviceId, Math.floor(seq));
      return appJson({ ok: true, seq: Math.floor(seq) }, 200, ctx.cors);
    },
  },
  ...APP_CONTENT_ROUTES,
];

export async function handleAppBusinessRoute(ctx: AppBusinessRouteContext): Promise<Response | null> {
  return dispatchAppRoutes(
    APP_BUSINESS_ROUTES,
    ctx,
    ctx.req,
    ctx.pathname,
    {
      bearer: ctx.authenticateBearer,
      media: ctx.authenticateMedia,
    },
    ctx.cors,
  );
}

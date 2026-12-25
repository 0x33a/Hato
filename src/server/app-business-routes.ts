import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type {
  AppActiveTasksResponse,
  AppChannel,
  AppConfirmCard,
  AppConfirmRespondRequest,
  AppConfirmRespondResponse,
  AppFeedListResponse,
  AppLibraryListResponse,
  AppProfileResponse,
  AppSendMessageRequest,
  AppSendMessageResponse,
  AppStickerListResponse,
  AppTaskCard,
  AppTimelineResponse,
} from "@hato/protocol";
import type { ActorLock } from "../bus/actor-bus.js";
import type { HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import type { TicketAbortOutcome, TicketCoordinator } from "../dispatch/coordinator.js";
import type { ConfirmActionDetailedResult } from "../gateway/confirmation.js";
import type { CompactionManager } from "../memory/compaction.js";
import type { NotebookService } from "../notebook/service.js";
import type { NotebookEntryKind } from "../notebook/store.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import type { StickerService } from "../stickers/service.js";
import { summarizeError } from "../utils/logger.js";
import { detectSafeRasterImageMime } from "../web-console/http-utils.js";
import type { AppEventHub } from "../app-sync/event-hub.js";
import {
  inferMediaKind,
  inferMimeFromFilename,
  toAppConfirmCard,
  toAppFeedItem,
  toAppLibraryItem,
  toAppMediaRef,
  toAppMessage,
  toAppStickerItem,
  toAppTaskCard,
} from "../app-sync/mappers.js";
import type { VerifiedSession } from "./app-session-store.js";
import { AppApiError, type AppTurnRunner } from "./app-turn-runner.js";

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

function jsonResp(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function errResp(code: string, message: string, status: number, cors: Record<string, string>): Response {
  return jsonResp({ error: { code, message } }, status, cors);
}

async function readJson<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new AppApiError(400, "INVALID_JSON", "Invalid JSON body");
  }
}

export function buildActiveTasksSnapshot(
  repo: HatoRepository,
  canonicalUserId: string,
): { activeTasks: AppTaskCard[]; pendingConfirmations: AppConfirmCard[] } {
  const rows = repo.listTickets(canonicalUserId, 50);
  const activeStatuses = new Set(["queued", "running", "awaiting_confirm", "needs_input"]);
  const activeTasks: AppTaskCard[] = [];
  const pendingConfirmations: AppConfirmCard[] = [];
  for (const row of rows) {
    if (!activeStatuses.has(row.status)) continue;
    activeTasks.push(toAppTaskCard(row));
    if (row.status === "awaiting_confirm") {
      const card = toAppConfirmCard(row);
      if (card) pendingConfirmations.push(card);
    }
  }
  return { activeTasks, pendingConfirmations };
}

function mapConfirmOutcome(
  raw: ConfirmActionDetailedResult["outcome"],
): AppConfirmRespondResponse["outcome"] {
  if (raw === "approved") return "approved";
  if (raw === "cancelled") return "cancelled";
  if (raw === "expired") return "expired";
  return "failed";
}

function sanitizeUploadFilename(name: string): string {
  const base = name.replace(/[/\\]/g, "_").replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "_").trim();
  return base.slice(0, 120) || "upload.bin";
}

export async function handleAppBusinessRoute(ctx: AppBusinessRouteContext): Promise<Response | null> {
  const { req, url, pathname, cors, business, eventHub, turnRunner } = ctx;
  const method = req.method.toUpperCase();

  try {
    // Media download accepts Bearer token OR HttpOnly media cookie
    if (pathname.startsWith("/api/app/v1/media/") && method === "GET") {
      const mediaId = decodeURIComponent(pathname.slice("/api/app/v1/media/".length));
      if (!mediaId || mediaId.includes("/")) {
        return errResp("INVALID_ARGUMENT", "Invalid mediaId", 400, cors);
      }
      const session = ctx.authenticateMedia(req);
      if (!session) return errResp("UNAUTHORIZED", "Invalid or expired media session", 401, cors);
      const rec = business.repo.app.getMediaById(mediaId);
      if (!rec || rec.canonicalUserId !== session.canonicalUserId) {
        return errResp("NOT_FOUND", "Media not found", 404, cors);
      }
      if (!existsSync(rec.localPath)) {
        return errResp("NOT_FOUND", "Media file missing", 404, cors);
      }

      const etag = `"sha256-${rec.sha256}"`;
      const baseHeaders: Record<string, string> = {
        ...cors,
        ETag: etag,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, max-age=31536000, immutable",
        "Accept-Ranges": "bytes",
      };

      const ifNoneMatch = req.headers.get("if-none-match");
      if (ifNoneMatch && ifNoneMatch.split(",").map((s) => s.trim()).includes(etag)) {
        return new Response(null, { status: 304, headers: baseHeaders });
      }

      const stat = statSync(rec.localPath);
      const totalSize = stat.size;
      const mimeType = rec.mimeType || inferMimeFromFilename(rec.filename);
      const rangeHeader = req.headers.get("range");

      if (rangeHeader && rangeHeader.startsWith("bytes=")) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (!match) {
          return new Response(null, {
            status: 416,
            headers: { ...baseHeaders, "Content-Range": `bytes */${totalSize}` },
          });
        }
        const start = match[1] ? Number.parseInt(match[1], 10) : 0;
        const end = match[2] ? Math.min(totalSize - 1, Number.parseInt(match[2], 10)) : totalSize - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= totalSize) {
          return new Response(null, {
            status: 416,
            headers: { ...baseHeaders, "Content-Range": `bytes */${totalSize}` },
          });
        }
        const buf = readFileSync(rec.localPath);
        const slice = buf.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Type": mimeType,
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Content-Length": String(slice.byteLength),
          },
        });
      }

      const file = Bun.file(rec.localPath);
      return new Response(file, {
        status: 200,
        headers: {
          ...baseHeaders,
          "Content-Type": mimeType,
          "Content-Length": String(totalSize),
        },
      });
    }

    // All remaining routes require Bearer session_token
    const session = ctx.authenticateBearer(req);
    if (!session) {
      return errResp("UNAUTHORIZED", "Invalid or expired session token", 401, cors);
    }
    const uid = session.canonicalUserId;

    // 1. Profile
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
      return jsonResp(body, 200, cors);
    }

    // 2. Unified timeline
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
      const messages = page.messages.map((m) =>
        toAppMessage(m, {
          appRepo: business.repo.app,
          bubbleCfg,
          lookupReplyPreview: (id) => business.repo.getRawMessageById(uid, id)?.content ?? null,
        }),
      );
      const body: AppTimelineResponse = {
        messages,
        has_more: page.hasMore,
        next_before_id: page.nextBeforeId,
        current_seq: bounds.currentSeq,
      };
      return jsonResp(body, 200, cors);
    }

    // 3. Send message (HTTP idempotent fallback)
    if (pathname === "/api/app/v1/messages" && method === "POST") {
      const payload = await readJson<AppSendMessageRequest>(req);
      const sent = await turnRunner.sendMessage(uid, payload);
      const body: AppSendMessageResponse = {
        accepted: sent.accepted,
        message: sent.message,
        turn_id: sent.turnId,
        seq: sent.seq,
      };
      return jsonResp(body, 202, cors);
    }

    // 4. Stop turn
    if (pathname.startsWith("/api/app/v1/turns/") && pathname.endsWith("/stop") && method === "POST") {
      const turnId = decodeURIComponent(
        pathname.slice("/api/app/v1/turns/".length, pathname.length - "/stop".length),
      );
      const res = turnRunner.stopTurn(uid, turnId);
      return jsonResp({ ok: res.ok, turn_id: res.turnId, status: res.status }, 200, cors);
    }

    // 5. Active tasks & pending confirmations
    if (pathname === "/api/app/v1/tasks/active" && method === "GET") {
      const snap = buildActiveTasksSnapshot(business.repo, uid);
      const body: AppActiveTasksResponse = {
        active_tasks: snap.activeTasks,
        pending_confirmations: snap.pendingConfirmations,
      };
      return jsonResp(body, 200, cors);
    }

    // 6. Respond to confirmation card
    if (
      pathname.startsWith("/api/app/v1/confirmations/") &&
      pathname.endsWith("/respond") &&
      method === "POST"
    ) {
      const ticketId = decodeURIComponent(
        pathname.slice("/api/app/v1/confirmations/".length, pathname.length - "/respond".length),
      );
      if (!business.onConfirmActionDetailed) {
        return errResp("UNAVAILABLE", "Confirmation handler not configured", 503, cors);
      }
      const payload = await readJson<AppConfirmRespondRequest>(req);
      if (typeof payload.approved !== "boolean" || typeof payload.confirm_token !== "string") {
        return errResp("INVALID_ARGUMENT", "approved (boolean) and confirm_token (string) required", 400, cors);
      }
      const result = await business.onConfirmActionDetailed(ticketId, payload.approved, payload.confirm_token, {
        requireConfirmToken: true,
      });
      const outcome = mapConfirmOutcome(result.outcome);
      eventHub.publish(uid, {
        type: "confirm.resolved",
        ticket_id: ticketId,
        outcome,
        summary: result.message,
      });
      const body: AppConfirmRespondResponse = { outcome, message: result.message };
      return jsonResp({ ok: outcome === "approved" || outcome === "cancelled", ...body }, 200, cors);
    }

    // 7. Abort task
    if (pathname.startsWith("/api/app/v1/tasks/") && pathname.endsWith("/abort") && method === "POST") {
      const ticketId = decodeURIComponent(
        pathname.slice("/api/app/v1/tasks/".length, pathname.length - "/abort".length),
      );
      if (!business.stopTicket) {
        return errResp("UNAVAILABLE", "Ticket stop handler not configured", 503, cors);
      }
      const result = await business.stopTicket(uid, ticketId);
      const updated = business.repo.getTicket(ticketId);
      if (updated) {
        eventHub.publish(uid, {
          type: "task.card.upsert",
          task: toAppTaskCard(updated),
        });
      }
      return jsonResp(
        { ok: result.outcome !== "not_found" && result.outcome !== "non_cancellable", ...result },
        200,
        cors,
      );
    }

    // 8. Sync ack
    if (pathname === "/api/app/v1/sync/ack" && method === "POST") {
      const payload = await readJson<{ seq?: number }>(req);
      const seq = Number(payload.seq);
      if (!Number.isFinite(seq) || seq < 0) {
        return errResp("INVALID_ARGUMENT", "seq must be a non-negative number", 400, cors);
      }
      business.repo.app.updateDeviceAckSeq(session.deviceId, Math.floor(seq));
      return jsonResp({ ok: true, seq: Math.floor(seq) }, 200, cors);
    }

    // 9. Media upload (multipart/form-data)
    if (pathname === "/api/app/v1/media/upload" && method === "POST") {
      const form = await req.formData();
      const fileEntry = form.get("file");
      if (!fileEntry || typeof fileEntry === "string") {
        return errResp("INVALID_ARGUMENT", "Missing multipart field 'file'", 400, cors);
      }
      const maxBytes = ctx.mediaMaxUploadMb * 1024 * 1024;
      if (fileEntry.size > maxBytes) {
        return errResp("PAYLOAD_TOO_LARGE", `File exceeds ${ctx.mediaMaxUploadMb}MB limit`, 413, cors);
      }
      const rawPurpose = form.get("purpose");
      const purpose = typeof rawPurpose === "string" ? rawPurpose.trim() : "chat";
      const buf = Buffer.from(await fileEntry.arrayBuffer());
      const sha256 = createHash("sha256").update(buf).digest("hex");
      const origName = sanitizeUploadFilename(fileEntry.name || "upload.bin");
      const detectedMime = detectSafeRasterImageMime(buf);
      const mimeType = detectedMime ?? (fileEntry.type || inferMimeFromFilename(origName));
      const kind = inferMediaKind(mimeType, origName, purpose === "sticker" ? "sticker" : undefined);

      const dataDir = business.dataDir ?? resolve("data");
      const inboundDir = join(dataDir, "media", "inbound");
      mkdirSync(inboundDir, { recursive: true });
      const ext = extname(origName) || (mimeType === "image/png" ? ".png" : mimeType === "image/jpeg" ? ".jpg" : mimeType === "image/webp" ? ".webp" : mimeType === "image/gif" ? ".gif" : ".bin");
      const storedPath = join(inboundDir, `${sha256.slice(0, 16)}_${randomBytes(4).toString("hex")}${ext}`);
      writeFileSync(storedPath, buf);

      const sourceType = purpose === "sticker" ? "sticker" : purpose === "library" ? "notebook" : "message";
      const rec = business.repo.app.registerMedia({
        canonicalUserId: uid,
        sourceType,
        sourceId: `upload_${sha256.slice(0, 16)}`,
        kind,
        filename: origName,
        mimeType,
        byteSize: buf.byteLength,
        sha256,
        localPath: storedPath,
      });
      return jsonResp({ media: toAppMediaRef(rec) }, 201, cors);
    }

    // 10. Stickers CRUD
    if (pathname === "/api/app/v1/stickers" && method === "GET") {
      const stickerService = business.getStickerService?.();
      if (!stickerService) {
        return jsonResp({ stickers: [], has_more: false, next_cursor: null } satisfies AppStickerListResponse, 200, cors);
      }
      const q = url.searchParams.get("q")?.trim() || undefined;
      const emotion = url.searchParams.get("emotion")?.trim() || undefined;
      const sort = url.searchParams.get("sort")?.trim() || "newest";
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? "60") || 60));
      const offset = Math.max(0, Number(url.searchParams.get("cursor") ?? "0") || 0);

      let rows = stickerService.getStore().list(uid, { limit: 500, query: q });
      if (emotion) {
        const emLower = emotion.toLowerCase();
        rows = rows.filter((s) => s.emotions.some((e) => e.toLowerCase().includes(emLower)));
      }
      if (sort === "popular") {
        rows.sort((a, b) => b.useCount - a.useCount || b.createdAt - a.createdAt);
      } else if (sort === "recent") {
        rows.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || b.createdAt - a.createdAt);
      }

      const slice = rows.slice(offset, offset + limit);
      const hasMore = offset + limit < rows.length;
      const stickers = slice
        .map((r) => toAppStickerItem(r, business.repo.app))
        .filter((x): x is NonNullable<typeof x> => x !== null);
      const body: AppStickerListResponse = {
        stickers,
        has_more: hasMore,
        next_cursor: hasMore ? String(offset + limit) : null,
      };
      return jsonResp(body, 200, cors);
    }

    if (pathname === "/api/app/v1/stickers" && method === "POST") {
      const stickerService = business.getStickerService?.();
      if (!stickerService) return errResp("UNAVAILABLE", "Sticker service not configured", 503, cors);
      const payload = await readJson<{ media_id?: string; note?: string }>(req);
      if (!payload.media_id) return errResp("INVALID_ARGUMENT", "media_id is required", 400, cors);
      const media = business.repo.app.getMediaById(payload.media_id);
      if (!media || media.canonicalUserId !== uid) return errResp("NOT_FOUND", "Media not found", 404, cors);

      const saved = await stickerService.saveFromLocalFile({
        canonicalUserId: uid,
        localPath: media.localPath,
        source: "user_send",
        note: payload.note,
      });
      const item = toAppStickerItem(saved.record, business.repo.app);
      if (!item) return errResp("NOT_FOUND", "Sticker file missing", 404, cors);
      eventHub.publish(uid, { type: "sticker.upserted", sticker: item });
      return jsonResp({ sticker: item }, 201, cors);
    }

    if (pathname.startsWith("/api/app/v1/stickers/") && method === "DELETE") {
      const stickerService = business.getStickerService?.();
      if (!stickerService) return errResp("UNAVAILABLE", "Sticker service not configured", 503, cors);
      const id = decodeURIComponent(pathname.slice("/api/app/v1/stickers/".length));
      const deleted = stickerService.getStore().delete(uid, id);
      if (!deleted) return errResp("NOT_FOUND", "Sticker not found", 404, cors);
      eventHub.publish(uid, { type: "sticker.deleted", id });
      return jsonResp({ ok: true }, 200, cors);
    }

    // 11. Library (Notebook) CRUD
    if (pathname === "/api/app/v1/library" && method === "GET") {
      const notebookService = business.getNotebookService?.();
      if (!notebookService) {
        return jsonResp({ items: [], has_more: false, next_cursor: null } satisfies AppLibraryListResponse, 200, cors);
      }
      const q = url.searchParams.get("q")?.trim() || undefined;
      const kindRaw = url.searchParams.get("kind")?.trim() || "all";
      const kind: NotebookEntryKind | "all" =
        kindRaw === "image" || kindRaw === "mixed" || kindRaw === "text" ? kindRaw : "all";
      const tag = url.searchParams.get("tag")?.trim() || undefined;
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? "30") || 30));
      const offset = Math.max(0, Number(url.searchParams.get("cursor") ?? "0") || 0);

      const searchRes = await notebookService.searchEntries(uid, { query: q, kind, limit: 200 });
      let entries = searchRes.entries;
      if (tag) {
        const tagLower = tag.toLowerCase();
        entries = entries.filter((e) => e.tags.some((t) => t.toLowerCase() === tagLower));
      }
      const page = entries.slice(offset, offset + limit);
      const hasMore = offset + limit < entries.length;
      const body: AppLibraryListResponse = {
        items: page.map((e) => toAppLibraryItem(e, business.repo.app)),
        has_more: hasMore,
        next_cursor: hasMore ? String(offset + limit) : null,
      };
      return jsonResp(body, 200, cors);
    }

    if (pathname === "/api/app/v1/library" && method === "POST") {
      const notebookService = business.getNotebookService?.();
      if (!notebookService) return errResp("UNAVAILABLE", "Notebook service not configured", 503, cors);
      const payload = await readJson<{
        title?: string;
        summary?: string;
        reason?: string;
        content?: string;
        tags?: string[];
        media_id?: string;
      }>(req);
      let imagePath: string | undefined;
      if (payload.media_id) {
        const media = business.repo.app.getMediaById(payload.media_id);
        if (!media || media.canonicalUserId !== uid) return errResp("NOT_FOUND", "Media not found", 404, cors);
        imagePath = media.localPath;
      }
      const created = await notebookService.saveEntry(uid, {
        title: payload.title,
        summary: payload.summary ?? "",
        reason: payload.reason ?? "通过 Hato App 收藏",
        content: payload.content,
        tags: payload.tags,
        imagePath,
      });
      const item = toAppLibraryItem(created, business.repo.app);
      eventHub.publish(uid, { type: "library.item.upserted", item });
      return jsonResp({ item }, 201, cors);
    }

    if (pathname.startsWith("/api/app/v1/library/")) {
      const notebookService = business.getNotebookService?.();
      if (!notebookService) return errResp("UNAVAILABLE", "Notebook service not configured", 503, cors);
      const id = decodeURIComponent(pathname.slice("/api/app/v1/library/".length));
      if (!id || id.includes("/")) return errResp("INVALID_ARGUMENT", "Invalid library id", 400, cors);

      if (method === "GET") {
        const entry = notebookService.getStore().getById(uid, id);
        if (!entry) return errResp("NOT_FOUND", "Library item not found", 404, cors);
        return jsonResp({ item: toAppLibraryItem(entry, business.repo.app) }, 200, cors);
      }
      if (method === "PATCH") {
        const payload = await readJson<{
          title?: string;
          summary?: string;
          reason?: string;
          content?: string;
          tags?: string[];
          media_id?: string | null;
        }>(req);
        let imagePath: string | undefined;
        let removeImage: boolean | undefined;
        if (payload.media_id === null) {
          removeImage = true;
        } else if (typeof payload.media_id === "string" && payload.media_id) {
          const media = business.repo.app.getMediaById(payload.media_id);
          if (!media || media.canonicalUserId !== uid) return errResp("NOT_FOUND", "Media not found", 404, cors);
          imagePath = media.localPath;
        }
        const updated = await notebookService.updateEntry(uid, id, {
          title: payload.title,
          summary: payload.summary,
          reason: payload.reason,
          content: payload.content,
          tags: payload.tags,
          imagePath,
          removeImage,
        });
        if (!updated) return errResp("NOT_FOUND", "Library item not found", 404, cors);
        const item = toAppLibraryItem(updated, business.repo.app);
        eventHub.publish(uid, { type: "library.item.upserted", item });
        return jsonResp({ item }, 200, cors);
      }
      if (method === "DELETE") {
        const deleted = await notebookService.deleteEntry(uid, id);
        if (!deleted) return errResp("NOT_FOUND", "Library item not found", 404, cors);
        eventHub.publish(uid, { type: "library.item.deleted", id });
        return jsonResp({ ok: true }, 200, cors);
      }
    }

    // 12. Feed
    if (pathname === "/api/app/v1/feed" && method === "GET") {
      const filterRaw = url.searchParams.get("filter")?.trim() || "all";
      const filter = filterRaw === "unread" || filterRaw === "archived" ? filterRaw : "all";
      const kind = url.searchParams.get("kind")?.trim() || undefined;
      const beforeId = url.searchParams.get("before_id")?.trim() || undefined;
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? "30") || 30));

      const page = business.repo.app.listFeedItems(uid, { filter, kind, beforeId, limit });
      const body: AppFeedListResponse = {
        items: page.items.map((r) => toAppFeedItem(r, business.repo.app)),
        unread_count: business.repo.app.countUnreadFeed(uid),
        has_more: page.hasMore,
        next_before_id: page.nextBeforeId,
      };
      return jsonResp(body, 200, cors);
    }

    if (pathname === "/api/app/v1/feed/read-all" && method === "POST") {
      const payload = await readJson<{ until_ts?: number }>(req).catch(() => ({} as { until_ts?: number }));
      const untilTs = Number.isFinite(payload.until_ts) ? Number(payload.until_ts) : Date.now();
      const marked = business.repo.app.markAllFeedRead(uid, untilTs);
      const unreadCount = business.repo.app.countUnreadFeed(uid);
      return jsonResp({ ok: true, marked, unread_count: unreadCount }, 200, cors);
    }

    if (pathname.startsWith("/api/app/v1/feed/") && pathname.endsWith("/read") && method === "POST") {
      const id = decodeURIComponent(
        pathname.slice("/api/app/v1/feed/".length, pathname.length - "/read".length),
      );
      business.repo.app.markFeedRead(uid, id);
      const rec = business.repo.app.getFeedItemById(uid, id);
      const unreadCount = business.repo.app.countUnreadFeed(uid);
      if (rec) {
        eventHub.publish(uid, {
          type: "feed.item.updated",
          item: toAppFeedItem(rec, business.repo.app),
          unread_count: unreadCount,
        });
      }
      return jsonResp({ ok: true, unread_count: unreadCount }, 200, cors);
    }

    if (pathname.startsWith("/api/app/v1/feed/") && pathname.endsWith("/archive") && method === "POST") {
      const id = decodeURIComponent(
        pathname.slice("/api/app/v1/feed/".length, pathname.length - "/archive".length),
      );
      const payload = await readJson<{ archived?: boolean }>(req);
      const archived = Boolean(payload.archived);
      business.repo.app.setFeedArchived(uid, id, archived);
      const rec = business.repo.app.getFeedItemById(uid, id);
      const unreadCount = business.repo.app.countUnreadFeed(uid);
      if (rec) {
        eventHub.publish(uid, {
          type: "feed.item.updated",
          item: toAppFeedItem(rec, business.repo.app),
          unread_count: unreadCount,
        });
      }
      return jsonResp({ ok: true, unread_count: unreadCount }, 200, cors);
    }

    return null;
  } catch (err) {
    if (err instanceof AppApiError) {
      return errResp(err.code, err.message, err.status, cors);
    }
    return errResp("INTERNAL_ERROR", summarizeError(err), 500, cors);
  }
}

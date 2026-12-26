import type {
  AppFeedListResponse,
  AppLibraryListResponse,
  AppStickerListResponse,
} from "@hato/protocol";
import { toAppFeedItem, toAppLibraryItem, toAppStickerItem } from "../app-sync/mappers.js";
import type { NotebookEntryKind } from "../notebook/store.js";
import type { AppBusinessRouteContext } from "./app-business-routes.js";
import { appError, appJson, readAppJsonBody, readOptionalAppJsonBody } from "./app-http-utils.js";
import type { AppRouteDef } from "./app-router.js";

/**
 * Declarative routes for Stickers CRUD, Library (Notebook) CRUD, and Feed endpoints under `/api/app/v1/`.
 */
export const APP_CONTENT_ROUTES: ReadonlyArray<AppRouteDef<AppBusinessRouteContext>> = [
  // Stickers CRUD
  {
    method: "GET",
    pattern: "/api/app/v1/stickers",
    handler: (ctx, _params, session) => {
      const uid = session!.canonicalUserId;
      const stickerService = ctx.business.getStickerService?.();
      if (!stickerService) {
        return appJson({ stickers: [], has_more: false, next_cursor: null } satisfies AppStickerListResponse, 200, ctx.cors);
      }
      const q = ctx.url.searchParams.get("q")?.trim() || undefined;
      const emotion = ctx.url.searchParams.get("emotion")?.trim() || undefined;
      const sort = ctx.url.searchParams.get("sort")?.trim() || "newest";
      const limit = Math.max(1, Math.min(200, Number(ctx.url.searchParams.get("limit") ?? "60") || 60));
      const offset = Math.max(0, Number(ctx.url.searchParams.get("cursor") ?? "0") || 0);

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
        .map((r) => toAppStickerItem(r, ctx.business.repo.app))
        .filter((x): x is NonNullable<typeof x> => x !== null);
      return appJson(
        { stickers, has_more: hasMore, next_cursor: hasMore ? String(offset + limit) : null } satisfies AppStickerListResponse,
        200,
        ctx.cors,
      );
    },
  },
  {
    method: "POST",
    pattern: "/api/app/v1/stickers",
    handler: async (ctx, _params, session) => {
      const uid = session!.canonicalUserId;
      const stickerService = ctx.business.getStickerService?.();
      if (!stickerService) return appError("UNAVAILABLE", "Sticker service not configured", 503, ctx.cors);
      const payload = await readAppJsonBody<{ media_id?: string; note?: string }>(ctx.req);
      if (!payload.media_id) return appError("INVALID_REQUEST", "media_id is required", 400, ctx.cors);
      const media = ctx.business.repo.app.getMediaById(payload.media_id);
      if (!media || media.canonicalUserId !== uid) return appError("NOT_FOUND", "Media not found", 404, ctx.cors);

      const saved = await stickerService.saveFromLocalFile({
        canonicalUserId: uid,
        localPath: media.localPath,
        source: "user_send",
        note: payload.note,
      });
      const item = toAppStickerItem(saved.record, ctx.business.repo.app);
      if (!item) return appError("NOT_FOUND", "Sticker file missing", 404, ctx.cors);
      ctx.eventHub.publish(uid, { type: "sticker.upserted", sticker: item });
      return appJson({ sticker: item }, 201, ctx.cors);
    },
  },
  {
    method: "DELETE",
    pattern: "/api/app/v1/stickers/:id",
    handler: (ctx, params, session) => {
      const uid = session!.canonicalUserId;
      const stickerService = ctx.business.getStickerService?.();
      if (!stickerService) return appError("UNAVAILABLE", "Sticker service not configured", 503, ctx.cors);
      const id = params.id!;
      const deleted = stickerService.getStore().delete(uid, id);
      if (!deleted) return appError("NOT_FOUND", "Sticker not found", 404, ctx.cors);
      ctx.eventHub.publish(uid, { type: "sticker.deleted", id });
      return appJson({ ok: true }, 200, ctx.cors);
    },
  },

  // Library (Notebook) CRUD
  {
    method: "GET",
    pattern: "/api/app/v1/library",
    handler: async (ctx, _params, session) => {
      const uid = session!.canonicalUserId;
      const notebookService = ctx.business.getNotebookService?.();
      if (!notebookService) {
        return appJson({ items: [], has_more: false, next_cursor: null } satisfies AppLibraryListResponse, 200, ctx.cors);
      }
      const q = ctx.url.searchParams.get("q")?.trim() || undefined;
      const kindRaw = ctx.url.searchParams.get("kind")?.trim() || "all";
      const kind: NotebookEntryKind | "all" =
        kindRaw === "image" || kindRaw === "mixed" || kindRaw === "text" ? kindRaw : "all";
      const tag = ctx.url.searchParams.get("tag")?.trim() || undefined;
      const limit = Math.max(1, Math.min(100, Number(ctx.url.searchParams.get("limit") ?? "30") || 30));
      const offset = Math.max(0, Number(ctx.url.searchParams.get("cursor") ?? "0") || 0);

      const searchRes = await notebookService.searchEntries(uid, { query: q, kind, limit: 200 });
      let entries = searchRes.entries;
      if (tag) {
        const tagLower = tag.toLowerCase();
        entries = entries.filter((e) => e.tags.some((t) => t.toLowerCase() === tagLower));
      }
      const page = entries.slice(offset, offset + limit);
      const hasMore = offset + limit < entries.length;
      return appJson(
        {
          items: page.map((e) => toAppLibraryItem(e, ctx.business.repo.app)),
          has_more: hasMore,
          next_cursor: hasMore ? String(offset + limit) : null,
        } satisfies AppLibraryListResponse,
        200,
        ctx.cors,
      );
    },
  },
  {
    method: "POST",
    pattern: "/api/app/v1/library",
    handler: async (ctx, _params, session) => {
      const uid = session!.canonicalUserId;
      const notebookService = ctx.business.getNotebookService?.();
      if (!notebookService) return appError("UNAVAILABLE", "Notebook service not configured", 503, ctx.cors);
      const payload = await readAppJsonBody<{
        title?: string;
        summary?: string;
        reason?: string;
        content?: string;
        tags?: string[];
        media_id?: string;
      }>(ctx.req);
      let imagePath: string | undefined;
      if (payload.media_id) {
        const media = ctx.business.repo.app.getMediaById(payload.media_id);
        if (!media || media.canonicalUserId !== uid) return appError("NOT_FOUND", "Media not found", 404, ctx.cors);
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
      const item = toAppLibraryItem(created, ctx.business.repo.app);
      ctx.eventHub.publish(uid, { type: "library.item.upserted", item });
      return appJson({ item }, 201, ctx.cors);
    },
  },
  {
    method: "GET",
    pattern: "/api/app/v1/library/:id",
    handler: (ctx, params, session) => {
      const uid = session!.canonicalUserId;
      const notebookService = ctx.business.getNotebookService?.();
      if (!notebookService) return appError("UNAVAILABLE", "Notebook service not configured", 503, ctx.cors);
      const entry = notebookService.getStore().getById(uid, params.id!);
      if (!entry) return appError("NOT_FOUND", "Library item not found", 404, ctx.cors);
      return appJson({ item: toAppLibraryItem(entry, ctx.business.repo.app) }, 200, ctx.cors);
    },
  },
  {
    method: "PATCH",
    pattern: "/api/app/v1/library/:id",
    handler: async (ctx, params, session) => {
      const uid = session!.canonicalUserId;
      const notebookService = ctx.business.getNotebookService?.();
      if (!notebookService) return appError("UNAVAILABLE", "Notebook service not configured", 503, ctx.cors);
      const payload = await readAppJsonBody<{
        title?: string;
        summary?: string;
        reason?: string;
        content?: string;
        tags?: string[];
        media_id?: string | null;
      }>(ctx.req);
      let imagePath: string | undefined;
      let removeImage: boolean | undefined;
      if (payload.media_id === null) {
        removeImage = true;
      } else if (typeof payload.media_id === "string" && payload.media_id) {
        const media = ctx.business.repo.app.getMediaById(payload.media_id);
        if (!media || media.canonicalUserId !== uid) return appError("NOT_FOUND", "Media not found", 404, ctx.cors);
        imagePath = media.localPath;
      }
      const updated = await notebookService.updateEntry(uid, params.id!, {
        title: payload.title,
        summary: payload.summary,
        reason: payload.reason,
        content: payload.content,
        tags: payload.tags,
        imagePath,
        removeImage,
      });
      if (!updated) return appError("NOT_FOUND", "Library item not found", 404, ctx.cors);
      const item = toAppLibraryItem(updated, ctx.business.repo.app);
      ctx.eventHub.publish(uid, { type: "library.item.upserted", item });
      return appJson({ item }, 200, ctx.cors);
    },
  },
  {
    method: "DELETE",
    pattern: "/api/app/v1/library/:id",
    handler: async (ctx, params, session) => {
      const uid = session!.canonicalUserId;
      const notebookService = ctx.business.getNotebookService?.();
      if (!notebookService) return appError("UNAVAILABLE", "Notebook service not configured", 503, ctx.cors);
      const id = params.id!;
      const deleted = await notebookService.deleteEntry(uid, id);
      if (!deleted) return appError("NOT_FOUND", "Library item not found", 404, ctx.cors);
      ctx.eventHub.publish(uid, { type: "library.item.deleted", id });
      return appJson({ ok: true }, 200, ctx.cors);
    },
  },

  // Feed (static `read-all` precedes parameterized `:id/*`)
  {
    method: "GET",
    pattern: "/api/app/v1/feed",
    handler: (ctx, _params, session) => {
      const uid = session!.canonicalUserId;
      const filterRaw = ctx.url.searchParams.get("filter")?.trim() || "all";
      const filter = filterRaw === "unread" || filterRaw === "archived" ? filterRaw : "all";
      const kind = ctx.url.searchParams.get("kind")?.trim() || undefined;
      const beforeId = ctx.url.searchParams.get("before_id")?.trim() || undefined;
      const limit = Math.max(1, Math.min(100, Number(ctx.url.searchParams.get("limit") ?? "30") || 30));

      const page = ctx.business.repo.app.listFeedItems(uid, { filter, kind, beforeId, limit });
      return appJson(
        {
          items: page.items.map((r) => toAppFeedItem(r, ctx.business.repo.app)),
          unread_count: ctx.business.repo.app.countUnreadFeed(uid),
          has_more: page.hasMore,
          next_before_id: page.nextBeforeId,
        } satisfies AppFeedListResponse,
        200,
        ctx.cors,
      );
    },
  },
  {
    method: "POST",
    pattern: "/api/app/v1/feed/read-all",
    handler: async (ctx, _params, session) => {
      const uid = session!.canonicalUserId;
      const payload = await readOptionalAppJsonBody<{ until_ts?: number }>(ctx.req);
      const untilTs = Number.isFinite(payload.until_ts) ? Number(payload.until_ts) : Date.now();
      const markedIds = ctx.business.repo.app.markAllFeedReadIds(uid, untilTs);
      const unreadCount = ctx.business.repo.app.countUnreadFeed(uid);
      for (const id of markedIds) {
        const rec = ctx.business.repo.app.getFeedItemById(uid, id);
        if (rec) {
          ctx.eventHub.publish(uid, {
            type: "feed.item.updated",
            item: toAppFeedItem(rec, ctx.business.repo.app),
            unread_count: unreadCount,
          });
        }
      }
      return appJson({ ok: true, marked: markedIds.length, unread_count: unreadCount }, 200, ctx.cors);
    },
  },
  {
    method: "POST",
    pattern: "/api/app/v1/feed/:id/read",
    handler: (ctx, params, session) => {
      const uid = session!.canonicalUserId;
      const id = params.id!;
      ctx.business.repo.app.markFeedRead(uid, id);
      const rec = ctx.business.repo.app.getFeedItemById(uid, id);
      const unreadCount = ctx.business.repo.app.countUnreadFeed(uid);
      if (rec) {
        ctx.eventHub.publish(uid, {
          type: "feed.item.updated",
          item: toAppFeedItem(rec, ctx.business.repo.app),
          unread_count: unreadCount,
        });
      }
      return appJson({ ok: true, unread_count: unreadCount }, 200, ctx.cors);
    },
  },
  {
    method: "POST",
    pattern: "/api/app/v1/feed/:id/archive",
    handler: async (ctx, params, session) => {
      const uid = session!.canonicalUserId;
      const id = params.id!;
      const payload = await readAppJsonBody<{ archived?: boolean }>(ctx.req);
      ctx.business.repo.app.setFeedArchived(uid, id, Boolean(payload.archived));
      const rec = ctx.business.repo.app.getFeedItemById(uid, id);
      const unreadCount = ctx.business.repo.app.countUnreadFeed(uid);
      if (rec) {
        ctx.eventHub.publish(uid, {
          type: "feed.item.updated",
          item: toAppFeedItem(rec, ctx.business.repo.app),
          unread_count: unreadCount,
        });
      }
      return appJson({ ok: true, unread_count: unreadCount }, 200, ctx.cors);
    },
  },
];

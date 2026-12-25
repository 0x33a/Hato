import type {
  AppFeedListResponse,
  AppLibraryListResponse,
  AppStickerListResponse,
} from "@hato/protocol";
import { toAppFeedItem, toAppLibraryItem, toAppStickerItem } from "../app-sync/mappers.js";
import type { NotebookEntryKind } from "../notebook/store.js";
import type { AppBusinessRouteContext } from "./app-business-routes.js";
import { appError, appJson, readAppJsonBody } from "./app-http-utils.js";

/**
 * Handles Stickers CRUD, Library (Notebook) CRUD, and Feed endpoints under `/api/app/v1/`.
 */
export async function handleAppContentRoute(
  ctx: AppBusinessRouteContext,
  uid: string,
): Promise<Response | null> {
  const { req, url, pathname, cors, business, eventHub } = ctx;
  const method = req.method.toUpperCase();

  // Stickers CRUD
  if (pathname === "/api/app/v1/stickers" && method === "GET") {
    const stickerService = business.getStickerService?.();
    if (!stickerService) {
      return appJson({ stickers: [], has_more: false, next_cursor: null } satisfies AppStickerListResponse, 200, cors);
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
    return appJson(
      { stickers, has_more: hasMore, next_cursor: hasMore ? String(offset + limit) : null } satisfies AppStickerListResponse,
      200,
      cors,
    );
  }

  if (pathname === "/api/app/v1/stickers" && method === "POST") {
    const stickerService = business.getStickerService?.();
    if (!stickerService) return appError("UNAVAILABLE", "Sticker service not configured", 503, cors);
    const payload = await readAppJsonBody<{ media_id?: string; note?: string }>(req);
    if (!payload.media_id) return appError("INVALID_ARGUMENT", "media_id is required", 400, cors);
    const media = business.repo.app.getMediaById(payload.media_id);
    if (!media || media.canonicalUserId !== uid) return appError("NOT_FOUND", "Media not found", 404, cors);

    const saved = await stickerService.saveFromLocalFile({
      canonicalUserId: uid,
      localPath: media.localPath,
      source: "user_send",
      note: payload.note,
    });
    const item = toAppStickerItem(saved.record, business.repo.app);
    if (!item) return appError("NOT_FOUND", "Sticker file missing", 404, cors);
    eventHub.publish(uid, { type: "sticker.upserted", sticker: item });
    return appJson({ sticker: item }, 201, cors);
  }

  if (pathname.startsWith("/api/app/v1/stickers/") && method === "DELETE") {
    const stickerService = business.getStickerService?.();
    if (!stickerService) return appError("UNAVAILABLE", "Sticker service not configured", 503, cors);
    const id = decodeURIComponent(pathname.slice("/api/app/v1/stickers/".length));
    const deleted = stickerService.getStore().delete(uid, id);
    if (!deleted) return appError("NOT_FOUND", "Sticker not found", 404, cors);
    eventHub.publish(uid, { type: "sticker.deleted", id });
    return appJson({ ok: true }, 200, cors);
  }

  // Library (Notebook) CRUD
  if (pathname === "/api/app/v1/library" && method === "GET") {
    const notebookService = business.getNotebookService?.();
    if (!notebookService) {
      return appJson({ items: [], has_more: false, next_cursor: null } satisfies AppLibraryListResponse, 200, cors);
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
    return appJson(
      {
        items: page.map((e) => toAppLibraryItem(e, business.repo.app)),
        has_more: hasMore,
        next_cursor: hasMore ? String(offset + limit) : null,
      } satisfies AppLibraryListResponse,
      200,
      cors,
    );
  }

  if (pathname === "/api/app/v1/library" && method === "POST") {
    const notebookService = business.getNotebookService?.();
    if (!notebookService) return appError("UNAVAILABLE", "Notebook service not configured", 503, cors);
    const payload = await readAppJsonBody<{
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
      if (!media || media.canonicalUserId !== uid) return appError("NOT_FOUND", "Media not found", 404, cors);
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
    return appJson({ item }, 201, cors);
  }

  if (pathname.startsWith("/api/app/v1/library/")) {
    const notebookService = business.getNotebookService?.();
    if (!notebookService) return appError("UNAVAILABLE", "Notebook service not configured", 503, cors);
    const id = decodeURIComponent(pathname.slice("/api/app/v1/library/".length));
    if (!id || id.includes("/")) return appError("INVALID_ARGUMENT", "Invalid library id", 400, cors);

    if (method === "GET") {
      const entry = notebookService.getStore().getById(uid, id);
      if (!entry) return appError("NOT_FOUND", "Library item not found", 404, cors);
      return appJson({ item: toAppLibraryItem(entry, business.repo.app) }, 200, cors);
    }
    if (method === "PATCH") {
      const payload = await readAppJsonBody<{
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
        if (!media || media.canonicalUserId !== uid) return appError("NOT_FOUND", "Media not found", 404, cors);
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
      if (!updated) return appError("NOT_FOUND", "Library item not found", 404, cors);
      const item = toAppLibraryItem(updated, business.repo.app);
      eventHub.publish(uid, { type: "library.item.upserted", item });
      return appJson({ item }, 200, cors);
    }
    if (method === "DELETE") {
      const deleted = await notebookService.deleteEntry(uid, id);
      if (!deleted) return appError("NOT_FOUND", "Library item not found", 404, cors);
      eventHub.publish(uid, { type: "library.item.deleted", id });
      return appJson({ ok: true }, 200, cors);
    }
  }

  // Feed
  if (pathname === "/api/app/v1/feed" && method === "GET") {
    const filterRaw = url.searchParams.get("filter")?.trim() || "all";
    const filter = filterRaw === "unread" || filterRaw === "archived" ? filterRaw : "all";
    const kind = url.searchParams.get("kind")?.trim() || undefined;
    const beforeId = url.searchParams.get("before_id")?.trim() || undefined;
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? "30") || 30));

    const page = business.repo.app.listFeedItems(uid, { filter, kind, beforeId, limit });
    return appJson(
      {
        items: page.items.map((r) => toAppFeedItem(r, business.repo.app)),
        unread_count: business.repo.app.countUnreadFeed(uid),
        has_more: page.hasMore,
        next_before_id: page.nextBeforeId,
      } satisfies AppFeedListResponse,
      200,
      cors,
    );
  }

  if (pathname === "/api/app/v1/feed/read-all" && method === "POST") {
    const payload = await readAppJsonBody<{ until_ts?: number }>(req).catch(() => ({} as { until_ts?: number }));
    const untilTs = Number.isFinite(payload.until_ts) ? Number(payload.until_ts) : Date.now();
    const marked = business.repo.app.markAllFeedRead(uid, untilTs);
    return appJson({ ok: true, marked, unread_count: business.repo.app.countUnreadFeed(uid) }, 200, cors);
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
    return appJson({ ok: true, unread_count: unreadCount }, 200, cors);
  }

  if (pathname.startsWith("/api/app/v1/feed/") && pathname.endsWith("/archive") && method === "POST") {
    const id = decodeURIComponent(
      pathname.slice("/api/app/v1/feed/".length, pathname.length - "/archive".length),
    );
    const payload = await readAppJsonBody<{ archived?: boolean }>(req);
    business.repo.app.setFeedArchived(uid, id, Boolean(payload.archived));
    const rec = business.repo.app.getFeedItemById(uid, id);
    const unreadCount = business.repo.app.countUnreadFeed(uid);
    if (rec) {
      eventHub.publish(uid, {
        type: "feed.item.updated",
        item: toAppFeedItem(rec, business.repo.app),
        unread_count: unreadCount,
      });
    }
    return appJson({ ok: true, unread_count: unreadCount }, 200, cors);
  }

  return null;
}

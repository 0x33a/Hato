import type {
  NotebookEntryKind,
  NotebookEntryRecord,
  NotebookListResponse,
  NotebookReindexResponse,
  StickerRecord,
} from "./types-media.js";
import { requestJson } from "./client.js";

export const mediaApi = {
  listStickers: (q?: string) =>
    requestJson<{ ok: boolean; stickers: StickerRecord[] }>(
      q?.trim() ? `/api/stickers?q=${encodeURIComponent(q.trim())}` : "/api/stickers",
    ),
  stickerImageUrl: (id: string) => `/api/stickers/${encodeURIComponent(id)}/image`,
  updateSticker: (
    id: string,
    patch: { caption?: string; emotions?: string[]; scenes?: string[]; style?: string },
  ) =>
    requestJson<{ ok: boolean; sticker: StickerRecord }>(`/api/stickers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }),
  deleteSticker: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/stickers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listNotebook: (params?: { q?: string; kind?: NotebookEntryKind | "all" }) => {
    const search = new URLSearchParams();
    if (params?.q?.trim()) search.set("q", params.q.trim());
    if (params?.kind && params.kind !== "all") search.set("kind", params.kind);
    const qs = search.toString();
    return requestJson<NotebookListResponse>(qs ? `/api/notebook?${qs}` : "/api/notebook");
  },
  notebookImageUrl: (id: string, version?: number) => {
    const base = `/api/notebook/${encodeURIComponent(id)}/image`;
    if (version === undefined) return base;
    return `${base}?v=${encodeURIComponent(String(version))}`;
  },
  createNotebookEntry: (payload: {
    title?: string;
    summary: string;
    reason: string;
    content?: string;
    tags?: string[];
    imageDataUrl?: string;
  }) =>
    requestJson<{ ok: boolean; entry: NotebookEntryRecord }>("/api/notebook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  updateNotebookEntry: (
    id: string,
    payload: {
      title?: string;
      summary?: string;
      reason?: string;
      content?: string;
      tags?: string[];
      imageDataUrl?: string;
      removeImage?: boolean;
    },
  ) =>
    requestJson<{ ok: boolean; entry: NotebookEntryRecord }>(
      `/api/notebook/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
    ),
  deleteNotebookEntry: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/notebook/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  reindexNotebook: (force = false) =>
    requestJson<NotebookReindexResponse>("/api/notebook/reindex", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force }),
    }),
};

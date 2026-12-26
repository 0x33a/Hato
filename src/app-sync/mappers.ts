import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import {
  PQC_SUITE,
  type AppChannel,
  type AppConfirmCard,
  type AppConfirmDiffItem,
  type AppDeviceSummary,
  type AppFeedItem,
  type AppLibraryItem,
  type AppMediaRef,
  type AppMessage,
  type AppStickerItem,
  type AppTaskCard,
} from "@hato/protocol";
import type {
  AppDeviceRecord,
  AppFeedItemRecord,
  AppMediaRecord,
  AppRepo,
} from "../db/repos/app-repo.js";
import type { tickets } from "../db/schema.js";
import type { RawMessageRecord } from "../db/repos/types.js";

export type TicketRecord = typeof tickets.$inferSelect;

export type AppMediaSourceType = "message" | "notebook" | "sticker" | "ticket_artifact" | "avatar";
import { parseConfirmMetaFromResultJson } from "../gateway/confirmation.js";
import type { NotebookEntryRecord } from "../notebook/store.js";
import { splitIntoBubbles } from "../persona/bubbles.js";
import { isThumbnailableRaster } from "../server/app-media-thumb.js";
import type { StickerRecord } from "../stickers/store.js";
import { isSensitiveFilePath } from "../utils/sensitive-path.js";

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".zip": "application/zip",
};

const EXT_BY_MIME: Record<string, string> = {};
for (const [ext, mime] of Object.entries(MIME_BY_EXT)) {
  const baseMime = mime.split(";", 1)[0]!.trim().toLowerCase();
  if (!(baseMime in EXT_BY_MIME)) {
    EXT_BY_MIME[baseMime] = ext;
  }
}

const VALID_DEVICE_PLATFORMS = new Set<AppDeviceSummary["platform"]>([
  "macos",
  "windows",
  "linux",
  "web",
  "ios",
  "android",
]);

const VALID_MEDIA_KINDS = new Set<AppMediaRef["kind"]>([
  "image",
  "gif",
  "sticker",
  "audio",
  "file",
]);

export function normalizeDevicePlatform(raw: string): AppDeviceSummary["platform"] {
  return VALID_DEVICE_PLATFORMS.has(raw as AppDeviceSummary["platform"])
    ? (raw as AppDeviceSummary["platform"])
    : "web";
}

export function normalizeMediaKind(raw: string): AppMediaRef["kind"] {
  return VALID_MEDIA_KINDS.has(raw as AppMediaRef["kind"])
    ? (raw as AppMediaRef["kind"])
    : "file";
}

export function inferMimeFromFilename(filename: string): string {
  const ext = extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function inferExtFromMime(mimeType: string): string {
  const baseMime = mimeType.split(";", 1)[0]!.trim().toLowerCase();
  return EXT_BY_MIME[baseMime] ?? ".bin";
}

export function toAppDeviceSummary(
  rec: AppDeviceRecord,
  opts: { isCurrent: boolean; online: boolean },
): AppDeviceSummary {
  return {
    device_id: rec.deviceId,
    name: rec.name,
    platform: normalizeDevicePlatform(rec.platform),
    app_version: rec.appVersion,
    suite: PQC_SUITE,
    key_fingerprint: rec.keyFingerprint,
    is_current: opts.isCurrent,
    online: opts.online,
    last_ack_seq: rec.lastAckSeq,
    last_seen_at: rec.lastSeenAt,
    created_at: rec.createdAt,
  };
}

export function inferMediaKind(
  mimeType: string,
  filename: string,
  hint?: string,
): AppMediaRef["kind"] {
  if (hint === "sticker") return "sticker";
  const lowerMime = mimeType.toLowerCase();
  const ext = extname(filename).toLowerCase();
  if (lowerMime === "image/gif" || ext === ".gif") return "gif";
  if (lowerMime.startsWith("image/") || [".png", ".jpg", ".jpeg", ".webp"].includes(ext)) {
    return "image";
  }
  if (lowerMime.startsWith("audio/") || [".mp3", ".wav", ".ogg", ".m4a"].includes(ext)) {
    return "audio";
  }
  return "file";
}

export function toAppMediaRef(rec: AppMediaRecord, stickerId?: string): AppMediaRef {
  return {
    media_id: rec.id,
    kind: normalizeMediaKind(rec.kind),
    filename: rec.filename,
    mime_type: rec.mimeType,
    byte_size: rec.byteSize,
    ...(rec.width !== null ? { width: rec.width } : {}),
    ...(rec.height !== null ? { height: rec.height } : {}),
    ...(rec.durationMs !== null ? { duration_ms: rec.durationMs } : {}),
    sha256: rec.sha256,
    has_thumb: rec.thumbPath !== null || isThumbnailableRaster(rec.mimeType),
    ...(stickerId ? { sticker_id: stickerId } : {}),
  };
}

export function resolveOrRegisterLocalMedia(
  appRepo: AppRepo,
  canonicalUserId: string,
  input: {
    sourceType: AppMediaSourceType;
    sourceId: string;
    localPath: string;
    kind?: AppMediaRef["kind"];
    filename?: string;
    mimeType?: string;
    stickerId?: string;
  },
): AppMediaRef | null {
  if (isSensitiveFilePath(input.localPath)) {
    return null;
  }
  const existingList = appRepo.listMediaBySource(canonicalUserId, input.sourceType, input.sourceId);
  const existing = existingList.find((m) => m.localPath === input.localPath);
  if (existing) {
    return toAppMediaRef(existing, input.stickerId);
  }
  if (!existsSync(input.localPath)) {
    return null;
  }
  const st = statSync(input.localPath);
  if (!st.isFile()) {
    return null;
  }
  const filename = input.filename || basename(input.localPath);
  const mimeType = input.mimeType || inferMimeFromFilename(filename);
  const kind = input.kind ?? inferMediaKind(mimeType, filename);
  const bytes = readFileSync(input.localPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  const rec = appRepo.registerMedia({
    canonicalUserId,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    kind,
    filename,
    mimeType,
    byteSize: st.size,
    sha256,
    localPath: input.localPath,
  });
  return toAppMediaRef(rec, input.stickerId);
}

export function normalizeAppChannel(raw: string): AppChannel {
  if (raw === "qq" || raw === "tg" || raw === "app") return raw;
  return "app";
}

export function toAppMessage(
  msg: RawMessageRecord,
  deps: {
    appRepo: AppRepo;
    bubbleCfg: { enabled: boolean; maxPerTurn: number; delimiter: string };
    clientMsgId?: string;
    lookupReplyPreview?: (msgId: string) => string | null;
  },
): AppMessage {
  // Pure read projection: media rows are registered at write time in MessageRepo / migration sidecar.
  const attachments: AppMediaRef[] = [];
  let sourceMediaList: AppMediaRecord[] | null = null;
  for (const att of msg.attachments ?? []) {
    if (typeof att.mediaId === "string" && att.mediaId.trim().length > 0) {
      const rec = deps.appRepo.getMediaById(att.mediaId);
      if (rec) {
        attachments.push(toAppMediaRef(rec));
        continue;
      }
    }
    if (typeof att.localPath === "string" && att.localPath.trim().length > 0) {
      if (sourceMediaList === null) {
        sourceMediaList = deps.appRepo.listMediaBySource(msg.canonicalUserId, "message", msg.id);
      }
      const existing = sourceMediaList.find((m) => m.localPath === att.localPath);
      if (existing) attachments.push(toAppMediaRef(existing));
    }
  }

  const role: AppMessage["role"] =
    msg.role === "user" ? "user" : msg.role === "assistant" ? "assistant" : "system_card";

  const bubbles =
    role === "assistant"
      ? msg.content
        ? splitIntoBubbles(msg.content, deps.bubbleCfg)
        : []
      : msg.content
        ? [msg.content]
        : [];

  const replyPreview =
    msg.replyToId && deps.lookupReplyPreview ? deps.lookupReplyPreview(msg.replyToId) : null;
  const effectiveClientMsgId =
    deps.clientMsgId ??
    (msg.channel === "app" && msg.role === "user" && msg.platformMsgId
      ? msg.platformMsgId
      : undefined);

  return {
    id: msg.id,
    ...(effectiveClientMsgId ? { client_msg_id: effectiveClientMsgId } : {}),
    thread_id: "main",
    role,
    origin_channel: normalizeAppChannel(msg.channel),
    bubbles,
    attachments,
    ...(msg.replyToId && replyPreview
      ? { reply_to: { msg_id: msg.replyToId, preview: replyPreview.slice(0, 120) } }
      : {}),
    created_at: msg.createdAt,
  };
}

function safeParseJson(
  raw: string | null | undefined,
  contextLabel: string,
): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (err) {
    console.warn("[hato-app] malformed JSON in DB", {
      context: contextLabel,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function toAppTaskCard(ticket: TicketRecord): AppTaskCard {
  const mandate = safeParseJson(ticket.mandateJson, `ticket:${ticket.id}:mandateJson`);
  const title = ticket.briefTitle || ticket.id;
  const lowerTitle = title.toLowerCase();
  const isImageGen =
    mandate?.kind === "image_gen" ||
    /生图|绘图|画图|海报|图片生成|image_gen/.test(lowerTitle);
  const isResearch = /搜索|调研|检索|查阅|research/.test(lowerTitle);
  const isCoding =
    ticket.backend !== "builtin-pi" &&
    ticket.backend !== "image-gen" &&
    ticket.backend !== "confirmation";

  const category: AppTaskCard["category"] = isImageGen
    ? "image_gen"
    : isResearch
      ? "research"
      : isCoding
        ? "coding"
        : "general";

  const validStatuses = new Set<AppTaskCard["status"]>([
    "queued",
    "running",
    "awaiting_confirm",
    "needs_input",
    "done",
    "failed",
    "cancelled",
  ]);
  const status: AppTaskCard["status"] =
    ticket.status === "routing" || ticket.status === "pending"
      ? "queued"
      : validStatuses.has(ticket.status as AppTaskCard["status"])
        ? (ticket.status as AppTaskCard["status"])
        : "running";

  const canAbort =
    status === "queued" ||
    status === "running" ||
    status === "needs_input" ||
    status === "awaiting_confirm";

  return {
    ticket_id: ticket.id,
    origin_channel: normalizeAppChannel(ticket.originChannel),
    title,
    category,
    status,
    stage_text: ticket.progressNote || (status === "awaiting_confirm" ? "等待确认" : status),
    can_abort: canAbort,
    started_at: ticket.createdAt,
    updated_at: ticket.updatedAt,
  };
}

export function toAppConfirmCard(ticket: TicketRecord): AppConfirmCard | null {
  const result = safeParseJson(ticket.resultJson, `ticket:${ticket.id}:resultJson`);
  const meta = parseConfirmMetaFromResultJson(ticket.resultJson);
  const hasConfirmPayload =
    ticket.status === "awaiting_confirm" ||
    Boolean(meta.confirmToken) ||
    ticket.backend === "confirmation";
  if (!hasConfirmPayload) return null;

  const status: AppConfirmCard["status"] =
    ticket.status === "awaiting_confirm"
      ? "pending"
      : ticket.status === "done" || ticket.status === "running"
        ? "approved"
        : ticket.status === "cancelled"
          ? "cancelled"
          : "expired";

  const promptText =
    (typeof result?.confirm_action === "string" && result.confirm_action.trim()) ||
    (typeof result?.narration_hint === "string" && result.narration_hint.trim()) ||
    ticket.progressNote ||
    ticket.briefTitle;

  const nestedPayload =
    result?.confirm_payload && typeof result.confirm_payload === "object" && !Array.isArray(result.confirm_payload)
      ? (result.confirm_payload as Record<string, unknown>)
      : result?.self_config_confirm &&
          typeof result.self_config_confirm === "object" &&
          !Array.isArray(result.self_config_confirm)
        ? (result.self_config_confirm as Record<string, unknown>)
        : null;
  const diffSource = nestedPayload?.diff ?? result?.diff;
  const rawDiff = Array.isArray(diffSource) ? diffSource : [];
  const diff: AppConfirmDiffItem[] = [];
  for (const item of rawDiff) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const field =
        typeof rec.field === "string"
          ? rec.field
          : typeof rec.path === "string"
            ? rec.path
            : null;
      if (field) {
        diff.push({
          field,
          before: String(rec.before ?? ""),
          after: String(rec.after ?? ""),
        });
      }
    }
  }

  const rawTier = nestedPayload?.tier ?? result?.tier;
  const tier: 1 | 2 = meta.requireTextToken || rawTier === 2 ? 2 : 1;

  return {
    ticket_id: ticket.id,
    origin_channel: normalizeAppChannel(ticket.originChannel),
    title: ticket.briefTitle,
    tier,
    prompt_text: promptText,
    ...(diff.length > 0 ? { diff } : {}),
    confirm_token: meta.confirmToken ?? "",
    ...(meta.expiresAt ? { expires_at: meta.expiresAt } : {}),
    status,
    created_at: ticket.createdAt,
  };
}

export function toAppFeedItem(rec: AppFeedItemRecord, appRepo: AppRepo): AppFeedItem {
  const attachments: AppMediaRef[] = [];
  let mediaIds: string[] = [];
  try {
    const parsed = JSON.parse(rec.attachmentsJson) as unknown;
    if (Array.isArray(parsed)) {
      mediaIds = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch (err) {
    console.warn("[hato-app] malformed JSON in DB", {
      context: `app_feed_items:${rec.id}:attachmentsJson`,
      error: err instanceof Error ? err.message : String(err),
    });
    mediaIds = [];
  }
  for (const mediaId of mediaIds) {
    const media = appRepo.getMediaById(mediaId);
    if (media) attachments.push(toAppMediaRef(media));
  }
  return {
    id: rec.id,
    kind: rec.kind as AppFeedItem["kind"],
    ...(rec.originChannel ? { origin_channel: normalizeAppChannel(rec.originChannel) } : {}),
    title: rec.title,
    summary: rec.summary,
    body_md: rec.bodyMd,
    attachments,
    ...(rec.relatedMsgId ? { related_msg_id: rec.relatedMsgId } : {}),
    read_at: rec.readAt,
    archived_at: rec.archivedAt,
    created_at: rec.createdAt,
  };
}

export function toAppLibraryItem(entry: NotebookEntryRecord, appRepo: AppRepo): AppLibraryItem {
  const media = entry.imagePath
    ? resolveOrRegisterLocalMedia(appRepo, entry.canonicalUserId, {
        sourceType: "notebook",
        sourceId: entry.id,
        localPath: entry.imagePath,
        mimeType: entry.imageMimeType ?? undefined,
      })
    : null;
  return {
    id: entry.id,
    kind: entry.kind,
    title: entry.title,
    summary: entry.summary,
    ...(entry.reason ? { reason: entry.reason } : {}),
    content_md: entry.content,
    tags: entry.tags,
    media,
    created_at: entry.createdAt,
    updated_at: entry.updatedAt,
  };
}

export function toAppStickerItem(rec: StickerRecord, appRepo: AppRepo): AppStickerItem | null {
  const media = resolveOrRegisterLocalMedia(appRepo, rec.canonicalUserId, {
    sourceType: "sticker",
    sourceId: rec.id,
    localPath: rec.localPath,
    kind: "sticker",
    stickerId: rec.id,
  });
  if (!media) return null;
  return {
    id: rec.id,
    media,
    caption: rec.caption,
    emotions: rec.emotions,
    emoji: rec.emoji ?? null,
    is_animated: rec.mimeType === "image/gif" || media.kind === "gif" || rec.localPath.toLowerCase().endsWith(".gif"),
    use_count: rec.useCount,
    last_used_at: rec.lastUsedAt ?? null,
  };
}

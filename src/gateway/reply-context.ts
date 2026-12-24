import type { HatoRepository, RawMessageRecord } from "../db/repo.js";
import type { ChannelName, InboundBatch, InboundMessage } from "./types.js";

export const REPLY_PREVIEW_MAX_CHARS = 240;
export const QUOTED_ELEMENT_FALLBACK_MAX_CHARS = 400;

/**
 * Split, trim, and deduplicate platform message IDs (preserving order), flattening
 * any already-comma-joined ID strings.
 */
export function normalizePlatformMsgIds(
  ids: readonly (string | null | undefined)[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (!raw) continue;
    for (const token of raw.split(",")) {
      const trimmed = token.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

/**
 * Format an inbound message's primary ID plus any platform-specific reference aliases
 * (such as QQ C2C `msg_idx=REFIDX_...`) for persistence in `raw_messages.platform_msg_id`.
 */
export function formatInboundMessagePlatformMsgId(
  msg: Pick<InboundMessage, "platformMsgId" | "platformMsgAliases">,
): string | null {
  const ids = normalizePlatformMsgIds([msg.platformMsgId, ...(msg.platformMsgAliases ?? [])]);
  return ids.length > 0 ? ids.join(",") : null;
}

/**
 * Format all platform IDs and reference aliases across a debounced InboundBatch so
 * replying to any individual message in the batch resolves back to the persisted row.
 */
export function formatInboundBatchPlatformMsgId(
  batch: Pick<InboundBatch, "platformMsgIds" | "latestPlatformMsgId" | "platformMsgAliases">,
): string | null {
  const ids = normalizePlatformMsgIds([
    ...batch.platformMsgIds,
    batch.latestPlatformMsgId,
    ...(batch.platformMsgAliases ?? []),
  ]);
  return ids.length > 0 ? ids.join(",") : null;
}

export interface ReplyTextResolution {
  text: string | null;
  source: "platform" | "db" | "none";
}

export interface TelegramReplyMessageLike {
  text?: string;
  caption?: string;
}

/**
 * Extract plain/markdown text from a Telegram `reply_to_message` payload.
 */
export function extractTelegramReplyText(
  replyMsg: TelegramReplyMessageLike | null | undefined,
): string | undefined {
  if (!replyMsg) return undefined;
  const raw = replyMsg.text ?? replyMsg.caption;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Resolve the text content of a replied-to message.
 * Prefers the platform-supplied quoted text, then falls back to `raw_messages` by `platform_msg_id`.
 */
export function resolveReplyMessageText(params: {
  channel?: ChannelName;
  replyToPlatformMsgId?: string;
  replyToText?: string;
  repo?: Pick<HatoRepository, "findMessageByPlatformId">;
}): ReplyTextResolution {
  const direct = params.replyToText?.trim();
  if (direct) {
    return { text: direct, source: "platform" };
  }

  if (params.channel && params.replyToPlatformMsgId && params.repo) {
    const record = params.repo.findMessageByPlatformId(
      params.channel,
      params.replyToPlatformMsgId,
    );
    const stored = record?.content?.trim();
    if (stored) {
      return { text: stored, source: "db" };
    }
  }

  return { text: null, source: "none" };
}

function normalizeForReplyCoverage(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\s*\[SPLIT\]\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PURE_SYNTHETIC_MEDIA_TAG_RE = /^(?:\[(?:图片|文件|视频)(?::[^\]]*)?\]\s*)+$/;

/**
 * Checks whether a platform-supplied quoted excerpt (`msg_elements` / `reply_to_message`)
 * is already fully represented in the standard preview of a DB-matched message.
 * Returns `false` when the DB row is a multi-bubble `[SPLIT]` message and the quote pinpoints
 * one specific bubble, or when the excerpt contains text beyond the preview slice (e.g. long
 * messages, nested quotes, or card/attachment metadata).
 */
export function isQuotedTextCoveredByRefPreview(
  quotedText: string,
  refContent: string,
  previewLimit = REPLY_PREVIEW_MAX_CHARS,
  refAttachments?: readonly { kind?: string; filename?: string; summary?: string }[],
): boolean {
  const quotedNorm = normalizeForReplyCoverage(quotedText);
  if (!quotedNorm) return true;
  const refNorm = normalizeForReplyCoverage(refContent);
  if (!refNorm) {
    // Pure media/attachment row in DB already renders `[Attachment ... (path: ...)]` in the reply header;
    // avoid duplicating a bare `[图片: foo.png]` / `[文件: bar.pdf]` placeholder tag.
    if (refAttachments && refAttachments.length > 0 && PURE_SYNTHETIC_MEDIA_TAG_RE.test(quotedNorm)) {
      return true;
    }
    return false;
  }

  const hasMultipleBubbles = /\[SPLIT\]/.test(refContent);
  if (hasMultipleBubbles && quotedNorm.length < refNorm.length * 0.85) {
    return false;
  }

  const refPreview = refNorm.slice(0, previewLimit);
  return refPreview.includes(quotedNorm);
}

export interface InboundReplyPersistencePlan {
  replyToId: string | null;
  content: string;
  matchedRecord: RawMessageRecord | null;
  matchSource: "platform_id" | "quoted_text" | "none";
}

/**
 * Prepares `replyToId` and `content` before inserting an inbound user message into `raw_messages`:
 * 1. Resolves by `replyToPlatformMsgId` when present; preserves `[Quoted message element: ...]`
 *    only when platform `msg_elements` / `replyToText` adds detail not covered by the row preview.
 * 2. On platform-ID miss (e.g. quoting a pre-patch QQ message without stored `REFIDX_`), falls back
 *    to `findMessageByQuotedText` so historical messages still link to their DB row and same-hotzone context.
 * 3. On total DB miss, preserves `[Reply to quoted message: ...]` from `replyToText`.
 */
export function prepareInboundReplyPersistence(
  repo: Pick<HatoRepository, "findMessageByPlatformId"> &
    Partial<Pick<HatoRepository, "findMessageByQuotedText">>,
  params: {
    canonicalUserId: string;
    channel: ChannelName;
    content: string;
    replyToPlatformMsgId?: string;
    replyToText?: string;
  },
): InboundReplyPersistencePlan {
  const replyId = params.replyToPlatformMsgId?.trim() || undefined;
  const quotedText = params.replyToText?.trim() || "";

  const directRef = replyId ? repo.findMessageByPlatformId(params.channel, replyId) : null;
  if (directRef) {
    let content = params.content;
    if (
      quotedText &&
      !isQuotedTextCoveredByRefPreview(
        quotedText,
        directRef.content,
        REPLY_PREVIEW_MAX_CHARS,
        directRef.attachments,
      )
    ) {
      const clipped = quotedText
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, QUOTED_ELEMENT_FALLBACK_MAX_CHARS);
      if (clipped) {
        content = [`[Quoted message element: "${clipped}"]`, params.content]
          .filter(Boolean)
          .join("\n");
      }
    }
    return {
      replyToId: replyId!,
      content,
      matchedRecord: directRef,
      matchSource: "platform_id",
    };
  }

  if (quotedText) {
    const fallbackRef =
      typeof repo.findMessageByQuotedText === "function"
        ? repo.findMessageByQuotedText(params.canonicalUserId, params.channel, quotedText)
        : null;
    if (fallbackRef) {
      let content = params.content;
      if (
        !isQuotedTextCoveredByRefPreview(
          quotedText,
          fallbackRef.content,
          REPLY_PREVIEW_MAX_CHARS,
          fallbackRef.attachments,
        )
      ) {
        const clipped = quotedText
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, QUOTED_ELEMENT_FALLBACK_MAX_CHARS);
        if (clipped) {
          content = [`[Quoted message element: "${clipped}"]`, params.content]
            .filter(Boolean)
            .join("\n");
        }
      }
      return {
        replyToId: fallbackRef.id,
        content,
        matchedRecord: fallbackRef,
        matchSource: "quoted_text",
      };
    }

    const clipped = quotedText
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, QUOTED_ELEMENT_FALLBACK_MAX_CHARS);
    const content = clipped
      ? [`[Reply to quoted message: "${clipped}"]`, params.content].filter(Boolean).join("\n")
      : params.content;
    return {
      replyToId: replyId ?? null,
      content,
      matchedRecord: null,
      matchSource: "none",
    };
  }

  return {
    replyToId: replyId ?? null,
    content: params.content,
    matchedRecord: null,
    matchSource: "none",
  };
}

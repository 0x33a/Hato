import type { ImageContent } from "@earendil-works/pi-ai";
import { GrammyError, HttpError, InlineKeyboard, type Context } from "grammy";
import { logWarn, summarizeError } from "../utils/logger.js";
import {
  convertBufferToModelImage,
  formatTelegramStickerSummary,
  saveInboundMediaBuffer,
  selectTelegramStickerDownloadCandidates,
} from "./media.js";
import { escapeTelegramHtml, markdownToTelegramHtml } from "./tg-markdown.js";
import type { InboundAttachment, OutboundConfirmAction } from "./types.js";

export const TG_MAX_MESSAGE_LENGTH = 4000;
export const TG_CLIENT_TIMEOUT_SECONDS = 60;
const TG_MAX_DOC_BYTES = 20 * 1024 * 1024;

/**
 * Build Telegram `callback_data` for confirmation buttons, staying within Telegram's 64-byte limit.
 */
export function buildConfirmCallbackData(
  approved: boolean,
  ticketId: string,
  confirmToken?: string,
): string {
  const action = approved ? "yes" : "no";
  const base = `hato_confirm:${action}:${ticketId}`;
  if (!confirmToken) return base;
  const candidate = `${base}:${confirmToken}`;
  return Buffer.byteLength(candidate, "utf8") <= 64 ? candidate : base;
}

/**
 * Parse both legacy 3-part (`hato_confirm:yes:<ticketId>`) and 4-part (`hato_confirm:yes:<ticketId>:<token>`)
 * Telegram confirmation callback payloads.
 */
export function parseConfirmCallbackData(
  data: string,
): { approved: boolean; ticketId: string; confirmToken?: string } | null {
  const match = /^hato_confirm:(yes|no):([a-zA-Z0-9_-]+)(?::([a-zA-Z0-9_-]+))?$/.exec(data);
  if (!match) return null;
  return {
    approved: match[1] === "yes",
    ticketId: match[2]!,
    ...(match[3] ? { confirmToken: match[3] } : {}),
  };
}

/**
 * Parse `/sethome [pairing_code]` in a Telegram private message (supports optional @bot suffix).
 */
export function parseSethomeCommand(text: string): { isSethome: boolean; code: string | null } {
  const trimmed = text.trim();
  const match = /^\/sethome(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?$/i.exec(trimmed);
  if (!match) return { isSethome: false, code: null };
  return {
    isSethome: true,
    code: match[1] ? match[1].trim() : null,
  };
}

export function parseTelegramOwnerChatIds(userIds: Array<string | number>): number[] {
  return [
    ...new Set(
      userIds.map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ].sort((a, b) => a - b);
}

export function formatTelegramConfirmCard(
  confirm: OutboundConfirmAction,
  maxLength = TG_MAX_MESSAGE_LENGTH,
): { keyboard: InlineKeyboard; htmlCard: string; plainCard: string } {
  const keyboard = new InlineKeyboard()
    .text(
      confirm.confirmLabel ?? "✅ 确认执行",
      buildConfirmCallbackData(true, confirm.ticketId, confirm.confirmToken),
    )
    .text(
      confirm.cancelLabel ?? "❌ 取消",
      buildConfirmCallbackData(false, confirm.ticketId, confirm.confirmToken),
    );
  const shouldCollapseBody =
    confirm.promptText.length > 500 ||
    /```diff\b/i.test(confirm.promptText) ||
    /(?:^|\n)(?:diff --git |@@ -\d+)/.test(confirm.promptText) ||
    (/(?:^|\n)--- /.test(confirm.promptText) && /(?:^|\n)\+\+\+ /.test(confirm.promptText));
  const bodyHtml = markdownToTelegramHtml(confirm.promptText);
  const renderedBodyHtml = shouldCollapseBody
    ? `<blockquote expandable>${bodyHtml}</blockquote>`
    : bodyHtml;
  const titleHtml = confirm.briefTitle
    ? `<b>任务</b>：${escapeTelegramHtml(confirm.briefTitle)} (<code>${escapeTelegramHtml(confirm.ticketId)}</code>)`
    : `<b>工单</b>：<code>${escapeTelegramHtml(confirm.ticketId)}</code>`;
  const expiryHtml = confirm.requireTextToken ? "\n\n<i>确认口令 5 分钟内有效</i>" : "";
  const htmlCard = `⚠️ <b>高危操作确认</b>\n${titleHtml}\n\n${renderedBodyHtml}${expiryHtml}`;

  const plainTitle = confirm.briefTitle
    ? `任务：${confirm.briefTitle} (${confirm.ticketId})`
    : `工单：${confirm.ticketId}`;
  const plainExpiry = confirm.requireTextToken ? "\n\n（确认口令 5 分钟内有效）" : "";
  const plainCardRaw = `⚠️ 高危操作确认\n${plainTitle}\n\n${confirm.promptText}${plainExpiry}`;
  const plainCard =
    plainCardRaw.length <= maxLength ? plainCardRaw : `${plainCardRaw.slice(0, maxLength - 1)}…`;

  return { keyboard, htmlCard, plainCard };
}

export async function sendTelegramHtmlWithFallback<T>(params: {
  htmlText: string;
  maxLength?: number;
  fallbackLogPrefix: string;
  sendHtml: () => Promise<T>;
  sendPlain: () => Promise<T>;
}): Promise<T> {
  const maxLength = params.maxLength ?? TG_MAX_MESSAGE_LENGTH;
  if (params.htmlText.length <= maxLength) {
    try {
      return await params.sendHtml();
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 400) {
        logWarn("TG", `${params.fallbackLogPrefix}: ${err.description}`);
        return await params.sendPlain();
      }
      throw err;
    }
  }
  return await params.sendPlain();
}

export async function downloadTelegramMediaBuffer(params: {
  fileId: string;
  apiRoot: string;
  botToken: string;
  timeZone: string;
  getFile: (fileId: string) => Promise<{ file_path?: string; file_size?: number }>;
  runWithRetry: <T>(fn: () => Promise<T>) => Promise<T>;
  runWithProxy: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<{ buffer: Buffer; filePath: string } | null> {
  const { fileId, timeZone, getFile, runWithRetry, runWithProxy } = params;
  try {
    const file = await runWithRetry(() => getFile(fileId));
    if (!file.file_path) return null;
    if (typeof file.file_size === "number" && file.file_size > 10 * 1024 * 1024) {
      logWarn("TG", `skipped oversized Telegram file (${file.file_size} bytes): ${file.file_path}`, {
        timeZone,
      });
      return null;
    }

    const apiRoot = params.apiRoot.replace(/\/+$/, "");
    const fileUrl = `${apiRoot}/file/bot${params.botToken}/${file.file_path}`;
    const res = await runWithRetry(async () => {
      const response = await runWithProxy(() =>
        fetch(fileUrl, { signal: AbortSignal.timeout(10_000) }),
      );
      if (response.status === 429 || response.status >= 500) {
        throw new Error(`Telegram media HTTP ${response.status}`);
      }
      return response;
    });
    if (!res.ok) {
      logWarn("TG", `failed to download Telegram media HTTP ${res.status}: ${file.file_path}`, {
        timeZone,
      });
      return null;
    }

    const arr = await res.arrayBuffer();
    return {
      buffer: Buffer.from(arr),
      filePath: file.file_path,
    };
  } catch (err) {
    logWarn("TG", `failed to load Telegram media (${fileId}): ${summarizeError(err)}`, {
      timeZone,
    });
    return null;
  }
}

export function extractTelegramAttachments(ctx: Context): InboundAttachment[] {
  const msg = ctx.message;
  if (!msg) return [];
  const list: InboundAttachment[] = [];

  if (msg.photo && msg.photo.length > 0) {
    list.push({ kind: "image", mimeType: "image/jpeg" });
  }
  if (msg.document) {
    list.push({
      kind: "file",
      filename: msg.document.file_name,
      mimeType: msg.document.mime_type,
    });
  }
  if (msg.voice) {
    list.push({ kind: "audio", mimeType: msg.voice.mime_type });
  }
  if (msg.audio) {
    list.push({
      kind: "audio",
      filename: msg.audio.file_name,
      mimeType: msg.audio.mime_type,
    });
  }
  if (msg.video) {
    list.push({
      kind: "file",
      filename: msg.video.file_name,
      mimeType: msg.video.mime_type,
    });
  }
  if (msg.sticker) {
    list.push({
      kind: "sticker",
      summary: formatTelegramStickerSummary(msg.sticker),
    });
  }
  return list;
}

export async function loadTelegramInboundImages(params: {
  msg: NonNullable<Context["message"]>;
  attachments?: InboundAttachment[];
  dataDir: string;
  downloadFile: (fileId: string) => Promise<{ buffer: Buffer; filePath: string } | null>;
}): Promise<ImageContent[]> {
  const { msg, attachments, dataDir, downloadFile } = params;
  const images: ImageContent[] = [];

  if (msg.sticker) {
    const candidates = selectTelegramStickerDownloadCandidates(msg.sticker);
    for (const candidate of candidates) {
      const downloaded = await downloadFile(candidate.fileId);
      if (!downloaded) continue;
      const img = await convertBufferToModelImage({
        buffer: downloaded.buffer,
        filePath: downloaded.filePath || candidate.fallbackExt,
      });
      if (img) {
        images.push(img);
        const stickerAtt = attachments?.find((a) => a.kind === "sticker" && !a.localPath);
        if (stickerAtt) {
          stickerAtt.localPath = saveInboundMediaBuffer(
            dataDir,
            downloaded.buffer,
            downloaded.filePath || candidate.fallbackExt,
          );
          stickerAtt.tgFileId = msg.sticker.file_id;
          stickerAtt.tgFileUniqueId = msg.sticker.file_unique_id;
          stickerAtt.setName = msg.sticker.set_name;
          stickerAtt.emoji = msg.sticker.emoji;
          stickerAtt.isAnimated = Boolean(msg.sticker.is_animated || msg.sticker.is_video);
        }
        break;
      }
    }
  }

  if (msg.photo && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1]!;
    const downloaded = await downloadFile(largest.file_id);
    if (downloaded) {
      const img = await convertBufferToModelImage({
        buffer: downloaded.buffer,
        filePath: downloaded.filePath || ".jpg",
      });
      if (img) {
        images.push(img);
        const photoAtt = attachments?.find((a) => a.kind === "image" && !a.localPath);
        if (photoAtt) {
          photoAtt.localPath = saveInboundMediaBuffer(
            dataDir,
            downloaded.buffer,
            downloaded.filePath || ".jpg",
          );
        }
      }
    }
  }

  const handleMediaAttachment = async (opts: {
    kind: "file" | "audio";
    fileId: string;
    fileSize?: number;
    fallbackExtOrName: string;
    label: string;
    checkImageMime?: string;
  }) => {
    const targetAtt = attachments?.find(
      (a) => a.kind === opts.kind && !a.localPath && !a.summary,
    );
    if (opts.fileSize && opts.fileSize > TG_MAX_DOC_BYTES) {
      const sizeMb = (opts.fileSize / (1024 * 1024)).toFixed(1);
      const note = `${opts.label}过大 (${sizeMb}MB，超过 Telegram 20MB 下载限制，未能保存本地副本)`;
      if (targetAtt) targetAtt.summary = note;
      logWarn("TG", `skipped oversized inbound ${opts.label} (${opts.fileSize} bytes)`);
      return;
    }
    const downloaded = await downloadFile(opts.fileId);
    if (!downloaded) {
      const note = `${opts.label}下载失败（Telegram Bot API 未返回文件内容，未能保存本地副本）`;
      if (targetAtt) targetAtt.summary = note;
      logWarn("TG", `failed to download inbound ${opts.label}: file_id=${opts.fileId}`);
      return;
    }
    const extOrName = downloaded.filePath || opts.fallbackExtOrName;
    if (targetAtt) {
      targetAtt.localPath = saveInboundMediaBuffer(dataDir, downloaded.buffer, extOrName);
    }
    if (opts.checkImageMime?.startsWith("image/")) {
      const img = await convertBufferToModelImage({
        buffer: downloaded.buffer,
        filePath: extOrName,
      });
      if (img) images.push(img);
    }
  };

  if (msg.document) {
    await handleMediaAttachment({
      kind: "file",
      fileId: msg.document.file_id,
      fileSize: msg.document.file_size,
      fallbackExtOrName: msg.document.file_name || ".bin",
      label: "文件",
      checkImageMime: msg.document.mime_type,
    });
  }

  const audioSource = msg.voice ?? msg.audio;
  if (audioSource) {
    await handleMediaAttachment({
      kind: "audio",
      fileId: audioSource.file_id,
      fileSize: audioSource.file_size,
      fallbackExtOrName: ".ogg",
      label: msg.voice ? "语音" : "音频",
    });
  }

  if (msg.video) {
    await handleMediaAttachment({
      kind: "file",
      fileId: msg.video.file_id,
      fileSize: msg.video.file_size,
      fallbackExtOrName: msg.video.file_name || ".mp4",
      label: "视频",
    });
  }

  return images;
}

export function splitTelegramText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    chunks.push(text.slice(cursor, cursor + limit));
    cursor += limit;
  }
  return chunks;
}

export function randomInt(min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.floor(lo + Math.random() * (hi - lo + 1));
}

const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
]);

/**
 * Determines whether a Telegram API or network error is transient and safe to retry silently.
 */
export function isRetryableTelegramError(err: unknown): boolean {
  if (err instanceof HttpError) {
    return true;
  }
  if (err instanceof GrammyError) {
    return err.error_code === 429 || err.error_code >= 500;
  }

  let cursor: unknown = err;
  for (let depth = 0; depth < 3 && cursor && typeof cursor === "object"; depth++) {
    const rec = cursor as {
      code?: unknown;
      errno?: unknown;
      error_code?: unknown;
      name?: unknown;
      message?: unknown;
      error?: unknown;
      cause?: unknown;
    };
    if (typeof rec.code === "string" && RETRYABLE_NETWORK_CODES.has(rec.code)) {
      return true;
    }
    if (typeof rec.errno === "string" && RETRYABLE_NETWORK_CODES.has(rec.errno)) {
      return true;
    }
    if (typeof rec.error_code === "number" && (rec.error_code === 429 || rec.error_code >= 500)) {
      return true;
    }
    if (typeof rec.name === "string" && (rec.name === "AbortError" || rec.name === "FetchError")) {
      return true;
    }
    if (
      typeof rec.message === "string" &&
      /ECONNRESET|ETIMEDOUT|socket disconnected|socket hang up|network request .* failed|Telegram media HTTP (?:429|5\d\d)|fetch failed/i.test(
        rec.message,
      )
    ) {
      return true;
    }
    cursor = rec.error ?? rec.cause;
  }

  return false;
}

/**
 * Extracts Telegram's server-requested `retry_after` delay (in ms) for HTTP 429 responses.
 */
export function getTelegramRetryAfterMs(err: unknown): number | undefined {
  if (err instanceof GrammyError && err.error_code === 429) {
    const sec = err.parameters?.retry_after;
    if (typeof sec === "number" && Number.isFinite(sec) && sec > 0) {
      return sec * 1000;
    }
  }
  return undefined;
}

export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

import { readFileSync } from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import { validateFetchUrl } from "../persona/web-fetch.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import {
  convertBufferToModelImage,
  detectMediaMimeType,
  saveInboundMediaBuffer,
  saveInboundMediaStream,
} from "./media.js";
import { splitQqMarkdownText } from "./qq-markdown-split.js";
import {
  QQ_INTENT_GROUP_AND_C2C,
  QQ_OP_HEARTBEAT,
  QQ_OP_IDENTIFY,
  QQ_OP_RESUME,
  type QqSendMessageRequest,
  type QqSendMessageResponse,
} from "./qq-client.js";
import type { InboundAttachment, OutboundConfirmAction } from "./types.js";
import {
  extractQqInboundMsgElements as extractQqInboundMsgElementsImpl,
  formatQqMsgElement as formatQqMsgElementImpl,
  type ExtractedQqMsgElements,
  type QqC2CArkData,
  type QqC2CAttachment,
  type QqC2CMsgElement,
} from "./qq-elements.js";

export {
  QQ_MSG_TYPE_ARK,
  QQ_MSG_TYPE_CHAT_HISTORY,
  QQ_MSG_TYPE_PARALLEL,
  QQ_MSG_TYPE_QUOTE,
  QQ_MSG_TYPE_TEXT,
  formatQqArkDataSummary,
  formatQqElementAttachmentNote,
  type ExtractedQqMsgElements,
  type QqC2CArkData,
  type QqC2CAttachment,
  type QqC2CMsgElement,
} from "./qq-elements.js";

export const QQ_MAX_MESSAGE_LENGTH = 2000;
export const MAX_INBOUND_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_MODEL_IMAGE_BYTES = 20 * 1024 * 1024;

export interface QqGatewayPayload {
  op: number;
  d?: unknown;
  s?: number;
  t?: string;
  id?: string;
}

export interface QqC2CMessageScene {
  source?: string;
  callback_data?: string;
  ext?: string[];
}

export interface QqC2CMessageEvent {
  id: string;
  content?: string;
  timestamp?: string;
  message_type?: number;
  message_reference?: {
    message_id?: string;
  };
  message_scene?: QqC2CMessageScene;
  ark?: {
    template_id?: number;
    kv?: Array<{
      key?: string;
      value?: string;
      obj?: Array<{
        obj_kv?: Array<{ key?: string; value?: string }>;
      }>;
    }>;
  };
  ark_data?: QqC2CArkData;
  msg_elements?: QqC2CMsgElement[];
  author?: {
    id?: string;
    user_openid?: string;
    union_openid?: string;
  };
  attachments?: QqC2CAttachment[];
}

export interface PassiveReplyState {
  msgId: string;
  receivedAtMs: number;
}

export interface QqConfirmCardPayloads {
  markdownKeyboardReq: QqSendMessageRequest;
  markdownReq: QqSendMessageRequest;
  arkReq: QqSendMessageRequest;
  plainCard: string;
}

export function inferExtensionFromContentType(mime?: string, filename?: string): string {
  if (filename && /\.[A-Za-z0-9]{1,8}$/.test(filename)) {
    return filename;
  }
  const lower = (mime ?? "").toLowerCase();
  if (lower.includes("pdf")) return ".pdf";
  if (lower.includes("json")) return ".json";
  if (lower.includes("xml")) return ".xml";
  if (lower.includes("zip")) return ".zip";
  if (lower.includes("plain")) return ".txt";
  if (lower.includes("png")) return ".png";
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("gif")) return ".gif";
  return ".bin";
}

export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

/**
 * Extracts readable chat-forward entries from QQ JSON (`com.tencent.multimsg` / `messages`)
 * or XML (`serviceID="35"` / `<msg>`) forward cards.
 */
export function parseQqForwardPayload(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const lines: string[] = [];

      const meta = (parsed.meta as Record<string, unknown> | undefined)?.detail as
        | Record<string, unknown>
        | undefined;
      const news = Array.isArray(meta?.news) ? meta.news : undefined;
      if (news && news.length > 0) {
        const source = typeof meta?.source === "string" ? meta.source : "合并转发聊天记录";
        lines.push(`[${source}]`);
        for (const entry of news.slice(0, 30)) {
          if (entry && typeof entry === "object" && typeof (entry as { text?: unknown }).text === "string") {
            lines.push(`- ${(entry as { text: string }).text.trim()}`);
          }
        }
      }

      const records =
        (Array.isArray(parsed.messages) ? parsed.messages : null) ??
        (Array.isArray(parsed.records) ? parsed.records : null) ??
        (Array.isArray(parsed) ? parsed : null);

      if (records && records.length > 0) {
        if (lines.length === 0) lines.push("[合并转发聊天记录]");
        for (const item of records.slice(0, 50)) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const sender =
            (typeof rec.sender === "string" && rec.sender) ||
            (typeof rec.nickname === "string" && rec.nickname) ||
            (typeof rec.author === "string" && rec.author) ||
            "未知发送者";
          const body =
            (typeof rec.content === "string" && rec.content) ||
            (typeof rec.text === "string" && rec.text) ||
            (typeof rec.message === "string" && rec.message) ||
            "";
          if (body.trim()) {
            lines.push(`${sender}: ${body.trim()}`);
          }
        }
      }

      if (lines.length > 0) {
        return lines.join("\n");
      }
    } catch {
      // fall through to XML/plain checks
    }
  }

  if (/<msg[\s>]/i.test(trimmed) && /(multimsg|serviceID=["']35["']|<title[^>]*>|<summary[^>]*>)/i.test(trimmed)) {
    const titles = [...trimmed.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/gi)]
      .map((m) => decodeXmlEntities(m[1] ?? ""))
      .filter(Boolean);
    const summaries = [...trimmed.matchAll(/<summary[^>]*>([\s\S]*?)<\/summary>/gi)]
      .map((m) => decodeXmlEntities(m[1] ?? ""))
      .filter(Boolean);
    const lines = [...new Set([...titles, ...summaries])];
    if (lines.length > 0) {
      return `[合并转发聊天记录]\n${lines.map((l) => `- ${l}`).join("\n")}`;
    }
  }

  return null;
}

export function formatQqArkSummary(ark: QqC2CMessageEvent["ark"]): string | null {
  if (!ark?.kv?.length) return null;
  const parts: string[] = [];
  for (const item of ark.kv) {
    if (item.value?.trim()) {
      parts.push(item.value.trim());
    }
    for (const obj of item.obj ?? []) {
      const kvs = (obj.obj_kv ?? [])
        .map((kv) => kv.value?.trim())
        .filter((v): v is string => Boolean(v));
      if (kvs.length > 0) parts.push(kvs.join(" · "));
    }
  }
  return parts.length > 0 ? `[卡片消息]\n${parts.join("\n")}` : null;
}

/**
 * Checks whether a QQ outbound message contains Markdown syntax suitable for `msg_type=2`.
 */
export function containsQqMarkdownSyntax(text: string): boolean {
  return /(^|\n)\s{0,3}(#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```)|\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)/.test(
    text,
  );
}

/**
 * Builds the progressive confirmation-card payloads (Markdown+keyboard, Markdown, Ark, plain text).
 */
export function buildQqConfirmCardPayloads(confirm: OutboundConfirmAction): QqConfirmCardPayloads {
  const confirmCommand =
    confirm.confirmCommand ??
    (confirm.requireTextToken && confirm.confirmToken
      ? `确认 ${confirm.ticketId} ${confirm.confirmToken}`
      : `确认 ${confirm.ticketId}`);
  const cancelCommand = confirm.cancelCommand ?? `取消 ${confirm.ticketId}`;
  const confirmLabel = confirm.confirmLabel ?? "✅ 确认执行";
  const cancelLabel = confirm.cancelLabel ?? "❌ 取消";
  const titleLine = confirm.briefTitle
    ? `${confirm.briefTitle} (${confirm.ticketId})`
    : confirm.ticketId;
  const expiryNote = confirm.requireTextToken ? "确认口令 5 分钟内有效。" : "";

  const markdownKeyboardReq: QqSendMessageRequest = {
    msg_type: 2,
    markdown: {
      content: [
        "### ⚠️ 高危操作确认",
        `**任务**：${titleLine}`,
        "",
        confirm.promptText,
        ...(expiryNote ? ["", `> ${expiryNote}`] : []),
        "",
        `> 如客户端未显示按钮，可回复 \`${confirmCommand}\` 或 \`${cancelCommand}\``,
      ].join("\n"),
    },
    keyboard: {
      content: {
        rows: [
          {
            buttons: [
              {
                id: "confirm",
                render_data: {
                  label: confirmLabel,
                  visited_label: confirmLabel,
                  style: 1,
                },
                action: {
                  type: 2,
                  permission: { type: 2 },
                  data: confirmCommand,
                  enter: true,
                },
              },
              {
                id: "cancel",
                render_data: {
                  label: cancelLabel,
                  visited_label: cancelLabel,
                  style: 0,
                },
                action: {
                  type: 2,
                  permission: { type: 2 },
                  data: cancelCommand,
                  enter: true,
                },
              },
            ],
          },
        ],
      },
    },
  };

  const markdownReq: QqSendMessageRequest = {
    msg_type: 2,
    markdown: {
      content: [
        "### ⚠️ 高危操作确认",
        `**任务**：${titleLine}`,
        "",
        confirm.promptText,
        ...(expiryNote ? ["", `> ${expiryNote}`] : []),
        "",
        "请复制回复以下指令：",
        `- 确认执行：\`${confirmCommand}\``,
        `- 取消操作：\`${cancelCommand}\``,
      ].join("\n"),
    },
  };

  const arkListItems: Array<{ obj_kv: Array<{ key: string; value: string }> }> = [
    { obj_kv: [{ key: "desc", value: `任务：${titleLine}` }] },
    { obj_kv: [{ key: "desc", value: confirm.promptText.slice(0, 400) }] },
    ...(expiryNote ? [{ obj_kv: [{ key: "desc", value: expiryNote }] }] : []),
    { obj_kv: [{ key: "desc", value: `确认回复：${confirmCommand}` }] },
    { obj_kv: [{ key: "desc", value: `取消回复：${cancelCommand}` }] },
  ];

  const arkReq: QqSendMessageRequest = {
    msg_type: 3,
    ark: {
      template_id: 23,
      kv: [
        { key: "#DESC#", value: `高危操作确认 · ${titleLine}` },
        { key: "#PROMPT#", value: `高危操作确认：${titleLine}` },
        { key: "#LIST#", obj: arkListItems },
      ],
    },
  };

  const plainCard = [
    "⚠️ 高危操作确认",
    `任务：${titleLine}`,
    "",
    confirm.promptText,
    "",
    ...(expiryNote ? [expiryNote] : []),
    `确认执行：${confirmCommand}`,
    `取消操作：${cancelCommand}`,
  ].join("\n");

  return {
    markdownKeyboardReq,
    markdownReq,
    arkReq,
    plainCard,
  };
}

export function extractQqAuthorOpenId(evt: QqC2CMessageEvent): string {
  return evt.author?.user_openid || evt.author?.union_openid || evt.author?.id || "";
}

/**
 * Parses QQ OpenAPI v2 C2C `message_scene.ext` (`key=value` entries) to extract
 * `msg_idx` (current message reference index) and `ref_msg_idx` (replied-to index).
 * Splits on the first `=` only so Base64 padding (`=` / `==`) in `REFIDX_...` is preserved.
 */
export function parseQqMessageSceneExt(
  ext?: readonly string[],
): { msgIdx?: string; refMsgIdx?: string } {
  if (!Array.isArray(ext) || ext.length === 0) return {};
  let msgIdx: string | undefined;
  let refMsgIdx: string | undefined;
  for (const entry of ext) {
    if (typeof entry !== "string") continue;
    const eqIdx = entry.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = entry.slice(0, eqIdx).trim();
    const value = entry.slice(eqIdx + 1).trim();
    if (!value) continue;
    if (key === "msg_idx") {
      msgIdx = value;
    } else if (key === "ref_msg_idx") {
      refMsgIdx = value;
    }
  }
  return {
    ...(msgIdx ? { msgIdx } : {}),
    ...(refMsgIdx ? { refMsgIdx } : {}),
  };
}

/**
 * Formats a single QQ OpenAPI v2 `MsgElement` into readable context text.
 */
export function formatQqMsgElement(el: QqC2CMsgElement | null | undefined): string | null {
  return formatQqMsgElementImpl(el, {
    cleanFaceTags: cleanQqFaceTags,
    parseForwardPayload: parseQqForwardPayload,
  });
}

/**
 * Extracts decoded quoted-message text (`replyToText`), fallback quoted `msg_idx`, and
 * supplemental notes from QQ OpenAPI v2 `msg_elements` and `ark_data`.
 */
export function extractQqInboundMsgElements(evt: QqC2CMessageEvent): ExtractedQqMsgElements {
  const ids = parseQqMessageSceneExt(evt.message_scene?.ext);
  return extractQqInboundMsgElementsImpl(evt, ids, {
    cleanFaceTags: cleanQqFaceTags,
    parseForwardPayload: parseQqForwardPayload,
  });
}

/**
 * Extracts inbound C2C reference indices from `message_scene.ext` with fallback
 * to quoted `msg_elements[].msg_idx` and legacy `message_reference.message_id`.
 */
export function extractQqInboundReplyIds(
  evt: QqC2CMessageEvent,
): { msgIdx?: string; replyToPlatformMsgId?: string } {
  const { msgIdx, refMsgIdx } = parseQqMessageSceneExt(evt.message_scene?.ext);
  const { replyToElementMsgIdx } = extractQqInboundMsgElements(evt);
  const legacyRef = evt.message_reference?.message_id?.trim() || undefined;
  const replyToPlatformMsgId = refMsgIdx || replyToElementMsgIdx || legacyRef;
  return {
    ...(msgIdx ? { msgIdx } : {}),
    ...(replyToPlatformMsgId ? { replyToPlatformMsgId } : {}),
  };
}

/**
 * Extracts all lookupable platform message IDs from a QQ C2C send response,
 * including both the primary `id` (`ROBOT1.0_...`) and OpenAPI v2 `ext_info.ref_idx` (`REFIDX_...`).
 */
export function extractQqSentPlatformIds(
  resp: QqSendMessageResponse | null | undefined,
): string[] {
  if (!resp) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of [resp.id, resp.ext_info?.ref_idx]) {
    const trimmed = candidate?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function parseQqSethomeCommand(text: string): { isSethome: boolean; code: string | null } {
  const claimMatch = /^\/sethome(?:@\S+)?(?:\s+([A-Za-z0-9_-]+))?\s*$/i.exec(text);
  if (!claimMatch) return { isSethome: false, code: null };
  return { isSethome: true, code: claimMatch[1] ?? null };
}

export function isQqImageAttachmentMeta(att: QqC2CAttachment): boolean {
  return (
    Boolean(att.content_type?.startsWith("image/")) ||
    /\.(png|jpe?g|webp|gif|bmp)$/i.test(att.filename ?? "")
  );
}

export function isQqForwardDocAttachment(att: QqC2CAttachment): boolean {
  const lowerMime = (att.content_type ?? "").toLowerCase();
  const lowerName = (att.filename ?? "").toLowerCase();
  return (
    lowerMime.includes("json") ||
    lowerMime.includes("xml") ||
    lowerName.endsWith(".json") ||
    lowerName.endsWith(".xml") ||
    lowerName.includes("multimsg")
  );
}

export function formatQqOversizedAttachmentSummary(
  sizeBytes: number,
  maxBytes = MAX_INBOUND_FILE_BYTES,
): string {
  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
  const limitMb = Math.round(maxBytes / (1024 * 1024));
  return `附件过大 (${sizeMb}MB，超过 ${limitMb}MB 限制，未能保存本地副本)`;
}

export function buildQqEffectiveInboundText(
  text: string,
  parsedContentForward: string | null,
  forwardNotes: string[],
): string {
  const effectiveTextParts: string[] = [];
  if (text && !parsedContentForward) {
    const cleaned = cleanQqFaceTags(text).trim();
    if (cleaned) {
      effectiveTextParts.push(cleaned);
    }
  }
  if (forwardNotes.length > 0) {
    effectiveTextParts.push(...forwardNotes);
  }
  return effectiveTextParts.join("\n").trim();
}

export function parseQqGatewayPayload(raw: string): QqGatewayPayload | null {
  try {
    return JSON.parse(raw) as QqGatewayPayload;
  } catch {
    return null;
  }
}

export function buildQqGatewayAuthPayload(
  token: string,
  sessionId: string,
  seq: number,
): QqGatewayPayload {
  if (sessionId) {
    return {
      op: QQ_OP_RESUME,
      d: {
        token: `QQBot ${token}`,
        session_id: sessionId,
        seq,
      },
    };
  }
  return {
    op: QQ_OP_IDENTIFY,
    d: {
      token: `QQBot ${token}`,
      intents: QQ_INTENT_GROUP_AND_C2C,
      shard: [0, 1],
    },
  };
}

export function buildQqHeartbeatPayload(seq: number): QqGatewayPayload {
  return {
    op: QQ_OP_HEARTBEAT,
    d: seq > 0 ? seq : null,
  };
}

export async function processQqInboundAttachments(params: {
  rawAttachments: QqC2CAttachment[];
  dataDir: string;
  runWithProxy: <T>(fn: () => Promise<T>) => Promise<T>;
  allowPrivateNetworkUrls?: boolean;
}): Promise<{
  attachments: InboundAttachment[];
  images: ImageContent[];
  forwardNotes: string[];
}> {
  const { rawAttachments, dataDir, runWithProxy } = params;
  const attachments: InboundAttachment[] = [];
  const images: ImageContent[] = [];
  const forwardNotes: string[] = [];

  for (const att of rawAttachments) {
    const isImageByMeta = isQqImageAttachmentMeta(att);
    const item: InboundAttachment = {
      kind: isImageByMeta ? "image" : "file",
      filename: att.filename,
      mimeType: att.content_type,
    };
    attachments.push(item);
    if (!att.url) {
      item.summary = "QQ 网关未提供附件下载链接，未能保存本地副本";
      continue;
    }
    if (typeof att.size === "number" && att.size > MAX_INBOUND_FILE_BYTES) {
      item.summary = formatQqOversizedAttachmentSummary(att.size, MAX_INBOUND_FILE_BYTES);
      logWarn("QQ", `skipped oversized inbound attachment ${att.filename ?? ""} (${att.size} bytes)`);
      continue;
    }

    try {
      const parsedAttUrl = validateFetchUrl(att.url, {
        allowPrivateNetworks: params.allowPrivateNetworkUrls,
      });
      const filenameHint = inferExtensionFromContentType(att.content_type, att.filename);
      const saved = await runWithProxy(async () => {
        const resp = await fetch(parsedAttUrl, { signal: AbortSignal.timeout(60_000) });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const contentLen = Number(resp.headers.get("content-length") ?? "");
        if (Number.isFinite(contentLen) && contentLen > MAX_INBOUND_FILE_BYTES) {
          throw new Error(`attachment exceeds ${MAX_INBOUND_FILE_BYTES} bytes limit`);
        }
        if (resp.body) {
          return saveInboundMediaStream({
            dataDir,
            stream: resp.body as ReadableStream<Uint8Array>,
            maxBytes: MAX_INBOUND_FILE_BYTES,
            extOrFilename: filenameHint,
          });
        }
        const data = Buffer.from(await resp.arrayBuffer());
        if (data.byteLength > MAX_INBOUND_FILE_BYTES) {
          throw new Error(`attachment exceeds ${MAX_INBOUND_FILE_BYTES} bytes limit`);
        }
        const filePath = saveInboundMediaBuffer(dataDir, data, filenameHint);
        return {
          filePath,
          byteLength: data.byteLength,
          headBytes: data.subarray(0, 64),
        };
      });

      item.localPath = saved.filePath;

      const detectedMime = detectMediaMimeType(saved.headBytes, filenameHint);
      const isImage = isImageByMeta || Boolean(detectedMime?.startsWith("image/"));
      if (isImage) {
        item.kind = "image";
        if (detectedMime) {
          item.mimeType = detectedMime;
        }
        if (saved.byteLength <= MAX_MODEL_IMAGE_BYTES) {
          const converted = await convertBufferToModelImage({
            buffer: readFileSync(saved.filePath),
            filePath: filenameHint,
          });
          if (converted) {
            images.push(converted);
          }
        }
      } else if (saved.byteLength <= 512 * 1024 && isQqForwardDocAttachment(att)) {
        const parsedAtt = parseQqForwardPayload(readFileSync(saved.filePath, "utf8"));
        if (parsedAtt) {
          forwardNotes.push(parsedAtt);
        }
      }
    } catch (err) {
      const errSummary = summarizeError(err);
      item.summary = `附件下载失败（${errSummary}，未能保存本地副本）`;
      logWarn(
        "QQ",
        `failed to download inbound ${isImageByMeta ? "image" : "file"} ${att.filename ?? ""}: ${errSummary}`,
      );
    }
  }

  return { attachments, images, forwardNotes };
}

export function splitQqText(text: string, maxLen = QQ_MAX_MESSAGE_LENGTH): string[] {
  return splitQqMarkdownText(text, maxLen);
}

export function cleanQqFaceTags(text: string): string {
  return text.replace(
    /<faceType=\d+,faceId="[^"]*",ext="([^"]*)">/g,
    (_match, rawExt: string) => {
      try {
        const decoded = Buffer.from(rawExt, "base64").toString("utf8");
        const parsed = JSON.parse(decoded) as { text?: unknown };
        if (typeof parsed.text === "string" && parsed.text.trim()) {
          return `[表情:${parsed.text.trim().replace(/^\//, "")}]`;
        }
      } catch {
        // ignore malformed ext payload
      }
      return "[表情]";
    },
  );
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

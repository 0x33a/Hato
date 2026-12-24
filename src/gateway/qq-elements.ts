export const QQ_MSG_TYPE_TEXT = 0;
export const QQ_MSG_TYPE_ARK = 3;
export const QQ_MSG_TYPE_PARALLEL = 101;
export const QQ_MSG_TYPE_CHAT_HISTORY = 102;
export const QQ_MSG_TYPE_QUOTE = 103;

const MAX_MSG_ELEMENT_DEPTH = 4;
const MAX_MSG_ELEMENTS_PER_LEVEL = 30;
const MAX_ASR_NOTE_CHARS = 200;

export interface QqC2CAttachment {
  content_type?: string;
  filename?: string;
  url?: string;
  size?: number;
  width?: number;
  height?: number;
  voice_wav_url?: string;
  asr_refer_text?: string;
}

export interface QqC2CArkData {
  prompt?: string;
  ark_type?: string;
  ark_name?: string;
  fields?: Record<string, unknown>;
}

export interface QqC2CMsgElement {
  msg_idx?: string;
  message_type?: number;
  content?: string;
  attachments?: QqC2CAttachment[];
  ark_data?: QqC2CArkData;
  msg_elements?: QqC2CMsgElement[];
}

export interface QqMsgElementFormatDeps {
  cleanFaceTags: (text: string) => string;
  parseForwardPayload: (raw: string) => string | null;
}

export interface ExtractedQqMsgElements {
  replyToText?: string;
  replyToElementMsgIdx?: string;
  supplementalNotes: string[];
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isRedundantValue(candidate: string, existingNormalized: string, collected: readonly string[]): boolean {
  const norm = collapseWhitespace(candidate);
  if (!norm) return true;
  if (existingNormalized && existingNormalized.includes(norm)) return true;
  return collected.some((item) => {
    const itemNorm = collapseWhitespace(item);
    return itemNorm === norm || itemNorm.includes(norm);
  });
}

function extractFieldText(raw: unknown): string | null {
  if (typeof raw === "string") {
    const cleaned = collapseWhitespace(raw);
    return cleaned || null;
  }
  if (Array.isArray(raw)) {
    const items = raw
      .map((item) => (typeof item === "string" ? collapseWhitespace(item) : ""))
      .filter(Boolean);
    return items.length > 0 ? items.join(", ") : null;
  }
  return null;
}

/**
 * Formats QQ OpenAPI v2 structured `ark_data` cards (message_type=3 or inside `msg_elements`).
 * When `existingText` is provided (e.g. top-level `evt.content` that already includes the card title/prompt),
 * only non-redundant supplemental fields are emitted to avoid duplicate prose.
 */
export function formatQqArkDataSummary(
  arkData: QqC2CArkData | null | undefined,
  existingText?: string,
): string | null {
  if (!arkData || typeof arkData !== "object") return null;

  const existingNorm = existingText ? collapseWhitespace(existingText) : "";
  const label = arkData.ark_name?.trim() || arkData.ark_type?.trim() || "";
  const fields =
    arkData.fields && typeof arkData.fields === "object" && !Array.isArray(arkData.fields)
      ? arkData.fields
      : undefined;

  const collected: string[] = [];
  const prioritizedKeys: Array<{ key: string; prefix?: string }> = [
    { key: "title" },
    { key: "desc" },
    { key: "source", prefix: "来源:" },
    { key: "tag" },
    { key: "tags" },
    { key: "nickname", prefix: "昵称:" },
    { key: "address", prefix: "地址:" },
    { key: "jump_url", prefix: "链接:" },
  ];

  if (fields) {
    for (const { key, prefix } of prioritizedKeys) {
      const value = extractFieldText(fields[key]);
      if (!value) continue;
      if (isRedundantValue(value, existingNorm, collected)) continue;
      collected.push(prefix ? `${prefix}${value}` : value);
    }
  }

  const prompt = typeof arkData.prompt === "string" ? collapseWhitespace(arkData.prompt) : "";
  if (prompt && !isRedundantValue(prompt, existingNorm, collected)) {
    collected.push(prompt);
  }

  if (collected.length === 0) {
    if (!existingNorm && label) {
      return `[卡片消息: ${label}]`;
    }
    return null;
  }

  if (existingNorm) {
    return `[卡片补充${label ? `(${label})` : ""}: ${collected.join(" · ")}]`;
  }
  return `[卡片消息${label ? `: ${label}` : ""}] ${collected.join(" · ")}`;
}

/**
 * Formats an attachment inside a QQ `msg_elements` entry into a compact, readable summary tag.
 */
export function formatQqElementAttachmentNote(att: QqC2CAttachment): string {
  const mime = (att.content_type ?? "").toLowerCase();
  const filename = att.filename?.trim() || "";

  const isVoice =
    mime === "voice" ||
    mime.startsWith("audio/") ||
    Boolean(att.asr_refer_text?.trim()) ||
    Boolean(att.voice_wav_url?.trim());
  if (isVoice) {
    const asr = att.asr_refer_text ? collapseWhitespace(att.asr_refer_text).slice(0, MAX_ASR_NOTE_CHARS) : "";
    if (asr) return `[语音: "${asr}"]`;
    return `[语音${filename ? `: ${filename}` : ""}]`;
  }

  const isImage = mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(filename);
  if (isImage) {
    return `[图片${filename ? `: ${filename}` : ""}]`;
  }

  const isVideo = mime.startsWith("video/") || /\.(mp4|mov|mkv|webm)$/i.test(filename);
  if (isVideo) {
    return `[视频${filename ? `: ${filename}` : ""}]`;
  }

  return `[文件${filename ? `: ${filename}` : ""}]`;
}

/**
 * Recursively formats a single QQ OpenAPI v2 `MsgElement` into readable context text,
 * handling plain text, QQ face tags, forward cards, `ark_data`, attachments/voice ASR,
 * and nested `msg_elements` (with depth and cycle guards).
 */
export function formatQqMsgElement(
  el: QqC2CMsgElement | null | undefined,
  deps: QqMsgElementFormatDeps,
  opts?: {
    depth?: number;
    maxDepth?: number;
    seenIdx?: ReadonlySet<string>;
  },
): string | null {
  if (!el || typeof el !== "object") return null;
  const depth = opts?.depth ?? 0;
  const maxDepth = opts?.maxDepth ?? MAX_MSG_ELEMENT_DEPTH;
  if (depth > maxDepth) return null;

  const seenIdx = new Set(opts?.seenIdx ?? []);
  const elIdx = typeof el.msg_idx === "string" ? el.msg_idx.trim() : "";
  if (elIdx) {
    if (seenIdx.has(elIdx)) return null;
    seenIdx.add(elIdx);
  }

  const parts: string[] = [];
  const rawContent = typeof el.content === "string" ? el.content.trim() : "";
  if (rawContent) {
    const parsedForward = deps.parseForwardPayload(rawContent);
    const cleaned = parsedForward ?? deps.cleanFaceTags(rawContent).trim();
    if (cleaned) {
      parts.push(cleaned);
    }
  }

  const arkNote = formatQqArkDataSummary(el.ark_data, parts.join("\n") || undefined);
  if (arkNote) {
    parts.push(arkNote);
  }

  if (Array.isArray(el.attachments) && el.attachments.length > 0) {
    const attNotes = el.attachments
      .filter((att): att is QqC2CAttachment => Boolean(att && typeof att === "object"))
      .map(formatQqElementAttachmentNote);
    if (attNotes.length > 0) {
      parts.push(attNotes.join(" "));
    }
  }

  if (Array.isArray(el.msg_elements) && el.msg_elements.length > 0 && depth < maxDepth) {
    const nestedEntries: Array<{ text: string; messageType?: number }> = [];
    const seenChildText = new Set<string>();
    for (const child of el.msg_elements.slice(0, MAX_MSG_ELEMENTS_PER_LEVEL)) {
      const childText = formatQqMsgElement(child, deps, {
        depth: depth + 1,
        maxDepth,
        seenIdx,
      });
      if (!childText) continue;
      const norm = collapseWhitespace(childText);
      if (!norm || seenChildText.has(norm)) continue;
      seenChildText.add(norm);
      nestedEntries.push({ text: childText, messageType: child?.message_type });
    }

    if (nestedEntries.length > 0) {
      if (el.message_type === QQ_MSG_TYPE_CHAT_HISTORY) {
        const header = parts.some((p) => p.includes("[合并转发聊天记录]"))
          ? ""
          : "[合并转发聊天记录]\n";
        parts.push(`${header}${nestedEntries.map((entry) => `- ${entry.text}`).join("\n")}`);
      } else {
        for (const entry of nestedEntries) {
          if (entry.messageType === QQ_MSG_TYPE_QUOTE) {
            parts.push(`[内嵌引用: ${collapseWhitespace(entry.text)}]`);
          } else {
            parts.push(entry.text);
          }
        }
      }
    }
  }

  const deduped: string[] = [];
  const seenPart = new Set<string>();
  for (const part of parts) {
    const norm = collapseWhitespace(part);
    if (!norm || seenPart.has(norm)) continue;
    seenPart.add(norm);
    deduped.push(part);
  }

  return deduped.length > 0 ? deduped.join("\n") : null;
}

/**
 * Extracts quoted-message text (`replyToText`), fallback quoted `msg_idx`, and any non-quote
 * supplemental notes (e.g. `102` chat history, `101` parallel elements, `ark_data`) from a
 * QQ OpenAPI v2 C2C event.
 */
export function extractQqInboundMsgElements(
  evt: {
    content?: string;
    message_type?: number;
    ark_data?: QqC2CArkData;
    msg_elements?: QqC2CMsgElement[];
  },
  ids: { msgIdx?: string; refMsgIdx?: string },
  deps: QqMsgElementFormatDeps,
): ExtractedQqMsgElements {
  const cleanedEvtContent = evt.content ? deps.cleanFaceTags(evt.content.trim()).trim() : "";
  const cleanedEvtNorm = collapseWhitespace(cleanedEvtContent);
  const rawElements = Array.isArray(evt.msg_elements) ? evt.msg_elements : [];

  const quotedElements: QqC2CMsgElement[] = [];
  const nonQuotedElements: QqC2CMsgElement[] = [];

  for (const el of rawElements.slice(0, MAX_MSG_ELEMENTS_PER_LEVEL)) {
    if (!el || typeof el !== "object") continue;
    const elIdx = typeof el.msg_idx === "string" ? el.msg_idx.trim() : "";

    // Never treat the current message's own element as the quoted target.
    if (ids.msgIdx && elIdx && elIdx === ids.msgIdx) {
      nonQuotedElements.push(el);
      continue;
    }

    const isQuoted =
      Boolean(ids.refMsgIdx && elIdx === ids.refMsgIdx) ||
      evt.message_type === QQ_MSG_TYPE_QUOTE ||
      el.message_type === QQ_MSG_TYPE_QUOTE ||
      (Boolean(ids.refMsgIdx) &&
        !elIdx &&
        evt.message_type !== QQ_MSG_TYPE_CHAT_HISTORY &&
        evt.message_type !== QQ_MSG_TYPE_PARALLEL);

    if (isQuoted) {
      quotedElements.push(el);
    } else {
      nonQuotedElements.push(el);
    }
  }

  let replyToElementMsgIdx: string | undefined;
  const quotedTexts: string[] = [];
  const seenQuoted = new Set<string>();
  for (const el of quotedElements) {
    const elIdx = typeof el.msg_idx === "string" ? el.msg_idx.trim() : "";
    if (!replyToElementMsgIdx && elIdx && elIdx !== ids.msgIdx) {
      replyToElementMsgIdx = elIdx;
    }
    const formatted = formatQqMsgElement(el, deps);
    if (!formatted) continue;
    const norm = collapseWhitespace(formatted);
    if (!norm || seenQuoted.has(norm)) continue;
    seenQuoted.add(norm);
    quotedTexts.push(formatted);
  }
  const replyToText = quotedTexts.length > 0 ? quotedTexts.join("\n") : undefined;

  const supplementalNotes: string[] = [];
  if (nonQuotedElements.length > 0) {
    const extraLines: string[] = [];
    const seenExtra = new Set<string>();
    for (const el of nonQuotedElements) {
      const formatted = formatQqMsgElement(el, deps);
      if (!formatted) continue;
      const norm = collapseWhitespace(formatted);
      if (!norm || norm === cleanedEvtNorm || seenExtra.has(norm)) continue;
      seenExtra.add(norm);
      extraLines.push(formatted);
    }
    if (extraLines.length > 0) {
      if (evt.message_type === QQ_MSG_TYPE_CHAT_HISTORY) {
        supplementalNotes.push(
          `[合并转发聊天记录]\n${extraLines.map((line) => `- ${line}`).join("\n")}`,
        );
      } else {
        supplementalNotes.push(...extraLines);
      }
    }
  }

  const topArkDataNote = formatQqArkDataSummary(evt.ark_data, cleanedEvtContent || undefined);
  if (topArkDataNote) {
    supplementalNotes.push(topArkDataNote);
  }

  return {
    ...(replyToText ? { replyToText } : {}),
    ...(replyToElementMsgIdx ? { replyToElementMsgIdx } : {}),
    supplementalNotes,
  };
}

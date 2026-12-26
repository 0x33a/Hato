import { BookmarkPlus, Check, Copy, CornerUpLeft, Download } from "lucide-react";
import { useEffect, useState } from "react";
import type { AppMessage } from "@hato/protocol";
import { formatMessageTimestamp, splitMarkdownCodeBlocks } from "../lib/format.js";
import { useAppData } from "../state/AppDataContext.js";
import { useConnection } from "../state/ConnectionContext.js";
import { useHatoUi } from "../state/UiContext.js";
import { MediaImage } from "./MediaImage.js";

interface MessageBubbleRowProps {
  message: AppMessage;
  showTimestamp: boolean;
}

function AudioAttachmentPlayer({ mediaId, filename }: { mediaId: string; filename: string }) {
  const { api, sessionVersion } = useConnection();
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (!api) return;
    void api
      .resolveMediaUrl(mediaId)
      .then((url) => {
        if (active) setSrc(url);
      })
      .catch(() => {
        if (active) setSrc(null);
      });
    return () => {
      active = false;
    };
  }, [api, mediaId, sessionVersion]);

  return (
    <div className="flex max-w-[280px] flex-col gap-1.5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
      {src ? (
        <audio
          controls
          preload="metadata"
          src={src}
          onError={() => setSrc(null)}
          className="h-8 w-full max-w-[250px]"
        />
      ) : (
        <div className="h-8 w-[200px] animate-pulse rounded-lg bg-[var(--panel)]" />
      )}
      <span className="truncate text-[11px] text-[var(--text-secondary)]">{filename}</span>
    </div>
  );
}

function CodeCard({ lang, content }: { lang?: string; content: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    await navigator.clipboard.writeText(content).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };
  return (
    <div className="my-1.5 overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--rail)]">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
        <span className="font-mono">{lang || "code"}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition hover:bg-[var(--surface)] hover:text-[var(--text)]"
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          <span>{copied ? "已复制" : "复制代码"}</span>
        </button>
      </div>
      <pre className="hato-scroll overflow-x-auto p-3 font-mono text-xs leading-relaxed text-[var(--text)]">
        <code>{content}</code>
      </pre>
    </div>
  );
}

function FileAttachmentChip({ mediaId, filename }: { mediaId: string; filename: string }) {
  const { api, bridge } = useConnection();
  const { pushToast } = useHatoUi();
  const [downloading, setDownloading] = useState(false);

  const handleDownload = async () => {
    if (!api || downloading) return;
    setDownloading(true);
    try {
      const url = await api.resolveMediaUrl(mediaId, { variant: "orig" });
      const saved = await bridge.media.saveToDisk(mediaId, filename || "attachment", url);
      if (saved && bridge.kind === "tauri-desktop") {
        pushToast("文件已保存", "success");
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "下载文件失败", "danger");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <button
      type="button"
      disabled={downloading}
      onClick={() => void handleDownload()}
      className="inline-flex max-w-[280px] items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text)] transition hover:border-[var(--border-strong)] hover:bg-[var(--panel)] disabled:opacity-50"
    >
      <Download className="size-3.5 shrink-0 text-[var(--text-secondary)]" />
      <span className="truncate">{downloading ? "下载中…" : filename}</span>
    </button>
  );
}

export function MessageBubbleRow({ message, showTimestamp }: MessageBubbleRowProps) {
  const { setReplyTo, setLightboxMedia, pushToast } = useHatoUi();
  const { api } = useConnection();
  const { refreshLibrary } = useAppData();
  const [copied, setCopied] = useState(false);

  const isUser = message.role === "user";
  const isSystem = message.role === "system_card";
  const fullText = message.bubbles.join("\n\n");
  const channelBadge =
    message.origin_channel === "qq" ? "QQ" : message.origin_channel === "tg" ? "TG" : null;

  const handleCopy = async () => {
    if (!fullText) return;
    await navigator.clipboard.writeText(fullText).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const handleSaveToLibrary = async () => {
    if (!api || (!fullText && message.attachments.length === 0)) return;
    try {
      await api.createLibraryItem({
        title: fullText.slice(0, 28) || "对话摘录",
        summary: fullText.slice(0, 120) || "从对话收藏",
        reason: "用户手动收藏",
        content: fullText,
        media_id: message.attachments[0]?.media_id,
      });
      await refreshLibrary();
      pushToast("已存入小本本", "success");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "收藏失败", "danger");
    }
  };

  return (
    <div
      className={`flex flex-col gap-2 ${
        isUser ? "hato-anim-msg-user" : "hato-anim-msg-assistant"
      }`}
    >
      {showTimestamp && (
        <div className="my-2 flex items-center justify-center gap-2 text-[11px] text-[var(--text-muted)]">
          <span>{formatMessageTimestamp(message.created_at)}</span>
        </div>
      )}

      {isSystem ? (
        <div className="mx-auto max-w-[90%] rounded-2xl border border-[var(--border)] bg-[var(--panel)] px-3.5 py-2 text-xs text-[var(--text-secondary)]">
          {fullText}
        </div>
      ) : (
        <div
          className={`group flex items-end gap-2 ${isUser ? "flex-row-reverse" : "flex-row"}`}
        >
          <div
            className={`flex max-w-[82%] flex-col gap-1.5 sm:max-w-[74%] ${
              isUser ? "items-end" : "items-start"
            }`}
          >
            {isUser && channelBadge && (
              <span
                title={`来自 ${channelBadge}`}
                className="mr-1.5 rounded-md border border-[var(--border)] bg-[var(--surface)]/80 px-1.5 py-0.5 font-mono text-[10px] leading-none text-[var(--text-muted)]"
              >
                {channelBadge}
              </span>
            )}
            {message.reply_to && (
              <div className="max-w-full truncate rounded-xl border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
                引用：{message.reply_to.preview}
              </div>
            )}

            {message.bubbles.map((bubble, idx) => {
              const segments = isUser
                ? [{ type: "text" as const, content: bubble }]
                : splitMarkdownCodeBlocks(bubble);
              return (
                <div
                  key={`${message.id}-b-${idx}`}
                  className={
                    isUser
                      ? "rounded-[20px] bg-[var(--user-bg)] px-4 py-2 text-[length:var(--hato-chat-font-size)] leading-[1.54] text-[var(--user-text)]"
                      : "rounded-[20px] border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-[length:var(--hato-chat-font-size)] leading-[1.58] text-[var(--text)]"
                  }
                >
                  {segments.map((seg, sIdx) =>
                    seg.type === "code" ? (
                      <CodeCard key={sIdx} lang={seg.lang} content={seg.content} />
                    ) : (
                      <div key={sIdx} className="whitespace-pre-wrap break-words">
                        {seg.content}
                      </div>
                    ),
                  )}
                </div>
              );
            })}

            {message.attachments.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {message.attachments.map((att) =>
                  att.kind === "image" || att.kind === "gif" || att.kind === "sticker" ? (
                    <MediaImage
                      key={att.media_id}
                      mediaId={att.media_id}
                      alt={att.filename}
                      variant={att.kind === "image" && att.has_thumb ? "thumb" : undefined}
                      onClick={() => setLightboxMedia(att)}
                      className={`cursor-pointer rounded-2xl object-cover transition hover:opacity-92 ${
                        att.kind === "sticker" ? "max-h-36 max-w-36" : "max-h-72 max-w-[300px]"
                      }`}
                    />
                  ) : att.kind === "audio" ? (
                    <AudioAttachmentPlayer
                      key={att.media_id}
                      mediaId={att.media_id}
                      filename={att.filename}
                    />
                  ) : (
                    <FileAttachmentChip
                      key={att.media_id}
                      mediaId={att.media_id}
                      filename={att.filename}
                    />
                  ),
                )}
              </div>
            )}
          </div>

          {/* Hover actions (strictly compact within row height) */}
          <div className="mb-1 hidden shrink-0 translate-y-0.5 items-center gap-0.5 opacity-0 transition-all duration-150 group-hover:translate-y-0 group-hover:opacity-100 md:flex">
            <button
              type="button"
              title="引用"
              aria-label="引用消息"
              onClick={() =>
                setReplyTo({
                  msg_id: message.id,
                  preview: (fullText || message.attachments[0]?.filename || "附件").slice(0, 80),
                })
              }
              className="flex size-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--surface)] hover:text-[var(--text)]"
            >
              <CornerUpLeft className="size-3.5" />
            </button>
            {fullText && (
              <button
                type="button"
                title="复制"
                aria-label="复制消息"
                onClick={() => void handleCopy()}
                className="flex size-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--surface)] hover:text-[var(--text)]"
              >
                {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              </button>
            )}
            {!isUser && (
              <button
                type="button"
                title="存入小本本"
                aria-label="存入小本本"
                onClick={() => void handleSaveToLibrary()}
                className="flex size-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--surface)] hover:text-[var(--text)]"
              >
                <BookmarkPlus className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

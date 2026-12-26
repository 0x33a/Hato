import {
  ArrowUp,
  Camera,
  Loader2,
  PanelRight,
  Plus,
  Smile,
  Square,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import type { AppMediaRef } from "@hato/protocol";
import { useAppData } from "../state/AppDataContext.js";
import { useConnection } from "../state/ConnectionContext.js";
import { useHatoUi } from "../state/UiContext.js";
import { AudioRecorderButton } from "./AudioRecorderButton.js";
import { MediaImage } from "./MediaImage.js";
import { MessageBubbleRow } from "./MessageBubbleRow.js";
import { StickerDrawer } from "./StickerDrawer.js";

export function ChatView() {
  const {
    replyTo,
    setReplyTo,
    panelOpen,
    setPanelOpen,
    pushToast,
  } = useHatoUi();
  const { companionName, companionAvatarMediaId, connState, api, bridge } = useConnection();
  const {
    messages,
    hasMoreMessages,
    loadingMore,
    loadOlderMessages,
    activeTurn,
    sendMessage,
    stopActiveTurn,
    pendingConfirmations,
  } = useAppData();

  const [draft, setDraftState] = useState<string>(() => {
    try {
      return sessionStorage.getItem("hato.app.draft") ?? "";
    } catch {
      return "";
    }
  });
  const setDraft = (next: string) => {
    setDraftState(next);
    try {
      if (next) sessionStorage.setItem("hato.app.draft", next);
      else sessionStorage.removeItem("hato.app.draft");
    } catch {
      // Ignore storage error.
    }
  };
  const [pendingMedia, setPendingMedia] = useState<AppMediaRef[]>([]);
  const addPendingMedia = (m: AppMediaRef) => setPendingMedia((prev) => [...prev, m]);
  const removePendingMedia = (mediaId: string) =>
    setPendingMedia((prev) => prev.filter((m) => m.media_id !== mediaId));

  const submitMessage = async (opts?: { stickerId?: string }) => {
    const stickerId = opts?.stickerId;
    const ok = await sendMessage({
      text: stickerId ? undefined : draft,
      media: stickerId ? undefined : pendingMedia,
      stickerId,
      replyTo,
    });
    if (ok) {
      if (!stickerId) {
        setDraft("");
        setPendingMedia([]);
      }
      setReplyTo(null);
    }
  };

  const [stickerOpen, setStickerOpen] = useState(false);
  const [stickerAnchor, setStickerAnchor] = useState<DOMRect | null>(null);
  const [uploading, setUploading] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stuckBottomRef = useRef(true);
  const didInitialScrollRef = useRef(false);

  // Auto-grow composer textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(132, Math.max(24, el.scrollHeight))}px`;
  }, [draft]);

  // Keep scrolled to bottom when near bottom (snap on mount, glide on new messages)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stuckBottomRef.current) return;
    if (!didInitialScrollRef.current) {
      el.scrollTop = el.scrollHeight;
      didInitialScrollRef.current = true;
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
  }, [messages.length, activeTurn?.streaming_bubble, activeTurn?.committed_bubbles.length]);

  const handleUploadFiles = async (files: FileList | File[]) => {
    if (!api) return;
    const list = Array.from(files);
    if (list.length === 0) return;
    setUploading(true);
    try {
      for (const file of list) {
        const ref = await api.uploadMedia(file, "chat");
        addPendingMedia(ref);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "上传失败", "danger");
    } finally {
      setUploading(false);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      void handleUploadFiles(files);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (e.dataTransfer?.files?.length) {
      void handleUploadFiles(e.dataTransfer.files);
    }
  };

  const canSend = (draft.trim().length > 0 || pendingMedia.length > 0) && !uploading;

  return (
    <div
      className="relative flex h-full min-h-0 flex-1 flex-col bg-[var(--canvas)]"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
    >
      {/* Unified 48px header aligned with IconRail traffic-light zone & AgentPanel */}
      <header
        data-tauri-drag-region
        className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)]/70 bg-[var(--canvas)]/95 px-4 backdrop-blur-md sm:px-5"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-full border border-[var(--border)] bg-[var(--surface)] text-[11px] font-medium text-[var(--accent)]">
            {companionAvatarMediaId ? (
              <MediaImage
                mediaId={companionAvatarMediaId}
                alt={companionName}
                className="size-full object-cover"
              />
            ) : (
              <span>鸠</span>
            )}
          </div>
          <span className="truncate text-[14px] font-medium text-[var(--text)]">
            {companionName}
          </span>
          {(activeTurn || connState === "reconnecting" || connState === "connecting") && (
            <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
              {connState === "reconnecting"
                ? "重连中…"
                : connState === "connecting"
                  ? "连接中…"
                  : activeTurn?.label || "思考中…"}
            </span>
          )}
        </div>

        <div data-tauri-drag-region className="h-full flex-1" />

        {!panelOpen && (
          <button
            type="button"
            aria-label="展开状态面板"
            title="展开状态面板"
            onClick={() => setPanelOpen(true)}
            className="relative flex size-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--surface)] hover:text-[var(--text)] active:scale-95"
          >
            <PanelRight className="size-[17px]" strokeWidth={1.7} />
            {pendingConfirmations.length > 0 && (
              <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-[var(--amber)]" />
            )}
          </button>
        )}
      </header>

      {/* Center timeline */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stuckBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
        className="hato-scroll flex-1 overflow-y-auto px-4 pt-5 pb-36 md:pb-32"
      >
        <div className="mx-auto flex w-full max-w-[720px] flex-col gap-3">
          {hasMoreMessages && (
            <div className="flex justify-center py-1">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void loadOlderMessages()}
                className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 text-[11px] text-[var(--text-secondary)] transition hover:text-[var(--text)] disabled:opacity-50"
              >
                {loadingMore && <Loader2 className="size-3 animate-spin" />}
                <span>{loadingMore ? "加载中…" : "加载更早消息"}</span>
              </button>
            </div>
          )}

          {messages.length === 0 && !activeTurn && (
            <div className="py-24 text-center text-xs text-[var(--text-muted)]">
              还没有对话消息
            </div>
          )}

          {messages.map((msg, idx) => {
            const prev = messages[idx - 1];
            const showTs =
              !prev ||
              msg.created_at - prev.created_at > 5 * 60_000 ||
              prev.origin_channel !== msg.origin_channel;
            return (
              <MessageBubbleRow
                key={msg.client_msg_id || msg.id}
                message={msg}
                showTimestamp={showTs}
              />
            );
          })}

          {activeTurn && (
            <div className="flex flex-col items-start gap-1.5">
              {activeTurn.committed_bubbles.map((text, idx) => (
                <div
                  key={`stream-${idx}`}
                  className="hato-anim-msg-assistant max-w-[82%] rounded-[20px] border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-[length:var(--hato-chat-font-size)] leading-[1.58] text-[var(--text)] sm:max-w-[74%]"
                >
                  <div className="whitespace-pre-wrap break-words">{text}</div>
                </div>
              ))}
              {activeTurn.streaming_bubble ? (
                <div className="hato-anim-msg-assistant max-w-[82%] rounded-[20px] border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-[length:var(--hato-chat-font-size)] leading-[1.58] text-[var(--text)] sm:max-w-[74%]">
                  <div className="whitespace-pre-wrap break-words">
                    {activeTurn.streaming_bubble}
                  </div>
                </div>
              ) : (
                <div className="hato-anim-msg-assistant inline-flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-xs text-[var(--text-secondary)]">
                  <span className="inline-flex items-center gap-1" aria-hidden="true">
                    <span className="hato-typing-dot size-1.5 rounded-full bg-[var(--accent)]" style={{ animationDelay: "0ms" }} />
                    <span className="hato-typing-dot size-1.5 rounded-full bg-[var(--accent)]" style={{ animationDelay: "160ms" }} />
                    <span className="hato-typing-dot size-1.5 rounded-full bg-[var(--accent)]" style={{ animationDelay: "320ms" }} />
                  </span>
                  <span>{activeTurn.label || "正在思考"}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Floating bottom pill composer with subtle bottom fade */}
      <div className="pointer-events-none absolute inset-x-0 bottom-[62px] z-20 bg-gradient-to-t from-[var(--canvas)] via-[var(--canvas)]/88 to-transparent px-3 pt-6 pb-2 md:bottom-0 md:px-5 md:pb-5">
        <div className="pointer-events-auto mx-auto flex w-full max-w-[720px] flex-col gap-2">
          {(replyTo || pendingMedia.length > 0) && (
            <div className="flex flex-wrap items-center gap-2 px-1">
              {replyTo && (
                <div className="hato-glass inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1 text-[11px] text-[var(--text-secondary)]">
                  <span className="truncate">引用：{replyTo.preview}</span>
                  <button
                    type="button"
                    aria-label="取消引用"
                    onClick={() => setReplyTo(null)}
                    className="rounded-full p-0.5 hover:bg-[var(--surface)] hover:text-[var(--text)]"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              )}
              {pendingMedia.map((m) => (
                <div
                  key={m.media_id}
                  className="hato-glass inline-flex max-w-[200px] items-center gap-1.5 rounded-full px-3 py-1 text-[11px] text-[var(--text)]"
                >
                  <span className="truncate">{m.filename}</span>
                  <button
                    type="button"
                    aria-label="移除附件"
                    onClick={() => removePendingMedia(m.media_id)}
                    className="rounded-full p-0.5 text-[var(--text-secondary)] hover:text-[var(--text)]"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="hato-glass flex items-end gap-2 rounded-[26px] px-2.5 py-2 shadow-[var(--shadow-float)] transition-[border-color,box-shadow] duration-150 focus-within:border-[var(--border-strong)]">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) void handleUploadFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              aria-label="添加附件"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              className="flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--surface)] hover:text-[var(--text)] active:scale-95 disabled:opacity-50"
            >
              {uploading ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
            </button>

            {bridge.system.captureScreen && (
              <button
                type="button"
                aria-label="截图发送"
                title="交互式截图"
                disabled={uploading}
                onClick={() => {
                  void bridge.system
                    .captureScreen?.()
                    .then((shot) => {
                      if (!shot) return;
                      const file = new File([shot.bytes as Uint8Array<ArrayBuffer>], shot.filename, {
                        type: shot.mimeType,
                      });
                      return handleUploadFiles([file]);
                    })
                    .catch((err) => {
                      pushToast(err instanceof Error ? err.message : "截图失败", "danger");
                    });
                }}
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--surface)] hover:text-[var(--text)] active:scale-95 disabled:opacity-50"
              >
                <Camera className="size-4" strokeWidth={1.7} />
              </button>
            )}

            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (canSend) void submitMessage();
                }
              }}
              placeholder="消息"
              className="hato-scroll max-h-[132px] min-h-[24px] flex-1 resize-none bg-transparent py-1 text-[length:var(--hato-chat-font-size)] leading-snug text-[var(--text)] outline-none placeholder:text-[var(--text-muted)]"
            />

            <AudioRecorderButton
              disabled={uploading}
              onRecorded={(file) => void handleUploadFiles([file])}
              onError={(msg) => pushToast(msg, "danger")}
            />

            <button
              type="button"
              aria-label="表情包"
              onClick={(e) => {
                setStickerAnchor(e.currentTarget.getBoundingClientRect());
                setStickerOpen((v) => !v);
              }}
              className="flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--surface)] hover:text-[var(--text)] active:scale-95"
            >
              <Smile className="size-4" />
            </button>

            {activeTurn ? (
              <button
                type="button"
                aria-label="停止回复"
                onClick={stopActiveTurn}
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-elevated)] text-[var(--text)] transition-all duration-150 hover:bg-[var(--border-strong)] active:scale-95"
              >
                <Square className="size-3 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                aria-label="发送消息"
                disabled={!canSend}
                onClick={() => void submitMessage()}
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--user-bg)] text-[var(--user-text)] transition-all duration-150 hover:bg-[var(--user-bg-hover)] active:scale-95 disabled:opacity-40"
              >
                <ArrowUp className="size-4" />
              </button>
            )}
          </div>
        </div>
      </div>

      <StickerDrawer
        open={stickerOpen}
        anchorRect={stickerAnchor}
        onClose={() => setStickerOpen(false)}
        onPick={(stickerId) => void submitMessage({ stickerId })}
      />
    </div>
  );
}

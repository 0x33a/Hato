import {
  ArrowUp,
  Check,
  Loader2,
  Menu,
  Plus,
  Smile,
  Square,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import type { AppChannel, AppMediaRef } from "@hato/protocol";
import { useAppData } from "../state/AppDataContext.js";
import { useConnection } from "../state/ConnectionContext.js";
import { useHatoUi } from "../state/UiContext.js";
import { MessageBubbleRow } from "./MessageBubbleRow.js";
import { PortalPopover } from "./PortalPopover.js";
import { StickerDrawer } from "./StickerDrawer.js";

const FILTER_OPTIONS: Array<{ value: AppChannel | "all"; label: string }> = [
  { value: "all", label: "全部渠道" },
  { value: "app", label: "仅 App" },
  { value: "qq", label: "仅 QQ" },
  { value: "tg", label: "仅 TG" },
];

export function ChatView() {
  const {
    channelFilter,
    setChannelFilter,
    replyTo,
    setReplyTo,
    panelOpen,
    setPanelOpen,
    pushToast,
  } = useHatoUi();
  const { companionName, api } = useConnection();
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

  const [filterOpen, setFilterOpen] = useState(false);
  const [filterAnchor, setFilterAnchor] = useState<DOMRect | null>(null);
  const [stickerOpen, setStickerOpen] = useState(false);
  const [stickerAnchor, setStickerAnchor] = useState<DOMRect | null>(null);
  const [uploading, setUploading] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stuckBottomRef = useRef(true);

  const visibleMessages = useMemo(
    () =>
      channelFilter === "all"
        ? messages
        : messages.filter((m) => m.origin_channel === channelFilter),
    [messages, channelFilter],
  );

  // Auto-grow composer textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(132, Math.max(24, el.scrollHeight))}px`;
  }, [draft]);

  // Keep scrolled to bottom when near bottom
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stuckBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [visibleMessages.length, activeTurn?.streaming_bubble, activeTurn?.committed_bubbles.length]);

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
  const activeFilterLabel =
    FILTER_OPTIONS.find((f) => f.value === channelFilter)?.label ?? "对话";

  return (
    <div
      className="relative flex h-full min-h-0 flex-1 flex-col bg-[var(--canvas)]"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
    >
      {/* Floating top glass pills */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between px-4 pt-3.5 sm:px-5">
        <button
          type="button"
          onClick={(e) => {
            setFilterAnchor(e.currentTarget.getBoundingClientRect());
            setFilterOpen((v) => !v);
          }}
          className="hato-glass pointer-events-auto inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-[var(--text)] transition hover:border-[var(--border-strong)]"
        >
          <Menu className="size-3.5 text-[var(--text-secondary)]" />
          <span>{channelFilter === "all" ? "对话" : activeFilterLabel}</span>
        </button>

        <div data-tauri-drag-region className="pointer-events-auto flex-1 self-stretch" />

        {!panelOpen && (
          <button
            type="button"
            onClick={() => setPanelOpen(true)}
            className="hato-glass pointer-events-auto inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-[var(--text)] transition hover:border-[var(--border-strong)]"
          >
            {pendingConfirmations.length > 0 && (
              <span className="size-1.5 rounded-full bg-[var(--amber)]" />
            )}
            <span>{companionName}</span>
          </button>
        )}
      </div>

      <PortalPopover
        open={filterOpen}
        anchorRect={filterAnchor}
        onClose={() => setFilterOpen(false)}
        width={148}
      >
        <div className="p-1.5">
          {FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => {
                setChannelFilter(opt.value);
                setFilterOpen(false);
              }}
              className="flex h-8 w-full items-center justify-between rounded-xl px-2.5 text-xs text-[var(--text)] transition hover:bg-[var(--surface)]"
            >
              <span>{opt.label}</span>
              {channelFilter === opt.value && <Check className="size-3.5 text-[var(--accent)]" />}
            </button>
          ))}
        </div>
      </PortalPopover>

      {/* Center timeline */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stuckBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
        className="hato-scroll flex-1 overflow-y-auto px-4 pt-16 pb-36 md:pb-32"
      >
        <div className="mx-auto flex w-full max-w-[720px] flex-col gap-3">
          {hasMoreMessages && channelFilter === "all" && (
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

          {visibleMessages.length === 0 && !activeTurn && (
            <div className="py-24 text-center text-xs text-[var(--text-muted)]">
              还没有对话消息
            </div>
          )}

          {visibleMessages.map((msg, idx) => {
            const prev = visibleMessages[idx - 1];
            const showTs =
              !prev ||
              msg.created_at - prev.created_at > 5 * 60_000 ||
              prev.origin_channel !== msg.origin_channel;
            return (
              <MessageBubbleRow key={msg.id} message={msg} showTimestamp={showTs} />
            );
          })}

          {activeTurn && (
            <div className="flex flex-col items-start gap-1.5">
              {activeTurn.committed_bubbles.map((text, idx) => (
                <div
                  key={`stream-${idx}`}
                  className="max-w-[82%] rounded-[20px] border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-[14px] leading-[1.58] text-[var(--text)] sm:max-w-[74%]"
                >
                  <div className="whitespace-pre-wrap break-words">{text}</div>
                </div>
              ))}
              {activeTurn.streaming_bubble ? (
                <div className="max-w-[82%] rounded-[20px] border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-[14px] leading-[1.58] text-[var(--text)] sm:max-w-[74%]">
                  <div className="whitespace-pre-wrap break-words">
                    {activeTurn.streaming_bubble}
                  </div>
                </div>
              ) : (
                <div className="inline-flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-xs text-[var(--text-secondary)]">
                  <Loader2 className="size-3.5 animate-spin text-[var(--accent)]" />
                  <span>{activeTurn.label || "正在思考"}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Floating bottom pill composer */}
      <div className="pointer-events-none absolute inset-x-0 bottom-[62px] z-20 px-3 pb-2 md:bottom-0 md:px-5 md:pb-5">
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

          <div className="hato-glass flex items-end gap-2 rounded-[26px] px-2.5 py-2 shadow-[var(--shadow-float)]">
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
              className="flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--surface)] hover:text-[var(--text)] disabled:opacity-50"
            >
              {uploading ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
            </button>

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
              className="hato-scroll max-h-[132px] min-h-[24px] flex-1 resize-none bg-transparent py-1 text-[14px] leading-snug text-[var(--text)] outline-none placeholder:text-[var(--text-muted)]"
            />

            <button
              type="button"
              aria-label="表情包"
              onClick={(e) => {
                setStickerAnchor(e.currentTarget.getBoundingClientRect());
                setStickerOpen((v) => !v);
              }}
              className="flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--surface)] hover:text-[var(--text)]"
            >
              <Smile className="size-4" />
            </button>

            {activeTurn ? (
              <button
                type="button"
                aria-label="停止回复"
                onClick={stopActiveTurn}
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-elevated)] text-[var(--text)] transition hover:bg-[var(--border-strong)]"
              >
                <Square className="size-3 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                aria-label="发送消息"
                disabled={!canSend}
                onClick={() => void submitMessage()}
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--user-bg)] text-[var(--user-text)] transition hover:bg-[var(--user-bg-hover)] disabled:opacity-40"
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

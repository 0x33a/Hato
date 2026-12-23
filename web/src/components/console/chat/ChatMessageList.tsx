import {
  Bot,
  Loader2,
  User,
} from "lucide-react";
import {
  ThinkingShimmer,
} from "@/components/agents/loading-states/thinking-shimmer";
import {
  Message,
  MessageAvatar,
  MessageBubble,
  MessageBubbleContent,
  MessageBubbleGroup,
  MessageContent,
  MessageFooter,
  MessageHeader,
  MessageMarker,
  MessageScroller,
} from "@/components/agents/message";
import {
  cn,
} from "@/lib/utils";
import {
  MarkdownContent,
} from "@/components/console/MarkdownContent";
import {
  Alert,
  AlertAction,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from "@/components/motion/alert";
import {
  Button,
} from "@/components/motion/button";
import {
  ImageViewerContent,
  ImageViewerGallery,
  ImageViewerThumbnail,
  MorphingLightbox,
  type LightboxImage,
} from "@/components/motion/morphing-lightbox";
import {
  formatClock,
} from "@/lib/chat-panel-helpers";
import {
  type UiChatItem,
} from "@/lib/chat-panel-helpers";
import {
  type ChatSessionRecord,
} from "@/api";

interface ChatMessageListProps {
  items: UiChatItem[];
  historyState: "loading" | "error" | "ready";
  loadHistory: (targetSessionId?: string | null) => Promise<void>;
  readonlySession: ChatSessionRecord | null;
  selectedSessionId: string | null;
  streaming: boolean;
  summaryText: string;
  earlyStatus: string;
  historyError: string;
  streamingAssistantRef: { current: UiChatItem | null };
}

export function ChatMessageList({ items, historyState, loadHistory, readonlySession, selectedSessionId, streaming, summaryText, earlyStatus, historyError, streamingAssistantRef }: ChatMessageListProps) {
  return (
    <MessageScroller
      className="min-h-0 flex-1 overflow-hidden bg-background"
      contentClassName="mx-auto flex w-full max-w-3xl flex-col gap-5 px-3 py-4 sm:px-6"
    >
      {historyState === "loading" && items.length === 0 && (
        <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span>正在加载对话记录…</span>
        </div>
      )}

      {historyState === "error" && (
        <Alert variant="destructive" open>
          <AlertIcon />
          <AlertContent>
            <AlertTitle>历史记录加载失败</AlertTitle>
            <AlertDescription>{historyError}</AlertDescription>
            <AlertAction>
              <Button type="button" size="sm" variant="outline" onClick={() => void loadHistory()}>
                重试加载
              </Button>
            </AlertAction>
          </AlertContent>
        </Alert>
      )}

      {summaryText && (
        <MessageMarker>
          早期对话摘要：{summaryText.slice(0, 72)}
          {summaryText.length > 72 ? "…" : ""}
        </MessageMarker>
      )}

      {items.length === 0 && historyState === "ready" && (
        <div className="mx-auto my-16 flex max-w-md flex-col items-center gap-2 text-center">
          <div className="grid size-10 place-items-center rounded-full bg-muted/60 text-muted-foreground">
            <Bot className="size-5" />
          </div>
          <p className="text-sm font-medium text-foreground">开始新的对话</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            在下方输入消息、粘贴图片，或输入 <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">/help</code> 查看系统指令。
          </p>
        </div>
      )}

      {items.map((item) => {
        const isLastStreaming =
          !selectedSessionId &&
          !readonlySession &&
          streaming &&
          streamingAssistantRef.current?.id === item.id;

        if (item.role === "system") {
          return (
            <MessageMarker key={item.id}>
              {item.bubbles.join(" · ")}
            </MessageMarker>
          );
        }

        const lightboxImages: LightboxImage[] = (item.images ?? []).map((src, i) => ({
          id: `${item.id}-img-${i}`,
          src,
          alt: `消息图片 ${i + 1}`,
          width: 1280,
          height: 800,
        }));

        return (
          <Message key={item.id} from={item.role} animateIn>
            <MessageAvatar
              className={
                item.role === "assistant"
                  ? "bg-primary/12 text-primary"
                  : "bg-muted/80 text-muted-foreground"
              }
            >
              {item.role === "user" ? (
                <User className="size-3.5" />
              ) : (
                <Bot className="size-3.5" />
              )}
            </MessageAvatar>

            <MessageContent>
              <MessageHeader>
                <span className="font-medium text-foreground/80">
                  {item.role === "user" ? "你" : "Hato"}
                </span>
                {formatClock(item.createdAt) && (
                  <span>{formatClock(item.createdAt)}</span>
                )}
              </MessageHeader>

              {item.bubbles.length > 0 && (
                <MessageBubbleGroup spacing="compact">
                  {item.bubbles.map((text, bIdx) => (
                    <MessageBubble
                      key={`${item.id}-b-${bIdx}`}
                      variant={item.role === "user" ? "tint" : "soft"}
                    >
                      <MessageBubbleContent
                        className={
                          item.role === "user"
                            ? "whitespace-pre-wrap break-words text-sm leading-relaxed"
                            : "break-words text-sm leading-relaxed"
                        }
                      >
                        {item.role === "assistant" ? (
                          <MarkdownContent content={text} />
                        ) : (
                          text
                        )}
                      </MessageBubbleContent>
                    </MessageBubble>
                  ))}
                </MessageBubbleGroup>
              )}

              {lightboxImages.length > 0 && (
                <MorphingLightbox images={lightboxImages}>
                  <ImageViewerGallery
                    className={cn(
                      "mt-1 flex flex-wrap gap-2",
                      lightboxImages.length === 1 ? "w-fit" : "max-w-md",
                      item.role === "user" && "ml-auto justify-end",
                    )}
                  >
                    {lightboxImages.map((img) => (
                      <ImageViewerThumbnail
                        key={img.id}
                        imageId={img.id}
                        className="w-fit rounded-xl bg-transparent"
                        imageClassName={
                          lightboxImages.length === 1
                            ? "h-auto w-auto max-h-56 max-w-[240px] rounded-xl object-contain"
                            : "h-auto w-auto max-h-44 max-w-[180px] rounded-xl object-contain"
                        }
                      />
                    ))}
                  </ImageViewerGallery>
                  <ImageViewerContent />
                </MorphingLightbox>
              )}

              {isLastStreaming && (
                <div className="py-1 text-xs">
                  <ThinkingShimmer>{earlyStatus}</ThinkingShimmer>
                </div>
              )}

              {item.telemetry && (
                <MessageFooter className="tabular-nums">
                  <span>{item.telemetry.latencyMs}ms</span>
                  {typeof item.telemetry.ttftMs === "number" && (
                    <span>· TTFT {item.telemetry.ttftMs}ms</span>
                  )}
                  {typeof item.telemetry.cacheHitRate === "number" && (
                    <span>
                      · 命中 {(item.telemetry.cacheHitRate * 100).toFixed(1)}%
                    </span>
                  )}
                  {item.telemetry.toolCalls.length > 0 && (
                    <span>· 工具：{item.telemetry.toolCalls.join(", ")}</span>
                  )}
                </MessageFooter>
              )}
            </MessageContent>
          </Message>
        );
      })}
    </MessageScroller>
  );
}

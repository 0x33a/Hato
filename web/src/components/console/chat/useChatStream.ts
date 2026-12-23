import { useRef, type Dispatch, type SetStateAction } from "react";
import { api, type ChatSseEvent, type SlotView, type TurnTraceRecord } from "@/api";
import type { PendingImage, UiChatItem } from "@/lib/chat-panel-helpers";

export interface ChatStreamDeps {
  streaming: boolean;
  slashBusy: boolean;
  pendingImages: PendingImage[];
  selectedSessionId: string | null;
  setSlashBusy: Dispatch<SetStateAction<boolean>>;
  setItems: Dispatch<SetStateAction<UiChatItem[]>>;
  setSummaryText: Dispatch<SetStateAction<string>>;
  setLatestTrace: Dispatch<SetStateAction<TurnTraceRecord | null>>;
  setSlots: Dispatch<SetStateAction<SlotView[]>>;
  setSessionEpoch: Dispatch<SetStateAction<number>>;
  setHoverTraceOpen: Dispatch<SetStateAction<boolean>>;
  setDraft: Dispatch<SetStateAction<string>>;
  setPendingImages: Dispatch<SetStateAction<PendingImage[]>>;
  setStreaming: Dispatch<SetStateAction<boolean>>;
  setEarlyStatus: Dispatch<SetStateAction<string>>;
  onToast: (input: { title: string; description?: string; status?: "info" | "success" | "error" }) => void;
  onSessionsChanged: (() => void) | undefined;
  onPendingTakeoverChange: (pending: boolean) => void;
  syncTicketsAndHistory: (targetSessionId?: string | null, forceHistory?: boolean) => Promise<void>;
  loadLatestTrace: () => Promise<void>;
  streamingRef: { current: boolean };
  streamingAssistantRef: { current: UiChatItem | null };
  selectedSessionIdRef: { current: string | null };
}

export function useChatStream(d: ChatStreamDeps) {
  const {
    streaming,
    slashBusy,
    pendingImages,
    selectedSessionId,
    setSlashBusy,
    setItems,
    setSummaryText,
    setLatestTrace,
    setSlots,
    setSessionEpoch,
    setHoverTraceOpen,
    setDraft,
    setPendingImages,
    setStreaming,
    setEarlyStatus,
    onToast,
    onSessionsChanged,
    onPendingTakeoverChange,
    syncTicketsAndHistory,
    loadLatestTrace,
    streamingRef,
    streamingAssistantRef,
    selectedSessionIdRef,
  } = d;
  const abortRef = useRef<AbortController | null>(null);
  const activeTurnIdRef = useRef<string | null>(null);
  const stopFallbackTimerRef = useRef<number | null>(null);

  const runSlashCommand = async (rawCmd: string) => {
    const cmd = rawCmd.trim();
    if (!cmd || streaming || slashBusy) return;
    setSlashBusy(true);
    try {
      let replyText = "";
      let handledAsChat = false;
      let cancelled = false;
      const localUserId = `local-slash-user-${Date.now()}`;
      const localAssistantId = `local-slash-assistant-${Date.now()}`;
      const ensureChatBubblesInserted = () => {
        if (handledAsChat) return;
        handledAsChat = true;
        setItems((prev) => [
          ...prev,
          {
            id: localUserId,
            role: "user",
            bubbles: [cmd],
            images: [],
            createdAt: Date.now(),
          },
          {
            id: localAssistantId,
            role: "assistant",
            bubbles: [],
            images: [],
            createdAt: Date.now(),
          },
        ]);
      };

      await api.sendChatStream({ text: cmd, images: [] }, (evt: ChatSseEvent) => {
        if (evt.type === "slash_reply") {
          replyText = evt.text;
        } else if (evt.type === "photo") {
          setItems((prev) => [
            ...prev,
            {
              id: `local-slash-photo-${Date.now()}`,
              role: "assistant",
              bubbles: evt.caption ? [evt.caption] : [],
              images: [evt.dataUrl],
              createdAt: Date.now(),
            },
          ]);
        } else if (evt.type === "early_bubbles") {
          ensureChatBubblesInserted();
          setItems((prev) =>
            prev.map((m) =>
              m.id === localAssistantId
                ? { ...m, bubbles: [...m.bubbles, ...evt.bubbles] }
                : m,
            ),
          );
        } else if (evt.type === "assistant_bubbles") {
          ensureChatBubblesInserted();
          setItems((prev) =>
            prev.map((m) =>
              m.id === localAssistantId
                ? {
                    ...m,
                    bubbles: [...m.bubbles, ...evt.bubbles],
                    telemetry: evt.telemetry,
                  }
                : m,
            ),
          );
        } else if (evt.type === "aborted") {
          cancelled = true;
        } else if (evt.type === "error") {
          throw new Error(evt.message);
        }
      });

      if (cancelled) {
        onToast({ title: "指令已取消", status: "info" });
        return;
      }

      const lower = cmd.toLowerCase();
      if (handledAsChat) {
        setSessionEpoch((n) => n + 1);
        void syncTicketsAndHistory(selectedSessionId);
      } else if (lower.startsWith("/new")) {
        setItems([]);
        setSummaryText("");
        setLatestTrace(null);
        setSessionEpoch((n) => n + 1);
        onSessionsChanged?.();
        onToast({
          title: "已开启新对话",
          description: replyText || "当前上下文已清空。",
          status: "success",
        });
      } else if (lower.startsWith("/compact")) {
        await api
          .getChatHistory(selectedSessionId)
          .then((h) => {
            setSlots(h.slots);
            setSummaryText(h.summaryText || "");
          })
          .catch(() => undefined);
        setSessionEpoch((n) => n + 1);
        onToast({
          title: "压缩记忆",
          description: replyText || "操作完成",
          status: "info",
        });
      } else if (lower.startsWith("/trace")) {
        await loadLatestTrace();
        setHoverTraceOpen(true);
      } else {
        if (lower.startsWith("/reload") || lower.startsWith("/model")) {
          await api
            .getChatHistory(selectedSessionId)
            .then((h) => {
              setSlots(h.slots);
              setSummaryText(h.summaryText || "");
            })
            .catch(() => undefined);
        }
        onToast({
          title: cmd.split(/\s+/)[0] || "指令执行结果",
          description: replyText || "已完成",
          status: "info",
        });
      }
    } catch (err) {
      onToast({
        title: "指令执行失败",
        description: err instanceof Error ? err.message : String(err),
        status: "error",
      });
    } finally {
      setSlashBusy(false);
    }
  };

  const sendMessage = async (rawText: string) => {
    const text = rawText.trim();
    if ((!text && pendingImages.length === 0) || streaming || slashBusy) return;

    // Never inject temporary slash command bubbles into the chat viewport.
    if (text.startsWith("/") && pendingImages.length === 0) {
      setDraft("");
      await runSlashCommand(text);
      return;
    }

    const imagesToSend = pendingImages.map((img) => ({
      data: img.data,
      mimeType: img.mimeType,
    }));
    const userPreviewUrls = pendingImages.map((img) => img.previewUrl);

    setDraft("");
    setPendingImages([]);
    streamingRef.current = true;
    setStreaming(true);
    setEarlyStatus("正在生成回复…");

    const userMsgId = `local-user-${Date.now()}`;
    const assistantMsgId = `local-assistant-${Date.now()}`;
    const assistantPlaceholder: UiChatItem = {
      id: assistantMsgId,
      role: "assistant",
      bubbles: [],
      images: [],
      createdAt: Date.now(),
    };
    streamingAssistantRef.current = assistantPlaceholder;

    const applyToStreamingAssistant = (updater: (cur: UiChatItem) => UiChatItem | null) => {
      const cur = streamingAssistantRef.current;
      if (!cur || cur.id !== assistantMsgId) return;
      const updated = updater(cur);
      streamingAssistantRef.current = updated;
      if (selectedSessionIdRef.current !== null) return;
      setItems((prev) => {
        if (!updated) {
          return prev.filter((m) => m.id !== assistantMsgId);
        }
        const exists = prev.some((m) => m.id === assistantMsgId);
        return exists
          ? prev.map((m) => (m.id === assistantMsgId ? updated : m))
          : [...prev, updated];
      });
    };

    if (selectedSessionIdRef.current === null) {
      setItems((prev) => [
        ...prev,
        {
          id: userMsgId,
          role: "user",
          bubbles: text ? [text] : ["[图片消息]"],
          images: userPreviewUrls,
          createdAt: Date.now(),
        },
        assistantPlaceholder,
      ]);
    }

    const controller = new AbortController();
    const turnId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `web_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    abortRef.current = controller;
    activeTurnIdRef.current = turnId;

    try {
      await api.sendChatStream(
        { text, images: imagesToSend, turnId },
        (evt: ChatSseEvent) => {
          if (evt.type === "early_bubbles") {
            setEarlyStatus("正在执行操作…");
            applyToStreamingAssistant((m) => ({
              ...m,
              bubbles: [...m.bubbles, ...evt.bubbles],
            }));
          } else if (evt.type === "photo") {
            applyToStreamingAssistant((m) => ({
              ...m,
              images: [...(m.images ?? []), evt.dataUrl],
              ...(evt.caption ? { bubbles: [...m.bubbles, evt.caption] } : {}),
            }));
          } else if (evt.type === "assistant_bubbles") {
            applyToStreamingAssistant((m) => ({
              ...m,
              bubbles: [...m.bubbles, ...evt.bubbles],
              telemetry: evt.telemetry,
            }));
          } else if (evt.type === "aborted") {
            setEarlyStatus("");
            applyToStreamingAssistant((m) =>
              m.bubbles.length > 0 || (m.images && m.images.length > 0) ? m : null,
            );
          } else if (evt.type === "done") {
            streamingRef.current = false;
            streamingAssistantRef.current = null;
            onPendingTakeoverChange(evt.pendingTakeover);
            setSessionEpoch((n) => n + 1);
            void syncTicketsAndHistory(selectedSessionIdRef.current, true);
          } else if (evt.type === "error") {
            onToast({ title: "消息发送失败", description: evt.message, status: "error" });
            applyToStreamingAssistant((m) => ({
              ...m,
              bubbles: [...m.bubbles, `错误：${evt.message}`],
            }));
          }
        },
        controller.signal,
      );
    } catch (err) {
      applyToStreamingAssistant((m) =>
        m.bubbles.length > 0 || (m.images && m.images.length > 0) ? m : null,
      );
      if (!controller.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        onToast({ title: "发送失败", description: msg, status: "error" });
      }
    } finally {
      if (stopFallbackTimerRef.current !== null) {
        window.clearTimeout(stopFallbackTimerRef.current);
        stopFallbackTimerRef.current = null;
      }
      if (activeTurnIdRef.current === turnId) {
        activeTurnIdRef.current = null;
      }
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      streamingRef.current = false;
      streamingAssistantRef.current = null;
      setStreaming(false);
    }
  };

  const handleStopGeneration = () => {
    const targetTurnId = activeTurnIdRef.current;
    const targetController = abortRef.current;
    if (!targetTurnId) {
      targetController?.abort();
      return;
    }
    if (stopFallbackTimerRef.current !== null) {
      window.clearTimeout(stopFallbackTimerRef.current);
      stopFallbackTimerRef.current = null;
    }
    const fallbackTimer = window.setTimeout(() => {
      if (stopFallbackTimerRef.current === fallbackTimer) {
        stopFallbackTimerRef.current = null;
      }
      if (activeTurnIdRef.current === targetTurnId && abortRef.current === targetController) {
        targetController?.abort();
      }
    }, 3000);
    stopFallbackTimerRef.current = fallbackTimer;
    void api
      .stopChatTurn(targetTurnId)
      .then((res) => {
        if (res.stopped === false) {
          if (stopFallbackTimerRef.current === fallbackTimer) {
            window.clearTimeout(fallbackTimer);
            stopFallbackTimerRef.current = null;
          }
          if (activeTurnIdRef.current === targetTurnId && abortRef.current === targetController) {
            targetController?.abort();
          }
        }
      })
      .catch(() => {
        if (stopFallbackTimerRef.current === fallbackTimer) {
          window.clearTimeout(fallbackTimer);
          stopFallbackTimerRef.current = null;
        }
        if (activeTurnIdRef.current === targetTurnId && abortRef.current === targetController) {
          targetController?.abort();
        }
      });
  };

  return { runSlashCommand, sendMessage, handleStopGeneration };
}

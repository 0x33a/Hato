import type {
  ChatHistoryResponse,
  ChatSessionRecord,
  ChatSseEvent,
} from "./types-chat.js";
import { authHeaders, consumeSseStream, requestJson } from "./client.js";

export const chatApi = {
  getSessions: () => requestJson<{ ok: boolean; sessions: ChatSessionRecord[] }>("/api/sessions"),
  getChatHistory: (sessionId?: string | null) =>
    requestJson<ChatHistoryResponse>(
      sessionId ? `/api/chat/history?sessionId=${encodeURIComponent(sessionId)}` : "/api/chat/history",
    ),
  async sendChatStream(
    payload: { text: string; images?: Array<{ data: string; mimeType: string }>; turnId?: string },
    onEvent: (event: ChatSseEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const extraHeaders: Record<string, string> = { "Content-Type": "application/json" };
    if (payload.turnId) {
      extraHeaders["X-Hato-Turn-Id"] = payload.turnId;
    }
    let terminal = false;
    await consumeSseStream<ChatSseEvent>(
      "/api/chat/send",
      {
        method: "POST",
        headers: authHeaders(extraHeaders),
        body: JSON.stringify(payload),
        signal,
      },
      (event) => {
        if (event.type === "done" || event.type === "error" || event.type === "aborted") {
          terminal = true;
        }
        onEvent(event);
      },
    );
    if (!terminal) throw new Error("聊天连接提前关闭，回复可能未完成。");
  },
  async stopChatTurn(
    turnId: string,
  ): Promise<{ ok: boolean; turnId: string; stopped: boolean; status: string }> {
    return requestJson("/api/chat/stop", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ turnId }),
    });
  },
  subscribeChatEvents(
    onEvent: (event: { type: "refresh_history"; reason: string; ticketId?: string }) => void,
    onError?: (err: Error) => void,
  ): () => void {
    let closed = false;
    let controller: AbortController | null = null;
    let reconnectTimer: number | null = null;

    const connect = async (attempt = 0) => {
      if (closed) return;
      controller = new AbortController();
      try {
        await consumeSseStream<{ type: "refresh_history"; reason: string; ticketId?: string }>(
          "/api/chat/events",
          {
            method: "GET",
            headers: authHeaders(),
            signal: controller.signal,
          },
          (ev) => {
            attempt = 0;
            onEvent(ev);
          },
        );
      } catch (err) {
        if (closed || controller.signal.aborted) return;
        if (onError) {
          onError(err instanceof Error ? err : new Error(String(err)));
        }
      }
      if (closed) return;
      const delayMs = Math.min(15_000, 1_500 * Math.pow(2, Math.min(attempt, 3)));
      reconnectTimer = window.setTimeout(() => {
        void connect(attempt + 1);
      }, delayMs);
    };

    void connect(0);
    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      controller?.abort();
    };
  },
};

import type {
  AbortTicketResponse,
  ConfirmTicketResponse,
  TicketStreamEvent,
} from "./types-chat.js";
import type {
  TicketSummary,
} from "../lib/ticket-toasts.js";
import { ApiError, authHeaders, consumeSseStream, requestJson } from "./client.js";

export const ticketsApi = {
  getTickets: (scope?: "active") =>
    requestJson<{ ok: boolean; tickets: TicketSummary[] }>(
      scope ? `/api/tickets?scope=${encodeURIComponent(scope)}` : "/api/tickets",
    ),
  getTicket: (ticketId: string) =>
    requestJson<{ ok: boolean; tickets: TicketSummary[] }>(
      `/api/tickets?ticketId=${encodeURIComponent(ticketId)}`,
    ),
  confirmTicket: (ticketId: string, approved: boolean, confirmToken?: string) =>
    requestJson<ConfirmTicketResponse>("/api/tickets/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketId,
        approved,
        ...(confirmToken !== undefined ? { confirmToken } : {}),
      }),
    }),
  abortTicket: (ticketId: string) =>
    requestJson<AbortTicketResponse>("/api/tickets/abort", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticketId }),
    }),
  subscribeTicketStream(
    ticketId: string,
    onEvent: (event: TicketStreamEvent) => void,
    onError?: (err: Error) => void,
  ): () => void {
    let closed = false;
    let controller: AbortController | null = null;
    let reconnectTimer: number | null = null;

    const connect = async (attempt = 0) => {
      if (closed) return;
      controller = new AbortController();
      try {
        await consumeSseStream<TicketStreamEvent>(
          `/api/tickets/stream?ticketId=${encodeURIComponent(ticketId)}`,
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
        if (!closed) {
          const delay = Math.min(8_000, 1200 * Math.pow(1.5, attempt));
          reconnectTimer = window.setTimeout(() => void connect(attempt + 1), delay);
        }
      } catch (err) {
        if (closed || controller.signal.aborted) return;
        onError?.(err instanceof Error ? err : new Error(String(err)));
        if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404)) {
          return;
        }
        const delay = Math.min(10_000, 1800 * Math.pow(1.5, attempt));
        reconnectTimer = window.setTimeout(() => void connect(attempt + 1), delay);
      }
    };

    void connect(0);

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      controller?.abort();
    };
  },
};

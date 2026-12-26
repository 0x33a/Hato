import {
  fetchLatestTicketSummaryWith,
  type TicketSummary,
} from "./lib/ticket-toasts.js";
import { browserApi } from "./api/browser.js";
import { configApi } from "./api/config.js";
import { mediaApi } from "./api/media.js";
import { memoryApi } from "./api/memory.js";
import { modelsApi } from "./api/models.js";
import { sessionsApi } from "./api/sessions.js";
import { systemApi } from "./api/system.js";
import { ticketsApi } from "./api/tickets.js";

export * from "./api/types-shared.js";
export * from "./api/types-runtime.js";
export * from "./api/types-config.js";
export * from "./api/types-chat.js";
export * from "./api/types-memory.js";
export * from "./api/types-media.js";
export { ApiError, getStoredToken, setStoredToken } from "./api/client.js";

export {
  fetchLatestTicketSummaryWith,
  inferConfirmOutcomeFromMessage,
  inferTicketAbortOutcomeFromMessage,
  mergeTicketSummary,
  resolveConfirmToastMeta,
  resolveTicketAbortToast,
  type ConfirmActionOutcome,
  type TicketAbortOutcome,
  type TicketSummary,
} from "./lib/ticket-toasts.js";

export const api = {
  ...systemApi,
  ...mediaApi,
  ...sessionsApi,
  ...configApi,
  ...modelsApi,
  ...browserApi,
  ...ticketsApi,
  ...memoryApi,
};

export async function fetchLatestTicketSummary(
  ticketId: string,
  fetcher: (id: string) => Promise<{ tickets: TicketSummary[] }> = (id) => api.getTicket(id),
): Promise<TicketSummary | null> {
  return fetchLatestTicketSummaryWith(ticketId, fetcher);
}

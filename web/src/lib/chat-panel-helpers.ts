import type {
  StoredMessageRecord,
  TurnTelemetry,
} from "../api.js";
import type { ChatItemLike } from "../components/console/chat-merge.js";

export interface UiChatItem extends ChatItemLike {
  telemetry?: TurnTelemetry;
}

export interface PendingImage {
  id: string;
  data: string;
  mimeType: string;
  previewUrl: string;
  name: string;
}

export const ACTIVE_TICKET_STATUSES = new Set([
  "routing",
  "pending",
  "running",
  "needs_input",
  "awaiting_confirm",
]);

export function mapStoredToUi(
  records: StoredMessageRecord[],
  mapImageUrl: (url: string) => string = (url) => url,
): UiChatItem[] {
  return records.map((rec) => ({
    id: rec.id,
    role: rec.role === "executed_event" ? "system" : rec.role,
    bubbles:
      rec.bubbles && rec.bubbles.length > 0
        ? rec.bubbles
        : rec.content
          ? [rec.content]
          : [],
    images:
      rec.images && rec.images.length > 0
        ? rec.images.map((url) => mapImageUrl(url))
        : undefined,
    createdAt: rec.createdAt,
  }));
}

export function formatTicketStatusLabel(status: string): string {
  switch (status) {
    case "routing":
      return "路由规划中";
    case "pending":
      return "排队中";
    case "running":
      return "后台执行中";
    case "needs_input":
      return "等待补充说明";
    case "awaiting_confirm":
      return "等待确认执行";
    default:
      return status;
  }
}

export function formatClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Date(ms).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

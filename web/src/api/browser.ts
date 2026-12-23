import type {
  BrowserStatus,
  BrowserStreamEvent,
} from "./types-chat.js";
import { authHeaders, consumeSseStream, requestJson } from "./client.js";

export const browserApi = {
  getBrowserStatus: () => requestJson<{ ok: boolean; status: BrowserStatus }>("/api/browser/status"),
  browserAction: (payload: {
    action:
      | "open"
      | "close"
      | "navigate"
      | "back"
      | "forward"
      | "reload"
      | "new_tab"
      | "switch_tab"
      | "close_tab"
      | "resize"
      | "takeover"
      | "release_takeover"
      | "resume_takeover";
    url?: string;
    index?: number;
    width?: number;
    height?: number;
  }) =>
    requestJson<{ ok: boolean; status: BrowserStatus }>("/api/browser/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  browserInput: (
    payload:
      | {
          kind: "mouse";
          action: "move" | "down" | "up" | "click" | "dblclick" | "wheel";
          x?: number;
          y?: number;
          button?: "left" | "right" | "middle";
          deltaX?: number;
          deltaY?: number;
        }
      | {
          kind: "keyboard";
          action: "press" | "down" | "up" | "insertText";
          key?: string;
          text?: string;
        },
  ) =>
    requestJson<{ ok: boolean }>("/api/browser/input", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  subscribeBrowserStream(
    onEvent: (event: BrowserStreamEvent) => void,
    onError?: (err: Error) => void,
  ): () => void {
    const controller = new AbortController();
    void consumeSseStream<BrowserStreamEvent>(
      "/api/browser/stream",
      {
        method: "GET",
        headers: authHeaders(),
        signal: controller.signal,
      },
      onEvent,
    ).catch((err) => {
      if (!controller.signal.aborted && onError) {
        onError(err instanceof Error ? err : new Error(String(err)));
      }
    });
    return () => controller.abort();
  },
};

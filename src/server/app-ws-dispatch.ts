import type { ServerWebSocket } from "bun";
import type { ActiveView, ClientWsFrame, ServerWsFrame } from "@hato/protocol";
import type { AppEventHub } from "../app-sync/event-hub.js";
import type { AppRepo } from "../db/repos/app-repo.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import { executeConfirmRespond, executeTaskAbort } from "./app-actions.js";
import type { AppBusinessDeps } from "./app-business-routes.js";
import { AppApiError } from "./app-http-utils.js";
import type { AppTurnRunner } from "./app-turn-runner.js";

export type AuthenticatedClientFrame = Exclude<
  ClientWsFrame,
  { type: "auth.hello" } | { type: "auth.prove" }
>;

export interface WsDispatchData {
  deviceId: string | null;
  canonicalUserId: string | null;
  focused: boolean;
  activeView: ActiveView;
}

export interface WsDispatchDeps<TData extends WsDispatchData> {
  appRepo: AppRepo;
  eventHub: AppEventHub;
  getBusiness: () => AppBusinessDeps | null | undefined;
  getTurnRunner: () => AppTurnRunner | null | undefined;
  sendWs: (ws: ServerWebSocket<TData>, frame: ServerWsFrame) => void;
}

type FrameHandler<TData extends WsDispatchData, TType extends AuthenticatedClientFrame["type"]> = (
  ws: ServerWebSocket<TData>,
  frame: Extract<AuthenticatedClientFrame, { type: TType }>,
  deps: WsDispatchDeps<TData>,
) => void;

type FrameHandlerMap<TData extends WsDispatchData> = {
  [K in AuthenticatedClientFrame["type"]]: FrameHandler<TData, K>;
};

const FRAME_HANDLERS: FrameHandlerMap<WsDispatchData> = {
  ping: (ws, frame, deps) => {
    deps.sendWs(ws, { type: "pong", ts: frame.ts, server_ts: Date.now() });
  },
  "sync.ack": (ws, frame, deps) => {
    if (ws.data.deviceId && Number.isFinite(frame.seq) && frame.seq > 0) {
      deps.appRepo.updateDeviceAckSeq(ws.data.deviceId, Math.floor(frame.seq));
    }
  },
  "presence.focus": (ws, frame) => {
    ws.data.focused = Boolean(frame.focused);
    ws.data.activeView = frame.active_view;
  },
  "chat.send": (ws, frame, deps) => {
    const clientMsgId = typeof frame.client_msg_id === "string" ? frame.client_msg_id : "";
    if (!clientMsgId.trim()) {
      deps.sendWs(ws, {
        type: "ws.error",
        code: "INVALID_REQUEST",
        message: "client_msg_id must be a non-empty string",
        ref_type: frame.type,
      });
      return;
    }
    const turnRunner = deps.getTurnRunner();
    const uid = ws.data.canonicalUserId;
    if (!turnRunner || !uid) {
      deps.sendWs(ws, {
        type: "chat.ack",
        client_msg_id: clientMsgId,
        accepted: false,
        error: { code: "SERVICE_UNAVAILABLE", message: "Chat backend not configured" },
      });
      return;
    }
    void turnRunner
      .sendMessage(uid, {
        client_msg_id: clientMsgId,
        thread_id: typeof frame.thread_id === "string" ? frame.thread_id : undefined,
        text: typeof frame.text === "string" ? frame.text : undefined,
        media_ids: Array.isArray(frame.media_ids) ? frame.media_ids : undefined,
        sticker_id: typeof frame.sticker_id === "string" ? frame.sticker_id : undefined,
        reply_to_msg_id: typeof frame.reply_to_msg_id === "string" ? frame.reply_to_msg_id : undefined,
      })
      .then((res) => {
        deps.sendWs(ws, {
          type: "chat.ack",
          client_msg_id: frame.client_msg_id,
          accepted: true,
          msg_id: res.message.id,
          turn_id: res.turnId,
        });
      })
      .catch((err) => {
        const code = err instanceof AppApiError ? err.code : "INTERNAL_ERROR";
        deps.sendWs(ws, {
          type: "chat.ack",
          client_msg_id: frame.client_msg_id,
          accepted: false,
          error: { code, message: summarizeError(err) },
        });
      });
  },
  "chat.stop": (ws, frame, deps) => {
    const turnRunner = deps.getTurnRunner();
    const uid = ws.data.canonicalUserId;
    if (!turnRunner || !uid) return;
    const res = turnRunner.stopTurn(uid, frame.turn_id);
    if (!res.ok) {
      deps.sendWs(ws, {
        type: "ws.error",
        code: "NOT_FOUND",
        message: "No active turn matching turn_id",
        ref_type: frame.type,
      });
    }
  },
  "confirm.respond": (ws, frame, deps) => {
    if (
      typeof frame.ticket_id !== "string" ||
      !frame.ticket_id.trim() ||
      typeof frame.approved !== "boolean" ||
      typeof frame.confirm_token !== "string"
    ) {
      deps.sendWs(ws, {
        type: "ws.error",
        code: "INVALID_REQUEST",
        message: "confirm.respond requires ticket_id (string), approved (boolean), confirm_token (string)",
        ref_type: frame.type,
      });
      return;
    }
    const business = deps.getBusiness();
    const uid = ws.data.canonicalUserId;
    if (!business || !uid) {
      deps.sendWs(ws, {
        type: "ws.error",
        code: "UNAVAILABLE",
        message: "Confirmation handler not configured",
        ref_type: frame.type,
      });
      return;
    }
    void executeConfirmRespond({
      business,
      eventHub: deps.eventHub,
      canonicalUserId: uid,
      ticketId: frame.ticket_id,
      approved: frame.approved,
      confirmToken: frame.confirm_token,
    })
      .then((res) => {
        if (!res.ok) {
          deps.sendWs(ws, {
            type: "ws.error",
            code: "ACTION_FAILED",
            message: res.message || "Confirmation action failed",
            ref_type: frame.type,
          });
        }
      })
      .catch((err) => {
        const message = summarizeError(err);
        logWarn("app-ws", `confirm.respond failed (ticketId=${frame.ticket_id}): ${message}`);
        deps.sendWs(ws, {
          type: "ws.error",
          code: err instanceof AppApiError ? err.code : "INTERNAL_ERROR",
          message,
          ref_type: frame.type,
        });
      });
  },
  "task.abort": (ws, frame, deps) => {
    if (typeof frame.ticket_id !== "string" || !frame.ticket_id.trim()) {
      deps.sendWs(ws, {
        type: "ws.error",
        code: "INVALID_REQUEST",
        message: "task.abort requires ticket_id (string)",
        ref_type: frame.type,
      });
      return;
    }
    const business = deps.getBusiness();
    const uid = ws.data.canonicalUserId;
    if (!business || !uid) {
      deps.sendWs(ws, {
        type: "ws.error",
        code: "UNAVAILABLE",
        message: "Task abort handler not configured",
        ref_type: frame.type,
      });
      return;
    }
    void executeTaskAbort({
      business,
      eventHub: deps.eventHub,
      canonicalUserId: uid,
      ticketId: frame.ticket_id,
    })
      .then((res) => {
        if (!res.ok) {
          deps.sendWs(ws, {
            type: "ws.error",
            code: "ACTION_FAILED",
            message: res.message || "Task abort failed",
            ref_type: frame.type,
          });
        }
      })
      .catch((err) => {
        const message = summarizeError(err);
        logWarn("app-ws", `task.abort failed (ticketId=${frame.ticket_id}): ${message}`);
        deps.sendWs(ws, {
          type: "ws.error",
          code: err instanceof AppApiError ? err.code : "INTERNAL_ERROR",
          message,
          ref_type: frame.type,
        });
      });
  },
};

export function dispatchAuthenticatedWsFrame<TData extends WsDispatchData>(
  ws: ServerWebSocket<TData>,
  frame: AuthenticatedClientFrame,
  deps: WsDispatchDeps<TData>,
): void {
  if (!Object.hasOwn(FRAME_HANDLERS, frame.type)) {
    deps.sendWs(ws, {
      type: "ws.error",
      code: "UNSUPPORTED_FRAME",
      message: `Unsupported frame type: ${String((frame as { type?: unknown }).type)}`,
    });
    return;
  }
  const handler = FRAME_HANDLERS[frame.type] as unknown as
    | FrameHandler<TData, typeof frame.type>
    | undefined;
  if (!handler) {
    deps.sendWs(ws, {
      type: "ws.error",
      code: "UNSUPPORTED_FRAME",
      message: `Unsupported frame type: ${String((frame as { type?: unknown }).type)}`,
    });
    return;
  }
  handler(ws, frame, deps);
}

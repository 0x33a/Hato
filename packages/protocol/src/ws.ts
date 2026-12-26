import type {
  ActiveView,
  AppChannel,
  ClientPlatform,
  PqcSuite,
  PresenceStatus,
  TurnPhase,
} from "./common.js";
import type {
  AppConfirmCard,
  AppFeedItem,
  AppLibraryItem,
  AppMessage,
  AppStickerItem,
  AppTaskCard,
} from "./http.js";

export interface ActiveTurnSnapshot {
  turn_id: string;
  thread_id: "main" | string;
  origin_channel: AppChannel;
  trigger_msg_id?: string;
  phase: TurnPhase;
  label: string;
  committed_bubbles: string[];
  streaming_bubble: string;
}

export type ClientWsFrame =
  | {
      type: "auth.hello";
      suite: PqcSuite;
      protocol_version: 1;
      device_id: string;
      client_nonce: string;
      eph_x25519_pk: string;
      eph_mlkem768_ek: string;
    }
  | {
      type: "auth.prove";
      sig_ed25519: string;
      sig_mldsa65: string;
      after_seq: number;
      client: {
        app_version: string;
        platform: ClientPlatform;
        timezone?: string;
      };
    }
  | { type: "ping"; ts: number }
  | {
      type: "chat.send";
      client_msg_id: string;
      thread_id?: "main" | string;
      text?: string;
      media_ids?: string[];
      sticker_id?: string;
      reply_to_msg_id?: string;
    }
  | { type: "chat.stop"; turn_id: string }
  | { type: "confirm.respond"; ticket_id: string; confirm_token: string; approved: boolean }
  | { type: "task.abort"; ticket_id: string }
  | { type: "sync.ack"; seq: number }
  | { type: "presence.focus"; focused: boolean; active_view: ActiveView };

export type ServerDurableEvent =
  | { seq: number; ts: number; thread_id: "main" | string; type: "message.created"; message: AppMessage }
  | { seq: number; ts: number; thread_id: "main" | string; type: "message.updated"; message: AppMessage }
  | { seq: number; ts: number; type: "task.card.upsert"; task: AppTaskCard }
  | { seq: number; ts: number; type: "confirm.required"; confirm: AppConfirmCard }
  | {
      seq: number;
      ts: number;
      type: "confirm.resolved";
      ticket_id: string;
      outcome: "approved" | "cancelled" | "expired" | "failed";
      summary?: string;
    }
  | { seq: number; ts: number; type: "feed.item.created"; item: AppFeedItem; unread_count: number }
  | { seq: number; ts: number; type: "feed.item.updated"; item: AppFeedItem; unread_count: number }
  | { seq: number; ts: number; type: "library.item.upserted"; item: AppLibraryItem }
  | { seq: number; ts: number; type: "library.item.deleted"; id: string }
  | { seq: number; ts: number; type: "sticker.upserted"; sticker: AppStickerItem }
  | { seq: number; ts: number; type: "sticker.deleted"; id: string }
  | { seq: number; ts: number; type: "takeover.changed"; pending: boolean }
  | { seq: number; ts: number; type: "device.revoked"; device_id: string };

export type ServerEphemeralFrame =
  | {
      type: "auth.challenge";
      server_nonce: string;
      eph_x25519_pk: string;
      mlkem768_ct: string;
      sig_ed25519: string;
      sig_mldsa65: string;
    }
  | {
      type: "auth.welcome";
      protocol_version: 1;
      server_version: string;
      device_id: string;
      session_id: string;
      session_epoch: number;
      session_expires_at: number;
      current_seq: number;
      min_retained_seq: number;
      sync_mode: "live" | "delta" | "reset_required";
      companion: {
        name: string;
        avatar_media_id: string | null;
        status: PresenceStatus;
      };
      active_turn: ActiveTurnSnapshot | null;
      active_tasks: AppTaskCard[];
      pending_confirmations: AppConfirmCard[];
      pending_takeover: boolean;
      unread_feed_count: number;
    }
  | { type: "auth.session_refresh"; session_epoch: number; session_expires_at: number }
  | {
      type: "auth.error";
      code:
        | "UNAUTHORIZED"
        | "DEVICE_REVOKED"
        | "HANDSHAKE_FAILED"
        | "SUITE_UNSUPPORTED"
        | "PROTOCOL_UNSUPPORTED";
      message: string;
    }
  | { type: "pong"; ts: number; server_ts: number }
  | { type: "sync.batch"; events: ServerDurableEvent[] }
  | { type: "sync.caught_up"; seq: number }
  | { type: "sync.reset_required"; current_seq: number; reason: "compacted" | "initial" }
  | {
      type: "chat.ack";
      client_msg_id: string;
      accepted: boolean;
      msg_id?: string;
      turn_id?: string;
      steered?: boolean;
      error?: { code: string; message: string };
    }
  | { type: "presence.state"; status: PresenceStatus; detail_text?: string }
  | {
      type: "turn.started";
      turn_id: string;
      thread_id: "main" | string;
      origin_channel: AppChannel;
      trigger_msg_id?: string;
    }
  | { type: "turn.status"; turn_id: string; phase: TurnPhase; label: string }
  | { type: "turn.delta"; turn_id: string; bubble_index: number; delta: string }
  | { type: "turn.bubble_commit"; turn_id: string; bubble_index: number; text: string }
  | { type: "turn.finished"; turn_id: string; final_msg_id?: string }
  | { type: "turn.aborted"; turn_id: string; queued?: boolean }
  | { type: "turn.error"; turn_id: string; message: string; retryable: boolean }
  | { type: "ws.error"; code: string; message: string; ref_type?: string };

export type ServerWsFrame = ServerEphemeralFrame | ServerDurableEvent;

import type { AppChannel, ClientPlatform, PqcSuite, PresenceStatus } from "./common.js";

export interface AppMediaRef {
  media_id: string;
  kind: "image" | "gif" | "sticker" | "file" | "audio";
  filename: string;
  mime_type: string;
  byte_size: number;
  width?: number;
  height?: number;
  duration_ms?: number;
  sha256: string;
  has_thumb: boolean;
  sticker_id?: string;
}

export interface AppMessageReplyRef {
  msg_id: string;
  preview: string;
}

export interface AppMessage {
  id: string;
  client_msg_id?: string;
  thread_id: "main" | string;
  role: "user" | "assistant" | "system_card";
  origin_channel: AppChannel;
  delivered_channels?: AppChannel[];
  bubbles: string[];
  attachments: AppMediaRef[];
  reply_to?: AppMessageReplyRef;
  created_at: number;
}

export interface AppTaskCard {
  ticket_id: string;
  origin_channel: AppChannel;
  title: string;
  category: "image_gen" | "research" | "coding" | "general";
  status: "queued" | "running" | "awaiting_confirm" | "needs_input" | "done" | "failed" | "cancelled";
  stage_text: string;
  can_abort: boolean;
  started_at: number;
  updated_at: number;
  console_url_hint?: string;
}

export interface AppConfirmDiffItem {
  field: string;
  before: string;
  after: string;
}

export interface AppConfirmCard {
  ticket_id: string;
  origin_channel: AppChannel;
  title: string;
  tier: 1 | 2;
  prompt_text: string;
  diff?: AppConfirmDiffItem[];
  confirm_token: string;
  expires_at?: number;
  status: "pending" | "approved" | "cancelled" | "expired";
  created_at: number;
}

export interface AppFeedItem {
  id: string;
  kind: "briefing" | "reminder" | "task_delivery" | "event" | "update";
  origin_channel?: AppChannel;
  title: string;
  summary: string;
  body_md: string;
  attachments: AppMediaRef[];
  related_msg_id?: string;
  read_at: number | null;
  archived_at: number | null;
  created_at: number;
}

export interface AppLibraryItem {
  id: string;
  kind: "image" | "mixed" | "text";
  title: string;
  summary: string;
  reason?: string;
  content_md: string;
  tags: string[];
  media: AppMediaRef | null;
  created_at: number;
  updated_at: number;
}

export interface AppStickerItem {
  id: string;
  media: AppMediaRef;
  caption: string;
  emotions: string[];
  emoji: string | null;
  is_animated: boolean;
  use_count: number;
  last_used_at: number | null;
}

export interface AppDeviceSummary {
  device_id: string;
  name: string;
  platform: ClientPlatform;
  app_version: string;
  suite: PqcSuite;
  key_fingerprint: string;
  is_current: boolean;
  online: boolean;
  last_ack_seq: number;
  last_seen_at: number;
  created_at: number;
}

export interface AppMetaResponse {
  server_id: string;
  server_version: string;
  server_pubkey_fp: string;
  supported_suites: PqcSuite[];
  protocol_range: [number, number];
  companion: {
    name: string;
    avatar_media_id: string | null;
  };
  pairing_required: boolean;
}

export interface AppPairRequest {
  code: string;
  device_name: string;
  platform: ClientPlatform;
  app_version: string;
  suite: PqcSuite;
  device_ed25519_pk: string;
  device_mldsa65_pk: string;
}

export interface AppPairResponse {
  device_id: string;
  server_id: string;
  server_ed25519_pk: string;
  server_mldsa65_pk: string;
  pairing_sig_ed25519: string;
  pairing_sig_mldsa65: string;
  issued_at: number;
}

export interface CreatePairingCodeRequest {
  label?: string;
  ttl_sec?: number;
}

export interface CreatePairingCodeResponse {
  id: string;
  code: string;
  formatted_code: string;
  qr_uri: string;
  server_pubkey_fp: string;
  expires_at: number;
}

export interface AppProfileResponse {
  companion: {
    name: string;
    avatar_media_id: string | null;
    status: PresenceStatus;
  };
  pending_takeover: boolean;
  unread_feed_count: number;
}

export interface AppTimelineResponse {
  messages: AppMessage[];
  has_more: boolean;
  next_before_id: string | null;
  current_seq: number;
}

export interface AppSendMessageRequest {
  client_msg_id: string;
  thread_id?: "main" | string;
  text?: string;
  media_ids?: string[];
  sticker_id?: string;
  reply_to_msg_id?: string;
}

export interface AppSendMessageResponse {
  accepted: boolean;
  message: AppMessage;
  turn_id: string;
  seq: number;
}

export interface AppActiveTasksResponse {
  active_tasks: AppTaskCard[];
  pending_confirmations: AppConfirmCard[];
}

export interface AppConfirmRespondRequest {
  approved: boolean;
  confirm_token: string;
}

export interface AppConfirmRespondResponse {
  outcome: "approved" | "cancelled" | "expired" | "failed";
  message: string;
}

export interface AppFeedListResponse {
  items: AppFeedItem[];
  unread_count: number;
  has_more: boolean;
  next_before_id: string | null;
}

export interface AppLibraryListResponse {
  items: AppLibraryItem[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface AppStickerListResponse {
  stickers: AppStickerItem[];
  has_more: boolean;
  next_cursor: string | null;
}

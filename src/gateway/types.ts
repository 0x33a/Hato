import type { ImageContent } from "@earendil-works/pi-ai";
import type { ChannelName, HomeChannelPlatform, ProactiveChannelOption } from "../config/types.js";

export type { ChannelName, HomeChannelPlatform, ProactiveChannelOption };

export interface ChannelCapabilities {
  channel: ChannelName;
  supportsInlineConfirm: boolean;
  supportsDirectFileUpload: boolean;
}

export interface InboundAttachment {
  kind: "image" | "file" | "audio" | "sticker";
  filename?: string;
  mimeType?: string;
  localPath?: string;
  mediaId?: string;
  summary?: string;
  tgFileId?: string;
  tgFileUniqueId?: string;
  setName?: string;
  emoji?: string;
  isAnimated?: boolean;
}

export interface InboundMessage {
  channel: ChannelName;
  platformUserId: string;
  platformMsgId: string;
  /** Additional platform message IDs / reference indices (e.g. QQ C2C `message_scene.ext` `msg_idx`). */
  platformMsgAliases?: string[];
  canonicalUserId: string;
  replyToPlatformMsgId?: string;
  replyToText?: string;
  text: string;
  attachments: InboundAttachment[];
  images?: ImageContent[];
  timestampMs: number;
}

export interface InboundBatch {
  canonicalUserId: string;
  originChannel: ChannelName;
  originPlatformUserId: string;
  platformMsgIds: string[];
  latestPlatformMsgId: string;
  /** Additional platform message IDs / reference indices collected across messages in this batch. */
  platformMsgAliases?: string[];
  replyToPlatformMsgId?: string;
  replyToText?: string;
  combinedText: string;
  attachments: InboundAttachment[];
  images?: ImageContent[];
  firstTimestampMs: number;
  lastTimestampMs: number;
}

export interface OutboundConfirmAction {
  ticketId: string;
  briefTitle?: string;
  promptText: string;
  confirmToken?: string;
  requireTextToken?: boolean;
  confirmCommand?: string;
  cancelCommand?: string;
  confirmLabel?: string;
  cancelLabel?: string;
}

export interface ChannelAdapter {
  readonly capabilities: ChannelCapabilities;
  start(): Promise<void>;
  stop(): Promise<void>;
  sendTyping?(platformUserId: string): Promise<void>;
  sendText(platformUserId: string, text: string, replyToPlatformMsgId?: string): Promise<string | undefined>;
  sendBubbles(
    platformUserId: string,
    bubbles: string[],
    delayRangeMs: [number, number],
    replyToPlatformMsgId?: string,
  ): Promise<string[] | void>;
  sendPhoto?(platformUserId: string, photo: Buffer | string, caption?: string): Promise<void>;
  sendSticker?(
    platformUserId: string,
    opts: { fileId?: string; localPath?: string; caption?: string },
  ): Promise<void>;
  sendFile?(
    platformUserId: string,
    localPath: string,
    filename: string,
    caption?: string,
    signal?: AbortSignal,
  ): Promise<void>;
  sendConfirm?(platformUserId: string, confirm: OutboundConfirmAction): Promise<void>;
}

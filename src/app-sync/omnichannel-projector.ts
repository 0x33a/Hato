import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AppFeedItem } from "@hato/protocol";
import type { SendPhotoToUserFn } from "../browser/runtime.js";
import { isHiddenInternalTicketEvent } from "../db/repos/types.js";
import { parsePureErrorInterruptionNotice } from "../persona/interruption.js";
import type { HatoRepository, RawMessageChangeEvent, TicketChangeEvent } from "../db/repo.js";
import type { ChannelName } from "../gateway/types.js";
import { detectSafeRasterImageMime } from "../web-console/http-utils.js";
import type { AppEventHub } from "./event-hub.js";
import {
  inferExtFromMime,
  toAppConfirmCard,
  toAppFeedItem,
  toAppMessage,
  toAppTaskCard,
} from "./mappers.js";

export interface PublishFeedItemInput {
  canonicalUserId: string;
  kind: AppFeedItem["kind"];
  originChannel?: ChannelName;
  title: string;
  summary: string;
  bodyMd?: string;
  attachmentMediaIds?: string[];
  relatedMsgId?: string;
}

export interface AppOmnichannelProjectorDeps {
  repo: HatoRepository;
  eventHub: AppEventHub;
  getBubbleCfg: () => { enabled: boolean; maxPerTurn: number; delimiter: string };
}

/**
 * Single source of truth projecting all persisted `raw_messages`, `tickets`, and
 * feed items across `app`, `qq`, and `tg` into `AppEventHub`.
 */
export class AppOmnichannelProjector {
  private unsubMessages: (() => void) | null = null;
  private unsubTickets: (() => void) | null = null;

  constructor(private readonly deps: AppOmnichannelProjectorDeps) {}

  start(): void {
    if (this.unsubMessages || this.unsubTickets) return;
    this.unsubMessages = this.deps.repo.subscribeMessageChange((ev) => this.handleMessageChange(ev));
    this.unsubTickets = this.deps.repo.subscribeTicketChange((ev) => this.handleTicketChange(ev));
  }

  stop(): void {
    this.unsubMessages?.();
    this.unsubTickets?.();
    this.unsubMessages = null;
    this.unsubTickets = null;
  }

  private handleMessageChange(ev: RawMessageChangeEvent): void {
    const { record } = ev;
    if (isHiddenInternalTicketEvent(record)) return;
    if (record.role === "assistant" && parsePureErrorInterruptionNotice(record.content)) {
      return;
    }
    const msg = toAppMessage(record, {
      appRepo: this.deps.repo.app,
      bubbleCfg: this.deps.getBubbleCfg(),
      lookupReplyPreview: (id) => {
        const direct = this.deps.repo.getRawMessageById(record.canonicalUserId, id);
        if (direct) return direct.content;
        const byPlatform = this.deps.repo.findMessageByPlatformId(record.channel, id);
        return byPlatform && byPlatform.canonicalUserId === record.canonicalUserId
          ? byPlatform.content
          : null;
      },
    });
    this.deps.eventHub.publish(record.canonicalUserId, {
      type: ev.kind === "created" ? "message.created" : "message.updated",
      thread_id: msg.thread_id,
      message: msg,
    });
  }

  private handleTicketChange(ev: TicketChangeEvent): void {
    const { ticket, previousStatus } = ev;
    this.deps.eventHub.publish(ticket.canonicalUserId, {
      type: "task.card.upsert",
      task: toAppTaskCard(ticket),
    });

    if (ticket.status === "awaiting_confirm") {
      const card = toAppConfirmCard(ticket);
      if (card) {
        this.deps.eventHub.publish(ticket.canonicalUserId, {
          type: "confirm.required",
          confirm: card,
        });
      }
      return;
    }

    if (previousStatus === "awaiting_confirm" && ticket.status !== "awaiting_confirm") {
      const outcome =
        ticket.status === "done" || ticket.status === "running"
          ? "approved"
          : ticket.status === "cancelled" && ticket.progressNote === "确认令牌已过期"
            ? "expired"
            : ticket.status === "cancelled"
              ? "cancelled"
              : "expired";
      this.deps.eventHub.publish(ticket.canonicalUserId, {
        type: "confirm.resolved",
        ticket_id: ticket.id,
        outcome,
        ...(ticket.progressNote ? { summary: ticket.progressNote } : {}),
      });
    }
  }

  publishFeedItem(input: PublishFeedItemInput): AppFeedItem {
    const rec = this.deps.repo.app.createFeedItem({
      canonicalUserId: input.canonicalUserId,
      kind: input.kind,
      originChannel: input.originChannel,
      title: input.title,
      summary: input.summary,
      bodyMd: input.bodyMd,
      ...(input.attachmentMediaIds ? { attachmentsJson: JSON.stringify(input.attachmentMediaIds) } : {}),
      relatedMsgId: input.relatedMsgId,
    });
    const item = toAppFeedItem(rec, this.deps.repo.app);
    const unreadCount = this.deps.repo.app.countUnreadFeed(input.canonicalUserId);
    this.deps.eventHub.publish(input.canonicalUserId, {
      type: "feed.item.created",
      item,
      unread_count: unreadCount,
    });
    return item;
  }
}

/**
 * Wraps outbound photo delivery (QQ, TG, or App-only) so every sent photo is saved under
 * `dataDir/media/outbound`, registered in `app_media`, persisted in `raw_messages`, and projected to App.
 */
export function createAuditedPhotoSender(params: {
  repo: Pick<HatoRepository, "appendRawMessage">;
  dataDir: string;
  canonicalUserId: string;
  channel: ChannelName;
  imSendPhoto?: SendPhotoToUserFn;
}): SendPhotoToUserFn {
  return async (photo, caption) => {
    if (params.imSendPhoto) {
      await params.imSendPhoto(photo, caption);
    }
    const outboundDir = join(resolve(params.dataDir), "media", "outbound");
    mkdirSync(outboundDir, { recursive: true });
    const mimeType = detectSafeRasterImageMime(photo) ?? "image/png";
    const ext = inferExtFromMime(mimeType);
    const shaPrefix = createHash("sha256").update(photo).digest("hex").slice(0, 16);
    const filename = `photo_${shaPrefix}_${randomBytes(3).toString("hex")}${ext}`;
    const localPath = join(outboundDir, filename);
    writeFileSync(localPath, photo);

    params.repo.appendRawMessage({
      canonicalUserId: params.canonicalUserId,
      channel: params.channel,
      role: "assistant",
      content: caption?.trim() || "",
      attachments: [
        {
          kind: "image",
          localPath,
          mimeType,
          filename,
          ...(caption?.trim() ? { summary: caption.trim() } : {}),
        },
      ],
      createdAt: Date.now(),
    });
  };
}

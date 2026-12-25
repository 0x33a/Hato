import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import type {
  ActiveTurnSnapshot,
  AppMediaRef,
  AppMessage,
  AppSendMessageRequest,
  PresenceStatus,
  ServerEphemeralFrame,
} from "@hato/protocol";
import type { ActorLock } from "../bus/actor-bus.js";
import type { HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import type { TicketCoordinator } from "../dispatch/coordinator.js";
import { convertBufferToModelImage } from "../gateway/media.js";
import type { InboundAttachment, InboundBatch, InboundMessage } from "../gateway/types.js";
import type { CompactionManager } from "../memory/compaction.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import type { StickerStore } from "../stickers/store.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import type { AppEventHub } from "../app-sync/event-hub.js";
import type { LiveTurnBridge, LiveTurnHandle } from "../app-sync/live-turn-bridge.js";
import { createAuditedPhotoSender } from "../app-sync/omnichannel-projector.js";
import { toAppMediaRef, toAppMessage } from "../app-sync/mappers.js";

import { AppApiError } from "./app-http-utils.js";

export { AppApiError };

export interface AppTurnRunnerDeps {
  getConfig: () => HatoConfig;
  repo: HatoRepository;
  actorLock: ActorLock;
  getPersonaRuntime: () => IPersonaRuntime;
  compactionManager?: CompactionManager;
  getTicketCoordinator?: () => TicketCoordinator;
  getStickerStore?: () => StickerStore | null;
  tryHandleConfirmText?: (
    canonicalUserId: string,
    text: string,
  ) => Promise<{ handled: boolean; reply?: string }>;
  eventHub: AppEventHub;
  liveTurnBridge?: LiveTurnBridge;
  dataDir?: string;
  broadcastEphemeral: (frame: ServerEphemeralFrame) => void;
}

interface CachedSendResult {
  message: AppMessage;
  turnId: string;
  seq: number;
  expiresAt: number;
}

const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const IDEMPOTENCY_MAX_ENTRIES = 500;

export class AppTurnRunner {
  private readonly idempotency = new Map<string, CachedSendResult>();
  private activeTurn: { turnId: string; controller: AbortController; handle?: LiveTurnHandle } | null = null;

  constructor(private readonly deps: AppTurnRunnerDeps) {}

  getActiveTurn(): ActiveTurnSnapshot | null {
    return this.deps.liveTurnBridge?.getActiveTurn() ?? null;
  }

  getPresenceStatus(hasActiveTasks = false): PresenceStatus {
    if (this.deps.liveTurnBridge) {
      return this.deps.liveTurnBridge.getPresenceStatus(hasActiveTasks);
    }
    return hasActiveTasks ? "working" : "online";
  }

  private getBubbleCfg() {
    const b = this.deps.getConfig().gateway.bubbles;
    return {
      enabled: b.enabled,
      maxPerTurn: b.max_per_turn,
      delimiter: b.delimiter,
    };
  }

  private pruneIdempotency(now = Date.now()): void {
    for (const [key, entry] of this.idempotency) {
      if (entry.expiresAt <= now) this.idempotency.delete(key);
    }
    if (this.idempotency.size > IDEMPOTENCY_MAX_ENTRIES) {
      const excess = this.idempotency.size - IDEMPOTENCY_MAX_ENTRIES;
      let removed = 0;
      for (const key of this.idempotency.keys()) {
        this.idempotency.delete(key);
        if (++removed >= excess) break;
      }
    }
  }

  async sendMessage(
    canonicalUserId: string,
    req: AppSendMessageRequest,
  ): Promise<{ accepted: true; message: AppMessage; turnId: string; seq: number }> {
    const clientMsgId = (req.client_msg_id ?? "").trim();
    if (!clientMsgId) {
      throw new AppApiError(400, "INVALID_ARGUMENT", "client_msg_id is required");
    }

    const trimmedText = (req.text ?? "").trim();
    const mediaIds = Array.isArray(req.media_ids) ? req.media_ids.filter(Boolean) : [];
    const stickerId = req.sticker_id?.trim() || "";

    if (!trimmedText && mediaIds.length === 0 && !stickerId) {
      throw new AppApiError(400, "EMPTY_MESSAGE", "Message must contain text, media_ids, or sticker_id");
    }

    this.pruneIdempotency();
    const cached = this.idempotency.get(clientMsgId);
    if (cached) {
      return {
        accepted: true,
        message: cached.message,
        turnId: cached.turnId,
        seq: cached.seq,
      };
    }

    const attachments: InboundAttachment[] = [];
    const appMediaRefs: AppMediaRef[] = [];
    const modelImages: ImageContent[] = [];

    for (const mediaId of mediaIds) {
      const media = this.deps.repo.app.getMediaById(mediaId);
      if (!media || media.canonicalUserId !== canonicalUserId) {
        throw new AppApiError(404, "MEDIA_NOT_FOUND", `Media not found: ${mediaId}`);
      }
      if (!existsSync(media.localPath)) {
        throw new AppApiError(404, "MEDIA_MISSING", `Media file missing: ${mediaId}`);
      }
      appMediaRefs.push(toAppMediaRef(media));
      const attKind: InboundAttachment["kind"] =
        media.kind === "sticker"
          ? "sticker"
          : media.kind === "audio"
            ? "audio"
            : media.kind === "image" || media.kind === "gif"
              ? "image"
              : "file";
      attachments.push({
        kind: attKind,
        localPath: media.localPath,
        mediaId: media.id,
        mimeType: media.mimeType,
        summary: media.filename,
      });
      if ((media.kind === "image" || media.kind === "gif" || media.kind === "sticker") && media.mimeType.startsWith("image/")) {
        try {
          const buf = readFileSync(media.localPath);
          const converted = await convertBufferToModelImage({ buffer: buf, filePath: media.localPath });
          if (converted) modelImages.push(converted);
        } catch (err) {
          logWarn(
            "app-turn-runner",
            `failed to convert image media for model input (mediaId=${media.id}, path=${media.localPath}): ${summarizeError(err)}`,
          );
        }
      }
    }

    if (stickerId) {
      const store = this.deps.getStickerStore?.();
      const sticker = store?.getById(canonicalUserId, stickerId);
      if (!sticker) {
        throw new AppApiError(404, "STICKER_NOT_FOUND", `Sticker not found: ${stickerId}`);
      }
      attachments.push({
        kind: "sticker",
        localPath: sticker.localPath,
        mimeType: sticker.mimeType,
        summary: sticker.caption || "sticker",
      });
      if (existsSync(sticker.localPath)) {
        try {
          const buf = readFileSync(sticker.localPath);
          const converted = await convertBufferToModelImage({ buffer: buf, filePath: sticker.localPath });
          if (converted) modelImages.push(converted);
        } catch (err) {
          logWarn(
            "app-turn-runner",
            `failed to convert sticker for model input (stickerId=${sticker.id}, path=${sticker.localPath}): ${summarizeError(err)}`,
          );
        }
      }
    }

    const now = Date.now();
    const optimisticMsgId = `msg_app_${now.toString(36)}_${randomBytes(3).toString("hex")}`;
    const turnId = `turn_${randomBytes(6).toString("hex")}`;

    let replyTo: AppMessage["reply_to"];
    let replyToText: string | undefined;
    if (req.reply_to_msg_id) {
      const quoted = this.deps.repo.getRawMessageById(canonicalUserId, req.reply_to_msg_id);
      if (quoted) {
        replyToText = quoted.content.slice(0, 120);
        replyTo = { msg_id: quoted.id, preview: replyToText };
      }
    }

    const userMessage: AppMessage = {
      id: optimisticMsgId,
      client_msg_id: clientMsgId,
      thread_id: req.thread_id || "main",
      role: "user",
      origin_channel: "app",
      bubbles: trimmedText ? [trimmedText] : [],
      attachments: appMediaRefs,
      ...(replyTo ? { reply_to: replyTo } : {}),
      created_at: now,
    };

    const ev = this.deps.eventHub.publish(canonicalUserId, {
      type: "message.created",
      thread_id: userMessage.thread_id,
      message: userMessage,
    });

    this.idempotency.set(clientMsgId, {
      message: userMessage,
      turnId,
      seq: ev.seq,
      expiresAt: now + IDEMPOTENCY_TTL_MS,
    });

    const batch: InboundBatch = {
      canonicalUserId,
      originChannel: "app",
      originPlatformUserId: canonicalUserId,
      platformMsgIds: [clientMsgId],
      latestPlatformMsgId: clientMsgId,
      combinedText: trimmedText,
      attachments,
      images: modelImages,
      ...(replyToText ? { replyToText } : {}),
      ...(req.reply_to_msg_id ? { replyToPlatformMsgId: req.reply_to_msg_id } : {}),
      firstTimestampMs: now,
      lastTimestampMs: now,
    };

    // Run asynchronously so HTTP 202 / WS chat.ack return immediately.
    void this.executeTurnInBackground(canonicalUserId, batch, modelImages, turnId, userMessage);

    return {
      accepted: true,
      message: userMessage,
      turnId,
      seq: ev.seq,
    };
  }

  private async executeTurnInBackground(
    canonicalUserId: string,
    batch: InboundBatch,
    modelImages: ImageContent[],
    turnId: string,
    userMessage: AppMessage,
  ): Promise<void> {
    if (this.deps.tryHandleConfirmText && batch.combinedText.trim()) {
      try {
        const handled = await this.deps.tryHandleConfirmText(canonicalUserId, batch.combinedText.trim());
        if (handled.handled) {
          this.deps.repo.appendRawMessage({
            canonicalUserId,
            channel: "app",
            role: "user",
            content: batch.combinedText.trim(),
            attachments: batch.attachments,
            createdAt: batch.firstTimestampMs,
          });
          if (handled.reply?.trim()) {
            this.deps.repo.appendRawMessage({
              canonicalUserId,
              channel: "app",
              role: "assistant",
              content: handled.reply.trim(),
              createdAt: Date.now(),
            });
            this.deps.getPersonaRuntime().refreshTranscriptFromDb();
          }
          return;
        }
      } catch (err) {
        logWarn("APP", `tryHandleConfirmText failed: ${summarizeError(err)}`);
      }
    }

    const ticketCoordinator = this.deps.getTicketCoordinator?.();
    if (ticketCoordinator) {
      const routed = await ticketCoordinator
        .tryRouteInboundToTicket(batch)
        .catch(() => ({ handledByTicket: false as const }));
      if (routed.handledByTicket) {
        this.deps.getPersonaRuntime().refreshTranscriptFromDb();
        return;
      }
    }

    const controller = new AbortController();
    const endTurn = this.deps.compactionManager?.beginTurn(canonicalUserId);

    try {
      await this.deps.actorLock.run(canonicalUserId, async () => {
        const beforeIds = new Set(
          this.deps.repo.listRecentMessages(canonicalUserId, 20).map((m) => m.id),
        );

        const liveTurn = this.deps.liveTurnBridge?.beginTurn({
          turnId,
          threadId: userMessage.thread_id,
          originChannel: "app",
          triggerMsgId: userMessage.id,
          initialLabel: "思考中…",
        });
        this.activeTurn = { turnId, controller, handle: liveTurn };

        if (!liveTurn) {
          this.deps.broadcastEphemeral({
            type: "presence.state",
            status: "thinking",
            detail_text: "思考中…",
          });
          this.deps.broadcastEphemeral({
            type: "turn.started",
            turn_id: turnId,
            thread_id: userMessage.thread_id,
            origin_channel: "app",
            trigger_msg_id: userMessage.id,
          });
          this.deps.broadcastEphemeral({
            type: "turn.status",
            turn_id: turnId,
            phase: "thinking",
            label: "思考中…",
          });
        }

        try {
          const committedBubbles: string[] = [];
          const sendPhotoToUser = this.deps.dataDir
            ? createAuditedPhotoSender({
                repo: this.deps.repo,
                dataDir: this.deps.dataDir,
                canonicalUserId,
                channel: "app",
              })
            : undefined;
          const output = await this.deps
            .getPersonaRuntime()
            .handleUserBatch(batch, modelImages, {
              signal: controller.signal,
              ...(sendPhotoToUser ? { sendPhotoToUser } : {}),
              onTextDelta: (delta) => liveTurn?.pushDelta(delta),
              onActivityPhase: (phase, label) => liveTurn?.setPhase(phase, label),
              sendBubblesToUser: async (earlyBubbles) => {
                for (const text of earlyBubbles) {
                  if (!text.trim()) continue;
                  const idx = committedBubbles.length;
                  committedBubbles.push(text);
                  if (liveTurn) {
                    liveTurn.commitBubble(text);
                  } else {
                    this.deps.broadcastEphemeral({
                      type: "turn.bubble_commit",
                      turn_id: turnId,
                      bubble_index: idx,
                      text,
                    });
                  }
                }
              },
            });

          if (output.abortedByStop || controller.signal.aborted) {
            if (liveTurn) liveTurn.abort();
            else this.deps.broadcastEphemeral({ type: "turn.aborted", turn_id: turnId });
            return;
          }

          const finalBubbles = output.bubbles.filter((b) => b.trim().length > 0);
          for (let i = committedBubbles.length; i < finalBubbles.length; i++) {
            const text = finalBubbles[i]!;
            committedBubbles.push(text);
            if (liveTurn) {
              liveTurn.commitBubble(text);
            } else {
              this.deps.broadcastEphemeral({
                type: "turn.bubble_commit",
                turn_id: turnId,
                bubble_index: i,
                text,
              });
            }
          }

          const afterMessages = this.deps.repo
            .listRecentMessages(canonicalUserId, 20)
            .filter((m) => !beforeIds.has(m.id) && m.role === "assistant");

          let finalMsgId: string | undefined;
          if (afterMessages.length > 0) {
            finalMsgId = afterMessages[afterMessages.length - 1]!.id;
          } else if (finalBubbles.length > 0 && !output.silent) {
            const saved = this.deps.repo.appendRawMessage({
              canonicalUserId,
              channel: "app",
              role: "assistant",
              content: finalBubbles.join(this.getBubbleCfg().delimiter),
              createdAt: Date.now(),
            });
            finalMsgId = saved.id;
          }

          if (liveTurn) {
            liveTurn.finish(finalMsgId);
          } else {
            this.deps.broadcastEphemeral({
              type: "turn.finished",
              turn_id: turnId,
              ...(finalMsgId ? { final_msg_id: finalMsgId } : {}),
            });
          }
        } catch (err) {
          if (controller.signal.aborted) {
            if (liveTurn) liveTurn.abort();
            else this.deps.broadcastEphemeral({ type: "turn.aborted", turn_id: turnId });
          } else {
            const msg = summarizeError(err);
            if (liveTurn) liveTurn.fail(msg, true);
            else {
              this.deps.broadcastEphemeral({
                type: "turn.error",
                turn_id: turnId,
                message: msg,
                retryable: true,
              });
            }
          }
        } finally {
          if (this.activeTurn?.turnId === turnId) {
            this.activeTurn = null;
          }
          if (!liveTurn) {
            this.deps.broadcastEphemeral({
              type: "presence.state",
              status: "online",
            });
          }
        }
      });
    } finally {
      endTurn?.({ completed: !controller.signal.aborted });
    }
  }

  stopTurn(canonicalUserId: string, turnId: string): { ok: boolean; turnId: string; status: string } {
    if (!this.activeTurn) {
      return { ok: false, turnId, status: "not_found" };
    }
    if (turnId !== "active" && this.activeTurn.turnId !== turnId) {
      return { ok: false, turnId, status: "not_found" };
    }
    const stoppedId = this.activeTurn.turnId;
    this.activeTurn.controller.abort();
    this.deps.getPersonaRuntime().abortActiveTurn(canonicalUserId);
    if (this.activeTurn.handle) {
      this.activeTurn.handle.abort();
    } else {
      this.deps.broadcastEphemeral({ type: "turn.aborted", turn_id: stoppedId });
    }
    return { ok: true, turnId: stoppedId, status: "aborted" };
  }

  stopAll(): void {
    if (this.activeTurn) {
      this.activeTurn.controller.abort();
      this.activeTurn = null;
    }
  }
}

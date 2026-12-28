import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { resolveGatewayRetryConfig, toConfigGetter, type HatoConfig } from "../config/app.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import { logError, logInfo, logWarn, summarizeError } from "../utils/logger.js";
import { retryWithBackoff } from "../utils/retry.js";
import { formatGatewayMessageLog } from "./msg-log.js";
import {
  QQ_MEDIA_TYPE_FILE,
  QQ_MEDIA_TYPE_IMAGE,
  QQ_OP_DISPATCH,
  QQ_OP_HEARTBEAT_ACK,
  QQ_OP_HELLO,
  QQ_OP_INVALID_SESSION,
  QQ_OP_RECONNECT,
  QqApiError,
  QqOpenApiClient,
  type QqSendMessageRequest,
  type QqSendMessageResponse,
} from "./qq-client.js";
import {
  QQ_MAX_MESSAGE_LENGTH,
  buildQqConfirmCardPayloads,
  buildQqEffectiveInboundText,
  buildQqGatewayAuthPayload,
  buildQqHeartbeatPayload,
  containsQqMarkdownSyntax,
  extractQqAuthorOpenId,
  extractQqInboundMsgElements,
  extractQqInboundReplyIds,
  extractQqSentPlatformIds,
  formatQqArkSummary,
  parseQqForwardPayload,
  parseQqGatewayPayload,
  parseQqSethomeCommand,
  processQqInboundAttachments,
  sleepAbortable,
  splitQqText,
  type PassiveReplyState,
  type QqC2CMessageEvent,
  type QqGatewayPayload,
} from "./qq-format.js";
import { normalizePlatformMsgIds } from "./reply-context.js";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  InboundMessage,
  OutboundConfirmAction,
} from "./types.js";

export {
  cleanQqFaceTags,
  containsQqMarkdownSyntax,
  extractQqInboundMsgElements,
  extractQqInboundReplyIds,
  extractQqSentPlatformIds,
  formatQqArkDataSummary,
  formatQqMsgElement,
  parseQqForwardPayload,
  parseQqMessageSceneExt,
  splitQqText,
} from "./qq-format.js";

const QQ_PASSIVE_WINDOW_MS = 5 * 60 * 1000;
const QQ_MAX_PASSIVE_SEQ = 4;

export const QQ_CAPABILITIES: ChannelCapabilities = {
  channel: "qq",
  supportsInlineConfirm: false,
  supportsDirectFileUpload: true,
};

export interface QqClaimHomeParams {
  channel: "qq";
  platformUserId: string;
  code: string;
}

export interface QqAdapterDeps {
  config?: HatoConfig;
  getConfig?: () => HatoConfig;
  appId: string;
  clientSecret: string;
  proxyRouter: ScopedProxyRouter;
  onInboundMessage: (msg: InboundMessage) => void | Promise<void>;
  onClaimHome?: (params: QqClaimHomeParams) => Promise<{ ok: boolean; reply: string }>;
  tokenUrl?: string;
}

/**
 * QQ Official Bot C2C adapter using OpenAPI v2 + WebSocket Gateway.
 */
export class QqAdapter implements ChannelAdapter {
  readonly capabilities = QQ_CAPABILITIES;

  private readonly getConfig: () => HatoConfig;
  private readonly client: QqOpenApiClient;
  private readonly proxyRouter: ScopedProxyRouter;
  private readonly deps: QqAdapterDeps;
  private readonly passiveState = new Map<string, PassiveReplyState>();
  private readonly msgSeqByMsgId = new Map<string, number>();
  private readonly pendingMessageTasks = new Set<Promise<void>>();
  private readonly inMessageHandlerAls = new AsyncLocalStorage<boolean>();

  private stopped = true;
  private ws: WebSocket | null = null;
  private loopPromise: Promise<void> | null = null;
  private reconnectAbort: AbortController | null = null;
  private sessionId = "";
  private seq = 0;
  private markdownSupported: boolean | null = null;
  private confirmKeyboardSupported: boolean | null = null;
  private arkSupported: boolean | null = null;

  constructor(deps: QqAdapterDeps) {
    const initialSource = deps.getConfig ?? deps.config;
    if (!initialSource) {
      throw new Error("QqAdapter requires getConfig or config");
    }
    this.deps = deps;
    this.getConfig = toConfigGetter(initialSource);
    const initialConfig = this.getConfig();
    this.proxyRouter = deps.proxyRouter;
    this.client = new QqOpenApiClient({
      baseUrl: initialConfig.gateway.qq.base_url,
      appId: deps.appId,
      clientSecret: deps.clientSecret,
      proxyRouter: deps.proxyRouter,
      tokenUrl: deps.tokenUrl,
    });
  }

  private get config(): HatoConfig {
    return this.getConfig();
  }

  onConfigReloaded(): void {
    const nextConfig = this.config;
    this.client.updateBaseUrl(nextConfig.gateway.qq.base_url);
    const nextAppId = nextConfig.gateway.qq.app_id.trim();
    const nextSecret = process.env[nextConfig.gateway.qq.client_secret_env]?.trim() ?? "";
    if (nextAppId && nextSecret) {
      const credsChanged = this.client.updateCredentials(nextAppId, nextSecret);
      if (credsChanged && this.ws && !this.stopped) {
        try {
          this.ws.close(4001, "Credentials updated");
        } catch {
          // ignore
        }
      }
    }
  }

  getStatus(): { running: boolean; online: boolean; sessionId?: string } {
    return {
      running: !this.stopped,
      online: !this.stopped && this.ws !== null && Boolean(this.sessionId),
      sessionId: this.sessionId || undefined,
    };
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.reconnectAbort = new AbortController();
    logInfo("QQ", `starting QQ Official Bot gateway (appId=${this.deps.appId})...`);
    this.loopPromise = this.runGatewayLoop().catch((err) => {
      if (!this.stopped) {
        logError("QQ", "gateway loop crashed", err);
      }
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.reconnectAbort?.abort();
    this.reconnectAbort = null;
    try {
      this.ws?.close(1000, "shutdown");
    } catch {
      // ignore close errors
    }
    this.ws = null;
    if (this.loopPromise) {
      await this.loopPromise.catch(() => undefined);
      this.loopPromise = null;
    }
    if (this.inMessageHandlerAls.getStore() !== true && this.pendingMessageTasks.size > 0) {
      await Promise.allSettled([...this.pendingMessageTasks]);
    }
    logInfo("QQ", "QQ Official Bot gateway stopped");
  }

  private async runWithRetry<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return retryWithBackoff(fn, {
      policy: resolveGatewayRetryConfig(this.config),
      signal,
    });
  }

  private allocateMsgSeq(msgId: string): number | undefined {
    const seq = this.msgSeqByMsgId.get(msgId) ?? 1;
    if (seq > QQ_MAX_PASSIVE_SEQ) {
      return undefined;
    }
    this.msgSeqByMsgId.set(msgId, seq + 1);
    if (this.msgSeqByMsgId.size > 200) {
      const firstKey = this.msgSeqByMsgId.keys().next().value;
      if (firstKey) this.msgSeqByMsgId.delete(firstKey);
    }
    return seq;
  }

  private resolvePassiveReply(
    platformUserId: string,
    explicitMsgId?: string,
  ): { msg_id: string; msg_seq: number } | undefined {
    if (explicitMsgId) {
      const seq = this.allocateMsgSeq(explicitMsgId);
      return seq !== undefined ? { msg_id: explicitMsgId, msg_seq: seq } : undefined;
    }

    const state = this.passiveState.get(platformUserId);
    if (!state) return undefined;
    if (Date.now() - state.receivedAtMs > QQ_PASSIVE_WINDOW_MS) {
      this.passiveState.delete(platformUserId);
      return undefined;
    }
    const seq = this.allocateMsgSeq(state.msgId);
    return seq !== undefined ? { msg_id: state.msgId, msg_seq: seq } : undefined;
  }

  private async sendTextChunks(
    platformUserId: string,
    text: string,
    replyToPlatformMsgId?: string,
  ): Promise<string[]> {
    const chunks = splitQqText(text, QQ_MAX_MESSAGE_LENGTH);
    const sentIds: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const passiveId = i === 0 ? replyToPlatformMsgId : undefined;
      let sent: QqSendMessageResponse | undefined;

      if (this.markdownSupported !== false && containsQqMarkdownSyntax(chunk)) {
        const mdPassive = this.resolvePassiveReply(platformUserId, passiveId);
        const mdReq: QqSendMessageRequest = {
          msg_type: 2,
          markdown: { content: chunk },
          ...(mdPassive ? mdPassive : {}),
        };
        try {
          sent = await this.client.sendC2CMessage(platformUserId, mdReq);
          this.markdownSupported = true;
        } catch (err) {
          if (err instanceof QqApiError) {
            if (this.markdownSupported === null) {
              logWarn(
                "QQ",
                `native markdown (msg_type=2) rejected (${summarizeError(err)}); falling back to plain text`,
              );
            }
            this.markdownSupported = false;
          } else {
            throw err;
          }
        }
      }

      if (!sent) {
        const passive = this.resolvePassiveReply(platformUserId, passiveId);
        const req: QqSendMessageRequest = {
          content: chunk,
          msg_type: 0,
          ...(passive ? passive : {}),
        };
        sent = await this.runWithRetry(() => this.client.sendC2CMessage(platformUserId, req));
      }
      sentIds.push(...extractQqSentPlatformIds(sent));
    }
    console.log(
      formatGatewayMessageLog({
        direction: "outbound",
        channel: "qq",
        timeZone: this.config.owner.timezone,
        userSlug: this.config.owner.canonical_user_id,
        text,
      }),
    );
    return normalizePlatformMsgIds(sentIds);
  }

  async sendText(
    platformUserId: string,
    text: string,
    replyToPlatformMsgId?: string,
  ): Promise<string | undefined> {
    const sentIds = await this.sendTextChunks(platformUserId, text, replyToPlatformMsgId);
    return sentIds.length > 0 ? sentIds.join(",") : undefined;
  }

  async sendBubbles(
    platformUserId: string,
    bubbles: string[],
    delayRangeMs: [number, number],
    replyToPlatformMsgId?: string,
  ): Promise<string[]> {
    const filtered = bubbles.filter((b) => b.trim());
    const sentIds: string[] = [];
    for (let i = 0; i < filtered.length; i++) {
      if (i > 0) {
        const [minMs, maxMs] = delayRangeMs;
        const delayMs =
          maxMs > minMs ? minMs + Math.floor(Math.random() * (maxMs - minMs + 1)) : minMs;
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
      const chunkIds = await this.sendTextChunks(
        platformUserId,
        filtered[i]!,
        i === 0 ? replyToPlatformMsgId : undefined,
      );
      sentIds.push(...chunkIds);
    }
    return normalizePlatformMsgIds(sentIds);
  }

  async sendPhoto(platformUserId: string, photo: Buffer | string, caption?: string): Promise<void> {
    const buf = typeof photo === "string" ? readFileSync(photo) : photo;
    const uploaded = await this.runWithRetry(() =>
      this.client.uploadC2CMediaChunked(platformUserId, buf, "image.png", QQ_MEDIA_TYPE_IMAGE),
    );
    const passive = this.resolvePassiveReply(platformUserId);
    await this.runWithRetry(() =>
      this.client.sendC2CMessage(platformUserId, {
        content: caption ?? "",
        msg_type: 7,
        media: {
          file_type: QQ_MEDIA_TYPE_IMAGE,
          file_info: uploaded.file_info,
        },
        ...(passive ? passive : {}),
      }),
    );
    console.log(
      formatGatewayMessageLog({
        direction: "outbound",
        channel: "qq",
        timeZone: this.config.owner.timezone,
        userSlug: this.config.owner.canonical_user_id,
        text: caption ?? "",
        attachments: [{ kind: "image", filename: "image.png" }],
      }),
    );
  }

  async sendSticker(
    platformUserId: string,
    opts: { fileId?: string; localPath?: string; caption?: string },
  ): Promise<void> {
    if (!opts.localPath) {
      throw new Error("QQ 无法仅通过 TG file_id 发送贴纸，缺少本地图片文件");
    }
    await this.sendFile(platformUserId, opts.localPath, basename(opts.localPath), opts.caption);
  }

  async sendFile(
    platformUserId: string,
    localPath: string,
    filename: string,
    caption?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("QQ sendFile aborted");
    }
    const buf = readFileSync(localPath);
    const isImage = /\.(png|jpe?g|webp|gif)$/i.test(filename);
    const fileType = isImage ? QQ_MEDIA_TYPE_IMAGE : QQ_MEDIA_TYPE_FILE;
    const uploaded = await this.runWithRetry(
      () => this.client.uploadC2CMediaChunked(platformUserId, buf, filename, fileType, signal),
      signal,
    );
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("QQ sendFile aborted");
    }
    const passive = this.resolvePassiveReply(platformUserId);
    await this.runWithRetry(
      () =>
        this.client.sendC2CMessage(
          platformUserId,
          {
            content: caption ?? "",
            msg_type: 7,
            media: {
              file_type: fileType,
              file_info: uploaded.file_info,
            },
            ...(passive ? passive : {}),
          },
          signal,
        ),
      signal,
    );
    console.log(
      formatGatewayMessageLog({
        direction: "outbound",
        channel: "qq",
        timeZone: this.config.owner.timezone,
        userSlug: this.config.owner.canonical_user_id,
        text: caption ?? "",
        attachments: [{ kind: isImage ? "image" : "file", filename }],
      }),
    );
  }

  async sendConfirm(platformUserId: string, confirm: OutboundConfirmAction): Promise<void> {
    const cards = buildQqConfirmCardPayloads(confirm);
    const logOutbound = () => {
      console.log(
        formatGatewayMessageLog({
          direction: "outbound",
          channel: "qq",
          timeZone: this.config.owner.timezone,
          userSlug: this.config.owner.canonical_user_id,
          text: `[confirm:${confirm.ticketId}] ${confirm.promptText}`,
        }),
      );
    };

    const tryCard = async (
      reqBase: QqSendMessageRequest,
      wasNull: boolean,
      onReject: () => void,
      onSuccess: () => void,
      rejectLogPrefix: string,
      rejectLogSuffix: string,
    ): Promise<boolean> => {
      const passive = this.resolvePassiveReply(platformUserId);
      try {
        await this.client.sendC2CMessage(platformUserId, {
          ...reqBase,
          ...(passive ? passive : {}),
        });
        onSuccess();
        logOutbound();
        return true;
      } catch (err) {
        if (err instanceof QqApiError) {
          if (wasNull) {
            logWarn("QQ", `${rejectLogPrefix} (${summarizeError(err)}); ${rejectLogSuffix}`);
          }
          onReject();
          return false;
        }
        throw err;
      }
    };

    // 1. Progressive native card: Markdown (msg_type=2) + custom input-command keyboard
    if (this.confirmKeyboardSupported !== false && this.markdownSupported !== false) {
      const sent = await tryCard(
        cards.markdownKeyboardReq,
        this.confirmKeyboardSupported === null,
        () => {
          this.confirmKeyboardSupported = false;
        },
        () => {
          this.confirmKeyboardSupported = true;
          this.markdownSupported = true;
        },
        "confirm markdown+keyboard card rejected",
        "falling back to markdown card",
      );
      if (sent) return;
    }

    // 2. Markdown card (msg_type=2) without keyboard
    if (this.markdownSupported !== false) {
      const sent = await tryCard(
        cards.markdownReq,
        this.markdownSupported === null,
        () => {
          this.markdownSupported = false;
        },
        () => {
          this.markdownSupported = true;
        },
        "confirm markdown card (msg_type=2) rejected",
        "falling back to ark card",
      );
      if (sent) return;
    }

    // 3. Ark card (msg_type=3, template_id=23)
    if (this.arkSupported !== false) {
      const sent = await tryCard(
        cards.arkReq,
        this.arkSupported === null,
        () => {
          this.arkSupported = false;
        },
        () => {
          this.arkSupported = true;
        },
        "confirm ark card (msg_type=3) rejected",
        "falling back to plain text",
      );
      if (sent) return;
    }

    // 4. Plain-text fallback via sendText
    await this.sendText(platformUserId, cards.plainCard);
  }

  private isAllowedOwner(userOpenId: string): boolean {
    return this.config.owner.channels.qq.open_ids.includes(userOpenId);
  }

  private async runGatewayLoop(): Promise<void> {
    let backoffMs = 1000;
    while (!this.stopped) {
      let becameReady = false;
      try {
        becameReady = await this.connectOnce();
      } catch (err) {
        if (this.stopped) break;
        logWarn("QQ", `gateway disconnected: ${summarizeError(err)}`);
      }
      if (this.stopped) break;
      if (becameReady) {
        backoffMs = 1000;
      }
      await sleepAbortable(backoffMs, this.reconnectAbort?.signal);
      backoffMs = Math.min(30_000, backoffMs * 2);
    }
  }

  private async connectOnce(): Promise<boolean> {
    const abortSignal = this.reconnectAbort?.signal;
    const gatewayUrl = await this.client.getGatewayUrl(abortSignal);
    if (this.stopped) return false;
    const token = await this.client.getToken(abortSignal);
    if (this.stopped) return false;
    const proxyRes = this.proxyRouter.resolveScope("gateway.qq");
    let proxyUrl: string | undefined;
    if (proxyRes.mode === "proxy") {
      if (/^https?:\/\//i.test(proxyRes.url)) {
        proxyUrl = proxyRes.url;
      } else {
        logWarn(
          "QQ",
          `QQ WebSocket 仅支持 http:// / https:// 代理，当前 scope gateway.qq 配置为 ${proxyRes.url}（REST 请求仍走该代理，WebSocket 将直连）`,
        );
      }
    }
    if (this.stopped) return false;

    return await new Promise<boolean>((resolvePromise, rejectPromise) => {
      const ws = new WebSocket(gatewayUrl, proxyUrl ? ({ proxy: proxyUrl } as unknown as ConstructorParameters<typeof WebSocket>[1]) : undefined);
      this.ws = ws;

      let ready = false;
      let settled = false;
      let serverRequestedReconnect = false;
      let hbTimer: ReturnType<typeof setInterval> | null = null;
      let hbAcked = true;

      const cleanup = () => {
        if (hbTimer) {
          clearInterval(hbTimer);
          hbTimer = null;
        }
        if (this.ws === ws) {
          this.ws = null;
        }
      };

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) rejectPromise(err);
        else resolvePromise(ready);
      };

      if (this.stopped) {
        try {
          ws.close(1000, "shutdown");
        } catch {
          // ignore close errors
        }
        finish();
        return;
      }

      const sendPayload = (payload: QqGatewayPayload) => {
        ws.send(JSON.stringify(payload));
      };

      ws.addEventListener("message", (event) => {
        const payload = parseQqGatewayPayload(String(event.data));
        if (!payload) return;

        if (payload.op === QQ_OP_HELLO) {
          const d = (payload.d ?? {}) as { heartbeat_interval?: number };
          const intervalMs = d.heartbeat_interval && d.heartbeat_interval > 0 ? d.heartbeat_interval : 41_250;

          if (this.sessionId) {
            logInfo("QQ", `resuming gateway session ${this.sessionId} (seq=${this.seq})`);
          } else {
            logInfo("QQ", "identifying QQ gateway session");
          }
          sendPayload(buildQqGatewayAuthPayload(token, this.sessionId, this.seq));

          if (hbTimer) {
            clearInterval(hbTimer);
            hbTimer = null;
          }
          hbAcked = true;
          hbTimer = setInterval(() => {
            if (!hbAcked) {
              logWarn("QQ", "heartbeat ACK timeout, closing WebSocket to reconnect");
              ws.close(4000, "heartbeat timeout");
              return;
            }
            hbAcked = false;
            sendPayload(buildQqHeartbeatPayload(this.seq));
          }, intervalMs);
          hbTimer.unref?.();
          return;
        }

        if (payload.op === QQ_OP_HEARTBEAT_ACK) {
          hbAcked = true;
          return;
        }

        if (payload.op === QQ_OP_RECONNECT) {
          serverRequestedReconnect = true;
          logInfo("QQ", "server requested reconnect (op=7); reconnecting");
          ws.close(4000, "server reconnect");
          return;
        }

        if (payload.op === QQ_OP_INVALID_SESSION) {
          logWarn("QQ", "invalid session (op=9), resetting session state");
          this.sessionId = "";
          this.seq = 0;
          ws.close(4000, "invalid session");
          return;
        }

        if (payload.op === QQ_OP_DISPATCH) {
          if (typeof payload.s === "number" && payload.s > 0) {
            this.seq = payload.s;
          }
          if (payload.t === "READY") {
            const d = (payload.d ?? {}) as { session_id?: string };
            this.sessionId = d.session_id ?? "";
            ready = true;
            logInfo("QQ", `gateway READY (session_id=${this.sessionId})`);
            return;
          }
          if (payload.t === "RESUMED") {
            ready = true;
            logInfo("QQ", "gateway RESUMED");
            return;
          }
          if (payload.t === "C2C_MESSAGE_CREATE") {
            const task = this.inMessageHandlerAls
              .run(true, () => this.handleC2CMessage(payload.d as QqC2CMessageEvent))
              .catch((err) => {
                logError("QQ", "failed to handle C2C_MESSAGE_CREATE", err);
              })
              .finally(() => {
                this.pendingMessageTasks.delete(task);
              });
            this.pendingMessageTasks.add(task);
          }
        }
      });

      ws.addEventListener("close", (event) => {
        const code = event.code;
        if (code > 4000 && code !== 4008 && code !== 4009) {
          this.sessionId = "";
          this.seq = 0;
        }
        if (this.stopped || serverRequestedReconnect) {
          finish();
        } else {
          finish(new Error(`WebSocket closed (code=${code} reason=${event.reason || "none"})`));
        }
      });

      ws.addEventListener("error", () => {
        if (this.stopped || serverRequestedReconnect) {
          finish();
        } else {
          finish(new Error("WebSocket error"));
        }
      });
    });
  }

  private async handleC2CMessage(evt: QqC2CMessageEvent): Promise<void> {
    const userOpenId = extractQqAuthorOpenId(evt);
    if (!userOpenId || !evt.id) return;

    this.passiveState.set(userOpenId, {
      msgId: evt.id,
      receivedAtMs: Date.now(),
    });

    const text = (evt.content ?? "").trim();

    if (!this.isAllowedOwner(userOpenId)) {
      if (this.config.owner.channels.qq.open_ids.length === 0 && this.deps.onClaimHome) {
        const claim = parseQqSethomeCommand(text);
        if (claim.isSethome) {
          if (!claim.code) {
            await this.sendText(
              userOpenId,
              "当前 QQ 机器人尚未绑定主人账号，请带上控制台或启动终端中显示的配对码发送：/sethome <配对码>",
              evt.id,
            );
            return;
          }
          const result = await this.deps.onClaimHome({
            channel: "qq",
            platformUserId: userOpenId,
            code: claim.code,
          });
          await this.sendText(userOpenId, result.reply, evt.id);
          return;
        }
      }
      logWarn("QQ", `rejected message from unbound open_id=${userOpenId}`);
      return;
    }

    const forwardNotes: string[] = [];
    const parsedContentForward = parseQqForwardPayload(text);
    if (parsedContentForward) {
      forwardNotes.push(parsedContentForward);
    }
    const arkSummary = formatQqArkSummary(evt.ark);
    if (arkSummary) {
      forwardNotes.push(arkSummary);
    }
    const { replyToText, supplementalNotes } = extractQqInboundMsgElements(evt);
    if (supplementalNotes.length > 0) {
      forwardNotes.push(...supplementalNotes);
    }

    const { attachments, images, forwardNotes: attachmentForwardNotes } =
      await processQqInboundAttachments({
        rawAttachments: evt.attachments ?? [],
        dataDir: dirname(this.config.paths.sqlite),
        runWithProxy: (fn) => this.proxyRouter.runWithScope("gateway.qq", fn),
        allowPrivateNetworkUrls: ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
          new URL(this.config.gateway.qq.base_url).hostname,
        ),
      });
    forwardNotes.push(...attachmentForwardNotes);

    const effectiveText = buildQqEffectiveInboundText(text, parsedContentForward, forwardNotes);

    if (!effectiveText && attachments.length === 0) return;

    console.log(
      formatGatewayMessageLog({
        direction: "inbound",
        channel: "qq",
        timeZone: this.config.owner.timezone,
        userSlug: this.config.owner.canonical_user_id,
        text: effectiveText,
        attachments,
      }),
    );

    const tsMs = evt.timestamp ? Date.parse(evt.timestamp) || Date.now() : Date.now();
    const { msgIdx, replyToPlatformMsgId } = extractQqInboundReplyIds(evt);
    const platformMsgAliases = msgIdx && msgIdx !== evt.id ? [msgIdx] : undefined;
    await this.deps.onInboundMessage({
      channel: "qq",
      platformUserId: userOpenId,
      platformMsgId: evt.id,
      ...(platformMsgAliases ? { platformMsgAliases } : {}),
      canonicalUserId: this.config.owner.canonical_user_id,
      replyToPlatformMsgId,
      ...(replyToText ? { replyToText } : {}),
      text: effectiveText,
      attachments,
      images: images.length > 0 ? images : undefined,
      timestampMs: tsMs,
    });
  }
}

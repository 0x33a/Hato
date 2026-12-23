import { AsyncLocalStorage } from "node:async_hooks";
import { dirname } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { Bot, GrammyError, InputFile, type Context } from "grammy";
import { buildTelegramBotCommands } from "../commands/slash.js";
import {
  resolveGatewayRetryConfig,
  resolveMemoryEchoConfig,
  resolveMemoryProvider,
  toConfigGetter,
  type HatoConfig,
} from "../config/app.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import { logError, logInfo, logWarn, summarizeError } from "../utils/logger.js";
import { retryWithBackoff } from "../utils/retry.js";
import { formatGatewayMessageLog } from "./msg-log.js";
import { extractTelegramReplyText } from "./reply-context.js";
import {
  TG_CLIENT_TIMEOUT_SECONDS,
  TG_MAX_MESSAGE_LENGTH,
  downloadTelegramMediaBuffer,
  extractTelegramAttachments,
  formatTelegramConfirmCard,
  getTelegramRetryAfterMs,
  isRetryableTelegramError,
  loadTelegramInboundImages,
  parseConfirmCallbackData,
  parseSethomeCommand,
  parseTelegramOwnerChatIds,
  randomInt,
  sendTelegramHtmlWithFallback,
  sleep,
  sleepAbortable,
  splitTelegramText,
} from "./tg-helpers.js";
import { markdownToTelegramHtml } from "./tg-markdown.js";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  InboundAttachment,
  InboundMessage,
  OutboundConfirmAction,
} from "./types.js";

export {
  buildConfirmCallbackData,
  getTelegramRetryAfterMs,
  isRetryableTelegramError,
  parseConfirmCallbackData,
  parseSethomeCommand,
} from "./tg-helpers.js";

export interface ClaimHomeParams {
  channel: "tg";
  platformUserId: string;
  code: string;
  username?: string;
}

export interface TelegramAdapterDeps {
  config?: HatoConfig;
  getConfig?: () => HatoConfig;
  botToken: string;
  proxyRouter: ScopedProxyRouter;
  onInboundMessage: (msg: InboundMessage) => void | Promise<void>;
  onConfirmAction?: (
    ticketId: string,
    approved: boolean,
    platformUserId: string,
    confirmToken?: string,
    options?: { requireConfirmToken?: boolean },
  ) => Promise<string>;
  onClaimHome?: (params: ClaimHomeParams) => Promise<{ ok: boolean; reply: string }>;
}

/**
 * Telegram Bot API gateway adapter backed by grammY.
 * Enforces owner private-chat whitelist, custom apiRoot, and gateway.telegram proxy scope.
 */
export class TelegramAdapter implements ChannelAdapter {
  readonly capabilities: ChannelCapabilities = {
    channel: "tg",
    supportsInlineConfirm: true,
    supportsDirectFileUpload: true,
  };

  private bot: Bot;
  private readonly getConfig: () => HatoConfig;
  private currentBotToken: string;
  private currentBaseUrl: string;
  private running = false;
  private stoppedDueToAuthError = false;
  private explicitlyStopped = false;
  private stopGeneration = 0;
  private rebuildChain: Promise<void> = Promise.resolve();
  private activePollingPromise: Promise<void> | null = null;
  private connectedUsername: string | null = null;
  private lastCommandSyncSignature: string | null = null;
  private reconnectAbort: AbortController | null = null;
  private readonly inUpdateHandlerAls = new AsyncLocalStorage<boolean>();
  private readonly botLoops = new WeakMap<
    Bot,
    { abortCtrl: AbortController; loopPromise: Promise<void> }
  >();
  private readonly botStopTasks = new WeakMap<Bot, Promise<void>>();
  private readonly pendingStopTasks = new Set<Promise<void>>();

  constructor(private readonly deps: TelegramAdapterDeps) {
    const initialSource = deps.getConfig ?? deps.config;
    if (!initialSource) {
      throw new Error("TelegramAdapter requires getConfig or config");
    }
    this.getConfig = toConfigGetter(initialSource);
    const initialConfig = this.getConfig();
    this.currentBotToken = deps.botToken;
    this.currentBaseUrl = initialConfig.gateway.telegram.base_url;
    this.bot = this.createBot(this.currentBotToken, this.currentBaseUrl);
  }

  private get config(): HatoConfig {
    return this.getConfig();
  }

  private createBot(botToken: string, baseUrl: string): Bot {
    const scopedFetch = this.deps.proxyRouter.createScopedFetch("gateway.telegram");

    const bot = new Bot(botToken, {
      client: {
        apiRoot: baseUrl,
        timeoutSeconds: TG_CLIENT_TIMEOUT_SECONDS,
        fetch: scopedFetch,
      },
    });
    const prevBot = this.bot;
    this.bot = bot;
    this.registerHandlers(bot);
    if (prevBot && prevBot !== bot) {
      this.lastCommandSyncSignature = null;
    }
    return bot;
  }

  onConfigReloaded(): void {
    const next = this.config;
    const nextToken =
      process.env[next.gateway.telegram.bot_token_env]?.trim() || this.currentBotToken;
    const nextBaseUrl = next.gateway.telegram.base_url;
    const needsRebuild =
      nextToken !== this.currentBotToken || nextBaseUrl !== this.currentBaseUrl;

    if (needsRebuild) {
      this.currentBotToken = nextToken;
      this.currentBaseUrl = nextBaseUrl;
      const gen = this.stopGeneration;
      this.inUpdateHandlerAls.exit(() => {
        this.rebuildChain = this.rebuildChain
          .then(() =>
            this.inUpdateHandlerAls.exit(async () => {
              if (gen !== this.stopGeneration || this.explicitlyStopped) {
                return;
              }
              const shouldRestartIfEnabled = this.running || this.stoppedDueToAuthError;
              if (this.running || this.activePollingPromise || this.botLoops.has(this.bot)) {
                await this.stopBotOnly(this.bot).catch((err) => {
                  logWarn(
                    "TG",
                    `failed to stop Telegram bot during config reload: ${summarizeError(err)}`,
                  );
                  this.running = false;
                  this.connectedUsername = null;
                });
              }
              if (gen !== this.stopGeneration || this.explicitlyStopped) {
                return;
              }
              const latestEnabled = this.config.gateway.telegram.enabled;
              const latestToken = this.currentBotToken;
              const latestBaseUrl = this.currentBaseUrl;
              this.createBot(latestToken, latestBaseUrl);
              if (
                gen === this.stopGeneration &&
                !this.explicitlyStopped &&
                shouldRestartIfEnabled &&
                latestEnabled &&
                Boolean(latestToken)
              ) {
                await this.start();
              } else {
                this.stoppedDueToAuthError = false;
              }
            }),
          )
          .catch((err) => {
            logError("TG", "failed to rebuild Telegram bot on config update", err);
          });
      });
      return;
    }

    if (this.running) {
      void this.syncBotCommands().catch((err) => {
        logWarn("TG", `dynamic command sync failed on config update: ${summarizeError(err)}`);
      });
    }
  }

  /**
   * Dynamically register Telegram Bot slash commands via setMyCommands/deleteMyCommands
   * based on whether owner is bound and which capabilities (e.g. long-term memory) are active.
   */
  async syncBotCommands(options?: { force?: boolean }): Promise<boolean> {
    const provider = resolveMemoryProvider(this.config);
    const memoryEnabled =
      provider === "memoryecho" ? resolveMemoryEchoConfig(this.config).enabled : provider !== "none";

    const ownerChatIds = parseTelegramOwnerChatIds(this.config.owner.channels.tg.user_ids);

    const commands = buildTelegramBotCommands({
      memoryEnabled,
      unboundOnly: ownerChatIds.length === 0,
    });

    const signature = JSON.stringify({ ownerChatIds, commands });
    if (!options?.force && signature === this.lastCommandSyncSignature) {
      return false;
    }

    if (ownerChatIds.length === 0) {
      await this.runWithTelegramRetry(() =>
        this.bot.api.setMyCommands(commands, { scope: { type: "all_private_chats" } }),
      );
      await this.runWithTelegramRetry(() =>
        this.bot.api.deleteMyCommands({ scope: { type: "all_group_chats" } }),
      );
      this.lastCommandSyncSignature = signature;
      logInfo("TG", `synced ${commands.length} unbound pairing commands (all_private_chats)`);
      return true;
    }

    await this.runWithTelegramRetry(() =>
      this.bot.api.deleteMyCommands({ scope: { type: "default" } }),
    );
    await this.runWithTelegramRetry(() =>
      this.bot.api.deleteMyCommands({ scope: { type: "all_private_chats" } }),
    );
    await this.runWithTelegramRetry(() =>
      this.bot.api.deleteMyCommands({ scope: { type: "all_group_chats" } }),
    );

    for (const chatId of ownerChatIds) {
      await this.runWithTelegramRetry(() =>
        this.bot.api.setMyCommands(commands, { scope: { type: "chat", chat_id: chatId } }),
      );
    }

    this.lastCommandSyncSignature = signature;
    logInfo(
      "TG",
      `synced ${commands.length} bot commands for ${ownerChatIds.length} owner chat(s): /${commands.map((c) => c.command).join(", /")}`,
    );
    return true;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.explicitlyStopped = false;
    this.stoppedDueToAuthError = false;
    this.running = true;
    const bot = this.bot;
    const abortCtrl = new AbortController();
    this.reconnectAbort = abortCtrl;
    let loopState!: { abortCtrl: AbortController; loopPromise: Promise<void> };
    const loopPromise = this.runPollingLoop(bot, abortCtrl).finally(() => {
      if (this.activePollingPromise === loopPromise) {
        this.activePollingPromise = null;
      }
      if (this.botLoops.get(bot) === loopState) {
        this.botLoops.delete(bot);
      }
    });
    loopState = { abortCtrl, loopPromise };
    this.botLoops.set(bot, loopState);
    this.activePollingPromise = loopPromise;
  }

  private async runPollingLoop(bot: Bot, abortCtrl: AbortController): Promise<void> {
    let backoffMs = 2_000;
    while (this.running && this.bot === bot && !abortCtrl.signal.aborted) {
      let connectedInRun = false;
      try {
        if (typeof bot.isInited === "function" && !bot.isInited()) {
          await bot.init(abortCtrl.signal as unknown as Parameters<Bot["init"]>[0]);
        }
        if (this.bot !== bot || abortCtrl.signal.aborted || !this.running) break;
        await bot.start({
          drop_pending_updates: false,
          onStart: (info) => {
            if (this.bot !== bot || abortCtrl.signal.aborted) return;
            connectedInRun = true;
            backoffMs = 2_000;
            this.connectedUsername = info.username ?? null;
            logInfo("TG", `connected as @${info.username} via ${this.config.gateway.telegram.base_url}`, {
              timeZone: this.config.owner.timezone,
            });
            void this.syncBotCommands().catch((err) => {
              logWarn("TG", `failed to register Telegram bot commands: ${summarizeError(err)}`);
            });
          },
        });
        if (this.bot !== bot || abortCtrl.signal.aborted || !this.running) break;
      } catch (err) {
        if (this.bot !== bot || abortCtrl.signal.aborted || !this.running) break;
        this.connectedUsername = null;
        if (err instanceof GrammyError && err.error_code === 401) {
          logError("TG", "invalid bot token (HTTP 401), stopping Telegram polling", err, {
            timeZone: this.config.owner.timezone,
          });
          this.stoppedDueToAuthError = true;
          this.running = false;
          break;
        }
        logError("TG", `polling error (retrying in ${Math.round(backoffMs / 1000)}s)`, err, {
          timeZone: this.config.owner.timezone,
        });
      }
      if (this.bot !== bot || abortCtrl.signal.aborted || !this.running) break;
      if (connectedInRun) {
        backoffMs = 2_000;
      }
      await sleepAbortable(backoffMs, abortCtrl.signal);
      backoffMs = Math.min(30_000, backoffMs * 2);
    }
  }

  private async stopBotOnly(targetBot: Bot = this.bot): Promise<void> {
    const insideHandler = this.inUpdateHandlerAls.getStore() === true;
    const existingTask = this.botStopTasks.get(targetBot);
    if (existingTask) {
      return insideHandler ? undefined : existingTask;
    }
    const loopState = this.botLoops.get(targetBot);
    const loopToWait =
      loopState?.loopPromise ?? (targetBot === this.bot ? this.activePollingPromise : null);
    const abortCtrl =
      loopState?.abortCtrl ?? (targetBot === this.bot ? this.reconnectAbort : null);
    if (targetBot === this.bot) {
      this.running = false;
      this.connectedUsername = null;
      this.reconnectAbort = null;
    }
    abortCtrl?.abort();

    const task = (async () => {
      await targetBot.stop().catch(() => undefined);
      if (loopToWait) {
        await loopToWait.catch(() => undefined);
      }
    })().finally(() => {
      if (this.botStopTasks.get(targetBot) === task) {
        this.botStopTasks.delete(targetBot);
      }
      if (loopState && this.botLoops.get(targetBot) === loopState) {
        this.botLoops.delete(targetBot);
      }
      this.pendingStopTasks.delete(task);
    });
    this.botStopTasks.set(targetBot, task);
    this.pendingStopTasks.add(task);
    if (insideHandler) {
      // Do not await bot.stop() or polling loop from inside an active update handler;
      // otherwise /reload disabling Telegram deadlocks waiting for itself to return.
      return;
    }
    return task;
  }

  async stop(): Promise<void> {
    this.stopGeneration += 1;
    this.explicitlyStopped = true;
    this.stoppedDueToAuthError = false;
    const insideHandler = this.inUpdateHandlerAls.getStore() === true;
    await this.stopBotOnly(this.bot).catch(() => undefined);
    if (!insideHandler) {
      await this.rebuildChain;
      if (this.running || this.activePollingPromise || this.botLoops.has(this.bot)) {
        await this.stopBotOnly(this.bot).catch(() => undefined);
      }
      if (this.pendingStopTasks.size > 0) {
        await Promise.allSettled([...this.pendingStopTasks]);
      }
    }
  }

  getStatus(): { running: boolean; online: boolean; username?: string } {
    return {
      running: this.running,
      online: this.running && this.connectedUsername !== null,
      username: this.connectedUsername ?? undefined,
    };
  }

  async sendTyping(platformUserId: string): Promise<void> {
    await this.bot.api.sendChatAction(Number(platformUserId), "typing");
  }

  async sendText(
    platformUserId: string,
    text: string,
    replyToPlatformMsgId?: string,
  ): Promise<string | undefined> {
    const chunks = splitTelegramText(text, TG_MAX_MESSAGE_LENGTH);
    let lastMsgId: string | undefined;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const replyParameters =
        i === 0 && replyToPlatformMsgId ? { message_id: Number(replyToPlatformMsgId) } : undefined;
      const htmlChunk = markdownToTelegramHtml(chunk);
      const sent = await sendTelegramHtmlWithFallback({
        htmlText: htmlChunk,
        maxLength: TG_MAX_MESSAGE_LENGTH,
        fallbackLogPrefix: "HTML parse fallback to plain text",
        sendHtml: () =>
          this.runWithTelegramRetry(() =>
            this.bot.api.sendMessage(Number(platformUserId), htmlChunk, {
              parse_mode: "HTML",
              reply_parameters: replyParameters,
            }),
          ),
        sendPlain: () =>
          this.runWithTelegramRetry(() =>
            this.bot.api.sendMessage(Number(platformUserId), chunk, {
              reply_parameters: replyParameters,
            }),
          ),
      });
      lastMsgId = String(sent.message_id);
    }
    console.log(
      formatGatewayMessageLog({
        direction: "outbound",
        channel: "tg",
        timeZone: this.config.owner.timezone,
        userSlug: this.config.owner.canonical_user_id,
        text,
      }),
    );
    return lastMsgId;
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
      const bubble = filtered[i]!;
      if (i > 0) {
        await this.sendTyping(platformUserId).catch(() => undefined);
        await sleep(randomInt(delayRangeMs[0], delayRangeMs[1]));
      }
      const msgId = await this.sendText(
        platformUserId,
        bubble,
        i === 0 ? replyToPlatformMsgId : undefined,
      );
      if (msgId) sentIds.push(msgId);
    }
    return sentIds;
  }

  async sendFile(platformUserId: string, localPath: string, filename: string, caption?: string): Promise<void> {
    await this.runWithTelegramRetry(() =>
      this.bot.api.sendDocument(Number(platformUserId), new InputFile(localPath, filename), {
        caption,
      }),
    );
    console.log(
      formatGatewayMessageLog({
        direction: "outbound",
        channel: "tg",
        timeZone: this.config.owner.timezone,
        userSlug: this.config.owner.canonical_user_id,
        text: caption ?? "",
        attachments: [{ kind: "file", filename }],
      }),
    );
  }

  async sendPhoto(platformUserId: string, photo: Buffer | string, caption?: string): Promise<void> {
    await this.runWithTelegramRetry(() =>
      this.bot.api.sendPhoto(Number(platformUserId), new InputFile(photo, "screenshot.png"), {
        caption: caption ? caption.slice(0, 1024) : undefined,
      }),
    );
    console.log(
      formatGatewayMessageLog({
        direction: "outbound",
        channel: "tg",
        timeZone: this.config.owner.timezone,
        userSlug: this.config.owner.canonical_user_id,
        text: caption ?? "",
        attachments: [{ kind: "image", filename: "screenshot.png" }],
      }),
    );
  }

  async sendSticker(
    platformUserId: string,
    opts: { fileId?: string; localPath?: string; caption?: string },
  ): Promise<void> {
    if (opts.fileId) {
      await this.runWithTelegramRetry(() =>
        this.bot.api.sendSticker(Number(platformUserId), opts.fileId!),
      );
      return;
    }
    if (opts.localPath) {
      if (opts.localPath.toLowerCase().endsWith(".webp")) {
        await this.runWithTelegramRetry(() =>
          this.bot.api.sendSticker(Number(platformUserId), new InputFile(opts.localPath!)),
        );
      } else {
        await this.sendPhoto(platformUserId, opts.localPath, opts.caption);
      }
    }
  }

  async getStickerSet(name: string) {
    return this.runWithTelegramRetry(() => this.bot.api.getStickerSet(name));
  }

  async downloadFileById(fileId: string): Promise<{ buffer: Buffer; filePath: string } | null> {
    return this.downloadTelegramFileBuffer(fileId);
  }

  async sendConfirm(platformUserId: string, confirm: OutboundConfirmAction): Promise<void> {
    const { keyboard, htmlCard, plainCard } = formatTelegramConfirmCard(
      confirm,
      TG_MAX_MESSAGE_LENGTH,
    );

    await sendTelegramHtmlWithFallback({
      htmlText: htmlCard,
      maxLength: TG_MAX_MESSAGE_LENGTH,
      fallbackLogPrefix: "confirm card HTML parse fallback to plain text",
      sendHtml: () =>
        this.runWithTelegramRetry(() =>
          this.bot.api.sendMessage(Number(platformUserId), htmlCard, {
            parse_mode: "HTML",
            reply_markup: keyboard,
          }),
        ),
      sendPlain: () =>
        this.runWithTelegramRetry(() =>
          this.bot.api.sendMessage(Number(platformUserId), plainCard, {
            reply_markup: keyboard,
          }),
        ),
    });
    console.log(
      formatGatewayMessageLog({
        direction: "outbound",
        channel: "tg",
        timeZone: this.config.owner.timezone,
        userSlug: this.config.owner.canonical_user_id,
        text: `[confirm:${confirm.ticketId}] ${confirm.promptText}`,
      }),
    );
  }

  private isAllowedPrivateOwner(ctx: Context): string | null {
    if (ctx.chat?.type !== "private" || !ctx.from) return null;
    const uid = String(ctx.from.id);
    const allowed = this.config.owner.channels.tg.user_ids.map((id) => String(id));
    return allowed.includes(uid) ? uid : null;
  }

  private registerHandlers(bot: Bot): void {
    bot.catch((err) => {
      logError("TG", "handler error", err.error, {
        timeZone: this.config.owner.timezone,
      });
    });

    bot.use(async (_ctx, next) => {
      if (
        !this.running ||
        this.bot !== bot ||
        this.explicitlyStopped ||
        this.botStopTasks.has(bot) ||
        (typeof bot.isRunning === "function" && !bot.isRunning())
      ) {
        return;
      }
      await next();
    });

    bot.on("callback_query:data", async (ctx) => {
      const uid = this.isAllowedPrivateOwner(ctx);
      if (!uid) {
        await ctx.answerCallbackQuery({ text: "无权限", show_alert: true });
        return;
      }
      const parsed = parseConfirmCallbackData(ctx.callbackQuery.data);
      if (!parsed || !this.deps.onConfirmAction) {
        await ctx.answerCallbackQuery();
        return;
      }
      await ctx.answerCallbackQuery({ text: "已收到，正在处理…" }).catch(() => undefined);
      const feedback = await this.inUpdateHandlerAls.run(true, () =>
        this.deps.onConfirmAction!(parsed.ticketId, parsed.approved, uid, parsed.confirmToken, {
          requireConfirmToken: true,
        }),
      );
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
      if (feedback) {
        await ctx.reply(feedback).catch(() => undefined);
      }
    });

    bot.on("message", async (ctx) => {
      const msg = ctx.message;
      const text = (msg.text ?? msg.caption ?? "").trim();
      const uid = this.isAllowedPrivateOwner(ctx);
      if (!uid) {
        await this.tryHandleUnboundClaim(ctx, text);
        return;
      }

      const attachments = extractTelegramAttachments(ctx);
      if (!text && attachments.length === 0) return;

      console.log(
        formatGatewayMessageLog({
          direction: "inbound",
          channel: "tg",
          timeZone: this.config.owner.timezone,
          userSlug: this.config.owner.canonical_user_id,
          text,
          attachments,
        }),
      );

      const images = await this.loadInboundImages(ctx, attachments);

      await this.inUpdateHandlerAls.run(true, () =>
        this.deps.onInboundMessage({
          channel: "tg",
          platformUserId: uid,
          platformMsgId: String(msg.message_id),
          canonicalUserId: this.config.owner.canonical_user_id,
          replyToPlatformMsgId: msg.reply_to_message ? String(msg.reply_to_message.message_id) : undefined,
          replyToText: extractTelegramReplyText(msg.reply_to_message),
          text,
          attachments,
          images: images.length > 0 ? images : undefined,
          timestampMs: msg.date * 1000,
        }),
      );
    });
  }

  /**
   * Handle `/sethome <code>` from a private chat only when tg.user_ids is still empty.
   * Never executes when at least one owner user_id is already configured.
   */
  async handlePrivateTextForClaim(params: {
    chatType: string;
    fromUserId: string;
    messageId: string;
    username?: string;
    text: string;
    replyFn: (replyText: string) => Promise<void>;
  }): Promise<boolean> {
    if (params.chatType !== "private") return false;
    if (this.config.owner.channels.tg.user_ids.length > 0 || !this.deps.onClaimHome) return false;

    if (/^\/help(?:@\w+)?(?:\s|$)/i.test(params.text.trim())) {
      await params.replyFn(
        "当前 Bot 尚未绑定主人账号，仅支持使用终端启动日志中的配对码执行绑定：\n- `/sethome <配对码>`",
      );
      return true;
    }

    const parsed = parseSethomeCommand(params.text);
    if (!parsed.isSethome) return false;

    const claimUserSlug = params.username ? `@${params.username}` : `tg:${params.fromUserId}`;
    console.log(
      formatGatewayMessageLog({
        direction: "inbound",
        channel: "tg",
        timeZone: this.config.owner.timezone,
        userSlug: claimUserSlug,
        text: parsed.code ? "/sethome ***" : "/sethome",
      }),
    );

    if (!parsed.code) {
      await params.replyFn(
        "当前 Bot 尚未绑定主人账号，请带上启动终端中显示的配对码发送：`/sethome <配对码>`",
      );
      return true;
    }

    const claimed = await this.inUpdateHandlerAls.run(true, () =>
      this.deps.onClaimHome!({
        channel: "tg",
        platformUserId: params.fromUserId,
        code: parsed.code!,
        username: params.username,
      }),
    );
    await params.replyFn(claimed.reply);
    return true;
  }

  private async loadInboundImages(
    ctx: Context,
    attachments?: InboundAttachment[],
  ): Promise<ImageContent[]> {
    const msg = ctx.message;
    if (!msg) return [];
    return loadTelegramInboundImages({
      msg,
      attachments,
      dataDir: dirname(this.config.paths.sqlite),
      downloadFile: (fileId) => this.downloadTelegramFileBuffer(fileId),
    });
  }

  private runWithTelegramRetry<T>(fn: () => Promise<T>): Promise<T> {
    return retryWithBackoff(fn, {
      policy: resolveGatewayRetryConfig(this.config),
      shouldRetry: isRetryableTelegramError,
      getRetryAfterMs: getTelegramRetryAfterMs,
    });
  }

  private async downloadTelegramFileBuffer(
    fileId: string,
  ): Promise<{ buffer: Buffer; filePath: string } | null> {
    return downloadTelegramMediaBuffer({
      fileId,
      apiRoot: this.config.gateway.telegram.base_url,
      botToken: this.currentBotToken,
      timeZone: this.config.owner.timezone,
      getFile: (id) => this.bot.api.getFile(id),
      runWithRetry: (fn) => this.runWithTelegramRetry(fn),
      runWithProxy: (fn) => this.deps.proxyRouter.runWithScope("gateway.telegram", fn),
    });
  }

  private async tryHandleUnboundClaim(ctx: Context, text: string): Promise<void> {
    if (!ctx.chat || !ctx.from || !ctx.message) return;
    await this.handlePrivateTextForClaim({
      chatType: ctx.chat.type,
      fromUserId: String(ctx.from.id),
      messageId: String(ctx.message.message_id),
      username: ctx.from.username,
      text,
      replyFn: async (replyText) => {
        await this.sendText(String(ctx.from!.id), replyText, String(ctx.message!.message_id));
      },
    });
  }
}

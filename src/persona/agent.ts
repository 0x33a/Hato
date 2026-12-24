import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  type ImageContent,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type { BrowserRuntime, SendPhotoToUserFn } from "../browser/runtime.js";
import {
  HATO_CONFIG_DEFAULTS,
  resolveLlmRetryConfig,
  toConfigGetter,
  type HatoConfig,
} from "../config/app.js";
import { GoogleExplicitCacheManager } from "../config/google-explicit-cache.js";
import { supportsCustomFetchOption, type ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository, RawMessageRecord } from "../db/repo.js";
import {
  formatInboundMessagePlatformMsgId,
  prepareInboundReplyPersistence,
} from "../gateway/reply-context.js";
import type { InboundBatch, InboundMessage } from "../gateway/types.js";
import type { McpClientPool } from "../mcp/pool.js";
import type { MemoryRecallItem, MemoryStore } from "../memory/store.js";
import type { SkillEntry } from "../skills/loader.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import {
  streamSimpleWithReasoningFallback,
  type LlmRetryNotice,
} from "../utils/llm-retry.js";
import {
  narratePersonaBackgroundEvent,
  type NarrateBackgroundEventParams,
} from "./background-narrator.js";
import { type BubbleSplitOptions } from "./bubbles.js";
import {
  summarizeCompactionByForkingConversation,
  type EphemeralTailSnapshot,
} from "./compaction-fork.js";
import { summarizeCompactionWithCurator } from "./compaction-summarizer.js";
import {
  buildEphemeralContextBlock,
  buildStaticSystemPrompt,
  convertHatoMessagesToLlm,
  hydrateTranscriptFromDb,
  rawRecordToAgentMessage,
} from "./context.js";
import { loadPersonaPromptBundle } from "./prompt-loader.js";
import type { LoadedLayeredPrompts } from "./prompts.js";
import {
  createEmptyPersonaToolHost,
  type IPersonaRuntime,
  type PersonaToolHost,
} from "./runtime-interface.js";
import { buildPersonaToolSet } from "./tool-registry.js";
import {
  NO_REPLY_SENTINEL,
  buildBatchUserPreview,
  flushPendingExecutedEventsIntoAgent,
  hydrateAgentTranscriptFromDb,
  isNoReplyOutput,
  isTranscriptDrifted,
  pruneTurnPayloadBloat,
  shouldAllowSilentNoReply,
  type ActivePersonaTurnState,
  type ActiveTurnInterruptOutcome,
  type PersonaTurnOutput,
} from "./transcript-sync.js";
import {
  persistInterruptedTurn,
  recordDispatchedTaskExecutedEvent,
  recordSentFileExecutedEvent,
} from "./turn-persistence.js";
import {
  subscribeTurnTelemetry,
  type SubscribeTurnTelemetryParams,
  type TurnTelemetrySubscription,
} from "./turn-telemetry.js";
import {
  runPersonaUserBatch,
  type HandleUserBatchOptions,
} from "./user-batch-turn.js";

export {
  NO_REPLY_SENTINEL,
  buildBatchUserPreview,
  isNoReplyOutput,
  shouldAllowSilentNoReply,
  type ActiveTurnInterruptOutcome,
  type PersonaTurnOutput,
};

/**
 * Manages the stateful Persona pi-agent-core runtime, prefix-layered context,
 * multi-protocol scoped streaming, and rolling context compaction summarization.
 */
export class PersonaRuntime implements IPersonaRuntime {
  private readonly agent: Agent;
  private basePersonaPrompt = "";
  private layeredPrompts: LoadedLayeredPrompts | null = null;
  private personalSkills: SkillEntry[] = [];
  private personalSkillsIndexText = "";
  private allTools: AgentTool<any>[] = [];
  private readonly googleExplicitCache: GoogleExplicitCacheManager;
  private lastTimeCardSnapshot = "";
  private activeCallStartPerf: number | null = null;
  private activeCallFirstDeltaPerf: number | null = null;
  private activeBeforeToolHook: ((toolName: string, input: unknown) => Promise<void>) | null = null;
  private activeRetryNoticeHook: ((notice: LlmRetryNotice) => Promise<void>) | null = null;
  private activeTurnRecalledMemories: MemoryRecallItem[] = [];
  private activeTurnRecalledIds = new Set<string>();
  private readonly sessionInjectedMemoryIds = new Set<string>();
  private readonly sessionInjectedSessionIds = new Set<string>();
  private activeTurnTailPinnedOnMessage = false;
  private activeTurn: ActivePersonaTurnState | null = null;
  private activeTurnEphemeralTail: EphemeralTailSnapshot | null = null;
  private lastCompletedEphemeralTail: EphemeralTailSnapshot | null = null;
  private liveTraceTracker: LiveTraceTracker | null = null;
  private readonly pendingSupersededImages = new Map<string, ImageContent[]>();
  private syncedCompactedUntilTs = 0;
  private syncedCompactedUntilMsgId: string | null = null;
  private pendingTranscriptRefresh = false;
  private pendingToolSync = false;
  private turnPendingExecutedEvents: RawMessageRecord[] = [];
  private readonly turnDispatchedTicketIds = new Set<string>();
  private turnInspectTicketsCount = 0;
  private turnWebToolCallCount = 0;
  private turnConsecutiveWebFailures = 0;
  private activePhotoSender: SendPhotoToUserFn | null = null;
  private activeTurnOriginChannel: InboundBatch["originChannel"] = "tg";
  private readonly getHatoConfig: () => HatoConfig;
  private readonly getMemoryStore: () => MemoryStore | null;
  private readonly toolHost: PersonaToolHost;

  private resetTurnCounters(): void {
    this.turnInspectTicketsCount = 0;
    this.turnWebToolCallCount = 0;
    this.turnConsecutiveWebFailures = 0;
  }

  constructor(
    hatoConfigOrGetter: HatoConfig | (() => HatoConfig),
    private readonly modelRegistry: ModelRegistry,
    private readonly proxyRouter: ScopedProxyRouter,
    private readonly repo: HatoRepository,
    private readonly browserRuntime?: BrowserRuntime,
    memoryStoreOrGetter: MemoryStore | null | (() => MemoryStore | null) = null,
    private readonly hatoConfigPath = "config/hato.toml",
    private readonly mcpPool: McpClientPool | null = null,
    toolHost: Partial<PersonaToolHost> = {},
  ) {
    this.getHatoConfig = toConfigGetter(hatoConfigOrGetter);
    this.getMemoryStore = toConfigGetter(memoryStoreOrGetter);
    this.toolHost = createEmptyPersonaToolHost(toolHost);
    this.googleExplicitCache = new GoogleExplicitCacheManager({
      proxyRouter: this.proxyRouter,
    });
    this.reloadPrompt();
    const resolved = this.modelRegistry.resolveSlot("persona");
    const canonicalUserId = this.hatoConfig.owner.canonical_user_id;
    this.allTools = this.buildToolSet();
    const tools = this.allTools;

    const initialHistory = hydrateTranscriptFromDb(this.repo, canonicalUserId);
    const initialWm = this.repo.getWorkingMemory(canonicalUserId);
    this.syncedCompactedUntilTs = initialWm.compactedUntilTs;
    this.syncedCompactedUntilMsgId = initialWm.compactedUntilMsgId;

    this.agent = new Agent({
      initialState: {
        systemPrompt: buildStaticSystemPrompt(
          this.basePersonaPrompt,
          this.repo,
          this.personalSkillsIndexText,
          "",
          this.getBubbleOptions(),
        ),
        model: resolved.model,
        thinkingLevel: this.modelRegistry.resolveSlotThinkingLevel("persona"),
        tools,
        messages: initialHistory,
      },
      steeringMode: "all",
      sessionId: canonicalUserId,
      getApiKey: (provider) => this.modelRegistry.resolveApiKeyForProvider(provider),
      streamFn: (model, context, options) => {
        const scopedFetch = this.proxyRouter.createScopedFetch(`llm-calling.${model.provider}`);
        const baseOnPayload = options?.onPayload;
        const requestedThinking: ModelThinkingLevel = options?.reasoning ?? "off";
        return streamSimpleWithReasoningFallback(
          (effectiveThinking) => {
            this.activeCallStartPerf = performance.now();
            this.activeCallFirstDeltaPerf = null;
            return this.proxyRouter.runWithScope(`llm-calling.${model.provider}`, () =>
              Promise.resolve(
                this.modelRegistry.models.streamSimple(model, context, {
                  ...options,
                  ...(requestedThinking === "off"
                    ? {}
                    : { reasoning: effectiveThinking === "off" ? undefined : effectiveThinking }),
                  ...(supportsCustomFetchOption(model.api) ? { fetch: scopedFetch } : {}),
                  onPayload: async (payload, targetModel) => {
                    const userModified = baseOnPayload
                      ? await baseOnPayload(payload, targetModel)
                      : undefined;
                    const effectivePayload = userModified !== undefined ? userModified : payload;
                    if (targetModel.api !== "google-generative-ai") {
                      return userModified;
                    }
                    const resolvedPersona = this.modelRegistry.resolveSlot("persona");
                    if (!resolvedPersona.explicitCache) {
                      return userModified;
                    }
                    const apiKey =
                      options?.apiKey ??
                      this.modelRegistry.resolveApiKeyForProvider(targetModel.provider);
                    const ttlMinutes = resolvedPersona.cacheTtlMinutes;
                    const cachedPayload = await this.googleExplicitCache.preparePayload({
                      model: targetModel,
                      apiKey,
                      payload: effectivePayload,
                      ttlMinutes,
                    });
                    return cachedPayload !== undefined ? cachedPayload : userModified;
                  },
                }),
              ),
            );
          },
          {
            policy: resolveLlmRetryConfig(this.hatoConfig),
            signal: options?.signal,
            model,
            slot: "PERSONA",
            requestedThinking,
            onFirstDelta: () => {
              if (this.activeCallFirstDeltaPerf === null) {
                this.activeCallFirstDeltaPerf = performance.now();
              }
            },
            onRetryNotice: async (notice) => {
              if (/cachedContent/i.test(notice.errorSummary ?? "")) {
                this.googleExplicitCache.invalidateForModel(model.provider, model.id);
              }
              await this.activeRetryNoticeHook?.(notice);
            },
          },
        );
      },
      transformContext: async (messages) => {
        if (this.activeTurnTailPinnedOnMessage) {
          return messages;
        }
        const frozen = this.activeTurnEphemeralTail;
        if (frozen) {
          return [
            ...messages,
            {
              role: "hato_ephemeral_tail",
              text: frozen.tailText,
              timestamp: frozen.timestamp,
              anchorMessageId: frozen.anchorMessageId,
              anchorAgentIndex: frozen.anchorAgentIndex,
            },
          ];
        }
        const nowMs = Date.now();
        const { tailText } = buildEphemeralContextBlock({
          nowMs,
          repo: this.repo,
          canonicalUserId,
          baseTimezone: this.hatoConfig.owner.timezone,
          quietHours: this.hatoConfig.owner.quiet_hours,
          recalledMemories: this.activeTurnRecalledMemories,
        });
        this.lastTimeCardSnapshot = tailText;
        return [
          ...messages,
          { role: "hato_ephemeral_tail", text: tailText, timestamp: nowMs },
        ];
      },
      prepareNextTurnWithContext: (lastTurn) => ({
        context: { ...lastTurn.context, tools: this.agent.state.tools.slice() },
        thinkingLevel: this.agent.state.thinkingLevel,
      }),
      convertToLlm: (messages) =>
        convertHatoMessagesToLlm(messages, {
          getTimezone: () => this.getEffectiveTimezone(canonicalUserId),
          gapMarkerThresholdMinutes: this.hatoConfig.context.gap_marker_threshold_minutes,
          modelApi: this.agent.state.model?.api,
        }),
    });
  }

  private get hatoConfig(): HatoConfig {
    return this.getHatoConfig();
  }

  private get memoryStore(): MemoryStore | null {
    return this.getMemoryStore();
  }

  onConfigReloaded(): void {
    this.reloadPrompt();
    this.syncThinkingLevelFromRegistry();
    // Avoid clobbering in-flight agent.state.messages if triggered by self_config mid-turn.
    if (!this.activeTurn) {
      this.syncTools();
      this.refreshTranscriptFromDb();
    } else {
      this.pendingToolSync = true;
      this.pendingTranscriptRefresh = true;
    }
  }

  getActiveTurnOriginChannel(): InboundBatch["originChannel"] {
    return this.activeTurnOriginChannel;
  }

  async sendPhotoInActiveTurn(photo: Buffer, caption?: string): Promise<boolean> {
    if (!this.activePhotoSender) return false;
    await this.activePhotoSender(photo, caption);
    return true;
  }

  setLiveTraceTracker(tracker: LiveTraceTracker | null): void {
    this.liveTraceTracker = tracker;
  }

  private syncThinkingLevelFromRegistry(): void {
    this.agent.state.thinkingLevel = this.modelRegistry.resolveSlotThinkingLevel("persona");
  }

  reloadPrompt(): void {
    const bundle = loadPersonaPromptBundle(this.hatoConfig);
    this.layeredPrompts = bundle.layeredPrompts;
    this.basePersonaPrompt = bundle.basePersonaPrompt;
    this.personalSkills = bundle.personalSkills;
    this.personalSkillsIndexText = bundle.personalSkillsIndexText;
  }

  syncTools(): void {
    this.allTools = this.buildToolSet();
    this.agent.state.tools = this.allTools;
  }

  syncToolsIfIdle(): void {
    if (!this.activeTurn && !this.lastCompletedEphemeralTail) {
      this.syncTools();
    }
  }

  getPersonalSkills(): readonly SkillEntry[] {
    return this.personalSkills;
  }

  getLayeredPrompts(): LoadedLayeredPrompts | null {
    return this.layeredPrompts;
  }

  getBasePersonaPrompt(): string {
    return this.basePersonaPrompt;
  }

  private getBubbleOptions(): BubbleSplitOptions {
    return {
      enabled: this.hatoConfig.gateway.bubbles.enabled,
      maxPerTurn: this.hatoConfig.gateway.bubbles.max_per_turn,
      delimiter: this.hatoConfig.gateway.bubbles.delimiter,
    };
  }

  refreshTranscriptFromDb(options?: { force?: boolean }): void {
    if (this.activeTurn && !options?.force) {
      this.pendingTranscriptRefresh = true;
      return;
    }
    const synced = hydrateAgentTranscriptFromDb({
      agent: this.agent,
      repo: this.repo,
      canonicalUserId: this.hatoConfig.owner.canonical_user_id,
      basePersonaPrompt: this.basePersonaPrompt,
      personalSkillsIndexText: this.personalSkillsIndexText,
      bubbleOptions: this.getBubbleOptions(),
    });
    this.syncedCompactedUntilTs = synced.compactedUntilTs;
    this.syncedCompactedUntilMsgId = synced.compactedUntilMsgId;
    this.pendingTranscriptRefresh = false;
    this.lastCompletedEphemeralTail = null;
    this.sessionInjectedMemoryIds.clear();
    this.sessionInjectedSessionIds.clear();
  }

  private syncTranscriptIfDrifted(canonicalUserId: string): void {
    if (
      isTranscriptDrifted(
        this.repo,
        canonicalUserId,
        this.syncedCompactedUntilTs,
        this.syncedCompactedUntilMsgId,
      )
    ) {
      this.refreshTranscriptFromDb();
    }
  }

  private pruneTurnPayloadBloat(): void {
    if (pruneTurnPayloadBloat(this.agent)) {
      this.lastCompletedEphemeralTail = null;
    }
  }

  private buildToolSet(): AgentTool<any>[] {
    return buildPersonaToolSet({
      repo: this.repo,
      modelRegistry: this.modelRegistry,
      proxyRouter: this.proxyRouter,
      browserRuntime: this.browserRuntime,
      mcpPool: this.mcpPool,
      hatoConfigPath: this.hatoConfigPath,
      getHatoConfig: () => this.hatoConfig,
      getMemoryStore: () => this.memoryStore,
      getPersonalSkills: () => this.personalSkills,
      getEffectiveTimezone: (uid) => this.getEffectiveTimezone(uid),
      getActiveTurnOriginChannel: () => this.activeTurnOriginChannel,
      getActivePhotoSender: () => this.activePhotoSender,
      getToolHost: () => this.toolHost,
      turnGuards: {
        getWebToolCallCount: () => this.turnWebToolCallCount,
        incrementWebToolCallCount: () => {
          this.turnWebToolCallCount += 1;
        },
        getConsecutiveWebFailures: () => this.turnConsecutiveWebFailures,
        resetConsecutiveWebFailures: () => {
          this.turnConsecutiveWebFailures = 0;
        },
        incrementConsecutiveWebFailures: () => {
          this.turnConsecutiveWebFailures += 1;
        },
        getDispatchedTicketIds: () => this.turnDispatchedTicketIds,
        getInspectTicketsCount: () => this.turnInspectTicketsCount,
        incrementInspectTicketsCount: () => ++this.turnInspectTicketsCount,
      },
      onDispatchedTask: (params) => this.recordDispatchedTaskEvent(params),
      onSentFile: (params) => this.recordSentFileEvent(params),
      onPersonaThinkingLevelChanged: (level) => {
        this.agent.state.thinkingLevel = level;
      },
      onReloadRuntimeFallback: () => {
        this.reloadPrompt();
        if (!this.activeTurn) {
          this.syncTools();
          this.refreshTranscriptFromDb();
        }
      },
      isTurnActive: () => Boolean(this.activeTurn),
      markPendingTranscriptRefresh: () => {
        this.pendingTranscriptRefresh = true;
      },
      onMemoryRecalled: (ids) => {
        for (const id of ids) this.activeTurnRecalledIds.add(id);
      },
      onBeforeToolExecute: async (toolName, input) => {
        if (this.activeBeforeToolHook) {
          await this.activeBeforeToolHook(toolName, input);
        }
      },
    });
  }

  /**
   * Reset in-memory session transcript and cached turn snapshot after /new.
   */
  resetSession(): void {
    this.reloadPrompt();
    this.lastTimeCardSnapshot = "";
    this.lastCompletedEphemeralTail = null;
    this.sessionInjectedMemoryIds.clear();
    this.sessionInjectedSessionIds.clear();
    this.pendingSupersededImages.clear();
    this.agent.clearAllQueues();
    this.agent.state.tools = this.allTools;
    this.refreshTranscriptFromDb();
  }

  /**
   * Handle a new user message arriving while a Persona turn is active:
   * - Before any tool call or sent bubble: abort stale generation so messages merge & re-think.
   * - During an active tool / long-task turn: preserve progress and steer the new message into
   *   the live agent loop (sending "知道了" at most once per turn).
   */
  handleIncomingDuringActiveTurn(msg: InboundMessage): ActiveTurnInterruptOutcome {
    const turn = this.activeTurn;
    if (!turn || turn.canonicalUserId !== msg.canonicalUserId || turn.promptSettled) {
      return { action: "none" };
    }

    if (!turn.hasToolActivity && !turn.sentAnyBubble) {
      turn.abortedForSupersede = true;
      this.agent.abort();
      return { action: "aborted" };
    }

    const createdAt = Math.max(msg.timestampMs, Date.now(), turn.lastUserCreatedAt + 1);
    turn.lastUserCreatedAt = createdAt;

    const replyPlan = prepareInboundReplyPersistence(this.repo, {
      canonicalUserId: msg.canonicalUserId,
      channel: msg.channel,
      content: msg.text,
      replyToPlatformMsgId: msg.replyToPlatformMsgId,
      replyToText: msg.replyToText,
    });

    const savedSteerMsg = this.repo.appendRawMessage({
      canonicalUserId: msg.canonicalUserId,
      channel: msg.channel,
      platformMsgId: formatInboundMessagePlatformMsgId(msg),
      replyToId: replyPlan.replyToId,
      role: "user",
      content: replyPlan.content,
      attachments: msg.attachments,
      createdAt,
    });

    const steerAgentMsg = rawRecordToAgentMessage(savedSteerMsg, this.repo);
    if (steerAgentMsg.role === "hato_user_batch") {
      if (msg.images && msg.images.length > 0) {
        steerAgentMsg.images = msg.images.slice(0, 4);
      }
      if (turn.unsentStopMsgExists) {
        steerAgentMsg.text = `[补充消息（上一条草稿尚未发给用户，请结合已完成的结果与本次补充合并后一次性回复）]\n${steerAgentMsg.text}`;
      }
    }

    this.agent.steer(steerAgentMsg);
    const shouldSendAck = !turn.sentSteerAck;
    turn.sentSteerAck = true;
    return { action: "steered", shouldSendAck };
  }

  /**
   * Abort the currently running Persona turn if no tool or reply bubble has started yet.
   */
  abortIfUnsent(canonicalUserId?: string): boolean {
    if (!this.activeTurn) return false;
    if (canonicalUserId && this.activeTurn.canonicalUserId !== canonicalUserId) return false;
    if (this.activeTurn.hasToolActivity || this.activeTurn.sentAnyBubble) return false;
    this.activeTurn.abortedForSupersede = true;
    this.agent.abort();
    return true;
  }

  /**
   * Forcefully abort any currently running Persona turn (used by /stop).
   */
  abortActiveTurn(canonicalUserId?: string): boolean {
    if (!this.activeTurn) return false;
    if (canonicalUserId && this.activeTurn.canonicalUserId !== canonicalUserId) return false;
    this.activeTurn.abortedByStop = true;
    this.agent.abort();
    return true;
  }

  getEffectiveTimezone(canonicalUserId: string): string {
    const override = this.repo.getActiveScheduleOverride(canonicalUserId, Date.now());
    return override?.tempTimezone || this.hatoConfig.owner.timezone;
  }

  async handleUserBatch(
    batch: InboundBatch,
    loadedImages: ImageContent[] = [],
    options?: HandleUserBatchOptions,
  ): Promise<PersonaTurnOutput> {
    return runPersonaUserBatch(
      {
        agent: this.agent,
        repo: this.repo,
        modelRegistry: this.modelRegistry,
        browserRuntime: this.browserRuntime,
        getHatoConfig: () => this.hatoConfig,
        getMemoryStore: () => this.memoryStore,
        getBasePersonaPrompt: () => this.basePersonaPrompt,
        getPersonalSkillsIndexText: () => this.personalSkillsIndexText,
        getAllTools: () => this.allTools,
        getBubbleOptions: () => this.getBubbleOptions(),
        getLiveTraceTracker: () => this.liveTraceTracker,
        pendingSupersededImages: this.pendingSupersededImages,
        sessionInjectedMemoryIds: this.sessionInjectedMemoryIds,
        activeTurnRecalledIds: this.activeTurnRecalledIds,
        turnDispatchedTicketIds: this.turnDispatchedTicketIds,
        setActiveTurnOriginChannel: (ch) => { this.activeTurnOriginChannel = ch; },
        setActiveTurn: (turn) => { this.activeTurn = turn; },
        getActiveTurn: () => this.activeTurn,
        setActiveBeforeToolHook: (hook) => { this.activeBeforeToolHook = hook; },
        setActiveRetryNoticeHook: (hook) => { this.activeRetryNoticeHook = hook; },
        setActivePhotoSender: (sender) => { this.activePhotoSender = sender; },
        setActiveCallPerf: (start, firstDelta) => {
          this.activeCallStartPerf = start;
          this.activeCallFirstDeltaPerf = firstDelta;
        },
        setActiveTurnRecalledMemories: (items) => { this.activeTurnRecalledMemories = items; },
        getActiveTurnRecalledMemories: () => this.activeTurnRecalledMemories,
        setActiveTurnTailPinnedOnMessage: (pinned) => { this.activeTurnTailPinnedOnMessage = pinned; },
        setActiveTurnEphemeralTail: (tail) => { this.activeTurnEphemeralTail = tail; },
        getActiveTurnEphemeralTail: () => this.activeTurnEphemeralTail,
        setLastCompletedEphemeralTail: (tail) => { this.lastCompletedEphemeralTail = tail; },
        setLastTimeCardSnapshot: (text) => { this.lastTimeCardSnapshot = text; },
        getLastTimeCardSnapshot: () => this.lastTimeCardSnapshot,
        clearTurnPendingExecutedEvents: () => { this.turnPendingExecutedEvents = []; },
        resetTurnCounters: () => this.resetTurnCounters(),
        syncTranscriptIfDrifted: (uid) => this.syncTranscriptIfDrifted(uid),
        subscribeTurnTelemetry: (params) => this.subscribeTurnTelemetry(params),
        isPendingTranscriptRefresh: () => this.pendingTranscriptRefresh,
        isPendingToolSync: () => this.pendingToolSync,
        clearPendingToolSync: () => { this.pendingToolSync = false; },
        syncTools: () => this.syncTools(),
        refreshTranscriptFromDb: () => this.refreshTranscriptFromDb(),
        pruneTurnPayloadBloat: () => this.pruneTurnPayloadBloat(),
        flushTurnPendingExecutedEvents: () => this.flushTurnPendingExecutedEvents(),
      },
      batch,
      loadedImages,
      options,
    );
  }

  private persistInterruptedTurn(params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    minCreatedAt: number;
    compactedUntilTs: number;
    compactedUntilMsgId: string | null;
    sentParts: string[];
    err: unknown;
  }): void {
    persistInterruptedTurn({ repo: this.repo, hatoConfig: this.hatoConfig }, params);
  }

  async narrateBackgroundEvent(params: NarrateBackgroundEventParams): Promise<string[]> {
    return narratePersonaBackgroundEvent(
      {
        agent: this.agent,
        modelRegistry: this.modelRegistry,
        repo: this.repo,
        browserRuntime: this.browserRuntime,
        getHatoConfig: () => this.hatoConfig,
        getMemoryStore: () => this.memoryStore,
        getEffectiveTimezone: (uid) => this.getEffectiveTimezone(uid),
        sessionInjectedMemoryIds: this.sessionInjectedMemoryIds,
        sessionInjectedSessionIds: this.sessionInjectedSessionIds,
        getAllTools: () => this.allTools,
        getLiveTraceTracker: () => this.liveTraceTracker,
        setActiveTurnOriginChannel: (channel) => {
          this.activeTurnOriginChannel = channel;
        },
        setActivePhotoSender: (sender) => {
          this.activePhotoSender = sender;
        },
        setActiveTurnTailPinnedOnMessage: (pinned) => {
          this.activeTurnTailPinnedOnMessage = pinned;
        },
        setLastTimeCardSnapshot: (snapshot) => {
          this.lastTimeCardSnapshot = snapshot;
        },
        getActiveTurnEphemeralTail: () => this.activeTurnEphemeralTail,
        setActiveTurnEphemeralTail: (tail) => {
          this.activeTurnEphemeralTail = tail;
        },
        setLastCompletedEphemeralTail: (tail) => {
          this.lastCompletedEphemeralTail = tail;
        },
        clearActiveCallTiming: () => {
          this.activeCallStartPerf = null;
          this.activeCallFirstDeltaPerf = null;
        },
        clearTurnDispatchedTicketIds: () => {
          this.turnDispatchedTicketIds.clear();
        },
        clearTurnPendingExecutedEvents: () => {
          this.turnPendingExecutedEvents = [];
        },
        resetTurnCounters: () => this.resetTurnCounters(),
        syncTranscriptIfDrifted: (uid) => this.syncTranscriptIfDrifted(uid),
        subscribeTurnTelemetry: (p) => this.subscribeTurnTelemetry(p),
        isPendingTranscriptRefresh: () => this.pendingTranscriptRefresh,
        isPendingToolSync: () => this.pendingToolSync,
        clearPendingToolSync: () => {
          this.pendingToolSync = false;
        },
        syncTools: () => this.syncTools(),
        refreshTranscriptFromDb: () => this.refreshTranscriptFromDb(),
        pruneTurnPayloadBloat: () => this.pruneTurnPayloadBloat(),
        flushTurnPendingExecutedEvents: () => this.flushTurnPendingExecutedEvents(),
      },
      params,
    );
  }

  private recordSentFileEvent(params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    toolName: "send_file" | "send_message";
    filePath: string;
    caption?: string;
  }): void {
    this.turnPendingExecutedEvents.push(recordSentFileExecutedEvent(this.repo, params));
  }

  private recordDispatchedTaskEvent(params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    toolName: "delegate" | "image_gen";
    ticketId: string;
    status: string;
    summary: string;
  }): void {
    this.turnPendingExecutedEvents.push(recordDispatchedTaskExecutedEvent(this.repo, params));
  }

  private flushTurnPendingExecutedEvents(): void {
    if (this.turnPendingExecutedEvents.length === 0) return;
    const pending = this.turnPendingExecutedEvents;
    this.turnPendingExecutedEvents = [];
    flushPendingExecutedEventsIntoAgent(this.agent, this.repo, pending);
  }

  private subscribeTurnTelemetry(params: SubscribeTurnTelemetryParams): TurnTelemetrySubscription {
    return subscribeTurnTelemetry(
      {
        agent: this.agent,
        getLiveTraceTracker: () => this.liveTraceTracker,
        getTimezone: () => this.hatoConfig.owner.timezone,
        getActiveCallTiming: () => ({
          startPerf: this.activeCallStartPerf,
          firstDeltaPerf: this.activeCallFirstDeltaPerf,
        }),
        clearActiveCallTiming: () => {
          this.activeCallStartPerf = null;
          this.activeCallFirstDeltaPerf = null;
        },
      },
      params,
    );
  }

  /**
   * Summarize a block of hot messages into a rolling transition summary according to
   * `context.compaction_mode` ("curator" vs "reuse_conversation").
   */
  async summarizeCompactionBlock(params: {
    canonicalUserId: string;
    previousSummary: string;
    messagesToSummarize: RawMessageRecord[];
  }): Promise<string> {
    if ((this.hatoConfig.context.compaction_mode ?? HATO_CONFIG_DEFAULTS.context.compactionMode) === "reuse_conversation") {
      return this.summarizeCompactionByForkingConversation(params);
    }
    return this.summarizeCompactionWithCurator(params);
  }

  private summarizeCompactionWithCurator(params: {
    canonicalUserId: string;
    previousSummary: string;
    messagesToSummarize: RawMessageRecord[];
  }): Promise<string> {
    return summarizeCompactionWithCurator(
      {
        modelRegistry: this.modelRegistry,
        proxyRouter: this.proxyRouter,
        hatoConfig: this.hatoConfig,
        repo: this.repo,
        googleExplicitCache: this.googleExplicitCache,
        getEffectiveTimezone: (uid) => this.getEffectiveTimezone(uid),
      },
      params,
    );
  }

  private summarizeCompactionByForkingConversation(params: {
    canonicalUserId: string;
    previousSummary: string;
    messagesToSummarize: RawMessageRecord[];
  }): Promise<string> {
    return summarizeCompactionByForkingConversation(
      {
        agent: this.agent,
        modelRegistry: this.modelRegistry,
        proxyRouter: this.proxyRouter,
        repo: this.repo,
        googleExplicitCache: this.googleExplicitCache,
        getHatoConfig: () => this.hatoConfig,
        getEffectiveTimezone: (uid) => this.getEffectiveTimezone(uid),
        getBasePersonaPrompt: () => this.basePersonaPrompt,
        getPersonalSkillsIndexText: () => this.personalSkillsIndexText,
        getBubbleOptions: () => this.getBubbleOptions(),
        getLastCompletedEphemeralTail: () => this.lastCompletedEphemeralTail,
        fallbackToCurator: (p) => this.summarizeCompactionWithCurator(p),
      },
      params,
    );
  }
}

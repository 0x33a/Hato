import type { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ImageContent, Usage } from "@earendil-works/pi-ai";
import type { BrowserRuntime, SendPhotoToUserFn } from "../../browser/runtime.js";
import {
  DEFAULT_SKILLS_DIR,
  HATO_CONFIG_DEFAULTS,
  resolvePersonaLoopConfig,
  resolveWorkerExecutionMode,
  resolveWorkerVmWorkdir,
  toConfigGetter,
  type HatoConfig,
} from "../../config/app.js";
import type { ModelRegistry } from "../../config/models.js";
import type { ScopedProxyRouter } from "../../config/proxy.js";
import type { HatoRepository } from "../../db/repo.js";
import type { InboundBatch, InboundMessage } from "../../gateway/types.js";
import type { McpClientPool } from "../../mcp/pool.js";
import type { MemoryStore } from "../../memory/store.js";
import type { LiveTraceTracker } from "../../stats/live-trace.js";
import { logInfo, logWarn, summarizeError } from "../../utils/logger.js";
import {
  buildBatchUserPreview,
  isNoReplyOutput,
  shouldAllowSilentNoReply,
  type ActiveTurnInterruptOutcome,
  type PersonaTurnOutput,
} from "../agent.js";
import { splitIntoBubbles } from "../bubbles.js";
import { summarizeCompactionWithCurator } from "../compaction-summarizer.js";
import { buildEphemeralContextBlock, rawRecordToAgentMessage } from "../context.js";
import { loadPersonaPromptBundle } from "../prompt-loader.js";
import {
  createEmptyPersonaToolHost,
  type IPersonaRuntime,
  type PersonaCompactionBlockParams,
  type PersonaHandleUserBatchOptions,
  type PersonaNarrateBackgroundEventParams,
  type PersonaToolHost,
} from "../runtime-interface.js";
import { buildPersonaToolSet } from "../tool-registry.js";
import {
  persistInterruptedTurn,
  persistUserInboundBatch,
  recallAutoMemoriesForTurn,
  recordDispatchedTaskExecutedEvent,
  recordSentFileExecutedEvent,
} from "../turn-persistence.js";
import { PersonaAcpSession, type AcpPromptBlock, type AcpPromptOutcome } from "./acp-session.js";
import { renderAgyPersonaWorkspaceFiles, syncAgyPersonaWorkspace } from "./agent-profile.js";
import { AgyExternalContextSyncer } from "./external-context-syncer.js";
import { HatoToolsHttpMcpServer } from "./mcp-server.js";
import {
  computeAgyOutcomeTiming,
  emptyPiUsage,
  formatRecalledMemoryTail,
  narrateAgyBackgroundEvent,
  recordAgyTurnTraceMetrics,
  type AgyComplianceFailureInfo,
} from "./narrator.js";
import {
  AgySteerController,
  EXPLICIT_STOP_RE,
  formatChannelPrefixedText,
  mergeAcpPromptOutcomes,
} from "./steer-controller.js";

export { EXPLICIT_STOP_RE, mergeAcpPromptOutcomes };

const RUNTIME_SETTING_AGY_SESSION_ID = "persona_agy_session_id";
const MAX_CONSECUTIVE_COMPLIANCE_FAILURES = 2;

export interface AgyPersonaRuntimeOptions {
  workspaceDir?: string;
  spawnProcess?: typeof spawn;
  extraAcpArgs?: string[];
  mcpCoreToolsOnly?: boolean;
  toolHost?: Partial<PersonaToolHost>;
  acpLogFilePath?: string;
  mcpHandshakeRetryDelayMs?: number;
}

/**
 * Persona runtime backed by an unmodified official `agy acp` resident subprocess.
 * Reuses Hato's prompt bundle, tool registry, persistence, and curator compaction,
 * while delegating the agent loop to `agy`.
 */
export class AgyPersonaRuntime implements IPersonaRuntime {
  private basePersonaPrompt = "";
  private personalSkillsIndexText = "";
  private personalSkills: ReturnType<typeof loadPersonaPromptBundle>["personalSkills"] = [];
  private allTools: AgentTool<any>[] = [];
  private readonly toolHost: PersonaToolHost;

  private readonly workspaceDir: string;
  private readonly mcpServer: HatoToolsHttpMcpServer;
  private readonly acpSession: PersonaAcpSession;
  private readonly steerController: AgySteerController;

  private activeTurnOriginChannel: InboundBatch["originChannel"] = "tg";
  private activePhotoSender: SendPhotoToUserFn | null = null;
  private liveTraceTracker: LiveTraceTracker | null = null;
  private sessionInjectedMemoryIds = new Set<string>();
  private sessionInjectedSessionIds = new Set<string>();

  // Per-turn tool guards
  private turnWebToolCallCount = 0;
  private turnConsecutiveWebFailures = 0;
  private turnDispatchedTicketIds = new Set<string>();
  private turnInspectTicketsCount = 0;
  private activeTurnRecalledIds = new Set<string>();
  private readonly externalContextSyncer = new AgyExternalContextSyncer();
  private pendingToolSync = false;
  private promptBudgetWarnings: string[] = [];
  private activeNarrationToolCalls: string[] | null = null;
  private consecutiveComplianceFailures = 0;
  private readonly mcpCoreToolsOnlyOverride?: boolean;
  private readonly getHatoConfig: () => HatoConfig;
  private readonly getMemoryStore: () => MemoryStore | null;

  constructor(
    hatoConfigOrGetter: HatoConfig | (() => HatoConfig),
    private readonly modelRegistry: ModelRegistry,
    private readonly proxyRouter: ScopedProxyRouter,
    private readonly repo: HatoRepository,
    private readonly browserRuntime: BrowserRuntime,
    memoryStoreOrGetter: MemoryStore | null | (() => MemoryStore | null),
    private readonly hatoConfigPath: string,
    private readonly mcpPool: McpClientPool | null = null,
    options?: AgyPersonaRuntimeOptions,
  ) {
    this.getHatoConfig = toConfigGetter(hatoConfigOrGetter);
    this.getMemoryStore = toConfigGetter(memoryStoreOrGetter);
    this.toolHost = createEmptyPersonaToolHost(options?.toolHost);
    const initialConfig = this.hatoConfig;
    const loopCfg = resolvePersonaLoopConfig(initialConfig);
    this.workspaceDir =
      options?.workspaceDir ?? join(dirname(initialConfig.paths.sqlite), "agy-persona-workspace");

    this.reloadPromptAndWorkspace();
    this.allTools = this.buildTools();

    this.mcpCoreToolsOnlyOverride = options?.mcpCoreToolsOnly;
    this.mcpServer = new HatoToolsHttpMcpServer({
      getTools: () => this.allTools,
      coreToolsOnly: options?.mcpCoreToolsOnly ?? loopCfg.agy.coreToolsOnly,
      getAlwaysExposedToolNames: () =>
        new Set((this.mcpPool?.getToolsForZone("personal") ?? []).map((tool) => tool.name)),
      onToolActivity: () => {
        this.acpSession.touchActivity();
      },
    });
    // Sync AGENTS.md once MCP server knows the exact exposed tool list.
    this.reloadPromptAndWorkspace();

    const savedSession = this.repo.getRuntimeSetting<{ sessionId?: string }>(
      RUNTIME_SETTING_AGY_SESSION_ID,
    );

    this.steerController = new AgySteerController({
      repo: this.repo,
      getHatoConfig: () => this.hatoConfig,
      getAcpSession: () => this.acpSession,
      getMcpServer: () => this.mcpServer,
      externalContextSyncer: this.externalContextSyncer,
    });

    this.acpSession = new PersonaAcpSession({
      command: loopCfg.agy.command,
      appDataDir: loopCfg.agy.appDataDir,
      acpArgs: loopCfg.agy.acpArgs,
      workspaceDir: this.workspaceDir,
      model: loopCfg.agy.model,
      effort: loopCfg.agy.effort,
      allowBuiltinTools: loopCfg.agy.allowBuiltinTools,
      allowedReadonlyPaths: this.resolveAllowedReadonlyPaths(initialConfig),
      initialSessionId: savedSession?.sessionId ?? null,
      onSessionId: (sid) => {
        this.repo.setRuntimeSetting(RUNTIME_SETTING_AGY_SESSION_ID, { sessionId: sid });
      },
      spawnProcess: options?.spawnProcess,
      extraArgs: options?.extraAcpArgs,
      getProxyEnv: () => this.proxyRouter.getWorkerProxyEnv("llm-calling"),
      customEnv: loopCfg.agy.env,
      acpLogFilePath: options?.acpLogFilePath,
      getAllowedHatoToolNames: () =>
        new Set(["reply", "no_reply", ...this.mcpServer.listExposedTools().map((t) => t.name)]),
      onModelGenerationActivity: () => {
        this.steerController.onModelGenerationActivity();
      },
      getMcpHandshakeSeq: () => this.mcpServer.getHandshakeSeq(),
      onProcessClosed: () => this.mcpServer.closeTransports(),
      mcpHandshakeRetryDelayMs: options?.mcpHandshakeRetryDelayMs,
    });
  }

  private resolveAllowedReadonlyPaths(config: HatoConfig): string[] {
    const loopCfg = resolvePersonaLoopConfig(config);
    if (loopCfg.agy.builtinReadonlyPaths !== undefined) {
      return loopCfg.agy.builtinReadonlyPaths;
    }
    const paths: string[] = [
      this.workspaceDir,
      config.paths.workspaces_dir,
      join(dirname(config.paths.sqlite), "media"),
    ];
    const addWithRealpath = (dirPath: string) => {
      const abs = resolve(dirPath);
      if (!paths.includes(abs)) paths.push(abs);
      if (existsSync(abs)) {
        try {
          const real = realpathSync(abs);
          if (!paths.includes(real)) paths.push(real);
          for (const entry of readdirSync(real, { withFileTypes: true })) {
            if (entry.isSymbolicLink() || entry.isDirectory()) {
              const childPath = join(real, entry.name);
              try {
                const childReal = realpathSync(childPath);
                if (!paths.includes(childReal)) paths.push(childReal);
              } catch {
                // ignore broken symlink
              }
            }
          }
        } catch {
          // ignore unreadable dir
        }
      }
    };

    const skillsDir = config.paths.skills_dir?.trim() || DEFAULT_SKILLS_DIR;
    addWithRealpath(skillsDir);
    const userAgentsSkillsDir = join(homedir(), ".agents", "skills");
    if (existsSync(userAgentsSkillsDir)) addWithRealpath(userAgentsSkillsDir);

    if (resolveWorkerExecutionMode(config) === "vm_unrestricted" && config.worker.vm_workdir?.trim()) {
      const vmWorkdir = resolve(resolveWorkerVmWorkdir(config));
      const home = resolve(homedir());
      const fsRoot = parse(vmWorkdir).root;
      if (vmWorkdir !== home && vmWorkdir !== fsRoot) {
        if (!paths.includes(vmWorkdir)) {
          paths.push(vmWorkdir);
        }
        addWithRealpath(join(vmWorkdir, ".agents", "skills"));
      }
    }
    return paths;
  }

  private reloadPromptAndWorkspace(): void {
    const bundle = loadPersonaPromptBundle(this.hatoConfig);
    this.basePersonaPrompt = bundle.basePersonaPrompt;
    this.personalSkills = bundle.personalSkills;
    this.personalSkillsIndexText = bundle.personalSkillsIndexText;
    const bubblesCfg = this.hatoConfig.gateway.bubbles;
    const rendered = renderAgyPersonaWorkspaceFiles({
      layeredSections: bundle.layeredPrompts.sections,
      basePersonaPrompt: this.basePersonaPrompt,
      personalSkillsIndexText: this.personalSkillsIndexText,
      bubbles: {
        enabled: bubblesCfg.enabled,
        maxPerTurn: bubblesCfg.max_per_turn,
        delimiter: bubblesCfg.delimiter,
      },
      ...(this.mcpServer
        ? { exposedToolNames: ["reply", "no_reply", ...this.mcpServer.listExposedTools().map((t) => t.name)] }
        : {}),
    });
    const syncRes = syncAgyPersonaWorkspace({
      workspaceDir: this.workspaceDir,
      agentsMdContent: rendered.agentsMdContent,
      ruleFiles: rendered.ruleFiles,
    });
    this.promptBudgetWarnings = syncRes.warnings;
    for (const warning of syncRes.warnings) {
      logWarn("PERSONA", warning);
    }
  }

  private buildTools(): AgentTool<any>[] {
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
      onDispatchedTask: (params) => {
        this.externalContextSyncer.trackOwnMessageId(
          recordDispatchedTaskExecutedEvent(this.repo, params).id,
        );
      },
      onSentFile: (params) => {
        this.externalContextSyncer.trackOwnMessageId(
          recordSentFileExecutedEvent(this.repo, params).id,
        );
      },
      onPersonaThinkingLevelChanged: () => {
        // Managed by agy session config
      },
      onReloadRuntimeFallback: () => {
        this.reloadPromptAndWorkspace();
        this.allTools = this.buildTools();
      },
      isTurnActive: () => Boolean(this.steerController.activeTurn),
      markPendingTranscriptRefresh: () => {
        this.refreshTranscriptFromDb();
      },
      onMemoryRecalled: (ids) => {
        for (const id of ids) this.activeTurnRecalledIds.add(id);
      },
      onBeforeToolExecute: async (toolName) => {
        this.steerController.activeTurn?.toolCalls.push(toolName);
        this.activeNarrationToolCalls?.push(toolName);
      },
    });
  }

  private splitAgyReplyText(text: string, alreadySentCount: number): string[] {
    const bubblesCfg = this.hatoConfig.gateway.bubbles;
    const maxPerTurn =
      bubblesCfg.max_per_turn > 0 ? Math.max(1, bubblesCfg.max_per_turn - alreadySentCount) : 0;
    return splitIntoBubbles(text, {
      enabled: bubblesCfg.enabled,
      maxPerTurn,
      delimiter: bubblesCfg.delimiter,
    }).filter((part) => part.trim().length > 0 && !isNoReplyOutput(part));
  }

  private resetTurnCounters(): void {
    this.turnWebToolCallCount = 0;
    this.turnConsecutiveWebFailures = 0;
    this.turnDispatchedTicketIds.clear();
    this.turnInspectTicketsCount = 0;
    this.activeTurnRecalledIds.clear();
  }

  getEffectiveTimezone(canonicalUserId: string): string {
    const override = this.repo.getActiveScheduleOverride(canonicalUserId, Date.now());
    return override?.tempTimezone || this.hatoConfig.owner.timezone;
  }

  private get hatoConfig(): HatoConfig {
    return this.getHatoConfig();
  }

  private get memoryStore(): MemoryStore | null {
    return this.getMemoryStore();
  }

  onConfigReloaded(): void {
    const nextConfig = this.hatoConfig;
    const loopCfg = resolvePersonaLoopConfig(nextConfig);
    this.mcpServer.setCoreToolsOnly(this.mcpCoreToolsOnlyOverride ?? loopCfg.agy.coreToolsOnly);
    this.acpSession.updateRuntimeOptions({
      model: loopCfg.agy.model,
      effort: loopCfg.agy.effort,
      allowBuiltinTools: loopCfg.agy.allowBuiltinTools,
      allowedReadonlyPaths: this.resolveAllowedReadonlyPaths(nextConfig),
      customEnv: loopCfg.agy.env,
    });
    this.reloadPromptAndWorkspace();
    if (!this.steerController.activeTurn && this.activeNarrationToolCalls === null) {
      this.pendingToolSync = false;
      this.allTools = this.buildTools();
    } else {
      this.pendingToolSync = true;
    }
    void this.acpSession.syncActiveSessionPreferences().catch((err) => {
      logWarn("PERSONA", `ACP sync preferences failed: ${summarizeError(err)}`);
    });
  }

  getPromptBudgetWarnings(): string[] {
    return [...this.promptBudgetWarnings];
  }

  private flushPendingToolSyncIfIdle(): void {
    if (
      this.pendingToolSync &&
      !this.steerController.activeTurn &&
      this.activeNarrationToolCalls === null
    ) {
      this.pendingToolSync = false;
      this.allTools = this.buildTools();
    }
  }

  syncToolsIfIdle(): void {
    if (
      !this.steerController.activeTurn &&
      this.activeNarrationToolCalls === null &&
      !this.acpSession.sessionId
    ) {
      this.allTools = this.buildTools();
    }
  }

  setLiveTraceTracker(tracker: LiveTraceTracker | null): void {
    this.liveTraceTracker = tracker;
  }

  getBasePersonaPrompt(): string {
    return this.basePersonaPrompt;
  }

  getActiveTurnOriginChannel(): InboundBatch["originChannel"] {
    return this.activeTurnOriginChannel;
  }

  async sendPhotoInActiveTurn(photo: Buffer, caption?: string): Promise<boolean> {
    if (!this.activePhotoSender) return false;
    await this.activePhotoSender(photo, caption);
    return true;
  }

  refreshTranscriptFromDb(): void {
    this.externalContextSyncer.markDirty();
  }

  resetSession(): void {
    this.consecutiveComplianceFailures = 0;
    this.acpSession.resetSession();
    this.repo.setRuntimeSetting(RUNTIME_SETTING_AGY_SESSION_ID, { sessionId: null });
    this.sessionInjectedMemoryIds.clear();
    this.sessionInjectedSessionIds.clear();
    this.steerController.clearCancelBackfillBubbles();
    this.externalContextSyncer.reset();
    this.reloadPromptAndWorkspace();
  }

  private recordComplianceSuccess(): void {
    this.consecutiveComplianceFailures = 0;
  }

  private recordComplianceFailure(params: AgyComplianceFailureInfo): void {
    this.consecutiveComplianceFailures += 1;
    const activeMcpTransports = this.mcpServer.getActiveTransportCount();
    if (
      activeMcpTransports === 0 ||
      this.consecutiveComplianceFailures >= MAX_CONSECUTIVE_COMPLIANCE_FAILURES
    ) {
      logWarn(
        "PERSONA",
        `resetting poisoned agy ACP session after ${this.consecutiveComplianceFailures} consecutive compliance failure(s) (source=${params.source}, toolCalls=${params.toolCallCount}, denied=${params.deniedBuiltinCount}, activeMcpTransports=${activeMcpTransports})`,
      );
      this.resetSession();
      this.externalContextSyncer.markDirty();
    }
  }

  private collectExternalContextBlock(
    canonicalUserId: string,
    wmState: ReturnType<HatoRepository["getWorkingMemory"]>,
    excludeIds?: Set<string>,
  ): string | null {
    return this.externalContextSyncer.collectExternalContextBlock({
      repo: this.repo,
      canonicalUserId,
      wmState,
      bubbleDelimiter: this.hatoConfig.gateway.bubbles.delimiter,
      excludeIds,
    });
  }

  handleIncomingDuringActiveTurn(msg: InboundMessage): ActiveTurnInterruptOutcome {
    return this.steerController.handleIncomingDuringActiveTurn(msg);
  }

  hasPendingSteer(canonicalUserId: string): boolean {
    return this.steerController.hasPendingSteer(canonicalUserId);
  }

  abortActiveTurn(canonicalUserId?: string): boolean {
    return this.steerController.abortActiveTurn(canonicalUserId);
  }

  async handleUserBatch(
    batch: InboundBatch,
    loadedImages: ImageContent[] = [],
    options?: PersonaHandleUserBatchOptions,
  ): Promise<PersonaTurnOutput> {
    const canonicalUserId = batch.canonicalUserId;
    this.activeTurnOriginChannel = batch.originChannel;
    this.resetTurnCounters();

    const { savedUserMsg, wmState } = persistUserInboundBatch(this.repo, batch);
    this.externalContextSyncer.trackOwnMessageId(savedUserMsg.id);
    const turnStartPerf = performance.now();
    const isFreshSession = !this.acpSession.sessionId;

    const recalledItems = options?.signal?.aborted
      ? []
      : await recallAutoMemoriesForTurn(
          { hatoConfig: this.hatoConfig, memoryStore: this.memoryStore },
          {
            canonicalUserId,
            queryText: batch.combinedText,
            signal: options?.signal,
            seenMemoryKeys: this.sessionInjectedMemoryIds,
          },
        );
    for (const item of recalledItems) {
      this.activeTurnRecalledIds.add(`${item.bank}:${item.id}`);
    }

    const ephemeral = buildEphemeralContextBlock({
      nowMs: Date.now(),
      repo: this.repo,
      canonicalUserId,
      baseTimezone: this.hatoConfig.owner.timezone,
      quietHours: this.hatoConfig.owner.quiet_hours,
      activeChannel: batch.originChannel,
    });

    const tailParts: string[] = [];
    if (isFreshSession && wmState.summaryText.trim()) {
      tailParts.push(`<compaction_summary>\n${wmState.summaryText.trim()}\n</compaction_summary>`);
    }
    const recallTail = formatRecalledMemoryTail(recalledItems);
    if (recallTail) tailParts.push(recallTail);
    const backfillBubbles = this.steerController.consumeCancelBackfillBubbles();
    if (backfillBubbles.length > 0) {
      const backfill = backfillBubbles.join("\n");
      tailParts.push(
        `[system_notice: previous_turn_cancelled; already_sent_bubbles="${backfill.replace(/"/g, "'")}"]`,
      );
    }
    const externalBlock = this.collectExternalContextBlock(
      canonicalUserId,
      wmState,
      new Set([savedUserMsg.id]),
    );
    if (externalBlock) tailParts.push(externalBlock);
    tailParts.push(ephemeral.tailText);

    const formattedUserMsg = rawRecordToAgentMessage(savedUserMsg, this.repo);
    const userPromptText =
      formattedUserMsg.role === "hato_user_batch"
        ? formattedUserMsg.text
        : batch.combinedText.trim();
    const taggedUserPromptText = formatChannelPrefixedText(batch.originChannel, userPromptText);
    const promptText = [taggedUserPromptText, ...tailParts].filter(Boolean).join("\n\n");
    const blocks: AcpPromptBlock[] = [];
    for (const img of loadedImages.slice(0, 4)) {
      blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
    blocks.push({ type: "text", text: promptText });

    const turnState = this.steerController.createTurn({
      canonicalUserId,
      originChannel: batch.originChannel,
      latestPlatformMsgId: batch.latestPlatformMsgId,
      lastUserCreatedAt: savedUserMsg.createdAt,
    });
    this.steerController.activeTurn = turnState;
    this.activePhotoSender = options?.sendPhotoToUser ?? null;
    this.browserRuntime?.setPhotoSender(options?.sendPhotoToUser ?? null);

    const onAbort = () => {
      if (this.steerController.activeTurn === turnState) {
        this.abortActiveTurn(canonicalUserId);
      }
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        this.abortActiveTurn(canonicalUserId);
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const liveTraceId = `live_agy_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const loopCfg = resolvePersonaLoopConfig(this.hatoConfig);
    const userPreview = buildBatchUserPreview(batch);
    this.liveTraceTracker?.start({
      id: liveTraceId,
      canonicalUserId,
      slot: "persona",
      provider: "agy-acp",
      modelId: loopCfg.agy.model,
      api: "acp",
      userPreview,
      startedAt: Date.now(),
      progressNote: "agy acp 处理中",
    });

    const allowSilent = shouldAllowSilentNoReply(batch.combinedText);

    this.mcpServer.setTurnSink(
      this.steerController.createTurnMcpSink({
        turnState,
        originChannel: batch.originChannel,
        allowSilent,
        splitReplyText: (text, sent) => this.splitAgyReplyText(text, sent),
        sendBubblesToUser: options?.sendBubblesToUser,
        shouldSuppressSend: options?.shouldSuppressSend,
      }),
    );

    let outcome: AcpPromptOutcome | undefined;
    try {
      const signal = turnState.initialization.signal;
      if (!signal.aborted) {
        await this.acpSession.ensureSession([this.mcpServer.getAcpMcpServerSpec()], signal);
      }
      outcome = await this.steerController.executeAndDrainTurnPrompts({
        turnState,
        blocks,
        silentTimeoutMs: loopCfg.agy.silentTimeoutMs,
        allowSilent,
        shouldSuppressSend: options?.shouldSuppressSend,
      });
    } catch (err) {
      if (!turnState.abortedByStop) throw err;
    } finally {
      this.steerController.clearSteerTimer(turnState);
      options?.signal?.removeEventListener("abort", onAbort);
      this.mcpServer.setTurnSink(null);
      this.steerController.activeTurn = null;
      this.activePhotoSender = null;
      this.browserRuntime?.setPhotoSender(null);
      this.liveTraceTracker?.finish(liveTraceId);
      this.flushPendingToolSyncIfIdle();
    }

    const latencyMs = Math.max(1, Math.round(performance.now() - turnStartPerf));
    const usage: Usage = {
      ...emptyPiUsage(),
      input: outcome?.usage.inputTokens ?? 0,
      output: outcome?.usage.outputTokens ?? 0,
      cacheRead: outcome?.usage.cachedReadTokens ?? 0,
      cacheWrite: outcome?.usage.cachedWriteTokens ?? 0,
      totalTokens: outcome?.usage.totalTokens ?? 0,
    };

    if (outcome && (outcome.timedOut || outcome.error)) {
      this.externalContextSyncer.trackOwnMessageId(
        persistInterruptedTurn(
          { repo: this.repo, hatoConfig: this.hatoConfig },
          {
            canonicalUserId,
            channel: turnState.unpersistedOriginChannel,
            minCreatedAt: turnState.lastUserCreatedAt + 1,
            compactedUntilTs: wmState.compactedUntilTs,
            compactedUntilMsgId: wmState.compactedUntilMsgId,
            sentParts: turnState.unpersistedBubbles.splice(0),
            err: outcome.error ?? "agy acp silent timeout",
          },
        ),
      );
      if (outcome.timedOut) {
        await this.acpSession.close();
      }
      throw new Error(outcome.error ?? "agy acp silent timeout");
    }

    if (!outcome || turnState.abortedByStop || outcome.stopReason === "cancelled") {
      this.steerController.flushUnpersistedBubbles(turnState);
      const cancelTiming = computeAgyOutcomeTiming(outcome, turnStartPerf);
      return {
        rawText: "",
        bubbles: [],
        earlyBubbles: turnState.sentBubbles,
        silent: turnState.sentBubbles.length === 0,
        superseded: false,
        abortedByStop: true,
        usage,
        toolCalls: turnState.toolCalls,
        latencyMs: cancelTiming.latencyMs,
        ttftMs: cancelTiming.ttftMs,
        cacheHitRate: 0,
        tps: cancelTiming.tps,
      };
    }

    if (turnState.unpersistedBubbles.length > 0) {
      this.steerController.flushUnpersistedBubbles(turnState);
      this.recordComplianceSuccess();
    } else if (turnState.sentBubbles.length > 0 || turnState.noReplyCalled) {
      this.recordComplianceSuccess();
    } else if (!options?.shouldSuppressSend?.()) {
      const rawPreview = outcome.rawText.replace(/\s+/g, " ").trim().slice(0, 120);
      logWarn(
        "PERSONA",
        `agy turn ended without calling reply or no_reply (stopReason=${outcome.stopReason ?? "unknown"}, in=${outcome.usage.inputTokens}, out=${outcome.usage.outputTokens}${rawPreview ? `, rawText=${JSON.stringify(rawPreview)}` : ""}); suppressing raw text per compliance guardrail`,
      );
      this.externalContextSyncer.trackOwnMessageId(
        persistInterruptedTurn(
          { repo: this.repo, hatoConfig: this.hatoConfig },
          {
            canonicalUserId,
            channel: batch.originChannel,
            minCreatedAt: turnState.lastUserCreatedAt + 1,
            compactedUntilTs: wmState.compactedUntilTs,
            compactedUntilMsgId: wmState.compactedUntilMsgId,
            sentParts: [],
            err: "agy_no_reply_tool_invoked",
          },
        ),
      );
      if (options?.sendBubblesToUser && !options.shouldSuppressSend?.()) {
        const fallbackNotice =
          outcome.deniedBuiltinTools.length > 0
            ? "（刚才有操作触发了工具权限限制，未能自动执行；如需调整配置或排查问题，请换种方式告诉我或手动处理。）"
            : "（刚才这轮回复未能正常发出，你可以再发一次或换个说法试试。）";
        await options.sendBubblesToUser([fallbackNotice]);
      }
      this.recordComplianceFailure({
        source: "turn",
        toolCallCount: turnState.toolCalls.length,
        deniedBuiltinCount: outcome.deniedBuiltinTools.length,
      });
    }

    const { ttftMs, cacheHitRate, tps } = recordAgyTurnTraceMetrics(this.repo, {
      canonicalUserId,
      modelId: loopCfg.agy.model,
      outcome,
      turnStartPerf,
      userPreview: userPreview ?? "",
      recalledIds: [...this.activeTurnRecalledIds],
      timeCardText: ephemeral.tailText,
      toolCalls: turnState.toolCalls,
    });

    return {
      // Bubbles were already streamed via `reply` MCP -> `options.sendBubblesToUser`.
      // Never return rawText here so TurnOrchestrator never proxies raw text.
      rawText: "",
      bubbles: options?.sendBubblesToUser ? [] : turnState.sentBubbles,
      earlyBubbles: options?.sendBubblesToUser ? turnState.sentBubbles : [],
      silent: turnState.noReplyCalled || turnState.sentBubbles.length === 0,
      superseded: false,
      usage,
      toolCalls: turnState.toolCalls,
      latencyMs,
      ttftMs,
      cacheHitRate,
      tps,
    };
  }

  async narrateBackgroundEvent(params: PersonaNarrateBackgroundEventParams): Promise<string[]> {
    return narrateAgyBackgroundEvent(
      {
        repo: this.repo,
        browserRuntime: this.browserRuntime,
        getHatoConfig: () => this.hatoConfig,
        getMemoryStore: () => this.memoryStore,
        getEffectiveTimezone: (uid) => this.getEffectiveTimezone(uid),
        sessionInjectedMemoryIds: this.sessionInjectedMemoryIds,
        sessionInjectedSessionIds: this.sessionInjectedSessionIds,
        mcpServer: this.mcpServer,
        acpSession: this.acpSession,
        externalContextSyncer: this.externalContextSyncer,
        getLiveTraceTracker: () => this.liveTraceTracker,
        setActiveTurnOriginChannel: (channel) => {
          this.activeTurnOriginChannel = channel;
        },
        setActivePhotoSender: (sender) => {
          this.activePhotoSender = sender;
        },
        setActiveNarrationToolCalls: (calls) => {
          this.activeNarrationToolCalls = calls;
        },
        resetTurnCounters: () => this.resetTurnCounters(),
        collectExternalContextBlock: (uid, wm, exclude) =>
          this.collectExternalContextBlock(uid, wm, exclude),
        splitAgyReplyText: (text, sent) => this.splitAgyReplyText(text, sent),
        flushPendingToolSyncIfIdle: () => this.flushPendingToolSyncIfIdle(),
        onComplianceSuccess: () => this.recordComplianceSuccess(),
        onComplianceFailure: (info) => {
          this.recordComplianceFailure(info);
        },
      },
      params,
    );
  }

  async summarizeCompactionBlock(params: PersonaCompactionBlockParams): Promise<string> {
    if ((this.hatoConfig.context.compaction_mode ?? HATO_CONFIG_DEFAULTS.context.compactionMode) === "reuse_conversation") {
      logWarn(
        "COMPACTION",
        'context.compaction_mode="reuse_conversation" is not supported under persona.loop="agy"; using curator slot',
      );
    }
    try {
      return await summarizeCompactionWithCurator(
        {
          modelRegistry: this.modelRegistry,
          proxyRouter: this.proxyRouter,
          hatoConfig: this.hatoConfig,
          repo: this.repo,
          getEffectiveTimezone: (uid) => this.getEffectiveTimezone(uid),
        },
        params,
      );
    } catch (err) {
      logWarn(
        "COMPACTION",
        `curator compaction unavailable under persona.loop="agy", preserving previous summary: ${summarizeError(err)}`,
      );
      return params.previousSummary;
    }
  }

  async dispose(): Promise<void> {
    await this.acpSession.close();
    await this.mcpServer.close();
    logInfo("PERSONA", "AgyPersonaRuntime disposed");
  }
}

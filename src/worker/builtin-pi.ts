import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Agent, type AgentMessage, } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { DEFAULT_SKILLS_DIR, resolveLlmRetryConfig, type HatoConfig } from "../config/app.js";
import { supportsCustomFetchOption, type ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository } from "../db/repo.js";
import type { WorkerMandate, WorkerResult } from "../dispatch/schema.js";
import type { McpClientPool } from "../mcp/pool.js";
import { selectWorkerSkills } from "../skills/loader.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import { aggregateAssistantTraceMetrics, formatLlmTelemetryLog } from "../stats/metrics.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import {
  resolveCachedReasoningFallback,
  streamSimpleWithReasoningFallback,
  type StreamAttemptDeltaEvent,
} from "../utils/llm-retry.js";
import { workerActivityHub } from "./activity-stream.js";
import type {
  ExecutionProgressCallback,
  ExecutionRunner,
  TicketExecutionHandle,
  WorkerAbortOutcome,
} from "./backend.js";
import {
  VM_UNRESTRICTED_PROMPT_SUFFIX,
  WORKER_SYSTEM_PROMPT,
  foldStaleWorkerToolOutputs,
  resolveBuiltinPiOutcome,
} from "./builtin-pi/guards.js";
import {
  abortAllProcessesDetailed,
  abortTicketProcesses,
  isProcessGroupAlive,
  signalChildProcessTree,
  summarizeAbortAllOutcome,
  summarizeAbortOutcomes,
  terminateChildProcess,
  type ActiveChildCleanupEntry,
  type ActiveGroupCleanupEntry,
  type BuiltinAbortAllResult,
  type ProcessCleanupOutcome,
  type ProcessCleanupState,
  type TerminateChildProcessOptions,
} from "./builtin-pi/process.js";
import { buildWorkerTools } from "./builtin-pi/tools.js";
import { snapshotWorkspaceFiles } from "./result-normalizer.js";
import type { AnyAgentTool } from "../contracts/agent-tool.js";

export {
  WORKER_SYSTEM_PROMPT,
  buildBuiltinPiArtifact,
  foldStaleWorkerToolOutputs,
  isProtectedEnvPath,
} from "./builtin-pi/guards.js";
export type { BuiltinAbortAllResult, ProcessCleanupOutcome } from "./builtin-pi/process.js";

interface BuiltinSessionState {
  agent: Agent;
  modelMeta: {
    provider: string;
    modelId: string;
    api: string;
  };
  activeCallStartPerf: number | null;
  activeCallFirstDeltaPerf: number | null;
  onAttemptDelta?: (event: StreamAttemptDeltaEvent) => void;
  onAttemptReset?: () => void;
  lookedBackTotal: number;
  lastActiveAt: number;
  pendingConfirmKey?: string;
  approvedConfirmKeys: Set<string>;
}

const SESSION_IDLE_TTL_MS = 30 * 60_000;

/**
 * Built-in `pi-agent-core` Worker running inside the host process with workspace-confined tools,
 * model snapshot locking, host-side `McpClientPool` integration, and explicit `ask_user`/`finish_task` states.
 */
export class BuiltinPiRunner implements ExecutionRunner {
  private readonly sessions = new Map<string, BuiltinSessionState>();
  private readonly activeAborts = new Set<string>();
  private readonly activeChildren = new Map<string, Set<ChildProcess>>();
  private readonly activeGroupCleanups = new Map<number, ActiveGroupCleanupEntry>();
  private readonly activeChildCleanups = new Map<ChildProcess, ActiveChildCleanupEntry>();

  constructor(
    private readonly deps: {
      getHatoConfig: () => HatoConfig;
      modelRegistry: ModelRegistry;
      proxyRouter: ScopedProxyRouter;
      repo: HatoRepository;
      mcpPool?: McpClientPool;
      liveTraceTracker?: LiveTraceTracker;
    },
  ) {}

  private pruneExpiredSessions(nowMs = Date.now()): void {
    for (const [id, session] of this.sessions.entries()) {
      if (nowMs - session.lastActiveAt > SESSION_IDLE_TTL_MS) {
        this.sessions.delete(id);
      }
    }
  }

  async execute(
    ticket: TicketExecutionHandle,
    mandate: WorkerMandate,
    callbacks?: ExecutionProgressCallback,
    options?: { extraUserReply?: string },
  ): Promise<WorkerResult> {
    this.pruneExpiredSessions();
    mkdirSync(mandate.workspace_dir, { recursive: true });

    const hatoConfig = this.deps.getHatoConfig();
    let resolved = this.deps.modelRegistry.resolveSlot("worker");
    if (mandate.model?.trim()) {
      try {
        resolved = {
          slot: "worker",
          ...this.deps.modelRegistry.resolveTarget(mandate.model.trim()),
        };
      } catch (err) {
        logWarn(
          "WORKER",
          `ticket=${ticket.ticketId} builtin-pi model override "${mandate.model}" unavailable (${summarizeError(err)}); falling back to worker slot "${resolved.target}"`,
        );
      }
    }
    const modelMeta = {
      provider: resolved.providerSlug,
      modelId: resolved.model.id,
      api: String(resolved.model.api),
    };

    const requestedThinking: ModelThinkingLevel =
      this.deps.modelRegistry.resolveThinkingLevelForModel(
        resolved.model,
        mandate.thinking_level,
        "worker",
      );
    const initialThinking: ModelThinkingLevel = resolveCachedReasoningFallback(
      resolved.model,
      requestedThinking,
    );

    // Lock the model snapshot onto the ticket row so mid-flight slot switches never break protocol.
    this.deps.repo.updateTicket(ticket.ticketId, {
      modelSnapshotJson: JSON.stringify({
        slot: "worker",
        target: resolved.target,
        api: modelMeta.api,
        thinkingLevel: requestedThinking,
      }),
    });

    const state: BuiltinSessionState = {
      agent: null as unknown as Agent,
      modelMeta,
      activeCallStartPerf: null,
      activeCallFirstDeltaPerf: null,
      lookedBackTotal: 0,
      lastActiveAt: Date.now(),
      approvedConfirmKeys: new Set<string>(
        callbacks?.approvedConfirmKey ? [callbacks.approvedConfirmKey] : [],
      ),
    };

    const systemPrompt =
      mandate.execution_mode === "vm_unrestricted"
        ? WORKER_SYSTEM_PROMPT + VM_UNRESTRICTED_PROMPT_SUFFIX
        : WORKER_SYSTEM_PROMPT;

    const agent = new Agent({
      initialState: {
        systemPrompt,
        model: resolved.model,
        thinkingLevel: initialThinking,
        tools: [],
        messages: [],
      },
      sessionId: ticket.ticketId,
      getApiKey: (provider) => this.deps.modelRegistry.resolveApiKeyForProvider(provider),
      streamFn: (model, context, options) => {
        const scopedFetch = this.deps.proxyRouter.createScopedFetch(`llm-calling.${model.provider}`);
        return streamSimpleWithReasoningFallback(
          (effectiveThinking) => {
            state.activeCallStartPerf = performance.now();
            state.activeCallFirstDeltaPerf = null;
            return this.deps.proxyRouter.runWithScope(`llm-calling.${model.provider}`, () =>
              Promise.resolve(
                this.deps.modelRegistry.models.streamSimple(
                  model,
                  {
                    ...context,
                    messages: foldStaleWorkerToolOutputs(context.messages),
                  },
                  {
                    ...options,
                    reasoning: effectiveThinking === "off" ? undefined : effectiveThinking,
                    ...(supportsCustomFetchOption(model.api) ? { fetch: scopedFetch } : {}),
                  },
                ),
              ),
            );
          },
          {
            policy: resolveLlmRetryConfig(this.deps.getHatoConfig()),
            signal: options?.signal,
            model,
            slot: "WORKER",
            requestedThinking,
            disableWhenOff: false,
            onFirstDelta: () => {
              if (state.activeCallFirstDeltaPerf === null) {
                state.activeCallFirstDeltaPerf = performance.now();
              }
            },
            onAttemptDelta: ({ event }) => {
              state.onAttemptDelta?.(event);
            },
            onAttemptReset: () => {
              state.activeCallFirstDeltaPerf = null;
              state.onAttemptReset?.();
            },
          },
        );
      },
    });

    state.agent = agent;
    this.sessions.set(ticket.ticketId, state);

    const workerSkills = selectWorkerSkills(
      hatoConfig.paths.skills_dir?.trim() || DEFAULT_SKILLS_DIR,
      mandate.skills,
    );
    const skillLines =
      workerSkills.length > 0
        ? `\n已授权 Worker Skills（可用 read_worker_skill 读取）：${workerSkills.map((s) => s.name).join(", ")}`
        : "";

    const promptText = [
      `工单编号：${ticket.ticketId}`,
      `任务抬头：${ticket.briefTitle}`,
      `上下文引用：context_id="${ticket.contextId}"`,
      `工作目录：${mandate.workspace_dir}`,
      skillLines,
      "请先调用 `read_task_context` 拉取任务上下文，完成工作后调用 `finish_task`。",
      options?.extraUserReply ? `[USER 补充回复]\n${options.extraUserReply}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    return this.runAgentTurn(ticket, mandate, state, promptText, callbacks);
  }

  async resume(
    ticket: TicketExecutionHandle,
    mandate: WorkerMandate,
    userReply: string,
    callbacks?: ExecutionProgressCallback,
  ): Promise<WorkerResult> {
    this.pruneExpiredSessions();
    const existing = this.sessions.get(ticket.ticketId);
    if (!existing) {
      return this.execute(ticket, mandate, callbacks, { extraUserReply: userReply });
    }

    if (existing.pendingConfirmKey) {
      existing.approvedConfirmKeys.add(existing.pendingConfirmKey);
      existing.pendingConfirmKey = undefined;
    }
    if (callbacks?.approvedConfirmKey) {
      existing.approvedConfirmKeys.add(callbacks.approvedConfirmKey);
    }
    existing.lastActiveAt = Date.now();

    return this.runAgentTurn(
      ticket,
      mandate,
      existing,
      `[USER 补充回复]\n${userReply}`,
      callbacks,
    );
  }

  private async runAgentTurn(
    ticket: TicketExecutionHandle,
    mandate: WorkerMandate,
    state: BuiltinSessionState,
    promptText: string,
    callbacks?: ExecutionProgressCallback,
  ): Promise<WorkerResult> {
    const hatoConfig = this.deps.getHatoConfig();
    const outcome: { result?: WorkerResult } = {};

    state.agent.state.tools = await this.buildWorkerTools({
      ticket,
      mandate,
      hatoConfig,
      state,
      onAskUser: (question) => {
        outcome.result = {
          ticket_id: ticket.ticketId,
          status: "needs_input",
          narration_hint: question,
          verbatim_blocks: [],
          artifacts: [],
          required_secrets: [],
          caveats: [],
          question,
        };
        state.agent.abort();
      },
      onRequestConfirm: (action, confirmKey) => {
        if (confirmKey) state.pendingConfirmKey = confirmKey;
        outcome.result = {
          ticket_id: ticket.ticketId,
          status: "awaiting_confirm",
          narration_hint: action,
          verbatim_blocks: [],
          artifacts: [],
          required_secrets: [],
          caveats: [],
          confirm_action: action,
          ...(confirmKey ? { confirm_key: confirmKey } : {}),
        };
        state.agent.abort();
      },
      onFinishTask: (res) => {
        outcome.result = res;
        state.agent.abort();
      },
    });

    const activityPersistDir = join(
      resolve(dirname(hatoConfig.paths.workspaces_dir), "worker-cli"),
      "activity",
    );
    const runEpoch = Date.now();
    let assistantTurnIdx = 0;

    workerActivityHub.upsert(
      ticket.ticketId,
      {
        kind: "lifecycle",
        state: "done",
        title: "已启动内置沙箱 Worker",
        text: `工作目录: ${mandate.workspace_dir}`,
      },
      { persistDir: activityPersistDir },
    );

    const liveTraceId = `live_worker_${ticket.ticketId}`;
    this.deps.liveTraceTracker?.start({
      id: liveTraceId,
      canonicalUserId: ticket.canonicalUserId,
      slot: "worker",
      provider: state.modelMeta.provider,
      modelId: state.modelMeta.modelId,
      api: state.modelMeta.api,
      userPreview: `[工单 ${ticket.ticketId}] ${ticket.briefTitle}`,
      startedAt: Date.now(),
      progressNote: "后台 Worker 执行中",
    });

    const syncLiveTrace = (progressNote?: string) => {
      if (!this.deps.liveTraceTracker) return;
      const agg = aggregateAssistantTraceMetrics(state.agent.state.messages);
      this.deps.liveTraceTracker.update(liveTraceId, {
        ...(progressNote !== undefined ? { progressNote } : {}),
        steps: agg.steps,
        toolCalls: agg.toolCalls,
      });
    };

    let msgStartPerf = performance.now();
    let msgFirstDeltaPerf: number | null = null;
    let liveAttemptHasText = false;

    state.onAttemptDelta = (event) => {
      if (event.type === "text_delta" && event.delta.length > 0) {
        liveAttemptHasText = true;
        workerActivityHub.upsert(
          ticket.ticketId,
          {
            stepKey: `pi_assistant_${runEpoch}_${assistantTurnIdx + 1}`,
            kind: "assistant",
            state: "running",
            title: "Worker 进展",
            appendText: event.delta,
          },
          { persistDir: activityPersistDir },
        );
      }
    };
    state.onAttemptReset = () => {
      if (!liveAttemptHasText) return;
      liveAttemptHasText = false;
      workerActivityHub.upsert(
        ticket.ticketId,
        {
          stepKey: `pi_assistant_${runEpoch}_${assistantTurnIdx + 1}`,
          kind: "assistant",
          state: "running",
          title: "Worker 进展",
          text: "",
        },
        { persistDir: activityPersistDir },
      );
    };

    const unsubscribe = state.agent.subscribe((ev) => {
      if (ev.type === "message_start" && ev.message.role === "assistant") {
        msgStartPerf = state.activeCallStartPerf ?? performance.now();
        msgFirstDeltaPerf = state.activeCallFirstDeltaPerf;
        assistantTurnIdx += 1;
        return;
      }

      if (ev.type === "message_update") {
        const sub = ev.assistantMessageEvent;
        if (
          (sub.type === "text_delta" || sub.type === "thinking_delta" || sub.type === "toolcall_delta") &&
          sub.delta.length > 0 &&
          msgFirstDeltaPerf === null
        ) {
          msgFirstDeltaPerf = performance.now();
        }
        if (!liveAttemptHasText && sub.type === "text_delta" && sub.delta.length > 0) {
          workerActivityHub.upsert(
            ticket.ticketId,
            {
              stepKey: `pi_assistant_${runEpoch}_${assistantTurnIdx}`,
              kind: "assistant",
              state: "running",
              title: "Worker 进展",
              appendText: sub.delta,
            },
            { persistDir: activityPersistDir },
          );
        }
        return;
      }

      if (ev.type === "tool_execution_start") {
        const anyEv = ev as { toolName: string; toolCallId?: string; args?: Record<string, unknown> };
        const isCmd = anyEv.toolName === "run_command";
        const cmdPreview =
          isCmd && typeof anyEv.args?.command === "string"
            ? anyEv.args.command.slice(0, 72)
            : undefined;
        const note = cmdPreview ? `正在执行: ${cmdPreview}` : `正在执行: ${ev.toolName}`;
        callbacks?.onProgress?.(note);
        syncLiveTrace(note);
        if (!isCmd) {
          const targetPath =
            typeof anyEv.args?.path === "string" ? anyEv.args.path : undefined;
          workerActivityHub.upsert(
            ticket.ticketId,
            {
              stepKey: anyEv.toolCallId ? `pi_tool_${anyEv.toolCallId}` : undefined,
              kind: "tool",
              state: "running",
              title: targetPath ? `${ev.toolName} · ${targetPath}` : `调用工具 · ${ev.toolName}`,
            },
            { persistDir: activityPersistDir },
          );
        }
        return;
      }

      if (ev.type === "tool_execution_end") {
        const anyEv = ev as {
          toolName: string;
          toolCallId?: string;
          isError?: boolean;
          result?: { content?: Array<{ type?: string; text?: string }> };
        };
        if (anyEv.toolName !== "run_command" && anyEv.toolCallId) {
          const outPreview = anyEv.result?.content
            ?.map((c) => (typeof c?.text === "string" ? c.text : ""))
            .filter(Boolean)
            .join("\n");
          workerActivityHub.upsert(
            ticket.ticketId,
            {
              stepKey: `pi_tool_${anyEv.toolCallId}`,
              kind: "tool",
              state: anyEv.isError ? "error" : "done",
              ...(outPreview && anyEv.toolName !== "read_task_context"
                ? { output: outPreview.slice(0, 2000) }
                : {}),
            },
            { persistDir: activityPersistDir },
          );
        }
        syncLiveTrace();
        return;
      }

      if (ev.type === "message_end" && ev.message.role === "assistant") {
        workerActivityHub.upsert(
          ticket.ticketId,
          {
            stepKey: `pi_assistant_${runEpoch}_${assistantTurnIdx}`,
            kind: "assistant",
            state: "done",
          },
          { persistDir: activityPersistDir },
        );
        const msg = ev.message;
        if (msg.stopReason === "aborted" && outcome.result) {
          state.activeCallStartPerf = null;
          state.activeCallFirstDeltaPerf = null;
          msgFirstDeltaPerf = null;
          liveAttemptHasText = false;
          return;
        }
        const nowPerf = performance.now();
        const callStart = state.activeCallStartPerf ?? msgStartPerf;
        const firstDelta = state.activeCallFirstDeltaPerf ?? msgFirstDeltaPerf;
        const callTotalMs = Math.max(1, Math.round(nowPerf - callStart));
        const callTtftMs =
          firstDelta !== null ? Math.max(0, Math.round(firstDelta - callStart)) : callTotalMs;
        const callDecodeMs =
          firstDelta !== null ? Math.max(1, nowPerf - firstDelta) : undefined;
        state.activeCallStartPerf = null;
        state.activeCallFirstDeltaPerf = null;
        msgFirstDeltaPerf = null;
        liveAttemptHasText = false;

        const msgTools = msg.content
          .filter((b): b is Extract<AssistantMessage["content"][number], { type: "toolCall" }> => b.type === "toolCall")
          .map((b) => b.name);

        console.log(
          formatLlmTelemetryLog({
            slot: "worker",
            provider: msg.provider,
            modelId: msg.model,
            responseModel: msg.responseModel,
            responseId: msg.responseId,
            api: String(msg.api),
            stopReason: msg.stopReason,
            rawStopReason: msg.rawStopReason,
            errorMessage: msg.errorMessage,
            thinkingLevel: msg.providerThinkingLevel ?? msg.thinkingLevel,
            inputTokens: msg.usage.input,
            outputTokens: msg.usage.output,
            reasoningTokens: msg.usage.reasoning,
            cacheReadTokens: msg.usage.cacheRead,
            cacheWriteTokens: msg.usage.cacheWrite,
            cacheWrite1hTokens: msg.usage.cacheWrite1h,
            costTotal: msg.usage.cost.total,
            ttftMs: callTtftMs,
            decodeMs: callDecodeMs,
            latencyMs: callTotalMs,
            toolCalls: msgTools,
            timeZone: hatoConfig.owner.timezone,
          }),
        );
        syncLiveTrace();
      }
    });

    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      state.agent.abort();
    }, mandate.timeout_ms);
    timeoutTimer.unref();

    const beforeFilesSnapshot =
      mandate.workspace_mode === "isolated"
        ? snapshotWorkspaceFiles(mandate.workspace_dir)
        : undefined;

    let promptError: unknown = null;
    try {
      await state.agent.prompt(promptText);
    } catch (err) {
      promptError = err;
    } finally {
      clearTimeout(timeoutTimer);
      unsubscribe();
      state.activeCallStartPerf = null;
      state.activeCallFirstDeltaPerf = null;
      state.onAttemptDelta = undefined;
      state.onAttemptReset = undefined;
      state.lastActiveAt = Date.now();
      this.deps.liveTraceTracker?.finish(liveTraceId);
    }

    const finalRes = this.finalizeOutcome(
      ticket.ticketId,
      outcome.result,
      state.agent.state.messages,
      {
        workspaceDir: mandate.workspace_dir,
        workspaceMode: mandate.workspace_mode,
        beforeFilesSnapshot,
        timedOut,
        promptError,
        agentErrorMessage: state.agent.state.errorMessage,
        modelMeta: state.modelMeta,
      },
    );

    workerActivityHub.upsert(
      ticket.ticketId,
      {
        kind: "lifecycle",
        state: finalRes.status === "failed" ? "error" : "done",
        title:
          finalRes.status === "done"
            ? "Worker 执行完成"
            : finalRes.status === "needs_input"
              ? "等待补充信息"
              : finalRes.status === "awaiting_confirm"
                ? "等待高危操作确认"
                : "Worker 执行失败",
        ...(finalRes.narration_hint ? { text: finalRes.narration_hint } : {}),
      },
      { persistDir: activityPersistDir, flushImmediate: true },
    );

    return finalRes;
  }

  private signalChildProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
    signalChildProcessTree(child, signal);
  }

  private isProcessGroupAlive(pgid: number): boolean {
    return isProcessGroupAlive(pgid);
  }

  private getProcessCleanupState(): ProcessCleanupState {
    return {
      activeChildren: this.activeChildren,
      activeGroupCleanups: this.activeGroupCleanups,
      activeChildCleanups: this.activeChildCleanups,
      signalChildProcessTree: (child, signal) => this.signalChildProcessTree(child, signal),
      isProcessGroupAlive: (pgid) => this.isProcessGroupAlive(pgid),
    };
  }

  private terminateChildProcess(
    child: ChildProcess,
    options?: TerminateChildProcessOptions,
  ): { cleanup: () => void; done: Promise<ProcessCleanupOutcome> } {
    return terminateChildProcess(this.getProcessCleanupState(), child, options);
  }

  async abortDetailed(ticketId: string): Promise<ProcessCleanupOutcome[]> {
    this.activeAborts.add(ticketId);
    const session = this.sessions.get(ticketId);
    session?.agent.abort();
    return abortTicketProcesses(this.getProcessCleanupState(), ticketId);
  }

  async abort(ticketId: string): Promise<WorkerAbortOutcome> {
    const outcomes = await this.abortDetailed(ticketId);
    return summarizeAbortOutcomes(outcomes);
  }

  async abortAllDetailed(): Promise<BuiltinAbortAllResult> {
    const res = await this.abortAllDetailedInternal();
    return {
      confirmedCount: res.confirmedCount,
      unconfirmedPgs: res.unconfirmedPgs,
      unconfirmedPids: res.unconfirmedPids,
    };
  }

  private async abortAllDetailedInternal(): Promise<
    BuiltinAbortAllResult & { unconfirmedCount: number }
  > {
    return abortAllProcessesDetailed(
      this.getProcessCleanupState(),
      this.sessions.keys(),
      (id) => this.abortDetailed(id),
    );
  }

  async abortAll(): Promise<WorkerAbortOutcome> {
    const res = await this.abortAllDetailedInternal();
    return summarizeAbortAllOutcome(res);
  }

  private finalizeOutcome(
    ticketId: string,
    explicitResult: WorkerResult | undefined,
    messages: readonly AgentMessage[],
    context?: {
      workspaceDir: string;
      workspaceMode: WorkerMandate["workspace_mode"];
      beforeFilesSnapshot?: ReadonlySet<string>;
      timedOut?: boolean;
      promptError?: unknown;
      agentErrorMessage?: string;
      modelMeta?: { provider: string; modelId: string; api: string };
    },
  ): WorkerResult {
    const { result, shouldDeleteSession } = resolveBuiltinPiOutcome({
      ticketId,
      explicitResult,
      messages,
      abortedByUser: this.activeAborts.delete(ticketId),
      context,
    });
    if (shouldDeleteSession) {
      this.sessions.delete(ticketId);
    }
    return result;
  }

  private async buildWorkerTools(params: {
    ticket: TicketExecutionHandle;
    mandate: WorkerMandate;
    hatoConfig: HatoConfig;
    state: BuiltinSessionState;
    onAskUser: (question: string) => void;
    onRequestConfirm: (action: string, confirmKey?: string) => void;
    onFinishTask: (result: WorkerResult) => void;
  }): Promise<AnyAgentTool[]> {
    return buildWorkerTools({
      ...params,
      deps: {
        repo: this.deps.repo,
        modelRegistry: this.deps.modelRegistry,
        proxyRouter: this.deps.proxyRouter,
        mcpPool: this.deps.mcpPool,
        activeChildren: this.activeChildren,
        terminateChildProcess: (child, options) => this.terminateChildProcess(child, options),
      },
    });
  }
}

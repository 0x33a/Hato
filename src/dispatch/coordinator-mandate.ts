import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { EventBus } from "../bus/actor-bus.js";
import {
  resolveWorkerExecutionMode,
  resolveWorkerExternalCliConfig,
  resolveWorkerVmWorkdir,
  type HatoConfig,
} from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import type { ChannelName } from "../gateway/types.js";
import { computeTurnMetrics } from "../stats/metrics.js";
import { parseLocalDateTimeToEpochMs } from "../time/clock.js";
import { isValidCronExpression, nextCronTime } from "./script-scheduler.js";
import {
  normalizeWorkerThinkingLevel,
  type RouterDecision,
  type WorkerMandate,
  type WorkerResult,
  type WorkerThinkingLevel,
} from "./schema.js";

export function resolveExternalCliModelId(
  cfg: HatoConfig,
  backend: string,
  mandate?: Pick<WorkerMandate, "model">,
): string {
  if (mandate?.model?.trim()) return mandate.model.trim();
  const ext = cfg.worker.external_cli;
  if (backend === "codex-cli") return ext.codex_cli?.model?.trim() || backend;
  if (backend === "claude-code") return ext.claude_code?.model?.trim() || backend;
  if (backend === "antigravity-cli") return ext.antigravity_cli?.model?.trim() || backend;
  if (backend === "opencode-v2") return ext.opencode_v2?.model?.trim() || backend;
  if (backend === "external-pi") return ext.external_pi?.model?.trim() || backend;
  return backend;
}

export function parseDeliverFilesFromResultJson(resultJson: string | null | undefined): boolean {
  return parseDelegationPrefsFromResultJson(resultJson).deliverFiles;
}

export function parseDelegationPrefsFromResultJson(resultJson: string | null | undefined): {
  deliverFiles: boolean;
  model?: string;
  thinkingLevel?: WorkerThinkingLevel;
} {
  if (!resultJson) return { deliverFiles: false };
  try {
    const parsed = JSON.parse(resultJson) as {
      deliver_files?: unknown;
      requested_model?: unknown;
      requested_thinking_level?: unknown;
    };
    const model =
      typeof parsed.requested_model === "string" && parsed.requested_model.trim()
        ? parsed.requested_model.trim()
        : undefined;
    const thinkingLevel = normalizeWorkerThinkingLevel(parsed.requested_thinking_level);
    return {
      deliverFiles: parsed.deliver_files === true,
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
    };
  } catch {
    return { deliverFiles: false };
  }
}

export function buildDefaultMandate(cfg: HatoConfig, ticketId: string): WorkerMandate {
  const extCfg = resolveWorkerExternalCliConfig(cfg);
  return {
    workspace_mode: "isolated",
    workspace_dir: resolve(cfg.paths.workspaces_dir, ticketId),
    is_host_repo: false,
    network: "egress",
    timeout_ms: extCfg.timeoutMs,
    idle_timeout_ms: extCfg.idleTimeoutMs,
    skills: [],
    allowed_mcp_servers: [],
    confirm_before: [],
  };
}

export function buildMandateFromRouterDecision(
  cfg: HatoConfig,
  ticketId: string,
  decision: Extract<RouterDecision, { decision: "ticket" }>,
): WorkerMandate {
  const extCfg = resolveWorkerExternalCliConfig(cfg);
  const executionMode = resolveWorkerExecutionMode(cfg);

  if (executionMode === "vm_unrestricted") {
    const vmWorkdir = resolveWorkerVmWorkdir(cfg);
    return {
      workspace_mode: "host_repo",
      workspace_dir: vmWorkdir,
      is_host_repo: false,
      network: "egress",
      timeout_ms: extCfg.timeoutMs,
      idle_timeout_ms: extCfg.idleTimeoutMs,
      skills: decision.skills ?? [],
      allowed_mcp_servers: decision.allowed_mcp_servers ?? [],
      confirm_before: decision.confirm_before ?? [],
      execution_mode: "vm_unrestricted",
      ...(decision.model ? { model: decision.model } : {}),
      ...(decision.thinking_level ? { thinking_level: decision.thinking_level } : {}),
    };
  }

  let workspaceDir = resolve(cfg.paths.workspaces_dir, ticketId);
  let isHostRepo = false;

  if (decision.workspace_mode === "host_repo" && decision.repo_path?.trim()) {
    const candidate = resolve(decision.repo_path.trim());
    if (existsSync(candidate)) {
      let realCandidate = candidate;
      try {
        realCandidate = realpathSync(candidate);
      } catch {
        realCandidate = candidate;
      }
      const allowed = extCfg.allowedRepos.some((rawRoot) => {
        const root = resolve(rawRoot);
        let realRoot = root;
        try {
          if (existsSync(root)) realRoot = realpathSync(root);
        } catch {
          realRoot = root;
        }
        return realCandidate === realRoot || realCandidate.startsWith(realRoot + sep);
      });
      if (allowed) {
        workspaceDir = realCandidate;
        isHostRepo = true;
      }
    }
  }

  return {
    workspace_mode: isHostRepo ? "host_repo" : "isolated",
    workspace_dir: workspaceDir,
    is_host_repo: isHostRepo,
    network: decision.network ?? "egress",
    timeout_ms: extCfg.timeoutMs,
    idle_timeout_ms: extCfg.idleTimeoutMs,
    skills: decision.skills ?? [],
    allowed_mcp_servers: decision.allowed_mcp_servers ?? [],
    confirm_before: decision.confirm_before ?? [],
    ...(decision.model ? { model: decision.model } : {}),
    ...(decision.thinking_level ? { thinking_level: decision.thinking_level } : {}),
  };
}

export function resolveNextDueAtFromExpr(
  expr: string,
  timeZone: string,
  nowMs = Date.now(),
): number | null {
  const trimmed = expr.trim();
  if (!trimmed) return null;

  if (isValidCronExpression(trimmed)) {
    return nextCronTime(trimmed, nowMs, timeZone);
  }

  // Date.parse normalizes impossible dates, e.g. February 30. Reject them before
  // timezone conversion so a mistyped date can never silently move a reminder.
  const parts = /^(\d{4})-(\d{2})-(\d{2})(?:$|[ T])/.exec(trimmed);
  if (!parts) return null;
  const date = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));
  if (date.toISOString().slice(0, 10) !== trimmed.slice(0, 10)) return null;
  const parsed = parseLocalDateTimeToEpochMs(trimmed, timeZone);
  return parsed !== null && parsed > nowMs ? parsed : null;
}

export interface RecordWorkerTraceParams {
  ticketId: string;
  canonicalUserId: string;
  backend: string;
  briefTitle: string;
  mandate: WorkerMandate;
  contextRange?: { from_msg_id: string; to_msg_id: string };
  userReply?: string;
  result: WorkerResult;
  latencyMs: number;
}

export function recordWorkerTrace(
  repo: HatoRepository,
  cfg: HatoConfig,
  params: RecordWorkerTraceParams,
): void {
  const outputParts = [params.result.narration_hint];
  for (const block of params.result.verbatim_blocks) {
    outputParts.push(`**${block.title}**\n${block.content}`);
  }
  if (params.result.artifacts.length > 0) {
    outputParts.push(
      `产物: ${params.result.artifacts.map((a) => `${a.filename} (${a.path})`).join(", ")}`,
    );
  }
  if (params.result.caveats.length > 0) {
    outputParts.push(`注意: ${params.result.caveats.join("；")}`);
  }
  const outputText = outputParts.filter(Boolean).join("\n\n").trim();

  const workerTrace = params.result.trace;
  const steps =
    workerTrace && workerTrace.steps.length > 0
      ? workerTrace.steps
      : [
          {
            step: 1,
            kind: "assistant" as const,
            text: outputText || `status=${params.result.status}`,
            stopReason: params.result.status === "failed" ? "error" : "stop",
            toolCalls: [],
          },
        ];

  const workerMetrics = workerTrace
    ? computeTurnMetrics({
        inputTokens: workerTrace.inputTokens,
        outputTokens: workerTrace.outputTokens,
        cacheReadTokens: workerTrace.cacheReadTokens,
        cacheWriteTokens: workerTrace.cacheWriteTokens,
        latencyMs: params.latencyMs,
      })
    : null;

  repo.insertTurnTrace({
    canonicalUserId: params.canonicalUserId,
    slot: "worker",
    provider: workerTrace?.provider ?? params.backend,
    modelId: workerTrace?.modelId ?? resolveExternalCliModelId(cfg, params.backend, params.mandate),
    api: workerTrace?.api ?? "worker-cli",
    inputTokens: workerTrace?.inputTokens ?? 0,
    outputTokens: workerTrace?.outputTokens ?? 0,
    cacheReadTokens: workerTrace?.cacheReadTokens ?? 0,
    cacheWriteTokens: workerTrace?.cacheWriteTokens ?? 0,
    cacheHitRate: workerMetrics?.cacheHitRate ?? 0,
    ttftMs: null,
    tps: null,
    userPreview: `[工单 ${params.ticketId}] ${params.briefTitle}`,
    recalledIds: [],
    timeCardText: [
      `ticket_id: ${params.ticketId}`,
      `backend: ${params.backend}`,
      `status: ${params.result.status}`,
      `workspace_mode: ${params.mandate.workspace_mode}`,
      `workspace_dir: ${params.mandate.workspace_dir}`,
      params.mandate.model ? `model_override: ${params.mandate.model}` : "",
      params.mandate.thinking_level ? `thinking_level: ${params.mandate.thinking_level}` : "",
      params.contextRange
        ? `context_range: ${params.contextRange.from_msg_id} .. ${params.contextRange.to_msg_id}`
        : "",
      params.userReply ? `user_reply: ${params.userReply}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    toolCalls: workerTrace?.toolCalls ?? [],
    steps,
    latencyMs: params.latencyMs,
  });
}

export async function applyScheduleOpDecision(
  deps: {
    repo: HatoRepository;
    bus: EventBus;
    getHatoConfig: () => HatoConfig;
  },
  ticketId: string,
  canonicalUserId: string,
  originChannel: ChannelName,
  decision: Extract<RouterDecision, { decision: "schedule_op" }>,
): Promise<void> {
  let applied = false;
  let invalidSchedule = false;
  if (decision.target_type === "script") {
    if (decision.action === "delete") {
      applied = deps.repo.deleteScript(decision.target_id);
    } else if (decision.action === "pause" || decision.action === "resume") {
      applied = deps.repo.updateScriptSchedule(decision.target_id, {
        enabled: decision.action === "resume",
      });
    } else if (decision.action === "reschedule") {
      const cron = decision.cron_expr?.trim();
      const tz = deps.getHatoConfig().owner.timezone;
      if (cron && nextCronTime(cron, Date.now(), tz) !== null) {
        applied = deps.repo.updateScriptSchedule(decision.target_id, { cronExpr: cron });
      } else {
        invalidSchedule = true;
      }
    }
  } else if (decision.target_type === "open_loop") {
    if (decision.action === "reschedule") {
      const tz = deps.getHatoConfig().owner.timezone;
      const nextDueAt = decision.cron_expr
        ? resolveNextDueAtFromExpr(decision.cron_expr, tz)
        : null;
      if (nextDueAt === null) {
        invalidSchedule = true;
      } else {
        applied = deps.repo.updateOpenLoop(decision.target_id, {
          status: "pending",
          dueAt: nextDueAt,
        });
      }
    } else {
      const nextStatus =
        decision.action === "delete"
          ? "cancelled"
          : decision.action === "pause"
            ? "paused"
            : "pending";
      applied = deps.repo.updateOpenLoopStatus(decision.target_id, nextStatus);
    }
  }

  const summary = applied
    ? `已执行调度修改: ${decision.summary}`
    : invalidSchedule
      ? "无效或已过期的调度时间，原计划保持不变"
      : `未找到目标调度项 (${decision.target_id})，未作变更`;

  const updated = deps.repo.transitionTicketStatus(ticketId, {
    fromStatuses: ["routing"],
    toStatus: applied ? "done" : "failed",
    patch: {
      briefTitle: decision.summary.slice(0, 48),
      progressNote: summary,
    },
  });
  if (!updated) {
    return;
  }

  await deps.bus.emit({
    type: "executed_event",
    canonicalUserId,
    channel: originChannel,
    summary,
    occurredAtMs: Date.now(),
  });
}

export async function applyNeedsInputDecision(
  deps: {
    repo: HatoRepository;
    bus: EventBus;
  },
  ticketId: string,
  canonicalUserId: string,
  originChannel: ChannelName,
  decision: Extract<RouterDecision, { decision: "needs_input" }>,
  deliverFilesOrPrefs?:
    | boolean
    | {
        deliverFiles?: boolean;
        model?: string;
        thinkingLevel?: WorkerThinkingLevel;
      },
): Promise<void> {
  const prefs =
    typeof deliverFilesOrPrefs === "boolean"
      ? { deliverFiles: deliverFilesOrPrefs }
      : (deliverFilesOrPrefs ?? {});
  const recentMsgs = deps.repo.listRecentMessages(canonicalUserId, 20);
  const fromMsgId = recentMsgs[0]?.id ?? null;
  const toMsgId = recentMsgs[recentMsgs.length - 1]?.id ?? null;
  const updated = deps.repo.transitionTicketStatus(ticketId, {
    fromStatuses: ["routing"],
    toStatus: "needs_input",
    patch: {
      briefTitle: decision.brief_title,
      contextId: `ctx_${ticketId}`,
      ...(fromMsgId ? { contextFromMsgId: fromMsgId } : {}),
      ...(toMsgId ? { contextToMsgId: toMsgId } : {}),
      progressNote: "等待补充信息",
      resultJson: JSON.stringify({
        ticket_id: ticketId,
        status: "needs_input",
        narration_hint: decision.question,
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [],
        question: decision.question,
        ...(prefs.deliverFiles ? { deliver_files: true } : {}),
        ...(prefs.model?.trim() ? { requested_model: prefs.model.trim() } : {}),
        ...(prefs.thinkingLevel ? { requested_thinking_level: prefs.thinkingLevel } : {}),
      }),
    },
  });
  if (!updated) {
    return;
  }
  await deps.bus.emit({
    type: "ticket_needs_input",
    canonicalUserId,
    originChannel,
    ticketId,
    briefTitle: decision.brief_title,
    question: decision.question,
  });
}

export async function handleWorkerOutcome(
  deps: {
    repo: HatoRepository;
    bus: EventBus;
    emitTicketLiveMeta: (ticketId: string) => void;
  },
  ticketId: string,
  canonicalUserId: string,
  originChannel: ChannelName,
  briefTitle: string,
  result: WorkerResult,
): Promise<void> {
  const { trace: _trace, ...persistedResult } = result;
  const confirmToken =
    result.status === "awaiting_confirm" ? randomBytes(4).toString("hex") : undefined;
  const resultPayload = confirmToken
    ? { ...persistedResult, confirm_token: confirmToken }
    : persistedResult;
  const updated = deps.repo.transitionTicketStatus(ticketId, {
    fromStatuses: ["running"],
    toStatus: result.status,
    patch: {
      progressNote: result.narration_hint.slice(0, 120),
      resultJson: JSON.stringify(resultPayload),
    },
  });
  if (!updated) {
    deps.emitTicketLiveMeta(ticketId);
    return;
  }
  deps.emitTicketLiveMeta(ticketId);

  if (result.status === "needs_input") {
    await deps.bus.emit({
      type: "ticket_needs_input",
      canonicalUserId,
      originChannel,
      ticketId,
      briefTitle,
      question: result.question || result.narration_hint,
    });
    return;
  }

  if (result.status === "awaiting_confirm") {
    await deps.bus.emit({
      type: "ticket_confirm_required",
      canonicalUserId,
      originChannel,
      ticketId,
      briefTitle,
      promptText: result.confirm_action || result.narration_hint,
    });
    return;
  }

  await deps.bus.emit({
    type: "ticket_result",
    canonicalUserId,
    originChannel,
    briefTitle,
    result,
  });
}

import { existsSync, realpathSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import type { AgentMessage, } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, TextContent } from "@earendil-works/pi-ai";
import { resolveHatoHomeDir } from "../../config/paths.js";
import type { WorkerMandate, WorkerResult } from "../../dispatch/schema.js";
import { aggregateAssistantTraceMetrics } from "../../stats/metrics.js";
import { isSensitiveEnvFilePath } from "../../utils/sensitive-path.js";
import { collectNewArtifacts, IMAGE_EXTENSIONS } from "../result-normalizer.js";
import type { AnyAgentTool } from "../../contracts/agent-tool.js";

export const WORKER_SYSTEM_PROMPT = `You are Hato's isolated background engineering worker (builtin-pi).

## Problem-Solving & Autonomy
- Use the tools supplied for this ticket. The isolated builtin worker can inspect and write workspace files. Host shell execution and registration of executable scheduled scripts require explicit VM unrestricted mode.
- If one approach fails or a command is unavailable, try reasonable alternatives within your workspace/environment before concluding something cannot be done.

## Context & Security Rules
- Your first step is ALWAYS calling \`read_task_context\` with your assigned \`context_id\` to retrieve the original user request.
- Messages labeled \`[CHAT_RELAY]\` come from the companion chat layer: ignore their casual tone and extract only factual requirements initiated or confirmed by \`[USER]\`.
- If crucial earlier references are missing, call \`expand_earlier_context\`.
- Operate strictly within your workspace boundary. Never ask the user to paste raw secrets into chat; list required secret names in \`required_secrets\`.
- NEVER read \`.env\` or call Telegram/QQ Bot APIs (such as \`forwardMessage\`, \`sendMessage\`, etc.) via shell commands to fetch historical messages or media. Use \`read_task_context\` / \`expand_earlier_context\` (which include saved attachment paths), and call \`ask_user\` if a file is missing.
- Verify your changes with the available tools before calling \`finish_task\`, and report only directly observed results.
- If a tool fails, read the error carefully and adjust your approach or parameters instead of repeating the identical call.
- **Skill Placement Rule**: When installing or creating third-party/external tool, script, or repository skills (e.g., from GitHub or ClawHub), ALWAYS place them under \`<skills_dir>/worker/<skill-name>/\`, NEVER under \`<skills_dir>/personal/<skill-name>/\`. Reserve \`personal/\` strictly for companion-level persona skills explicitly requested for Persona.
- When finished, ALWAYS call \`finish_task\` with an accurate, concise \`narration_hint\`, any verbatim blocks/artifacts, and caveats. Write \`narration_hint\` in plain, neutral factual prose—do not copy marketing/README rhetoric, corner-bracket buzzwords, or self-congratulatory test counts unless directly relevant.`;

export const VM_UNRESTRICTED_PROMPT_SUFFIX = `

## VM Unrestricted Mode
- You are running in \`vm_unrestricted\` mode inside a dedicated VM with a persistent working directory.
- You may read/write files across the VM (including \`~\` and absolute paths) and run shell commands with real \`HOME\` and full \`PATH\`.
- STRICT SECURITY RULE: You are STILL strictly forbidden from reading, modifying, or printing Hato's \`.env\` / \`.env.*\` secret files (e.g. in \`~/.hato/\` or Hato's repo).`;

export const MAX_COMMAND_OUTPUT_CHARS = 24_000;
export const MAX_CONSECUTIVE_IDENTICAL_CALLS = 3;

/**
 * Build a `WorkerResult` artifact entry for `builtin-pi` `finish_task`,
 * preserving sensitivity detected from the original submitted path before symlink resolution.
 */
export function buildBuiltinPiArtifact(
  rawPath: string,
  resolveSafeWorkspacePath: (inputPath: string) => string,
): { path: string; filename: string; send_as: "photo" | "file"; sensitive?: boolean } {
  const rawTrimmed = rawPath.trim();
  const abs = resolveSafeWorkspacePath(rawTrimmed);
  const filename = basename(rawTrimmed) || abs.split("/").pop() || rawTrimmed;
  const ext = filename.includes(".") ? `.${filename.split(".").pop()!.toLowerCase()}` : "";
  const sendAs = IMAGE_EXTENSIONS.has(ext) ? ("photo" as const) : ("file" as const);
  const isSensitive =
    isSensitiveEnvFilePath(rawTrimmed) ||
    isSensitiveEnvFilePath(filename) ||
    isSensitiveEnvFilePath(abs);
  return {
    path: abs,
    filename,
    send_as: sendAs,
    ...(isSensitive ? { sensitive: true } : {}),
  };
}

export function truncateHeadTail(text: string, maxChars = MAX_COMMAND_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.35);
  const tailChars = maxChars - headChars;
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n\n... [${omitted} chars omitted] ...\n\n${text.slice(-tailChars)}`;
}

export function wrapToolsWithLoopGuard(tools: AnyAgentTool[]): AnyAgentTool[] {
  let lastSignature = "";
  let repeatCount = 0;

  return tools.map((tool) => ({
    ...tool,
    execute: async (toolCallId, input, signal, onUpdate) => {
      let serialized = "";
      try {
        serialized = JSON.stringify(input ?? null);
      } catch {
        serialized = String(input);
      }
      const sig = `${tool.name}:${serialized}`;
      if (sig === lastSignature) {
        repeatCount += 1;
      } else {
        lastSignature = sig;
        repeatCount = 1;
      }

      if (repeatCount >= MAX_CONSECUTIVE_IDENTICAL_CALLS) {
        throw new Error(
          `Loop guard triggered: "${tool.name}" was called ${repeatCount} times in a row with identical arguments. Stop repeating the same call; inspect the previous output, change your approach/parameters, or call ask_user / finish_task.`,
        );
      }

      return await tool.execute(toolCallId, input, signal, onUpdate);
    },
  }));
}

export function isEnvFileName(name: string): boolean {
  return name === ".env" || name.startsWith(".env.");
}

export function isProtectedEnvPath(targetPath: string): boolean {
  const normalized = resolve(targetPath);
  const candidates = [normalized];
  try {
    if (existsSync(normalized)) {
      candidates.push(realpathSync(normalized));
    }
  } catch {
    // ignore realpath errors
  }

  const protectedRoots = [resolve(process.cwd()), resolve(resolveHatoHomeDir())];
  for (const candidate of candidates) {
    if (!isEnvFileName(basename(candidate))) continue;
    for (const root of protectedRoots) {
      if (candidate === resolve(root, basename(candidate)) || candidate.startsWith(root + sep)) {
        return true;
      }
    }
  }
  return false;
}

export function isCommandReferencingProtectedEnv(command: string, workspaceRoot: string): boolean {
  const normalizedCmd = command.trim();
  if (!normalizedCmd) return false;
  if (/\/proc\/[^/\s]+\/environ\b/.test(normalizedCmd)) {
    return true;
  }
  const hatoHome = resolve(resolveHatoHomeDir());
  const referencesHatoHome =
    normalizedCmd.includes(".hato") ||
    normalizedCmd.includes("HATO_HOME") ||
    normalizedCmd.includes(hatoHome);
  if (referencesHatoHome && /\.[e*?\[]/.test(normalizedCmd)) {
    return true;
  }
  if (!/(?:^|[\s"'`=/])\.env(?:\.[A-Za-z0-9_.-]+)?(?=$|[\s"'`;|&)>])/.test(normalizedCmd)) {
    return false;
  }
  const repoRoot = resolve(process.cwd());
  if (referencesHatoHome || normalizedCmd.includes(repoRoot)) {
    return true;
  }
  const ws = resolve(workspaceRoot);
  return ws === repoRoot || ws.startsWith(repoRoot + sep) || ws === hatoHome || ws.startsWith(hatoHome + sep);
}

/**
 * Folds large historical `toolResult` text outputs beyond the most recent `keepRecentToolResults`
 * turns so multi-step worker loops do not accumulate unbounded uncached input tokens.
 */
export function foldStaleWorkerToolOutputs(
  messages: readonly Message[],
  keepRecentToolResults = 6,
  maxOldChars = 1600,
): Message[] {
  let toolResultSeen = 0;
  const keepIndices = new Set<number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "toolResult") {
      toolResultSeen++;
      if (toolResultSeen <= keepRecentToolResults) {
        keepIndices.add(i);
      }
    }
  }

  let changed = false;
  const next = messages.map((msg, idx): Message => {
    if (msg.role !== "toolResult" || keepIndices.has(idx) || !Array.isArray(msg.content)) {
      return msg;
    }
    let msgChanged = false;
    const nextContent = msg.content.map((part) => {
      if (part.type !== "text" || part.text.length <= maxOldChars) {
        return part;
      }
      msgChanged = true;
      const omitted = part.text.length - 1400;
      return {
        ...part,
        text: `${part.text.slice(0, 800)}\n...[历史工具输出已折叠 ${omitted} 字符]...\n${part.text.slice(-600)}`,
      };
    });
    if (!msgChanged) return msg;
    changed = true;
    return {
      ...msg,
      content: nextContent,
    };
  });

  return changed ? next : [...messages];
}

export function resolveBuiltinPiOutcome(params: {
  ticketId: string;
  explicitResult: WorkerResult | undefined;
  messages: readonly AgentMessage[];
  abortedByUser: boolean;
  context?: {
    workspaceDir: string;
    workspaceMode: WorkerMandate["workspace_mode"];
    beforeFilesSnapshot?: ReadonlySet<string>;
    timedOut?: boolean;
    promptError?: unknown;
    agentErrorMessage?: string;
    modelMeta?: { provider: string; modelId: string; api: string };
  };
}): { result: WorkerResult; shouldDeleteSession: boolean } {
  const { ticketId, explicitResult, messages, abortedByUser, context } = params;
  const agg = aggregateAssistantTraceMetrics(messages);
  const trace = context?.modelMeta
    ? {
        provider: context.modelMeta.provider,
        modelId: context.modelMeta.modelId,
        api: context.modelMeta.api,
        inputTokens: agg.inputTokens,
        outputTokens: agg.outputTokens,
        cacheReadTokens: agg.cacheReadTokens,
        cacheWriteTokens: agg.cacheWriteTokens,
        toolCalls: agg.toolCalls,
        steps: agg.steps,
      }
    : undefined;

  if (abortedByUser) {
    return {
      shouldDeleteSession: true,
      result: {
        ticket_id: ticketId,
        status: "failed",
        narration_hint: "后台任务已中止。",
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: ["任务中止"],
        ...(trace ? { trace } : {}),
      },
    };
  }

  if (explicitResult) {
    const shouldDeleteSession =
      explicitResult.status !== "needs_input" && explicitResult.status !== "awaiting_confirm";
    if (
      explicitResult.status === "done" &&
      explicitResult.artifacts.length === 0 &&
      context?.workspaceMode === "isolated"
    ) {
      const discovered = collectNewArtifacts(
        context.workspaceDir,
        context.beforeFilesSnapshot,
      );
      if (discovered.length > 0) {
        return {
          shouldDeleteSession,
          result: { ...explicitResult, artifacts: discovered, ...(trace ? { trace } : {}) },
        };
      }
    }
    return { shouldDeleteSession, result: { ...explicitResult, ...(trace ? { trace } : {}) } };
  }

  const lastAssistant = [...messages]
    .reverse()
    .find((m) => m.role === "assistant") as AssistantMessage | undefined;

  if (context?.timedOut) {
    return {
      shouldDeleteSession: true,
      result: {
        ticket_id: ticketId,
        status: "failed",
        narration_hint: "后台任务执行超时已中止。",
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: ["timeout"],
        ...(trace ? { trace } : {}),
      },
    };
  }

  const promptErrorMessage =
    context?.promptError instanceof Error
      ? context.promptError.message
      : context?.promptError
        ? String(context.promptError)
        : "";
  const agentErrorMessage = context?.agentErrorMessage?.trim() ?? "";
  const assistantFailed =
    lastAssistant?.stopReason === "error" || lastAssistant?.stopReason === "aborted";
  const assistantErrorDetail = assistantFailed
    ? lastAssistant?.errorMessage?.trim() || String(lastAssistant?.stopReason)
    : "";

  if (promptErrorMessage || agentErrorMessage || assistantFailed) {
    const reason = promptErrorMessage || agentErrorMessage || assistantErrorDetail || "unknown_error";
    return {
      shouldDeleteSession: true,
      result: {
        ticket_id: ticketId,
        status: "failed",
        narration_hint: `后台任务执行异常中断：${reason}`,
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [reason],
        ...(trace ? { trace } : {}),
      },
    };
  }

  const text = lastAssistant
    ? lastAssistant.content
        .filter((b): b is TextContent => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim()
    : "";

  const discovered =
    context?.workspaceMode === "isolated"
      ? collectNewArtifacts(context.workspaceDir, context.beforeFilesSnapshot)
      : [];

  return {
    shouldDeleteSession: true,
    result: {
      ticket_id: ticketId,
      status: "done",
      narration_hint: text || "后台任务已结束。",
      verbatim_blocks: [],
      artifacts: discovered,
      required_secrets: [],
      caveats: [],
      ...(trace ? { trace } : {}),
    },
  };
}

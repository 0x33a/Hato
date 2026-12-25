import type { ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { arr, num, obj, opt, oneOf, str } from "@earendil-works/pi-schema";
import { DEFAULT_SKILLS_DIR, type HatoConfig } from "../../config/app.js";
import type { ModelRegistry } from "../../config/models.js";
import type { ScopedProxyRouter } from "../../config/proxy.js";
import type { HatoRepository } from "../../db/repo.js";
import { expandEarlierContext, readTaskContext } from "../../dispatch/context-slice.js";
import type { WorkerMandate, WorkerResult } from "../../dispatch/schema.js";
import { nextCronTime } from "../../dispatch/script-scheduler.js";
import type { McpClientPool } from "../../mcp/pool.js";
import {
  generateOpenAiImage,
  resolveImageGenProvider,
  resolveProviderApiKey,
} from "../../media/image-gen.js";
import { readSkillContent } from "../../skills/loader.js";
import { resolveRealPathOrAncestor } from "../../utils/workspace-path.js";
import { workerActivityHub } from "../activity-stream.js";
import type { TicketExecutionHandle } from "../backend.js";
import {
  buildBuiltinPiArtifact,
  isCommandReferencingProtectedEnv,
  isProtectedEnvPath,
  truncateHeadTail,
  wrapToolsWithLoopGuard,
} from "./guards.js";
import {
  executeWorkerShellCommand,
  type ProcessCleanupOutcome,
  type TerminateChildProcessOptions,
} from "./process.js";

const ReadContextParams = obj({
  context_id: str({ description: "Assigned context_id for this ticket" }),
});

const ExpandContextParams = obj({
  context_id: str({ description: "Assigned context_id for this ticket" }),
  count: opt(str({ description: "Optional number of earlier messages (1-10)" })),
});

const ReadWorkerSkillParams = obj({
  name: str({ description: "Authorized worker skill name" }),
  reference_path: opt(str({ description: "Optional relative reference file inside that skill" })),
});

const FilePathParams = obj({
  path: str({ description: "Relative path inside the workspace" }),
});

const WriteFileParams = obj({
  path: str({ description: "Relative path inside the workspace" }),
  content: str({ description: "Full file content to write" }),
});

const RunCommandParams = obj({
  command: str({ description: "Shell command to run inside the workspace" }),
});

const ImageGenParams = obj({
  prompt: str({ description: "Detailed text prompt describing the image to generate" }),
  model: opt(str({ description: "Optional image model ID (e.g. gpt-image-2.5, gpt-image-2, gpt-image-1)" })),
  size: opt(str({ description: "Optional size like '1024x1024', '1536x1024', or '1024x1536'" })),
  quality: opt(str({ description: "Optional quality like 'standard', 'hd', 'medium', or 'high'" })),
  output_format: opt(
    oneOf(["png", "jpeg", "webp", "gif"], {
      description:
        "Optional output image format ('png', 'jpeg', 'webp', or 'gif'). Omit for provider default (usually png). Must explicitly pass 'gif' to generate an animated GIF on supported models.",
    }),
  ),
  frame_count: opt(
    num({
      description:
        "Optional animated GIF frame count (integer 2-16, used with output_format: 'gif'; omit to let upstream decide)",
    }),
  ),
  frame_duration_ms: opt(
    num({
      description:
        "Optional animated GIF frame duration in milliseconds (integer >= 20, used with output_format: 'gif'; omit to let upstream decide)",
    }),
  ),
  filename: opt(
    str({
      description:
        "Optional relative output filename inside workspace (defaults to generated_<ts>.png, or .gif/.webp/.jpg matching output format)",
    }),
  ),
  reference_image_paths: opt(arr(str({ description: "Optional local reference image path(s) from context for image editing/reference generation" }))),
  n: opt(num({ description: "Optional number of images (1-4), defaults to 1" })),
});

const AskUserParams = obj({
  question: str({ description: "Clear question for the user to answer before resuming" }),
});

const RequestConfirmParams = obj({
  action: str({ description: "Clear description of the high-risk action requiring explicit owner confirmation" }),
});

const RegisterScriptParams = obj({
  name: str({ description: "Short human-readable name for the scheduled script" }),
  script_path: str({ description: "Path to the executable/script file inside workspace" }),
  cron_expr: str({
    description:
      "Standard 5-field cron expression ('min hour dom month dow') evaluated in the owner's configured timezone (NOT UTC / OS timezone unless owner timezone is UTC), e.g. '0 9 * * *'",
  }),
  notify_channel: opt(oneOf(["tg", "qq", "app", "last_active"], { description: "Optional notification channel (defaults to owner proactive_channel)" })),
  required_secrets: opt(arr(str())),
});

const ManageScriptsParams = obj({
  action: oneOf(["list", "pause", "resume", "reschedule", "delete"], {
    description: "Action to perform on registered cron scripts",
  }),
  script_id: opt(str({ description: "Target script id (required for pause/resume/reschedule/delete)" })),
  cron_expr: opt(
    str({
      description:
        "New 5-field cron expression in the owner's configured timezone (required for reschedule)",
    }),
  ),
});

const FinishTaskParams = obj({
  status: oneOf(["done", "failed"]),
  narration_hint: str({ description: "Concise factual summary for the user" }),
  required_secrets: opt(arr(str())),
  caveats: opt(arr(str())),
  artifact_paths: opt(arr(str({ description: "Relative or workspace file paths produced" }))),
});

export interface WorkerToolSessionState {
  lookedBackTotal: number;
  approvedConfirmKeys: Set<string>;
}

export interface BuildWorkerToolsDeps {
  repo: HatoRepository;
  modelRegistry: ModelRegistry;
  proxyRouter: ScopedProxyRouter;
  mcpPool?: McpClientPool;
  activeChildren: Map<string, Set<ChildProcess>>;
  terminateChildProcess: (
    child: ChildProcess,
    options?: TerminateChildProcessOptions,
  ) => { cleanup: () => void; done: Promise<ProcessCleanupOutcome> };
}

export interface BuildWorkerToolsParams {
  deps: BuildWorkerToolsDeps;
  ticket: TicketExecutionHandle;
  mandate: WorkerMandate;
  hatoConfig: HatoConfig;
  state: WorkerToolSessionState;
  onAskUser: (question: string) => void;
  onRequestConfirm: (action: string, confirmKey?: string) => void;
  onFinishTask: (result: WorkerResult) => void;
}

export async function buildWorkerTools(params: BuildWorkerToolsParams): Promise<AgentTool<any>[]> {
  const { deps, ticket, mandate, hatoConfig, state } = params;
  const lookback = {
    maxStepCount: hatoConfig.context.lookback.max_step_count,
    maxTotalMessages: hatoConfig.context.lookback.max_total_messages,
    maxHours: hatoConfig.context.lookback.max_hours,
  };
  const isVmUnrestricted = mandate.execution_mode === "vm_unrestricted";
  mkdirSync(mandate.workspace_dir, { recursive: true });
  const workspaceRoot = realpathSync(mandate.workspace_dir);

  const resolveSafeWorkspacePath = (relPath: string): string => {
    const expanded =
      isVmUnrestricted && (relPath === "~" || relPath.startsWith("~/"))
        ? relPath === "~"
          ? homedir()
          : resolve(homedir(), relPath.slice(2))
        : relPath;
    const target = resolve(workspaceRoot, expanded);
    const realTarget = resolveRealPathOrAncestor(target);
    if (isProtectedEnvPath(target) || isProtectedEnvPath(realTarget)) {
      throw new Error(`安全策略禁止访问 Hato 的 .env 密钥文件: "${relPath}"`);
    }
    if (
      !isVmUnrestricted &&
      ((target !== workspaceRoot && !target.startsWith(workspaceRoot + sep)) ||
        (realTarget !== workspaceRoot && !realTarget.startsWith(workspaceRoot + sep)))
    ) {
      throw new Error(`路径越界: "${relPath}" 超出工单工作区边界`);
    }
    return realTarget;
  };

  const checkConfirmBeforeRule = (actionDesc: string): string | null => {
    if (mandate.confirm_before.length === 0) return null;
    const lowerDesc = actionDesc.toLowerCase();
    for (const rule of mandate.confirm_before) {
      const trimmed = rule.trim().toLowerCase();
      if (!trimmed || !lowerDesc.includes(trimmed)) continue;
      const confirmKey = `rule:${trimmed}`;
      if (!state.approvedConfirmKeys.has(confirmKey) && !state.approvedConfirmKeys.has(rule)) {
        return rule;
      }
    }
    return null;
  };

  const tools: AgentTool<any>[] = [
    {
      name: "read_task_context",
      label: "读取任务上下文",
      description: "Pull verbatim task context slice for your assigned context_id.",
      parameters: ReadContextParams,
      execute: async (_id, input) => {
        if (input.context_id !== ticket.contextId) {
          throw new Error(`无权读取非本工单上下文 ${input.context_id}`);
        }
        const slice = readTaskContext({
          repo: deps.repo,
          contextId: ticket.contextId,
          timezone: hatoConfig.owner.timezone,
          lookback,
        });
        return { content: [{ type: "text", text: slice.formattedText }], details: { ok: true } };
      },
    },
    {
      name: "expand_earlier_context",
      label: "回溯更早上下文",
      description: "Expand earlier messages prior to the initial slice within lookback bounds.",
      parameters: ExpandContextParams,
      execute: async (_id, input) => {
        if (input.context_id !== ticket.contextId) {
          throw new Error(`无权读取非本工单上下文 ${input.context_id}`);
        }
        const count = input.count ? Number(input.count) : undefined;
        const expanded = expandEarlierContext({
          repo: deps.repo,
          contextId: ticket.contextId,
          count: Number.isFinite(count) ? count : undefined,
          alreadyLookedBack: state.lookedBackTotal,
          timezone: hatoConfig.owner.timezone,
          lookback,
        });
        state.lookedBackTotal += expanded.messages.length;
        return {
          content: [{ type: "text", text: expanded.formattedText }],
          details: { ok: true },
        };
      },
    },
    {
      name: "read_file",
      label: "读取文件",
      description: "Read a text file inside the ticket workspace.",
      parameters: FilePathParams,
      execute: async (_id, input) => {
        const abs = resolveSafeWorkspacePath(input.path);
        if (!existsSync(abs)) {
          throw new Error(
            `File "${input.path}" does not exist in workspace. Check the path before retrying.`,
          );
        }
        const maxReadBytes = 128 * 1024;
        const fd = openSync(abs, "r");
        let rawText = "";
        try {
          const buf = Buffer.allocUnsafe(maxReadBytes);
          const bytesRead = readSync(fd, buf, 0, maxReadBytes, 0);
          rawText = buf.subarray(0, bytesRead).toString("utf8").slice(0, 32_000);
        } finally {
          closeSync(fd);
        }
        return {
          content: [{ type: "text", text: rawText }],
          details: { path: input.path },
        };
      },
    },
    {
      name: "write_file",
      label: "写入文件",
      description: "Write a file inside the ticket workspace.",
      parameters: WriteFileParams,
      execute: async (_id, input) => {
        const abs = resolveSafeWorkspacePath(input.path);
        const matchedRule = checkConfirmBeforeRule(`write_file ${input.path}`);
        if (matchedRule) {
          const confirmKey = `rule:${matchedRule.trim().toLowerCase()}`;
          params.onRequestConfirm(
            `写入文件 "${input.path}" 命中高危确认规则 (${matchedRule})`,
            confirmKey,
          );
          return {
            content: [{ type: "text", text: "已向主人发起高危操作确认请求，工单已挂起等待确认。" }],
            details: { awaiting_confirm: true },
          };
        }
        mkdirSync(resolve(abs, ".."), { recursive: true });
        writeFileSync(abs, input.content, "utf8");
        return {
          content: [{ type: "text", text: `已写入 ${input.path} (${input.content.length} 字符)` }],
          details: { path: abs },
        };
      },
    },
    {
      name: "run_command",
      label: "执行命令",
      description: "Execute a shell command in the VM working directory with real HOME and PATH.",
      parameters: RunCommandParams,
      execute: async (callId, input) => {
        if (isCommandReferencingProtectedEnv(input.command, workspaceRoot)) {
          throw new Error("安全策略禁止通过命令读取或修改 Hato 的 .env 密钥文件");
        }
        const matchedRule = checkConfirmBeforeRule(`run_command ${input.command}`);
        if (matchedRule) {
          const confirmKey = `rule:${matchedRule.trim().toLowerCase()}`;
          params.onRequestConfirm(
            `执行命令 "${input.command.slice(0, 120)}" 命中高危确认规则 (${matchedRule})`,
            confirmKey,
          );
          return {
            content: [{ type: "text", text: "已向主人发起高危操作确认请求，工单已挂起等待确认。" }],
            details: { awaiting_confirm: true },
          };
        }
        const proxyEnv =
          mandate.network === "none"
            ? {
                HTTP_PROXY: "http://127.0.0.1:0",
                HTTPS_PROXY: "http://127.0.0.1:0",
                ALL_PROXY: "socks5://127.0.0.1:0",
                NO_PROXY: "",
              }
            : mandate.network === "egress"
              ? deps.proxyRouter.getWorkerProxyEnv()
              : {};
        const activityPersistDir = join(
          resolve(dirname(params.hatoConfig.paths.workspaces_dir), "worker-cli"),
          "activity",
        );
        const stepKey = `pi_cmd_${callId || Date.now()}`;
        const cmdStartedAt = Date.now();
        const cmdTimeoutMs = isVmUnrestricted
          ? mandate.timeout_ms
          : Math.min(mandate.timeout_ms, 60_000);
        const maxBytes = 512 * 1024;

        workerActivityHub.upsert(
          params.ticket.ticketId,
          {
            stepKey,
            kind: "command",
            state: "running",
            title: "执行命令",
            command: input.command,
          },
          { persistDir: activityPersistDir },
        );

        const execOut = await executeWorkerShellCommand({
          ticketId: params.ticket.ticketId,
          command: input.command,
          cwd: workspaceRoot,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: isVmUnrestricted ? homedir() : workspaceRoot,
            ...proxyEnv,
          },
          timeoutMs: cmdTimeoutMs,
          maxBytes,
          stepKey,
          activityPersistDir,
          activeChildren: deps.activeChildren,
          terminateChildProcess: deps.terminateChildProcess,
        });

        const durationMs = Math.max(1, Date.now() - cmdStartedAt);
        const outText = execOut.stdout.trim();
        const errText = execOut.stderr.trim();
        const combined = [outText, errText ? `[stderr]\n${errText}` : ""]
          .filter(Boolean)
          .join("\n");

        if (execOut.code === 0 && !execOut.killedByTimeout && !execOut.spawnError) {
          workerActivityHub.upsert(
            params.ticket.ticketId,
            {
              stepKey,
              kind: "command",
              state: "done",
              exitCode: 0,
              durationMs,
              output: combined || "(无输出)",
            },
            { persistDir: activityPersistDir },
          );
          return {
            content: [
              {
                type: "text",
                text: combined ? truncateHeadTail(combined) : "(command completed with no output)",
              },
            ],
            details: { ok: true },
          };
        }

        workerActivityHub.upsert(
          params.ticket.ticketId,
          {
            stepKey,
            kind: "command",
            state: "error",
            exitCode: execOut.code,
            durationMs,
            output:
              combined ||
              execOut.spawnError ||
              (execOut.killedByTimeout ? "Command timed out." : `exit=${String(execOut.code)}`),
          },
          { persistDir: activityPersistDir },
        );

        const detail = [
          execOut.killedByTimeout
            ? "Command timed out."
            : `Command failed (exit=${execOut.code ?? "unknown"}).`,
          outText ? `[stdout]\n${truncateHeadTail(outText, 10_000)}` : "",
          errText ? `[stderr]\n${truncateHeadTail(errText, 12_000)}` : "",
          !outText && !errText && execOut.spawnError ? execOut.spawnError : "",
          "Inspect the error above and adjust the command or files before retrying.",
        ]
          .filter(Boolean)
          .join("\n");
        throw new Error(detail);
      },
    },
    {
      name: "image_gen",
      label: "生成图片",
      description:
        "Generate image(s) via OpenAI-compatible Images API into the workspace. Supports optional output_format ('png'|'jpeg'|'webp'|'gif') and GIF animation options (frame_count 2-16, frame_duration_ms >= 20; pass output_format: 'gif' explicitly for animated GIFs). Pass the generated relative path(s) to finish_task(artifact_paths) to deliver them.",
      parameters: ImageGenParams,
      execute: async (_id, input) => {
        const provider = resolveImageGenProvider(deps.modelRegistry);
        if (!provider) {
          return {
            content: [{ type: "text", text: "未找到可用的 OpenAI 兼容图片生成供应商配置。" }],
            details: { ok: false },
          };
        }
        const apiKey = resolveProviderApiKey(provider);
        const result = await generateOpenAiImage({
          prompt: input.prompt,
          model: input.model,
          size: input.size,
          quality: input.quality,
          outputFormat: input.output_format,
          frameCount: input.frame_count,
          frameDurationMs: input.frame_duration_ms,
          n: input.n,
          filename: input.filename,
          referenceImagePaths: input.reference_image_paths?.map(resolveSafeWorkspacePath),
          resolveOutputPath: resolveSafeWorkspacePath,
          workspaceDir: workspaceRoot,
          providerSlug: provider.slug,
          baseUrl: provider.baseUrl,
          apiKey,
          proxyRouter: deps.proxyRouter,
        });
        if (!result.ok) {
          return {
            content: [{ type: "text", text: `图片生成失败 (${result.model}): ${result.error}` }],
            details: { ok: false, provider: result.providerSlug, model: result.model },
          };
        }
        const summary = result.files
          .map((f) => `${f.relativePath} (${f.bytes} bytes)`)
          .join(", ");
        return {
          content: [
            {
              type: "text",
              text: `已生成图片 (${result.providerSlug}/${result.model}): ${summary}。请在 finish_task 的 artifact_paths 中附上该路径。`,
            },
          ],
          details: {
            ok: true,
            provider: result.providerSlug,
            model: result.model,
            files: result.files,
          },
        };
      },
    },
    {
      name: "register_script",
      label: "注册常驻/一次性定时脚本",
      description: `Register a verified script into Hato's script_registry so it runs periodically or once. Supports 5-field cron (e.g. "0 9 * * *") or one-shot "once:YYYY-MM-DD HH:MM" evaluated in owner timezone "${hatoConfig.owner.timezone}" (do NOT convert local owner hours to UTC).`,
      parameters: RegisterScriptParams,
      execute: async (_id, input) => {
        if (nextCronTime(input.cron_expr, Date.now(), hatoConfig.owner.timezone) === null) {
          throw new Error(`无效的 cron 表达式: ${input.cron_expr}`);
        }
        const abs = resolveSafeWorkspacePath(input.script_path);
        if (!existsSync(abs)) {
          throw new Error(`脚本文件不存在: ${abs}`);
        }
        const notify = input.notify_channel ?? hatoConfig.owner.proactive_channel;
        const created = deps.repo.registerScript({
          ticketId: ticket.ticketId,
          name: input.name,
          scriptPath: abs,
          cronExpr: input.cron_expr,
          notifyChannel: notify,
          requiredSecrets: input.required_secrets ?? [],
        });
        return {
          content: [
            {
              type: "text",
              text: `已注册常驻脚本 [${created.id}] "${created.name}" (cron: ${created.cronExpr}, 时区: ${hatoConfig.owner.timezone}) -> ${created.notifyChannel}`,
            },
          ],
          details: { ok: true, id: created.id, scriptPath: abs },
        };
      },
    },
    {
      name: "manage_scripts",
      label: "管理常驻/一次性定时脚本",
      description: `List, pause, resume, reschedule, or delete existing scripts in Hato's script_registry. cron_expr supports 5-field cron or "once:YYYY-MM-DD HH:MM" evaluated in owner timezone "${hatoConfig.owner.timezone}".`,
      parameters: ManageScriptsParams,
      execute: async (_id, input) => {
        const tz = hatoConfig.owner.timezone;
        if (input.action === "list") {
          const scripts = deps.repo.listScripts(50);
          if (scripts.length === 0) {
            return {
              content: [{ type: "text", text: "当前没有已注册的常驻定时脚本。" }],
              details: { ok: true, count: 0 },
            };
          }
          const lines = scripts.map(
            (s) =>
              `- [${s.id}] "${s.name}" cron="${s.cronExpr}" (timezone=${tz}) enabled=${s.enabled} path=${s.scriptPath} channel=${s.notifyChannel}`,
          );
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: { ok: true, count: scripts.length },
          };
        }

        const scriptId = input.script_id?.trim();
        if (!scriptId) {
          throw new Error(`action="${input.action}" 必须提供 script_id`);
        }
        const target = deps.repo.getScript(scriptId);
        if (!target) {
          throw new Error(`未找到脚本 ${scriptId}`);
        }

        const trimmedCron = input.cron_expr?.trim();
        if (input.action === "reschedule") {
          if (!trimmedCron || nextCronTime(trimmedCron, Date.now(), tz) === null) {
            throw new Error(`无效的 cron 表达式: ${input.cron_expr ?? ""}`);
          }
        }

        if (!isVmUnrestricted) {
          const confirmKey = `manage_scripts:${input.action}:${target.id}${trimmedCron ? `:${trimmedCron}` : ""}`;
          if (
            !state.approvedConfirmKeys.has(confirmKey) &&
            !state.approvedConfirmKeys.has("manage_scripts")
          ) {
            const actionDesc =
              input.action === "pause"
                ? `暂停常驻脚本 [${target.id}] "${target.name}"`
                : input.action === "resume"
                  ? `恢复常驻脚本 [${target.id}] "${target.name}"`
                  : input.action === "reschedule"
                    ? `修改常驻脚本 [${target.id}] "${target.name}" 周期为 "${trimmedCron}" (时区: ${tz})`
                    : `删除常驻脚本 [${target.id}] "${target.name}"`;
            params.onRequestConfirm(actionDesc, confirmKey);
            return {
              content: [
                {
                  type: "text",
                  text: "已向主人发起常驻定时脚本变更确认请求，工单已挂起等待确认。",
                },
              ],
              details: { awaiting_confirm: true },
            };
          }
        }

        if (input.action === "pause") {
          deps.repo.updateScriptSchedule(target.id, { enabled: false });
          return {
            content: [{ type: "text", text: `已暂停常驻脚本 [${target.id}] "${target.name}"` }],
            details: { ok: true, id: target.id, action: "pause" },
          };
        }
        if (input.action === "resume") {
          deps.repo.updateScriptSchedule(target.id, { enabled: true });
          return {
            content: [{ type: "text", text: `已恢复常驻脚本 [${target.id}] "${target.name}"` }],
            details: { ok: true, id: target.id, action: "resume" },
          };
        }
        if (input.action === "reschedule") {
          deps.repo.updateScriptSchedule(target.id, { cronExpr: trimmedCron! });
          return {
            content: [
              {
                type: "text",
                text: `已更新常驻脚本 [${target.id}] "${target.name}" 周期为 ${trimmedCron} (时区: ${tz})`,
              },
            ],
            details: { ok: true, id: target.id, action: "reschedule", cronExpr: trimmedCron },
          };
        }

        deps.repo.deleteScript(target.id);
        return {
          content: [{ type: "text", text: `已删除常驻脚本 [${target.id}] "${target.name}"` }],
          details: { ok: true, id: target.id, action: "delete" },
        };
      },
    },
    {
      name: "ask_user",
      label: "向用户追问",
      description: "Pause the ticket and ask the user for missing information or confirmation.",
      parameters: AskUserParams,
      execute: async (_id, input) => {
        params.onAskUser(input.question);
        return {
          content: [{ type: "text", text: "已向用户发起追问并挂起工单。" }],
          details: { needs_input: true },
        };
      },
    },
    {
      name: "request_confirm",
      label: "请求高危操作确认",
      description:
        "Pause the ticket in awaiting_confirm state and request explicit owner button/keyword confirmation before executing a high-risk action listed in confirm_before.",
      parameters: RequestConfirmParams,
      execute: async (_id, input) => {
        params.onRequestConfirm(input.action);
        return {
          content: [{ type: "text", text: "已向主人发起高危操作确认请求并挂起工单。" }],
          details: { awaiting_confirm: true },
        };
      },
    },
    {
      name: "finish_task",
      label: "提交工单结果",
      description: "Submit the final structured result when the ticket completes or fails.",
      parameters: FinishTaskParams,
      execute: async (_id, input) => {
        const artifacts = (input.artifact_paths ?? []).map((p: string) =>
          buildBuiltinPiArtifact(p, resolveSafeWorkspacePath),
        );
        params.onFinishTask({
          ticket_id: ticket.ticketId,
          status: input.status,
          narration_hint: input.narration_hint,
          verbatim_blocks: [],
          artifacts,
          required_secrets: input.required_secrets ?? [],
          caveats: input.caveats ?? [],
        });
        return {
          content: [{ type: "text", text: "工单结果已提交。" }],
          details: { done: true },
        };
      },
    },
  ];

  if (mandate.skills.length > 0) {
    const authorizedSkillNames = new Set(mandate.skills);
    tools.push({
      name: "read_worker_skill",
      label: "读取 Worker Skill",
      description: "Read an authorized skill from the worker zone.",
      parameters: ReadWorkerSkillParams,
      execute: async (_id, input) => {
        if (!authorizedSkillNames.has(input.name)) {
          throw new Error(`未授权读取 Skill "${input.name}"`);
        }
        const loaded = readSkillContent(
          hatoConfig.paths.skills_dir?.trim() || DEFAULT_SKILLS_DIR,
          "worker",
          input.name,
          input.reference_path,
        );
        const refsSuffix =
          loaded.references.length > 0
            ? `\n\n[Available Reference Files]\n${loaded.references.map((r) => `- ${r}`).join("\n")}`
            : "";
        return {
          content: [{ type: "text", text: `${loaded.content}${refsSuffix}` }],
          details: { name: loaded.name, references: loaded.references },
        };
      },
    });
  }

  if (deps.mcpPool && mandate.allowed_mcp_servers.length > 0) {
    const mcpTools = await deps.mcpPool.getToolsForWorker(mandate.allowed_mcp_servers, {
      onConfirmRequired: async ({ serverName, toolName, args }) => {
        const confirmKey = `mcp:${serverName}:${toolName}:${JSON.stringify(args ?? null)}`;
        if (state.approvedConfirmKeys.has(confirmKey)) {
          return true;
        }
        params.onRequestConfirm(
          `调用高危 MCP 工具 ${serverName}:${toolName} (${JSON.stringify(args ?? {}).slice(0, 240)})`,
          confirmKey,
        );
        return false;
      },
    });
    tools.push(...mcpTools);
  }

  const exposedTools = isVmUnrestricted
    ? tools
    : tools.filter(
        (tool) =>
          tool.name !== "run_command" &&
          tool.name !== "register_script" &&
          (mandate.network !== "none" || tool.name !== "image_gen"),
      );
  return wrapToolsWithLoopGuard(exposedTools);
}

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { arr, bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { normalizeWorkerThinkingLevel } from "../../dispatch/schema.js";
import { validateOpenAiImageFormatOptions } from "../../media/image-gen.js";
import { runInspectTickets } from "../microtools-core.js";
import type { PersonaReadOnlyToolsParams } from "./types.js";
import type { AnyAgentTool } from "../../contracts/agent-tool.js";

const InspectTicketsParams = obj({
  ticket_id: opt(str({ description: "Optional specific ticket ID like t_0042" })),
  include_details: opt(
    bool({
      description:
        "Set true when the user explicitly asks to see detailed execution logs, output report, or generated file paths",
    }),
  ),
});

const CancelTicketParams = obj({
  ticket_id: opt(
    str({
      description:
        "Optional specific ticket ID (e.g. t_1234abcd) to cancel. Omit to cancel all currently active/running background tasks for this user.",
    }),
  ),
});

const DelegateParams = obj({
  hint: str({ description: "Brief anchor phrase describing what background engineering/script task is requested" }),
  urgency: opt(oneOf(["normal", "high"])),
  deliver_files: opt(
    bool({
      description:
        "Per-task delivery mode for generated files/images: false (default) lets you decide whether, when, and in what message order to send them via send_file/send_message after completion; true makes the system automatically send all generated artifacts right after your completion reply.",
    }),
  ),
  mcp_servers: opt(
    arr(
      str({
        description:
          "Optional worker MCP server name(s) explicitly needed for this task. Omit unless the task clearly requires one.",
      }),
    ),
  ),
  model: opt(
    str({
      description:
        "Optional per-task worker model override matched to task complexity (pick from the selectable models listed in this tool's description, e.g. a faster/lighter model for quick checks or a stronger model for complex engineering). Omit to use the default/router choice.",
    }),
  ),
  thinking_level: opt(
    oneOf(["off", "minimal", "low", "medium", "high", "xhigh", "max"], {
      description:
        "Optional per-task worker thinking/reasoning intensity matched to task complexity ('low'/'minimal' for quick commands or simple edits, 'medium' for normal work, 'high'/'xhigh' for multi-file engineering or deep debugging). Omit to use the default/router choice.",
    }),
  ),
});

const ImageGenParams = obj({
  prompt: str({ description: "Detailed prompt describing the image to generate or edit" }),
  model: opt(str({ description: "Optional image model ID (e.g. gpt-image-2.5, gpt-image-2, gpt-image-1)" })),
  size: opt(str({ description: "Optional image size, e.g. 1024x1024, 1536x1024, 1024x1536" })),
  quality: opt(str({ description: "Optional image quality, e.g. low, medium, high, auto" })),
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
  n: opt(num({ description: "Optional number of images (1-4), defaults to 1" })),
  filename: opt(
    str({
      description:
        "Optional output filename, e.g. drawing.png or anim.gif (extension automatically matches gif/webp/jpeg when needed)",
    }),
  ),
  reference_image_paths: opt(
    arr(
      str({
        description:
          "Optional local reference image path(s) for image editing/reference generation (pass `(path: ...)` from conversation attachments or known local paths directly)",
      }),
    ),
  ),
  deliver_files: opt(
    bool({
      description:
        "Whether to auto-send generated image(s) right after your completion reply (true), or let you inspect first and send via send_file/send_message (false, default).",
    }),
  ),
});

/**
 * Builds background task inspection, delegation, cancellation, and async image-gen tools.
 */
export function buildTicketTools(params: PersonaReadOnlyToolsParams): AnyAgentTool[] {
  const tools: AnyAgentTool[] = [
    {
      name: "inspect_tickets",
      label: "Inspect Background Tickets",
      description:
        "Read-only lookup of existing/past background ticket status and execution details. Call only when the user asks about task progress, reports, logs, or generated artifacts (set include_details: true when details are requested). Never call to poll or wait for a ticket just dispatched in the current turn.",
      parameters: InspectTicketsParams,
      async execute(_toolCallId, input) {
        const blockedMsg = params.onBeforeInspectTickets?.({
          ticketId: input.ticket_id,
          includeDetails: Boolean(input.include_details),
        });
        if (blockedMsg) {
          return {
            content: [{ type: "text", text: blockedMsg }],
            details: { blocked: true, text: blockedMsg },
          };
        }
        const text = runInspectTickets(
          params.repo,
          params.canonicalUserId,
          input.ticket_id,
          Boolean(input.include_details),
        );
        return {
          content: [{ type: "text", text }],
          details: { text },
        };
      },
    } satisfies AgentTool<typeof InspectTicketsParams>,
  ];

  if (params.onDelegate) {
    const delegateFn = params.onDelegate;
    const workerMcpSummary =
      params.workerMcpServers && params.workerMcpServers.length > 0
        ? ` Available worker MCP servers: ${params.workerMcpServers
            .map((s) => (s.description ? `${s.name} (${s.description})` : s.name))
            .join(", ")} — pass mcp_servers only when the task explicitly needs one.`
        : "";
    const workerModelSummary = params.workerModelSummary?.trim()
      ? ` ${params.workerModelSummary.trim()}`
      : "";
    tools.push({
      name: "delegate",
      label: "Delegate Background Task",
      description:
        `Asynchronous background delegation: queues local execution, system/env checks, scripts, coding, or investigative tasks to a background worker (shell/files/worker skills/MCP) and returns immediately. The system automatically pushes the result back to you when finished—do NOT call inspect_tickets to poll/wait, and do NOT dispatch duplicate tickets. Never use for math (calc), online lookups (web_search/web_fetch), or standalone image_gen.${workerMcpSummary}${workerModelSummary}`,
      parameters: DelegateParams,
      async execute(_toolCallId, input) {
        const normalizedModel = input.model?.trim() || undefined;
        const normalizedThinking = normalizeWorkerThinkingLevel(input.thinking_level);
        const accepted = delegateFn({
          hint: input.hint,
          urgency: input.urgency,
          deliverFiles: input.deliver_files,
          ...(input.mcp_servers && input.mcp_servers.length > 0
            ? { mcpServers: input.mcp_servers }
            : {}),
          ...(normalizedModel ? { model: normalizedModel } : {}),
          ...(normalizedThinking ? { thinkingLevel: normalizedThinking } : {}),
        });
        return {
          content: [
            {
              type: "text",
              text: `Queued for asynchronous background execution (internal_id=${accepted.ticketId}, status=${accepted.status}). The system will automatically wake you up with the result upon completion. Do NOT call inspect_tickets to poll/wait and do NOT dispatch duplicate tasks. Give the user a brief, natural acknowledgment (without mentioning internal ticket IDs) and end this turn immediately.`,
            },
          ],
          details: accepted,
        };
      },
    } satisfies AgentTool<typeof DelegateParams>);
  }

  if (params.onImageGen) {
    const imageGenFn = params.onImageGen;
    tools.push({
      name: "image_gen",
      label: "Generate Image (Async)",
      description:
        "Generate or edit image(s) asynchronously in the background via OpenAI-compatible Images API. Supports optional output_format ('png'|'jpeg'|'webp'|'gif') and GIF animation options (frame_count 2-16, frame_duration_ms >= 20; pass output_format: 'gif' explicitly for animated GIFs). When generating images involving recurring subjects, established visual styles, or archived references, check notebook_search / notebook_read first to reuse stored appearance details and reference_image_paths. Returns immediately without blocking chat; once finished, you will receive the generated image(s) for internal inspection and must call send_file if you decide to send them to the user.",
      parameters: ImageGenParams,
      async execute(_toolCallId, input) {
        const formatValidation = validateOpenAiImageFormatOptions({
          outputFormat: input.output_format,
          frameCount: input.frame_count,
          frameDurationMs: input.frame_duration_ms,
        });
        if (!formatValidation.ok) {
          return {
            content: [{ type: "text", text: `Invalid image_gen parameters: ${formatValidation.error}` }],
            details: { ok: false, error: formatValidation.error },
          };
        }
        const accepted = imageGenFn({
          prompt: input.prompt,
          model: input.model,
          size: input.size,
          quality: input.quality,
          ...formatValidation.value,
          n: input.n,
          filename: input.filename,
          referenceImagePaths: input.reference_image_paths,
          deliverFiles: input.deliver_files,
        });
        return {
          content: [
            {
              type: "text",
              text: `Queued for asynchronous image generation (internal_id=${accepted.ticketId}, status=${accepted.status}). The system will automatically notify you when finished. Do NOT call inspect_tickets to poll/wait. Give the user a brief, natural acknowledgment (without mentioning internal ticket IDs) and end this turn immediately.`,
            },
          ],
          details: accepted,
        };
      },
    } satisfies AgentTool<typeof ImageGenParams>);
  }

  if (params.onCancelTicket) {
    const cancelTicketFn = params.onCancelTicket;
    tools.push({
      name: "cancel_ticket",
      label: "Cancel Background Task",
      description:
        "Cancel a specific running/queued background task (by ticket_id) or all active background tasks for the current user. Call immediately when the user asks to stop/cancel a task or corrects a misunderstood background task.",
      parameters: CancelTicketParams,
      async execute(_toolCallId, input) {
        const res = await cancelTicketFn({
          ticketId: input.ticket_id?.trim() || undefined,
        });
        return {
          content: [{ type: "text", text: res.message }],
          details: res,
        };
      },
    } satisfies AgentTool<typeof CancelTicketParams>);
  }

  return tools;
}

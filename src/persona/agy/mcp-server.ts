import { randomBytes, randomUUID } from "node:crypto";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { HATO_VERSION } from "../../version.js";
import { timingSafeTokenEqual } from "../../web-console/http-utils.js";

const MAX_MCP_TRANSPORTS = 32;

export const AGY_CORE_TOOL_NAMES = new Set([
  "recall_memory",
  "search_past_sessions",
  "web_search",
  "web_fetch",
  "browser_task",
  "delegate",
  "image_gen",
  "inspect_tickets",
  "cancel_ticket",
  "send_file",
  "send_message",
  "read_artifact",
  "read_skill",
  "notebook_save",
  "notebook_search",
  "notebook_read",
  "notebook_manage",
  "sticker_search",
  "send_sticker",
  "save_sticker",
  "collect_stickers",
  "render_markdown_image",
  "schedule_care",
  "list_schedules",
  "set_schedule_override",
  "date_math",
  "self_config",
  "agy_usage",
]);

export type HatoReplyOutcome =
  | void
  | {
      suppressed?: boolean;
      reason?: string;
      rejected?: boolean;
      message?: string;
      deliveredTo?: string;
      bubbles?: number;
    };

export type HatoNoReplyOutcome = void | { rejected?: boolean; message?: string };

export type HatoBeforeToolCallOutcome = void | { shortCircuitText: string };

export interface HatoToolsTurnSink {
  onReply: (text: string) => Promise<HatoReplyOutcome> | HatoReplyOutcome;
  onNoReply: (reason?: string) => Promise<HatoNoReplyOutcome> | HatoNoReplyOutcome;
  onBeforeToolCall?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<HatoBeforeToolCallOutcome> | HatoBeforeToolCallOutcome;
  onAfterToolCall?: (toolName: string) => void;
  signal?: AbortSignal;
}

export interface HatoToolsHttpMcpServerOptions {
  getTools: () => readonly AgentTool<any>[];
  coreToolsOnly?: boolean;
  getAlwaysExposedToolNames?: () => ReadonlySet<string>;
  onToolActivity?: () => void;
}

function toJsonSchemaObject(parameters: unknown): Record<string, unknown> {
  if (parameters && typeof parameters === "object" && !Array.isArray(parameters)) {
    return parameters as Record<string, unknown>;
  }
  return { type: "object", properties: {} };
}

function formatAgentToolResultText(result: unknown): string {
  if (!result || typeof result !== "object") {
    return String(result ?? "");
  }
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    const parts = content
      .map((item) => {
        if (item && typeof item === "object") {
          const rec = item as { type?: unknown; text?: unknown };
          if (rec.type === "text" && typeof rec.text === "string") {
            return rec.text;
          }
          return JSON.stringify(rec);
        }
        return String(item ?? "");
      })
      .filter(Boolean);
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  return JSON.stringify(result);
}

/**
 * In-process loopback HTTP MCP server (`127.0.0.1:0` + Bearer token) exposing
 * `reply`, `no_reply`, and auto-bridged `AgentTool[]` from `buildPersonaToolSet`.
 */
export class HatoToolsHttpMcpServer {
  private readonly bearerToken = randomBytes(24).toString("hex");
  private readonly transports = new Map<string, WebStandardStreamableHTTPServerTransport>();
  private readonly activeToolControllers = new Set<AbortController>();
  private readonly server: ReturnType<typeof Bun.serve>;
  private coreToolsOnly: boolean;
  private turnSink: HatoToolsTurnSink | null = null;
  private callSeq = 0;
  private handshakeSeq = 0;

  constructor(private readonly options: HatoToolsHttpMcpServerOptions) {
    this.coreToolsOnly = options.coreToolsOnly ?? true;
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (req) => this.handleHttpRequest(req),
    });
  }

  getPort(): number {
    return this.server.port ?? 0;
  }

  getBearerToken(): string {
    return this.bearerToken;
  }

  getUrl(): string {
    return `http://127.0.0.1:${this.getPort()}/mcp`;
  }

  setTurnSink(sink: HatoToolsTurnSink | null): void {
    this.turnSink = sink;
  }

  abortInFlightTools(reason?: unknown): number {
    const controllers = [...this.activeToolControllers];
    for (const controller of controllers) {
      if (!controller.signal.aborted) {
        controller.abort(reason ?? new Error("Tool call aborted"));
      }
    }
    return controllers.length;
  }

  setCoreToolsOnly(value: boolean): void {
    this.coreToolsOnly = value;
  }

  getHandshakeSeq(): number {
    return this.handshakeSeq;
  }

  getActiveTransportCount(): number {
    return this.transports.size;
  }

  async closeTransports(): Promise<void> {
    const entries = [...this.transports.values()];
    this.transports.clear();
    for (const transport of entries) {
      try {
        await transport.close();
      } catch {
        // ignore
      }
    }
  }

  getAcpMcpServerSpec(): McpServer {
    return {
      type: "http",
      name: "hato_tools",
      url: this.getUrl(),
      headers: [{ name: "Authorization", value: `Bearer ${this.bearerToken}` }],
    };
  }

  listExposedTools(): readonly AgentTool<any>[] {
    const all = this.options.getTools();
    if (!this.coreToolsOnly) {
      return all;
    }
    const alwaysExposed = this.options.getAlwaysExposedToolNames?.();
    return all.filter((tool) => AGY_CORE_TOOL_NAMES.has(tool.name) || alwaysExposed?.has(tool.name));
  }

  private finalizeHttpResponse(req: Request, res: Response): Response {
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (req.method !== "GET" && !contentType.includes("text/event-stream")) {
      const headers = new Headers(res.headers);
      headers.set("Connection", "close");
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    return res;
  }

  async handleHttpRequest(req: Request): Promise<Response> {
    const auth = req.headers.get("authorization") ?? "";
    const providedToken = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!providedToken || !timingSafeTokenEqual(providedToken, this.bearerToken)) {
      return new Response("Unauthorized", { status: 401 });
    }

    const sid = req.headers.get("mcp-session-id")?.trim();
    if (sid) {
      const existing = this.transports.get(sid);
      if (!existing) {
        return new Response("Session not found", { status: 404 });
      }
      const res = await existing.handleRequest(req);
      return this.finalizeHttpResponse(req, res);
    }

    if (this.transports.size >= MAX_MCP_TRANSPORTS) {
      const oldestKey = this.transports.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.transports.get(oldestKey);
        this.transports.delete(oldestKey);
        await oldest?.close().catch(() => undefined);
      }
    }

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (newSid) => {
        this.handshakeSeq += 1;
        this.transports.set(newSid, transport);
      },
      onsessionclosed: (closedSid) => {
        this.transports.delete(closedSid);
      },
    });
    const mcp = this.createMcpServerInstance();
    await mcp.connect(transport);
    const res = await transport.handleRequest(req);
    return this.finalizeHttpResponse(req, res);
  }

  private createMcpServerInstance(): Server {
    const server = new Server(
      { name: "hato_tools", version: HATO_VERSION },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const bridgedTools = this.listExposedTools().map((tool) => ({
        name: tool.name,
        description: tool.description || tool.label || tool.name,
        inputSchema: toJsonSchemaObject(tool.parameters),
      }));

      return {
        tools: [
          {
            name: "reply",
            description:
              "Send a chat reply bubble to the user immediately. Can be called multiple times per turn for natural multi-bubble messaging.",
            inputSchema: {
              type: "object",
              properties: {
                text: { type: "string", description: "Message bubble text to send to the user" },
              },
              required: ["text"],
            },
          },
          {
            name: "no_reply",
            description: "Explicitly stay silent and send nothing to the user this turn.",
            inputSchema: {
              type: "object",
              properties: {
                reason: { type: "string", description: "Optional internal reason for silence" },
              },
            },
          },
          ...bridgedTools,
        ],
      };
    });

    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const name = req.params.name;
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;

      if (name === "reply") {
        const text = String(args.text ?? "");
        if (!text.trim()) {
          return {
            content: [{ type: "text", text: "Error: reply text must not be empty" }],
            isError: true,
          };
        }
        const outcome = await this.turnSink?.onReply(text);
        if (outcome?.suppressed) {
          const msg =
            outcome.reason === "aborted_by_user"
              ? "[not_sent] This reply was cancelled because the user stopped the current turn. The user did not see it."
              : "[not_sent] This reply was not delivered because the user sent a follow-up message before it was sent. The user did not see it; incorporate the user's latest message before replying.";
          return { content: [{ type: "text", text: msg }] };
        }
        if (outcome?.rejected) {
          return {
            content: [
              { type: "text", text: outcome.message || "[rejected] Reply was not accepted." },
            ],
          };
        }
        if (outcome && (outcome.deliveredTo || outcome.bubbles !== undefined)) {
          const metaParts: string[] = [];
          if (outcome.deliveredTo) metaParts.push(`delivered_to=${outcome.deliveredTo}`);
          if (outcome.bubbles !== undefined) metaParts.push(`bubbles=${outcome.bubbles}`);
          return { content: [{ type: "text", text: `ok (${metaParts.join(", ")})` }] };
        }
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (name === "no_reply") {
        const reason = args.reason !== undefined ? String(args.reason) : undefined;
        const outcome = await this.turnSink?.onNoReply(reason);
        if (outcome?.rejected) {
          return {
            content: [
              {
                type: "text",
                text:
                  outcome.message ||
                  "[rejected] Silence is not allowed for this message. Call reply now.",
              },
            ],
          };
        }
        return { content: [{ type: "text", text: "ok" }] };
      }

      const target = this.listExposedTools().find((t) => t.name === name);
      if (!target) {
        return {
          content: [{ type: "text", text: `Unknown or disabled tool: ${name}` }],
          isError: true,
        };
      }

      const sink = this.turnSink;
      const preCheck = await sink?.onBeforeToolCall?.(name, args);
      if (preCheck?.shortCircuitText) {
        this.options.onToolActivity?.();
        return {
          content: [{ type: "text", text: preCheck.shortCircuitText }],
        };
      }

      const callId = `mcp_call_${++this.callSeq}`;
      const controller = new AbortController();
      this.activeToolControllers.add(controller);

      const turnSignal = sink?.signal;
      const onTurnAbort = () => {
        if (!controller.signal.aborted) {
          controller.abort(turnSignal?.reason ?? new Error("Turn aborted"));
        }
      };
      if (turnSignal) {
        if (turnSignal.aborted) {
          onTurnAbort();
        } else {
          turnSignal.addEventListener("abort", onTurnAbort, { once: true });
        }
      }

      this.options.onToolActivity?.();
      const keepalive = this.options.onToolActivity
        ? setInterval(() => {
            this.options.onToolActivity?.();
          }, 15_000)
        : null;
      keepalive?.unref?.();
      try {
        const result = await target.execute(callId, args, controller.signal);
        return {
          content: [{ type: "text", text: formatAgentToolResultText(result) }],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Tool error (${name}): ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      } finally {
        if (keepalive) clearInterval(keepalive);
        if (turnSignal) {
          turnSignal.removeEventListener("abort", onTurnAbort);
        }
        this.activeToolControllers.delete(controller);
        sink?.onAfterToolCall?.(name);
        this.options.onToolActivity?.();
      }
    });

    return server;
  }

  async close(): Promise<void> {
    this.abortInFlightTools(new Error("MCP server closed"));
    await this.closeTransports();
    try {
      this.server.stop(true);
    } catch {
      // ignore
    }
  }
}

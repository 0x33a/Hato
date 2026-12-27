import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client,
  ndJsonStream,
  type ClientConnection,
  type McpServer,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { resolveSystemHomeDir } from "../../config/paths.js";
import { abortableSleep } from "../../utils/llm-retry.js";
import { terminateProcessTree } from "../../utils/process-tree.js";
import { logWarn, summarizeError } from "../../utils/logger.js";
import { HATO_VERSION } from "../../version.js";
import {
  buildCleanAgyEnv,
  detectAcpRawTextError,
  evaluateAcpPermissionRequest,
  extractAcpLogError,
  normalizeAcpErrorLine,
} from "./acp-permissions.js";

export {
  buildCleanAgyEnv,
  detectAcpRawTextError,
  evaluateAcpPermissionRequest,
  extractAcpLogError,
  extractHatoToolNameFromPermissionRequest,
  isHatoToolsPermissionRequest,
  type AcpPermissionDecision,
} from "./acp-permissions.js";

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface AcpUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  costTotal: number;
}

export interface AcpPromptOutcome {
  seq: number;
  stopReason?: string;
  rawText: string;
  usage: AcpUsageSnapshot;
  ttftMs?: number;
  supersededBySteer: boolean;
  timedOut: boolean;
  deniedBuiltinTools: string[];
  error?: string;
}

export interface PersonaAcpSessionOptions {
  command: string;
  appDataDir: string;
  acpArgs: string[];
  workspaceDir: string;
  model: string;
  effort?: string;
  allowBuiltinTools: boolean;
  allowedReadonlyPaths?: string[];
  initialSessionId?: string | null;
  onSessionId?: (sessionId: string | null) => void;
  spawnProcess?: typeof spawn;
  extraArgs?: string[];
  getProxyEnv?: () => Record<string, string>;
  customEnv?: Record<string, string>;
  acpLogFilePath?: string;
  onModelGenerationActivity?: () => void;
  getAllowedHatoToolNames?: () => ReadonlySet<string>;
  getMcpHandshakeSeq?: () => number;
  onProcessClosed?: () => Promise<void> | void;
  mcpHandshakeRetryDelayMs?: number;
}

const ACP_MCP_HANDSHAKE_MAX_ATTEMPTS = 2;
const DEFAULT_ACP_MCP_HANDSHAKE_RETRY_DELAY_MS = 1_500;
const ERR_ACP_MISSING_MCP_HANDSHAKE = "ACP session/new completed without hato_tools MCP handshake";

function extractSessionUpdateErrorMessage(update: Record<string, unknown>): string | null {
  if (typeof update.error === "string" && update.error.trim()) {
    return normalizeAcpErrorLine(update.error);
  }
  if (update.error && typeof update.error === "object") {
    const errObj = update.error as Record<string, unknown>;
    if (typeof errObj.message === "string" && errObj.message.trim()) {
      return normalizeAcpErrorLine(errObj.message);
    }
  }
  if (typeof update.message === "string" && update.message.trim()) {
    return normalizeAcpErrorLine(update.message);
  }
  if (update.content && typeof update.content === "object") {
    const content = update.content as { text?: unknown };
    if (typeof content.text === "string" && content.text.trim()) {
      return normalizeAcpErrorLine(content.text);
    }
  }
  return null;
}

function emptyUsage(): AcpUsageSnapshot {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
    costTotal: 0,
  };
}

function parseAcpUsage(res: unknown): AcpUsageSnapshot {
  if (!res || typeof res !== "object") return emptyUsage();
  const usage = (res as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return emptyUsage();
  const u = usage as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const costObj = u.cost && typeof u.cost === "object" ? (u.cost as Record<string, unknown>) : undefined;
  return {
    inputTokens: num(u.inputTokens),
    outputTokens: num(u.outputTokens),
    cachedReadTokens: num(u.cachedReadTokens),
    cachedWriteTokens: num(u.cachedWriteTokens),
    thoughtTokens: num(u.thoughtTokens),
    totalTokens: num(u.totalTokens),
    costTotal: num(costObj?.total),
  };
}

/**
 * Manages a resident `agy acp` subprocess for Persona turns, supporting:
 * - isolated `--app-data-dir` and `--include-default-customizations=false`
 * - `session/load` / `session/new` persistence
 * - native steer (`activePromptSeq` tracking) and turn-scoped `session/cancel`
 * - permission policy allowing `hato_tools` while denying built-in tools by default
 */
export class PersonaAcpSession {
  private child: ChildProcess | null = null;
  private connection: ClientConnection | null = null;
  private initialized = false;
  private activeSessionId: string | null = null;
  private persistedSessionId: string | null;
  private activePromptSeq = 0;
  private inFlightCount = 0;
  private lastActivityAt = 0;
  private textDeltasBySeq = new Map<number, string[]>();
  private deniedToolsBySeq = new Map<number, string[]>();
  private firstTokenAtBySeq = new Map<number, number>();
  private stderrLinesBySeq = new Map<number, string[]>();
  private updateErrorBySeq = new Map<number, string>();
  private acpLogPath: string | null = null;
  private stderrBuffer = "";
  private model: string;
  private effort?: string;
  private allowBuiltinTools: boolean;
  private allowedReadonlyPaths: string[];
  private customEnv: Record<string, string>;
  private lastConfigOptions: SessionConfigOption[] | null = null;
  private prefsDirty = false;
  private needsRespawn = false;
  private spawnMcpHandshakeSeq = 0;

  constructor(private readonly options: PersonaAcpSessionOptions) {
    this.persistedSessionId = options.initialSessionId ?? null;
    this.model = options.model;
    this.effort = options.effort;
    this.allowBuiltinTools = options.allowBuiltinTools;
    this.allowedReadonlyPaths = [...(options.allowedReadonlyPaths ?? [])];
    this.customEnv = { ...(options.customEnv ?? {}) };
  }

  updateRuntimeOptions(next: {
    model?: string;
    effort?: string;
    allowBuiltinTools?: boolean;
    allowedReadonlyPaths?: string[];
    customEnv?: Record<string, string>;
  }): void {
    if (next.model !== undefined) {
      if (next.model !== this.model) this.prefsDirty = true;
      this.model = next.model;
    }
    if ("effort" in next) {
      if (next.effort !== this.effort) this.prefsDirty = true;
      this.effort = next.effort;
    }
    if (next.allowBuiltinTools !== undefined) this.allowBuiltinTools = next.allowBuiltinTools;
    if (next.allowedReadonlyPaths !== undefined) {
      this.allowedReadonlyPaths = [...next.allowedReadonlyPaths];
    }
    if (next.customEnv !== undefined) this.customEnv = { ...next.customEnv };
  }

  get isAlive(): boolean {
    return (
      this.child !== null &&
      this.connection !== null &&
      this.child.exitCode === null &&
      !this.child.killed
    );
  }

  get sessionId(): string | null {
    return this.activeSessionId;
  }

  get hasInFlightPrompt(): boolean {
    return this.inFlightCount > 0;
  }

  get inFlightPromptCount(): number {
    return this.inFlightCount;
  }

  get currentPromptSeq(): number {
    return this.activePromptSeq;
  }

  /**
   * Resolves the seq slot that should receive asynchronous notifications/permission denials
   * even when an overlapping steer prompt settles earlier than the primary prompt.
   */
  private resolveCurrentInFlightSeq(): number | null {
    if (this.deniedToolsBySeq.has(this.activePromptSeq)) {
      return this.activePromptSeq;
    }
    let latest: number | null = null;
    for (const seq of this.deniedToolsBySeq.keys()) {
      if (latest === null || seq > latest) {
        latest = seq;
      }
    }
    return latest;
  }

  private spawnAndConnect(): void {
    this.spawnMcpHandshakeSeq = this.options.getMcpHandshakeSeq?.() ?? 0;
    const args = this.options.extraArgs
      ? [...this.options.extraArgs]
      : [
          "acp",
          "--app-data-dir",
          this.options.appDataDir,
          "--include-default-customizations=false",
          ...this.options.acpArgs,
        ];
    const spawner = this.options.spawnProcess ?? spawn;
    const child = spawner(this.options.command, args, {
      cwd: this.options.workspaceDir,
      env: buildCleanAgyEnv(process.env, this.options.getProxyEnv?.(), this.customEnv),
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.once("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.connection = null;
        this.initialized = false;
        this.activeSessionId = null;
        this.acpLogPath = null;
        this.stderrBuffer = "";
        void this.options.onProcessClosed?.();
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = this.stderrBuffer.split(/\r?\n/);
      this.stderrBuffer = lines.pop() ?? "";
      if (this.stderrBuffer.length > 4096) {
        this.stderrBuffer = this.stderrBuffer.slice(-4096);
      }
      const targetSeq = this.resolveCurrentInFlightSeq();
      const seqLines = targetSeq !== null ? this.stderrLinesBySeq.get(targetSeq) : undefined;
      if (!seqLines) return;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (seqLines.length >= 50) seqLines.shift();
        seqLines.push(trimmed);
      }
    });

    const writable = Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>;
    const readable = Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>;
    const stream = ndJsonStream(writable, readable);

    const app = client({ name: "hato-persona" })
      .onNotification(CLIENT_METHODS.session_update, (ctx) => {
        this.lastActivityAt = Date.now();
        const update = ctx.params.update as unknown as Record<string, unknown>;
        const kind = update.sessionUpdate;
        const targetSeq = this.resolveCurrentInFlightSeq();
        if (
          targetSeq !== null &&
          !this.updateErrorBySeq.has(targetSeq) &&
          ((typeof kind === "string" && /error/i.test(kind)) || Boolean(update.error))
        ) {
          const msg = extractSessionUpdateErrorMessage(update);
          if (msg) {
            this.updateErrorBySeq.set(targetSeq, msg);
          }
        }
        if (
          targetSeq !== null &&
          this.textDeltasBySeq.has(targetSeq) &&
          !this.firstTokenAtBySeq.has(targetSeq) &&
          (kind === "agent_thought_chunk" ||
            kind === "agent_message_chunk" ||
            kind === "tool_call" ||
            kind === "tool_call_update")
        ) {
          this.firstTokenAtBySeq.set(targetSeq, Date.now());
        }
        if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") {
          this.options.onModelGenerationActivity?.();
        }
        if (
          targetSeq !== null &&
          kind === "agent_message_chunk" &&
          update.content &&
          typeof update.content === "object"
        ) {
          const content = update.content as { type?: string; text?: string };
          if (content.type === "text" && typeof content.text === "string") {
            const buf = this.textDeltasBySeq.get(targetSeq);
            if (buf) buf.push(content.text);
          }
        }
      })
      .onRequest(CLIENT_METHODS.session_request_permission, async (ctx) => {
        this.lastActivityAt = Date.now();
        const tc = ctx.params.toolCall as unknown as Record<string, unknown>;
        const decision = evaluateAcpPermissionRequest({
          toolCall: tc,
          allowBuiltinTools: this.allowBuiltinTools,
          allowedReadonlyPaths: this.allowedReadonlyPaths,
          workspaceDir: this.options.workspaceDir,
          allowedHatoToolNames: this.options.getAllowedHatoToolNames?.(),
        });
        if (decision.allowed) {
          const allowOpt =
            ctx.params.options.find((o) => o.kind === "allow_once") ??
            ctx.params.options.find((o) => o.kind === "allow_always");
          if (allowOpt) {
            return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
          }
        } else {
          logWarn(
            "PERSONA",
            `ACP denied builtin tool (${decision.toolLabel}) [kind=${decision.kind || "none"}, reason=${decision.reason}]`,
          );
          const targetSeq = this.resolveCurrentInFlightSeq();
          const denied = targetSeq !== null ? this.deniedToolsBySeq.get(targetSeq) : undefined;
          if (denied && !denied.includes(decision.toolLabel)) {
            denied.push(decision.toolLabel);
          }
        }
        const rejectOpt = ctx.params.options.find((o) => o.kind === "reject_once");
        if (rejectOpt) {
          return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
        }
        return { outcome: { outcome: "cancelled" } };
      });

    const conn = app.connect(stream);
    conn.closed.catch(() => undefined);

    this.child = child;
    this.connection = conn;
    this.initialized = false;
    this.activeSessionId = null;
  }

  private async applySessionPreferences(
    sessionId: string,
    configOptions: SessionConfigOption[] | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (configOptions) {
      this.lastConfigOptions = configOptions;
    }
    if (!this.connection) return;
    const opts = configOptions ?? this.lastConfigOptions ?? [];
    if (this.model) {
      const modelOpt = opts.find(
        (o) => o.category === "model" || o.id.toLowerCase().includes("model"),
      );
      if (modelOpt && modelOpt.type === "select") {
        try {
          await this.connection.agent.request(AGENT_METHODS.session_set_config_option, {
            sessionId,
            configId: modelOpt.id,
            value: this.model,
          }, { cancellationSignal: signal, stopWaitingOnCancel: true });
        } catch (err) {
          signal?.throwIfAborted();
          logWarn("PERSONA", `ACP set model failed: ${summarizeError(err)}`);
        }
      }
    }
    if (this.effort) {
      const effortOpt = opts.find(
        (o) =>
          o.category === "thought_level" ||
          o.id.toLowerCase().includes("effort") ||
          o.id.toLowerCase().includes("thought"),
      );
      if (effortOpt && effortOpt.type === "select") {
        try {
          await this.connection.agent.request(AGENT_METHODS.session_set_config_option, {
            sessionId,
            configId: effortOpt.id,
            value: this.effort,
          }, { cancellationSignal: signal, stopWaitingOnCancel: true });
        } catch (err) {
          signal?.throwIfAborted();
          logWarn("PERSONA", `ACP set effort failed: ${summarizeError(err)}`);
        }
      }
    }
    this.prefsDirty = false;
  }

  /**
   * Sync updated model/effort onto an already-active idle ACP session.
   */
  async syncActiveSessionPreferences(signal?: AbortSignal): Promise<void> {
    if (!this.prefsDirty || !this.activeSessionId || !this.isAlive || this.inFlightCount > 0) {
      return;
    }
    if (!this.lastConfigOptions || this.lastConfigOptions.length === 0) {
      return;
    }
    await this.applySessionPreferences(this.activeSessionId, this.lastConfigOptions, signal);
  }

  private async ensureInitialized(signal?: AbortSignal): Promise<ClientConnection> {
    if (!this.isAlive) {
      this.spawnAndConnect();
    }
    const conn = this.connection!;

    if (!this.initialized) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      timer.unref();
      try {
        await conn.agent.request(
          AGENT_METHODS.initialize,
          {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "hato-persona", version: HATO_VERSION },
            clientCapabilities: {},
          },
          {
            cancellationSignal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
            stopWaitingOnCancel: true,
          },
        );
        this.initialized = true;
      } finally {
        clearTimeout(timer);
      }
    }
    return conn;
  }

  private isMcpHandshakeVerified(mcpServers: McpServer[]): boolean {
    if (mcpServers.length === 0 || !this.options.getMcpHandshakeSeq) {
      return true;
    }
    return this.options.getMcpHandshakeSeq() > this.spawnMcpHandshakeSeq;
  }

  private clearPersistedSessionId(): void {
    this.persistedSessionId = null;
    this.options.onSessionId?.(null);
  }

  private async activateSession(
    sessionId: string,
    configOptions: SessionConfigOption[] | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    this.persistedSessionId = sessionId;
    await this.applySessionPreferences(sessionId, configOptions, signal);
    signal?.throwIfAborted();
    this.activeSessionId = sessionId;
    this.options.onSessionId?.(this.activeSessionId);
    return this.activeSessionId;
  }

  async ensureSession(mcpServers: McpServer[], signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.needsRespawn) {
      this.needsRespawn = false;
      if (this.child || this.connection) {
        await this.close();
      }
      signal?.throwIfAborted();
    }
    const cancel = { cancellationSignal: signal, stopWaitingOnCancel: true };
    let conn = await this.ensureInitialized(signal);

    if (this.activeSessionId) {
      if (this.prefsDirty && this.lastConfigOptions && this.lastConfigOptions.length > 0) {
        await this.applySessionPreferences(this.activeSessionId, this.lastConfigOptions, signal);
      }
      return this.activeSessionId;
    }

    if (this.persistedSessionId) {
      const persistedId = this.persistedSessionId;
      try {
        const loaded = await conn.agent.request(AGENT_METHODS.session_load, {
          sessionId: persistedId,
          cwd: this.options.workspaceDir,
          mcpServers,
        }, cancel);
        signal?.throwIfAborted();
        if (!this.isMcpHandshakeVerified(mcpServers)) {
          logWarn(
            "PERSONA",
            `ACP session/load for ${persistedId} completed without hato_tools MCP handshake (configOptions=${loaded.configOptions?.length ?? 0}); closing process and creating new session`,
          );
          this.clearPersistedSessionId();
          await this.close();
        } else {
          return await this.activateSession(
            persistedId,
            loaded.configOptions ?? undefined,
            signal,
          );
        }
      } catch (err) {
        signal?.throwIfAborted();
        logWarn(
          "PERSONA",
          `ACP session/load failed for ${persistedId}, creating new session: ${summarizeError(err)}`,
        );
        this.clearPersistedSessionId();
      }
    }

    for (let attempt = 1; attempt <= ACP_MCP_HANDSHAKE_MAX_ATTEMPTS; attempt += 1) {
      signal?.throwIfAborted();
      conn = await this.ensureInitialized(signal);
      const created = await conn.agent.request(AGENT_METHODS.session_new, {
        cwd: this.options.workspaceDir,
        mcpServers,
      }, cancel);
      signal?.throwIfAborted();
      if (!this.isMcpHandshakeVerified(mcpServers)) {
        logWarn(
          "PERSONA",
          `ACP session/new (${created.sessionId}) completed without hato_tools MCP handshake (configOptions=${created.configOptions?.length ?? 0}, attempt=${attempt}/${ACP_MCP_HANDSHAKE_MAX_ATTEMPTS}); closing ACP process`,
        );
        await this.close();
        if (attempt < ACP_MCP_HANDSHAKE_MAX_ATTEMPTS) {
          await abortableSleep(
            this.options.mcpHandshakeRetryDelayMs ?? DEFAULT_ACP_MCP_HANDSHAKE_RETRY_DELAY_MS,
            signal,
          );
          continue;
        }
        this.clearPersistedSessionId();
        throw new Error(ERR_ACP_MISSING_MCP_HANDSHAKE);
      }
      return await this.activateSession(
        created.sessionId,
        created.configOptions ?? undefined,
        signal,
      );
    }

    throw new Error(ERR_ACP_MISSING_MCP_HANDSHAKE);
  }

  private resolveAcpLogPath(): string | null {
    if (this.options.acpLogFilePath) return this.options.acpLogFilePath;
    if (this.acpLogPath) return this.acpLogPath;
    const pid = this.child?.pid;
    if (!pid) return null;
    try {
      const homeDir = resolveSystemHomeDir();
      if (!homeDir) return null;
      const logDir = resolve(homeDir, ".gemini", this.options.appDataDir, "log");
      if (!existsSync(logDir)) return null;
      const suffixRe = new RegExp(`^acp-server-.*-${pid}\\.log$`);
      const matches = readdirSync(logDir).filter((name) => suffixRe.test(name)).sort();
      if (matches.length === 0) return null;
      this.acpLogPath = resolve(logDir, matches[matches.length - 1]!);
      return this.acpLogPath;
    } catch {
      return null;
    }
  }

  private readAcpLogErrorSince(startOffset: number): string | null {
    const logPath = this.resolveAcpLogPath();
    if (!logPath) return null;
    try {
      const size = statSync(logPath).size;
      if (size === 0) return null;
      const offset = size < startOffset ? 0 : startOffset;
      if (size <= offset) return null;
      const maxRead = 32 * 1024;
      const readFrom = Math.max(offset, size - maxRead);
      const len = size - readFrom;
      if (len <= 0) return null;
      const buf = Buffer.allocUnsafe(len);
      const fd = openSync(logPath, "r");
      try {
        const bytesRead = readSync(fd, buf, 0, len, readFrom);
        const chunk = buf.toString("utf8", 0, bytesRead);
        return extractAcpLogError(chunk);
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  async sendPrompt(
    blocks: AcpPromptBlock[],
    opts: { silentTimeoutMs: number },
  ): Promise<AcpPromptOutcome> {
    if (!this.connection || !this.activeSessionId) {
      throw new Error("ACP session not initialized before sendPrompt");
    }

    const seq = ++this.activePromptSeq;
    const promptStartedAt = Date.now();
    this.inFlightCount += 1;
    this.lastActivityAt = promptStartedAt;
    this.textDeltasBySeq.set(seq, []);
    this.deniedToolsBySeq.set(seq, []);
    this.stderrLinesBySeq.set(seq, []);

    const preLogPath = this.resolveAcpLogPath();
    let logStartOffset = 0;
    if (preLogPath) {
      try {
        logStartOffset = statSync(preLogPath).size;
      } catch {
        logStartOffset = 0;
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    const pollInterval = setInterval(() => {
      if (Date.now() - this.lastActivityAt >= opts.silentTimeoutMs) {
        timedOut = true;
        void this.cancelActiveTurn(seq);
        controller.abort();
      }
    }, Math.min(5_000, Math.max(500, Math.floor(opts.silentTimeoutMs / 4))));
    pollInterval.unref();

    try {
      const res = (await this.connection.agent.request(
        AGENT_METHODS.session_prompt,
        {
          sessionId: this.activeSessionId,
          prompt: blocks as unknown as Parameters<ClientConnection["agent"]["request"]>[1] extends never
            ? never
            : any,
        },
        { cancellationSignal: controller.signal, stopWaitingOnCancel: true },
      )) as { stopReason?: string; usage?: unknown };
      const rawText = (this.textDeltasBySeq.get(seq) ?? []).join("");
      const firstTokenAt = this.firstTokenAtBySeq.get(seq);
      const ttftMs =
        firstTokenAt !== undefined ? Math.max(0, firstTokenAt - promptStartedAt) : undefined;
      const usage = parseAcpUsage(res);
      let detectedError: string | undefined;
      if (!timedOut && res.stopReason !== "cancelled") {
        const updateErr = this.updateErrorBySeq.get(seq);
        const logErr =
          usage.inputTokens === 0 && usage.outputTokens === 0
            ? this.readAcpLogErrorSince(logStartOffset)
            : null;
        const stderrErr = extractAcpLogError((this.stderrLinesBySeq.get(seq) ?? []).join("\n"));
        const rawTextErr = detectAcpRawTextError(rawText, usage);
        detectedError = updateErr || logErr || stderrErr || rawTextErr || undefined;
      }
      return {
        seq,
        stopReason: res.stopReason,
        rawText,
        usage,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        supersededBySteer: seq !== this.activePromptSeq,
        timedOut,
        deniedBuiltinTools: [...(this.deniedToolsBySeq.get(seq) ?? [])],
        ...(detectedError ? { error: detectedError } : {}),
      };
    } catch (err) {
      const rawText = (this.textDeltasBySeq.get(seq) ?? []).join("");
      const firstTokenAt = this.firstTokenAtBySeq.get(seq);
      const ttftMs =
        firstTokenAt !== undefined ? Math.max(0, firstTokenAt - promptStartedAt) : undefined;
      return {
        seq,
        rawText,
        usage: emptyUsage(),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        supersededBySteer: seq !== this.activePromptSeq,
        timedOut,
        deniedBuiltinTools: [...(this.deniedToolsBySeq.get(seq) ?? [])],
        error: timedOut ? "ACP silent timeout" : summarizeError(err),
      };
    } finally {
      clearInterval(pollInterval);
      this.textDeltasBySeq.delete(seq);
      this.deniedToolsBySeq.delete(seq);
      this.firstTokenAtBySeq.delete(seq);
      this.stderrLinesBySeq.delete(seq);
      this.updateErrorBySeq.delete(seq);
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }

  /**
   * Cancels only an in-flight turn without killing the resident `agy acp` process.
   * Guards against late cancels poisoning a subsequent turn.
   */
  async cancelActiveTurn(expectedSeq?: number): Promise<boolean> {
    if (this.inFlightCount <= 0 || !this.connection || !this.activeSessionId) {
      return false;
    }
    if (expectedSeq !== undefined && expectedSeq !== this.activePromptSeq) {
      return false;
    }
    try {
      await this.connection.agent.notify(AGENT_METHODS.session_cancel, {
        sessionId: this.activeSessionId,
      });
      return true;
    } catch {
      return false;
    }
  }

  touchActivity(): void {
    this.lastActivityAt = Date.now();
  }

  resetSession(): void {
    this.activeSessionId = null;
    this.persistedSessionId = null;
    this.lastConfigOptions = null;
    this.prefsDirty = false;
    this.needsRespawn = true;
  }

  async close(): Promise<void> {
    const child = this.child;
    const conn = this.connection;
    this.child = null;
    this.connection = null;
    this.initialized = false;
    this.activeSessionId = null;
    this.lastConfigOptions = null;
    this.prefsDirty = false;
    this.needsRespawn = false;
    this.acpLogPath = null;
    this.stderrBuffer = "";

    if (conn) {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
    if (child && child.exitCode === null && !child.killed) {
      await terminateProcessTree(child, {
        graceMs: 2000,
        postKillWaitMs: 300,
        unrefTimers: true,
      }).done;
    }
    try {
      await this.options.onProcessClosed?.();
    } catch {
      // ignore
    }
  }
}

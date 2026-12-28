import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client,
  ndJsonStream,
  type AgentCapabilities,
  type AuthMethod,
  type ClientConnection,
  type Implementation,
  type InitializeResponse,
  type McpServer,
  type NewSessionResponse,
  type ProtocolVersion,
  type SessionConfigOption,
  type SessionConfigSelectOptions,
  type SessionModeState,
} from "@agentclientprotocol/sdk";
import { augmentPathWithUserBins, resolveSystemHomeDir } from "../../config/paths.js";
import { isPidAlive, isProcessGroupAlive, signalProcessTree } from "../../utils/process-tree.js";
import { logInfo, logWarn, summarizeError } from "../../utils/logger.js";
import { HATO_VERSION } from "../../version.js";
import { matchClosestEffortOption, splitSuffixedModelId } from "../effort-helpers.js";
import { AcpEventMapper } from "./event-mapper.js";
import type { AcpClientCallbacks, AcpHandshakeProbeResult } from "./types.js";

export interface AcpConnectionOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  spawnProcess?: typeof spawn;
  callbacks?: AcpClientCallbacks;
  cancelGraceMs?: number;
  killGraceMs?: number;
  postKillWaitMs?: number;
}

export interface AcpCloseOutcome {
  confirmed: boolean;
  pid?: number;
  pgid?: number;
}

export interface AcpPromptUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  totalTokens: number;
}

function parseWorkerAcpUsage(res: unknown): AcpPromptUsage | undefined {
  if (!res || typeof res !== "object") return undefined;
  const raw = (res as { usage?: unknown }).usage;
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const num = (...keys: string[]) => {
    for (const k of keys) {
      const v = u[k];
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return 0;
  };
  const inputTokens = num("inputTokens", "input_tokens");
  const outputTokens = num("outputTokens", "output_tokens");
  const cachedReadTokens = num("cachedReadTokens", "cache_read_input_tokens", "cached_read_tokens");
  const cachedWriteTokens = num(
    "cachedWriteTokens",
    "cache_creation_input_tokens",
    "cached_write_tokens",
  );
  const totalTokens =
    num("totalTokens", "total_tokens") ||
    inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens;
  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cachedReadTokens === 0 &&
    cachedWriteTokens === 0 &&
    totalTokens === 0
  ) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    totalTokens,
  };
}

const CANCEL_GRACE_MS = 2000;
const KILL_GRACE_MS = 3000;
const POST_KILL_WAIT_MS = 500;
const MAX_BUFFER_CHARS = 512 * 1024;
const PROGRESS_THROTTLE_MS = 1200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Flatten ACP `SessionConfigSelectOptions` (flat options or option groups) into option value IDs.
 */
export function flattenSelectOptionValues(
  options: SessionConfigSelectOptions | undefined | null,
): string[] {
  if (!Array.isArray(options)) return [];
  const out: string[] = [];
  for (const item of options) {
    if (!item || typeof item !== "object") continue;
    if ("value" in item && typeof item.value === "string" && item.value.trim()) {
      out.push(item.value.trim());
    } else if ("options" in item && Array.isArray(item.options)) {
      for (const child of item.options) {
        if (child && typeof child === "object" && typeof child.value === "string" && child.value.trim()) {
          out.push(child.value.trim());
        }
      }
    }
  }
  return out;
}

/**
 * Match a suffixed model variant (e.g. `gemini-4-neon-low`) for a base model family and desired thinking level.
 */
export function matchSuffixedModelVariant(
  baseModel: string,
  desiredEffort: string,
  modelValues: readonly string[],
): string | undefined {
  const lowerBase = baseModel.trim().toLowerCase();
  const variants: Array<{ value: string; level: string }> = [];
  for (const val of modelValues) {
    const split = splitSuffixedModelId(val);
    if (split && split.baseModel.toLowerCase() === lowerBase) {
      variants.push({ value: val, level: split.suffixLevel });
    }
  }
  if (variants.length === 0) return undefined;
  const matchedLevel = matchClosestEffortOption(
    desiredEffort,
    variants.map((v) => v.level),
  );
  return variants.find((v) => v.level.toLowerCase() === matchedLevel.toLowerCase())?.value;
}

/**
 * Resolve which `model` value to send via ACP `session/set_config_option` and whether
 * a suffix-encoded thinking level should be applied as a follow-up `thought_level` option.
 */
export function resolveAcpModelSelection(
  desiredModel: string,
  desiredEffort: string | undefined,
  modelValues: readonly string[],
  hasEffortOption: boolean,
): { modelValue: string; inferredEffort?: string } {
  const cleanModel = desiredModel.trim();
  if (!cleanModel || modelValues.length === 0) {
    return { modelValue: cleanModel };
  }
  const lowerModel = cleanModel.toLowerCase();
  const exact = modelValues.find((v) => v.toLowerCase() === lowerModel);
  if (exact) {
    if (desiredEffort && !hasEffortOption) {
      const split = splitSuffixedModelId(exact);
      if (split) {
        const rewritten = matchSuffixedModelVariant(split.baseModel, desiredEffort, modelValues);
        if (rewritten) {
          return { modelValue: rewritten };
        }
      }
    }
    return { modelValue: exact };
  }

  const split = splitSuffixedModelId(cleanModel);
  if (split) {
    const baseLower = split.baseModel.toLowerCase();
    const matchedBase = modelValues.find((v) => v.toLowerCase() === baseLower);
    if (matchedBase) {
      return {
        modelValue: matchedBase,
        inferredEffort: split.suffixLevel,
      };
    }
    const variant = matchSuffixedModelVariant(
      split.baseModel,
      desiredEffort ?? split.suffixLevel,
      modelValues,
    );
    if (variant) {
      return { modelValue: variant };
    }
    return { modelValue: cleanModel };
  }

  const suffixedVariant = matchSuffixedModelVariant(
    cleanModel,
    desiredEffort ?? "medium",
    modelValues,
  );
  if (suffixedVariant) {
    return { modelValue: suffixedVariant };
  }
  return { modelValue: cleanModel };
}

/**
 * Merge incremental ACP `tool_call` / `tool_call_update` / `session/request_permission`
 * payloads so file locations, diff content, and rawInput from earlier updates are preserved.
 */
export function mergeAcpToolCall(
  prev: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  if (!prev) return { ...incoming };
  const merged: Record<string, unknown> = { ...prev };
  for (const key of ["toolCallId", "kind", "name", "title", "status"] as const) {
    const val = incoming[key];
    if (typeof val === "string" && val.trim().length > 0) {
      merged[key] = val;
    }
  }
  if (incoming.rawInput !== undefined && incoming.rawInput !== null) {
    if (isPlainObject(prev.rawInput) && isPlainObject(incoming.rawInput)) {
      merged.rawInput = { ...prev.rawInput, ...incoming.rawInput };
    } else if (!isPlainObject(incoming.rawInput) || Object.keys(incoming.rawInput).length > 0) {
      merged.rawInput = incoming.rawInput;
    }
  }
  if (incoming.locations === null) {
    delete merged.locations;
  } else if (Array.isArray(incoming.locations)) {
    merged.locations = incoming.locations;
  }
  if (incoming.content === null) {
    delete merged.content;
  } else if (Array.isArray(incoming.content)) {
    merged.content = incoming.content;
  }
  return merged;
}

function createLoggedByteStreams(params: {
  child: ChildProcess;
  onLog?: (direction: "tx" | "rx", line: string) => void;
}): {
  writable: WritableStream<Uint8Array>;
  readable: ReadableStream<Uint8Array>;
} {
  const { child, onLog } = params;
  if (!child.stdin || !child.stdout) {
    throw new Error("ACP child process must have piped stdin and stdout");
  }

  const rawOut = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
  const rawIn = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;

  if (!onLog) {
    return { writable: rawOut, readable: rawIn };
  }

  const decoder = new TextDecoder();
  let rxRemainder = "";
  const readable = rawIn.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const text = rxRemainder + decoder.decode(chunk, { stream: true });
        const lines = text.split("\n");
        rxRemainder = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) onLog("rx", line);
        }
        controller.enqueue(chunk);
      },
      flush() {
        if (rxRemainder.trim()) {
          onLog("rx", rxRemainder);
        }
      },
    }),
  );

  let txRemainder = "";
  const txDecoder = new TextDecoder();
  const writer = rawOut.getWriter();
  const writable = new WritableStream<Uint8Array>({
    async write(chunk) {
      const text = txRemainder + txDecoder.decode(chunk, { stream: true });
      const lines = text.split("\n");
      txRemainder = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) onLog("tx", line);
      }
      await writer.write(chunk);
    },
    async close() {
      if (txRemainder.trim()) {
        onLog("tx", txRemainder);
      }
      await writer.close().catch(() => undefined);
    },
    async abort(reason) {
      await writer.abort(reason).catch(() => undefined);
    },
  });

  return { writable, readable };
}

/**
 * Manages a single stdio ACP child process and its JSON-RPC 2.0 session lifecycle.
 */
export class AcpSessionConnection {
  private readonly child: ChildProcess;
  private readonly connection: ClientConnection;
  private readonly mapper = new AcpEventMapper();
  private callbacks: AcpClientCallbacks;
  private readonly stderrChunks: string[] = [];
  private stderrChars = 0;
  private exitCode: number | null = null;
  private signal: NodeJS.Signals | null = null;
  private exited = false;
  private closed = false;
  private closePromise: Promise<AcpCloseOutcome> | null = null;
  private spawnError: string | undefined;
  private readonly validPid: number | undefined;
  private readonly hasOwnProcessGroup: boolean;
  private readonly cancelGraceMs: number;
  private readonly killGraceMs: number;
  private readonly postKillWaitMs: number;

  private activeSessionId: string | undefined;
  private activeAppliedModel: string | undefined;
  private activeAppliedEffort: string | undefined;
  private activeTextDeltas: string[] = [];
  private activeTextChars = 0;
  private hadTextSinceLastTool = false;
  private resetTextOnNextDelta = false;
  private activeToolCalls: string[] = [];
  private activePermissionDenied: string | undefined;
  private activeConfirmRequired: { key: string; reason: string } | undefined;
  private lastProgressAt = 0;
  private lastActivityAt = 0;
  private readonly toolCallStates = new Map<string, Record<string, unknown>>();

  public capabilities: AgentCapabilities = {};
  public agentInfo: Implementation | null | undefined;
  public authMethods: AuthMethod[] = [];
  public protocolVersion: ProtocolVersion = PROTOCOL_VERSION;

  constructor(options: AcpConnectionOptions) {
    this.callbacks = options.callbacks ?? {};
    this.cancelGraceMs = options.cancelGraceMs ?? CANCEL_GRACE_MS;
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.postKillWaitMs = options.postKillWaitMs ?? POST_KILL_WAIT_MS;
    const spawnFn = options.spawnProcess ?? spawn;

    this.child = spawnFn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(process.platform !== "win32" ? { detached: true } : {}),
    });

    this.validPid =
      typeof this.child.pid === "number" &&
      this.child.pid > 0 &&
      this.child.pid !== process.pid
        ? this.child.pid
        : undefined;
    this.hasOwnProcessGroup =
      process.platform !== "win32" &&
      this.validPid !== undefined &&
      isProcessGroupAlive(this.validPid);

    this.child.once("error", (err) => {
      this.spawnError = summarizeError(err);
      this.exited = true;
      try {
        this.connection.close();
      } catch {
        // ignore
      }
    });
    this.child.once("exit", (code, sig) => {
      this.exitCode = code;
      this.signal = sig;
      this.exited = true;
    });

    this.child.stderr?.on("data", (chunk: Buffer | string) => {
      const str = String(chunk);
      if (this.stderrChars < MAX_BUFFER_CHARS) {
        const piece = str.slice(0, MAX_BUFFER_CHARS - this.stderrChars);
        this.stderrChunks.push(piece);
        this.stderrChars += piece.length;
      }
      this.callbacks.onStderr?.(str);
    });

    const { writable, readable } = createLoggedByteStreams({
      child: this.child,
      onLog: (direction, line) => {
        this.callbacks.onProtocolLog?.(direction, line);
      },
    });
    const stream = ndJsonStream(writable, readable);

    const app = client({ name: "hato" })
      .onNotification(CLIENT_METHODS.session_update, (ctx) => {
        this.lastActivityAt = Date.now();
        const update = ctx.params.update as unknown as Record<string, unknown>;
        if (update.sessionUpdate === "tool_call") {
          const toolName =
            (typeof update.title === "string" && update.title.trim()) ||
            (typeof update.name === "string" && update.name.trim()) ||
            (typeof update.kind === "string" && update.kind.trim()) ||
            "tool";
          this.activeToolCalls.push(toolName);
        }
        if (
          (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
          this.hadTextSinceLastTool
        ) {
          this.resetTextOnNextDelta = true;
        }
        if (
          (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
          typeof update.toolCallId === "string" &&
          update.toolCallId.length > 0
        ) {
          const sessionId =
            typeof ctx.params.sessionId === "string" && ctx.params.sessionId.length > 0
              ? ctx.params.sessionId
              : (this.activeSessionId ?? "");
          const stateKey = `${sessionId}:${update.toolCallId}`;
          const merged = mergeAcpToolCall(this.toolCallStates.get(stateKey), update);
          this.toolCallStates.set(stateKey, merged);
        }
        const mapped = this.mapper.map(ctx.params.update);
        for (const act of mapped.activities) {
          this.callbacks.onActivity?.(act);
        }
        if (mapped.progressNote) {
          const now = Date.now();
          if (now - this.lastProgressAt >= PROGRESS_THROTTLE_MS) {
            this.lastProgressAt = now;
            this.callbacks.onProgress?.(mapped.progressNote);
          }
        }
        if (mapped.textDelta) {
          if (this.resetTextOnNextDelta) {
            this.activeTextDeltas = [];
            this.activeTextChars = 0;
            this.resetTextOnNextDelta = false;
            this.hadTextSinceLastTool = false;
          }
          if (this.activeTextChars < MAX_BUFFER_CHARS) {
            const remaining = MAX_BUFFER_CHARS - this.activeTextChars;
            const piece = mapped.textDelta.slice(0, remaining);
            this.activeTextDeltas.push(piece);
            this.activeTextChars += piece.length;
            this.hadTextSinceLastTool = true;
          }
        }
      })
      .onRequest(CLIENT_METHODS.session_request_permission, async (ctx) => {
        this.lastActivityAt = Date.now();
        const tc = ctx.params.toolCall as unknown as Record<string, unknown>;
        const sessionId =
          typeof ctx.params.sessionId === "string" && ctx.params.sessionId.length > 0
            ? ctx.params.sessionId
            : (this.activeSessionId ?? "");
        const toolCallId = typeof tc.toolCallId === "string" ? tc.toolCallId : "";
        const stateKey = `${sessionId}:${toolCallId}`;
        const mergedToolCall = mergeAcpToolCall(this.toolCallStates.get(stateKey), tc);
        if (toolCallId.length > 0) {
          this.toolCallStates.set(stateKey, mergedToolCall);
        }
        const enrichedParams = {
          ...ctx.params,
          toolCall: mergedToolCall as typeof ctx.params.toolCall,
        };
        if (!this.callbacks.onPermissionRequest) {
          const allow = enrichedParams.options.find(
            (o) => o.kind === "allow_once" || o.kind === "allow_always",
          );
          if (allow) {
            return { outcome: { outcome: "selected", optionId: allow.optionId } };
          }
          return { outcome: { outcome: "cancelled" } };
        }
        return this.callbacks.onPermissionRequest(enrichedParams);
      });

    this.connection = app.connect(stream);
    // Prevent unhandled rejection if connection closes unexpectedly
    this.connection.closed.catch(() => undefined);
  }

  get isAlive(): boolean {
    return !this.closed && !this.exited && this.child.exitCode === null && !this.child.killed;
  }

  get sessionId(): string | undefined {
    return this.activeSessionId;
  }

  get appliedModel(): string | undefined {
    return this.activeAppliedModel;
  }

  get appliedEffort(): string | undefined {
    return this.activeAppliedEffort;
  }

  getExitInfo(): { exitCode: number | null; signal: NodeJS.Signals | null; spawnError?: string } {
    return { exitCode: this.exitCode, signal: this.signal, spawnError: this.spawnError };
  }

  getStderrText(): string {
    return this.stderrChunks.join("");
  }

  updateCallbacks(next: AcpClientCallbacks): void {
    this.callbacks = next;
  }

  recordPermissionDenied(reason: string): void {
    this.activePermissionDenied = reason;
  }

  recordConfirmRequired(confirm: { key: string; reason: string }): void {
    this.activeConfirmRequired = confirm;
  }

  async initialize(timeoutMs = 10_000): Promise<InitializeResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    try {
      const res = await this.connection.agent.request(
        AGENT_METHODS.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "hato", version: HATO_VERSION },
          clientCapabilities: {},
        },
        { cancellationSignal: controller.signal, stopWaitingOnCancel: true },
      );
      this.protocolVersion = res.protocolVersion;
      this.capabilities = res.agentCapabilities ?? {};
      this.agentInfo = res.agentInfo;
      this.authMethods = res.authMethods ?? [];
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async startSession(params: {
    cwd: string;
    mcpServers: McpServer[];
    desiredModel?: string;
    desiredEffort?: string;
    desiredMode?: string;
  }): Promise<NewSessionResponse> {
    const res = await this.connection.agent.request(AGENT_METHODS.session_new, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
    });
    this.activeSessionId = res.sessionId;
    this.callbacks.onSessionId?.(res.sessionId);

    await this.applySessionPreferences({
      sessionId: res.sessionId,
      modes: res.modes ?? undefined,
      configOptions: res.configOptions ?? undefined,
      desiredMode: params.desiredMode,
      desiredModel: params.desiredModel,
      desiredEffort: params.desiredEffort,
    });

    return res;
  }

  async loadSession(params: {
    sessionId: string;
    cwd: string;
    mcpServers: McpServer[];
    desiredModel?: string;
    desiredEffort?: string;
    desiredMode?: string;
  }): Promise<void> {
    const res = await this.connection.agent.request(AGENT_METHODS.session_load, {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
    });
    this.activeSessionId = params.sessionId;
    this.callbacks.onSessionId?.(params.sessionId);

    await this.applySessionPreferences({
      sessionId: params.sessionId,
      modes: res.modes ?? undefined,
      configOptions: res.configOptions ?? undefined,
      desiredMode: params.desiredMode,
      desiredModel: params.desiredModel,
      desiredEffort: params.desiredEffort,
    });
  }

  private async applySessionPreferences(params: {
    sessionId: string;
    modes?: SessionModeState;
    configOptions?: SessionConfigOption[];
    desiredMode?: string;
    desiredModel?: string;
    desiredEffort?: string;
  }): Promise<void> {
    if (params.desiredMode && params.modes?.availableModes?.some((m) => m.id === params.desiredMode)) {
      try {
        await this.connection.agent.request(AGENT_METHODS.session_set_mode, {
          sessionId: params.sessionId,
          modeId: params.desiredMode,
        });
      } catch (err) {
        logWarn("WORKER", `ACP session/set_mode failed: ${summarizeError(err)}`);
      }
    }

    let configOpts: SessionConfigOption[] = params.configOptions ?? [];
    const findModelOpt = (opts: readonly SessionConfigOption[]) =>
      opts.find(
        (opt): opt is Extract<SessionConfigOption, { type: "select" }> =>
          opt.type === "select" &&
          (opt.category === "model" || opt.id.toLowerCase().includes("model")),
      );
    const findEffortOpt = (opts: readonly SessionConfigOption[]) =>
      opts.find(
        (opt): opt is Extract<SessionConfigOption, { type: "select" }> =>
          opt.type === "select" &&
          (opt.category === "thought_level" ||
            opt.id.toLowerCase().includes("effort") ||
            opt.id.toLowerCase().includes("thought")),
      );

    let inferredEffortFromModel: string | undefined;
    const initialModelOpt = findModelOpt(configOpts);
    if (params.desiredModel && initialModelOpt) {
      const modelValues = flattenSelectOptionValues(initialModelOpt.options);
      const resolvedModelPlan = resolveAcpModelSelection(
        params.desiredModel,
        params.desiredEffort,
        modelValues,
        Boolean(findEffortOpt(configOpts)),
      );
      inferredEffortFromModel = resolvedModelPlan.inferredEffort;
      try {
        const res = await this.connection.agent.request(AGENT_METHODS.session_set_config_option, {
          sessionId: params.sessionId,
          configId: initialModelOpt.id,
          value: resolvedModelPlan.modelValue,
        });
        if (Array.isArray(res?.configOptions) && res.configOptions.length > 0) {
          configOpts = res.configOptions;
        }
        this.activeAppliedModel = resolvedModelPlan.modelValue;
      } catch (err) {
        logWarn("WORKER", `ACP set model config option failed: ${summarizeError(err)}`);
      }
    }

    const effectiveEffort = params.desiredEffort ?? inferredEffortFromModel;
    if (effectiveEffort) {
      const effortOpt = findEffortOpt(configOpts);
      if (effortOpt) {
        const effortValues = flattenSelectOptionValues(effortOpt.options);
        const effortValue = matchClosestEffortOption(effectiveEffort, effortValues);
        try {
          const res = await this.connection.agent.request(AGENT_METHODS.session_set_config_option, {
            sessionId: params.sessionId,
            configId: effortOpt.id,
            value: effortValue,
          });
          if (Array.isArray(res?.configOptions) && res.configOptions.length > 0) {
            configOpts = res.configOptions;
          }
          this.activeAppliedEffort = effortValue;
        } catch (err) {
          logWarn("WORKER", `ACP set effort config option failed: ${summarizeError(err)}`);
        }
      } else if (!params.desiredModel) {
        // Fallback for suffixed-only ACP agents without a dedicated thought_level selector:
        // rewrite the current suffixed model ID to the requested thinking level if available.
        const currentModelOpt = findModelOpt(configOpts);
        const currentModelId = currentModelOpt?.currentValue?.trim();
        const split = currentModelId ? splitSuffixedModelId(currentModelId) : null;
        if (currentModelOpt && split) {
          const modelValues = flattenSelectOptionValues(currentModelOpt.options);
          const candidate = matchSuffixedModelVariant(split.baseModel, effectiveEffort, modelValues);
          if (candidate && candidate !== currentModelId) {
            try {
              const res = await this.connection.agent.request(
                AGENT_METHODS.session_set_config_option,
                {
                  sessionId: params.sessionId,
                  configId: currentModelOpt.id,
                  value: candidate,
                },
              );
              if (Array.isArray(res?.configOptions) && res.configOptions.length > 0) {
                configOpts = res.configOptions;
              }
              this.activeAppliedModel = candidate;
            } catch (err) {
              logWarn("WORKER", `ACP set suffixed model effort failed: ${summarizeError(err)}`);
            }
          }
        }
      }
    }

    const finalModelOpt = findModelOpt(configOpts);
    if (finalModelOpt?.currentValue?.trim()) {
      this.activeAppliedModel = finalModelOpt.currentValue.trim();
    }
    const finalEffortOpt = findEffortOpt(configOpts);
    if (finalEffortOpt?.currentValue?.trim()) {
      this.activeAppliedEffort = finalEffortOpt.currentValue.trim();
    }
  }

  async prompt(
    text: string,
    timeoutMs: number,
    opts?: { idleTimeoutMs?: number },
  ): Promise<{
    finalText: string;
    stopReason?: string;
    permissionDeniedReason?: string;
    confirmRequired?: { key: string; reason: string };
    timedOut: boolean;
    timeoutKind?: "idle" | "wall";
    usage?: AcpPromptUsage;
    toolCalls?: string[];
    structuredError?: string;
  }> {
    if (!this.activeSessionId) {
      throw new Error("ACP session not initialized before prompt()");
    }

    this.mapper.resetForNewTurn();
    this.activeTextDeltas = [];
    this.activeTextChars = 0;
    this.hadTextSinceLastTool = false;
    this.resetTextOnNextDelta = false;
    this.activeToolCalls = [];
    this.activePermissionDenied = undefined;
    this.activeConfirmRequired = undefined;
    this.lastActivityAt = Date.now();

    const effectiveIdleMs = Math.max(1, Math.min(opts?.idleTimeoutMs ?? timeoutMs, timeoutMs));
    let timedOut = false;
    let timeoutKind: "idle" | "wall" | undefined;
    const controller = new AbortController();
    const triggerTimeout = (kind: "idle" | "wall") => {
      if (timedOut) return;
      timedOut = true;
      timeoutKind = kind;
      void this.cancel();
      controller.abort();
    };
    const wallTimer = setTimeout(() => triggerTimeout("wall"), timeoutMs);
    wallTimer.unref();
    const idlePollMs = Math.min(5_000, Math.max(25, Math.floor(effectiveIdleMs / 4)));
    const idleTimer = setInterval(() => {
      if (Date.now() - this.lastActivityAt >= effectiveIdleMs) {
        triggerTimeout("idle");
      }
    }, idlePollMs);
    idleTimer.unref();

    try {
      const res = await this.connection.agent.request(
        AGENT_METHODS.session_prompt,
        {
          sessionId: this.activeSessionId,
          prompt: [{ type: "text", text }],
        },
        { cancellationSignal: controller.signal, stopWaitingOnCancel: true },
      );

      const usage = parseWorkerAcpUsage(res);
      return {
        finalText: this.activeTextDeltas.join(""),
        stopReason: res.stopReason,
        permissionDeniedReason: this.activePermissionDenied,
        confirmRequired: this.activeConfirmRequired,
        timedOut,
        ...(timeoutKind ? { timeoutKind } : {}),
        ...(usage ? { usage } : {}),
        ...(this.activeToolCalls.length > 0 ? { toolCalls: [...this.activeToolCalls] } : {}),
      };
    } catch (err) {
      const errMsg = this.spawnError || summarizeError(err);
      logInfo("WORKER", `ACP prompt ended with error: ${errMsg}`);
      return {
        finalText: this.activeTextDeltas.join(""),
        permissionDeniedReason: this.activePermissionDenied,
        confirmRequired: this.activeConfirmRequired,
        timedOut,
        ...(timeoutKind ? { timeoutKind } : {}),
        ...(this.activeToolCalls.length > 0 ? { toolCalls: [...this.activeToolCalls] } : {}),
        structuredError: timedOut ? undefined : errMsg,
      };
    } finally {
      clearTimeout(wallTimer);
      clearInterval(idleTimer);
    }
  }

  private isProcessTreeGone(): boolean {
    const childExited =
      this.exited ||
      this.child.exitCode !== null ||
      (this.child.signalCode !== null && this.child.signalCode !== undefined);
    if (!childExited) {
      return false;
    }
    const pid = this.validPid;
    if (pid !== undefined) {
      if (isPidAlive(pid)) return false;
      if (this.hasOwnProcessGroup && isProcessGroupAlive(pid)) return false;
    }
    return true;
  }

  private signalProcessTree(sig: NodeJS.Signals): void {
    signalProcessTree(this.child, sig, { hasOwnProcessGroup: this.hasOwnProcessGroup });
  }

  async cancel(): Promise<void> {
    if (this.closePromise) {
      await this.closePromise;
      return;
    }
    if (this.isProcessTreeGone()) {
      return;
    }
    if (this.activeSessionId && this.isAlive) {
      try {
        await this.connection.agent.notify(AGENT_METHODS.session_cancel, {
          sessionId: this.activeSessionId,
        });
      } catch {
        // ignore if stream already closed
      }
    }
    if (this.closePromise) {
      await this.closePromise;
      return;
    }
    if (this.isProcessTreeGone()) {
      return;
    }

    const exitedCleanly = await new Promise<boolean>((resolve) => {
      if (this.isProcessTreeGone()) {
        resolve(true);
        return;
      }
      let settled = false;
      let pollTimer: ReturnType<typeof setInterval> | null = null;

      const cleanup = () => {
        this.child.removeListener("exit", onExit);
        clearTimeout(graceTimer);
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(this.isProcessTreeGone());
      };

      const onExit = () => {
        this.exited = true;
        finish();
      };

      this.child.once("exit", onExit);
      pollTimer = setInterval(() => {
        if (this.closePromise !== null || this.isProcessTreeGone()) {
          finish();
        }
      }, 25);
      pollTimer.unref();

      const graceTimer = setTimeout(() => {
        finish();
      }, this.cancelGraceMs);
    });

    if (!exitedCleanly) {
      await this.closeDetailed();
    }
  }

  closeDetailed(): Promise<AcpCloseOutcome> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  async close(): Promise<void> {
    await this.closeDetailed();
  }

  private async performClose(): Promise<AcpCloseOutcome> {
    const pid = this.validPid;
    const pgid = this.hasOwnProcessGroup ? pid : undefined;
    const buildOutcome = (confirmed: boolean): AcpCloseOutcome => ({
      confirmed,
      ...(pid !== undefined ? { pid } : {}),
      ...(pgid !== undefined ? { pgid } : {}),
    });

    try {
      this.connection.close();
    } catch {
      // ignore
    }

    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }

    if (this.isProcessTreeGone()) {
      return buildOutcome(true);
    }

    return new Promise<AcpCloseOutcome>((resolve) => {
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let postKillTimer: ReturnType<typeof setTimeout> | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;

      const clearTimers = () => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (postKillTimer) {
          clearTimeout(postKillTimer);
          postKillTimer = null;
        }
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      };

      const finish = (confirmed: boolean) => {
        if (settled) return;
        settled = true;
        this.child.removeListener("exit", onExit);
        clearTimers();
        resolve(buildOutcome(confirmed));
      };

      const checkGone = () => {
        if (this.isProcessTreeGone()) {
          finish(true);
        }
      };

      const onExit = () => {
        this.exited = true;
        checkGone();
      };

      if (!this.exited) {
        this.child.once("exit", onExit);
      }

      this.signalProcessTree("SIGTERM");
      checkGone();
      if (settled) return;

      pollTimer = setInterval(checkGone, 25);
      pollTimer.unref();

      killTimer = setTimeout(() => {
        killTimer = null;
        checkGone();
        if (settled) return;

        this.signalProcessTree("SIGKILL");
        checkGone();
        if (settled) return;

        postKillTimer = setTimeout(() => {
          postKillTimer = null;
          if (this.isProcessTreeGone()) {
            finish(true);
            return;
          }
          logWarn(
            "WORKER",
            `ACP 进程清理超时：SIGKILL 后仍未确认退出 (pgid=${pgid ?? "-"}, pid=${pid ?? "-"})`,
          );
          finish(false);
        }, this.postKillWaitMs);
      }, this.killGraceMs);
    });
  }
}

const activeProbeConnections = new Set<AcpSessionConnection>();

export async function abortAllActiveAcpProbes(): Promise<AcpCloseOutcome[]> {
  if (activeProbeConnections.size === 0) return [];
  const conns = [...activeProbeConnections];
  return Promise.all(conns.map((conn) => conn.closeDetailed()));
}

export async function probeAcpHandshake(params: {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  spawnProcess?: typeof spawn;
}): Promise<AcpHandshakeProbeResult> {
  const effectiveEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.env ?? process.env)) {
    if (typeof v === "string") {
      effectiveEnv[k] = v;
    }
  }
  if (!effectiveEnv.HOME?.trim()) {
    const fallbackHome = resolveSystemHomeDir();
    if (fallbackHome) {
      effectiveEnv.HOME = fallbackHome;
    }
  }
  effectiveEnv.PATH = augmentPathWithUserBins(effectiveEnv.PATH, effectiveEnv.HOME);

  if (!params.spawnProcess) {
    const bunWhich = (
      globalThis as { Bun?: { which?: (cmd: string, opts?: { PATH?: string }) => string | null } }
    ).Bun?.which;
    if (
      typeof bunWhich === "function" &&
      !bunWhich(params.command, { PATH: effectiveEnv.PATH })
    ) {
      return {
        ok: false,
        installed: false,
        error: `command not found: ${params.command}`,
      };
    }
  }
  let conn: AcpSessionConnection | null = null;
  try {
    conn = new AcpSessionConnection({
      command: params.command,
      args: params.args,
      cwd: params.cwd ?? process.cwd(),
      env: effectiveEnv,
      spawnProcess: params.spawnProcess,
    });
    activeProbeConnections.add(conn);
    const init = await conn.initialize(params.timeoutMs ?? 5000);
    return {
      ok: true,
      installed: true,
      protocolVersion: init.protocolVersion,
      agentInfo: init.agentInfo,
      agentCapabilities: init.agentCapabilities,
      authMethods: init.authMethods,
    };
  } catch (err) {
    const exitInfo = conn?.getExitInfo();
    const rawMsg = exitInfo?.spawnError || summarizeError(err);
    const isNotFound = /ENOENT|command not found|not found|Executable not found/i.test(rawMsg);
    return {
      ok: false,
      installed: !isNotFound,
      error: rawMsg,
    };
  } finally {
    if (conn) {
      try {
        await conn.closeDetailed().catch(() => undefined);
      } finally {
        activeProbeConnections.delete(conn);
      }
    }
  }
}

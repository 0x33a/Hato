
import type { BrowserRuntime } from "../../browser/runtime.js";
import type { HatoConfig } from "../../config/app.js";
import type { ScopedProxyRouter } from "../../config/proxy.js";
import type { WorkerThinkingLevel } from "../../contracts/worker.js";
import type { HatoRepository } from "../../db/repo.js";
import type { MemoryStore } from "../../memory/store.js";
import type { SelfConfigDeps, SelfConfigDiffEntry, SelfConfigInput, SelfConfigTier } from "../self-config.js";
import type { AnyAgentTool } from "../../contracts/agent-tool.js";

export interface PersonaReadOnlyToolsParams {
  repo: HatoRepository;
  canonicalUserId: string;
  getTimezone: () => string;
  getOriginChannel?: () => "tg" | "qq" | "app";
  getHatoConfig: () => HatoConfig;
  proxyRouter: ScopedProxyRouter;
  browserRuntime?: BrowserRuntime;
  getMemoryStore?: () => MemoryStore | null;
  selfConfigDeps?: SelfConfigDeps;
  enableReadSkillTool?: boolean;
  extraTools?: readonly AnyAgentTool[];
  onBeforeInspectTickets?: (input: { ticketId?: string; includeDetails: boolean }) => string | null;
  onBeforeWebTool?: (toolName: "web_search" | "web_fetch") => string | null;
  onAfterWebTool?: (toolName: "web_search" | "web_fetch", ok: boolean) => void;
  onDelegate?: (input: {
    hint: string;
    urgency?: "normal" | "high";
    deliverFiles?: boolean;
    mcpServers?: string[];
    model?: string;
    thinkingLevel?: WorkerThinkingLevel;
  }) => {
    ticketId: string;
    status: string;
  };
  workerMcpServers?: Array<{ name: string; description: string; transport: string }>;
  workerModelSummary?: string;
  onImageGen?: (input: {
    prompt: string;
    model?: string;
    size?: string;
    quality?: string;
    outputFormat?: string;
    frameCount?: number;
    frameDurationMs?: number;
    n?: number;
    filename?: string;
    referenceImagePaths?: string[];
    deliverFiles?: boolean;
  }) => {
    ticketId: string;
    status: string;
  };
  onCancelTicket?: (input: { ticketId?: string }) => Promise<{
    stopped: Array<{ id: string; briefTitle: string }>;
    message: string;
  }>;
  onSendFile?: (input: {
    path: string;
    caption?: string;
    channel?: "current" | "tg" | "qq" | "app";
    signal?: AbortSignal;
  }) => Promise<{
    ok: boolean;
    message: string;
  }>;
  onSendMessage?: (input: {
    channel: "tg" | "qq" | "app";
    text?: string;
    filePath?: string;
    caption?: string;
    signal?: AbortSignal;
  }) => Promise<{
    ok: boolean;
    message: string;
  }>;
  onRequestSensitiveFileConfirm?: (input: {
    channel: "current" | "tg" | "qq" | "app";
    path: string;
    caption?: string;
    text?: string;
  }) => Promise<{
    ok: boolean;
    ticketId?: string;
    message: string;
  }>;
  onRequestSelfConfigConfirm?: (input: {
    action: SelfConfigInput;
    summaryTitle: string;
    promptText: string;
    tier?: SelfConfigTier;
    diff?: SelfConfigDiffEntry[];
  }) => Promise<{
    ok: boolean;
    ticketId: string;
    message: string;
  }>;
  onStickerSearch?: (input: {
    query: string;
    emotion?: string;
    limit?: number;
  }) => Promise<string>;
  onSendSticker?: (input: {
    stickerId: string;
    channel?: "current" | "tg" | "qq";
  }) => Promise<{ ok: boolean; message: string }>;
  onStickerSave?: (input: {
    path?: string;
    packUrl?: string;
    note?: string;
    source?: "user_send" | "auto_save";
  }) => Promise<{ ok: boolean; message: string }>;
  onStickerCollect?: (input: {
    action: "start" | "stop" | "status";
  }) => Promise<{ ok: boolean; message: string }>;
  onNotebookSave?: (input: {
    summary: string;
    reason: string;
    title?: string;
    content?: string;
    imagePath?: string;
    tags?: string[];
  }) => Promise<{ ok: boolean; message: string; entryId?: string }>;
  onNotebookSearch?: (input: {
    query?: string;
    kind?: "all" | "text" | "image" | "mixed";
    limit?: number;
  }) => Promise<string>;
  onNotebookRead?: (input: {
    entryId: string;
  }) => Promise<{ ok: boolean; text: string; imagePath?: string | null }>;
  onNotebookManage?: (input: {
    action: "update" | "delete";
    entryId: string;
    title?: string;
    summary?: string;
    reason?: string;
    content?: string;
    tags?: string[];
    imagePath?: string;
    removeImage?: boolean;
  }) => Promise<{ ok: boolean; message: string }>;
  onBotProfile?: (input: {
    platform: "tg" | "qq";
    action: "inspect" | "update" | "remove_avatar";
    name?: string;
    description?: string;
    shortDescription?: string;
    avatarPath?: string;
  }) => Promise<{ ok: boolean; message: string; details?: Record<string, unknown> }>;
  onRenderMarkdownImage?: (input: {
    markdown: string;
    theme?: "light" | "dark";
    caption?: string;
  }) => Promise<{ ok: boolean; message: string; bytes?: number }>;
  onSetThinkingLevel?: (input: {
    level: string;
    slot?: string;
    scope?: "persist" | "turn";
    reason?: string;
  }) =>
    | {
        ok: boolean;
        slot: string;
        requested: string;
        effective: string;
        scope: "persist" | "turn";
        reasoningSupported: boolean;
        error?: string;
      }
    | Promise<{
        ok: boolean;
        slot: string;
        requested: string;
        effective: string;
        scope: "persist" | "turn";
        reasoningSupported: boolean;
        error?: string;
      }>;
  onMemoryRecalled?: (ids: string[]) => void;
  onBeforeToolExecute?: (toolName: string, input: unknown) => Promise<void>;
}

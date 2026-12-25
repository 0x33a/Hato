import type {
  ConfirmActionOutcome,
  TicketAbortOutcome,
  TicketSummary,
} from "../lib/ticket-toasts.js";

export interface StoredMessageRecord {
  id: string;
  canonicalUserId: string;
  channel: string;
  role: "user" | "assistant" | "system" | "executed_event";
  content: string;
  bubbles?: string[];
  images?: string[];
  createdAt: number;
}

export interface AbortTicketResponse {
  ok: boolean;
  outcome?: TicketAbortOutcome;
  message: string;
}

export interface ConfirmTicketResponse {
  ok: boolean;
  outcome?: ConfirmActionOutcome;
  message: string;
}

export type WorkerActivityKind =
  | "lifecycle"
  | "command"
  | "tool"
  | "assistant"
  | "stderr"
  | "error";

export interface WorkerActivityItem {
  id: string;
  stepKey?: string;
  ticketId: string;
  seq: number;
  timestamp: number;
  updatedAt: number;
  kind: WorkerActivityKind;
  state: "running" | "done" | "error";
  title: string;
  command?: string;
  output?: string;
  exitCode?: number | null;
  durationMs?: number;
  text?: string;
}

export type TicketStreamEvent =
  | { type: "snapshot"; ticket: TicketSummary; items: WorkerActivityItem[] }
  | { type: "item"; item: WorkerActivityItem }
  | { type: "ticket"; ticket: TicketSummary };

export interface ChatSessionRecord {
  id: string;
  canonicalUserId: string;
  title: string;
  summaryText: string;
  startedAt: number;
  endedAt: number;
  messageCount: number;
  traceCount: number;
  createdAt: number;
}

export interface SessionMessagesResponse {
  ok: boolean;
  canonicalUserId: string;
  readonly: true;
  session?: ChatSessionRecord | null;
  summaryText: string;
  compactedUntilTs: number;
  messages: StoredMessageRecord[];
}

export interface AppPairingCodeResponse {
  ok: boolean;
  code: string;
  qr_uri: string;
  server_pubkey_fp: string;
  expires_at: number;
  label: string;
}

export interface AppPairedDeviceRecord {
  device_id: string;
  name: string;
  platform: string;
  key_fingerprint: string;
  online: boolean;
  last_seen_at: number;
  created_at: number;
}

export interface BrowserTabInfo {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserStatus {
  open: boolean;
  busy: boolean;
  pendingTakeover: boolean;
  takeoverReason: string | null;
  displayMode: "xvfb" | "headed" | "headless" | "closed";
  xvfbDisplay: string | null;
  proxyKey: string | null;
  url: string | null;
  title: string | null;
  viewport: { width: number; height: number };
  tabs: BrowserTabInfo[];
}

export type BrowserStreamEvent =
  | { type: "status"; status: BrowserStatus }
  | { type: "frame"; dataUrl: string; width: number; height: number };

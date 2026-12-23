import {
  Clock,
  Cpu,
  Layers,
} from "lucide-react";
import {
  type TraceStepRecord,
} from "@/api";
import { SLOT_DEFINITIONS } from "../models/types";

export type TimelineMode = "duration" | "turns" | "tokens";
export type InspectorTab = "overview" | "preview" | "raw" | "snapshot" | "timing";
export type LedgerKind = "input" | "recall" | "tool" | "assistant";

export interface LedgerEvent {
  key: string;
  traceId: string;
  turnNumber: number;
  stepNumber?: number;
  kind: LedgerKind;
  slot: string;
  primaryText: string;
  secondaryText?: string;
  meta: string;
  createdAt: number;
  stepData?: TraceStepRecord;
}

export const MODE_OPTIONS: Array<{ id: TimelineMode; label: string; icon: typeof Clock }> = [
  { id: "duration", label: "时长", icon: Clock },
  { id: "turns", label: "轮次", icon: Layers },
  { id: "tokens", label: "Token", icon: Cpu },
];

export const DEFAULT_SLOT_OPTIONS = [
  { value: "__all__", label: "全部调用" },
  ...SLOT_DEFINITIONS.map((slot) => ({
    value: slot.key,
    label: `${slot.key} · ${slot.label}`,
  })),
];

export function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function parseStepsJson(raw: string | null | undefined): TraceStepRecord[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TraceStepRecord[]) : [];
  } catch {
    return [];
  }
}

export interface CuratorJsonPreview {
  persona: Array<{ content?: string; importance?: number; confidence?: number }>;
  tech: Array<{ content?: string; importance?: number; confidence?: number }>;
}

export function tryParseCuratorJson(raw: string): CuratorJsonPreview | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (!Array.isArray(parsed.persona) && !Array.isArray(parsed.tech)) return null;
    return {
      persona: Array.isArray(parsed.persona)
        ? (parsed.persona as CuratorJsonPreview["persona"])
        : [],
      tech: Array.isArray(parsed.tech)
        ? (parsed.tech as CuratorJsonPreview["tech"])
        : [],
    };
  } catch {
    return null;
  }
}

export function singleLine(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

export function safeStringify(value: unknown, pretty = false): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, pretty ? 2 : 0);
  } catch {
    return String(value);
  }
}

export function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Date(ms).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function formatDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Date(ms).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function getKindBadge(kind: LedgerKind, slot: string): { text: string; cls: string } {
  if (kind === "tool") {
    return {
      text: "工具",
      cls: "border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300",
    };
  }
  if (kind === "recall") {
    return {
      text: "记忆",
      cls: "border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
    };
  }
  if (kind === "input") {
    if (slot === "worker") {
      return {
        text: "任务",
        cls: "border-cyan-500/35 bg-cyan-500/15 text-cyan-700 dark:text-cyan-300",
      };
    }
    if (slot === "curator") {
      return {
        text: "整理",
        cls: "border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    }
    return {
      text: "输入",
      cls: "border-sky-500/35 bg-sky-500/15 text-sky-700 dark:text-sky-300",
    };
  }
  return {
    text: "助手",
    cls: "border-violet-500/35 bg-violet-500/15 text-violet-700 dark:text-violet-300",
  };
}

export interface ParsedRecalledMemory {
  key: string;
  bank: string;
  id: string;
  date?: string;
  content: string;
}

export function parseRecalledMemoriesFromSnapshot(
  snapshotText: string | null | undefined,
): ParsedRecalledMemory[] {
  if (!snapshotText) return [];
  const blockMatch = snapshotText.match(/<recalled_memories>\s*([\s\S]*?)\s*<\/recalled_memories>/);
  if (!blockMatch) return [];
  const lines = blockMatch[1].split(/\r?\n/);
  const entries: ParsedRecalledMemory[] = [];
  let current: ParsedRecalledMemory | null = null;

  for (const line of lines) {
    const headerMatch = line.match(
      /^- \[([^:\]\s]+):([^\s\]]+)(?:\s+\((\d{4}-\d{2}-\d{2})\))?\]\s*(.*)$/,
    );
    if (headerMatch) {
      if (current) entries.push(current);
      const bank = headerMatch[1];
      const id = headerMatch[2];
      const date = headerMatch[3];
      const firstLine = headerMatch[4]?.trim() ?? "";
      current = {
        key: `${bank}:${id}`,
        bank,
        id,
        ...(date ? { date } : {}),
        content: firstLine,
      };
    } else if (current && line.trim()) {
      current.content = current.content ? `${current.content}\n${line.trim()}` : line.trim();
    }
  }
  if (current) entries.push(current);
  return entries;
}


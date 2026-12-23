import { formatLocalDateTime } from "../time/clock.js";
import { normalizeOpenLoopList, type CuratorOpenLoopItem } from "./open-loop-extractor.js";

export interface CuratorFactItem {
  fact: string;
  occurredAt?: string;
}

export interface CuratorExtractionOutput {
  persona: CuratorFactItem[];
  tech: CuratorFactItem[];
  openLoops?: CuratorOpenLoopItem[];
}

function isJsonValueStartOrClose(ch: string | undefined): boolean {
  if (!ch) return true;
  return (
    ch === '"' ||
    ch === "{" ||
    ch === "[" ||
    ch === "}" ||
    ch === "]" ||
    ch === "-" ||
    (ch >= "0" && ch <= "9") ||
    ch === "t" ||
    ch === "f" ||
    ch === "n"
  );
}

function nextNonWhitespaceIndex(text: string, fromIndex: number): number {
  let idx = fromIndex;
  while (idx < text.length && /\s/.test(text[idx]!)) {
    idx += 1;
  }
  return idx;
}

/**
 * Conservatively repairs common minor LLM JSON formatting glitches (trailing commas,
 * unescaped inner double quotes inside string literals, or raw newlines inside strings).
 */
export function repairCuratorJson(rawJson: string): string {
  let out = "";
  let inString = false;
  let i = 0;

  while (i < rawJson.length) {
    const ch = rawJson[i]!;
    if (!inString) {
      if (ch === '"') {
        inString = true;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === ",") {
        const nextIdx = nextNonWhitespaceIndex(rawJson, i + 1);
        const nextChar = rawJson[nextIdx];
        if (nextChar === "}" || nextChar === "]") {
          i += 1;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "\\") {
      out += ch;
      if (i + 1 < rawJson.length) {
        out += rawJson[i + 1]!;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "\n") {
      out += "\\n";
      i += 1;
      continue;
    }
    if (ch === "\r") {
      out += "\\r";
      i += 1;
      continue;
    }

    if (ch === '"') {
      const nextIdx = nextNonWhitespaceIndex(rawJson, i + 1);
      const nextChar = rawJson[nextIdx];
      let isClosingQuote = false;
      if (nextChar === undefined || nextChar === "}" || nextChar === "]" || nextChar === ":") {
        isClosingQuote = true;
      } else if (nextChar === ",") {
        const afterCommaIdx = nextNonWhitespaceIndex(rawJson, nextIdx + 1);
        if (isJsonValueStartOrClose(rawJson[afterCommaIdx])) {
          isClosingQuote = true;
        }
      }
      if (isClosingQuote) {
        inString = false;
        out += '"';
      } else {
        out += '\\"';
      }
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

interface CuratorRawExtractionPayload {
  persona?: unknown;
  tech?: unknown;
  open_loops?: unknown;
}

export function parseCuratorExtractionJson(rawText: string): CuratorExtractionOutput {
  const cleaned = stripCodeFence(rawText.trim());
  const jsonText = extractFirstJsonObject(cleaned);
  if (!jsonText) {
    throw new Error("Curator 输出未包含合法 JSON 对象");
  }

  let parsed: CuratorRawExtractionPayload;
  try {
    parsed = JSON.parse(jsonText) as CuratorRawExtractionPayload;
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw err;
    }
    try {
      parsed = JSON.parse(repairCuratorJson(jsonText)) as CuratorRawExtractionPayload;
    } catch {
      throw err;
    }
  }

  return {
    persona: normalizeFactList(parsed.persona),
    tech: normalizeFactList(parsed.tech),
    openLoops: normalizeOpenLoopList(parsed.open_loops),
  };
}

export function normalizeFactList(raw: unknown): CuratorFactItem[] {
  if (!Array.isArray(raw)) return [];
  const out: CuratorFactItem[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    let fact = "";
    let occurredAt: string | undefined;

    if (typeof item === "string") {
      fact = item.trim();
    } else if (item && typeof item === "object") {
      const rec = item as { fact?: unknown; content?: unknown; occurred_at?: unknown };
      if (typeof rec.fact === "string") fact = rec.fact.trim();
      else if (typeof rec.content === "string") fact = rec.content.trim();
      if (typeof rec.occurred_at === "string" && rec.occurred_at.trim()) {
        occurredAt = rec.occurred_at.trim();
      }
    }

    if (!fact) continue;
    const dedupeKey = fact.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ fact, occurredAt });
  }

  return out;
}

export function formatDistilledMemory(item: CuratorFactItem, fallbackStamp: string): string {
  const stamp = item.occurredAt || fallbackStamp;
  if (/^\[\d{4}-\d{2}-\d{2}/.test(item.fact)) {
    return item.fact;
  }
  return `[${stamp}] ${item.fact}`;
}

export function formatFullDateTime(tsMs: number, timeZone: string): string {
  const local = formatLocalDateTime(tsMs, timeZone);
  return `${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")} ${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
}

export function stripCodeFence(text: string): string {
  const match = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1]!.trim() : text;
}

export function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  return text.slice(start, end + 1);
}

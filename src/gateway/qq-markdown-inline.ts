import {
  adjustSplitForUnicode,
  applyLinePrefix,
  findMatchingBacktickRun,
  hardSplitPlain,
  isEscaped,
  isMidSurrogatePair,
} from "./qq-markdown-blocks.js";

const ASCII_PUNCT_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;

const CJK_SENTENCE_END = new Set(["。", "！", "？", "；"]);
const ASCII_SENTENCE_END = new Set([".", "!", "?", ";"]);
const CJK_CLAUSE_END = new Set(["，", "、", "：", "）", "】", "」", "』", "”", "》"]);
const ASCII_CLAUSE_END = new Set([",", ":"]);
const URL_STOP_CHARS = new Set([
  " ", "\t", "\n", "\r", "<", ">", '"', "'",
  "，", "。", "！", "？", "；", "：", "（", "）", "【", "】", "「", "」", "『", "』", "《", "》",
]);

export interface AtomicSpan {
  start: number;
  end: number;
  kind: "code_span" | "link" | "url" | "math" | "escape";
  codeTicks?: string;
}

export interface FormatSpan {
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
  firstNonWs: number;
  lastNonWs: number;
  marker: string;
}

export interface InlineAnalysis {
  atomics: AtomicSpan[];
  formats: FormatSpan[];
}

function skipHorizontalWs(text: string, start: number): number {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  return i;
}

function scanQuotedString(text: string, quoteIdx: number): number {
  const quote = text[quoteIdx]!;
  let i = quoteIdx + 1;
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return -1;
}

function parseLinkDestination(text: string, parenOpenIdx: number): number {
  let i = skipHorizontalWs(text, parenOpenIdx + 1);
  if (i >= text.length) return -1;

  if (text[i] === "<") {
    i += 1;
    while (i < text.length && text[i] !== ">") {
      if (text[i] === "\\" && i + 1 < text.length) i += 2;
      else if (text[i] === "\n") return -1;
      else i += 1;
    }
    if (text[i] !== ">") return -1;
    i = skipHorizontalWs(text, i + 1);
    if (text[i] === ")") return i + 1;
    if (text[i] === '"' || text[i] === "'") {
      const qEnd = scanQuotedString(text, i);
      if (qEnd === -1) return -1;
      i = skipHorizontalWs(text, qEnd);
      if (text[i] === ")") return i + 1;
    }
    return -1;
  }

  let parenDepth = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "\n" && text[i + 1] === "\n") return -1;
    if ((ch === '"' || ch === "'") && i > parenOpenIdx + 1 && /\s/.test(text[i - 1]!)) {
      const qEnd = scanQuotedString(text, i);
      if (qEnd === -1) return -1;
      i = qEnd;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      if (parenDepth === 0) return i + 1;
      parenDepth -= 1;
    }
    i += 1;
  }
  return -1;
}

function parseMarkdownLinkOrImage(text: string, start: number): number {
  const isImage = text[start] === "!" && text[start + 1] === "[";
  const bracketOpen = isImage ? start + 1 : start;
  if (text[bracketOpen] !== "[") return -1;

  if (!isImage && text[bracketOpen + 1] === "^") {
    let k = bracketOpen + 2;
    while (k < text.length && /[A-Za-z0-9_-]/.test(text[k]!)) k += 1;
    if (k > bracketOpen + 2 && text[k] === "]" && text[k + 1] !== "(" && text[k + 1] !== "[") return k + 1;
  }

  let i = bracketOpen + 1;
  let bracketClose = -1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "\n" && text[i + 1] === "\n") return -1;
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen += 1;
      const closed = findMatchingBacktickRun(text, i + tickLen, tickLen);
      i = closed !== -1 ? closed : i + tickLen;
      continue;
    }
    if (!isImage && ch === "!" && text[i + 1] === "[") {
      const nestedEnd = parseMarkdownLinkOrImage(text, i);
      if (nestedEnd === -1) return -1;
      i = nestedEnd;
      continue;
    }
    if (ch === "[") return -1;
    if (ch === "]") {
      bracketClose = i;
      break;
    }
    i += 1;
  }

  if (bracketClose === -1) return -1;
  const afterClose = bracketClose + 1;
  if (text[afterClose] === "(") return parseLinkDestination(text, afterClose);
  if (text[afterClose] === "[") {
    let j = afterClose + 1;
    while (j < text.length) {
      if (text[j] === "\\" && j + 1 < text.length) j += 2;
      else if (text[j] === "\n" || text[j] === "[") return -1;
      else if (text[j] === "]") return j + 1;
      else j += 1;
    }
  }
  return -1;
}

function parseBareUrl(text: string, start: number): number {
  if (!text.startsWith("https://", start) && !text.startsWith("http://", start)) return -1;
  if (start > 0 && /[A-Za-z0-9]/.test(text[start - 1]!)) return -1;
  let i = start;
  let parenBalance = 0;
  while (i < text.length && !URL_STOP_CHARS.has(text[i]!)) {
    if (text[i] === "(") parenBalance += 1;
    else if (text[i] === ")") {
      if (parenBalance === 0) break;
      parenBalance -= 1;
    }
    i += 1;
  }
  while (i > start && ".,;:!?]}".includes(text[i - 1]!)) i -= 1;
  return i > start + (text.startsWith("https://", start) ? 8 : 7) ? i : -1;
}

function scanInlineMathEnd(text: string, start: number, doubleDollar: boolean): number {
  if (doubleDollar) {
    for (let j = start + 2; j + 1 < text.length; j++) {
      if (text[j] === "\\" && j + 1 < text.length) {
        j += 1;
        continue;
      }
      if (text[j] === "$" && text[j + 1] === "$") return j > start + 2 ? j + 2 : -1;
    }
    return -1;
  }
  for (let j = start + 1; j < text.length; j++) {
    if (text[j] === "\\" && j + 1 < text.length) {
      j += 1;
      continue;
    }
    if (text[j] === "$") {
      if (text[j + 1] === "$") {
        j += 1;
        continue;
      }
      const nextCh = j + 1 < text.length ? text[j + 1]! : "";
      if (!/\s/.test(text[j - 1]!) && !/[0-9]/.test(nextCh)) return j + 1;
    }
  }
  return -1;
}

export function analyzeInline(text: string): InlineAnalysis {
  const atomics: AtomicSpan[] = [];
  const tokens: Array<{ pos: number; len: number; char: "*" | "_" | "~"; canOpen: boolean; canClose: boolean }> = [];
  const unmatchedTickLens = new Set<number>();
  let noClosingDoubleDollar = false;
  let noClosingSingleDollar = false;

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (ch === "\\" && i + 1 < text.length && ASCII_PUNCT_RE.test(text[i + 1]!)) {
      atomics.push({ start: i, end: i + 2, kind: "escape" });
      i += 2;
      continue;
    }

    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen += 1;
      if (!unmatchedTickLens.has(tickLen)) {
        const closeEnd = findMatchingBacktickRun(text, i + tickLen, tickLen);
        if (closeEnd !== -1) {
          atomics.push({ start: i, end: closeEnd, kind: "code_span", codeTicks: "`".repeat(tickLen) });
          i = closeEnd;
          continue;
        }
        unmatchedTickLens.add(tickLen);
      }
      i += tickLen;
      continue;
    }

    if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
      const linkEnd = parseMarkdownLinkOrImage(text, i);
      if (linkEnd !== -1) {
        atomics.push({ start: i, end: linkEnd, kind: "link" });
        i = linkEnd;
        continue;
      }
    }

    if (ch === "<") {
      const am = /^<(?:https?:\/\/|mailto:)[^\s<>]+>/i.exec(text.slice(i));
      if (am) {
        atomics.push({ start: i, end: i + am[0].length, kind: "url" });
        i += am[0].length;
        continue;
      }
    }

    if (ch === "h" && (text.startsWith("https://", i) || text.startsWith("http://", i))) {
      const urlEnd = parseBareUrl(text, i);
      if (urlEnd !== -1) {
        atomics.push({ start: i, end: urlEnd, kind: "url" });
        i = urlEnd;
        continue;
      }
    }

    if (ch === "$") {
      if (text[i + 1] === "$") {
        if (!noClosingDoubleDollar) {
          const closeEnd = scanInlineMathEnd(text, i, true);
          if (closeEnd !== -1) {
            atomics.push({ start: i, end: closeEnd, kind: "math" });
            i = closeEnd;
            continue;
          }
          noClosingDoubleDollar = true;
        }
        i += 2;
        continue;
      }
      if (
        !noClosingSingleDollar &&
        i + 1 < text.length &&
        !/\s/.test(text[i + 1]!) &&
        text[i + 1] !== "$" &&
        (i === 0 || !/[0-9\\]/.test(text[i - 1]!))
      ) {
        const closeEnd = scanInlineMathEnd(text, i, false);
        if (closeEnd !== -1) {
          atomics.push({ start: i, end: closeEnd, kind: "math" });
          i = closeEnd;
          continue;
        }
        noClosingSingleDollar = true;
      }
      i += 1;
      continue;
    }

    if (ch === "*" || ch === "_" || ch === "~") {
      let run = 1;
      while (i + run < text.length && text[i + run] === ch) run += 1;
      if (ch === "~" ? run === 2 : run >= 1 && run <= 3) {
        const prev = i > 0 ? text[i - 1]! : "";
        const next = i + run < text.length ? text[i + run]! : "";
        const prevIsWs = prev === "" || /\s/.test(prev);
        const nextIsWs = next === "" || /\s/.test(next);
        const canOpen =
          ch === "_"
            ? !nextIsWs && !/[A-Za-z0-9]/.test(prev)
            : ch === "*" && run === 1
              ? !nextIsWs && !(/[0-9]/.test(prev) && /[0-9]/.test(next))
              : !nextIsWs;
        const canClose =
          ch === "_"
            ? !prevIsWs && !/[A-Za-z0-9]/.test(next)
            : ch === "*" && run === 1
              ? !prevIsWs && !(/[0-9]/.test(prev) && /[0-9]/.test(next))
              : !prevIsWs;
        if (canOpen || canClose) tokens.push({ pos: i, len: run, char: ch, canOpen, canClose });
      }
      i += run;
      continue;
    }

    i += 1;
  }

  return { atomics, formats: matchDelimiterTokens(text, tokens) };
}

function matchDelimiterTokens(
  text: string,
  tokens: ReadonlyArray<{ pos: number; len: number; char: "*" | "_" | "~"; canOpen: boolean; canClose: boolean }>,
): FormatSpan[] {
  const formats: FormatSpan[] = [];
  const openStack: Array<{ pos: number; len: number; char: "*" | "_" | "~" }> = [];
  for (const tok of tokens) {
    let remainingPos = tok.pos;
    let remainingLen = tok.len;

    while (remainingLen > 0 && tok.canClose) {
      let matchIdx = -1;
      for (let s = openStack.length - 1; s >= 0; s--) {
        const cand = openStack[s]!;
        if (cand.char !== tok.char) continue;
        if (tok.char === "~" && (cand.len !== 2 || remainingLen !== 2)) continue;
        matchIdx = s;
        break;
      }
      if (matchIdx === -1) break;

      const opener = openStack[matchIdx]!;
      const useLen = Math.min(opener.len, remainingLen);
      const openEnd = opener.pos + opener.len;
      const openStart = openEnd - useLen;
      const closeStart = remainingPos;
      const closeEnd = remainingPos + useLen;

      openStack.length = matchIdx + 1;
      opener.len -= useLen;
      if (opener.len === 0) openStack.pop();
      remainingPos += useLen;
      remainingLen -= useLen;

      const inner = text.slice(openEnd, closeStart);
      const firstRel = inner.search(/\S/);
      if (firstRel !== -1) {
        let lastNonWs = closeStart - 1;
        while (lastNonWs > openEnd + firstRel && /\s/.test(text[lastNonWs]!)) lastNonWs -= 1;
        formats.push({
          openStart,
          openEnd,
          closeStart,
          closeEnd,
          firstNonWs: openEnd + firstRel,
          lastNonWs,
          marker: tok.char.repeat(useLen),
        });
      }
    }

    if (remainingLen > 0 && tok.canOpen) {
      openStack.push({ pos: remainingPos, len: remainingLen, char: tok.char });
    }
  }
  formats.sort((a, b) => a.openStart - b.openStart || b.closeEnd - a.closeEnd);
  return formats;
}

function buildExtraPrefixCosts(text: string, linePrefix: string): Int32Array {
  const costs = new Int32Array(text.length + 1);
  if (!linePrefix) return costs;
  const fullLen = linePrefix.length;
  const emptyLen = linePrefix.trimEnd().length;
  let acc = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      acc += i + 1 >= text.length || text[i + 1] === "\n" ? emptyLen : fullLen;
    }
    costs[i + 1] = acc;
  }
  return costs;
}

function findEnclosingAtomic(atomics: readonly AtomicSpan[], idx: number): AtomicSpan | null {
  let lo = 0;
  let hi = atomics.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = atomics[mid]!;
    if (idx < span.start) hi = mid - 1;
    else if (idx >= span.end) lo = mid + 1;
    else return span;
  }
  return null;
}

function trimEndIdx(text: string, start: number, end: number): number {
  let pos = end;
  while (pos > start && " \t\n".includes(text[pos - 1]!)) pos -= 1;
  return pos;
}

function classifyBreakQuality(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return 4;
  const prev = text[idx - 1]!;
  const cur = text[idx]!;
  if (prev === "\n" || cur === "\n") return 4;
  if (CJK_SENTENCE_END.has(prev) || (ASCII_SENTENCE_END.has(prev) && " \t\n".includes(cur))) return 3;
  if (CJK_CLAUSE_END.has(prev) || (ASCII_CLAUSE_END.has(prev) && " \t\n".includes(cur))) return 2;
  if (" \t".includes(cur) || " \t".includes(prev)) return 2;
  return 1;
}

function wrapCodeSpanPiece(
  rawPiece: string,
  ticks: string,
  reopenPrefix: string,
  closeSuffix: string,
  linePrefix: string,
): string {
  const padded = rawPiece.startsWith("`") || rawPiece.endsWith("`") ? ` ${rawPiece} ` : rawPiece;
  return applyLinePrefix(`${reopenPrefix}${ticks}${padded}${ticks}${closeSuffix}`, linePrefix);
}

function splitGiantCodeSpan(
  codeBody: string,
  ticks: string,
  reopenPrefix: string,
  closeSuffix: string,
  firstLimit: number,
  maxLen: number,
  linePrefix: string,
): { emitted: string[]; remainingBody: string } {
  const emitted: string[] = [];
  let pos = 0;
  let isFirst = true;

  while (pos < codeBody.length) {
    const budget = isFirst ? firstLimit : maxLen;
    const avail = budget - (linePrefix.length + reopenPrefix.length + ticks.length * 2 + closeSuffix.length);
    const remWrapped = wrapCodeSpanPiece(codeBody.slice(pos), ticks, reopenPrefix, closeSuffix, linePrefix);
    if (!isFirst && remWrapped.length <= maxLen) break;
    if (avail < 1) break;

    let end = Math.min(codeBody.length, pos + avail);
    if (end >= codeBody.length) break;

    const minGood = pos + Math.floor(avail * 0.7);
    let bestBreak = -1;
    for (let k = end; k >= minGood; k--) {
      if (isMidSurrogatePair(codeBody, k) || codeBody[k - 1] === "`" || codeBody[k] === "`") continue;
      if (" \t,;/&".includes(codeBody[k - 1]!)) {
        bestBreak = k;
        break;
      }
    }
    if (bestBreak !== -1) {
      end = bestBreak;
    } else {
      end = adjustSplitForUnicode(codeBody, pos, end);
      while (end > pos + 1 && (codeBody[end - 1] === "`" || codeBody[end] === "`")) end -= 1;
      if (end <= pos) end = adjustSplitForUnicode(codeBody, pos, Math.min(codeBody.length, pos + avail));
    }

    let prefixed = wrapCodeSpanPiece(codeBody.slice(pos, end), ticks, reopenPrefix, closeSuffix, linePrefix);
    while (prefixed.length > budget && end > pos + 1) {
      end = adjustSplitForUnicode(codeBody, pos, end - Math.max(1, prefixed.length - budget));
      prefixed = wrapCodeSpanPiece(codeBody.slice(pos, end), ticks, reopenPrefix, closeSuffix, linePrefix);
    }
    if (prefixed.length > budget) {
      // Fallback without space padding when budget is razor-thin.
      prefixed = applyLinePrefix(`${reopenPrefix}${ticks}${codeBody.slice(pos, end)}${ticks}${closeSuffix}`, linePrefix);
    }

    emitted.push(prefixed);
    pos = end;
    isFirst = false;
  }

  return { emitted, remainingBody: codeBody.slice(pos) };
}

export function splitParagraphText(
  para: string,
  firstLimit: number,
  maxLen: number,
  linePrefix = "",
): string[] {
  if (!para) return [];
  const fullPrefixed = applyLinePrefix(para, linePrefix);
  if (fullPrefixed.length <= firstLimit) return [fullPrefixed];

  const { atomics, formats } = analyzeInline(para);
  const extraCosts = buildExtraPrefixCosts(para, linePrefix);
  const prefixedLengthOf = (start: number, end: number): number =>
    linePrefix ? linePrefix.length + (end - start) + (extraCosts[end]! - extraCosts[start]!) : end - start;

  const out: string[] = [];
  let cursor = 0;
  let carried: FormatSpan[] = [];
  let isFirst = true;

  const getActiveSpansAt = (idx: number, trimEnd: number): FormatSpan[] | null => {
    const active: FormatSpan[] = [];
    for (const span of formats) {
      if (span.openStart >= idx) break;
      if (span.closeEnd <= idx) continue;
      if (idx < span.openEnd || idx > span.closeStart) return null;
      if (idx <= span.firstNonWs || idx > span.lastNonWs) return null;
      if (trimEnd <= Math.max(cursor, span.openEnd) || trimEnd <= span.firstNonWs) return null;
      active.push(span);
    }
    return active;
  };

  while (cursor < para.length) {
    const budget = isFirst ? firstLimit : maxLen;
    let activeCarried = carried.filter((s) => s.closeStart > cursor);
    let reopenPrefix = activeCarried.map((s) => s.marker).join("");
    if (linePrefix.length + reopenPrefix.length >= budget) {
      activeCarried = [];
      reopenPrefix = "";
    }

    if (reopenPrefix.length + prefixedLengthOf(cursor, para.length) <= budget) {
      const trimmed = `${reopenPrefix}${para.slice(cursor)}`.trimEnd();
      if (trimmed.length > 0) out.push(applyLinePrefix(trimmed, linePrefix));
      break;
    }

    const availBudget = budget - linePrefix.length - reopenPrefix.length;
    if (availBudget < 1) {
      out.push(...hardSplitPlain(para.slice(cursor), maxLen, linePrefix));
      break;
    }

    const maxRawEnd = Math.min(para.length, cursor + availBudget);
    const cursorAtomic = findEnclosingAtomic(atomics, cursor);

    if (cursorAtomic && cursorAtomic.end > maxRawEnd) {
      const closeSuffix = activeCarried.slice().reverse().map((s) => s.marker).join("");
      const ticks = cursorAtomic.codeTicks;
      if (
        cursorAtomic.kind === "code_span" &&
        ticks &&
        cursor === cursorAtomic.start &&
        linePrefix.length + reopenPrefix.length + ticks.length * 2 + closeSuffix.length + 1 <= budget
      ) {
        const codeBody = para.slice(cursorAtomic.start + ticks.length, cursorAtomic.end - ticks.length);
        const { emitted, remainingBody } = splitGiantCodeSpan(
          codeBody, ticks, reopenPrefix, closeSuffix, budget, maxLen, linePrefix,
        );
        if (emitted.length > 0) {
          out.push(...emitted);
          const afterSpan = para.slice(cursorAtomic.end);
          if (remainingBody.length > 0) {
            const padded = remainingBody.startsWith("`") || remainingBody.endsWith("`") ? ` ${remainingBody} ` : remainingBody;
            out.push(...splitParagraphText(`${reopenPrefix}${ticks}${padded}${ticks}${afterSpan}`, maxLen, maxLen, linePrefix));
          } else if (afterSpan.trim().length > 0 && afterSpan.trim() !== closeSuffix) {
            out.push(...splitParagraphText(`${reopenPrefix}${afterSpan}`, maxLen, maxLen, linePrefix));
          }
          break;
        }
      }

      if (cursorAtomic.end - cursorAtomic.start > maxLen - linePrefix.length - reopenPrefix.length - closeSuffix.length) {
        const sliceAvail = budget - linePrefix.length - reopenPrefix.length - closeSuffix.length;
        const effectiveAvail = sliceAvail >= 1 ? sliceAvail : availBudget;
        const useClose = sliceAvail >= 1 ? closeSuffix : "";
        const useReopen = sliceAvail >= 1 ? reopenPrefix : "";
        let hardEnd = Math.min(para.length, cursor + effectiveAvail);

        if (cursorAtomic.kind === "url" || cursorAtomic.kind === "link") {
          for (let k = hardEnd; k >= cursor + Math.floor(effectiveAvail * 0.7); k--) {
            if ("/?&=".includes(para[k - 1]!)) {
              hardEnd = k;
              break;
            }
          }
        }
        hardEnd = adjustSplitForUnicode(para, cursor, hardEnd);
        if (hardEnd <= cursor) hardEnd = Math.min(para.length, cursor + Math.max(1, effectiveAvail));

        let prefixed = applyLinePrefix(`${useReopen}${para.slice(cursor, hardEnd)}${useClose}`, linePrefix);
        while (prefixed.length > budget && hardEnd > cursor + 1) {
          hardEnd = adjustSplitForUnicode(para, cursor, hardEnd - Math.max(1, prefixed.length - budget));
          prefixed = applyLinePrefix(`${useReopen}${para.slice(cursor, hardEnd)}${useClose}`, linePrefix);
        }
        out.push(prefixed);
        cursor = hardEnd;
        carried = useClose ? activeCarried : [];
        isFirst = false;
        continue;
      }
    }

    let straddlingIntactFormatStart = -1;
    let straddlingOversizedFormat = false;
    for (const span of formats) {
      if (span.openStart < maxRawEnd && span.closeEnd > maxRawEnd) {
        const spanLen = span.closeEnd - span.openStart;
        if (spanLen + linePrefix.length > maxLen) {
          straddlingOversizedFormat = span.openStart < cursor + Math.floor(availBudget * 0.75);
        } else if (
          span.openStart > cursor &&
          (span.openStart >= cursor + Math.floor(availBudget * 0.35) || spanLen <= Math.floor(maxLen * 0.6))
        ) {
          straddlingIntactFormatStart = span.openStart;
        }
        break;
      }
    }

    interface SplitCandidate {
      idx: number;
      trimEnd: number;
      active: FormatSpan[];
    }

    const minNewlinePos = cursor + Math.floor(availBudget * 0.4);
    const minSentencePos = cursor + Math.floor(availBudget * 0.5);
    const minClausePos = cursor + Math.floor(availBudget * 0.65);
    const minDepth0SafePos = cursor + Math.floor(availBudget * 0.35);

    let bestD0Newline: SplitCandidate | null = null;
    let bestD0Sentence: SplitCandidate | null = null;
    let bestD0Clause: SplitCandidate | null = null;
    let bestD0SafeGood: SplitCandidate | null = null;
    let bestD0Any: SplitCandidate | null = null;
    let bestInNewline: SplitCandidate | null = null;
    let bestInSentence: SplitCandidate | null = null;
    let bestInClause: SplitCandidate | null = null;
    let bestInSafe: SplitCandidate | null = null;

    let idx = maxRawEnd;
    while (idx > cursor) {
      const atomic = findEnclosingAtomic(atomics, idx);
      if (atomic && atomic.start < idx) {
        idx = atomic.start;
        continue;
      }
      if (isEscaped(para, idx) || isMidSurrogatePair(para, idx)) {
        idx -= 1;
        continue;
      }
      const tEnd = trimEndIdx(para, cursor, idx);
      if (tEnd <= cursor) {
        idx -= 1;
        continue;
      }
      const active = getActiveSpansAt(idx, tEnd);
      if (active === null) {
        idx -= 1;
        continue;
      }
      const closeSuffixLen = active.reduce((sum, s) => sum + s.marker.length, 0);
      const totalLen = reopenPrefix.length + prefixedLengthOf(cursor, tEnd) + closeSuffixLen;
      if (totalLen > budget) {
        idx -= Math.max(1, Math.min(totalLen - budget, idx - cursor));
        continue;
      }

      const cand: SplitCandidate = { idx, trimEnd: tEnd, active };
      const quality = classifyBreakQuality(para, idx);
      if (active.length === 0) {
        if (!bestD0Any) bestD0Any = cand;
        if (quality === 4 && idx >= minNewlinePos && !bestD0Newline) {
          bestD0Newline = cand;
          break;
        }
        if (quality === 3 && idx >= minSentencePos && !bestD0Sentence) bestD0Sentence = cand;
        if (quality === 2 && idx >= minClausePos && !bestD0Clause) bestD0Clause = cand;
        if (idx >= minDepth0SafePos && !bestD0SafeGood) bestD0SafeGood = cand;
      } else {
        if (quality === 4 && idx >= minNewlinePos && !bestInNewline) bestInNewline = cand;
        else if (quality === 3 && idx >= minSentencePos && !bestInSentence) bestInSentence = cand;
        else if (quality === 2 && idx >= minClausePos && !bestInClause) bestInClause = cand;
        if (!bestInSafe) bestInSafe = cand;
      }
      idx -= 1;
    }

    let intactFormatCand: SplitCandidate | null = null;
    if (straddlingIntactFormatStart > cursor) {
      const tEnd = trimEndIdx(para, cursor, straddlingIntactFormatStart);
      if (tEnd > cursor) {
        const active = getActiveSpansAt(straddlingIntactFormatStart, tEnd);
        if (active && active.length === 0 && reopenPrefix.length + prefixedLengthOf(cursor, tEnd) <= budget) {
          intactFormatCand = { idx: straddlingIntactFormatStart, trimEnd: tEnd, active: [] };
        }
      }
    }

    const bestInside = bestInNewline ?? bestInSentence ?? bestInClause ?? bestInSafe;
    const chosen =
      straddlingOversizedFormat && bestInside
        ? bestInside
        : (bestD0Newline ??
          bestD0Sentence ??
          bestD0Clause ??
          intactFormatCand ??
          bestD0SafeGood ??
          bestInside ??
          bestD0Any);

    if (!chosen) {
      let fallbackEnd = adjustSplitForUnicode(para, cursor, Math.min(para.length, cursor + availBudget));
      if (fallbackEnd <= cursor) fallbackEnd = Math.min(para.length, cursor + 1);
      let prefixed = applyLinePrefix(`${reopenPrefix}${para.slice(cursor, fallbackEnd)}`, linePrefix);
      while (prefixed.length > budget && fallbackEnd > cursor + 1) {
        fallbackEnd = adjustSplitForUnicode(para, cursor, fallbackEnd - 1);
        prefixed = applyLinePrefix(`${reopenPrefix}${para.slice(cursor, fallbackEnd)}`, linePrefix);
      }
      out.push(prefixed);
      cursor = fallbackEnd;
      carried = [];
      isFirst = false;
      continue;
    }

    const closeSuffix = chosen.active.slice().reverse().map((s) => s.marker).join("");
    out.push(applyLinePrefix(`${reopenPrefix}${para.slice(cursor, chosen.trimEnd)}${closeSuffix}`, linePrefix));

    let nextCursor = chosen.idx;
    while (nextCursor < para.length && " \t\n".includes(para[nextCursor]!)) nextCursor += 1;
    cursor = nextCursor > cursor ? nextCursor : Math.min(para.length, cursor + 1);
    carried = chosen.active;
    isFirst = false;
  }

  return out;
}

export function isMidSurrogatePair(text: string, idx: number): boolean {
  if (idx <= 0 || idx >= text.length) return false;
  const prev = text.charCodeAt(idx - 1);
  const next = text.charCodeAt(idx);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

export function adjustSplitForUnicode(text: string, start: number, proposedEnd: number): number {
  let end = Math.min(proposedEnd, text.length);
  if (end <= start) return end;
  if (isMidSurrogatePair(text, end) && end - 1 > start) end -= 1;

  // Avoid splitting directly across variation selector (VS16) or ZWJ emoji sequences.
  let steps = 0;
  while (end > start + 1 && steps < 8) {
    const ch = text.charCodeAt(end);
    if (ch === 0xfe0f || ch === 0x200d || text.charCodeAt(end - 1) === 0x200d) {
      end -= 1;
      if (isMidSurrogatePair(text, end) && end - 1 > start) end -= 1;
      steps += 1;
      continue;
    }
    break;
  }
  return end;
}

export function isEscaped(text: string, idx: number): boolean {
  let count = 0;
  for (let pos = idx - 1; pos >= 0 && text[pos] === "\\"; pos--) count += 1;
  return count % 2 === 1;
}

export function prefixedLine(line: string, linePrefix: string): string {
  if (!linePrefix) return line;
  return line.length === 0 ? linePrefix.trimEnd() : `${linePrefix}${line}`;
}

export function applyLinePrefix(text: string, linePrefix: string): string {
  if (!linePrefix) return text;
  return text.split("\n").map((line) => prefixedLine(line, linePrefix)).join("\n");
}

export function hardSplitPlain(text: string, limit: number, linePrefix = ""): string[] {
  if (text.length === 0) return [];
  const maxBody = linePrefix ? limit - linePrefix.length : limit;
  const effectiveMax = maxBody >= 1 ? maxBody : limit;
  const effectivePrefix = maxBody >= 1 ? linePrefix : "";

  const out: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let end = Math.min(text.length, cursor + effectiveMax);
    if (end < text.length) {
      end = adjustSplitForUnicode(text, cursor, end);
      if (end <= cursor) end = Math.min(text.length, cursor + effectiveMax);
    }
    const piece = text.slice(cursor, end);
    out.push(effectivePrefix ? applyLinePrefix(piece, effectivePrefix) : piece);
    cursor = end;
  }
  return out;
}

export function findMatchingBacktickRun(
  text: string,
  searchFrom: number,
  tickLen: number,
  limitEnd = text.length,
): number {
  let j = searchFrom;
  while (j < limitEnd) {
    if (text[j] === "`") {
      let run = 1;
      while (j + run < limitEnd && text[j + run] === "`") run += 1;
      if (run === tickLen) return j + run;
      j += run;
      continue;
    }
    j += 1;
  }
  return -1;
}

const BLANK_LINE_RE = /^[ \t]*$/;
const ATX_HEADING_RE = /^[ ]{0,3}#{1,6}(?:[ \t]+.*|[ \t]*)$/;
const SETEXT_UNDERLINE_RE = /^[ ]{0,3}(?:={2,}|-{2,})[ \t]*$/;
const THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BLOCKQUOTE_LINE_RE = /^[ ]{0,3}>/;
const UNORDERED_LIST_RE = /^([ ]{0,3})([-*+])([ \t]+)/;
const ORDERED_LIST_RE = /^([ ]{0,3})(\d{1,9}[.)])([ \t]+)/;
const OPENING_FENCE_RE = /^([ ]{0,3})(`{3,}|~{3,})([^\r\n]*)$/;
const ANY_INDENT_FENCE_RE = /^([ ]*)(`{3,}|~{3,})([^\r\n]*)$/;
const CLOSING_FENCE_RE = /^([ ]{0,3})(`{3,}|~{3,})[ \t]*$/;
const ANY_INDENT_CLOSING_FENCE_RE = /^([ ]*)(`{3,}|~{3,})[ \t]*$/;
const MATH_DELIM_ONLY_RE = /^([ ]{0,3})\$\$[ \t]*$/;
const MATH_INLINE_START_RE = /^([ ]{0,3})\$\$\S/;
const DETAILS_OPEN_RE = /^[ ]{0,3}<details(?:\s[^>]*)?>/i;
const DETAILS_CLOSE_RE = /<\/details>/i;

export interface FenceOpenInfo {
  indent: string;
  fenceChar: "`" | "~";
  fenceLen: number;
  openLine: string;
  closeFence: string;
}

export interface ListItem {
  blankLinesBefore: number;
  lines: string[];
  raw: string;
}

export type MdBlock =
  | {
      kind: "code_fence";
      blankLinesBefore: number;
      openLine: string;
      closeLine: string | null;
      closeFence: string;
      bodyLines: string[];
      raw: string;
    }
  | {
      kind: "math_block";
      blankLinesBefore: number;
      openLine: string;
      closeLine: string;
      bodyLines: string[];
      raw: string;
    }
  | {
      kind: "table";
      blankLinesBefore: number;
      headerLine: string;
      delimiterLine: string;
      bodyLines: string[];
      raw: string;
    }
  | { kind: "heading"; blankLinesBefore: number; lines: string[]; raw: string }
  | { kind: "blockquote"; blankLinesBefore: number; lines: string[]; raw: string }
  | { kind: "list"; blankLinesBefore: number; items: ListItem[]; raw: string }
  | { kind: "html_block"; blankLinesBefore: number; lines: string[]; raw: string }
  | { kind: "hr"; blankLinesBefore: number; raw: string }
  | { kind: "paragraph"; blankLinesBefore: number; lines: string[]; raw: string };

export interface ParseBlocksOptions {
  allowAnyIndentFence?: boolean;
  parseLists?: boolean;
}

export function matchOpeningFence(line: string, allowAnyIndent = false): FenceOpenInfo | null {
  const m = (allowAnyIndent ? ANY_INDENT_FENCE_RE : OPENING_FENCE_RE).exec(line);
  if (!m) return null;
  const indent = m[1] ?? "";
  const run = m[2] ?? "";
  const info = m[3] ?? "";
  const fenceChar = run[0] as "`" | "~";
  // CommonMark: backtick fence info string cannot contain backticks (prevents ```inline``` false match).
  if (fenceChar === "`" && info.includes("`")) return null;
  return {
    indent,
    fenceChar,
    fenceLen: run.length,
    openLine: line,
    closeFence: `${indent}${fenceChar.repeat(run.length)}`,
  };
}

export function isClosingFence(
  line: string,
  fenceChar: "`" | "~",
  fenceLen: number,
  allowAnyIndent = false,
): boolean {
  const m = (allowAnyIndent ? ANY_INDENT_CLOSING_FENCE_RE : CLOSING_FENCE_RE).exec(line);
  if (!m) return false;
  const run = m[2] ?? "";
  return run[0] === fenceChar && run.length >= fenceLen;
}

function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "|" && !isEscaped(line, i)) return true;
  }
  return false;
}

function splitTableRowCells(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  let start = 0;
  let end = trimmed.length;
  if (trimmed[start] === "|") start += 1;
  if (end > start && trimmed[end - 1] === "|" && !isEscaped(trimmed, end - 1)) end -= 1;

  const cells: string[] = [];
  let cellStart = start;
  let i = start;
  while (i < end) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < end) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < end && trimmed[i + tickLen] === "`") tickLen += 1;
      const closed = findMatchingBacktickRun(trimmed, i + tickLen, tickLen, end);
      i = closed !== -1 ? closed : i + tickLen;
      continue;
    }
    if (ch === "|") {
      cells.push(trimmed.slice(cellStart, i).trim());
      cellStart = i + 1;
    }
    i += 1;
  }
  cells.push(trimmed.slice(cellStart, end).trim());
  return cells;
}

function isTableDelimiterRow(line: string): string[] | null {
  if (!hasUnescapedPipe(line)) return null;
  const cells = splitTableRowCells(line);
  if (cells.length === 0) return null;
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
  }
  return cells;
}

function idxCanStartTable(lines: readonly string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const headerLine = lines[idx]!;
  if (
    !hasUnescapedPipe(headerLine) ||
    ATX_HEADING_RE.test(headerLine) ||
    THEMATIC_BREAK_RE.test(headerLine) ||
    BLOCKQUOTE_LINE_RE.test(headerLine) ||
    matchOpeningFence(headerLine) !== null
  ) {
    return false;
  }
  const delimCells = isTableDelimiterRow(lines[idx + 1]!);
  if (!delimCells) return false;
  const headerCells = splitTableRowCells(headerLine);
  return headerCells.length > 0 && headerCells.length === delimCells.length;
}

function matchListItemStart(line: string): { indent: number; contentIndent: number } | null {
  if (THEMATIC_BREAK_RE.test(line)) return null;
  const m = UNORDERED_LIST_RE.exec(line) ?? ORDERED_LIST_RE.exec(line);
  if (!m) return null;
  const indent = (m[1] ?? "").length;
  return { indent, contentIndent: indent + (m[2] ?? "").length + (m[3] ?? "").length };
}

function countLeadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") n += 1;
  return n;
}

function isBlockStarter(lines: readonly string[], idx: number, opts: ParseBlocksOptions): boolean {
  const line = lines[idx]!;
  if (BLANK_LINE_RE.test(line)) return true;
  if (matchOpeningFence(line, opts.allowAnyIndentFence) !== null) return true;
  if (ATX_HEADING_RE.test(line)) return true;
  if (THEMATIC_BREAK_RE.test(line)) return true;
  if (BLOCKQUOTE_LINE_RE.test(line)) return true;
  if (opts.parseLists !== false && matchListItemStart(line) !== null) return true;
  if (MATH_DELIM_ONLY_RE.test(line)) return true;
  if (DETAILS_OPEN_RE.test(line) && !DETAILS_CLOSE_RE.test(line)) return true;
  if (idxCanStartTable(lines, idx)) return true;
  return false;
}

export function parseBlocks(lines: readonly string[], opts: ParseBlocksOptions = {}): MdBlock[] {
  const blocks: MdBlock[] = [];
  const allowAnyIndentFence = opts.allowAnyIndentFence === true;
  const parseLists = opts.parseLists !== false;

  let i = 0;
  let blankLinesBefore = 0;
  let noClosingMathDelim = false;
  let noClosingDetails = false;

  while (i < lines.length) {
    const line = lines[i]!;
    if (BLANK_LINE_RE.test(line)) {
      blankLinesBefore += 1;
      i += 1;
      continue;
    }

    const gap = blocks.length === 0 ? 0 : blankLinesBefore;
    blankLinesBefore = 0;

    // 1. Fenced code block (``` or ~~~, 3+ chars)
    const fenceOpen = matchOpeningFence(line, allowAnyIndentFence);
    if (fenceOpen) {
      const bodyLines: string[] = [];
      let closeLine: string | null = null;
      let j = i + 1;
      while (j < lines.length) {
        const cur = lines[j]!;
        if (isClosingFence(cur, fenceOpen.fenceChar, fenceOpen.fenceLen, allowAnyIndentFence)) {
          closeLine = cur;
          j += 1;
          break;
        }
        bodyLines.push(cur);
        j += 1;
      }
      blocks.push({
        kind: "code_fence",
        blankLinesBefore: gap,
        openLine: fenceOpen.openLine,
        closeLine,
        closeFence: fenceOpen.closeFence,
        bodyLines,
        raw: [fenceOpen.openLine, ...bodyLines, ...(closeLine !== null ? [closeLine] : [])].join("\n"),
      });
      i = j;
      continue;
    }

    // 2. Display math block ($$ ... $$)
    if (!noClosingMathDelim && MATH_DELIM_ONLY_RE.test(line)) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (MATH_DELIM_ONLY_RE.test(lines[j]!)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        blocks.push({
          kind: "math_block",
          blankLinesBefore: gap,
          openLine: line,
          closeLine: lines[closeIdx]!,
          bodyLines: lines.slice(i + 1, closeIdx),
          raw: lines.slice(i, closeIdx + 1).join("\n"),
        });
        i = closeIdx + 1;
        continue;
      }
      noClosingMathDelim = true;
    } else if (MATH_INLINE_START_RE.test(line) && line.indexOf("$$", line.indexOf("$$") + 2) === -1) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const cur = lines[j]!;
        if (BLANK_LINE_RE.test(cur) || matchOpeningFence(cur) !== null) break;
        if (/\$\$[ \t]*$/.test(cur)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        const indent = /^([ ]{0,3})/.exec(line)?.[1] ?? "";
        const firstContent = line.replace(/^[ ]{0,3}\$\$[ \t]?/, "");
        const lastContent = lines[closeIdx]!.replace(/[ \t]?\$\$[ \t]*$/, "");
        blocks.push({
          kind: "math_block",
          blankLinesBefore: gap,
          openLine: `${indent}$$`,
          closeLine: `${indent}$$`,
          bodyLines: [
            ...(firstContent ? [firstContent] : []),
            ...lines.slice(i + 1, closeIdx),
            ...(lastContent ? [lastContent] : []),
          ],
          raw: lines.slice(i, closeIdx + 1).join("\n"),
        });
        i = closeIdx + 1;
        continue;
      }
    }

    // 3. ATX Heading
    if (ATX_HEADING_RE.test(line)) {
      blocks.push({ kind: "heading", blankLinesBefore: gap, lines: [line], raw: line });
      i += 1;
      continue;
    }

    // 4. Thematic break (before list so `* * *` / `- - -` isn't parsed as a list)
    if (THEMATIC_BREAK_RE.test(line)) {
      blocks.push({ kind: "hr", blankLinesBefore: gap, raw: line });
      i += 1;
      continue;
    }

    // 5. GFM Table
    if (idxCanStartTable(lines, i)) {
      const headerLine = line;
      const delimiterLine = lines[i + 1]!;
      const bodyLines: string[] = [];
      let j = i + 2;
      while (j < lines.length) {
        const cur = lines[j]!;
        if (
          BLANK_LINE_RE.test(cur) ||
          matchOpeningFence(cur) !== null ||
          ATX_HEADING_RE.test(cur) ||
          THEMATIC_BREAK_RE.test(cur) ||
          BLOCKQUOTE_LINE_RE.test(cur) ||
          matchListItemStart(cur) !== null ||
          !hasUnescapedPipe(cur)
        ) {
          break;
        }
        bodyLines.push(cur);
        j += 1;
      }
      blocks.push({
        kind: "table",
        blankLinesBefore: gap,
        headerLine,
        delimiterLine,
        bodyLines,
        raw: [headerLine, delimiterLine, ...bodyLines].join("\n"),
      });
      i = j;
      continue;
    }

    // 6. Blockquote
    if (BLOCKQUOTE_LINE_RE.test(line)) {
      const quoteLines: string[] = [];
      let j = i;
      while (j < lines.length && BLOCKQUOTE_LINE_RE.test(lines[j]!)) {
        quoteLines.push(lines[j]!);
        j += 1;
      }
      blocks.push({ kind: "blockquote", blankLinesBefore: gap, lines: quoteLines, raw: quoteLines.join("\n") });
      i = j;
      continue;
    }

    // 7. List (ordered or unordered, preserving multi-line items & indented code fences)
    const firstListItem = parseLists ? matchListItemStart(line) : null;
    if (firstListItem) {
      const items: ListItem[] = [];
      let j = i;
      let itemGap = 0;

      while (j < lines.length) {
        const itemMatch = matchListItemStart(lines[j]!);
        if (!itemMatch || itemMatch.indent > firstListItem.indent + 1) break;

        const itemLines: string[] = [lines[j]!];
        let inFence: { char: "`" | "~"; len: number } | null = null;
        j += 1;

        while (j < lines.length) {
          const cur = lines[j]!;
          if (inFence) {
            itemLines.push(cur);
            if (isClosingFence(cur, inFence.char, inFence.len, true)) inFence = null;
            j += 1;
            continue;
          }
          if (BLANK_LINE_RE.test(cur)) {
            let k = j;
            while (k < lines.length && BLANK_LINE_RE.test(lines[k]!)) k += 1;
            if (k >= lines.length) break;
            const nextLine = lines[k]!;
            if (countLeadingSpaces(nextLine) >= Math.max(2, itemMatch.contentIndent)) {
              for (let b = j; b < k; b++) itemLines.push(lines[b]!);
              j = k;
              const nestedFence = matchOpeningFence(nextLine, true);
              if (nestedFence) inFence = { char: nestedFence.fenceChar, len: nestedFence.fenceLen };
              itemLines.push(nextLine);
              j += 1;
              continue;
            }
            break;
          }
          const nextItem = matchListItemStart(cur);
          if (nextItem && nextItem.indent <= firstListItem.indent + 1) break;
          if (countLeadingSpaces(cur) >= 2) {
            const nestedFence = matchOpeningFence(cur, true);
            if (nestedFence) inFence = { char: nestedFence.fenceChar, len: nestedFence.fenceLen };
            itemLines.push(cur);
            j += 1;
            continue;
          }
          if (isBlockStarter(lines, j, opts)) break;
          itemLines.push(cur);
          j += 1;
        }

        items.push({ blankLinesBefore: items.length === 0 ? 0 : itemGap, lines: itemLines, raw: itemLines.join("\n") });

        let trailingBlanks = 0;
        let k = j;
        while (k < lines.length && BLANK_LINE_RE.test(lines[k]!)) {
          trailingBlanks += 1;
          k += 1;
        }
        const nextItem = k < lines.length ? matchListItemStart(lines[k]!) : null;
        if (nextItem && nextItem.indent <= firstListItem.indent + 1) {
          itemGap = trailingBlanks;
          j = k;
          continue;
        }
        break;
      }

      const raw = items
        .map((item, idx) => (idx === 0 ? item.raw : `${"\n".repeat(item.blankLinesBefore + 1)}${item.raw}`))
        .join("");
      blocks.push({ kind: "list", blankLinesBefore: gap, items, raw });
      i = j;
      continue;
    }

    // 8. Paired HTML <details>...</details> block
    if (!noClosingDetails && DETAILS_OPEN_RE.test(line) && !DETAILS_CLOSE_RE.test(line)) {
      let depth = 1;
      let closeIdx = -1;
      let inFence: { char: "`" | "~"; len: number } | null = null;
      for (let j = i + 1; j < lines.length; j++) {
        const cur = lines[j]!;
        if (inFence) {
          if (isClosingFence(cur, inFence.char, inFence.len, true)) inFence = null;
          continue;
        }
        const f = matchOpeningFence(cur, true);
        if (f) {
          inFence = { char: f.fenceChar, len: f.fenceLen };
          continue;
        }
        if (DETAILS_OPEN_RE.test(cur)) depth += 1;
        if (DETAILS_CLOSE_RE.test(cur)) {
          depth -= 1;
          if (depth === 0) {
            closeIdx = j;
            break;
          }
        }
      }
      if (closeIdx !== -1) {
        const htmlLines = lines.slice(i, closeIdx + 1);
        blocks.push({ kind: "html_block", blankLinesBefore: gap, lines: htmlLines, raw: htmlLines.join("\n") });
        i = closeIdx + 1;
        continue;
      }
      noClosingDetails = true;
    }

    // 9. Setext heading
    if (i + 1 < lines.length && SETEXT_UNDERLINE_RE.test(lines[i + 1]!)) {
      const headingLines = [line, lines[i + 1]!];
      blocks.push({ kind: "heading", blankLinesBefore: gap, lines: headingLines, raw: headingLines.join("\n") });
      i += 2;
      continue;
    }

    // 10. Paragraph
    const paraLines: string[] = [line];
    let j = i + 1;
    while (j < lines.length && !isBlockStarter(lines, j, opts)) {
      paraLines.push(lines[j]!);
      j += 1;
    }
    blocks.push({ kind: "paragraph", blankLinesBefore: gap, lines: paraLines, raw: paraLines.join("\n") });
    i = j;
  }

  return blocks;
}

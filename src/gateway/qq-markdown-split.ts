import {
  adjustSplitForUnicode,
  applyLinePrefix,
  hardSplitPlain,
  isMidSurrogatePair,
  parseBlocks,
  prefixedLine,
  type ListItem,
  type MdBlock,
} from "./qq-markdown-blocks.js";
import { splitParagraphText } from "./qq-markdown-inline.js";

export const DEFAULT_QQ_MAX_MESSAGE_LENGTH = 2000;

const MAX_QUOTE_DEPTH = 4;

function renderLines(lines: readonly string[], linePrefix: string): string {
  return linePrefix ? lines.map((line) => prefixedLine(line, linePrefix)).join("\n") : lines.join("\n");
}

function joinBlockSeparator(blankLinesBefore: number, linePrefix: string): string {
  if (blankLinesBefore <= 0) return "\n";
  if (!linePrefix) return "\n".repeat(blankLinesBefore + 1);
  const blankQuoted = linePrefix.trimEnd();
  return `\n${Array.from({ length: blankLinesBefore }, () => blankQuoted).join("\n")}\n`;
}

function splitDelimitedBlock(
  openLineRaw: string,
  closeFenceRaw: string,
  finalCloseLineRaw: string | null,
  bodyLines: readonly string[],
  firstLimit: number,
  maxLen: number,
  linePrefix: string,
): string[] | null {
  const openLine = prefixedLine(openLineRaw, linePrefix);
  const closeFence = prefixedLine(closeFenceRaw, linePrefix);
  const finalCloseLine = finalCloseLineRaw !== null ? prefixedLine(finalCloseLineRaw, linePrefix) : null;
  const intermediateOverhead = openLine.length + 1 + 1 + closeFence.length;

  const out: string[] = [];
  let lineIdx = 0;
  let currentLineRemainder: string | null = null;
  let isFirst = true;

  while (lineIdx < bodyLines.length || currentLineRemainder !== null) {
    const budget = isFirst ? firstLimit : maxLen;

    const remainingLines: string[] = [];
    if (currentLineRemainder !== null) remainingLines.push(currentLineRemainder);
    for (let k = lineIdx; k < bodyLines.length; k++) remainingLines.push(bodyLines[k]!);

    const finalCandidate = [
      openLine,
      ...remainingLines.map((l) => prefixedLine(l, linePrefix)),
      ...(finalCloseLine !== null ? [finalCloseLine] : []),
    ].join("\n");
    if (finalCandidate.length <= budget) {
      out.push(finalCandidate);
      return out;
    }

    const availBody = budget - intermediateOverhead;
    if (availBody < 1) {
      if (isFirst && firstLimit < maxLen) return null;
      const rawFallback = [
        openLineRaw,
        ...remainingLines,
        ...(finalCloseLineRaw !== null ? [finalCloseLineRaw] : []),
      ].join("\n");
      out.push(...hardSplitPlain(rawFallback, maxLen, linePrefix));
      return out;
    }

    const packed: string[] = [];
    let packedLen = 0;

    while (lineIdx < bodyLines.length || currentLineRemainder !== null) {
      const nextRaw: string = currentLineRemainder !== null ? currentLineRemainder : bodyLines[lineIdx]!;
      const nextPrefixed = prefixedLine(nextRaw, linePrefix);
      const addLen = packed.length === 0 ? nextPrefixed.length : 1 + nextPrefixed.length;

      if (packedLen + addLen <= availBody) {
        packed.push(nextPrefixed);
        packedLen += addLen;
        if (currentLineRemainder !== null) currentLineRemainder = null;
        else lineIdx += 1;
        continue;
      }

      if (packed.length > 0) break;

      if (isFirst && firstLimit < maxLen && nextPrefixed.length <= maxLen - intermediateOverhead) {
        return null;
      }

      const rawLineBudget = availBody - linePrefix.length;
      if (rawLineBudget < 1) {
        if (isFirst && firstLimit < maxLen) return null;
        const rawFallback = [
          openLineRaw,
          ...remainingLines,
          ...(finalCloseLineRaw !== null ? [finalCloseLineRaw] : []),
        ].join("\n");
        out.push(...hardSplitPlain(rawFallback, maxLen, linePrefix));
        return out;
      }

      let sliceEnd = Math.min(nextRaw.length, rawLineBudget);
      const minBreak = Math.floor(rawLineBudget * 0.65);
      for (let k = sliceEnd; k >= minBreak; k--) {
        if (isMidSurrogatePair(nextRaw, k)) continue;
        if (" \t,;)]}".includes(nextRaw[k - 1]!)) {
          sliceEnd = k;
          break;
        }
      }
      sliceEnd = adjustSplitForUnicode(nextRaw, 0, sliceEnd);
      if (sliceEnd <= 0) sliceEnd = Math.min(nextRaw.length, Math.max(1, rawLineBudget));

      const piece: string = nextRaw.slice(0, sliceEnd);
      const tail: string = nextRaw.slice(sliceEnd);
      packed.push(prefixedLine(piece, linePrefix));
      if (currentLineRemainder === null) lineIdx += 1;
      currentLineRemainder = tail.length > 0 ? tail : null;
      break;
    }

    out.push([openLine, ...packed, closeFence].join("\n"));
    isFirst = false;
  }

  if (out.length === 0) {
    const raw = [openLine, ...(finalCloseLine !== null ? [finalCloseLine] : [])].join("\n");
    if (raw.length <= firstLimit) return [raw];
    if (firstLimit < maxLen && raw.length <= maxLen) return null;
    return hardSplitPlain(raw, maxLen);
  }
  return out;
}

function splitTableBlock(
  block: Extract<MdBlock, { kind: "table" }>,
  firstLimit: number,
  maxLen: number,
  linePrefix: string,
): string[] | null {
  const headerBlock = `${prefixedLine(block.headerLine, linePrefix)}\n${prefixedLine(block.delimiterLine, linePrefix)}`;

  if (block.bodyLines.length === 0) {
    if (headerBlock.length <= firstLimit) return [headerBlock];
    if (firstLimit < maxLen && headerBlock.length <= maxLen) return null;
    return hardSplitPlain(block.raw, maxLen, linePrefix);
  }

  const out: string[] = [];
  let rowIdx = 0;
  let isFirst = true;
  let headerEmitted = false;

  while (rowIdx < block.bodyLines.length) {
    const budget = isFirst ? firstLimit : maxLen;
    const availForRows = budget - headerBlock.length - 1;

    if (availForRows < 1) {
      if (isFirst && firstLimit < maxLen) return null;
      const remainingRaw = [
        ...(headerEmitted ? [] : [block.headerLine, block.delimiterLine]),
        ...block.bodyLines.slice(rowIdx),
      ];
      for (const line of remainingRaw) {
        out.push(...splitParagraphText(line, maxLen, maxLen, linePrefix));
      }
      return out;
    }

    const packedRows: string[] = [];
    let packedLen = 0;
    while (rowIdx < block.bodyLines.length) {
      const rowPrefixed = prefixedLine(block.bodyLines[rowIdx]!, linePrefix);
      const addLen = packedRows.length === 0 ? rowPrefixed.length : 1 + rowPrefixed.length;
      if (packedLen + addLen <= availForRows) {
        packedRows.push(rowPrefixed);
        packedLen += addLen;
        rowIdx += 1;
        continue;
      }
      break;
    }

    if (packedRows.length > 0) {
      out.push(`${headerBlock}\n${packedRows.join("\n")}`);
      headerEmitted = true;
      isFirst = false;
      continue;
    }

    const nextRow = block.bodyLines[rowIdx]!;
    const nextRowPrefixed = prefixedLine(nextRow, linePrefix);
    if (isFirst && firstLimit < maxLen && headerBlock.length + 1 + nextRowPrefixed.length <= maxLen) {
      return null;
    }
    if (!headerEmitted && headerBlock.length <= budget) {
      out.push(headerBlock);
      headerEmitted = true;
      isFirst = false;
    }
    out.push(...splitParagraphText(nextRow, isFirst ? firstLimit : maxLen, maxLen, linePrefix));
    rowIdx += 1;
    isFirst = false;
  }

  return out;
}

function splitOversizedListItem(
  item: ListItem,
  firstLimit: number,
  maxLen: number,
  linePrefix: string,
  depth: number,
): string[] | null {
  const subBlocks = parseBlocks(item.lines, { allowAnyIndentFence: true, parseLists: false });
  if (subBlocks.length === 0) return [];
  return packBlocks(subBlocks, maxLen, linePrefix, depth, firstLimit);
}

function splitListBlock(
  block: Extract<MdBlock, { kind: "list" }>,
  firstLimit: number,
  maxLen: number,
  linePrefix: string,
  depth: number,
): string[] | null {
  const chunks: string[] = [];
  let current = "";
  let isFirst = true;

  const getBudget = () => (isFirst ? firstLimit : maxLen);
  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
      isFirst = false;
    }
  };

  for (let idx = 0; idx < block.items.length; idx++) {
    const item = block.items[idx]!;
    const itemRendered = renderLines(item.lines, linePrefix);
    const sep = current.length > 0 ? joinBlockSeparator(item.blankLinesBefore, linePrefix) : "";
    const budget = getBudget();

    if (current.length + sep.length + itemRendered.length <= budget) {
      current = current.length > 0 ? `${current}${sep}${itemRendered}` : itemRendered;
      continue;
    }

    if (itemRendered.length <= maxLen) {
      if (idx === 0 && isFirst && firstLimit < maxLen) return null;
      flush();
      current = itemRendered;
      continue;
    }

    const rem = current.length > 0 ? budget - current.length - sep.length : budget;
    if (current.length > 0 && rem < Math.min(120, Math.floor(maxLen * 0.25))) {
      flush();
    }
    const itemBudget = current.length > 0 ? getBudget() - current.length - sep.length : getBudget();
    let parts = splitOversizedListItem(item, itemBudget, maxLen, linePrefix, depth);
    if (!parts) {
      if (current.length === 0 && isFirst && firstLimit < maxLen) return null;
      flush();
      parts = splitOversizedListItem(item, getBudget(), maxLen, linePrefix, depth) ?? hardSplitPlain(item.raw, maxLen, linePrefix);
    }
    if (parts.length === 0) continue;

    if (current.length > 0 && current.length + sep.length + parts[0]!.length <= getBudget()) {
      if (parts.length === 1) {
        current = `${current}${sep}${parts[0]!}`;
      } else {
        chunks.push(`${current}${sep}${parts[0]!}`);
        current = "";
        isFirst = false;
        for (let k = 1; k < parts.length - 1; k++) chunks.push(parts[k]!);
        current = parts[parts.length - 1]!;
      }
    } else {
      flush();
      for (let k = 0; k < parts.length - 1; k++) {
        chunks.push(parts[k]!);
        isFirst = false;
      }
      current = parts[parts.length - 1]!;
    }
  }

  flush();
  if (firstLimit < maxLen && chunks.length > 0 && chunks[0]!.length > firstLimit) {
    return null;
  }
  return chunks;
}

function splitBlockquoteBlock(
  block: Extract<MdBlock, { kind: "blockquote" }>,
  firstLimit: number,
  maxLen: number,
  linePrefix: string,
  depth: number,
): string[] | null {
  const nextPrefix = `${linePrefix}> `;
  if (depth >= MAX_QUOTE_DEPTH || nextPrefix.length + 1 >= maxLen) {
    const rendered = renderLines(block.lines, linePrefix);
    if (rendered.length <= firstLimit) return [rendered];
    if (firstLimit < maxLen && rendered.length <= maxLen) return null;
    return splitParagraphText(block.lines.join("\n"), firstLimit, maxLen, linePrefix);
  }

  const strippedLines = block.lines.map((line) => line.replace(/^[ ]{0,3}>[ ]?/, ""));
  const innerBlocks = parseBlocks(strippedLines);
  if (innerBlocks.length === 0) {
    const rendered = renderLines(block.lines, linePrefix);
    return firstLimit < maxLen && rendered.length > firstLimit ? null : [rendered];
  }
  return packBlocks(innerBlocks, maxLen, nextPrefix, depth + 1, firstLimit);
}

function splitHtmlBlock(
  block: Extract<MdBlock, { kind: "html_block" }>,
  firstLimit: number,
  maxLen: number,
  linePrefix: string,
  depth: number,
): string[] | null {
  if (block.lines.length <= 2) {
    return splitParagraphText(block.raw, firstLimit, maxLen, linePrefix);
  }
  const openLine = block.lines[0]!;
  const closeLine = block.lines[block.lines.length - 1]!;
  const middleBlocks = parseBlocks(block.lines.slice(1, -1));
  const allBlocks: MdBlock[] = [
    { kind: "paragraph", blankLinesBefore: 0, lines: [openLine], raw: openLine },
    ...middleBlocks,
    { kind: "paragraph", blankLinesBefore: 0, lines: [closeLine], raw: closeLine },
  ];
  return packBlocks(allBlocks, maxLen, linePrefix, depth, firstLimit);
}

function renderBlockRaw(block: MdBlock, linePrefix: string): string {
  return linePrefix ? applyLinePrefix(block.raw, linePrefix) : block.raw;
}

function estimateMinimumFollowerLength(
  follower: MdBlock,
  followerRaw: string,
  maxLen: number,
  linePrefix: string,
): number {
  if (
    (follower.kind === "code_fence" ||
      follower.kind === "math_block" ||
      follower.kind === "table" ||
      follower.kind === "html_block") &&
    followerRaw.length <= maxLen
  ) {
    return followerRaw.length;
  }
  if (follower.kind === "code_fence" || follower.kind === "math_block") {
    const openLen = prefixedLine(follower.openLine, linePrefix).length;
    const closeLen = prefixedLine(
      follower.kind === "code_fence" ? follower.closeFence : follower.closeLine,
      linePrefix,
    ).length;
    const firstBody = follower.bodyLines[0] ? prefixedLine(follower.bodyLines[0], linePrefix).length : 0;
    return Math.min(maxLen, Math.max(openLen + closeLen + firstBody + 2, Math.min(180, Math.floor(maxLen * 0.25))));
  }
  if (follower.kind === "table") {
    const hdr = prefixedLine(follower.headerLine, linePrefix).length;
    const del = prefixedLine(follower.delimiterLine, linePrefix).length;
    const row0 = follower.bodyLines[0] ? prefixedLine(follower.bodyLines[0], linePrefix).length : 0;
    return Math.min(maxLen, hdr + del + row0 + (row0 > 0 ? 2 : 1));
  }
  if (follower.kind === "list" && follower.items[0]) {
    const firstItemLen = renderLines(follower.items[0].lines, linePrefix).length;
    return Math.min(firstItemLen, Math.max(80, Math.floor(maxLen * 0.2)));
  }
  return Math.min(followerRaw.length, Math.max(80, Math.floor(maxLen * 0.15)));
}

function packBlocks(
  blocks: readonly MdBlock[],
  maxLen: number,
  linePrefix = "",
  depth = 0,
  firstChunkLimit = maxLen,
): string[] | null {
  const chunks: string[] = [];
  let current = "";
  let currentIsHeadingOnly = false;
  let isFirstChunk = true;

  const getBudget = () => (isFirstChunk ? firstChunkLimit : maxLen);
  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
      currentIsHeadingOnly = false;
      isFirstChunk = false;
    }
  };

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx]!;
    const blockRaw = renderBlockRaw(block, linePrefix);
    let sep = current.length > 0 ? joinBlockSeparator(block.blankLinesBefore, linePrefix) : "";

    // Prevent orphan headings at the bottom of a chunk.
    if (block.kind === "heading" && current.length > 0 && !currentIsHeadingOnly) {
      let k = idx;
      let headingGroupLen = blockRaw.length;
      while (k + 1 < blocks.length && blocks[k + 1]!.kind === "heading") {
        k += 1;
        const nextH = blocks[k]!;
        headingGroupLen +=
          joinBlockSeparator(nextH.blankLinesBefore, linePrefix).length +
          renderBlockRaw(nextH, linePrefix).length;
      }
      if (k + 1 < blocks.length) {
        const follower = blocks[k + 1]!;
        const followerRaw = renderBlockRaw(follower, linePrefix);
        const followerSepLen = joinBlockSeparator(follower.blankLinesBefore, linePrefix).length;
        const remAfterHeading =
          getBudget() - (current.length + sep.length + headingGroupLen + followerSepLen);
        if (remAfterHeading < estimateMinimumFollowerLength(follower, followerRaw, maxLen, linePrefix)) {
          flush();
          sep = "";
        }
      }
    }

    const budget = getBudget();

    // Case 1: Block fits whole into the current chunk.
    if (current.length + sep.length + blockRaw.length <= budget) {
      const wasEmptyOrHeadingOnly: boolean = current.length === 0 || currentIsHeadingOnly;
      current = current.length > 0 ? `${current}${sep}${blockRaw}` : blockRaw;
      currentIsHeadingOnly = block.kind === "heading" && wasEmptyOrHeadingOnly;
      continue;
    }

    // Case 2: Block does not fit in current chunk, but fits intact in a fresh chunk.
    if (blockRaw.length <= maxLen) {
      const isAtomicPreferred =
        block.kind === "code_fence" ||
        block.kind === "math_block" ||
        block.kind === "table" ||
        block.kind === "html_block" ||
        block.kind === "heading" ||
        block.kind === "hr";

      if (current.length === 0 && isFirstChunk && firstChunkLimit < maxLen && isAtomicPreferred) {
        return null;
      }

      const shouldKeepIntact =
        isAtomicPreferred ||
        (!currentIsHeadingOnly &&
          current.length > 0 &&
          (current.length >= Math.floor(budget * 0.4) || idx === blocks.length - 1));

      if (shouldKeepIntact) {
        flush();
        current = blockRaw;
        currentIsHeadingOnly = block.kind === "heading";
        continue;
      }
    }

    // Case 3: Split block (either oversized > maxLen, or splittable block filling small current chunk).
    const rem = current.length > 0 ? budget - current.length - sep.length : budget;
    const minStartRem =
      block.kind === "code_fence" || block.kind === "math_block" || block.kind === "table"
        ? Math.min(250, Math.floor(maxLen * 0.35))
        : Math.min(120, Math.floor(maxLen * 0.25));

    const tryStartInCurrent =
      current.length > 0 &&
      (currentIsHeadingOnly || current.length <= Math.floor(budget * 0.35) || rem >= minStartRem) &&
      rem > 0;

    const runSplitter = (firstLimit: number): string[] | null => {
      switch (block.kind) {
        case "code_fence":
          return splitDelimitedBlock(
            block.openLine, block.closeFence, block.closeLine, block.bodyLines, firstLimit, maxLen, linePrefix,
          );
        case "math_block":
          return splitDelimitedBlock(
            block.openLine, block.closeLine, block.closeLine, block.bodyLines, firstLimit, maxLen, linePrefix,
          );
        case "table":
          return splitTableBlock(block, firstLimit, maxLen, linePrefix);
        case "list":
          return splitListBlock(block, firstLimit, maxLen, linePrefix, depth);
        case "blockquote":
          return splitBlockquoteBlock(block, firstLimit, maxLen, linePrefix, depth);
        case "html_block":
          return splitHtmlBlock(block, firstLimit, maxLen, linePrefix, depth);
        case "paragraph":
        case "heading":
        case "hr":
          return splitParagraphText(block.raw, firstLimit, maxLen, linePrefix);
      }
    };

    let parts: string[] | null = tryStartInCurrent ? runSplitter(rem) : null;
    if (parts && current.length > 0 && parts.length > 0 && current.length + sep.length + parts[0]!.length > budget) {
      parts = null;
    }

    if (!parts) {
      if (current.length === 0 && isFirstChunk && firstChunkLimit < maxLen) {
        return null;
      }
      flush();
      sep = "";
      parts = runSplitter(getBudget()) ?? hardSplitPlain(block.raw, maxLen, linePrefix);
    }

    if (parts.length === 0) continue;

    if (current.length > 0) {
      const mergedFirst = `${current}${sep}${parts[0]!}`;
      if (parts.length === 1) {
        current = mergedFirst;
        currentIsHeadingOnly = false;
      } else {
        chunks.push(mergedFirst);
        current = "";
        currentIsHeadingOnly = false;
        isFirstChunk = false;
        for (let k = 1; k < parts.length - 1; k++) chunks.push(parts[k]!);
        current = parts[parts.length - 1]!;
      }
    } else {
      for (let k = 0; k < parts.length - 1; k++) {
        chunks.push(parts[k]!);
        isFirstChunk = false;
      }
      current = parts[parts.length - 1]!;
      currentIsHeadingOnly = false;
    }
  }

  flush();
  if (firstChunkLimit < maxLen && chunks.length > 0 && chunks[0]!.length > firstChunkLimit) {
    return null;
  }
  return chunks;
}

/**
 * Splits a long QQ outbound message into chunks within `maxLen` characters while
 * preserving Markdown constructs that require continuous / paired parsing:
 *
 * - Fenced code blocks (` ``` ` / `~~~`, 3+ chars): kept intact when `<= maxLen`;
 *   when oversized, split on line boundaries with balanced close + reopen fences.
 * - Display math blocks (`$$ ... $$`): kept intact when `<= maxLen`; when oversized,
 *   split on line boundaries with balanced `$$` delimiters.
 * - GFM tables: kept intact when `<= maxLen`; when oversized, split on row boundaries
 *   with header + delimiter rows repeated on continuation chunks.
 * - Blockquotes (`>`): kept intact when feasible; when split, recursively preserves
 *   inner Markdown constructs and `> ` line prefixes.
 * - Lists & multi-line list items (including indented code fences): split cleanly on
 *   item boundaries rather than mid-item.
 * - Headings: avoids leaving orphan headings stranded at the bottom of a chunk.
 * - Inline constructs: avoids splitting inside inline code spans, Markdown links/images,
 *   URLs, inline math, backslash escapes, or UTF-16 surrogate pairs; splits oversized
 *   inline formatting (`**bold**`, `__bold__`, `*italic*`, `_italic_`, `~~strike~~`)
 *   and giant inline code spans with balanced close + reopen markers.
 */
export function splitQqMarkdownText(
  text: string,
  maxLen = DEFAULT_QQ_MAX_MESSAGE_LENGTH,
): string[] {
  const limit = Number.isFinite(maxLen) ? Math.max(1, Math.floor(maxLen)) : DEFAULT_QQ_MAX_MESSAGE_LENGTH;
  if (text.length <= limit) return [text];

  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.length <= limit) return [normalized];

  const blocks = parseBlocks(normalized.split("\n"));
  if (blocks.length === 0) return [];

  const rawChunks = packBlocks(blocks, limit) ?? hardSplitPlain(normalized, limit);
  const safeChunks: string[] = [];
  for (const chunk of rawChunks) {
    if (!chunk) continue;
    if (chunk.length <= limit) safeChunks.push(chunk);
    else safeChunks.push(...hardSplitPlain(chunk, limit));
  }
  return safeChunks;
}

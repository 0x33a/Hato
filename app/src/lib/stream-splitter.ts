export const SPLIT_MARKER = "[SPLIT]";
export const NO_REPLY_MARKER = "[NO_REPLY]";

export interface StreamSplitState {
  committedBubbles: string[];
  /** Buffered text for the active bubble (may contain trailing partial [SPLIT] prefix). */
  buffer: string;
}

export function createStreamSplitState(): StreamSplitState {
  return { committedBubbles: [], buffer: "" };
}

function trailingPartialMarkerLength(text: string): number {
  const maxCheck = Math.min(text.length, SPLIT_MARKER.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (SPLIT_MARKER.startsWith(text.slice(text.length - len))) {
      return len;
    }
  }
  return 0;
}

function findNextOutsideFenceSplit(text: string): number {
  let inFence: string | null = null;
  let lineStart = 0;
  for (let i = 0; i <= text.length; ) {
    const nl = text.indexOf("\n", i);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(lineStart, lineEnd);
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = marker;
      } else if (marker[0] === inFence[0] && marker.length >= inFence.length) {
        inFence = null;
      }
    } else if (!inFence) {
      const idx = line.indexOf(SPLIT_MARKER);
      if (idx !== -1) {
        return lineStart + idx;
      }
    }
    if (nl === -1) break;
    lineStart = nl + 1;
    i = lineStart;
  }
  return -1;
}

function isInsideOpenFence(text: string): boolean {
  let inFence: string | null = null;
  for (const line of text.split("\n")) {
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (!fenceMatch) continue;
    const marker = fenceMatch[1]!;
    if (!inFence) {
      inFence = marker;
    } else if (marker[0] === inFence[0] && marker.length >= inFence.length) {
      inFence = null;
    }
  }
  return inFence !== null;
}

function suppressNoReplyVisible(text: string): string {
  const trimmed = text.trimStart();
  if (!trimmed) return "";
  if (NO_REPLY_MARKER.startsWith(trimmed) || trimmed.startsWith(NO_REPLY_MARKER)) {
    return "";
  }
  return trimmed;
}

/**
 * Consumes a streaming text delta, committing completed bubbles whenever `[SPLIT]`
 * arrives outside fenced code blocks, suppressing `[NO_REPLY]` prefixes, and holding
 * back any trailing partial `[SPLIT]` prefix to avoid UI flicker.
 */
export function consumeStreamDelta(
  state: StreamSplitState,
  delta: string,
): { state: StreamSplitState; visibleBubble: string } {
  let buf = state.buffer + delta;
  const committed = [...state.committedBubbles];

  while (true) {
    const idx = findNextOutsideFenceSplit(buf);
    if (idx === -1) break;
    const before = buf.slice(0, idx).trim();
    if (before.length > 0 && !before.startsWith(NO_REPLY_MARKER)) {
      committed.push(before);
    }
    buf = buf.slice(idx + SPLIT_MARKER.length);
  }

  const holdback = isInsideOpenFence(buf) ? 0 : trailingPartialMarkerLength(buf);
  const visibleBubble = holdback > 0 ? buf.slice(0, buf.length - holdback) : buf;
  return {
    state: { committedBubbles: committed, buffer: buf },
    visibleBubble: suppressNoReplyVisible(visibleBubble),
  };
}

export function flushStream(state: StreamSplitState): string[] {
  const committed = [...state.committedBubbles];
  const rest = state.buffer.trim();
  if (rest.length > 0 && !rest.startsWith(NO_REPLY_MARKER)) {
    committed.push(rest);
  }
  return committed;
}

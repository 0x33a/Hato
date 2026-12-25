export const SPLIT_MARKER = "[SPLIT]";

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

/**
 * Consumes a streaming text delta, committing completed bubbles whenever `[SPLIT]`
 * arrives and holding back any trailing partial `[SPLIT]` prefix to avoid UI flicker.
 */
export function consumeStreamDelta(
  state: StreamSplitState,
  delta: string,
): { state: StreamSplitState; visibleBubble: string } {
  let buf = state.buffer + delta;
  const committed = [...state.committedBubbles];

  while (true) {
    const idx = buf.indexOf(SPLIT_MARKER);
    if (idx === -1) break;
    const before = buf.slice(0, idx).trim();
    if (before.length > 0) {
      committed.push(before);
    }
    buf = buf.slice(idx + SPLIT_MARKER.length);
  }

  const holdback = trailingPartialMarkerLength(buf);
  const visibleBubble = holdback > 0 ? buf.slice(0, buf.length - holdback) : buf;
  return {
    state: { committedBubbles: committed, buffer: buf },
    visibleBubble: visibleBubble.replace(/^\s+/, ""),
  };
}

export function flushStream(state: StreamSplitState): string[] {
  const committed = [...state.committedBubbles];
  const rest = state.buffer.trim();
  if (rest.length > 0) {
    committed.push(rest);
  }
  return committed;
}

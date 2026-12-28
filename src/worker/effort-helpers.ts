import type { WorkerThinkingLevel } from "../contracts/worker.js";

export const THINKING_LEVEL_RANK: Record<WorkerThinkingLevel, number> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

const SUFFIXED_MODEL_RE = /^(.+)-(off|minimal|low|medium|high|xhigh|max)$/i;

/**
 * Split a suffix-encoded model ID such as `gemini-4-neon-xhigh` into its base family and level.
 */
export function splitSuffixedModelId(
  modelId: string,
): { baseModel: string; suffixLevel: WorkerThinkingLevel } | null {
  const trimmed = modelId.trim();
  const match = SUFFIXED_MODEL_RE.exec(trimmed);
  if (!match) return null;
  const baseModel = match[1]?.trim() ?? "";
  const suffixLevel = match[2]?.toLowerCase() as WorkerThinkingLevel | undefined;
  if (!baseModel || !suffixLevel || !(suffixLevel in THINKING_LEVEL_RANK)) {
    return null;
  }
  return { baseModel, suffixLevel };
}

export function hasThinkingLevelSuffix(modelId: string): boolean {
  return splitSuffixedModelId(modelId) !== null;
}

function normalizeEffortTokenToRank(raw: string): number | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower in THINKING_LEVEL_RANK) {
    return THINKING_LEVEL_RANK[lower as WorkerThinkingLevel];
  }
  if (lower === "none" || lower === "disabled") return THINKING_LEVEL_RANK.off;
  if (lower === "extra" || lower === "extra_high" || lower === "very_high") {
    return THINKING_LEVEL_RANK.xhigh;
  }
  return undefined;
}

/**
 * Match a desired thinking/effort level to the closest available ACP option value.
 * Preserves exact matches (case-insensitive) and gracefully clamps when a model supports
 * a narrower ladder (e.g. `xhigh` -> `high` on models capped at `high`).
 */
export function matchClosestEffortOption(
  desired: string,
  availableValues: readonly string[],
): string {
  const cleanDesired = desired.trim();
  if (!cleanDesired || availableValues.length === 0) {
    return cleanDesired;
  }
  const lowerDesired = cleanDesired.toLowerCase();
  const exact = availableValues.find((v) => v.trim().toLowerCase() === lowerDesired);
  if (exact) return exact;

  const desiredRank = normalizeEffortTokenToRank(cleanDesired);
  if (desiredRank === undefined) {
    return cleanDesired;
  }

  let bestValue: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestRank = Number.POSITIVE_INFINITY;

  for (const candidate of availableValues) {
    const rank = normalizeEffortTokenToRank(candidate);
    if (rank === undefined) continue;
    const distance = Math.abs(rank - desiredRank);
    if (distance < bestDistance || (distance === bestDistance && rank < bestRank)) {
      bestDistance = distance;
      bestRank = rank;
      bestValue = candidate;
    }
  }

  return bestValue ?? cleanDesired;
}

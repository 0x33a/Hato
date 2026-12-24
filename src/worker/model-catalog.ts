import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  listEnabledWorkerBackends,
  resolveEffectiveDefaultBackend,
  type HatoConfig,
} from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import {
  WORKER_THINKING_LEVELS,
  type WorkerBackend,
  type WorkerThinkingLevel,
} from "../contracts/worker.js";
import type { HatoRepository } from "../db/repo.js";
import { resolveAcpCommand } from "./acp/profiles.js";
import {
  getCachedExternalCliModels,
  readCodexCachedModels,
  readCodexSupportedEfforts,
  readHostCliDefaults,
  type ExternalCliBackend,
  type ExternalCliModelOption,
  type ExternalCliProbeEntry,
  type PersonaAgyModelsProbeResult,
} from "./cli-probe.js";

const RUNTIME_SETTING_WORKER_CLI_PROBES = "console.worker_cli_probes_cache";
const RUNTIME_SETTING_PERSONA_AGY_MODELS = "console.persona_agy_models_cache";

const THINKING_LEVEL_RANK: Record<WorkerThinkingLevel, number> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

const SUFFIXED_MODEL_RE = /^(.+)-(off|minimal|low|medium|high|xhigh|max)$/i;
const VALID_MODEL_ID_RE = /^[A-Za-z0-9._:/@-]{1,160}$/;

export interface AgyModelFamily {
  base: string;
  levels: WorkerThinkingLevel[];
  display: string;
}

export interface WorkerBackendModelCatalog {
  backend: WorkerBackend;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  /** Canonical selectable model IDs (for antigravity-cli, collapsed family IDs + standalone IDs). */
  models: string[];
  /** Compact human/LLM-friendly display entries (e.g. `gemini-4-neon (low/medium/high/xhigh)`). */
  displayModels: string[];
  /** Supported thinking levels for this backend. */
  thinkingLevels: string[];
  /** Raw model IDs discovered from cache/probes (e.g. suffixed `gemini-4-neon-xhigh`). */
  rawModelIds: string[];
  /** Count of probed/discovered models (0 if no probe cache is available yet). */
  probedModelCount: number;
}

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

/**
 * Collapse suffix-encoded Antigravity model IDs (e.g. `gemini-4-neon-low/medium/high/xhigh`)
 * into concise model families while preserving standalone model IDs.
 */
export function collapseAgyModelFamilies(rawIds: readonly string[]): {
  families: AgyModelFamily[];
  thinkingLevels: WorkerThinkingLevel[];
} {
  const familyOrder: string[] = [];
  const levelsByBase = new Map<string, Set<WorkerThinkingLevel>>();
  const standaloneSet = new Set<string>();
  const allLevels = new Set<WorkerThinkingLevel>();

  for (const raw of rawIds) {
    const id = raw.trim();
    if (!id) continue;
    const split = splitSuffixedModelId(id);
    if (split) {
      if (!levelsByBase.has(split.baseModel)) {
        levelsByBase.set(split.baseModel, new Set());
        familyOrder.push(split.baseModel);
      }
      levelsByBase.get(split.baseModel)!.add(split.suffixLevel);
      allLevels.add(split.suffixLevel);
    } else {
      standaloneSet.add(id);
      if (!levelsByBase.has(id)) {
        levelsByBase.set(id, new Set());
        familyOrder.push(id);
      }
    }
  }

  const families: AgyModelFamily[] = familyOrder.map((base) => {
    const levels = [...(levelsByBase.get(base) ?? [])].sort(
      (a, b) => THINKING_LEVEL_RANK[a] - THINKING_LEVEL_RANK[b],
    );
    const display = levels.length > 0 ? `${base} (${levels.join("/")})` : base;
    return { base, levels, display };
  });

  const thinkingLevels =
    allLevels.size > 0
      ? [...allLevels].sort((a, b) => THINKING_LEVEL_RANK[a] - THINKING_LEVEL_RANK[b])
      : (["low", "medium", "high", "xhigh"] as WorkerThinkingLevel[]);

  // Ensure standalone entries that also had suffixed siblings still appear once.
  void standaloneSet;
  return { families, thinkingLevels };
}

function getConfiguredExternalModelAndEffort(
  config: HatoConfig,
  backend: ExternalCliBackend,
): { model?: string; effort?: string } {
  const ext = config.worker.external_cli;
  if (backend === "codex-cli") {
    return {
      model: ext.codex_cli?.model?.trim() || undefined,
      effort: ext.codex_cli?.effort?.trim() || undefined,
    };
  }
  if (backend === "antigravity-cli") {
    return {
      model: ext.antigravity_cli?.model?.trim() || undefined,
      effort: ext.antigravity_cli?.effort?.trim() || undefined,
    };
  }
  if (backend === "opencode-v2") {
    return {
      model: ext.opencode_v2?.model?.trim() || undefined,
      effort: ext.opencode_v2?.effort?.trim() || undefined,
    };
  }
  if (backend === "external-pi") {
    return {
      model: ext.external_pi?.model?.trim() || undefined,
      effort: ext.external_pi?.effort?.trim() || undefined,
    };
  }
  return {
    model: ext.claude_code?.model?.trim() || undefined,
    effort: ext.claude_code?.effort?.trim() || undefined,
  };
}

function readPersistedProbeForBackend(
  repo: HatoRepository | undefined,
  backend: ExternalCliBackend,
): ExternalCliProbeEntry | undefined {
  if (!repo || typeof repo.getRuntimeSetting !== "function") return undefined;
  try {
    const cached = repo.getRuntimeSetting<ExternalCliProbeEntry[]>(
      RUNTIME_SETTING_WORKER_CLI_PROBES,
    );
    if (!Array.isArray(cached)) return undefined;
    return cached.find((entry) => entry?.backend === backend);
  } catch {
    return undefined;
  }
}

function readPersistedPersonaAgyModels(
  repo: HatoRepository | undefined,
): ExternalCliModelOption[] {
  if (!repo || typeof repo.getRuntimeSetting !== "function") return [];
  try {
    const cached = repo.getRuntimeSetting<{
      command?: string;
      result?: PersonaAgyModelsProbeResult;
    }>(RUNTIME_SETTING_PERSONA_AGY_MODELS);
    if (Array.isArray(cached?.result?.models)) {
      return cached.result.models;
    }
    return [];
  } catch {
    return [];
  }
}

function dedupeStrings(items: ReadonlyArray<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export interface BuildWorkerModelCatalogParams {
  backend: WorkerBackend;
  config: HatoConfig;
  modelRegistry?: ModelRegistry;
  repo?: HatoRepository;
  homeDir?: string;
  /** Disable reading host CLI config/cache files (useful in isolated tests). */
  skipHostFs?: boolean;
}

/**
 * Synchronously build a zero-blocking catalog of selectable models and thinking levels
 * for a single worker backend from in-memory caches, SQLite probe snapshots, and config.
 */
export function buildWorkerModelCatalog(
  params: BuildWorkerModelCatalogParams,
): WorkerBackendModelCatalog {
  const { backend, config, modelRegistry, repo } = params;

  if (backend === "builtin-pi") {
    if (!modelRegistry) {
      return {
        backend,
        models: [],
        displayModels: [],
        thinkingLevels: [...WORKER_THINKING_LEVELS],
        rawModelIds: [],
        probedModelCount: 0,
      };
    }
    const defaultSlot = modelRegistry.resolveSlot("worker");
    const defaultThinkingLevel = modelRegistry.resolveSlotThinkingLevel("worker");
    const targets = modelRegistry.listTargets();
    const levelSet = new Set<string>(["off"]);
    const displayModels = targets.map((target) => {
      try {
        const resolved = modelRegistry.resolveTarget(target);
        if (resolved.model.reasoning) {
          for (const lvl of getSupportedThinkingLevels(resolved.model)) {
            levelSet.add(lvl);
          }
          return target;
        }
        return `${target} (no-thinking)`;
      } catch {
        return target;
      }
    });
    const thinkingLevels = [...WORKER_THINKING_LEVELS].filter(
      (lvl) => levelSet.has(lvl) || levelSet.size <= 1,
    );
    return {
      backend,
      defaultModel: defaultSlot.target,
      defaultThinkingLevel,
      models: targets,
      displayModels,
      thinkingLevels: thinkingLevels.length > 0 ? thinkingLevels : [...WORKER_THINKING_LEVELS],
      rawModelIds: targets,
      probedModelCount: targets.length,
    };
  }

  const configured = getConfiguredExternalModelAndEffort(config, backend);
  const command = resolveAcpCommand(backend, config);
  const inMemory = params.skipHostFs ? [] : (getCachedExternalCliModels(backend, command) ?? []);
  const persistedEntry = readPersistedProbeForBackend(repo, backend);
  const persistedModels = Array.isArray(persistedEntry?.models) ? persistedEntry.models : [];
  const personaAgyModels =
    backend === "antigravity-cli" && inMemory.length === 0 && persistedModels.length === 0
      ? readPersistedPersonaAgyModels(repo)
      : [];

  const hostModels: string[] = [];
  let hostDefaultModel: string | undefined;
  let hostDefaultEffort: string | undefined;
  if (!params.skipHostFs) {
    const hostDefaults = readHostCliDefaults(backend, params.homeDir);
    if (typeof hostDefaults.summary.model === "string" && hostDefaults.summary.model.trim()) {
      hostDefaultModel = hostDefaults.summary.model.trim();
    }
    if (typeof hostDefaults.defaults.effort === "string" && hostDefaults.defaults.effort.trim()) {
      hostDefaultEffort = hostDefaults.defaults.effort.trim();
    }
    if (backend === "codex-cli") {
      for (const m of readCodexCachedModels(params.homeDir)) {
        hostModels.push(m.id);
      }
    }
  }

  const probedIds = dedupeStrings([
    ...inMemory.map((m) => m.id),
    ...persistedModels.map((m) => m.id),
    ...personaAgyModels.map((m) => m.id),
    ...hostModels,
  ]);

  const builtinAliases = backend === "claude-code" ? ["sonnet", "opus", "haiku"] : [];
  const allRawIds = dedupeStrings([
    ...probedIds,
    ...builtinAliases,
    configured.model,
    hostDefaultModel,
  ]);

  const defaultModel = configured.model ?? hostDefaultModel;
  const defaultThinkingLevel =
    configured.effort ??
    (defaultModel ? splitSuffixedModelId(defaultModel)?.suffixLevel : undefined) ??
    hostDefaultEffort;

  if (backend === "antigravity-cli") {
    const { families, thinkingLevels } = collapseAgyModelFamilies(allRawIds);
    return {
      backend,
      defaultModel,
      defaultThinkingLevel,
      models: families.map((f) => f.base),
      displayModels: families.map((f) => f.display),
      thinkingLevels,
      rawModelIds: allRawIds,
      probedModelCount: probedIds.length,
    };
  }

  const persistedEffortOpt = persistedEntry?.options?.find((o) => o.key === "effort");
  const thinkingLevels =
    Array.isArray(persistedEffortOpt?.choices) && persistedEffortOpt.choices.length > 0
      ? [...persistedEffortOpt.choices]
      : backend === "codex-cli" && !params.skipHostFs
        ? readCodexSupportedEfforts(params.homeDir, defaultModel, hostDefaultEffort)
        : backend === "codex-cli"
          ? ["low", "medium", "high", "xhigh"]
          : ["low", "medium", "high", "xhigh", "max"];

  return {
    backend,
    defaultModel,
    defaultThinkingLevel,
    models: allRawIds,
    displayModels: allRawIds,
    thinkingLevels,
    rawModelIds: allRawIds,
    probedModelCount: probedIds.length,
  };
}

export function buildWorkerModelCatalogs(params: {
  config: HatoConfig;
  modelRegistry?: ModelRegistry;
  repo?: HatoRepository;
  backends?: readonly WorkerBackend[];
  homeDir?: string;
  skipHostFs?: boolean;
}): Map<WorkerBackend, WorkerBackendModelCatalog> {
  const backends = params.backends ?? listEnabledWorkerBackends(params.config);
  const map = new Map<WorkerBackend, WorkerBackendModelCatalog>();
  for (const backend of backends) {
    map.set(
      backend,
      buildWorkerModelCatalog({
        backend,
        config: params.config,
        modelRegistry: params.modelRegistry,
        repo: params.repo,
        homeDir: params.homeDir,
        skipHostFs: params.skipHostFs,
      }),
    );
  }
  return map;
}

/**
 * Validate and normalize a requested worker model ID for a specific backend.
 * Returns the canonical model string if valid for that backend, or `undefined` to fall back to default.
 */
export function validateWorkerModelForBackend(
  rawModel: string | undefined,
  backend: WorkerBackend,
  catalog: WorkerBackendModelCatalog | undefined,
  modelRegistry?: ModelRegistry,
): string | undefined {
  const trimmed = rawModel?.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "auto" || lower === "default") return undefined;
  if (!VALID_MODEL_ID_RE.test(trimmed)) return undefined;

  if (backend === "builtin-pi") {
    if (!modelRegistry) return undefined;
    const targets = modelRegistry.listTargets();
    const exact = targets.find((t) => t === trimmed);
    if (exact) return exact;
    const exactCI = targets.find((t) => t.toLowerCase() === lower);
    if (exactCI) return exactCI;
    if (!trimmed.includes("/")) {
      const bySuffix = targets.filter((t) => {
        const idx = t.indexOf("/");
        return idx > 0 && t.slice(idx + 1).toLowerCase() === lower;
      });
      if (bySuffix.length === 1) {
        return bySuffix[0];
      }
    }
    return undefined;
  }

  const registryTargets = new Set(
    (modelRegistry?.listTargets() ?? []).map((t) => t.toLowerCase()),
  );
  const rawList = catalog?.rawModelIds ?? [];
  const familyList = catalog?.models ?? [];

  const exactRaw = rawList.find((id) => id.toLowerCase() === lower);
  if (exactRaw) return exactRaw;

  const exactFamily = familyList.find((id) => id.toLowerCase() === lower);
  if (exactFamily) return exactFamily;

  if (backend === "antigravity-cli") {
    const split = splitSuffixedModelId(trimmed);
    if (split) {
      const matchedBase = familyList.find(
        (id) => id.toLowerCase() === split.baseModel.toLowerCase(),
      );
      if (matchedBase) {
        return `${matchedBase}-${split.suffixLevel}`;
      }
    }
    if ((catalog?.probedModelCount ?? 0) > 0) {
      return undefined;
    }
    if (trimmed.includes("/") || registryTargets.has(lower)) {
      return undefined;
    }
    return trimmed;
  }

  if (backend === "claude-code") {
    if (trimmed.includes("/") || registryTargets.has(lower)) {
      return undefined;
    }
    if (lower === "sonnet" || lower === "opus" || lower === "haiku" || /^claude-[a-z0-9._-]+$/i.test(trimmed)) {
      return trimmed;
    }
    return (catalog?.probedModelCount ?? 0) > 0 ? undefined : trimmed;
  }

  if (backend === "codex-cli") {
    if (trimmed.includes("/") || registryTargets.has(lower)) {
      return undefined;
    }
    return (catalog?.probedModelCount ?? 0) > 0 ? undefined : trimmed;
  }

  // opencode-v2 / external-pi may legitimately use provider/model format
  return (catalog?.probedModelCount ?? 0) > 0 ? undefined : trimmed;
}

function clipDisplayList(items: readonly string[], maxItems: number): string {
  if (items.length <= maxItems) {
    return items.join(", ");
  }
  return `${items.slice(0, maxItems).join(", ")} (+${items.length - maxItems} more)`;
}

/**
 * Format a compact, deterministic worker model summary for Persona's `delegate` tool description.
 */
export function formatPersonaWorkerModelSummary(params: {
  config: HatoConfig;
  modelRegistry?: ModelRegistry;
  repo?: HatoRepository;
  enabledBackends?: readonly WorkerBackend[];
  homeDir?: string;
  skipHostFs?: boolean;
}): string {
  const routingMode = params.config.worker.routing_mode ?? "smart";
  const allEnabled = params.enabledBackends ?? listEnabledWorkerBackends(params.config);
  const effectiveDefault = resolveEffectiveDefaultBackend(params.config);
  const targetBackends: WorkerBackend[] =
    routingMode === "always_default"
      ? [allEnabled.includes(effectiveDefault) ? effectiveDefault : (allEnabled[0] ?? "builtin-pi")]
      : [...allEnabled];

  const catalogs = buildWorkerModelCatalogs({
    config: params.config,
    modelRegistry: params.modelRegistry,
    repo: params.repo,
    backends: targetBackends,
    homeDir: params.homeDir,
    skipHostFs: params.skipHostFs,
  });

  const parts: string[] = [];
  for (const backend of targetBackends) {
    const cat = catalogs.get(backend);
    if (!cat) continue;
    const defaultDesc = [
      cat.defaultModel ? `model=${cat.defaultModel}` : "",
      cat.defaultThinkingLevel ? `thinking=${cat.defaultThinkingLevel}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    const modelsDesc =
      cat.displayModels.length > 0
        ? ` | models: ${clipDisplayList(cat.displayModels, 12)}`
        : "";
    const hasInlineLevels =
      backend === "antigravity-cli" && cat.displayModels.some((d) => d.includes("("));
    const thinkingDesc =
      !hasInlineLevels && cat.thinkingLevels.length > 0
        ? ` | thinking: ${cat.thinkingLevels.join("/")}`
        : "";
    parts.push(`${backend}${defaultDesc ? ` [default: ${defaultDesc}]` : ""}${modelsDesc}${thinkingDesc}`);
  }

  if (parts.length === 0) return "";
  return ` Worker models (${routingMode}): ${parts.join("; ")}. Choose optional model & thinking_level by task complexity (omit to use default/router choice).`;
}

/**
 * Format a structured worker model catalog section for NeutralRouter's prompt payload.
 */
export function formatRouterWorkerModelCatalog(
  catalogs: ReadonlyMap<WorkerBackend, WorkerBackendModelCatalog>,
  backends: readonly WorkerBackend[],
): string {
  const lines: string[] = [];
  for (const backend of backends) {
    const cat = catalogs.get(backend);
    if (!cat) continue;
    const defaultBits = [
      `default_model=${cat.defaultModel ?? "(backend default)"}`,
      `default_thinking=${cat.defaultThinkingLevel ?? "(backend default)"}`,
    ].join(", ");
    const modelsText =
      cat.displayModels.length > 0
        ? clipDisplayList(cat.displayModels, 24)
        : "(unprobed; omit model to keep default)";
    const thinkingText = cat.thinkingLevels.join("/");
    lines.push(
      `- ${backend}: ${defaultBits} | thinking_levels=[${thinkingText}] | models=[${modelsText}]`,
    );
  }
  return lines.length > 0 ? lines.join("\n") : "(none)";
}

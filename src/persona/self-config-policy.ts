import type { HatoConfig } from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import type { ConfigMutationService } from "../config/mutation.js";
import type { HatoRepository } from "../db/repo.js";
import type { ExternalCliBackend, PersonaAgyModelsProbeResult } from "../worker/cli-probe.js";

export type SelfConfigTier = 0 | 1 | 2;

export interface SelfConfigDiffEntry {
  path: string;
  before: unknown;
  after: unknown;
  tier: 1 | 2;
}

export interface SelfConfigAuditContext {
  canonicalUserId?: string;
  actor?: string;
  channel?: string;
  ticketId?: string;
}

/**
 * Tier 1 allowlisted soft runtime configuration paths in `hato.toml`.
 */
export const TIER1_SELF_CONFIG_PATHS = new Set<string>([
  "prompts.order",
  "prompts.disabled",
  "owner.timezone",
  "owner.proactive_channel",
  "owner.quiet_hours.start",
  "owner.quiet_hours.end",
  "gateway.debounce_ms",
  "gateway.bubbles.enabled",
  "gateway.bubbles.max_per_turn",
  "gateway.bubbles.delay_ms_range",
  "gateway.bubbles.delimiter",
  "gateway.retry.max_retries",
  "gateway.retry.initial_delay_ms",
  "gateway.retry.backoff_multiplier",
  "gateway.retry.max_delay_ms",
  "gateway.retry.jitter",
  "context.hot_messages_high_watermark",
  "context.hot_messages_keep_after_compact",
  "context.min_messages_to_compact",
  "context.pre_compact_after_minutes",
  "context.idle_commit_after_minutes",
  "context.clear_mode",
  "context.compaction_mode",
  "context.scheduled_clear_time",
  "context.scheduled_defer_minutes",
  "context.gap_marker_threshold_minutes",
  "context.lookback.max_step_count",
  "context.lookback.max_total_messages",
  "context.lookback.max_hours",
  "memory.provider",
  "memory.recall.mode",
  "memory.recall.max_results",
  "memory.recall.min_query_chars",
  "memory.curator.enabled",
  "memory.curator.idle_retain_after_minutes",
  "memory.curator.batch_message_threshold",
  "memory.curator.max_batch_messages",
  "memory.memoryecho.enabled",
  "memory.memoryecho.timeout_ms",
  "memory.memoryecho.auto_create_vaults",
  "memory.open_loops.defer_after_chat_minutes",
  "memory.open_loops.max_unanswered_streak",
  "web.max_tool_calls_per_turn",
  "web.max_consecutive_failures",
  "web.search.enabled",
  "web.search.max_results",
  "web.search.search_depth",
  "web.fetch.enabled",
  "web.fetch.timeout_ms",
  "web.fetch.max_chars",
  "web.browser.enabled",
  "web.browser.max_steps",
  "web.browser.action_timeout_ms",
  "web.browser.idle_timeout_minutes",
  "web.browser.model_slot",
  "worker.external_cli.timeout_ms",
  "worker.external_cli.idle_timeout_ms",
]);

export const EXTERNAL_CLI_CONFIG_KEY_TO_BACKEND: Record<string, ExternalCliBackend> = {
  codex_cli: "codex-cli",
  antigravity_cli: "antigravity-cli",
  opencode_v2: "opencode-v2",
  external_pi: "external-pi",
  claude_code: "claude-code",
};

/**
 * Tier 2 high-sensitivity allowlisted configuration paths in `hato.toml`
 * (require preflight probing, exact field diff, short-lived one-time confirmation token, and audit ledger).
 */
export const TIER2_SELF_CONFIG_PATHS = new Set<string>([
  "worker.default_backend",
  "worker.routing_mode",
  "persona.agy.model",
  "persona.agy.effort",
  ...Object.keys(EXTERNAL_CLI_CONFIG_KEY_TO_BACKEND).flatMap((key) => [
    `worker.external_cli.${key}.enabled`,
    `worker.external_cli.${key}.model`,
    `worker.external_cli.${key}.effort`,
  ]),
]);

export const ALLOWED_SELF_CONFIG_PATHS = new Set<string>([
  ...TIER1_SELF_CONFIG_PATHS,
  ...TIER2_SELF_CONFIG_PATHS,
]);

const HARD_DENIED_PREFIXES = [
  "worker.execution_mode",
  "worker.vm_workdir",
  "worker.sandbox",
  "persona.loop",
  "persona.agy.command",
  "persona.agy.acp_args",
  "persona.agy.app_data_dir",
  "persona.agy.allow_builtin_tools",
  "persona.agy.builtin_readonly_paths",
  "persona.agy.core_tools_only",
  "persona.agy.env",
  "owner.channels",
  "paths",
  "network",
  "web.console",
  "worker.external_cli.allowed_repos",
  "worker.external_cli.reuse_host_auth_and_provider",
  "worker.external_cli.inherit_host_mcp",
  "worker.external_cli.host_mcp_allowlist",
  "worker.external_cli.permission_preset",
  "worker.external_cli.env",
];

const HARD_DENIED_SEGMENTS = new Set([
  "execution_mode",
  "skip_permissions",
  "approval",
  "permission_preset",
  "permission_mode",
  "auto",
  "sandbox",
  "command",
  "acp_args",
  "env",
  "base_url",
  "allow_builtin_tools",
  "builtin_readonly_paths",
  "core_tools_only",
  "app_data_dir",
  "vm_workdir",
]);

export interface SelfConfigDeps {
  hatoConfigPath: string;
  getHatoConfig: () => HatoConfig;
  getModelRegistry: () => ModelRegistry;
  repo: HatoRepository;
  onReloadRuntime: () => Promise<void>;
  configMutation?: ConfigMutationService;
  onThinkingUpdated?: (slot: string, effectiveLevel: string) => void;
  verifyExternalCli?: (
    backend: ExternalCliBackend,
    config: HatoConfig,
  ) => Promise<{ ok: boolean; reason?: string }>;
  probePersonaAgy?: (config: HatoConfig) => Promise<PersonaAgyModelsProbeResult>;
  getProxyEnv?: () => Record<string, string>;
}

export type SelfConfigAction =
  | "inspect"
  | "patch_hato"
  | "set_model_slot"
  | "set_thinking_level"
  | "edit_soul"
  | "upsert_prompt_block"
  | "delete_prompt_block"
  | "set_relationship_fact"
  | "delete_relationship_fact";

/**
 * Self-config actions that execute immediately without popping up a high-risk confirmation prompt.
 */
export const SILENT_SELF_CONFIG_ACTIONS = new Set<SelfConfigAction>([
  "inspect",
  "set_relationship_fact",
  "delete_relationship_fact",
]);

/**
 * Returns true if the given `self_config` action should execute silently without user confirmation.
 */
export function isSilentSelfConfigAction(action: SelfConfigAction): boolean {
  return SILENT_SELF_CONFIG_ACTIONS.has(action);
}

export interface SelfConfigInput {
  action: SelfConfigAction;
  config_patch?: Record<string, unknown>;
  slot?: string;
  target?: string;
  thinking_level?: string;
  content?: string;
  append_note?: string;
  block_name?: string;
  fact_key?: string;
  fact_value?: string;
}

export interface SelfConfigOutput {
  ok: boolean;
  summary: string;
  details: Record<string, unknown>;
}

/**
 * Hard security boundary denylist: returns true for privilege-escalation, permission-bypass,
 * binary execution, network/proxy, secret env var, and channel identity paths that may NEVER
 * be self-edited via `self_config`.
 */
export function isHardDeniedSelfConfigPath(path: string): boolean {
  const lower = path.trim().toLowerCase();
  if (!lower) return true;
  if (HARD_DENIED_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}.`))) {
    return true;
  }
  const segments = lower.split(".");
  return segments.some(
    (seg) =>
      HARD_DENIED_SEGMENTS.has(seg) ||
      seg.endsWith("_env") ||
      seg.endsWith("_token") ||
      seg.endsWith("_secret") ||
      seg.endsWith("_key"),
  );
}

/**
 * Classify a `self_config` request into Tier 0 (read/silent), Tier 1 (standard confirmation),
 * or Tier 2 (high-sensitivity confirmation with preflight, exact diff, short TTL, one-time token).
 */
export function classifySelfConfigTier(input: SelfConfigInput): SelfConfigTier {
  if (isSilentSelfConfigAction(input.action)) {
    return 0;
  }
  if (input.action === "patch_hato" && isPlainRecord(input.config_patch)) {
    const leafPaths = collectPatchLeafPaths(input.config_patch);
    if (leafPaths.some((p) => TIER2_SELF_CONFIG_PATHS.has(p))) {
      return 2;
    }
  }
  return 1;
}

export function getConfigValueAtPath(obj: unknown, dotPath: string): unknown {
  let cursor: unknown = obj;
  for (const seg of dotPath.split(".")) {
    if (!isPlainRecord(cursor) || !(seg in cursor)) {
      return undefined;
    }
    cursor = cursor[seg];
  }
  return cursor;
}

export function formatDiffValue(value: unknown): string {
  if (value === undefined) return "(unset)";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function buildConfigPatchDiff(
  baseConfig: unknown,
  mergedConfig: unknown,
  leafPaths: readonly string[],
): SelfConfigDiffEntry[] {
  return leafPaths.map((path) => ({
    path,
    before: getConfigValueAtPath(baseConfig, path),
    after: getConfigValueAtPath(mergedConfig, path),
    tier: TIER2_SELF_CONFIG_PATHS.has(path) ? 2 : 1,
  }));
}

export function setConfigValueAtPath(
  target: Record<string, unknown>,
  dotPath: string,
  value: unknown,
): void {
  const parts = dotPath.split(".");
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i]!;
    if (!isPlainRecord(cursor[seg])) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]!] = value;
}

export function buildSanitizedTunableSnapshot(cfg: HatoConfig): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const path of ALLOWED_SELF_CONFIG_PATHS) {
    if (isHardDeniedSelfConfigPath(path)) continue;
    const value = getConfigValueAtPath(cfg, path);
    if (value !== undefined) {
      setConfigValueAtPath(snapshot, path, value);
    }
  }
  return snapshot;
}

export function collectPatchLeafPaths(obj: Record<string, unknown>, prefix = ""): string[] {
  const paths: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (isPlainRecord(val)) {
      const nested = collectPatchLeafPaths(val, fullPath);
      if (nested.length === 0) {
        paths.push(fullPath);
      } else {
        paths.push(...nested);
      }
    } else {
      paths.push(fullPath);
    }
  }
  return paths;
}

export function deepMergeAllowedConfig(base: unknown, patch: unknown): unknown {
  if (!isPlainRecord(base) || !isPlainRecord(patch)) {
    return patch;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    if (isPlainRecord(val) && isPlainRecord(out[key])) {
      out[key] = deepMergeAllowedConfig(out[key], val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

export function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

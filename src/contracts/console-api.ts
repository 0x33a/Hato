/**
 * Zero-dependency shared contracts between the Hato backend (`src/`) and the
 * Web Console frontend (`web/src/`). Keep this module free of Node or DOM
 * imports so both `tsc`, Vite, and Bun tests can import it directly.
 */

export const SAFE_PROMPT_BLOCK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;

export type ParsedPromptBlockFilename =
  | { ok: true; filename: string }
  | { ok: false; error: string };

/**
 * Validate and normalize a user prompt block filename inside `prompts_dir/blocks/`.
 * Rejects path separators, parent traversal, spaces, and disallowed characters.
 */
export function parsePromptBlockFilename(rawName: string): ParsedPromptBlockFilename {
  const trimmed = rawName.trim();
  const base = trimmed.endsWith(".md") ? trimmed.slice(0, -3) : trimmed;
  if (
    !base ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    !SAFE_PROMPT_BLOCK_NAME_RE.test(base)
  ) {
    return {
      ok: false,
      error: `非法提示词块名称 "${rawName}"：仅允许字母、数字、点、短横线或下划线（不含路径分隔符或 ..）`,
    };
  }
  return { ok: true, filename: `${base}.md` };
}

export type SharedExternalCliPermissionPreset =
  | "follow_host"
  | "auto_safe"
  | "yolo"
  | "read_only"
  | "custom";

export interface SharedProxyRuleConfig {
  name: string;
  url: string;
  scope: string[];
}

export interface SharedRetryPolicyTomlConfig {
  max_retries: number;
  initial_delay_ms: number;
  backoff_multiplier: number;
  max_delay_ms: number;
  jitter: boolean;
}

export type SharedMemorySyncBank = "persona" | "tech" | "notebook";
export type SharedMemorySyncStatus = "synced" | "degraded" | "denied" | "error" | "erased";

export type SharedProactiveChannelOption = "tg" | "qq" | "app" | "last_active";

export interface SharedAppPairingCodeResponse {
  ok: boolean;
  id: string;
  code: string;
  formatted_code: string;
  qr_uri: string;
  server_pubkey_fp: string;
  expires_at: number;
}

export interface SharedAppPairedDeviceRecord {
  device_id: string;
  name: string;
  platform: string;
  app_version: string;
  suite: string;
  key_fingerprint: string;
  is_current: boolean;
  online: boolean;
  last_ack_seq: number;
  last_seen_at: number;
  created_at: number;
}

export interface SharedHatoConfig {
  paths: {
    sqlite: string;
    workspaces_dir: string;
    prompts_dir: string;
    skills_dir?: string;
  };
  prompts?: {
    order?: string[];
    disabled?: string[];
  };
  owner: {
    canonical_user_id: string;
    timezone: string;
    proactive_channel: SharedProactiveChannelOption;
    quiet_hours: { start: string; end: string };
    channels: {
      tg: { user_ids: Array<number | string> };
      qq: { open_ids: string[] };
    };
  };
  network?: {
    proxies?: SharedProxyRuleConfig[];
  };
  llm_retry?: {
    max_retries?: number;
    initial_delay_ms?: number;
    backoff_multiplier?: number;
    max_delay_ms?: number;
    jitter?: boolean;
    notify_after_retry?: number;
  };
  web?: {
    max_tool_calls_per_turn?: number;
    max_consecutive_failures?: number;
    search?: {
      provider: "tavily";
      enabled: boolean;
      api_key_env: string;
      base_url: string;
      max_results: number;
      search_depth: "basic" | "advanced";
    };
    fetch?: {
      enabled: boolean;
      timeout_ms: number;
      max_chars: number;
    };
    browser?: {
      enabled: boolean;
      headless: "auto" | boolean;
      channel?: string;
      executable_path?: string;
      profile_dir: string;
      max_steps: number;
      action_timeout_ms: number;
      idle_timeout_minutes: number;
      xvfb: "auto" | boolean;
      display?: string;
      model_slot?: "persona" | "worker" | "router" | "curator";
      novnc_hint?: string;
    };
    console?: {
      enabled: boolean;
      host: string;
      port: number;
      auth_token_env?: string;
    };
  };
  gateway: {
    debounce_ms: number;
    retry?: SharedRetryPolicyTomlConfig;
    bubbles: {
      enabled: boolean;
      max_per_turn: number;
      delay_ms_range: [number, number];
      delimiter: string;
    };
    telegram: {
      enabled: boolean;
      base_url: string;
      bot_token_env: string;
      mode: "polling";
    };
    qq: {
      enabled: boolean;
      base_url: string;
      app_id: string;
      client_secret_env: string;
      fallback_channel: "tg" | "none";
    };
  };
  context: {
    hot_messages_high_watermark: number;
    hot_messages_keep_after_compact: number;
    min_messages_to_compact: number;
    pre_compact_after_minutes: number;
    idle_commit_after_minutes: number;
    clear_mode?: "cache" | "scheduled" | "idle";
    compaction_mode?: "curator" | "reuse_conversation";
    scheduled_clear_time?: string;
    scheduled_defer_minutes?: number;
    gap_marker_threshold_minutes: number;
    lookback: {
      max_step_count: number;
      max_total_messages: number;
      max_hours: number;
    };
  };
  persona?: {
    loop?: "builtin" | "agy";
    agy?: {
      command?: string;
      model?: string;
      effort?: string;
      app_data_dir?: string;
      acp_args?: string[];
      steer_debounce_ms?: number;
      silent_timeout_ms?: number;
      allow_builtin_tools?: boolean;
      builtin_readonly_paths?: string[];
      core_tools_only?: boolean;
      env?: Record<string, string>;
    };
  };
  memory: {
    provider?: "none" | "memoryecho" | "hindsight";
    recall?: {
      mode: "hybrid" | "auto" | "tool" | "off";
      max_results: number;
      min_query_chars: number;
    };
    curator?: {
      enabled: boolean;
      idle_retain_after_minutes: number;
      batch_message_threshold: number;
      max_batch_messages: number;
    };
    memoryecho?: {
      enabled: boolean;
      base_url: string;
      api_key_env: string;
      timeout_ms: number;
      auto_create_vaults: boolean;
      vaults: {
        persona: string;
        tech: string;
        notebook?: string;
      };
    };
    hindsight?: {
      base_url: string;
      embedding_dimensions?: number;
      banks: {
        persona: string;
        tech: string;
        notebook?: string;
      };
    };
    open_loops: {
      defer_after_chat_minutes: number;
      max_unanswered_streak: number;
    };
  };
  worker: {
    default_backend:
      | "builtin-pi"
      | "codex-cli"
      | "antigravity-cli"
      | "opencode-v2"
      | "external-pi"
      | "claude-code";
    routing_mode?: "smart" | "always_default";
    execution_mode?: "isolated" | "vm_unrestricted";
    vm_workdir?: string;
    workspace_ttl_days: number;
    external_cli: {
      allowed_repos: string[];
      reuse_host_auth_and_provider?: boolean;
      inherit_host_mcp?: boolean;
      host_mcp_allowlist?: string[];
      permission_preset?: SharedExternalCliPermissionPreset;
      timeout_ms?: number;
      idle_timeout_ms?: number;
      env?: Record<string, string>;
      codex_cli?: {
        enabled?: boolean;
        command?: string;
        acp_args?: string[];
        permission_preset?: SharedExternalCliPermissionPreset;
        sandbox?: string;
        approval?: string;
        effort?: string;
        model?: string;
      };
      antigravity_cli?: {
        enabled?: boolean;
        command?: string;
        acp_args?: string[];
        permission_preset?: SharedExternalCliPermissionPreset;
        mode?: string;
        skip_permissions?: boolean;
        sandbox?: boolean;
        effort?: string;
        model?: string;
      };
      opencode_v2?: {
        enabled?: boolean;
        command?: string;
        acp_args?: string[];
        permission_preset?: SharedExternalCliPermissionPreset;
        permission_mode?: string;
        auto?: boolean;
        agent?: string;
        effort?: string;
        model?: string;
      };
      external_pi?: {
        enabled?: boolean;
        command?: string;
        acp_args?: string[];
        permission_preset?: SharedExternalCliPermissionPreset;
        effort?: string;
        model?: string;
      };
      claude_code?: {
        enabled?: boolean;
        command?: string;
        acp_args?: string[];
        permission_preset?: SharedExternalCliPermissionPreset;
        permission_mode?: string;
        skip_permissions?: boolean;
        effort?: string;
        model?: string;
      };
    };
  };
  updates?: {
    check_enabled?: boolean;
    channel?: "stable" | "nightly";
    im_notify_enabled?: boolean;
    check_interval_hours?: number;
  };
}

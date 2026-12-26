import type {
  ExternalCliPermissionPreset,
  HatoConfig,
} from "./types-shared.js";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type SlotThinkingMap = Partial<Record<keyof ModelsFileConfig["slots"], ThinkingLevel>>;

export interface SlotView {
  slot: string;
  target: string;
  api: string;
  baseUrl: string;
  thinkingLevel?: ThinkingLevel;
  supportedThinkingLevels?: ThinkingLevel[];
  reasoning?: boolean;
}

export interface CliOptionChoice {
  key: string;
  label: string;
  kind: "enum" | "boolean";
  choices?: string[];
  hostDefault?: string | boolean;
  effectiveHatoValue?: string | boolean;
}

export interface ExternalCliModelOption {
  id: string;
  label?: string;
}

export interface ExternalCliProbeEntry {
  backend: "codex-cli" | "antigravity-cli" | "opencode-v2" | "external-pi" | "claude-code";
  enabled: boolean;
  command: string;
  commandSource?: "default" | "configured";
  resolvedPath?: string;
  installed: boolean;
  available: boolean;
  version?: string;
  v2Verified?: boolean;
  reason?: string;
  hostConfigPath?: string;
  hostSummary: Record<string, string | boolean | string[]>;
  options: CliOptionChoice[];
  models?: ExternalCliModelOption[];
  effectiveArgsPreview: string[];
  probedAtMs: number;
}

export interface WorkerCliProbeResponse {
  ok: boolean;
  hatoOnlyScope: boolean;
  permissionPreset: ExternalCliPermissionPreset;
  probes: ExternalCliProbeEntry[];
}

export interface ModelDefinitionConfig {
  id: string;
  name?: string;
  api?: string;
  base_url?: string;
  headers?: Record<string, string>;
  cache_ttl_minutes?: number;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  context_window?: number;
  max_tokens?: number;
  cost?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
  };
  thinking_level_map?: Record<string, string | null>;
  compat?: Record<string, unknown>;
  models_dev?: {
    enabled: boolean;
    model_ref: string;
  };
}

export interface ModelsDevMappedMetadata {
  ref: string;
  providerId: string;
  providerName: string;
  modelId: string;
  name: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  context_window?: number;
  max_tokens?: number;
  cost?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
  };
}

export interface ModelsDevSearchItem {
  ref: string;
  name: string;
  providerName: string;
  reasoning: boolean;
  supportsVision: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

export interface UpstreamModelEntry {
  id: string;
  name?: string;
  ownedBy?: string;
  created?: number;
  group: string;
  modelsDev?: ModelsDevMappedMetadata;
}

export interface ProviderConfig {
  name?: string;
  slug?: string;
  api: string;
  base_url: string;
  api_key_env?: string;
  cache_ttl_minutes?: number;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  models: ModelDefinitionConfig[];
}

export interface ModelsFileConfig {
  slots: {
    persona: string;
    router: string;
    curator: string;
    worker: string;
    hindsight_llm: string;
    vision?: string;
  };
  slot_thinking?: SlotThinkingMap;
  providers: Record<string, ProviderConfig>;
}

export interface SecretState {
  key: string;
  configured: boolean;
  masked: string;
}

export interface PromptBlockRecord {
  name: string;
  path: string;
  content: string;
  defaultDisabled?: boolean;
}

export interface PromptLayersSnapshot {
  mode: "layered" | "legacy";
  order: string[];
  disabled: string[];
  blocks: PromptBlockRecord[];
  systemPath: string;
  systemText: string;
  soulPath: string;
  soulText: string;
  combinedText: string;
  systemInjectedText?: string;
}

export interface TelegramUserProfile {
  id: string;
  ok: boolean;
  firstName?: string;
  lastName?: string;
  username?: string;
  displayName?: string;
  avatarDataUrl?: string;
  error?: string;
}

export interface ConfigSnapshotResponse {
  ok: boolean;
  hatoConfig: HatoConfig;
  modelsConfig: ModelsFileConfig;
  promptPath: string;
  promptText: string;
  promptLayers: PromptLayersSnapshot;
  secretStates: SecretState[];
}

export interface SaveConfigResponse {
  ok: boolean;
  path?: string;
  backupPath?: string;
  slots: SlotView[];
  proxyCount: number;
  changes?: string[];
  hatoConfig?: HatoConfig;
  promptPath?: string;
  promptText?: string;
  promptLayers?: PromptLayersSnapshot;
  error?: string;
}

export type HomeChannelPlatform = "tg" | "qq";
import type { SharedProactiveChannelOption } from "../../../src/contracts/console-api.js";

export type ProactiveChannelOption = SharedProactiveChannelOption;

export interface PlatformHomeBinding {
  bound: boolean;
  channel: HomeChannelPlatform;
  targetId: string | null;
  source: "config" | null;
}

export interface PlatformHomeEntry extends PlatformHomeBinding {
  enabled: boolean;
  whitelistCount: number;
  pairing: {
    code: string;
    command: string;
    expiresAt: number;
  } | null;
}

export interface HomeBindingsResponse {
  ok: boolean;
  proactiveChannel: ProactiveChannelOption;
  lastActiveChannel: HomeChannelPlatform | null;
  platforms: {
    tg: PlatformHomeEntry;
    qq: PlatformHomeEntry;
  };
}

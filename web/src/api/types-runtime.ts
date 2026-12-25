import type {
  HomeChannelPlatform,
  PlatformHomeBinding,
  ProactiveChannelOption,
} from "./types-config.js";

export interface RuntimeLogEntry {
  id: number;
  timestampMs: number;
  timeText: string;
  category: string;
  scope: string;
  message: string;
}

export type LogStreamEvent =
  | { type: "snapshot"; logs: RuntimeLogEntry[] }
  | { type: "log"; entry: RuntimeLogEntry };

export interface HealthResponse {
  ok: boolean;
  version?: string;
  githubUrl?: string;
  update?: {
    channel: "stable" | "nightly";
    hasUpdate: boolean;
    latestTag: string | null;
    releaseUrl: string;
  };
  uptimeSec: number;
  telegramEnabled: boolean;
  pendingTakeover: boolean;
  authRequired: boolean;
  runtime?: {
    isRoot: boolean;
    inDocker: boolean;
    showRootWarning: boolean;
  };
  console: {
    host: string;
    port: number;
  };
}

export interface OverviewResponse {
  ok: boolean;
  version?: string;
  githubUrl?: string;
  update?: {
    channel: "stable" | "nightly";
    hasUpdate: boolean;
    latestTag: string | null;
    releaseUrl: string;
  };
  uptimeSec: number;
  homes?: {
    tg: PlatformHomeBinding;
    qq: PlatformHomeBinding;
    proactiveChannel: ProactiveChannelOption;
    lastActiveChannel: HomeChannelPlatform | null;
  };
  gateways: {
    telegram: {
      enabled: boolean;
      running: boolean;
      online: boolean;
      username?: string;
      displayName?: string;
      botId?: string;
      avatarUrl?: string;
      whitelistCount: number;
    };
    qq: {
      enabled: boolean;
      running: boolean;
      online: boolean;
      sessionId?: string;
      username?: string;
      botId?: string;
      avatarUrl?: string;
      whitelistCount: number;
    };
  };
  messages: {
    total: number;
    inbound: number;
    outbound: number;
    last24h: number;
    hotCount: number;
    byChannel: { tg: number; qq: number; app: number };
  };
  tickets: {
    total: number;
    active: number;
    done: number;
    failed: number;
  };
  turns: {
    total: number;
    last24h: number;
    avgLatencyMs: number | null;
    avgCacheHitRate: number | null;
  };
  runtime: {
    personaModel: string;
    personaLoop?: "builtin" | "agy";
    routerModel: string;
    workerBackend: string;
    workerRoutingMode: string;
    memoryProvider: string;
    pendingTakeover: boolean;
    agyActive?: boolean;
    agyRoles?: Array<"persona" | "worker">;
  };
}

export interface AgyUsageBucket {
  id: string;
  name: string;
  description?: string;
  window: string;
  remainingFraction: number;
  remainingPercent: number;
  usedPercent: number;
  resetTime: string | null;
}

export interface AgyUsageGroup {
  name: string;
  description?: string;
  buckets: AgyUsageBucket[];
}

export interface AgyUsageSnapshot {
  ok: boolean;
  active: boolean;
  roles: Array<"persona" | "worker">;
  command: string;
  fetchedAt: string;
  description?: string;
  groups: AgyUsageGroup[];
  rawText?: string;
  error?: string;
}

export interface ProbeItemResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  skipped?: boolean;
  testedAtMs?: number;
  modelCount?: number;
  providerCount?: number;
}

export interface ProbeResponse {
  ok: boolean;
  results: {
    telegram?: ProbeItemResult;
    qq?: ProbeItemResult;
    tavily?: ProbeItemResult;
    memory?: ProbeItemResult;
    models_dev?: ProbeItemResult;
  };
}

export type TraceStepRecord =
  | {
      kind: "assistant";
      step: number;
      text: string;
      thinking?: string;
      toolCalls: Array<{ id: string; name: string; args: unknown }>;
      stopReason?: string;
      errorMessage?: string;
      tokens?: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
      };
    }
  | {
      kind: "tool";
      step: number;
      toolCallId?: string;
      name: string;
      args?: unknown;
      output: string;
      isError?: boolean;
    };

export interface TurnTraceRecord {
  id: string;
  canonicalUserId: string;
  slot: string;
  provider: string;
  modelId: string;
  api: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
  ttftMs: number | null;
  tps: number | null;
  latencyMs: number;
  userPreview: string | null;
  recalledIdsJson: string;
  timeCardText: string;
  toolCallsJson: string;
  stepsJson?: string;
  costUsd?: number | null;
  createdAt: number;
}

export interface StaticsSummary {
  turns: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalPromptTokens: number;
  totalOutputTokens: number;
  weightedCacheHitRate: number;
  warmCacheHitRate: number | null;
  warmTurns: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  avgTtftMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  measuredTtftCount: number;
  avgDecodeTps: number | null;
  avgE2eTps: number | null;
  measuredTpsCount: number;
  totalCostUsd?: number;
  totalSavedUsd?: number;
  pricedTurns?: number;
}

export interface StaticsResponse {
  ok: boolean;
  summary: StaticsSummary;
  traces: TurnTraceRecord[];
}

export interface LiveTraceSnapshot {
  id: string;
  canonicalUserId: string;
  slot: string;
  provider: string;
  modelId: string;
  api: string;
  userPreview: string | null;
  startedAt: number;
  updatedAt: number;
  status: "running";
  toolCalls: string[];
  steps: TraceStepRecord[];
  progressNote?: string;
}

export type TraceStreamEvent =
  | { type: "snapshot"; active: LiveTraceSnapshot[] }
  | { type: "active_update"; active: LiveTraceSnapshot[] }
  | { type: "trace_inserted"; traceId: string; slot: string; createdAt: number };

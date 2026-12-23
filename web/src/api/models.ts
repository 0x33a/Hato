import type {
  ExternalCliModelOption,
  ModelDefinitionConfig,
  ModelsDevMappedMetadata,
  ModelsDevSearchItem,
  UpstreamModelEntry,
} from "./types-config.js";
import { requestJson } from "./client.js";

export const modelsApi = {
  testModel: (input: {
    providerSlug: string;
    api: string;
    baseUrl: string;
    apiKeyEnv?: string;
    apiKeyOverride?: string;
    providerHeaders?: Record<string, string>;
    providerCompat?: Record<string, unknown>;
    model: ModelDefinitionConfig;
  }) =>
    requestJson<{
      ok: boolean;
      result: {
        ok: boolean;
        target: string;
        providerSlug: string;
        api: string;
        baseUrl: string;
        apiKeyEnv: string;
        latencyMs: number;
        replyPreview?: string;
        inputTokens?: number;
        outputTokens?: number;
        error?: string;
      };
    }>("/api/config/models/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
  lookupModelsDev: (ref: string, refresh = false) => {
    const q = new URLSearchParams({ ref });
    if (refresh) q.set("refresh", "1");
    return requestJson<{ ok: boolean; metadata: ModelsDevMappedMetadata }>(
      `/api/models-dev/lookup?${q.toString()}`,
    );
  },
  searchModelsDev: (q: string, limit = 15) => {
    const params = new URLSearchParams({ q, limit: String(limit) });
    return requestJson<{ ok: boolean; items: ModelsDevSearchItem[] }>(
      `/api/models-dev/search?${params.toString()}`,
    );
  },
  fetchUpstreamModels: (input: {
    providerSlug: string;
    api: string;
    baseUrl: string;
    apiKeyEnv?: string;
    apiKeyOverride?: string;
    providerHeaders?: Record<string, string>;
  }) =>
    requestJson<{
      ok: boolean;
      models: UpstreamModelEntry[];
      fetchedFrom: string;
      latencyMs: number;
    }>("/api/config/models/upstream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
  getWorkerCliModels: (
    backend: "codex-cli" | "antigravity-cli" | "opencode-v2" | "external-pi" | "claude-code",
  ) =>
    requestJson<{ ok: boolean; backend: string; models: ExternalCliModelOption[] }>(
      `/api/worker/cli-models?backend=${encodeURIComponent(backend)}`,
    ),
  getPersonaAgyModels: (refresh = false) =>
    requestJson<{
      ok: boolean;
      command: string;
      resolvedPath?: string;
      installed: boolean;
      models: ExternalCliModelOption[];
      error?: string;
    }>(`/api/persona/agy/models${refresh ? "?refresh=1" : ""}`),
};

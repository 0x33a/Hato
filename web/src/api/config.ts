import type {
  ConfigSnapshotResponse,
  ModelsFileConfig,
  SaveConfigResponse,
  SecretState,
  SlotView,
  ThinkingLevel,
} from "./types-config.js";
import type {
  HatoConfig,
} from "./types-shared.js";
import { requestJson } from "./client.js";

export const configApi = {
  getConfig: async (token?: string, signal?: AbortSignal) => {
    const snap = await requestJson<ConfigSnapshotResponse>("/api/config", { signal }, token);
    if (!snap.ok || !snap.hatoConfig || !snap.modelsConfig) {
      throw new Error("控制台配置响应无效");
    }
    return snap;
  },
  saveHatoConfig: (config: HatoConfig, opts?: { preserveSections?: Array<"prompts"> }) =>
    requestJson<SaveConfigResponse>("/api/config/hato", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config,
        ...(opts?.preserveSections?.length ? { preserveSections: opts.preserveSections } : {}),
      }),
    }),
  saveModelsConfig: (config: ModelsFileConfig) =>
    requestJson<SaveConfigResponse>("/api/config/models", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config }),
    }),
  setSlotThinking: (slot: string, level: ThinkingLevel | "auto" | null) =>
    requestJson<{
      ok: boolean;
      slot: string;
      requested: ThinkingLevel | null;
      effective: ThinkingLevel;
      reasoningSupported: boolean;
      slots: SlotView[];
    }>("/api/config/thinking", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slot, level }),
    }),
  savePrompt: (promptText: string) =>
    requestJson<SaveConfigResponse>("/api/config/prompt", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ promptText }),
    }),
  savePromptOrder: (order: string[], disabled: string[]) =>
    requestJson<SaveConfigResponse>("/api/config/prompts/order", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ order, disabled }),
    }),
  upsertPromptBlock: (name: string, content: string, enabled?: boolean) =>
    requestJson<SaveConfigResponse & { block?: { name: string; path: string } }>(
      "/api/config/prompts/block",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, content, enabled }),
      },
    ),
  deletePromptBlock: (name: string) =>
    requestJson<SaveConfigResponse>(
      `/api/config/prompts/block?name=${encodeURIComponent(name)}`,
      {
        method: "DELETE",
      },
    ),
  saveSecrets: (updates: Record<string, string | null>) =>
    requestJson<{ ok: boolean; writtenKeys: string[]; deletedKeys?: string[]; secretStates: SecretState[]; changes?: string[] }>(
      "/api/config/secrets",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updates }),
      },
    ),
  reloadConfig: () =>
    requestJson<SaveConfigResponse>("/api/config/reload", {
      method: "POST",
    }),
};

import type {
  MemoryForgetSummary,
  MemoryOverviewResponse,
  MemoryRecallResult,
  MemoryRetainSummary,
  MemorySyncRecord,
} from "./types-memory.js";
import type {
  MemorySyncBank,
  MemorySyncStatus,
} from "./types-shared.js";
import { requestJson } from "./client.js";

export const memoryApi = {
  getMemoryOverview: () => requestJson<MemoryOverviewResponse>("/api/memory/overview"),
  listMemoryRecords: (params?: {
    bank?: MemorySyncBank;
    status?: MemorySyncStatus;
    includeErased?: boolean;
    q?: string;
    limit?: number;
  }) => {
    const q = new URLSearchParams();
    if (params?.bank) q.set("bank", params.bank);
    if (params?.status) q.set("status", params.status);
    if (params?.includeErased) q.set("includeErased", "1");
    if (params?.q?.trim()) q.set("q", params.q.trim());
    if (params?.limit) q.set("limit", String(params.limit));
    const qs = q.toString();
    return requestJson<{ ok: boolean; records: MemorySyncRecord[] }>(
      `/api/memory/records${qs ? `?${qs}` : ""}`,
    );
  },
  recallMemory: (input: { query: string; bank?: MemorySyncBank; limit?: number }) =>
    requestJson<{ ok: boolean; result: MemoryRecallResult }>("/api/memory/recall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
  syncMemory: (input?: { includeDenied?: boolean }) =>
    requestJson<{ ok: boolean; summary: MemoryRetainSummary }>("/api/memory/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input ?? {}),
    }),
  forgetMemory: (input: { recordIds?: string[]; query?: string }) =>
    requestJson<{ ok: boolean; summary: MemoryForgetSummary }>("/api/memory/forget", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
};

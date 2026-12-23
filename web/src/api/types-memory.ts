import type {
  MemorySyncBank,
  MemorySyncStatus,
} from "./types-shared.js";

export interface MemorySyncRecord {
  id: string;
  canonicalUserId: string;
  provider: string;
  bank: MemorySyncBank;
  vaultId: string | null;
  sourceMsgIds: string[];
  content: string;
  externalMemoryId: string | null;
  status: MemorySyncStatus;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface MemorySyncStats {
  total: number;
  synced: number;
  degraded: number;
  denied: number;
  error: number;
  erased: number;
  pendingRawMessages: number;
}

export interface MemoryVaultInfo {
  id: string;
  name: string;
  description: string | null;
  vaultType: string;
  memoryCount: number;
  storageBytes: number;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryUsageSummary {
  vaultCount: number;
  periodKind: string;
  periodStart: string;
  periodEnd: string;
  unitsPerCredit: number;
  createCredits: number;
  createCount: number;
  queryCredits: number;
  queryCount: number;
  userPaidCredits: number;
}

export interface WorkingMemoryState {
  canonicalUserId: string;
  userProfile: string;
  summary: string;
  openLoops: string[];
  updatedAt: number;
}

export interface MemoryRecallItem {
  id: string;
  bank: MemorySyncBank;
  content: string;
  role?: string;
  score?: number;
  createdAt?: string;
  metadata?: Record<string, unknown> | null;
}

export interface MemoryRecallResult {
  ok: boolean;
  bank: MemorySyncBank;
  items: MemoryRecallItem[];
  degraded: boolean;
  fallbackMessages?: MemoryRecallItem[];
  errorCode?: string;
  errorMessage?: string;
}

export interface MemoryOverviewResponse {
  ok: boolean;
  provider: "memoryecho" | "hindsight" | "none";
  configured: boolean;
  stats: MemorySyncStats;
  vaults: MemoryVaultInfo[];
  usage: MemoryUsageSummary | null;
  workingMemory: WorkingMemoryState;
}

export interface MemoryRetainSummary {
  processedMessages: number;
  extractedCount: number;
  syncedCount: number;
  degradedCount: number;
  deniedCount: number;
  errorCount: number;
  retriedCount: number;
}

export interface MemoryForgetSummary {
  matchedCount: number;
  erasedLocalCount: number;
  erasedRemoteCount: number;
  alreadyErasedCount: number;
  missingRemoteCount: number;
  unmappedCount: number;
  failedCount: number;
  errors: string[];
  matchedContents: string[];
}

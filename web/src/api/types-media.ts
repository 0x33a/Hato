export interface StickerRecord {
  id: string;
  canonicalUserId: string;
  source: "user_send" | "tg_pack" | "auto_save";
  setName: string | null;
  emoji: string | null;
  tgFileId: string | null;
  localPath: string;
  mimeType: string;
  isAnimated: boolean;
  caption: string;
  emotions: string[];
  scenes: string[];
  style: string;
  status: "pending" | "ready" | "failed";
  errorMessage: string | null;
  useCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type NotebookEntryKind = "text" | "image" | "mixed";
export type NotebookIndexStatus = "synced" | "degraded" | "denied" | "error" | "local_only";

export interface NotebookEntryRecord {
  id: string;
  canonicalUserId: string;
  title: string;
  summary: string;
  reason: string;
  tags: string[];
  content: string;
  imagePath: string | null;
  imageMimeType: string | null;
  imageSha256: string | null;
  kind: NotebookEntryKind;
  hasText: boolean;
  hasImage: boolean;
  memoryProvider: string | null;
  memoryVaultId: string | null;
  externalMemoryId: string | null;
  indexStatus: NotebookIndexStatus;
  indexError: string | null;
  accessCount: number;
  lastAccessedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface NotebookStats {
  total: number;
  textCount: number;
  imageCount: number;
  mixedCount: number;
  syncedCount: number;
}

export interface NotebookListResponse {
  ok: boolean;
  entries: NotebookEntryRecord[];
  usedSemanticIndex: boolean;
  degraded: boolean;
  errorMessage?: string;
  memoryConfigured: boolean;
  stats: NotebookStats;
}

export interface NotebookReindexResponse {
  ok: boolean;
  total: number;
  synced: number;
  failed: number;
  errorMessage?: string;
}

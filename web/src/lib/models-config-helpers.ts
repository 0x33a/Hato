import type {
  ProviderDraft,
  UiModelEntry,
  UiProviderConfig,
} from "../components/console/models/types.js";

export const PROVIDER_DRAFT_STORAGE_KEY = "hato-provider-draft-v1";
export const SELECTED_MODEL_STORAGE_KEY = "hato-selected-model-v1";

export interface ModelTestOutcome {
  ok: boolean;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
  testedAt?: number;
}

export function isTestOutcomeEmptyWarning(outcome?: ModelTestOutcome): boolean {
  if (!outcome || !outcome.ok) return false;
  const preview = outcome.replyPreview?.trim() ?? "";
  return preview.length === 0 || preview === "(empty text response)";
}

export interface TestDetailState {
  target: string;
  providerLabel: string;
  modelLabel: string;
  ok: boolean;
  isEmptyWarn?: boolean;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
}

export function buildTestDetailState(
  prov: UiProviderConfig,
  model: UiModelEntry,
  outcome: ModelTestOutcome & { target?: string },
): TestDetailState {
  const slug = prov.name.trim();
  const modelId = model.id.trim();
  return {
    target: outcome.target || `${slug}/${modelId}`,
    providerLabel: prov.displayName?.trim() || slug,
    modelLabel: model.displayName.trim() || modelId,
    ok: outcome.ok,
    isEmptyWarn: outcome.ok ? isTestOutcomeEmptyWarning(outcome) : undefined,
    latencyMs: outcome.latencyMs,
    replyPreview: outcome.replyPreview,
    error: outcome.error,
  };
}

export function readStoredProviderDraft(
  storage?: Pick<Storage, "getItem"> | null,
): ProviderDraft | null {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    const raw = store?.getItem(PROVIDER_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ProviderDraft;
    if (parsed && typeof parsed.name === "string") {
      return parsed;
    }
  } catch {
    // Ignore malformed storage
  }
  return null;
}

export function resolveInitialSelection(
  providers: UiProviderConfig[],
  opts?: {
    hash?: string;
    storage?: Pick<Storage, "getItem"> | null;
  },
): {
  providerUid: string | null;
  modelUid: string | null;
} {
  let savedTarget = "";
  try {
    const hash = opts?.hash ?? (typeof window !== "undefined" ? window.location.hash : "");
    const match = /model=([^&]+)/.exec(hash);
    if (match) {
      savedTarget = decodeURIComponent(match[1]);
    } else {
      const store = opts?.storage ?? (typeof window !== "undefined" ? window.localStorage : null);
      savedTarget = store?.getItem(SELECTED_MODEL_STORAGE_KEY) ?? "";
    }
  } catch {
    // Ignore storage/hash read errors
  }

  if (savedTarget) {
    for (const p of providers) {
      for (const m of p.models) {
        if (`${p.name.trim()}/${m.id.trim()}` === savedTarget) {
          return { providerUid: p.uid, modelUid: m.uid };
        }
      }
    }
  }

  for (const p of providers) {
    if (p.models.length > 0) {
      return { providerUid: p.uid, modelUid: p.models[0].uid };
    }
  }
  return { providerUid: providers[0]?.uid ?? null, modelUid: null };
}

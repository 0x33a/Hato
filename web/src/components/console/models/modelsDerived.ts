import type { ModelsFileConfig, SlotThinkingMap } from "@/api";
import type { AddModelDraftInput } from "./AddModelModal";
import {
  createUid,
  SLOT_DEFINITIONS,
  type ProviderDraft,
  type SlotKey,
  type UiModelEntry,
  type UiProviderConfig,
} from "./types";

export interface SavedSnapshot {
  comparable: string;
  slots: ModelsFileConfig["slots"];
  slotThinking: SlotThinkingMap;
  providers: UiProviderConfig[];
}

export interface SlotIndex {
  byTarget: Map<string, SlotKey[]>;
  byProvider: Map<string, SlotKey[]>;
}

/** Compute modified models & human-readable change list for the floating save bar. */
export function computeChangeSummary(
  slots: ModelsFileConfig["slots"],
  slotThinking: SlotThinkingMap,
  providers: UiProviderConfig[],
  savedSnapshot: SavedSnapshot,
  pendingSecrets: Record<string, string>,
  hindsightEnabled: boolean,
): { modifiedModelUids: Set<string>; changeSummaryList: string[] } {
  const modUids = new Set<string>();
  const items: string[] = [];

  const baselineProvidersByUid = new Map(
    savedSnapshot.providers.map((p) => [p.uid, p]),
  );

  for (const def of SLOT_DEFINITIONS) {
    if (def.key === "hindsight_llm" && !hindsightEnabled) continue;
    const before = savedSnapshot.slots[def.key]?.trim() ?? "";
    const after = slots[def.key]?.trim() ?? "";
    if (before !== after) {
      items.push(`槽位 ${def.key}：${before || "未指定"} → ${after || "自动回退"}`);
    }
    const beforeThinking = savedSnapshot.slotThinking[def.key] ?? "自动";
    const afterThinking = slotThinking[def.key] ?? "自动";
    if (beforeThinking !== afterThinking) {
      items.push(`槽位 ${def.key} 思考强度：${beforeThinking} → ${afterThinking}`);
    }
  }

  for (const p of providers) {
    const baseProv = baselineProvidersByUid.get(p.uid);
    if (!baseProv) {
      items.push(`新增供应商：${p.displayName?.trim() || p.name}`);
      p.models.forEach((m) => {
        modUids.add(m.uid);
      });
      continue;
    }
    if (
      baseProv.name !== p.name ||
      baseProv.displayName !== p.displayName ||
      baseProv.protocol !== p.protocol ||
      baseProv.baseUrl !== p.baseUrl ||
      baseProv.apiKeyEnv !== p.apiKeyEnv ||
      baseProv.cacheTtlMinutes !== p.cacheTtlMinutes ||
      baseProv.customHeaders !== p.customHeaders
    ) {
      items.push(`更新供应商设置：${p.displayName?.trim() || p.name}`);
    }
    const baseModelsByUid = new Map(baseProv.models.map((m) => [m.uid, m]));
    for (const m of p.models) {
      const bm = baseModelsByUid.get(m.uid);
      if (!bm) {
        modUids.add(m.uid);
        items.push(`新增模型：${p.name}/${m.id || "未命名"}`);
      } else if (JSON.stringify(bm) !== JSON.stringify(m)) {
        modUids.add(m.uid);
        items.push(`修改模型：${p.name}/${m.id || "未命名"}`);
      }
    }
    for (const bm of baseProv.models) {
      if (!p.models.some((m) => m.uid === bm.uid)) {
        items.push(`移除模型：${p.name}/${bm.id}`);
      }
    }
  }

  for (const bp of savedSnapshot.providers) {
    if (!providers.some((p) => p.uid === bp.uid)) {
      items.push(`删除供应商：${bp.displayName?.trim() || bp.name}`);
    }
  }

  for (const envName of Object.keys(pendingSecrets)) {
    items.push(`待写入密钥：${envName}`);
  }

  return { modifiedModelUids: modUids, changeSummaryList: items };
}

export function computeSlotIndex(
  slots: ModelsFileConfig["slots"],
  hindsightEnabled: boolean,
): SlotIndex {
  const byTarget = new Map<string, SlotKey[]>();
  const byProvider = new Map<string, SlotKey[]>();

  for (const def of SLOT_DEFINITIONS) {
    if (def.key === "hindsight_llm" && !hindsightEnabled) continue;
    const target = slots[def.key]?.trim();
    if (!target) continue;
    const existing = byTarget.get(target) ?? [];
    existing.push(def.key);
    byTarget.set(target, existing);

    const slashIdx = target.indexOf("/");
    if (slashIdx > 0) {
      const slug = target.slice(0, slashIdx);
      const provList = byProvider.get(slug) ?? [];
      provList.push(def.key);
      byProvider.set(slug, provList);
    }
  }

  return { byTarget, byProvider };
}

export function computeSlotTargetLabels(providers: UiProviderConfig[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const p of providers) {
    const slug = p.name.trim();
    if (!slug) continue;
    const pLabel = p.displayName?.trim() || slug;
    for (const m of p.models) {
      const mid = m.id.trim();
      if (!mid) continue;
      map.set(`${slug}/${mid}`, `${pLabel}/${m.displayName.trim() || mid}`);
    }
  }
  return map;
}

export function findSelectedEntry(providers: UiProviderConfig[], modelUid: string | null) {
  for (const p of providers) {
    const found = p.models.find((m) => m.uid === modelUid);
    if (found) {
      const idCount = p.models.filter((m) => m.id.trim() === found.id.trim()).length;
      return {
        provider: p,
        model: found,
        isDuplicateId: Boolean(found.id.trim() && idCount > 1),
      };
    }
  }
  return null;
}

export function buildProviderFromDraft(draft: ProviderDraft): {
  providerUid: string;
  modUid: string;
  models: UiModelEntry[];
  newProvider: UiProviderConfig;
} {
  const providerUid = createUid("prov");
  const modUid = createUid("mod");
  const models: UiModelEntry[] = draft.includeInitialModel
    ? [
        {
          uid: modUid,
          id: draft.initialModelId,
          displayName: draft.initialModelName || draft.initialModelId,
          supportsVision: draft.initialModelVision,
          supportsThinking: draft.initialModelThinking,
          modelsDev: { enabled: false, modelRef: "" },
          advanced: {
            contextWindow: "128000",
            maxOutputTokens: "8192",
            apiOverride: "__inherit__",
            baseUrlOverride: "",
            customHeaders: "",
          },
        },
      ]
    : [];

  const newProvider: UiProviderConfig = {
    uid: providerUid,
    name: draft.name,
    displayName: draft.displayName,
    protocol: draft.protocol,
    baseUrl: draft.baseUrl,
    apiKeyEnv: draft.apiKeyEnv,
    cacheTtlMinutes: draft.cacheTtlMinutes,
    customHeaders: draft.customHeaders,
    models,
  };
  return { providerUid, modUid, models, newProvider };
}

export function buildAddedModels(
  existing: UiModelEntry[],
  entries: AddModelDraftInput[],
): { additions: UiModelEntry[]; lastUid: string | null } {
  let lastUid: string | null = null;
  const existingIds = new Set(existing.map((m) => m.id.trim()));
  const additions: UiModelEntry[] = [];
  for (const entry of entries) {
    const id = entry.id.trim();
    if (!id || existingIds.has(id)) continue;
    existingIds.add(id);
    const modUid = createUid("mod");
    lastUid = modUid;
    additions.push({
      uid: modUid,
      id,
      displayName: entry.displayName.trim() || id,
      supportsVision: entry.supportsVision,
      supportsThinking: entry.supportsThinking,
      modelsDev: entry.modelsDev
        ? { enabled: true, modelRef: entry.modelsDev.ref }
        : { enabled: false, modelRef: "" },
      advanced: {
        contextWindow: String(entry.contextWindow ?? 128000),
        maxOutputTokens: String(entry.maxOutputTokens ?? 8192),
        apiOverride: "__inherit__",
        baseUrlOverride: "",
        customHeaders: "",
      },
      ...(entry.modelsDev?.cost
        ? { preserved: { cost: entry.modelsDev.cost } }
        : {}),
    });
  }
  return { additions, lastUid };
}

export function cloneModelEntry(source: UiModelEntry, newUid: string, newId: string): UiModelEntry {
  return {
    ...source,
    uid: newUid,
    id: newId,
    displayName: source.displayName
      ? `${source.displayName} (副本)`
      : newId,
    modelsDev: source.modelsDev ? { ...source.modelsDev } : { enabled: false, modelRef: "" },
    advanced: { ...source.advanced },
    preserved: source.preserved ? { ...source.preserved } : undefined,
  };
}

export function renameSlotsProviderPrefix(
  prev: ModelsFileConfig["slots"],
  prefix: string,
  newName: string,
): ModelsFileConfig["slots"] {
  const nextSlots = { ...prev };
  (Object.keys(nextSlots) as SlotKey[]).forEach((key) => {
    const cur = nextSlots[key];
    if (cur && cur.startsWith(prefix)) {
      nextSlots[key] = `${newName}/${cur.slice(prefix.length)}`;
    }
  });
  return nextSlots;
}

export function renameSlotsTarget(
  prev: ModelsFileConfig["slots"],
  oldTarget: string,
  newTarget: string,
): ModelsFileConfig["slots"] {
  const nextSlots = { ...prev };
  (Object.keys(nextSlots) as SlotKey[]).forEach((key) => {
    if (nextSlots[key] === oldTarget) {
      nextSlots[key] = newTarget;
    }
  });
  return nextSlots;
}

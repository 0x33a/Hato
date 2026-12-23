import type {
  HatoRepository,
  MemoryRemoteRef,
  MemorySyncRecordView,
} from "../db/repo.js";
import type { MemoryStoreSelection } from "./curator-sync.js";
import { normalizeMemoryEndpointKey } from "./store.js";

export interface ForgetRunSummary {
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

export interface CuratorForgetDeps {
  repo: HatoRepository;
  isDisposed: () => boolean;
  selectStoreForRecord: (params: {
    provider: string;
    endpointKey: string | null | undefined;
    externalMemoryId: string | null | undefined;
  }) => MemoryStoreSelection;
}

export function emptyForgetSummary(): ForgetRunSummary {
  return {
    matchedCount: 0,
    erasedLocalCount: 0,
    erasedRemoteCount: 0,
    alreadyErasedCount: 0,
    missingRemoteCount: 0,
    unmappedCount: 0,
    failedCount: 0,
    errors: [],
    matchedContents: [],
  };
}

export async function eraseMatchedRecords(
  deps: CuratorForgetDeps,
  canonicalUserId: string,
  matches: MemorySyncRecordView[],
): Promise<ForgetRunSummary> {
  const targetMatches = matches.filter(
    (m): m is MemorySyncRecordView & { bank: "persona" | "tech" } =>
      m.bank === "persona" || m.bank === "tech",
  );
  if (targetMatches.length === 0) {
    return emptyForgetSummary();
  }

  const summary: ForgetRunSummary = {
    matchedCount: targetMatches.length,
    erasedLocalCount: 0,
    erasedRemoteCount: 0,
    alreadyErasedCount: 0,
    missingRemoteCount: 0,
    unmappedCount: 0,
    failedCount: 0,
    errors: [],
    matchedContents: targetMatches.map((m) => m.content),
  };

  interface TrackedRemoteRef {
    groupKey: string;
    rawRef: MemoryRemoteRef;
    externalMemoryId: string;
  }

  const localIdsToErase: string[] = [];
  const syncedMissingExternalId: MemorySyncRecordView[] = [];
  const recordRemoteRefs = new Map<string, { rec: MemorySyncRecordView; refs: TrackedRemoteRef[] }>();
  const groups = new Map<
    string,
    {
      key: string;
      provider: string;
      endpointKey: string | null;
      bank: "persona" | "tech";
      vaultId: string | null;
      remoteIds: Set<string>;
      recordIds: Set<string>;
    }
  >();

  for (const rec of targetMatches) {
    let rawRefs = deps.repo.getMemoryRecordRemoteRefs(rec.id);
    if (rawRefs.length === 0 && rec.externalMemoryId?.trim()) {
      rawRefs = [
        {
          endpointKey: deps.repo.getMemoryRecordEndpoint(rec.id),
          vaultId: rec.vaultId?.trim() || null,
          externalMemoryId: rec.externalMemoryId.trim(),
        },
      ];
    }

    if (rawRefs.length === 0) {
      if (rec.status === "synced") {
        syncedMissingExternalId.push(rec);
        summary.unmappedCount++;
        summary.failedCount++;
        continue;
      }
      localIdsToErase.push(rec.id);
      continue;
    }

    const provider = rec.provider?.trim() || "memoryecho";
    const tracked: TrackedRemoteRef[] = [];
    for (const ref of rawRefs) {
      const extId = ref.externalMemoryId.trim();
      if (!extId) continue;
      const endpointKey = normalizeMemoryEndpointKey(ref.endpointKey) ?? null;
      const vaultId =
        ref.vaultId?.trim() ||
        (extId === rec.externalMemoryId ? rec.vaultId?.trim() : undefined) ||
        null;
      const groupKey = `${provider}\0${endpointKey ?? ""}\0${rec.bank}\0${vaultId ?? ""}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          key: groupKey,
          provider,
          endpointKey,
          bank: rec.bank,
          vaultId,
          remoteIds: new Set<string>(),
          recordIds: new Set<string>(),
        };
        groups.set(groupKey, group);
      }
      group.remoteIds.add(extId);
      group.recordIds.add(rec.id);
      tracked.push({
        groupKey,
        rawRef: {
          endpointKey: ref.endpointKey ?? endpointKey,
          vaultId,
          externalMemoryId: extId,
        },
        externalMemoryId: extId,
      });
    }

    if (tracked.length === 0) {
      if (rec.status === "synced") {
        syncedMissingExternalId.push(rec);
        summary.unmappedCount++;
        summary.failedCount++;
      } else {
        localIdsToErase.push(rec.id);
      }
      continue;
    }

    recordRemoteRefs.set(rec.id, { rec, refs: tracked });
  }

  if (syncedMissingExternalId.length > 0) {
    summary.errors.push(
      `有 ${syncedMissingExternalId.length} 条已同步记录缺少 externalMemoryId，无法定位远程记忆进行删除（已保留本地台账以便后续排查或重试）`,
    );
  }

  type GroupOutcome =
    | { status: "selection_failed" }
    | {
        status: "executed";
        ok: boolean;
        erasedSet: Set<string>;
        alreadyErasedSet: Set<string>;
        missingSet: Set<string>;
        unmappedSet: Set<string>;
        derivedCleanupFailed: boolean;
        errorMessage?: string;
      };

  const groupOutcomes = new Map<string, GroupOutcome>();

  for (const group of groups.values()) {
    if (deps.isDisposed()) {
      groupOutcomes.set(group.key, { status: "selection_failed" });
      summary.errors.push("MemoryCurator 已关闭，已保留未确认删除的记忆记录以便后续重试");
      continue;
    }

    const sampleExtId = group.remoteIds.values().next().value ?? null;
    const selection = deps.selectStoreForRecord({
      provider: group.provider,
      endpointKey: group.endpointKey,
      externalMemoryId: sampleExtId,
    });
    if (selection.status === "missing_provenance") {
      groupOutcomes.set(group.key, { status: "selection_failed" });
      const vaultLabel = group.vaultId ? ` (vault=${group.vaultId})` : "";
      summary.errors.push(
        `记忆提供商 ${group.provider}${vaultLabel} 的 ${group.recordIds.size} 条记录缺少原始服务端点记录（可能来自升级前），无法确认归属实例；请先运行 scripts/backfill-memory-endpoints.ts 回填端点映射后再删除`,
      );
      continue;
    }
    if (selection.status !== "matched") {
      groupOutcomes.set(group.key, { status: "selection_failed" });
      const endpointLabel = group.endpointKey ? ` @ ${group.endpointKey}` : "";
      const vaultLabel = group.vaultId ? ` (vault=${group.vaultId})` : "";
      summary.errors.push(
        `原记忆提供商 ${group.provider}${endpointLabel}${vaultLabel} 当前不可用或与当前配置地址不一致，无法从远程 ${group.bank} 库删除 ${group.recordIds.size} 条记录，请恢复原配置后重试`,
      );
      continue;
    }

    const eraseRes = await selection.store.erase(canonicalUserId, {
      bank: group.bank,
      vaultId: group.vaultId,
      memoryIds: [...group.remoteIds],
    });

    const erasedSet = new Set(eraseRes.erased);
    const alreadyErasedSet = new Set(eraseRes.alreadyErased);
    const missingSet = new Set(eraseRes.missing);
    const unmappedSet = new Set(eraseRes.unmapped);

    groupOutcomes.set(group.key, {
      status: "executed",
      ok: eraseRes.ok,
      erasedSet,
      alreadyErasedSet,
      missingSet,
      unmappedSet,
      derivedCleanupFailed: eraseRes.derivedCleanupFailed,
      errorMessage: eraseRes.errorMessage,
    });

    for (const extId of group.remoteIds) {
      if (unmappedSet.has(extId)) {
        summary.unmappedCount++;
      } else if (!eraseRes.derivedCleanupFailed) {
        if (erasedSet.has(extId)) {
          summary.erasedRemoteCount++;
        } else if (alreadyErasedSet.has(extId)) {
          summary.alreadyErasedCount++;
        } else if (missingSet.has(extId)) {
          summary.missingRemoteCount++;
        }
      }
    }

    if (eraseRes.derivedCleanupFailed) {
      summary.errors.push(
        eraseRes.errorMessage ??
          `远程 ${group.provider}/${group.bank} 衍生记忆清理未完成 (derivedCleanupFailed)，已保留本地台账以便重试`,
      );
    } else {
      const anyUnconfirmedInGroup = [...group.remoteIds].some(
        (extId) =>
          !erasedSet.has(extId) &&
          !alreadyErasedSet.has(extId) &&
          !(missingSet.has(extId) && !unmappedSet.has(extId)),
      );
      if (!eraseRes.ok || anyUnconfirmedInGroup) {
        summary.errors.push(
          eraseRes.errorMessage ?? `远程 ${group.provider}/${group.bank} 库删除失败`,
        );
      }
    }
  }

  for (const { rec, refs } of recordRemoteRefs.values()) {
    const confirmedRefs: MemoryRemoteRef[] = [];
    const remainingUnconfirmedRefs: MemoryRemoteRef[] = [];

    for (const tracked of refs) {
      const outcome = groupOutcomes.get(tracked.groupKey);
      if (!outcome || outcome.status !== "executed") {
        remainingUnconfirmedRefs.push(tracked.rawRef);
        continue;
      }
      if (outcome.derivedCleanupFailed) {
        remainingUnconfirmedRefs.push(tracked.rawRef);
        continue;
      }
      const extId = tracked.externalMemoryId;
      const confirmed =
        outcome.erasedSet.has(extId) ||
        outcome.alreadyErasedSet.has(extId) ||
        (outcome.missingSet.has(extId) && !outcome.unmappedSet.has(extId));
      if (confirmed) {
        confirmedRefs.push(tracked.rawRef);
      } else {
        remainingUnconfirmedRefs.push(tracked.rawRef);
      }
    }

    if (remainingUnconfirmedRefs.length === 0) {
      localIdsToErase.push(rec.id);
    } else {
      summary.failedCount++;
      if (confirmedRefs.length > 0) {
        deps.repo.replaceMemoryRecordRemoteRefs(rec.id, remainingUnconfirmedRefs);
      }
    }
  }

  if (localIdsToErase.length > 0) {
    deps.repo.markMemoryRecordsErased(localIdsToErase);
    summary.erasedLocalCount = localIdsToErase.length;
  }

  return summary;
}

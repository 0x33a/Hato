import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type ModelsFileConfig,
  type SecretState,
  type SlotThinkingMap,
  type ThinkingLevel,
} from "@/api";
import {
  PROVIDER_DRAFT_STORAGE_KEY,
  readStoredProviderDraft,
  resolveInitialSelection,
  SELECTED_MODEL_STORAGE_KEY,
  type TestDetailState,
} from "@/lib/models-config-helpers";
import { type AddModelDraftInput, type UpstreamCacheEntry } from "./AddModelModal";
import { type ModelTestOutcome } from "./ModelDetailPanel";
import { runModelTest } from "./modelTestRunner";
import {
  buildAddedModels,
  buildProviderFromDraft,
  cloneModelEntry,
  computeChangeSummary,
  computeSlotIndex,
  computeSlotTargetLabels,
  findSelectedEntry,
  renameSlotsProviderPrefix,
  renameSlotsTarget,
} from "./modelsDerived";
import type { DeleteConfirmState, DrawerState, ModelsToastFn } from "./panelTypes";
import {
  buildApiModelsConfig,
  createUid,
  generateUniqueModelId,
  normalizeSlotThinkingMap,
  serializeComparableState,
  SLOT_DEFINITIONS,
  toUiProviders,
  type ProviderDraft,
  type SlotKey,
  type UiModelEntry,
  type UiProviderConfig,
} from "./types";

export interface UseModelsConfigStateOptions {
  initialConfig: ModelsFileConfig;
  hindsightEnabled: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved: (next: ModelsFileConfig, changes?: string[]) => void;
  onSecretsUpdated?: (nextStates: SecretState[]) => void;
  onToast: ModelsToastFn;
}

export function useModelsConfigState({
  initialConfig,
  hindsightEnabled,
  onDirtyChange,
  onSaved,
  onSecretsUpdated,
  onToast,
}: UseModelsConfigStateOptions) {
  const [slots, setSlots] = useState<ModelsFileConfig["slots"]>(() => ({
    ...initialConfig.slots,
  }));
  const [slotThinking, setSlotThinking] = useState<SlotThinkingMap>(() =>
    normalizeSlotThinkingMap(initialConfig.slot_thinking),
  );
  const [providers, setProviders] = useState<UiProviderConfig[]>(() =>
    toUiProviders(initialConfig),
  );
  const [savedSnapshot, setSavedSnapshot] = useState<{
    comparable: string;
    slots: ModelsFileConfig["slots"];
    slotThinking: SlotThinkingMap;
    providers: UiProviderConfig[];
  }>(() => {
    const uiProviders = toUiProviders(initialConfig);
    const initialThinking = normalizeSlotThinkingMap(initialConfig.slot_thinking);
    return {
      comparable: serializeComparableState(initialConfig.slots, uiProviders, initialThinking),
      slots: { ...initialConfig.slots },
      slotThinking: initialThinking,
      providers: uiProviders,
    };
  });
  const [pendingSecrets, setPendingSecrets] = useState<Record<string, string>>({});
  const [providerDraft, setProviderDraft] = useState<ProviderDraft | null>(() =>
    readStoredProviderDraft(),
  );
  const [drawerState, setDrawerState] = useState<DrawerState>({ open: false });
  const [collapsedProviderIds, setCollapsedProviderIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [selectedModelRef, setSelectedModelRef] = useState<{
    providerUid: string | null;
    modelUid: string | null;
  }>(() => resolveInitialSelection(toUiProviders(initialConfig)));
  const [activePane, setActivePane] = useState<"slots" | string>("slots");
  const [editingModelRef, setEditingModelRef] = useState<{
    providerUid: string;
    modelUid: string;
  } | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [testingModelIds, setTestingModelIds] = useState<Set<string>>(() => new Set());
  const [testOutcomes, setTestOutcomes] = useState<Record<string, ModelTestOutcome>>({});
  const [testDetailModal, setTestDetailModal] = useState<TestDetailState | null>(null);
  const [copiedDetail, setCopiedDetail] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState>(null);
  const [addModelModal, setAddModelModal] = useState<{
    providerUid: string;
    initialTab: "upstream" | "manual";
  } | null>(null);
  const [upstreamCache, setUpstreamCache] = useState<Record<string, UpstreamCacheEntry>>({});
  const [changeListOpen, setChangeListOpen] = useState(false);
  const [savePhase, setSavePhase] = useState<"idle" | "saving" | "saved">("idle");

  useEffect(() => {
    const nextSlots = { ...initialConfig.slots };
    const nextThinking = normalizeSlotThinkingMap(initialConfig.slot_thinking);
    const nextProviders = toUiProviders(initialConfig);
    setSlots(nextSlots);
    setSlotThinking(nextThinking);
    setProviders(nextProviders);
    setSavedSnapshot({
      comparable: serializeComparableState(nextSlots, nextProviders, nextThinking),
      slots: nextSlots,
      slotThinking: nextThinking,
      providers: nextProviders,
    });
    setSelectedModelRef((prev) => {
      if (
        prev.providerUid &&
        prev.modelUid &&
        nextProviders.some(
          (p) =>
            p.uid === prev.providerUid &&
            p.models.some((m) => m.uid === prev.modelUid),
        )
      ) {
        return prev;
      }
      return resolveInitialSelection(nextProviders);
    });
  }, [initialConfig]);

  const isDirty = useMemo(() => {
    if (Object.keys(pendingSecrets).length > 0) return true;
    return serializeComparableState(slots, providers, slotThinking) !== savedSnapshot.comparable;
  }, [slots, slotThinking, providers, savedSnapshot.comparable, pendingSecrets]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    if (!isDirty) {
      setChangeListOpen(false);
      return;
    }
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isDirty]);

  // Compute modified models & human-readable change list for bottom floating save bar
  const { changeSummaryList } = useMemo(
    () =>
      computeChangeSummary(
        slots,
        slotThinking,
        providers,
        savedSnapshot,
        pendingSecrets,
        hindsightEnabled,
      ),
    [slots, slotThinking, providers, savedSnapshot, pendingSecrets, hindsightEnabled],
  );

  const slotIndex = useMemo(
    () => computeSlotIndex(slots, hindsightEnabled),
    [slots, hindsightEnabled],
  );

  const slotTargetLabels = useMemo(() => computeSlotTargetLabels(providers), [providers]);

  const selectedEntry = useMemo(
    () => findSelectedEntry(providers, selectedModelRef.modelUid),
    [providers, selectedModelRef.modelUid],
  );

  // Persist selected model target in localStorage
  useEffect(() => {
    if (!selectedEntry) return;
    const slug = selectedEntry.provider.name.trim();
    const mid = selectedEntry.model.id.trim();
    if (!slug || !mid) return;
    const target = `${slug}/${mid}`;
    try {
      window.localStorage.setItem(SELECTED_MODEL_STORAGE_KEY, target);
    } catch {
      // Ignore storage errors
    }
  }, [selectedEntry]);

  const editingProvider =
    drawerState.open && drawerState.mode === "edit"
      ? providers.find((p) => p.uid === drawerState.providerUid) ?? null
      : null;

  const handleResetChanges = () => {
    const nextSlots = { ...savedSnapshot.slots };
    const nextThinking = { ...savedSnapshot.slotThinking };
    const nextProviders = toUiProviders(initialConfig);
    setSlots(nextSlots);
    setSlotThinking(nextThinking);
    setProviders(nextProviders);
    setPendingSecrets({});
    setChangeListOpen(false);
    onToast({ title: "已还原未保存更改", status: "info" });
  };

  const handleChangeSlot = (slotKey: SlotKey, value: string) => {
    setSlots((prev) => {
      if (slotKey === "vision" && !value.trim()) {
        const { vision: _removed, ...rest } = prev;
        return rest;
      }
      return { ...prev, [slotKey]: value };
    });
  };

  const handleChangeSlotThinking = (slotKey: SlotKey, value: ThinkingLevel | undefined) => {
    setSlotThinking((prev) => {
      const next = { ...prev };
      if (!value) {
        delete next[slotKey];
      } else {
        next[slotKey] = value;
      }
      return next;
    });
  };

  const handleSaveProviderDraft = (draft: ProviderDraft) => {
    try {
      window.localStorage.setItem(PROVIDER_DRAFT_STORAGE_KEY, JSON.stringify(draft));
    } catch {
      // Ignore storage restrictions
    }
    setProviderDraft(draft);
    setDrawerState({ open: false });
    onToast({ title: "供应商草稿已保存", status: "info" });
  };

  const handleDiscardProviderDraft = () => {
    try {
      window.localStorage.removeItem(PROVIDER_DRAFT_STORAGE_KEY);
    } catch {
      // Ignore storage restrictions
    }
    setProviderDraft(null);
    onToast({ title: "已清空供应商草稿", status: "info" });
  };

  const handleCreateProviderFromDrawer = (draft: ProviderDraft) => {
    const { providerUid, modUid, models, newProvider } = buildProviderFromDraft(draft);

    setProviders((prev) => [...prev, newProvider]);
    if (models.length > 0) {
      setSelectedModelRef({ providerUid, modelUid: modUid });
      setMobileDetailOpen(true);
    }

    if (draft.apiKeyValue && draft.apiKeyEnv) {
      setPendingSecrets((prev) => ({
        ...prev,
        [draft.apiKeyEnv]: draft.apiKeyValue,
      }));
    }

    try {
      window.localStorage.removeItem(PROVIDER_DRAFT_STORAGE_KEY);
    } catch {
      // Ignore storage restrictions
    }
    setProviderDraft(null);
    setDrawerState({ open: false });
    onToast({
      title: `已添加供应商 ${draft.name}`,
      description: "请点击底部「保存 ⌘S」使配置生效",
      status: "info",
    });
  };

  const handleUpdateProviderSettings = (
    uid: string,
    patch: {
      name: string;
      displayName: string;
      protocol: string;
      baseUrl: string;
      apiKeyEnv: string;
      apiKeyValue: string;
      cacheTtlMinutes: string;
      customHeaders: string;
    },
  ) => {
    const existing = providers.find((p) => p.uid === uid);
    const oldName = existing?.name;

    setProviders((prev) =>
      prev.map((p) =>
        p.uid === uid
          ? {
              ...p,
              name: patch.name,
              displayName: patch.displayName,
              protocol: patch.protocol,
              baseUrl: patch.baseUrl,
              apiKeyEnv: patch.apiKeyEnv,
              cacheTtlMinutes: patch.cacheTtlMinutes,
              customHeaders: patch.customHeaders,
            }
          : p,
      ),
    );

    if (oldName && oldName !== patch.name) {
      const prefix = `${oldName}/`;
      setSlots((prev) => renameSlotsProviderPrefix(prev, prefix, patch.name));
    }

    if (patch.apiKeyValue && patch.apiKeyEnv) {
      setPendingSecrets((prev) => ({
        ...prev,
        [patch.apiKeyEnv]: patch.apiKeyValue,
      }));
    }

    setDrawerState({ open: false });
    onToast({
      title: `已更新供应商 ${patch.name}`,
      description: "请点击底部「保存 ⌘S」保存并应用更改",
      status: "info",
    });
  };

  const requestDeleteProvider = (providerUid: string) => {
    const target = providers.find((p) => p.uid === providerUid);
    if (!target) return;
    const bound = slotIndex.byProvider.get(target.name.trim()) ?? [];
    setDeleteConfirm({
      kind: "provider",
      providerUid,
      title: target.displayName?.trim() || target.name,
      boundSlots: bound,
      modelCount: target.models.length,
    });
  };

  const requestRemoveModel = (providerUid: string, modelUid: string) => {
    const prov = providers.find((p) => p.uid === providerUid);
    const model = prov?.models.find((m) => m.uid === modelUid);
    if (!prov || !model) return;
    const targetKey = `${prov.name.trim()}/${model.id.trim()}`;
    const bound = slotIndex.byTarget.get(targetKey) ?? [];
    setDeleteConfirm({
      kind: "model",
      providerUid,
      modelUid,
      title: model.displayName.trim() || model.id.trim() || "未命名模型",
      boundSlots: bound,
    });
  };

  const confirmDeleteAction = () => {
    if (!deleteConfirm || deleteConfirm.boundSlots.length > 0) return;

    if (deleteConfirm.kind === "provider") {
      const uid = deleteConfirm.providerUid;
      setProviders((prev) => {
        const next = prev.filter((p) => p.uid !== uid);
        if (selectedModelRef.providerUid === uid) {
          const fallback = resolveInitialSelection(next);
          setSelectedModelRef(fallback);
          setMobileDetailOpen(false);
        }
        return next;
      });
      onToast({ title: `已删除供应商 ${deleteConfirm.title}`, status: "info" });
    } else {
      const { providerUid, modelUid } = deleteConfirm;
      setProviders((prev) => {
        const next = prev.map((p) =>
          p.uid === providerUid
            ? { ...p, models: p.models.filter((m) => m.uid !== modelUid) }
            : p,
        );
        if (selectedModelRef.modelUid === modelUid) {
          const fallback = resolveInitialSelection(next);
          setSelectedModelRef(fallback);
          setMobileDetailOpen(false);
        }
        return next;
      });
      onToast({ title: `已移除模型 ${deleteConfirm.title}`, status: "info" });
    }
    setDeleteConfirm(null);
  };

  const handleInlineUpdateProvider = (
    providerUid: string,
    patch: Partial<Pick<UiProviderConfig, "baseUrl">>,
  ) => {
    setProviders((prev) =>
      prev.map((p) => (p.uid === providerUid ? { ...p, ...patch } : p)),
    );
  };

  const handleInlineSecretChange = (envName: string, value: string) => {
    const trimmedKey = envName.trim();
    if (!trimmedKey) return;
    setPendingSecrets((prev) => {
      if (!value) {
        const next = { ...prev };
        delete next[trimmedKey];
        return next;
      }
      return { ...prev, [trimmedKey]: value };
    });
  };

  const handleOpenAddModelModal = (
    providerUid: string,
    initialTab: "upstream" | "manual" = "upstream",
  ) => {
    setAddModelModal({ providerUid, initialTab });
  };

  const handleAddModels = (
    providerUid: string,
    entries: AddModelDraftInput[],
    options?: { selectLast?: boolean },
  ) => {
    if (entries.length === 0) return;
    let lastUid: string | null = null;
    setProviders((prev) =>
      prev.map((p) => {
        if (p.uid !== providerUid) return p;
        const built = buildAddedModels(p.models, entries);
        const additions = built.additions;
        if (built.lastUid) lastUid = built.lastUid;
        return additions.length > 0 ? { ...p, models: [...p.models, ...additions] } : p;
      }),
    );
    setCollapsedProviderIds((prev) => {
      if (!prev.has(providerUid)) return prev;
      const next = new Set(prev);
      next.delete(providerUid);
      return next;
    });
    if (options?.selectLast && lastUid) {
      setSelectedModelRef({ providerUid, modelUid: lastUid });
      setMobileDetailOpen(true);
    }
  };

  const handleRemoveModelById = (providerUid: string, modelId: string) => {
    const targetProv = providers.find((p) => p.uid === providerUid);
    const targetModel = targetProv?.models.find((m) => m.id.trim() === modelId.trim());
    if (!targetProv || !targetModel) return;
    const targetKey = `${targetProv.name.trim()}/${modelId.trim()}`;
    const bound = slotIndex.byTarget.get(targetKey) ?? [];
    if (bound.length > 0) {
      onToast({
        title: `模型 ${modelId} 正在被槽位使用，无法移除`,
        status: "error",
      });
      return;
    }
    setProviders((prev) => {
      const next = prev.map((p) =>
        p.uid === providerUid
          ? { ...p, models: p.models.filter((m) => m.uid !== targetModel.uid) }
          : p,
      );
      if (selectedModelRef.modelUid === targetModel.uid) {
        setSelectedModelRef(resolveInitialSelection(next));
        setMobileDetailOpen(false);
      }
      return next;
    });
  };

  const handleDuplicateModel = (providerUid: string, modelUid: string) => {
    const targetProv = providers.find((p) => p.uid === providerUid);
    const source = targetProv?.models.find((m) => m.uid === modelUid);
    if (!targetProv || !source) return;

    const newUid = createUid("mod");
    const newId = generateUniqueModelId(targetProv.models, source.id.trim() || "model");
    const clone = cloneModelEntry(source, newUid, newId);

    setProviders((prev) =>
      prev.map((p) =>
        p.uid === providerUid ? { ...p, models: [...p.models, clone] } : p,
      ),
    );
    setSelectedModelRef({ providerUid, modelUid: newUid });
    onToast({ title: `已复制模型为 ${newId}`, status: "info" });
  };

  const handleUpdateModel = (
    providerUid: string,
    modelUid: string,
    patch: Partial<UiModelEntry>,
  ) => {
    const prov = providers.find((p) => p.uid === providerUid);
    const oldModel = prov?.models.find((m) => m.uid === modelUid);
    const oldId = oldModel?.id.trim();
    const newId = patch.id !== undefined ? patch.id.trim() : undefined;

    setProviders((prev) =>
      prev.map((p) =>
        p.uid === providerUid
          ? {
              ...p,
              models: p.models.map((m) =>
                m.uid === modelUid ? { ...m, ...patch } : m,
              ),
            }
          : p,
      ),
    );

    if (prov && oldId && newId && oldId !== newId) {
      const slug = prov.name.trim();
      const oldTarget = `${slug}/${oldId}`;
      const newTarget = `${slug}/${newId}`;
      setSlots((prev) => renameSlotsTarget(prev, oldTarget, newTarget));
    }
  };

  const handleUpdateModelAdvanced = (
    providerUid: string,
    modelUid: string,
    patch: Partial<UiModelEntry["advanced"]>,
  ) => {
    setProviders((prev) =>
      prev.map((p) =>
        p.uid === providerUid
          ? {
              ...p,
              models: p.models.map((m) =>
                m.uid === modelUid
                  ? { ...m, advanced: { ...m.advanced, ...patch } }
                  : m,
              ),
            }
          : p,
      ),
    );
  };

  const handleTestModel = (providerUid: string, modelUid: string) =>
    runModelTest({
      providers,
      providerUid,
      modelUid,
      pendingSecrets,
      onToast,
      setTestingModelIds,
      setTestOutcomes,
      setCopiedDetail,
      setTestDetailModal,
    });

  const handleTestProviderAll = (providerUid: string) => {
    const prov = providers.find((p) => p.uid === providerUid);
    if (!prov || prov.models.length === 0) return;
    void Promise.all(prov.models.map((m) => handleTestModel(providerUid, m.uid)));
  };

  const handleSaveConfig = useCallback(async () => {
    if (savePhase === "saving") return;

    const built = buildApiModelsConfig(slots, providers, slotThinking);
    if (!built.ok) {
      if (built.providerUid) {
        setCollapsedProviderIds((prev) => {
          if (!prev.has(built.providerUid!)) return prev;
          const next = new Set(prev);
          next.delete(built.providerUid!);
          return next;
        });
      }
      if (built.modelUid && built.providerUid) {
        setSelectedModelRef({
          providerUid: built.providerUid,
          modelUid: built.modelUid,
        });
        setMobileDetailOpen(true);
      }
      onToast({
        title: "配置校验未通过",
        description: built.error,
        status: "error",
      });
      return;
    }

    setSavePhase("saving");
    try {
      const secretEntries = Object.entries(pendingSecrets).filter(
        ([k, v]) => k.trim().length > 0 && v.trim().length > 0,
      );
      if (secretEntries.length > 0) {
        const secretMap = Object.fromEntries(secretEntries);
        const secretRes = await api.saveSecrets(secretMap);
        onSecretsUpdated?.(secretRes.secretStates);
        setPendingSecrets({});
      }

      const saveRes = await api.saveModelsConfig(built.config);
      const changeList = saveRes.changes ?? [];
      setSavePhase("saved");
      setChangeListOpen(false);
      onSaved(built.config, changeList);
      onToast({
        title: "模型配置已保存",
        description: changeList.length > 0 ? changeList.join("；") : "配置已生效",
        status: "success",
      });
      window.setTimeout(() => setSavePhase("idle"), 1600);
    } catch (err) {
      setSavePhase("idle");
      onToast({
        title: "保存模型配置失败",
        description: err instanceof Error ? err.message : String(err),
        status: "error",
      });
    }
  }, [savePhase, slots, slotThinking, providers, pendingSecrets, onSecretsUpdated, onSaved, onToast]);

  // Keep activePane valid if providers are deleted/reloaded
  useEffect(() => {
    if (activePane !== "slots" && !providers.some((p) => p.uid === activePane)) {
      setActivePane(providers[0]?.uid ?? "slots");
    }
  }, [activePane, providers]);

  // Close modals on Escape
  useEffect(() => {
    if (!testDetailModal && !deleteConfirm && !addModelModal && !editingModelRef) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setTestDetailModal(null);
        setDeleteConfirm(null);
        setAddModelModal(null);
        setEditingModelRef(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [testDetailModal, deleteConfirm, addModelModal, editingModelRef]);

  // Cmd/Ctrl + S shortcut when drawer is closed
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (drawerState.open) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSaveConfig();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerState.open, handleSaveConfig]);


  return {
    slots,
    slotThinking,
    providers,
    pendingSecrets,
    providerDraft,
    drawerState,
    setDrawerState,
    activePane,
    setActivePane,
    setSelectedModelRef,
    editingModelRef,
    setEditingModelRef,
    testingModelIds,
    testOutcomes,
    testDetailModal,
    setTestDetailModal,
    copiedDetail,
    setCopiedDetail,
    deleteConfirm,
    setDeleteConfirm,
    addModelModal,
    setAddModelModal,
    upstreamCache,
    setUpstreamCache,
    changeListOpen,
    setChangeListOpen,
    savePhase,
    isDirty,
    changeSummaryList,
    slotIndex,
    slotTargetLabels,
    editingProvider,
    handleResetChanges,
    handleChangeSlot,
    handleChangeSlotThinking,
    handleSaveProviderDraft,
    handleDiscardProviderDraft,
    handleCreateProviderFromDrawer,
    handleUpdateProviderSettings,
    requestDeleteProvider,
    requestRemoveModel,
    confirmDeleteAction,
    handleInlineUpdateProvider,
    handleInlineSecretChange,
    handleOpenAddModelModal,
    handleAddModels,
    handleRemoveModelById,
    handleDuplicateModel,
    handleUpdateModel,
    handleUpdateModelAdvanced,
    handleTestModel,
    handleTestProviderAll,
    handleSaveConfig,
  };
}

import {
  Check,
  Loader2,
  Plus,
  RotateCcw,
  Save,
} from "lucide-react";
import { useReducedMotion } from "motion/react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type HatoConfig,
  type PromptLayersSnapshot,
} from "@/api";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import { parsePromptBlockFilename } from "../../../../src/contracts/console-api.js";
import { AddBlockModal } from "./prompt/AddBlockModal";
import {
  expandLayersToItems,
  INJECTED_TOKEN,
  type OrderedPromptItem,
} from "./prompt/helpers";
import { PromptEditorPane } from "./prompt/PromptEditorPane";
import { PromptLayerList } from "./prompt/PromptLayerList";

export interface PromptPanelProps {
  promptPath: string;
  initialPrompt: string;
  promptLayers?: PromptLayersSnapshot;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved: (nextPrompt: string, changes?: string[]) => void;
  onLayersSynced?: (next: {
    hatoConfig?: HatoConfig;
    promptPath?: string;
    promptText?: string;
    promptLayers?: PromptLayersSnapshot;
  }) => void;
  onToast: (input: {
    title: string;
    description?: string;
    status?: "info" | "success" | "error";
  }) => void;
}

export function PromptPanel({
  promptPath,
  initialPrompt,
  promptLayers,
  onDirtyChange,
  onSaved,
  onLayersSynced,
  onToast,
}: PromptPanelProps) {
  const reduceMotion = useReducedMotion() ?? false;
  const [items, setItems] = useState<OrderedPromptItem[]>(() =>
    expandLayersToItems(promptLayers, promptPath),
  );
  const [baselineItems, setBaselineItems] = useState<OrderedPromptItem[]>(() =>
    expandLayersToItems(promptLayers, promptPath),
  );

  const [soulDraft, setSoulDraft] = useState(
    () => promptLayers?.soulText ?? initialPrompt,
  );
  const [blockDrafts, setBlockDrafts] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const b of promptLayers?.blocks ?? []) {
      map[b.name] = b.content;
    }
    return map;
  });

  const [selectedToken, setSelectedToken] = useState<string>(() => {
    const expanded = expandLayersToItems(promptLayers, promptPath);
    return expanded.find((i) => i.kind === "soul")?.token ?? expanded[0]?.token ?? "soul";
  });
  const [viewMode, setViewMode] = useState<"edit" | "preview">("edit");
  const [savePhase, setSavePhase] = useState<"idle" | "saving" | "saved">("idle");
  const saveTimerRef = useRef<number | null>(null);
  const [confirmDeleteBlock, setConfirmDeleteBlock] = useState<string | null>(null);
  const [deletingBlock, setDeletingBlock] = useState(false);

  // Add New User Block Modal State
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [newBlockName, setNewBlockName] = useState("");
  const [newBlockContent, setNewBlockContent] = useState("");
  const [newBlockEnabled, setNewBlockEnabled] = useState(true);
  const [newBlockError, setNewBlockError] = useState<string | null>(null);
  const [creatingBlock, setCreatingBlock] = useState(false);

  // Sync incoming snapshots from backend
  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const expanded = expandLayersToItems(promptLayers, promptPath);
    setItems(expanded);
    setBaselineItems(expanded);
    setSoulDraft(promptLayers?.soulText ?? initialPrompt);
    const nextBlocks: Record<string, string> = {};
    for (const b of promptLayers?.blocks ?? []) {
      nextBlocks[b.name] = b.content;
    }
    setBlockDrafts(nextBlocks);
    setSelectedToken((prev) =>
      expanded.some((item) => item.token === prev)
        ? prev
        : expanded.find((item) => item.kind === "soul")?.token ?? expanded[0]?.token ?? "soul",
    );
  }, [promptLayers, promptPath, initialPrompt]);

  useEffect(() => {
    if (!confirmDeleteBlock) return;
    const timer = window.setTimeout(() => setConfirmDeleteBlock(null), 3200);
    return () => window.clearTimeout(timer);
  }, [confirmDeleteBlock]);

  const savedSoulText = promptLayers?.soulText ?? initialPrompt;
  const savedBlocksMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of promptLayers?.blocks ?? []) {
      map.set(b.name, b.content);
    }
    return map;
  }, [promptLayers]);

  const systemInjectedText = (promptLayers?.systemInjectedText ?? "").trim();

  const injectedItem = useMemo<OrderedPromptItem>(
    () => ({
      token: INJECTED_TOKEN,
      kind: "injected",
      name: "runtime-injected",
      path: "runtime://system-injected",
      enabled: true,
    }),
    [],
  );

  const getItemContent = useCallback(
    (item: OrderedPromptItem): string => {
      if (item.kind === "soul") return soulDraft;
      if (item.kind === "system") return promptLayers?.systemText ?? "";
      if (item.kind === "injected") return systemInjectedText;
      return blockDrafts[item.name] ?? savedBlocksMap.get(item.name) ?? "";
    },
    [soulDraft, promptLayers?.systemText, systemInjectedText, blockDrafts, savedBlocksMap],
  );

  const isItemContentDirty = useCallback(
    (item: OrderedPromptItem): boolean => {
      if (item.kind === "soul") return soulDraft !== savedSoulText;
      if (item.kind === "user") {
        return (blockDrafts[item.name] ?? "") !== (savedBlocksMap.get(item.name) ?? "");
      }
      return false;
    },
    [soulDraft, savedSoulText, blockDrafts, savedBlocksMap],
  );

  const dirtyBlockNames = useMemo(() => {
    const out: string[] = [];
    for (const b of promptLayers?.blocks ?? []) {
      if ((blockDrafts[b.name] ?? b.content) !== b.content) {
        out.push(b.name);
      }
    }
    return out;
  }, [promptLayers?.blocks, blockDrafts]);

  const soulDirty = soulDraft !== savedSoulText;

  const orderOrEnableDirty = useMemo(() => {
    if (items.length !== baselineItems.length) return true;
    return items.some(
      (item, idx) =>
        item.token !== baselineItems[idx]?.token ||
        item.enabled !== baselineItems[idx]?.enabled,
    );
  }, [items, baselineItems]);

  const anyDirty = soulDirty || dirtyBlockNames.length > 0 || orderOrEnableDirty;

  useEffect(() => {
    onDirtyChange?.(anyDirty);
  }, [anyDirty, onDirtyChange]);

  useEffect(() => {
    if (!anyDirty) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [anyDirty]);

  const liveCombinedPreview = useMemo(() => {
    const parts: string[] = [];
    for (const item of items) {
      if (!item.enabled) continue;
      const text = getItemContent(item).trim();
      if (text) parts.push(text);
    }
    if (systemInjectedText) {
      parts.push(systemInjectedText);
    }
    return parts.join("\n\n");
  }, [items, getItemContent, systemInjectedText]);

  const enabledItems = useMemo(
    () => items.filter((it) => it.enabled),
    [items],
  );

  const selectedItem =
    selectedToken === INJECTED_TOKEN
      ? injectedItem
      : items.find((it) => it.token === selectedToken) ?? items[0] ?? null;

  const moveItem = (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= items.length) return;
    setItems((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      if (!moved) return prev;
      next.splice(targetIndex, 0, moved);
      return next;
    });
  };

  const reorderByToken = (sourceToken: string, targetToken: string) => {
    if (sourceToken === targetToken) return;
    setItems((prev) => {
      const fromIdx = prev.findIndex((i) => i.token === sourceToken);
      const toIdx = prev.findIndex((i) => i.token === targetToken);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      if (!moved) return prev;
      next.splice(toIdx, 0, moved);
      return next;
    });
  };

  const toggleItemEnabled = (token: string) => {
    setItems((prev) =>
      prev.map((it) =>
        it.token === token ? { ...it, enabled: !it.enabled } : it,
      ),
    );
  };

  const handleResetDefaultOrder = () => {
    setItems((prev) => {
      const userBlocks = prev
        .filter((it) => it.kind === "user")
        .sort((a, b) => a.name.localeCompare(b.name));
      const system = prev.filter((it) => it.kind === "system");
      const soul = prev.filter((it) => it.kind === "soul");
      return [...userBlocks, ...system, ...soul].map((it) => ({
        ...it,
        enabled: true,
      }));
    });
    onToast({
      title: "已重置为默认顺序（用户提示词 → 系统 → 人设，全部启用）",
      description: "请点击右上角「保存更改」以生效",
      status: "info",
    });
  };

  const handleRevertAll = () => {
    setItems(baselineItems);
    setSoulDraft(savedSoulText);
    const resetBlocks: Record<string, string> = {};
    for (const b of promptLayers?.blocks ?? []) {
      resetBlocks[b.name] = b.content;
    }
    setBlockDrafts(resetBlocks);
    onToast({ title: "已还原全部未保存更改", status: "info" });
  };

  const handleSaveAll = useCallback(async () => {
    if (savePhase === "saving") return;

    setSavePhase("saving");
    try {
      const allChanges: string[] = [];
      let latestHato: HatoConfig | undefined;
      let latestLayers: PromptLayersSnapshot | undefined;
      let latestPromptPath: string | undefined;
      let latestSoulText: string | undefined;

      if (soulDirty) {
        const res = await api.savePrompt(soulDraft);
        if (res.changes?.length) allChanges.push(...res.changes);
        if (res.hatoConfig) latestHato = res.hatoConfig;
        if (res.promptLayers) latestLayers = res.promptLayers;
        if (res.promptPath) latestPromptPath = res.promptPath;
        if (res.promptText !== undefined) latestSoulText = res.promptText;
        onSaved(soulDraft, res.changes);
      }

      for (const blockName of dirtyBlockNames) {
        const res = await api.upsertPromptBlock(
          blockName,
          blockDrafts[blockName] ?? "",
        );
        allChanges.push(`已更新用户提示词 blocks/${blockName}`);
        if (res.hatoConfig) latestHato = res.hatoConfig;
        if (res.promptLayers) latestLayers = res.promptLayers;
        if (res.promptPath) latestPromptPath = res.promptPath;
        if (res.promptText !== undefined) latestSoulText = res.promptText;
      }

      if (orderOrEnableDirty) {
        const nextOrder = items.map((it) => it.token);
        const nextDisabled = items
          .filter((it) => !it.enabled)
          .map((it) => it.token);
        const res = await api.savePromptOrder(nextOrder, nextDisabled);
        if (res.changes?.length) allChanges.push(...res.changes);
        if (res.hatoConfig) latestHato = res.hatoConfig;
        if (res.promptLayers) latestLayers = res.promptLayers;
        if (res.promptPath) latestPromptPath = res.promptPath;
        if (res.promptText !== undefined) latestSoulText = res.promptText;
      }

      onLayersSynced?.({
        hatoConfig: latestHato,
        promptLayers: latestLayers,
        promptPath: latestPromptPath,
        promptText: latestSoulText,
      });

      setSavePhase("saved");
      onToast({
        title: "提示词配置已保存",
        description:
          allChanges.length > 0 ? allChanges.join("；") : "当前已是最新状态",
        status: "success",
      });
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => setSavePhase("idle"), 1600);
    } catch (err) {
      setSavePhase("idle");
      onToast({
        title: "保存提示词失败",
        description: err instanceof Error ? err.message : String(err),
        status: "error",
      });
    }
  }, [
    savePhase,
    soulDirty,
    soulDraft,
    dirtyBlockNames,
    blockDrafts,
    orderOrEnableDirty,
    items,
    onSaved,
    onLayersSynced,
    onToast,
  ]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (addModalOpen) {
        if (e.key === "Escape") setAddModalOpen(false);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSaveAll();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [addModalOpen, handleSaveAll]);

  const handleOpenAddModal = () => {
    setNewBlockName("");
    setNewBlockContent("");
    setNewBlockEnabled(true);
    setNewBlockError(null);
    setAddModalOpen(true);
  };

  const handleCreateUserBlock = async (e: FormEvent) => {
    e.preventDefault();
    const norm = parsePromptBlockFilename(newBlockName);
    if (!norm.ok) {
      setNewBlockError(norm.error);
      return;
    }
    const exists = items.some(
      (it) =>
        it.kind === "user" &&
        it.name.toLowerCase() === norm.filename.toLowerCase(),
    );
    if (exists) {
      setNewBlockError(`提示词块 "${norm.filename}" 已存在，请更换名称`);
      return;
    }

    setCreatingBlock(true);
    try {
      const res = await api.upsertPromptBlock(
        norm.filename,
        newBlockContent,
        newBlockEnabled,
      );
      onLayersSynced?.({
        hatoConfig: res.hatoConfig,
        promptLayers: res.promptLayers,
        promptPath: res.promptPath,
        promptText: res.promptText,
      });
      setAddModalOpen(false);
      setSelectedToken(`block:${norm.filename}`);
      setViewMode("edit");
      onToast({
        title: `已新增用户提示词 ${norm.filename}`,
        description: newBlockEnabled ? "已自动加入提示词编排并启用" : "已创建为禁用状态",
        status: "success",
      });
    } catch (err) {
      setNewBlockError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingBlock(false);
    }
  };

  const handleDeleteUserBlock = async (blockName: string) => {
    if (confirmDeleteBlock !== blockName) {
      setConfirmDeleteBlock(blockName);
      return;
    }
    setDeletingBlock(true);
    try {
      const res = await api.deletePromptBlock(blockName);
      setConfirmDeleteBlock(null);
      onLayersSynced?.({
        hatoConfig: res.hatoConfig,
        promptLayers: res.promptLayers,
        promptPath: res.promptPath,
        promptText: res.promptText,
      });
      onToast({
        title: `已删除用户提示词 ${blockName}`,
        description: "原文件已自动备份为 .bak",
        status: "info",
      });
    } catch (err) {
      onToast({
        title: "删除用户提示词失败",
        description: err instanceof Error ? err.message : String(err),
        status: "error",
      });
    } finally {
      setDeletingBlock(false);
    }
  };

  const selectedContent = selectedItem ? getItemContent(selectedItem) : "";
  const selectedLineCount = selectedContent ? selectedContent.split("\n").length : 0;

  return (
    <div className="flex min-h-full flex-col md:h-full md:min-h-0">
      {/* Sticky Page Header */}
      <div className="sticky top-0 z-30 shrink-0 border-b border-border bg-background px-6 py-3.5">
        <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <h1 className="text-base font-semibold tracking-tight text-foreground">
              提示词
            </h1>
            {anyDirty ? (
              <AnimatedBadge status="warning" size="sm">
                有未保存更改
              </AnimatedBadge>
            ) : (
              <span className="hidden text-xs text-muted-foreground tabular-nums sm:inline">
                已启用 {enabledItems.length} / {items.length} 层 · 最终注入{" "}
                {liveCombinedPreview.length} 字符 · ⌘/Ctrl+S 快速保存
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleOpenAddModal}
            >
              <Plus className="size-3.5" />
              新增用户提示词
            </Button>

            {anyDirty ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={savePhase === "saving"}
                onClick={handleRevertAll}
              >
                <RotateCcw className="size-3.5" />
                还原
              </Button>
            ) : null}

            <Button
              type="button"
              size="sm"
              variant={anyDirty || savePhase !== "idle" ? undefined : "secondary"}
              disabled={savePhase === "saving" || (!anyDirty && savePhase === "idle")}
              onClick={() => void handleSaveAll()}
            >
              {savePhase === "saving" ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  <span>保存中…</span>
                </>
              ) : savePhase === "saved" ? (
                <>
                  <Check className="size-3.5" />
                  <span>已保存</span>
                </>
              ) : (
                <>
                  <Save className="size-3.5" />
                  <span>{anyDirty ? "保存更改" : "已保存"}</span>
                </>
              )}
            </Button>
          </div>
        </div>
      </div>

      {/* Main Content: Flat Hairline-Divided Split Pane */}
      <div className="mx-auto grid w-full max-w-[1280px] flex-1 grid-cols-1 divide-y divide-border md:min-h-0 md:grid-cols-[300px_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] md:divide-x md:divide-y-0 md:overflow-hidden lg:grid-cols-[330px_minmax(0,1fr)]">
        {/* Left Pane: Ordered Prompt Layers */}
        <PromptLayerList
          items={items}
          selectedItem={selectedItem}
          injectedItem={injectedItem}
          systemInjectedText={systemInjectedText}
          viewMode={viewMode}
          getItemContent={getItemContent}
          isItemContentDirty={isItemContentDirty}
          moveItem={moveItem}
          reorderByToken={reorderByToken}
          toggleItemEnabled={toggleItemEnabled}
          handleResetDefaultOrder={handleResetDefaultOrder}
          setSelectedToken={setSelectedToken}
          setViewMode={setViewMode}
        />

        {/* Right Pane: Flat Editor & Live Combined Preview */}
        <PromptEditorPane
          viewMode={viewMode}
          selectedItem={selectedItem}
          selectedContent={selectedContent}
          selectedLineCount={selectedLineCount}
          enabledItems={enabledItems}
          liveCombinedPreview={liveCombinedPreview}
          deletingBlock={deletingBlock}
          confirmDeleteBlock={confirmDeleteBlock}
          getItemContent={getItemContent}
          handleDeleteUserBlock={handleDeleteUserBlock}
          setViewMode={setViewMode}
          setSelectedToken={setSelectedToken}
          setSoulDraft={setSoulDraft}
          setBlockDrafts={setBlockDrafts}
        />
      </div>

      {/* Add User Prompt Block Modal */}
      <AddBlockModal
        open={addModalOpen}
        reduceMotion={reduceMotion}
        newBlockName={newBlockName}
        newBlockContent={newBlockContent}
        newBlockEnabled={newBlockEnabled}
        newBlockError={newBlockError}
        creatingBlock={creatingBlock}
        onClose={() => setAddModalOpen(false)}
        onSubmit={handleCreateUserBlock}
        onNameChange={(val) => {
          setNewBlockError(null);
          setNewBlockName(val);
        }}
        onContentChange={setNewBlockContent}
        onEnabledChange={setNewBlockEnabled}
      />
    </div>
  );
}

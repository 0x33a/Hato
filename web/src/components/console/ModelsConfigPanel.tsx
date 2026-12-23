import { Bookmark, Check } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { type ModelsFileConfig, type SecretState } from "@/api";
import { buildTestDetailState } from "@/lib/models-config-helpers";
import { FunctionSlotsPanel } from "./models/FunctionSlotsPanel";
import { AddModelModal } from "./models/AddModelModal";
import {
  DeleteConfirmModal,
  ModelEditDrawer,
  TestDetailModal,
  UnsavedChangesBar,
} from "./models/ModelsModals";
import type { ModelsToastFn } from "./models/panelTypes";
import { ProviderDetailPane } from "./models/ProviderDetailPane";
import { ProviderDrawer } from "./models/ProviderDrawer";
import { ProviderSidebar } from "./models/ProviderSidebar";
import { SLOT_DEFINITIONS } from "./models/types";
import { useModelsConfigState } from "./models/useModelsConfigState";

export interface ModelsConfigPanelProps {
  initialConfig: ModelsFileConfig;
  secretStates?: SecretState[];
  hindsightEnabled?: boolean;
  personaAgy?: {
    active: boolean;
    model: string;
    effort?: string;
  };
  onOpenPersonaSettings?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved: (next: ModelsFileConfig, changes?: string[]) => void;
  onSecretsUpdated?: (nextStates: SecretState[]) => void;
  onToast: ModelsToastFn;
}

export function ModelsConfigPanel({
  initialConfig,
  secretStates = [],
  hindsightEnabled = false,
  personaAgy,
  onOpenPersonaSettings,
  onDirtyChange,
  onSaved,
  onSecretsUpdated,
  onToast,
}: ModelsConfigPanelProps) {
  const reduceMotion = useReducedMotion() ?? false;
  const {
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
  } = useModelsConfigState({
    initialConfig,
    hindsightEnabled,
    onDirtyChange,
    onSaved,
    onSecretsUpdated,
    onToast,
  });

  return (
    <div className="relative flex flex-col pb-24">
      {/* Solid Sticky Page Header (prevents bleed-through on scroll) */}
      <div className="sticky top-0 z-30 border-b border-border bg-background px-6 py-3.5">
        <div className="mx-auto flex max-w-[1360px] flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <h1 className="text-base font-semibold tracking-tight text-balance text-foreground">
              模型与供应商
            </h1>
          </div>

          <div className="flex shrink-0 items-center gap-3">
            {providerDraft ? (
              <button
                type="button"
                onClick={() => setDrawerState({ open: true, mode: "create" })}
                className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
              >
                <Bookmark className="size-3.5" />
                <span>继续编辑供应商草稿</span>
              </button>
            ) : null}

            {savePhase === "saved" && !isDirty ? (
              <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                <Check className="size-3.5" />
                <span>已保存并生效</span>
              </span>
            ) : null}
          </div>
        </div>
      </div>

      {/* Main Content Container (Cherry Studio–style 2-column layout) */}
      <div className="mx-auto w-full max-w-[1360px] px-4 py-6 sm:px-6">
        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[260px_minmax(0,1fr)] xl:grid-cols-[280px_minmax(0,1fr)]">
          {/* Left: Pinned Routing Table ("默认模型") + Provider List */}
          <div className="lg:sticky lg:top-[68px]">
            <ProviderSidebar
              providers={providers}
              slots={slots}
              hindsightEnabled={hindsightEnabled}
              secretStates={secretStates}
              pendingSecrets={pendingSecrets}
              activePane={activePane}
              onSelectPane={(pane) => setActivePane(pane)}
              onAddProvider={() => setDrawerState({ open: true, mode: "create" })}
            />
          </div>

          {/* Right: Either Default Model Routing Table OR Selected Provider Detail */}
          <div className="min-w-0">
            {activePane === "slots" ? (
              <FunctionSlotsPanel
                slots={slots}
                slotThinking={slotThinking}
                providers={providers}
                secretStates={secretStates}
                pendingSecrets={pendingSecrets}
                hindsightEnabled={hindsightEnabled}
                personaAgy={personaAgy}
                onOpenPersonaSettings={onOpenPersonaSettings}
                onChangeSlot={handleChangeSlot}
                onChangeSlotThinking={handleChangeSlotThinking}
                onConfigureProvider={(providerUid) => setActivePane(providerUid)}
              />
            ) : (() => {
              const activeProvider = providers.find((p) => p.uid === activePane);
              if (!activeProvider) return null;
              return (
                <ProviderDetailPane
                  provider={activeProvider}
                  slotIndex={slotIndex}
                  secretStates={secretStates}
                  pendingSecrets={pendingSecrets}
                  testingModelIds={testingModelIds}
                  testOutcomes={testOutcomes}
                  selectedModelUid={editingModelRef?.modelUid ?? null}
                  onInlineUpdateProvider={(patch) =>
                    handleInlineUpdateProvider(activeProvider.uid, patch)
                  }
                  onInlineSecretChange={handleInlineSecretChange}
                  onConfigureProvider={() =>
                    setDrawerState({
                      open: true,
                      mode: "edit",
                      providerUid: activeProvider.uid,
                    })
                  }
                  onRequestDeleteProvider={() => requestDeleteProvider(activeProvider.uid)}
                  onTestProviderAll={() => handleTestProviderAll(activeProvider.uid)}
                  onTestModel={(modelUid) =>
                    void handleTestModel(activeProvider.uid, modelUid)
                  }
                  onOpenAddModelModal={(initialTab) =>
                    handleOpenAddModelModal(activeProvider.uid, initialTab)
                  }
                  onEditModel={(modelUid) => {
                    setSelectedModelRef({
                      providerUid: activeProvider.uid,
                      modelUid,
                    });
                    setEditingModelRef({
                      providerUid: activeProvider.uid,
                      modelUid,
                    });
                  }}
                  onRemoveModel={(modelUid) =>
                    requestRemoveModel(activeProvider.uid, modelUid)
                  }
                  onShowTestDetail={(modelUid) => {
                    const model = activeProvider.models.find((m) => m.uid === modelUid);
                    const outcome = testOutcomes[modelUid];
                    if (!model || !outcome) return;
                    setCopiedDetail(false);
                    setTestDetailModal(
                      buildTestDetailState(activeProvider, model, outcome),
                    );
                  }}
                />
              );
            })()}
          </div>
        </div>
      </div>

      {/* Model Edit Slide-Over Drawer ("编辑模型") */}
      <ModelEditDrawer
        reduceMotion={reduceMotion}
        editingModelRef={editingModelRef}
        providers={providers}
        slots={slots}
        hindsightEnabled={hindsightEnabled}
        testingModelIds={testingModelIds}
        testOutcomes={testOutcomes}
        slotTargetLabels={slotTargetLabels}
        onClose={() => setEditingModelRef(null)}
        onUpdateModel={handleUpdateModel}
        onUpdateModelAdvanced={handleUpdateModelAdvanced}
        onChangeSlot={handleChangeSlot}
        onTestModel={handleTestModel}
        onOpenTestDetail={(detail) => {
          setCopiedDetail(false);
          setTestDetailModal(detail);
        }}
        onDuplicateModel={handleDuplicateModel}
        onRequestRemoveModel={requestRemoveModel}
        onConfigureProvider={(providerUid) =>
          setDrawerState({ open: true, mode: "edit", providerUid })
        }
      />

      {/* Bottom Floating Save Bar (shown only when dirty) */}
      <UnsavedChangesBar
        reduceMotion={reduceMotion}
        isDirty={isDirty}
        changeListOpen={changeListOpen}
        changeSummaryList={changeSummaryList}
        savePhase={savePhase}
        setChangeListOpen={setChangeListOpen}
        onReset={handleResetChanges}
        onSave={handleSaveConfig}
      />

      {/* Add / Manage Models Modal (Cherry Studio–style) */}
      {(() => {
        const modalProv = addModelModal
          ? providers.find((p) => p.uid === addModelModal.providerUid) ?? null
          : null;
        const modalCacheKey = modalProv
          ? `${modalProv.uid}:${modalProv.baseUrl.trim()}:${modalProv.protocol}`
          : "";
        const boundSlotsByModelId = new Map<string, (typeof SLOT_DEFINITIONS)[number][]>();
        if (modalProv) {
          const slug = modalProv.name.trim();
          for (const m of modalProv.models) {
            const mid = m.id.trim();
            if (!mid || !slug) continue;
            const slotKeys = slotIndex.byTarget.get(`${slug}/${mid}`) ?? [];
            if (slotKeys.length > 0) {
              boundSlotsByModelId.set(
                mid,
                SLOT_DEFINITIONS.filter((d) => slotKeys.includes(d.key)),
              );
            }
          }
        }
        return (
          <AddModelModal
            open={Boolean(addModelModal && modalProv)}
            provider={modalProv}
            initialTab={addModelModal?.initialTab ?? "upstream"}
            pendingSecrets={pendingSecrets}
            boundSlotsByModelId={boundSlotsByModelId}
            cachedUpstream={modalCacheKey ? upstreamCache[modalCacheKey] ?? null : null}
            onCacheUpstream={(entry) => {
              if (!modalCacheKey) return;
              setUpstreamCache((prev) => ({ ...prev, [modalCacheKey]: entry }));
            }}
            onClose={() => setAddModelModal(null)}
            onAddModels={(entries, options) => {
              if (!modalProv) return;
              handleAddModels(modalProv.uid, entries, options);
            }}
            onRemoveModelById={(modelId) => {
              if (!modalProv) return;
              handleRemoveModelById(modalProv.uid, modelId);
            }}
            onConfigureProvider={() => {
              if (!modalProv) return;
              setDrawerState({ open: true, mode: "edit", providerUid: modalProv.uid });
            }}
          />
        );
      })()}

      {/* Add / Configure Provider Slide-Over Drawer */}
      <ProviderDrawer
        open={drawerState.open}
        mode={drawerState.open ? drawerState.mode : "create"}
        editingProvider={editingProvider}
        savedDraft={providerDraft}
        existingNames={providers.map((p) => p.name)}
        secretStates={secretStates}
        pendingSecrets={pendingSecrets}
        onClose={() => setDrawerState({ open: false })}
        onSaveDraft={handleSaveProviderDraft}
        onDiscardDraft={handleDiscardProviderDraft}
        onCreateProvider={handleCreateProviderFromDrawer}
        onUpdateProviderSettings={handleUpdateProviderSettings}
      />

      {/* Delete Protection Confirmation Modal */}
      <DeleteConfirmModal
        reduceMotion={reduceMotion}
        deleteConfirm={deleteConfirm}
        onCancel={() => setDeleteConfirm(null)}
        onConfirm={confirmDeleteAction}
      />

      {/* Model Test Detail Modal */}
      <TestDetailModal
        reduceMotion={reduceMotion}
        testDetailModal={testDetailModal}
        copiedDetail={copiedDetail}
        setCopiedDetail={setCopiedDetail}
        onClose={() => setTestDetailModal(null)}
        onToast={onToast}
      />
    </div>
  );
}

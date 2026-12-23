import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronUp,
  Copy,
  Loader2,
  RotateCcw,
  Save,
  ShieldAlert,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { Dispatch, SetStateAction } from "react";
import type { ModelsFileConfig } from "@/api";
import { Button } from "@/components/motion/button";
import { EASE_OUT, SPRING_LAYOUT, SPRING_SWAP } from "@/lib/ease";
import { buildTestDetailState, type TestDetailState } from "@/lib/models-config-helpers";
import { ModelDetailPanel, type ModelTestOutcome } from "./ModelDetailPanel";
import type { DeleteConfirmState, ModelsToastFn } from "./panelTypes";
import type { SlotKey, UiModelEntry, UiProviderConfig } from "./types";

export interface ModelEditDrawerProps {
  reduceMotion: boolean;
  editingModelRef: { providerUid: string; modelUid: string } | null;
  providers: UiProviderConfig[];
  slots: ModelsFileConfig["slots"];
  hindsightEnabled: boolean;
  testingModelIds: Set<string>;
  testOutcomes: Record<string, ModelTestOutcome>;
  slotTargetLabels: Map<string, string>;
  onClose: () => void;
  onUpdateModel: (providerUid: string, modelUid: string, patch: Partial<UiModelEntry>) => void;
  onUpdateModelAdvanced: (
    providerUid: string,
    modelUid: string,
    patch: Partial<UiModelEntry["advanced"]>,
  ) => void;
  onChangeSlot: (slotKey: SlotKey, value: string) => void;
  onTestModel: (providerUid: string, modelUid: string) => Promise<void>;
  onOpenTestDetail: (detail: TestDetailState) => void;
  onDuplicateModel: (providerUid: string, modelUid: string) => void;
  onRequestRemoveModel: (providerUid: string, modelUid: string) => void;
  onConfigureProvider: (providerUid: string) => void;
}

/** Model edit slide-over drawer ("编辑模型"). */
export function ModelEditDrawer({
  reduceMotion,
  editingModelRef,
  providers,
  slots,
  hindsightEnabled,
  testingModelIds,
  testOutcomes,
  slotTargetLabels,
  onClose,
  onUpdateModel,
  onUpdateModelAdvanced,
  onChangeSlot,
  onTestModel,
  onOpenTestDetail,
  onDuplicateModel,
  onRequestRemoveModel,
  onConfigureProvider,
}: ModelEditDrawerProps) {
  return (
    <AnimatePresence>
        {(() => {
          if (!editingModelRef) return null;
          const drawerProv = providers.find((p) => p.uid === editingModelRef.providerUid);
          const drawerModel = drawerProv?.models.find(
            (m) => m.uid === editingModelRef.modelUid,
          );
          if (!drawerProv || !drawerModel) return null;
          const dupCount = drawerProv.models.filter(
            (m) => m.id.trim() === drawerModel.id.trim() && drawerModel.id.trim() !== "",
          ).length;

          return (
            <motion.div
              key="model-edit-drawer"
              role="dialog"
              aria-modal="true"
              aria-label="编辑模型"
              initial={reduceMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={reduceMotion ? undefined : { opacity: 0, transition: { duration: 0.14 } }}
              className="fixed inset-0 z-50 flex justify-end"
            >
              <div
                className="fixed inset-0 bg-black/50 backdrop-blur-[2px]"
                onClick={() => onClose()}
              />
              <motion.div
                initial={reduceMotion ? false : { x: 40, opacity: 0 }}
                animate={{ x: 0, opacity: 1 }}
                exit={reduceMotion ? undefined : { x: 40, opacity: 0, transition: { duration: 0.14 } }}
                className="relative z-10 flex h-full w-full max-w-[560px] flex-col border-l border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-[#10161b]"
              >
                <div className="flex items-center justify-between border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
                  <div className="min-w-0">
                    <h3 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                      编辑模型
                    </h3>
                    <p className="truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                      {drawerProv.name}/{drawerModel.id}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onClose()}
                    aria-label="关闭"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto p-4">
                  <ModelDetailPanel
                    provider={drawerProv}
                    model={drawerModel}
                    slots={slots}
                    hindsightEnabled={hindsightEnabled}
                    isDuplicateId={dupCount > 1}
                    isTesting={testingModelIds.has(drawerModel.uid)}
                    testOutcome={testOutcomes[drawerModel.uid]}
                    slotTargetLabels={slotTargetLabels}
                    onBackMobile={() => onClose()}
                    onUpdate={(patch) =>
                      onUpdateModel(drawerProv.uid, drawerModel.uid, patch)
                    }
                    onUpdateAdvanced={(patch) =>
                      onUpdateModelAdvanced(drawerProv.uid, drawerModel.uid, patch)
                    }
                    onChangeSlot={onChangeSlot}
                    onTest={() => void onTestModel(drawerProv.uid, drawerModel.uid)}
                    onShowTestDetail={() => {
                      const outcome = testOutcomes[drawerModel.uid];
                      if (!outcome) return;
                      onOpenTestDetail(
                        buildTestDetailState(drawerProv, drawerModel, outcome),
                      );
                    }}
                    onDuplicate={() => {
                      onDuplicateModel(drawerProv.uid, drawerModel.uid);
                      onClose();
                    }}
                    onRequestRemove={() => {
                      onClose();
                      onRequestRemoveModel(drawerProv.uid, drawerModel.uid);
                    }}
                    onConfigureProvider={() => {
                      onClose();
                      onConfigureProvider(drawerProv.uid);
                    }}
                  />
                </div>
              </motion.div>
            </motion.div>
          );
        })()}
    </AnimatePresence>
  );
}

export interface UnsavedChangesBarProps {
  reduceMotion: boolean;
  isDirty: boolean;
  changeListOpen: boolean;
  changeSummaryList: string[];
  savePhase: "idle" | "saving" | "saved";
  setChangeListOpen: Dispatch<SetStateAction<boolean>>;
  onReset: () => void;
  onSave: () => void | Promise<void>;
}

/** Bottom floating save bar (shown only when dirty). */
export function UnsavedChangesBar({
  reduceMotion,
  isDirty,
  changeListOpen,
  changeSummaryList,
  savePhase,
  setChangeListOpen,
  onReset,
  onSave,
}: UnsavedChangesBarProps) {
  return (
    <AnimatePresence>
        {isDirty ? (
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 18, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={
              reduceMotion
                ? undefined
                : { opacity: 0, y: 10, scale: 0.96, transition: { duration: 0.14, ease: EASE_OUT } }
            }
            transition={reduceMotion ? { duration: 0 } : SPRING_LAYOUT}
            className="pointer-events-none fixed inset-x-0 bottom-5 z-40 flex justify-center px-4"
          >
            <div className="pointer-events-auto relative flex flex-wrap items-center gap-3 rounded-xl border border-zinc-200 bg-white px-4 py-2.5 shadow-xl dark:border-zinc-700 dark:bg-[#161e24]">
              <AnimatePresence>
                {changeListOpen && changeSummaryList.length > 0 ? (
                  <motion.div
                    initial={reduceMotion ? false : { opacity: 0, y: 8, scale: 0.97 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={
                      reduceMotion
                        ? undefined
                        : { opacity: 0, y: 6, scale: 0.97, transition: { duration: 0.12, ease: EASE_OUT } }
                    }
                    transition={reduceMotion ? { duration: 0 } : SPRING_SWAP}
                    className="absolute bottom-full left-0 mb-2 w-80 max-w-[90vw] rounded-xl border border-zinc-200 bg-white p-3 shadow-xl dark:border-zinc-700 dark:bg-[#161e24]"
                  >
                    <div className="mb-2 flex items-center justify-between text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                      <span>待保存更改清单</span>
                      <button
                        type="button"
                        onClick={() => setChangeListOpen(false)}
                        className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <ul className="max-h-48 space-y-1 overflow-y-auto text-xs text-zinc-600 dark:text-zinc-300">
                      {changeSummaryList.map((item, idx) => (
                        <li key={idx} className="truncate font-mono text-[11px]">
                          • {item}
                        </li>
                      ))}
                    </ul>
                  </motion.div>
                ) : null}
              </AnimatePresence>

            <button
              type="button"
              onClick={() => setChangeListOpen((v) => !v)}
              className="inline-flex items-center gap-2 text-xs font-medium text-zinc-800 hover:text-emerald-600 dark:text-zinc-200 dark:hover:text-emerald-400"
            >
              <span className="h-2 w-2 rounded-full bg-amber-500" />
              <span>
                有 {Math.max(1, changeSummaryList.length)} 项未保存更改
              </span>
              <ChevronUp
                className={`h-3.5 w-3.5 transition-transform ${
                  changeListOpen ? "rotate-180" : ""
                }`}
              />
            </button>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={savePhase === "saving"}
                onClick={onReset}
              >
                <RotateCcw className="size-3.5" />
                <span>放弃</span>
              </Button>

              <Button
                type="button"
                size="sm"
                disabled={savePhase === "saving"}
                onClick={() => void onSave()}
              >
                {savePhase === "saving" ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin" />
                    <span>保存中…</span>
                  </>
                ) : (
                  <>
                    <Save className="size-3.5" />
                    <span>保存 ⌘S</span>
                  </>
                )}
              </Button>
            </div>
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

export interface DeleteConfirmModalProps {
  reduceMotion: boolean;
  deleteConfirm: DeleteConfirmState;
  onCancel: () => void;
  onConfirm: () => void;
}

/** Delete protection confirmation modal. */
export function DeleteConfirmModal({
  reduceMotion,
  deleteConfirm,
  onCancel,
  onConfirm,
}: DeleteConfirmModalProps) {
  return (
    <AnimatePresence>
        {deleteConfirm ? (
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-confirm-title"
            initial={reduceMotion ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={reduceMotion ? undefined : { opacity: 0, transition: { duration: 0.14, ease: EASE_OUT } }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
            onClick={() => onCancel()}
          >
            <motion.div
              initial={reduceMotion ? false : { opacity: 0, y: 12, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reduceMotion ? undefined : { opacity: 0, y: 8, scale: 0.97, transition: { duration: 0.12, ease: EASE_OUT } }}
              transition={reduceMotion ? { duration: 0 } : SPRING_LAYOUT}
              className="flex w-full max-w-md flex-col gap-4 rounded-xl border border-zinc-200 bg-white p-5 shadow-2xl dark:border-zinc-800 dark:bg-[#0f1418]"
              onClick={(e) => e.stopPropagation()}
            >
            <div className="flex items-start gap-3">
              <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-400">
                <ShieldAlert className="h-4 w-4" />
              </span>
              <div className="flex flex-col gap-1">
                <h3
                  id="delete-confirm-title"
                  className="text-sm font-semibold text-zinc-900 dark:text-zinc-100"
                >
                  {deleteConfirm.kind === "provider"
                    ? `删除供应商「${deleteConfirm.title}」`
                    : `移除模型「${deleteConfirm.title}」`}
                </h3>
                {deleteConfirm.boundSlots.length > 0 ? (
                  <p className="text-xs leading-relaxed text-rose-600 dark:text-rose-300">
                    当前正被 <b>{deleteConfirm.boundSlots.length}</b> 个功能槽位引用（
                    <span className="font-mono">
                      {deleteConfirm.boundSlots.join(", ")}
                    </span>
                    ）。请先在上方路由表或模型详情中将这些槽位改绑到其他模型后再删除。
                  </p>
                ) : (
                  <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                    {deleteConfirm.kind === "provider" && deleteConfirm.modelCount > 0
                      ? `该供应商下包含 ${deleteConfirm.modelCount} 个模型配置，删除后将一并移除（保存前可通过「放弃」还原）。`
                      : "确认移除此配置？保存前可通过底部「放弃」按钮还原。"}
                  </p>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onCancel()}
              >
                取消
              </Button>
              <button
                type="button"
                disabled={deleteConfirm.boundSlots.length > 0}
                onClick={onConfirm}
                className="inline-flex h-8 items-center rounded-lg bg-rose-600 px-3 text-xs font-medium text-white transition-colors hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {deleteConfirm.boundSlots.length > 0 ? "请先解绑槽位" : "确认删除"}
              </button>
            </div>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

export interface TestDetailModalProps {
  reduceMotion: boolean;
  testDetailModal: TestDetailState | null;
  copiedDetail: boolean;
  setCopiedDetail: (value: boolean) => void;
  onClose: () => void;
  onToast: ModelsToastFn;
}

/** Model test detail modal. */
export function TestDetailModal({
  reduceMotion,
  testDetailModal,
  copiedDetail,
  setCopiedDetail,
  onClose,
  onToast,
}: TestDetailModalProps) {
  return (
    <AnimatePresence>
        {testDetailModal ? (
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby="test-detail-modal-title"
            initial={reduceMotion ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={reduceMotion ? undefined : { opacity: 0, transition: { duration: 0.14, ease: EASE_OUT } }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
            onClick={() => onClose()}
          >
            <motion.div
              initial={reduceMotion ? false : { opacity: 0, y: 12, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reduceMotion ? undefined : { opacity: 0, y: 8, scale: 0.97, transition: { duration: 0.12, ease: EASE_OUT } }}
              transition={reduceMotion ? { duration: 0 } : SPRING_LAYOUT}
              className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-[#0f1418]"
              onClick={(e) => e.stopPropagation()}
            >
            <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
              <div className="flex min-w-0 items-center gap-2.5">
                <span
                  className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                    !testDetailModal.ok
                      ? "bg-rose-500/15 text-rose-600 dark:text-rose-400"
                      : testDetailModal.isEmptyWarn
                        ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                        : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                  }`}
                >
                  {!testDetailModal.ok ? (
                    <AlertCircle className="h-3.5 w-3.5" />
                  ) : testDetailModal.isEmptyWarn ? (
                    <AlertTriangle className="h-3.5 w-3.5" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                </span>
                <div className="min-w-0">
                  <h3
                    id="test-detail-modal-title"
                    className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100"
                  >
                    {!testDetailModal.ok
                      ? "上游测试失败详情"
                      : testDetailModal.isEmptyWarn
                        ? "上游测试空响应警告"
                        : "上游测试回复详情"}
                  </h3>
                  <div className="flex min-w-0 items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
                    <span className="min-w-0 truncate font-medium text-zinc-700 dark:text-zinc-300">
                      {testDetailModal.modelLabel}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                      {testDetailModal.providerLabel}
                    </span>
                    {testDetailModal.latencyMs > 0 ? (
                      <>
                        <span className="shrink-0" aria-hidden="true">·</span>
                        <span className="shrink-0 font-mono tabular-nums">
                          {testDetailModal.latencyMs}ms
                        </span>
                      </>
                    ) : null}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => onClose()}
                aria-label="关闭详情"
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-5">
              <div className="flex items-center justify-between gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                <span>
                  目标：
                  <code className="font-mono text-zinc-700 dark:text-zinc-300">
                    {testDetailModal.target}
                  </code>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const text = testDetailModal.ok
                      ? (testDetailModal.replyPreview ?? "")
                      : (testDetailModal.error ?? "");
                    void navigator.clipboard
                      ?.writeText(text)
                      .then(() => {
                        setCopiedDetail(true);
                        window.setTimeout(() => setCopiedDetail(false), 1800);
                      })
                      .catch(() => {
                        onToast({ title: "复制失败，请手动复制", status: "error" });
                      });
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2 py-1 text-[11px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  {copiedDetail ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-500" />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>复制内容</span>
                    </>
                  )}
                </button>
              </div>

              <pre className="max-h-[50vh] overflow-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-zinc-800 dark:border-zinc-800 dark:bg-[#090d10] dark:text-zinc-200">
                {testDetailModal.ok
                  ? (testDetailModal.replyPreview || "(empty text response)")
                  : (testDetailModal.error || "未知错误")}
              </pre>
            </div>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

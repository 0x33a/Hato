import { Eye, FileCode2, Lock, Trash2 } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import {
  formatDisplayPath,
  KIND_BADGE,
  type OrderedPromptItem,
} from "./helpers";

export interface PromptEditorPaneProps {
  viewMode: "edit" | "preview";
  selectedItem: OrderedPromptItem | null;
  selectedContent: string;
  selectedLineCount: number;
  enabledItems: OrderedPromptItem[];
  liveCombinedPreview: string;
  deletingBlock: boolean;
  confirmDeleteBlock: string | null;
  getItemContent: (item: OrderedPromptItem) => string;
  handleDeleteUserBlock: (blockName: string) => Promise<void>;
  setViewMode: Dispatch<SetStateAction<"edit" | "preview">>;
  setSelectedToken: Dispatch<SetStateAction<string>>;
  setSoulDraft: Dispatch<SetStateAction<string>>;
  setBlockDrafts: Dispatch<SetStateAction<Record<string, string>>>;
}

export function PromptEditorPane({
  viewMode,
  selectedItem,
  selectedContent,
  selectedLineCount,
  enabledItems,
  liveCombinedPreview,
  deletingBlock,
  confirmDeleteBlock,
  getItemContent,
  handleDeleteUserBlock,
  setViewMode,
  setSelectedToken,
  setSoulDraft,
  setBlockDrafts,
}: PromptEditorPaneProps) {
  return (
    <section className="flex min-h-[480px] flex-col md:h-full md:min-h-0">
      {/* Flat Underline Sub-Tabs Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-6">
        <div className="-mb-px flex items-center gap-5" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "edit"}
            onClick={() => setViewMode("edit")}
            className={`inline-flex items-center gap-1.5 border-b-2 py-3 text-xs font-medium transition-colors ${
              viewMode === "edit"
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <FileCode2 className="size-3.5" />
            <span>{selectedItem?.kind === "system" || selectedItem?.kind === "injected" ? "查看只读层" : "编辑当前层"}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "preview"}
            onClick={() => setViewMode("preview")}
            className={`inline-flex items-center gap-1.5 border-b-2 py-3 text-xs font-medium transition-colors ${
              viewMode === "preview"
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <Eye className="size-3.5" />
            <span>组合预览</span>
          </button>
        </div>

        {viewMode === "edit" && selectedItem ? (
          <div className="flex items-center gap-2.5 py-2">
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {selectedContent.length} 字符 · {selectedLineCount} 行
            </span>
            {selectedItem.kind === "system" || selectedItem.kind === "injected" ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                <Lock className="size-3" />
                <span>
                  {selectedItem.kind === "injected"
                    ? "系统注入 · 不可编辑/调序/禁用/删除"
                    : "系统只读"}
                </span>
              </span>
            ) : null}
            {selectedItem.kind === "user" ? (
              <button
                type="button"
                disabled={deletingBlock}
                onClick={() => void handleDeleteUserBlock(selectedItem.name)}
                className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors ${
                  confirmDeleteBlock === selectedItem.name
                    ? "bg-destructive/15 text-destructive"
                    : "text-destructive hover:bg-destructive/10"
                }`}
              >
                <Trash2 className="size-3.5" />
                <span>
                  {confirmDeleteBlock === selectedItem.name ? "确认删除?" : "删除"}
                </span>
              </button>
            ) : null}
          </div>
        ) : viewMode === "preview" ? (
          <span className="py-2 text-xs text-muted-foreground tabular-nums">
            {enabledItems.length} 个启用层 · {liveCombinedPreview.length} 字符
          </span>
        ) : null}
      </div>

      {viewMode === "edit" ? (
        selectedItem ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3 px-6 py-4">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${KIND_BADGE[selectedItem.kind].className}`}
                >
                  {KIND_BADGE[selectedItem.kind].label}
                </span>
                <span
                  className="truncate font-mono text-xs text-muted-foreground"
                  title={selectedItem.path}
                >
                  {formatDisplayPath(selectedItem.path)}
                </span>
              </div>
            </div>

            {selectedItem.kind === "system" || selectedItem.kind === "injected" ? (
              <textarea
                readOnly
                value={
                  selectedItem.kind === "injected"
                    ? selectedContent || "（当前暂无动态注入内容：关系约定与 Personal Skills 索引均为空）"
                    : selectedContent
                }
                aria-label={
                  selectedItem.kind === "injected"
                    ? "系统注入提示词只读查看"
                    : "系统提示词只读查看"
                }
                className="min-h-[360px] w-full flex-1 resize-none rounded-lg bg-muted/30 p-4 font-mono text-[13px] leading-relaxed text-muted-foreground focus:outline-none lg:min-h-0"
              />
            ) : (
              <textarea
                value={selectedContent}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  if (selectedItem.kind === "soul") {
                    setSoulDraft(nextVal);
                  } else {
                    setBlockDrafts((prev) => ({
                      ...prev,
                      [selectedItem.name]: nextVal,
                    }));
                  }
                }}
                spellCheck={false}
                placeholder={
                  selectedItem.kind === "user"
                    ? "输入注入到模型系统上下文中的用户自定义提示词内容…"
                    : "输入人设定义（soul.md）…"
                }
                aria-label={`编辑 ${selectedItem.name}`}
                className="min-h-[360px] w-full flex-1 resize-none rounded-lg bg-muted/25 p-4 font-mono text-[13px] leading-relaxed text-foreground transition-colors placeholder:text-muted-foreground/60 focus:bg-muted/35 focus:ring-1 focus:ring-ring/40 focus:outline-none lg:min-h-0"
              />
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-4 text-xs text-muted-foreground">
            暂无可编辑的提示词层级
          </div>
        )
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 px-6 py-4">
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">注入链路：</span>
            {enabledItems.length === 0 ? (
              <span className="text-amber-600 dark:text-amber-400">
                全部提示词均已禁用（当前不注入任何静态系统提示词）
              </span>
            ) : (
              enabledItems.map((it, idx) => (
                <span key={it.token} className="inline-flex items-center gap-1">
                  {idx > 0 ? (
                    <span className="text-muted-foreground/60">→</span>
                  ) : null}
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[11px] ${KIND_BADGE[it.kind].className}`}
                  >
                    {it.name}
                  </span>
                </span>
              ))
            )}
          </div>

          {enabledItems.filter((it) => getItemContent(it).trim().length > 0).length === 0 ? (
            <div className="flex min-h-[360px] flex-1 items-center justify-center rounded-lg bg-muted/30 p-4 text-xs text-muted-foreground lg:min-h-0">
              （当前无可注入的提示词内容）
            </div>
          ) : (
            <div
              aria-label="最终组合提示词预览"
              className="min-h-[360px] flex-1 space-y-4 overflow-y-auto rounded-lg bg-muted/30 p-4 lg:min-h-0"
            >
              {enabledItems
                .map((it, orderIdx) => ({
                  item: it,
                  orderIdx,
                  text: getItemContent(it).trim(),
                }))
                .filter((entry) => entry.text.length > 0)
                .map(({ item, orderIdx, text }) => (
                  <div key={item.token} className="flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedToken(item.token);
                          setViewMode("edit");
                        }}
                        title="点击跳转到此块编辑"
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border/80 bg-background/90 px-2 py-0.5 text-[11px] transition-colors hover:border-primary/50 hover:text-foreground"
                      >
                        <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                          #{orderIdx + 1}
                        </span>
                        <span
                          className={`rounded border px-1 py-0.5 text-[10px] leading-none font-medium ${KIND_BADGE[item.kind].className}`}
                        >
                          {KIND_BADGE[item.kind].label}
                        </span>
                        <span className="font-mono text-[11px] font-medium text-foreground">
                          {item.name}
                        </span>
                        <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                          · {text.length} 字
                        </span>
                      </button>
                      <div className="h-px flex-1 border-t border-dashed border-border" />
                    </div>
                    <pre className="whitespace-pre-wrap break-words pl-1 font-mono text-[13px] leading-relaxed text-foreground">
                      {text}
                    </pre>
                  </div>
                ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

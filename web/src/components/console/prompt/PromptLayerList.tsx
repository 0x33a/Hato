import { ArrowDown, ArrowUp, GripVertical, Lock } from "lucide-react";
import { type Dispatch, type SetStateAction, useState } from "react";
import { Switch } from "@/components/motion/switch";
import { INJECTED_TOKEN, KIND_BADGE, type OrderedPromptItem } from "./helpers";

export interface PromptLayerListProps {
  items: OrderedPromptItem[];
  selectedItem: OrderedPromptItem | null;
  injectedItem: OrderedPromptItem;
  systemInjectedText: string;
  viewMode: "edit" | "preview";
  getItemContent: (item: OrderedPromptItem) => string;
  isItemContentDirty: (item: OrderedPromptItem) => boolean;
  moveItem: (index: number, delta: -1 | 1) => void;
  reorderByToken: (sourceToken: string, targetToken: string) => void;
  toggleItemEnabled: (token: string) => void;
  handleResetDefaultOrder: () => void;
  setSelectedToken: Dispatch<SetStateAction<string>>;
  setViewMode: Dispatch<SetStateAction<"edit" | "preview">>;
}

export function PromptLayerList({
  items,
  selectedItem,
  injectedItem,
  systemInjectedText,
  viewMode,
  getItemContent,
  isItemContentDirty,
  moveItem,
  reorderByToken,
  toggleItemEnabled,
  handleResetDefaultOrder,
  setSelectedToken,
  setViewMode,
}: PromptLayerListProps) {
  const [draggingToken, setDraggingToken] = useState<string | null>(null);
  const [dragOverToken, setDragOverToken] = useState<string | null>(null);

  return (
    <section
      aria-label="提示词层级列表"
      className={`${viewMode === "preview" ? "hidden md:flex" : "flex"} flex-col md:h-full md:min-h-0`}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h2 className="text-xs font-semibold tracking-wide text-foreground">
          提示词编排顺序
        </h2>
        <button
          type="button"
          onClick={handleResetDefaultOrder}
          className="text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          恢复默认顺序
        </button>
      </div>

      <div className="flex-1 divide-y divide-border/60 md:min-h-0 md:overflow-y-auto">
        {items.length === 0 ? (
          <div className="flex h-32 items-center justify-center px-4 text-xs text-muted-foreground">
            暂无提示词层级
          </div>
        ) : (
          items.map((item, idx) => {
          const badge = KIND_BADGE[item.kind];
          const isSelected = selectedItem?.token === item.token;
          const charLen = getItemContent(item).trim().length;
          const contentDirty = isItemContentDirty(item);
          const isDragTarget = dragOverToken === item.token && draggingToken !== item.token;

          return (
            <div
              key={item.token}
              draggable
              onDragStart={() => setDraggingToken(item.token)}
              onDragOver={(e) => {
                e.preventDefault();
                if (dragOverToken !== item.token) setDragOverToken(item.token);
              }}
              onDragLeave={() => {
                if (dragOverToken === item.token) setDragOverToken(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (draggingToken) {
                  reorderByToken(draggingToken, item.token);
                }
                setDraggingToken(null);
                setDragOverToken(null);
              }}
              onDragEnd={() => {
                setDraggingToken(null);
                setDragOverToken(null);
              }}
              className={`flex items-center gap-2 border-l-2 px-3.5 py-2.5 transition-colors ${
                isSelected
                  ? "border-l-primary bg-primary/6"
                  : "border-l-transparent hover:bg-muted/40"
              } ${
                isDragTarget
                  ? "bg-primary/10 ring-1 ring-inset ring-primary/50"
                  : ""
              } ${!item.enabled ? "opacity-55" : ""}`}
            >
              <span
                className="cursor-grab text-muted-foreground/60 transition-colors hover:text-foreground"
                title="拖拽调整顺序"
                aria-hidden="true"
              >
                <GripVertical className="size-3.5" />
              </span>

              <button
                type="button"
                onClick={() => {
                  setSelectedToken(item.token);
                  setViewMode("edit");
                }}
                className="flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                    #{idx + 1}
                  </span>
                  <span
                    className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none ${badge.className}`}
                  >
                    {badge.label}
                  </span>
                  <span className="truncate font-mono text-xs font-medium text-foreground">
                    {item.name}
                  </span>
                  {contentDirty ? (
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-amber-500"
                      title="内容有未保存修改"
                    />
                  ) : null}
                </div>
                <div className="flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                  <span>{charLen} 字</span>
                </div>
              </button>

              {/* Reorder arrows + Enable/Disable switch */}
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => moveItem(idx, -1)}
                  aria-label={`上移 ${item.name}`}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
                >
                  <ArrowUp className="size-3.5" />
                </button>
                <button
                  type="button"
                  disabled={idx === items.length - 1}
                  onClick={() => moveItem(idx, 1)}
                  aria-label={`下移 ${item.name}`}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
                >
                  <ArrowDown className="size-3.5" />
                </button>

                <Switch
                  className="ml-1"
                  checked={item.enabled}
                  onCheckedChange={() => toggleItemEnabled(item.token)}
                  ariaLabel={`${item.enabled ? "禁用" : "启用"} ${item.name}`}
                />
              </div>
            </div>
          );
        }))}
        {/* Fixed, immutable runtime-injected block at the tail */}
        <div
          className={`flex items-center gap-2 border-l-2 px-3.5 py-2.5 transition-colors ${
            selectedItem?.token === INJECTED_TOKEN
              ? "border-l-primary bg-primary/6"
              : "border-l-transparent hover:bg-muted/40"
          }`}
        >
          <span
            className="text-muted-foreground/50"
            title="系统固定注入（不可调序）"
            aria-hidden="true"
          >
            <Lock className="size-3.5" />
          </span>
          <button
            type="button"
            onClick={() => {
              setSelectedToken(INJECTED_TOKEN);
              setViewMode("edit");
            }}
            className="flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                #{items.length + 1}
              </span>
              <span
                className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none ${KIND_BADGE.injected.className}`}
              >
                {KIND_BADGE.injected.label}
              </span>
              <span className="truncate font-mono text-xs font-medium text-foreground">
                {injectedItem.name}
              </span>
            </div>
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
              <span>{systemInjectedText.length} 字</span>
            </div>
          </button>
          <span className="shrink-0 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] text-muted-foreground">
            固定末尾
          </span>
        </div>
      </div>
    </section>
  );
}

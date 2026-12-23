import type { Dispatch, SetStateAction } from "react";
import {
  PanelRight,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  ConsoleSelect,
} from "@/components/console/ConsolePrimitives";
import {
  Button,
} from "@/components/motion/button";
import {
  type TimelineMode,
  MODE_OPTIONS,
} from "./helpers";

interface TrajectoryToolbarProps {
  inspectorOpen: boolean;
  loadTraces: (silent?: boolean) => Promise<void>;
  mode: TimelineMode;
  refreshing: boolean;
  searchText: string;
  setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  setMode: Dispatch<SetStateAction<TimelineMode>>;
  setSearchText: Dispatch<SetStateAction<string>>;
  setShowInputs: Dispatch<SetStateAction<boolean>>;
  setShowModels: Dispatch<SetStateAction<boolean>>;
  setShowRecall: Dispatch<SetStateAction<boolean>>;
  setShowTools: Dispatch<SetStateAction<boolean>>;
  setSlot: Dispatch<SetStateAction<string>>;
  showInputs: boolean;
  showModels: boolean;
  showRecall: boolean;
  showTools: boolean;
  slot: string;
  slotOptions: Array<{ value: string; label: string }>;
  viewState: "loading" | "error" | "ready";
}

export function TrajectoryToolbar({ inspectorOpen, loadTraces, mode, refreshing, searchText, setInspectorOpen, setMode, setSearchText, setShowInputs, setShowModels, setShowRecall, setShowTools, setSlot, showInputs, showModels, showRecall, showTools, slot, slotOptions, viewState }: TrajectoryToolbarProps) {
  return (
    <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-3 py-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center rounded-md bg-muted/50 p-0.5">
          {MODE_OPTIONS.map((m) => {
            const Icon = m.icon;
            const active = mode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => setMode(m.id)}
                className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors ${
                  active
                    ? "bg-background text-primary"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon className="size-3" />
                {m.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-0.5 rounded-md bg-muted/50 p-0.5">
          {(
            [
              ["输入", showInputs, () => setShowInputs((v) => !v)],
              ["记忆", showRecall, () => setShowRecall((v) => !v)],
              ["工具", showTools, () => setShowTools((v) => !v)],
              ["助手", showModels, () => setShowModels((v) => !v)],
            ] as const
          ).map(([label, pressed, onToggle]) => (
            <button
              key={label}
              type="button"
              aria-pressed={pressed}
              onClick={onToggle}
              className={`inline-flex h-6 items-center rounded px-2 text-[11px] transition-colors ${
                pressed
                  ? "bg-background font-medium text-foreground"
                  : "text-muted-foreground/70 hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <ConsoleSelect
          size="sm"
          className="w-40"
          value={slot}
          options={slotOptions}
          onValueChange={setSlot}
        />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 size-3 text-muted-foreground" />
          <input
            type="text"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="搜索输出、工具、模型…"
            className="h-7 w-36 rounded-md border border-border/70 bg-muted/20 pr-6 pl-6 text-[11px] text-foreground outline-none transition-colors focus:border-ring focus:bg-background sm:w-44"
          />
          {searchText && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setSearchText("")}
              className="absolute right-1.5 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          )}
        </div>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={`h-7 px-2 text-xs ${inspectorOpen ? "bg-muted text-foreground" : ""}`}
          onClick={() => setInspectorOpen((v) => !v)}
        >
          <PanelRight className="size-3.5" />
          检查器
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={viewState === "loading" || refreshing}
          onClick={() => void loadTraces(false)}
        >
          <RefreshCw className={`size-3.5 ${viewState === "loading" || refreshing ? "animate-spin" : ""}`} />
          刷新
        </Button>
      </div>
    </div>
  );
}

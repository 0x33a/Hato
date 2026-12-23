import type { Dispatch, SetStateAction } from "react";
import {
  Brain,
  History,
} from "lucide-react";
import {
  api,
} from "@/api";
import {
  ApiBadge,
  ConsoleSelect,
  SlotBadge,
} from "@/components/console/ConsolePrimitives";
import {
  AnimatedBadge,
} from "@/components/motion/animated-badge";
import {
  Button,
} from "@/components/motion/button";
import {
  TabsList,
  TabsTrigger,
} from "@/components/motion/tabs";
import {
  type ChatSessionRecord,
  type SlotView,
} from "@/api";

interface ChatHeaderInfoProps {
  readonlySession: ChatSessionRecord | null;
  selectedSessionId: string | null;
  handleChangePersonaThinking: (next: string) => Promise<void>;
  pendingTakeover: boolean;
  personaSlot: SlotView | undefined;
  savingThinking: boolean;
  sessions: ChatSessionRecord[];
  setMobileSessionsOpen: Dispatch<SetStateAction<boolean>>;
}

export function ChatHeaderInfo({ readonlySession, selectedSessionId, handleChangePersonaThinking, pendingTakeover, personaSlot, savingThinking, sessions, setMobileSessionsOpen }: ChatHeaderInfoProps) {
  return (
    <div className="flex min-w-[232px] flex-1 flex-wrap items-center gap-2 sm:gap-3">
      <TabsList wrapperClassName="w-auto shrink-0" className="shrink-0 border-b-0">
        <TabsTrigger value="chat" className="py-2 text-xs">对话</TabsTrigger>
        <TabsTrigger value="trajectory" className="py-2 text-xs">轨迹</TabsTrigger>
        <TabsTrigger value="stats" className="py-2 text-xs">统计</TabsTrigger>
      </TabsList>

      {personaSlot && (
        <div className="hidden min-w-0 items-center gap-1.5 sm:flex sm:max-lg:order-last sm:max-lg:basis-full">
          <SlotBadge slot={personaSlot.slot} />
          <span
            className="truncate font-mono text-[11px] font-medium text-foreground"
            title={personaSlot.target}
          >
            {personaSlot.target}
          </span>
          <ApiBadge api={personaSlot.api} />
          {!readonlySession && personaSlot.reasoning && (
            <div className="flex items-center gap-1" title="主对话模型思考强度">
              <Brain className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
              <ConsoleSelect
                size="sm"
                disabled={savingThinking}
                value={personaSlot.thinkingLevel ?? "medium"}
                onValueChange={(next) => void handleChangePersonaThinking(next)}
                options={(() => {
                  const allOptions = [
                    { value: "off", label: "off (关闭)" },
                    { value: "minimal", label: "minimal" },
                    { value: "low", label: "low" },
                    { value: "medium", label: "medium" },
                    { value: "high", label: "high" },
                    { value: "xhigh", label: "xhigh" },
                    { value: "max", label: "max" },
                    { value: "auto", label: "恢复默认" },
                  ];
                  const supported = personaSlot.supportedThinkingLevels;
                  if (!supported || supported.length === 0) {
                    return allOptions.filter(
                      (opt) => opt.value !== "xhigh" && opt.value !== "max",
                    );
                  }
                  const allowed = new Set<string>(supported);
                  return allOptions.filter(
                    (opt) => opt.value === "auto" || allowed.has(opt.value),
                  );
                })()}
                triggerClassName="h-6 min-w-[92px] border-border/70 bg-muted/40 px-2 py-0 text-[11px]"
              />
            </div>
          )}
        </div>
      )}
      {pendingTakeover && (
        <AnimatedBadge status="warning" size="sm" pulse>
          浏览器待接管
        </AnimatedBadge>
      )}
      <Button
        type="button"
        variant={selectedSessionId ? "secondary" : "ghost"}
        size="sm"
        onClick={() => setMobileSessionsOpen(true)}
        className="ml-auto h-7 shrink-0 gap-1 px-2 text-xs lg:hidden"
        title="会话记录"
        aria-label="打开会话记录"
      >
        <History className="size-3.5" />
        <span>会话</span>
        <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
          {sessions.length + 1}
        </span>
      </Button>
    </div>

  );
}

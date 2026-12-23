import type { Dispatch, SetStateAction } from "react";
import {
  ChevronRight,
  Terminal,
} from "lucide-react";
import {
  AnimatedBadge,
} from "@/components/motion/animated-badge";
import {
  Button,
} from "@/components/motion/button";
import {
  formatTicketStatusLabel,
} from "@/lib/chat-panel-helpers";
import {
  type TicketSummary,
} from "@/api";

interface ActiveTicketsBannerProps {
  activeTickets: TicketSummary[];
  handleConfirmTicket: (ticketId: string, approved: boolean, confirmToken?: string) => Promise<void>;
  setInspectedTicketId: Dispatch<SetStateAction<string | null>>;
  ticketActionBusy: string | null;
}

export function ActiveTicketsBanner({ activeTickets, handleConfirmTicket, setInspectedTicketId, ticketActionBusy }: ActiveTicketsBannerProps) {
  return (
    <div className="shrink-0 border-b border-border/80 bg-muted/20 px-3 py-2 sm:px-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-1.5">
        {activeTickets.map((tk) => (
          <div
            key={tk.id}
            className="group flex items-center justify-between gap-2 rounded-lg border border-border/65 bg-card/75 px-2.5 py-1.5 text-xs transition-colors hover:border-primary/35 hover:bg-accent/45"
          >
            <button
              type="button"
              onClick={() => setInspectedTicketId(tk.id)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary rounded"
            >
              <AnimatedBadge
                status={
                  tk.status === "awaiting_confirm" || tk.status === "needs_input"
                    ? "warning"
                    : "neutral"
                }
                size="sm"
                pulse={tk.status === "running" || tk.status === "routing"}
              >
                {formatTicketStatusLabel(tk.status)}
              </AnimatedBadge>
              <span className="truncate font-medium text-foreground">
                {tk.briefTitle}
              </span>
              <span className="hidden shrink-0 rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline">
                {tk.backend}
              </span>
              {tk.progressNote && (
                <span className="truncate font-mono text-[11px] text-muted-foreground">
                  · {tk.progressNote}
                </span>
              )}
            </button>

            <div className="flex shrink-0 items-center gap-1.5">
              {tk.status === "awaiting_confirm" && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    disabled={ticketActionBusy === tk.id}
                    onClick={() => void handleConfirmTicket(tk.id, true, tk.confirmToken)}
                  >
                    允许执行
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    disabled={ticketActionBusy === tk.id}
                    onClick={() => void handleConfirmTicket(tk.id, false, tk.confirmToken)}
                  >
                    取消
                  </Button>
                </>
              )}
              <button
                type="button"
                aria-label={`查看工单 ${tk.briefTitle} 实时输出`}
                onClick={() => setInspectedTicketId(tk.id)}
                className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors group-hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
              >
                <Terminal className="size-3 text-primary" />
                <span className="hidden sm:inline">实时输出</span>
                <ChevronRight className="size-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

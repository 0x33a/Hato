import { Check, Copy, RefreshCw, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type { ExternalCliProbeEntry, HatoConfig } from "@/api";
import {
  BACKEND_DISPLAY_NAMES,
  formatDiagnosticsReport,
} from "@/components/console/settings/types";
import { Button } from "@/components/motion/button";
import { EASE_OUT, SPRING_PANEL } from "@/lib/ease";

export function SettingsModals({
  diagProbe,
  diagCopied,
  probingClis,
  loadCliProbes,
  handleCopyDiagnostics,
  setDiagBackend,
  vmConfirmOpen,
  setVmConfirmOpen,
  setDraft,
}: {
  diagProbe: ExternalCliProbeEntry | null;
  diagCopied: boolean;
  probingClis: boolean;
  loadCliProbes: (refresh?: boolean) => Promise<void>;
  handleCopyDiagnostics: () => Promise<void>;
  setDiagBackend: (backend: ExternalCliProbeEntry["backend"] | null) => void;
  vmConfirmOpen: boolean;
  setVmConfirmOpen: (open: boolean) => void;
  setDraft: (updater: (prev: HatoConfig) => HatoConfig) => void;
}) {
  const reduceMotion = useReducedMotion();
  return (
    <AnimatePresence>
      {diagProbe && (
        <motion.div
          key="cli-diagnostics-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduceMotion ? 0 : 0.16, ease: EASE_OUT }}
          onClick={() => setDiagBackend(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby="cli-diagnostics-title"
            initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }}
            transition={reduceMotion ? { duration: 0.1 } : SPRING_PANEL}
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-lg flex-col gap-4 rounded-2xl border border-border/80 bg-background p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <h3 id="cli-diagnostics-title" className="text-sm font-semibold text-foreground">
                  诊断
                </h3>
                <span className="text-xs text-muted-foreground">
                  {BACKEND_DISPLAY_NAMES[diagProbe.backend]}
                </span>
              </div>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void handleCopyDiagnostics()}
                  title="复制诊断信息"
                  aria-label="复制诊断信息"
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  {diagCopied ? (
                    <Check className="size-3.5 text-emerald-500" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                </button>
                <button
                  type="button"
                  disabled={probingClis}
                  onClick={() => void loadCliProbes(true)}
                  title="刷新诊断"
                  aria-label="刷新诊断"
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCw className={`size-3.5 ${probingClis ? "animate-spin" : ""}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setDiagBackend(null)}
                  title="关闭"
                  aria-label="关闭诊断弹窗"
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            </div>

            <pre className="max-h-[60vh] overflow-y-auto rounded-xl border border-border/80 bg-muted/40 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground/90 select-text">
              {formatDiagnosticsReport(diagProbe)}
            </pre>
          </motion.div>
        </motion.div>
      )}
      {vmConfirmOpen && (
        <motion.div
          key="vm-unrestricted-confirm-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduceMotion ? 0 : 0.16, ease: EASE_OUT }}
          onClick={() => setVmConfirmOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby="vm-unrestricted-confirm-title"
            initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }}
            transition={reduceMotion ? { duration: 0.1 } : SPRING_PANEL}
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-md flex-col gap-4 rounded-2xl border border-border/80 bg-background p-5 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3
                  id="vm-unrestricted-confirm-title"
                  className="text-sm font-semibold text-foreground"
                >
                  确认启用「机器独占权」？
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setVmConfirmOpen(false)}
                title="关闭"
                aria-label="关闭确认弹窗"
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </div>

            <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs leading-relaxed text-foreground">
              <p>启用该模式后，Hato 将会把机器占为所有...这里就是她家了！</p>
              <p className="mt-1 font-medium">她和她的worker将获得完全权限</p>
            </div>

            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setVmConfirmOpen(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setDraft((prev) => ({
                    ...prev,
                    worker: {
                      ...prev.worker,
                      execution_mode: "vm_unrestricted",
                    },
                  }));
                  setVmConfirmOpen(false);
                }}
              >
                确认启用
              </Button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

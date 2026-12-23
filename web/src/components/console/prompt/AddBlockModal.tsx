import { AlertCircle, Loader2, Plus, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { FormEvent } from "react";
import { ConsoleInput } from "@/components/console/ConsolePrimitives";
import { Button } from "@/components/motion/button";
import { Switch } from "@/components/motion/switch";
import { EASE_OUT, SPRING_LAYOUT } from "@/lib/ease";

export interface AddBlockModalProps {
  open: boolean;
  reduceMotion: boolean;
  newBlockName: string;
  newBlockContent: string;
  newBlockEnabled: boolean;
  newBlockError: string | null;
  creatingBlock: boolean;
  onClose: () => void;
  onSubmit: (e: FormEvent) => void | Promise<void>;
  onNameChange: (val: string) => void;
  onContentChange: (val: string) => void;
  onEnabledChange: (val: boolean) => void;
}

export function AddBlockModal({
  open,
  reduceMotion,
  newBlockName,
  newBlockContent,
  newBlockEnabled,
  newBlockError,
  creatingBlock,
  onClose,
  onSubmit,
  onNameChange,
  onContentChange,
  onEnabledChange,
}: AddBlockModalProps) {
  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={reduceMotion ? undefined : { opacity: 0, transition: { duration: 0.14, ease: EASE_OUT } }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-user-prompt-title"
        >
          <div
            onClick={() => onClose()}
            className="fixed inset-0 bg-black/50 backdrop-blur-[2px]"
          />

          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 12, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduceMotion ? undefined : { opacity: 0, y: 8, scale: 0.97, transition: { duration: 0.12, ease: EASE_OUT } }}
            transition={reduceMotion ? { duration: 0 } : SPRING_LAYOUT}
            className="relative z-10 w-full max-w-lg rounded-xl border border-border bg-popover text-popover-foreground shadow-xl"
          >
          <div className="flex items-center justify-between border-b border-border px-5 py-4">
            <div>
              <h2
                id="add-user-prompt-title"
                className="text-sm font-semibold text-foreground"
              >
                新增用户提示词
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                保存在 prompts/blocks/ 下，可随时调整注入顺序与启停状态
              </p>
            </div>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              onClick={() => onClose()}
              aria-label="关闭弹窗"
            >
              <X className="size-4" />
            </Button>
          </div>

          <form
            onSubmit={(e) => void onSubmit(e)}
            className="flex flex-col gap-4 p-5"
          >
            {newBlockError ? (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                <AlertCircle className="size-4 shrink-0" />
                <span>{newBlockError}</span>
              </div>
            ) : null}

            <ConsoleInput
              id="new-prompt-block-name"
              label="提示词块文件名 *"
              autoFocus
              value={newBlockName}
              onChange={(val) => {
                onNameChange(val);
              }}
              placeholder="例如 01-user-rules 或 reply-style.md"
            />

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="new-prompt-block-content"
                className="text-xs font-medium text-muted-foreground"
              >
                提示词内容
              </label>
              <textarea
                id="new-prompt-block-content"
                rows={8}
                value={newBlockContent}
                onChange={(e) => onContentChange(e.target.value)}
                placeholder="输入希望注入的规则、背景信息或风格要求…"
                className="w-full resize-y rounded-xl border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground placeholder:text-muted-foreground/60 focus:border-ring focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
              <div className="text-xs font-medium text-foreground">
                创建后立即启用并加入编排
              </div>
              <Switch
                ariaLabel="创建后立即启用并加入编排"
                checked={newBlockEnabled}
                onCheckedChange={onEnabledChange}
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onClose()}
              >
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={creatingBlock}
              >
                {creatingBlock ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin" />
                    <span>创建中…</span>
                  </>
                ) : (
                  <>
                    <Plus className="size-3.5" />
                    <span>{newBlockEnabled ? "创建并启用" : "仅创建"}</span>
                  </>
                )}
              </Button>
            </div>
          </form>
        </motion.div>
      </motion.div>
    ) : null}
    </AnimatePresence>
  );
}

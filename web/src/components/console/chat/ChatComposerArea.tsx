import type { Dispatch, SetStateAction, RefObject, ChangeEvent, ClipboardEvent } from "react";
import {
  ImagePlus,
  Trash2,
  X,
} from "lucide-react";
import {
  PromptInput,
} from "@/components/agents/prompt-input";
import {
  Button,
} from "@/components/motion/button";
import {
  type PendingImage,
} from "@/lib/chat-panel-helpers";
import {
  type ChatSessionRecord,
} from "@/api";

interface ChatComposerAreaProps {
  readonlySession: ChatSessionRecord | null;
  streaming: boolean;
  sendMessage: (rawText: string) => Promise<void>;
  draft: string;
  fileInputRef: RefObject<HTMLInputElement | null>;
  handleFileChange: (e: ChangeEvent<HTMLInputElement>) => void;
  handlePaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  handleStopGeneration: () => void;
  pendingImages: PendingImage[];
  setDraft: Dispatch<SetStateAction<string>>;
  setPendingImages: Dispatch<SetStateAction<PendingImage[]>>;
}

export function ChatComposerArea({ readonlySession, streaming, sendMessage, draft, fileInputRef, handleFileChange, handlePaste, handleStopGeneration, pendingImages, setDraft, setPendingImages }: ChatComposerAreaProps) {
  return (
    <>
      {readonlySession ? (
        <div className="shrink-0 border-t border-border/70 bg-background px-3 py-2.5 text-center text-xs text-muted-foreground sm:px-6">
          历史会话只读，可在当前会话中继续对话。
        </div>
      ) : (
        <div className="shrink-0 border-t border-border/60 bg-background px-3 py-2.5 sm:px-6">
          <div className="mx-auto w-full max-w-3xl">
            {pendingImages.length > 0 && (
              <div className="mb-2 flex flex-wrap items-center gap-2 pb-1">
                {pendingImages.map((img) => (
                  <div key={img.id} className="group relative overflow-hidden rounded-md ring-1 ring-border/70">
                    <img
                      src={img.previewUrl}
                      alt={img.name}
                      className="h-12 w-12 object-cover"
                    />
                    <button
                      type="button"
                      aria-label="移除图片"
                      onClick={() =>
                        setPendingImages((prev) => prev.filter((p) => p.id !== img.id))
                      }
                      className="absolute top-0.5 right-0.5 grid size-4 place-items-center rounded-full bg-black/70 text-white"
                    >
                      <X className="size-2.5" />
                    </button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setPendingImages([])}
                  className="ml-auto h-7 px-2 text-xs"
                >
                  <Trash2 className="size-3.5" />
                  清空图片
                </Button>
              </div>
            )}

            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              onChange={handleFileChange}
              className="hidden"
            />

            <PromptInput
              value={draft}
              onValueChange={setDraft}
              onPaste={handlePaste}
              loading={streaming}
              onStop={handleStopGeneration}
              onSubmit={(val) => void sendMessage(val)}
              placeholder="输入消息，粘贴图片，或输入 /help 查看系统指令"
              labels={{
                placeholder: "输入消息，粘贴图片，或输入 /help 查看系统指令",
                send: "发送消息",
                stop: "停止生成",
              }}
              leadingAction={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  title="上传图片"
                  aria-label="上传图片"
                  disabled={streaming || pendingImages.length >= 4}
                  onClick={() => fileInputRef.current?.click()}
                  className="rounded-full"
                >
                  <ImagePlus className="size-4" />
                </Button>
              }
            />
          </div>
        </div>
      )}
    </>
  );
}

import { SendHorizontal } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { getPlatformBridge } from "../platform/index.js";

export function QuickAskView() {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const bridge = getPlatformBridge();

  useEffect(() => {
    inputRef.current?.focus();
    const onFocus = () => inputRef.current?.focus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const submit = async (focusMain: boolean) => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setError(null);
    try {
      await bridge.system.sendQuickAsk?.(trimmed, focusMain);
      setText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "发送失败，请先打开主窗口");
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      void bridge.system.hideQuickAsk?.();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      void submit(e.shiftKey);
    }
  };

  return (
    <div className="flex h-dvh w-full items-center bg-[var(--panel)] px-4">
      <div className="flex h-12 w-full items-center gap-2.5 rounded-2xl border border-[var(--border-strong)] bg-[var(--surface)] px-3.5 shadow-lg">
        <input
          ref={inputRef}
          type="text"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={handleKeyDown}
          placeholder={error || "快速问一句（Enter 发送，Shift+Enter 发送并打开主窗口，Esc 隐藏）"}
          className="flex-1 bg-transparent text-sm text-[var(--text)] outline-none placeholder:text-[var(--text-muted)]"
        />
        <button
          type="button"
          disabled={!text.trim() || sending}
          aria-label="发送"
          onClick={() => void submit(false)}
          className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--user-bg)] text-[var(--user-text)] transition hover:bg-[var(--user-bg-hover)] disabled:opacity-40"
        >
          <SendHorizontal className="size-4" />
        </button>
      </div>
    </div>
  );
}

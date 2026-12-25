import { BookMarked, Lightbulb, MessageCircle, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAppData } from "../state/AppDataContext.js";
import { useHatoUi } from "../state/UiContext.js";

export function SearchModal() {
  const { searchOpen, setSearchOpen, setActiveView, setSelectedLibraryId } = useHatoUi();
  const { messages, libraryItems, feedItems } = useAppData();
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (searchOpen) {
      setQuery("");
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [searchOpen]);

  const needle = query.trim().toLowerCase();

  const results = useMemo(() => {
    if (!needle) return { msgs: [], libs: [], feeds: [] };
    return {
      msgs: messages
        .filter((m) => m.bubbles.join(" ").toLowerCase().includes(needle))
        .slice(-8)
        .reverse(),
      libs: libraryItems
        .filter((l) =>
          `${l.title} ${l.summary} ${l.content_md}`.toLowerCase().includes(needle),
        )
        .slice(0, 6),
      feeds: feedItems
        .filter((f) => `${f.title} ${f.summary} ${f.body_md}`.toLowerCase().includes(needle))
        .slice(0, 6),
    };
  }, [needle, messages, libraryItems, feedItems]);

  if (!searchOpen) return null;

  const empty =
    needle.length > 0 &&
    results.msgs.length === 0 &&
    results.libs.length === 0 &&
    results.feeds.length === 0;

  return createPortal(
    <div
      className="hato-anim-backdrop fixed inset-0 z-[95] flex items-start justify-center bg-black/55 px-4 pt-[12vh] backdrop-blur-sm"
      onClick={() => setSearchOpen(false)}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "var(--surface-elevated)",
          border: "1px solid var(--border-strong)",
          boxShadow: "var(--shadow-float)",
        }}
        className="hato-anim-modal w-full max-w-[540px] overflow-hidden rounded-2xl"
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border)] px-4 py-3">
          <Search className="size-4 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索消息、小本本与动态"
            className="flex-1 bg-transparent text-sm text-[var(--text)] outline-none placeholder:text-[var(--text-muted)]"
          />
          <button
            type="button"
            aria-label="关闭搜索"
            onClick={() => setSearchOpen(false)}
            className="flex size-7 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--surface)] hover:text-[var(--text)]"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="hato-scroll max-h-[55dvh] overflow-y-auto p-2">
          {!needle && (
            <div className="py-10 text-center text-xs text-[var(--text-muted)]">
              输入关键词检索全部本地记录
            </div>
          )}

          {empty && (
            <div className="py-10 text-center text-xs text-[var(--text-muted)]">未找到匹配结果</div>
          )}

          {results.msgs.length > 0 && (
            <div className="mb-2">
              <div className="px-2.5 py-1 text-[11px] text-[var(--text-muted)]">对话</div>
              {results.msgs.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    setActiveView("chat");
                    setSearchOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs text-[var(--text)] hover:bg-[var(--surface)]"
                >
                  <MessageCircle className="size-3.5 shrink-0 text-[var(--text-secondary)]" />
                  <span className="truncate">{m.bubbles.join(" ")}</span>
                </button>
              ))}
            </div>
          )}

          {results.libs.length > 0 && (
            <div className="mb-2">
              <div className="px-2.5 py-1 text-[11px] text-[var(--text-muted)]">小本本</div>
              {results.libs.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  onClick={() => {
                    setSelectedLibraryId(l.id);
                    setActiveView("library");
                    setSearchOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs text-[var(--text)] hover:bg-[var(--surface)]"
                >
                  <BookMarked className="size-3.5 shrink-0 text-[var(--text-secondary)]" />
                  <span className="truncate">{l.title || l.summary}</span>
                </button>
              ))}
            </div>
          )}

          {results.feeds.length > 0 && (
            <div>
              <div className="px-2.5 py-1 text-[11px] text-[var(--text-muted)]">动态</div>
              {results.feeds.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => {
                    setActiveView("feed");
                    setSearchOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs text-[var(--text)] hover:bg-[var(--surface)]"
                >
                  <Lightbulb className="size-3.5 shrink-0 text-[var(--text-secondary)]" />
                  <span className="truncate">{f.title}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

import { Search } from "lucide-react";
import { useEffect, useState } from "react";
import { useAppData } from "../state/AppDataContext.js";
import { MediaImage } from "./MediaImage.js";
import { PortalPopover } from "./PortalPopover.js";

interface StickerDrawerProps {
  open: boolean;
  anchorRect: DOMRect | null;
  onClose: () => void;
  onPick: (stickerId: string) => void;
}

export function StickerDrawer({ open, anchorRect, onClose, onPick }: StickerDrawerProps) {
  const { stickers, refreshStickers } = useAppData();
  const [sort, setSort] = useState<"recent" | "popular" | "newest">("recent");
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => {
      void refreshStickers({ q: query.trim() || undefined, sort });
    }, 150);
    return () => window.clearTimeout(t);
  }, [open, query, sort, refreshStickers]);

  return (
    <PortalPopover
      open={open}
      anchorRect={anchorRect}
      onClose={onClose}
      align="right"
      placement="top"
      width={320}
    >
      <div className="flex flex-col gap-2.5 p-3">
        <div className="flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-2.5">
          <Search className="size-3.5 text-[var(--text-muted)]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索表情"
            className="h-8 w-full bg-transparent text-xs text-[var(--text)] outline-none placeholder:text-[var(--text-muted)]"
          />
        </div>

        <div className="flex items-center gap-1 rounded-xl bg-[var(--panel)] p-0.5">
          {(
            [
              { id: "recent", label: "常用" },
              { id: "popular", label: "热门" },
              { id: "newest", label: "最新" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSort(tab.id)}
              className={`h-7 flex-1 rounded-lg text-xs transition ${
                sort === tab.id
                  ? "bg-[var(--surface-elevated)] font-medium text-[var(--text)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text)]"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {stickers.length === 0 ? (
          <div className="py-10 text-center text-xs text-[var(--text-muted)]">暂无表情包</div>
        ) : (
          <div className="hato-scroll grid max-h-[240px] grid-cols-4 gap-2 overflow-y-auto pr-0.5">
            {stickers.map((s) => (
              <button
                key={s.id}
                type="button"
                title={s.caption || "表情包"}
                onClick={() => {
                  onPick(s.id);
                  onClose();
                }}
                className="flex aspect-square items-center justify-center overflow-hidden rounded-xl border border-transparent bg-[var(--surface)] p-1 transition hover:border-[var(--accent-border)]"
              >
                <MediaImage
                  mediaId={s.media.media_id}
                  alt={s.caption || "表情包"}
                  className="size-full rounded-lg object-contain"
                />
              </button>
            ))}
          </div>
        )}
      </div>
    </PortalPopover>
  );
}

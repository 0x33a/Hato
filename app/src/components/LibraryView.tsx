import { Grid2X2, List, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { AppLibraryItem } from "@hato/protocol";
import { useAppData } from "../state/AppDataContext.js";
import { useConnection } from "../state/ConnectionContext.js";
import { useHatoUi } from "../state/UiContext.js";
import { MediaImage } from "./MediaImage.js";
import { ViewHeader } from "./ViewHeader.js";

export function LibraryView() {
  const { selectedLibraryId, setSelectedLibraryId, setLightboxMedia, pushToast } = useHatoUi();
  const { api } = useConnection();
  const { libraryItems, refreshLibrary } = useAppData();

  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | "image" | "mixed" | "text">("all");
  const [filteredItems, setFilteredItems] = useState<AppLibraryItem[] | null>(null);
  const [mode, setMode] = useState<"grid" | "list">("grid");
  const [editing, setEditing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [summaryDraft, setSummaryDraft] = useState("");
  const [contentDraft, setContentDraft] = useState("");

  const hasLocalFilter = query.trim().length > 0 || kind !== "all";

  useEffect(() => {
    if (!hasLocalFilter) {
      setFilteredItems(null);
      return;
    }
    if (!api) return;
    let active = true;
    const t = window.setTimeout(() => {
      void api
        .getLibrary({ q: query.trim() || undefined, kind })
        .then((res) => {
          if (active) setFilteredItems(res.items);
        })
        .catch(() => undefined);
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(t);
    };
  }, [api, hasLocalFilter, query, kind]);

  const displayedItems = hasLocalFilter ? (filteredItems ?? []) : libraryItems;
  const selected =
    displayedItems.find((x) => x.id === selectedLibraryId) ??
    libraryItems.find((x) => x.id === selectedLibraryId) ??
    null;

  const refreshActiveList = async () => {
    await refreshLibrary();
    if (hasLocalFilter && api) {
      const res = await api.getLibrary({ q: query.trim() || undefined, kind }).catch(() => null);
      if (res) setFilteredItems(res.items);
    }
  };

  const openEdit = () => {
    if (!selected) return;
    setTitleDraft(selected.title);
    setSummaryDraft(selected.summary);
    setContentDraft(selected.content_md);
    setEditing(true);
    setConfirmDelete(false);
  };

  const openCreate = () => {
    setTitleDraft("");
    setSummaryDraft("");
    setContentDraft("");
    setSelectedLibraryId(null);
    setEditing(false);
    setCreating(true);
  };

  const handleSave = async () => {
    if (!api) return;
    if (!summaryDraft.trim()) {
      pushToast("请填写摘要", "danger");
      return;
    }
    try {
      if (creating) {
        const res = await api.createLibraryItem({
          title: titleDraft.trim() || summaryDraft.trim().slice(0, 24),
          summary: summaryDraft.trim(),
          content: contentDraft,
        });
        await refreshActiveList();
        setCreating(false);
        setSelectedLibraryId(res.item.id);
        pushToast("已新建笔记", "success");
      } else if (selected) {
        await api.updateLibraryItem(selected.id, {
          title: titleDraft.trim(),
          summary: summaryDraft.trim(),
          content: contentDraft,
        });
        await refreshActiveList();
        setEditing(false);
        pushToast("已保存更改", "success");
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "保存失败", "danger");
    }
  };

  const handleDelete = async () => {
    if (!api || !selected) return;
    try {
      await api.deleteLibraryItem(selected.id);
      await refreshActiveList();
      setSelectedLibraryId(null);
      setConfirmDelete(false);
      pushToast("已删除笔记", "success");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "删除失败", "danger");
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--canvas)]">
      <ViewHeader title="小本本" />

      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-4 py-2.5 sm:px-6">
        <div className="flex h-8 min-w-[160px] flex-1 items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-2.5">
          <Search className="size-3.5 text-[var(--text-muted)]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索标题或正文"
            className="w-full bg-transparent text-xs text-[var(--text)] outline-none placeholder:text-[var(--text-muted)]"
          />
        </div>

        <div className="flex h-8 items-center gap-0.5 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-0.5">
          {(
            [
              { id: "all", label: "全部" },
              { id: "image", label: "图片" },
              { id: "mixed", label: "图文" },
              { id: "text", label: "笔记" },
            ] as const
          ).map((k) => (
            <button
              key={k.id}
              type="button"
              onClick={() => setKind(k.id)}
              className={`h-7 rounded-lg px-2.5 text-xs font-medium transition ${
                kind === k.id
                  ? "bg-[var(--surface-elevated)] text-[var(--text)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text)]"
              }`}
            >
              {k.label}
            </button>
          ))}
        </div>

        <div className="flex h-8 items-center rounded-xl border border-[var(--border)] bg-[var(--panel)] p-0.5">
          <button
            type="button"
            aria-label="画廊视图"
            onClick={() => setMode("grid")}
            className={`flex size-7 items-center justify-center rounded-lg ${
              mode === "grid" ? "bg-[var(--surface-elevated)] text-[var(--text)]" : "text-[var(--text-secondary)]"
            }`}
          >
            <Grid2X2 className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="列表视图"
            onClick={() => setMode("list")}
            className={`flex size-7 items-center justify-center rounded-lg ${
              mode === "list" ? "bg-[var(--surface-elevated)] text-[var(--text)]" : "text-[var(--text-secondary)]"
            }`}
          >
            <List className="size-3.5" />
          </button>
        </div>

        <button
          type="button"
          onClick={openCreate}
          className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--user-bg)] px-3 text-xs font-medium text-[var(--user-text)] transition hover:bg-[var(--user-bg-hover)]"
        >
          <Plus className="size-3.5" />
          <span>新建笔记</span>
        </button>
      </div>

      <div className="hato-scroll flex-1 overflow-y-auto px-4 py-4 pb-20 sm:px-6 md:pb-6">
        {creating || (selected && editing) ? (
          <div className="mx-auto max-w-[660px] space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
            <input
              type="text"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              placeholder="标题"
              className="h-9 w-full rounded-xl border border-[var(--border)] bg-[var(--panel)] px-3 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
            <input
              type="text"
              value={summaryDraft}
              onChange={(e) => setSummaryDraft(e.target.value)}
              placeholder="摘要（必填）"
              className="h-9 w-full rounded-xl border border-[var(--border)] bg-[var(--panel)] px-3 text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
            <textarea
              rows={8}
              value={contentDraft}
              onChange={(e) => setContentDraft(e.target.value)}
              placeholder="Markdown 正文"
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3 text-xs leading-relaxed text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setCreating(false);
                  setEditing(false);
                }}
                className="h-8 rounded-full border border-[var(--border-strong)] px-3.5 text-xs text-[var(--text)] hover:bg-[var(--panel)]"
              >
                放弃
              </button>
              <button
                type="button"
                onClick={() => void handleSave()}
                className="h-8 rounded-full bg-[var(--user-bg)] px-4 text-xs font-medium text-[var(--user-text)] hover:bg-[var(--user-bg-hover)]"
              >
                保存更改
              </button>
            </div>
          </div>
        ) : selected ? (
          <div className="mx-auto max-w-[660px] space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-medium text-[var(--text)]">
                {selected.title || selected.summary}
              </h2>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={openEdit}
                  className="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text)] hover:bg-[var(--surface)]"
                >
                  <Pencil className="size-3.5" />
                  <span>编辑</span>
                </button>
                {confirmDelete ? (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(false)}
                      className="h-8 rounded-full border border-[var(--border)] px-2.5 text-xs text-[var(--text-secondary)]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete()}
                      className="h-8 rounded-full bg-[var(--danger)] px-3 text-xs font-medium text-white"
                    >
                      确认删除
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    aria-label="删除笔记"
                    className="flex size-8 items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setSelectedLibraryId(null);
                    setConfirmDelete(false);
                  }}
                  aria-label="返回列表"
                  className="flex size-8 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface)] hover:text-[var(--text)]"
                >
                  <X className="size-4" />
                </button>
              </div>
            </div>

            {selected.media && (
              <MediaImage
                mediaId={selected.media.media_id}
                alt={selected.title}
                onClick={() => selected.media && setLightboxMedia(selected.media)}
                className="max-h-96 w-full cursor-pointer rounded-2xl object-contain bg-[var(--surface)]"
              />
            )}
            <p className="text-sm text-[var(--text-secondary)]">{selected.summary}</p>
            {selected.content_md && (
              <div className="whitespace-pre-wrap rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 text-xs leading-relaxed text-[var(--text)]">
                {selected.content_md}
              </div>
            )}
          </div>
        ) : displayedItems.length === 0 ? (
          <div className="py-20 text-center text-xs text-[var(--text-muted)]">暂无收藏内容</div>
        ) : mode === "grid" ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {displayedItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSelectedLibraryId(item.id)}
                className="flex flex-col overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] text-left transition hover:border-[var(--border-strong)]"
              >
                {item.media && (
                  <MediaImage
                    mediaId={item.media.media_id}
                    alt={item.title}
                    variant={item.media.has_thumb ? "thumb" : undefined}
                    className="aspect-square w-full object-cover"
                  />
                )}
                <div className="p-2.5">
                  <div className="truncate text-xs font-medium text-[var(--text)]">
                    {item.title || item.summary}
                  </div>
                  <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                    {item.summary}
                  </div>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <div className="divide-y divide-[var(--border)] overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)]/70">
            {displayedItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSelectedLibraryId(item.id)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-[var(--surface)]"
              >
                {item.media && (
                  <MediaImage
                    mediaId={item.media.media_id}
                    alt={item.title}
                    variant={item.media.has_thumb ? "thumb" : undefined}
                    className="size-11 shrink-0 rounded-xl object-cover"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-[var(--text)]">
                    {item.title || item.summary}
                  </div>
                  <div className="truncate text-xs text-[var(--text-secondary)]">
                    {item.summary}
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

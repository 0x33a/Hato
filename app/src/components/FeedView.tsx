import { Archive, CheckCheck, MessageCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { formatMessageTimestamp } from "../lib/format.js";
import { useAppData } from "../state/AppDataContext.js";
import { useHatoUi } from "../state/UiContext.js";
import { ViewHeader } from "./ViewHeader.js";

export function FeedView() {
  const { setReplyTo, setActiveView } = useHatoUi();
  const {
    feedItems,
    unreadFeedCount,
    refreshFeed,
    markFeedRead,
    markAllFeedRead,
    archiveFeedItem,
  } = useAppData();

  const [filter, setFilter] = useState<"all" | "unread" | "archived">("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    void refreshFeed(filter);
  }, [filter, refreshFeed]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--canvas)]">
      <ViewHeader title="动态" />

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-2.5 sm:px-6">
        <div className="flex h-8 items-center gap-0.5 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-0.5">
          {(
            [
              { id: "all", label: "全部" },
              { id: "unread", label: "未读" },
              { id: "archived", label: "已归档" },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              className={`h-7 rounded-lg px-3 text-xs font-medium transition ${
                filter === f.id
                  ? "bg-[var(--surface-elevated)] text-[var(--text)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text)]"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          disabled={unreadFeedCount === 0}
          onClick={() => void markAllFeedRead()}
          className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text)] transition hover:bg-[var(--surface)] disabled:opacity-40"
        >
          <CheckCheck className="size-3.5" />
          <span>全部标为已读</span>
        </button>
      </div>

      <div className="hato-scroll flex-1 overflow-y-auto px-4 pb-20 sm:px-6 md:pb-6">
        {feedItems.length === 0 ? (
          <div className="py-20 text-center text-xs text-[var(--text-muted)]">暂无动态</div>
        ) : (
          <div className="mx-auto max-w-[720px] divide-y divide-[var(--border)]">
            {feedItems.map((item) => {
              const expanded = expandedId === item.id;
              const unread = !item.read_at && !item.archived_at;
              return (
                <div key={item.id} className="py-4">
                  <button
                    type="button"
                    onClick={() => {
                      const next = expanded ? null : item.id;
                      setExpandedId(next);
                      if (unread) void markFeedRead(item.id);
                    }}
                    className="flex w-full items-start justify-between gap-3 text-left"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        {unread && <span className="size-1.5 shrink-0 rounded-full bg-[var(--accent)]" />}
                        <span className="truncate text-sm font-medium text-[var(--text)]">
                          {item.title}
                        </span>
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                        {item.summary}
                      </p>
                    </div>
                    <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
                      {formatMessageTimestamp(item.created_at)}
                    </span>
                  </button>

                  {expanded && (
                    <div className="mt-3 space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-3.5">
                      {item.body_md && (
                        <div className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text)]">
                          {item.body_md}
                        </div>
                      )}
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => void archiveFeedItem(item.id, !item.archived_at)}
                          className="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text-secondary)] hover:bg-[var(--panel)] hover:text-[var(--text)]"
                        >
                          <Archive className="size-3.5" />
                          <span>{item.archived_at ? "恢复动态" : "归档动态"}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setReplyTo({
                              msg_id: item.related_msg_id || item.id,
                              preview: `${item.title}：${item.summary}`.slice(0, 80),
                            });
                            setActiveView("chat");
                          }}
                          className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--user-bg)] px-3 text-xs font-medium text-[var(--user-text)] hover:bg-[var(--user-bg-hover)]"
                        >
                          <MessageCircle className="size-3.5" />
                          <span>在对话中继续</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

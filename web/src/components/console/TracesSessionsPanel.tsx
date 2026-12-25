import { Activity, AlertTriangle, BarChart3, Eye, MessageSquareText, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  api,
  type ChatSessionRecord,
  type StoredMessageRecord,
} from "@/api";
import { StaticsPanel } from "@/components/console/StaticsPanel";
import { TrajectoryPanel } from "@/components/console/TrajectoryPanel";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/motion/tabs";

export interface TracesSessionsPanelProps {
  onToast: (input: { title: string; description?: string; status?: "info" | "success" | "error" }) => void;
  pendingTakeover: boolean;
  onOpenBrowserPanel: () => void;
  sessions?: ChatSessionRecord[];
  selectedSessionId?: string | null;
  onSelectSession?: (id: string | null) => void;
}

function formatMsgTime(ts: number): string {
  if (!ts) return "";
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function channelLabel(ch: string): string {
  if (ch === "app") return "APP";
  if (ch === "qq") return "QQ";
  if (ch === "tg") return "TG";
  return ch.toUpperCase();
}

function roleLabel(role: StoredMessageRecord["role"]): string {
  if (role === "user") return "用户";
  if (role === "assistant") return "Hato";
  if (role === "executed_event") return "事件";
  return "系统";
}

export function TracesSessionsPanel({
  onToast,
  pendingTakeover,
  onOpenBrowserPanel,
  sessions = [],
  selectedSessionId = null,
  onSelectSession,
}: TracesSessionsPanelProps) {
  const [subTab, setSubTab] = useState<"trajectory" | "stats" | "messages">("trajectory");
  const [messages, setMessages] = useState<StoredMessageRecord[]>([]);
  const [summaryText, setSummaryText] = useState("");
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [msgError, setMsgError] = useState("");

  const loadMessages = useCallback(async () => {
    setLoadingMsgs(true);
    setMsgError("");
    try {
      const res = await api.getSessionMessages(selectedSessionId);
      setMessages(res.messages ?? []);
      setSummaryText(res.summaryText ?? "");
    } catch (err) {
      setMsgError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMsgs(false);
    }
  }, [selectedSessionId]);

  useEffect(() => {
    if (subTab === "messages") {
      void loadMessages();
    }
  }, [subTab, loadMessages]);

  return (
    <div className="flex h-full min-h-0 min-w-0 w-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Tabs value={subTab} onValueChange={(v) => setSubTab(v as typeof subTab)}>
            <TabsList>
              <TabsTrigger value="trajectory">
                <Activity className="size-3.5" />
                <span>轨迹</span>
              </TabsTrigger>
              <TabsTrigger value="stats">
                <BarChart3 className="size-3.5" />
                <span>统计</span>
              </TabsTrigger>
              <TabsTrigger value="messages">
                <MessageSquareText className="size-3.5" />
                <span>会话记录</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>

          <select
            value={selectedSessionId ?? ""}
            onChange={(e) => onSelectSession?.(e.target.value || null)}
            aria-label="选择会话"
            className="h-8 max-w-[220px] rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
          >
            <option value="">当前活跃会话</option>
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title || s.id}
              </option>
            ))}
          </select>
        </div>

        <AnimatedBadge status="neutral" size="sm" className="gap-1.5 text-[11px]">
          <Eye className="size-3" />
          <span>只读诊断 · 交互对话请使用 Hato App</span>
        </AnimatedBadge>
      </div>

      {pendingTakeover && (
        <div className="flex items-center justify-between gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-700 dark:text-amber-300">
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span>远程浏览器正在等待人工接管验证</span>
          </span>
          <Button type="button" size="sm" variant="outline" onClick={onOpenBrowserPanel}>
            前往远程浏览器
          </Button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden">
        <Tabs value={subTab} onValueChange={(v) => setSubTab(v as typeof subTab)} className="h-full">
          <TabsContent value="trajectory" className="m-0 h-full min-h-0">
            <TrajectoryPanel onToast={onToast} sessionId={selectedSessionId} />
          </TabsContent>

          <TabsContent value="stats" className="m-0 h-full min-h-0 overflow-y-auto p-4">
            <StaticsPanel onToast={onToast} sessionId={selectedSessionId} />
          </TabsContent>

          <TabsContent value="messages" className="m-0 h-full min-h-0 overflow-y-auto p-4">
            <div className="mx-auto max-w-4xl space-y-3">
              <div className="flex items-center justify-between">
                <div className="text-xs text-muted-foreground">
                  {selectedSessionId ? `归档会话 · ${selectedSessionId}` : "当前热区消息"}（{messages.length} 条）
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void loadMessages()}
                  disabled={loadingMsgs}
                >
                  <RefreshCw className={`size-3.5 ${loadingMsgs ? "animate-spin" : ""}`} />
                  <span>刷新</span>
                </Button>
              </div>

              {summaryText && (
                <div className="rounded-xl border border-border/70 bg-muted/30 p-3 text-xs leading-relaxed text-muted-foreground">
                  <div className="mb-1 font-medium text-foreground">会话摘要</div>
                  <p className="whitespace-pre-wrap">{summaryText}</p>
                </div>
              )}

              {msgError && (
                <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  加载会话记录失败：{msgError}
                </div>
              )}

              {!loadingMsgs && !msgError && messages.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border/70 px-4 py-10 text-center text-xs text-muted-foreground">
                  暂无消息记录
                </div>
              ) : (
                <div className="space-y-2.5">
                  {messages.map((msg) => (
                    <div
                      key={msg.id}
                      className="rounded-xl border border-border/70 bg-card/80 p-3 text-sm"
                    >
                      <div className="mb-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        <span className="font-medium text-foreground">{roleLabel(msg.role)}</span>
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                          {channelLabel(msg.channel)}
                        </span>
                        <span className="font-mono">{formatMsgTime(msg.createdAt)}</span>
                      </div>
                      {msg.content && (
                        <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90">
                          {msg.content}
                        </div>
                      )}
                      {msg.images && msg.images.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-2">
                          {msg.images.map((url, idx) => (
                            <img
                              key={`${msg.id}-img-${idx}`}
                              src={api.withAuthToken(url)}
                              alt={`attachment-${idx + 1}`}
                              loading="lazy"
                              className="max-h-48 max-w-full rounded-lg border border-border/60 object-cover"
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}

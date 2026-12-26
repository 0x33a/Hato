import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, RotateCcw, Server, ShieldCheck } from "lucide-react";
import { hatodOpsApi, type HatodStatusResponse } from "@/api/hatod-ops";
import { Button } from "@/components/motion/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/motion/card";

type ConfirmAction = "upgrade" | "rollback" | "restart" | null;

export function HatodOpsCard({
  onToast,
}: {
  onToast: (input: { title: string; description?: string; status?: "info" | "success" | "error" }) => void;
}) {
  const [status, setStatus] = useState<HatodStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const [lastResult, setLastResult] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await hatodOpsApi.getStatus();
      setStatus(res);
    } catch {
      setStatus({ ok: false, available: false });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const runAction = async (
    action: "check-update" | "upgrade" | "rollback" | "restart" | "backup",
    label: string,
  ) => {
    setBusyAction(action);
    setConfirmAction(null);
    try {
      const res =
        action === "check-update"
          ? await hatodOpsApi.checkUpdate()
          : action === "upgrade"
            ? await hatodOpsApi.upgrade()
            : action === "rollback"
              ? await hatodOpsApi.rollback()
              : action === "restart"
                ? await hatodOpsApi.restart()
                : await hatodOpsApi.backup();
      if (res.ok) {
        let detail = res.message || "";
        if (action === "check-update") {
          const check = (res.result ?? res) as {
            has_update?: boolean;
            remote?: { tag?: string; version?: string };
            current_version?: string;
          };
          if (check.has_update) {
            const target = check.remote?.tag || check.remote?.version || "";
            detail = `发现新版本 ${target}（当前 ${check.current_version || status?.current_release || "--"}）`;
          } else {
            detail = `当前已是最新版本（${check.current_version || status?.current_release || "--"}）`;
          }
        } else if (action === "backup") {
          const backup = res.backup ?? (res.result as { id?: string; size_bytes?: number } | undefined);
          if (backup?.id) {
            const kb = typeof backup.size_bytes === "number" ? `（${Math.max(1, Math.round(backup.size_bytes / 1024))} KB）` : "";
            detail = `快照已创建：${backup.id}${kb}`;
          }
        } else if (
          (action === "upgrade" || action === "rollback" || action === "restart") &&
          (res.operation?.status === "accepted" ||
            res.operation?.status === "pending" ||
            res.operation?.status === "running")
        ) {
          detail = `${label}已提交，正在后台执行…`;
          setLastResult(detail);
          onToast({ title: detail, status: "info" });
          const deadline = Date.now() + 45_000;
          while (mountedRef.current && Date.now() < deadline) {
            await new Promise((r) => window.setTimeout(r, 2000));
            if (!mountedRef.current) return;
            try {
              const polled = await hatodOpsApi.getStatus();
              if (!mountedRef.current) return;
              if (polled.ok) {
                setStatus(polled);
                if (polled.health?.healthy !== false) {
                  setLastResult(`${label}完成（当前版本 ${polled.current_release || "--"}）`);
                  onToast({ title: `${label}完成`, status: "success" });
                  return;
                }
              }
            } catch {
              // Hato may be restarting transiently.
            }
          }
          await loadStatus();
          return;
        } else if (res.operation?.to_release || res.operation?.status) {
          detail = [
            res.operation.status,
            res.operation.from_release && res.operation.to_release
              ? `${res.operation.from_release} → ${res.operation.to_release}`
              : res.operation.to_release,
          ]
            .filter(Boolean)
            .join(" · ");
        }
        if (detail) setLastResult(detail);
        onToast({ title: detail || `${label}已完成`, status: "success" });
        await loadStatus();
      } else {
        setLastResult(res.error || `${label}失败`);
        onToast({ title: res.error || `${label}失败`, status: "error" });
      }
    } catch (err) {
      onToast({ title: err instanceof Error ? err.message : `${label}失败`, status: "error" });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 pb-3">
        <div className="flex items-center gap-2">
          <Server className="size-4 text-muted-foreground" />
          <CardTitle className="text-sm font-medium">服务升级与回滚</CardTitle>
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={loading || busyAction !== null}
          onClick={() => void loadStatus()}
        >
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>刷新状态</span>
        </Button>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {loading ? (
          <div className="text-muted-foreground">正在读取 hatod 状态…</div>
        ) : !status?.ok ? (
          <div className="text-muted-foreground">
            {status?.error || "当前主机未检测到 hatod 守护进程"}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-2 rounded-lg border border-border/60 bg-muted/20 p-3 sm:grid-cols-3">
              <div>
                <div className="text-muted-foreground">当前版本</div>
                <div className="mt-0.5 font-mono text-foreground">
                  {status.current_release || "--"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">回滚目标</div>
                <div className="mt-0.5 font-mono text-foreground">
                  {status.previous_release || "无"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">发布通道</div>
                <div className="mt-0.5 text-foreground">{status.channel || "stable"}</div>
              </div>
            </div>

            {confirmAction ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
                <span className="text-foreground">
                  {confirmAction === "upgrade"
                    ? "确认升级到最新版本？服务将短暂重启。"
                    : confirmAction === "rollback"
                      ? "确认回滚到上一版本？服务将短暂重启。"
                      : "确认重启 Hato 服务？"}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setConfirmAction(null)}
                  >
                    取消
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction(
                        confirmAction,
                        confirmAction === "upgrade"
                          ? "升级"
                          : confirmAction === "rollback"
                            ? "回滚"
                            : "重启",
                      )
                    }
                  >
                    确认执行
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busyAction !== null}
                  onClick={() => void runAction("check-update", "检查更新")}
                >
                  <ShieldCheck className="size-3.5" />
                  <span>检查更新</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busyAction !== null}
                  onClick={() => void runAction("backup", "备份数据库")}
                >
                  <span>备份数据库</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmAction("upgrade")}
                >
                  <span>升级版本</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busyAction !== null || !status.previous_release}
                  onClick={() => setConfirmAction("rollback")}
                >
                  <RotateCcw className="size-3.5" />
                  <span>回滚版本</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmAction("restart")}
                >
                  <span>重启服务</span>
                </Button>
              </div>
            )}
            {lastResult ? (
              <div className="rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-muted-foreground">
                {lastResult}
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

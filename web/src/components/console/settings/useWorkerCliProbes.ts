import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type ExternalCliProbeEntry } from "@/api";
import {
  BACKEND_DISPLAY_NAMES,
  formatDiagnosticsReport,
  type SettingsPanelProps,
  type SettingsSectionId,
} from "@/components/console/settings/types";

const WORKER_PROBES_CACHE_KEY = "hato.workerCliProbesCache";

function readStoredWorkerProbes(): ExternalCliProbeEntry[] | null {
  try {
    const raw = window.localStorage.getItem(WORKER_PROBES_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ExternalCliProbeEntry[];
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredWorkerProbes(probes: ExternalCliProbeEntry[]): void {
  try {
    window.localStorage.setItem(WORKER_PROBES_CACHE_KEY, JSON.stringify(probes));
  } catch {
    // ignore storage quota errors
  }
}

let cachedWorkerCliProbes: ExternalCliProbeEntry[] | null =
  typeof window !== "undefined" ? readStoredWorkerProbes() : null;

/** Worker external-CLI probes, model refresh, and the diagnostics modal state. */
export function useWorkerCliProbes(
  activeSection: SettingsSectionId,
  onToast: SettingsPanelProps["onToast"],
) {
  const [cliProbes, setCliProbes] = useState<ExternalCliProbeEntry[]>(
    () => cachedWorkerCliProbes ?? [],
  );
  const [probingClis, setProbingClis] = useState(false);
  const [loadingModelsByBackend, setLoadingModelsByBackend] = useState<Record<string, boolean>>({});
  const [diagBackend, setDiagBackend] = useState<ExternalCliProbeEntry["backend"] | null>(null);
  const [diagCopied, setDiagCopied] = useState(false);

  const loadCliProbes = useCallback(
    async (refresh = false) => {
      if (refresh || !cachedWorkerCliProbes) {
        setProbingClis(true);
      }
      try {
        const res = await api.probeWorkerClis(refresh);
        cachedWorkerCliProbes = res.probes;
        writeStoredWorkerProbes(res.probes);
        setCliProbes(res.probes);
      } catch (err) {
        if (refresh) {
          onToast({
            title: "探测外部 CLI 模式失败",
            description: err instanceof Error ? err.message : String(err),
            status: "error",
          });
        }
      } finally {
        setProbingClis(false);
      }
    },
    [onToast],
  );

  const refreshBackendModels = useCallback(
    async (backend: ExternalCliProbeEntry["backend"]) => {
      setLoadingModelsByBackend((prev) => ({ ...prev, [backend]: true }));
      try {
        const res = await api.getWorkerCliModels(backend);
        setCliProbes((prev) => {
          const next = prev.map((p) => (p.backend === backend ? { ...p, models: res.models } : p));
          cachedWorkerCliProbes = next;
          writeStoredWorkerProbes(next);
          return next;
        });
        onToast({
          title: `${BACKEND_DISPLAY_NAMES[backend]} 模型列表已刷新`,
          description: `共发现 ${res.models.length} 个可用模型`,
          status: "success",
        });
      } catch (err) {
        onToast({
          title: `刷新 ${BACKEND_DISPLAY_NAMES[backend]} 模型失败`,
          description: err instanceof Error ? err.message : String(err),
          status: "error",
        });
      } finally {
        setLoadingModelsByBackend((prev) => ({ ...prev, [backend]: false }));
      }
    },
    [onToast],
  );

  useEffect(() => {
    if (
      activeSection === "worker" &&
      !cachedWorkerCliProbes &&
      cliProbes.length === 0 &&
      !probingClis
    ) {
      void loadCliProbes(false);
    }
  }, [activeSection, cliProbes.length, loadCliProbes, probingClis]);

  const diagProbe = useMemo(
    () => (diagBackend ? cliProbes.find((p) => p.backend === diagBackend) ?? null : null),
    [cliProbes, diagBackend],
  );

  useEffect(() => {
    if (!diagBackend) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDiagBackend(null);
      }
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [diagBackend]);

  const handleCopyDiagnostics = async () => {
    if (!diagProbe) return;
    const text = formatDiagnosticsReport(diagProbe);
    try {
      await navigator.clipboard.writeText(text);
      setDiagCopied(true);
      onToast({ title: "已复制诊断信息", status: "success" });
      setTimeout(() => setDiagCopied(false), 1500);
    } catch {
      onToast({ title: "复制失败，请手动选中复制", status: "error" });
    }
  };

  return {
    cliProbes,
    probingClis,
    loadingModelsByBackend,
    setDiagBackend,
    diagCopied,
    setDiagCopied,
    diagProbe,
    loadCliProbes,
    refreshBackendModels,
    handleCopyDiagnostics,
  };
}

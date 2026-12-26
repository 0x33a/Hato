import { useEffect, useMemo, useState } from "react";
import type { ExternalCliProbeEntry, HatoConfig, ProxyRuleConfig } from "@/api";
import {
  BACKEND_CONFIG_KEYS,
  envRecordToRows,
  FOLLOW_PRESET_VALUE,
  makeProxyId,
  resolveEffectiveDefaultBackendInDraft,
  type SettingsPanelProps,
} from "@/components/console/settings/types";

type EnvRow = { id: string; key: string; value: string };

/** Editable config draft plus all section-specific draft mutators. */
export function useSettingsDraft(
  initialConfig: HatoConfig,
  onToast: SettingsPanelProps["onToast"],
) {
  const [draft, setDraft] = useState<HatoConfig>(() => structuredClone(initialConfig));
  const [lastProxyUrls, setLastProxyUrls] = useState<Record<string, string>>({});
  const [proxyIds, setProxyIds] = useState<string[]>(() =>
    (initialConfig.network?.proxies ?? []).map(() => makeProxyId()),
  );
  const [envRows, setEnvRows] = useState<EnvRow[]>(() =>
    envRecordToRows(initialConfig.worker.external_cli.env),
  );

  useEffect(() => {
    setDraft(structuredClone(initialConfig));
    setEnvRows(envRecordToRows(initialConfig.worker.external_cli.env));
    setLastProxyUrls({});
    setProxyIds((initialConfig.network?.proxies ?? []).map(() => makeProxyId()));
  }, [initialConfig]);

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(initialConfig),
    [draft, initialConfig],
  );

  const proxies = draft.network?.proxies ?? [];

  const setProxies = (next: ProxyRuleConfig[]) => {
    setDraft((prev) => ({
      ...prev,
      network: { ...prev.network, proxies: next },
    }));
  };

  const addProxyRule = () => {
    setProxyIds((prev) => [...prev, makeProxyId()]);
    setProxies([
      ...proxies,
      {
        name: `proxy-${proxies.length + 1}`,
        url: "http://127.0.0.1:7890",
        scope: ["browser"],
      },
    ]);
  };

  const updateProxyRule = (index: number, patch: Partial<ProxyRuleConfig>) => {
    setProxies(proxies.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  };

  const removeProxyRule = (index: number, ruleId: string) => {
    setProxyIds((prev) => prev.filter((_, i) => i !== index));
    setLastProxyUrls((prev) => {
      if (!(ruleId in prev)) return prev;
      const next = { ...prev };
      delete next[ruleId];
      return next;
    });
    setProxies(proxies.filter((_, i) => i !== index));
  };

  const browserCfg = draft.web?.browser ?? {
    enabled: true,
    channel: "chrome",
    profile_dir: "./data/browser-profile",
    headless: "auto" as const,
    max_steps: 15,
    action_timeout_ms: 15000,
    idle_timeout_minutes: 5,
    xvfb: "auto" as const,
  };

  const setBrowserCfg = (
    patch: Partial<NonNullable<NonNullable<HatoConfig["web"]>["browser"]>>,
  ) => {
    setDraft((prev) => ({
      ...prev,
      web: {
        ...prev.web,
        browser: { ...browserCfg, ...patch },
      },
    }));
  };

  const searchCfg = draft.web?.search ?? {
    enabled: true,
    provider: "tavily" as const,
    api_key_env: "TAVILY_API_KEY",
    base_url: "https://api.tavily.com",
    max_results: 5,
    search_depth: "basic" as const,
  };

  const setSearchCfg = (patch: Partial<typeof searchCfg>) => {
    setDraft((prev) => ({
      ...prev,
      web: {
        ...prev.web,
        search: { ...searchCfg, ...patch },
      },
    }));
  };

  const consoleCfg = draft.web?.console ?? {
    enabled: true,
    host: "127.0.0.1",
    port: 3821,
  };

  const setConsoleCfg = (patch: Partial<typeof consoleCfg>) => {
    setDraft((prev) => ({
      ...prev,
      web: {
        ...prev.web,
        console: { ...consoleCfg, ...patch },
      },
    }));
  };

  const retryCfg = draft.gateway.retry ?? {
    max_retries: 3,
    initial_delay_ms: 500,
    backoff_multiplier: 2,
    max_delay_ms: 8000,
    jitter: true,
  };

  const handleReset = () => {
    setDraft(structuredClone(initialConfig));
    setEnvRows(envRecordToRows(initialConfig.worker.external_cli.env));
    setLastProxyUrls({});
    setProxyIds((initialConfig.network?.proxies ?? []).map(() => makeProxyId()));
    onToast({ title: "已还原未保存更改", status: "info" });
  };

  const updateEnvRows = (nextRows: EnvRow[]) => {
    setEnvRows(nextRows);
    const nextEnv: Record<string, string> = {};
    for (const row of nextRows) {
      const k = row.key.trim();
      if (!k) continue;
      nextEnv[k] = row.value;
    }
    setDraft((prev) => {
      const ext = { ...prev.worker.external_cli };
      if (Object.keys(nextEnv).length === 0) {
        delete ext.env;
      } else {
        ext.env = nextEnv;
      }
      return {
        ...prev,
        worker: {
          ...prev.worker,
          external_cli: ext,
        },
      };
    });
  };

  const extCliCfg = draft.worker.external_cli;
  const setExtCliCfg = (patch: Partial<HatoConfig["worker"]["external_cli"]>) => {
    setDraft((prev) => ({
      ...prev,
      worker: {
        ...prev.worker,
        external_cli: {
          ...prev.worker.external_cli,
          ...patch,
        },
      },
    }));
  };

  const applyAllNoApprovalPreset = () => {
    setDraft((prev) => {
      const ext = prev.worker.external_cli;
      const stripOverrides = <T extends Record<string, unknown> | undefined>(
        obj: T,
        keys: string[],
      ): T => {
        if (!obj) return obj;
        const copy: Record<string, unknown> = { ...obj };
        for (const k of keys) delete copy[k];
        return copy as T;
      };
      return {
        ...prev,
        worker: {
          ...prev.worker,
          external_cli: {
            ...ext,
            permission_preset: "yolo",
            codex_cli: stripOverrides(ext.codex_cli, ["sandbox", "approval"]),
            antigravity_cli: stripOverrides(ext.antigravity_cli, [
              "mode",
              "skip_permissions",
              "sandbox",
            ]),
            opencode_v2: stripOverrides(ext.opencode_v2, ["permission_mode", "auto"]),
            claude_code: stripOverrides(ext.claude_code, [
              "permission_mode",
              "skip_permissions",
            ]),
          },
        },
      };
    });
    onToast({
      title: "已切换为完全访问",
      description: "已清除各后端单独覆写，点击「保存设置」后生效。",
      status: "info",
    });
  };

  const patchBackendConfig = (
    backend: ExternalCliProbeEntry["backend"],
    patch: Record<string, string | boolean | string[] | undefined>,
  ) => {
    const cfgKey = BACKEND_CONFIG_KEYS[backend];
    setDraft((prev) => {
      const ext = prev.worker.external_cli;
      const curSection = { ...((ext[cfgKey] as Record<string, unknown> | undefined) ?? {}) };
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) {
          delete curSection[k];
        } else {
          curSection[k] = v;
        }
      }
      const nextConfig: HatoConfig = {
        ...prev,
        worker: {
          ...prev.worker,
          external_cli: {
            ...ext,
            [cfgKey]: curSection,
          },
        },
      };
      nextConfig.worker.default_backend = resolveEffectiveDefaultBackendInDraft(nextConfig);
      return nextConfig;
    });
  };

  const setBackendOptionOverride = (
    backend: ExternalCliProbeEntry["backend"],
    optionKey: string,
    nextVal: string | boolean | undefined,
  ) => {
    patchBackendConfig(backend, { [optionKey]: nextVal });
  };

  const readEnumOverrideValue = (
    backend: ExternalCliProbeEntry["backend"],
    optionKey: string,
    backendCfg: Record<string, unknown>,
  ): string => {
    if (backend === "codex-cli" && optionKey === "codex_mode") {
      if (backendCfg.approval === "bypass" || backendCfg.sandbox === "danger-full-access") {
        return "danger-full-access";
      }
      if (backendCfg.approval === "approve-for-me") return "approve-for-me";
      if (typeof backendCfg.sandbox === "string") return backendCfg.sandbox;
      if (backendCfg.approval === "host") return "host";
      return FOLLOW_PRESET_VALUE;
    }
    if (backend === "antigravity-cli" && optionKey === "mode") {
      if (backendCfg.skip_permissions === true) return "skip-permissions";
      return typeof backendCfg.mode === "string" ? backendCfg.mode : FOLLOW_PRESET_VALUE;
    }
    if (backend === "claude-code" && optionKey === "permission_mode") {
      if (backendCfg.skip_permissions === true) return "bypassPermissions";
      return typeof backendCfg.permission_mode === "string"
        ? backendCfg.permission_mode
        : FOLLOW_PRESET_VALUE;
    }
    if (backend === "opencode-v2" && optionKey === "permission_mode") {
      if (typeof backendCfg.permission_mode === "string") {
        return backendCfg.permission_mode;
      }
      if (backendCfg.auto === true) return "auto";
      if (backendCfg.auto === false) return "ask";
      return FOLLOW_PRESET_VALUE;
    }
    const raw = backendCfg[optionKey];
    return typeof raw === "string" ? raw : FOLLOW_PRESET_VALUE;
  };

  return {
    draft,
    setDraft,
    isDirty,
    handleReset,
    proxies,
    proxyIds,
    lastProxyUrls,
    setLastProxyUrls,
    addProxyRule,
    updateProxyRule,
    removeProxyRule,
    browserCfg,
    setBrowserCfg,
    searchCfg,
    setSearchCfg,
    consoleCfg,
    setConsoleCfg,
    retryCfg,
    envRows,
    updateEnvRows,
    extCliCfg,
    setExtCliCfg,
    applyAllNoApprovalPreset,
    patchBackendConfig,
    setBackendOptionOverride,
    readEnumOverrideValue,
  };
}

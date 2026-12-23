import { useCallback, useEffect, useState } from "react";
import { api, type HatoConfig } from "@/api";
import type { ButtonState } from "@/components/motion/button";
import {
  resolveEffectiveDefaultBackendInDraft,
  type SettingsPanelProps,
} from "@/components/console/settings/types";

/** Strip empty/whitespace-only optional fields from the draft before persisting. */
function sanitizeDraftForSave(draft: HatoConfig): HatoConfig {
  const effectiveBackend = resolveEffectiveDefaultBackendInDraft(draft);
  let nextDraft: HatoConfig =
    effectiveBackend !== draft.worker.default_backend
      ? { ...draft, worker: { ...draft.worker, default_backend: effectiveBackend } }
      : draft;
  if (nextDraft.persona?.agy) {
    const sanitizedAgy = { ...nextDraft.persona.agy };
    for (const k of ["command", "model", "effort", "app_data_dir"] as const) {
      if (typeof sanitizedAgy[k] === "string" && sanitizedAgy[k].trim() === "") {
        delete sanitizedAgy[k];
      }
    }
    if (Array.isArray(sanitizedAgy.builtin_readonly_paths)) {
      const cleaned = sanitizedAgy.builtin_readonly_paths.map((s) => s.trim()).filter(Boolean);
      if (cleaned.length > 0) sanitizedAgy.builtin_readonly_paths = cleaned;
      else delete sanitizedAgy.builtin_readonly_paths;
    }
    if (Array.isArray(sanitizedAgy.acp_args)) {
      const cleaned = sanitizedAgy.acp_args.map((s) => s.trim()).filter(Boolean);
      if (cleaned.length > 0) sanitizedAgy.acp_args = cleaned;
      else delete sanitizedAgy.acp_args;
    }
    if (sanitizedAgy.env) {
      const cleanedEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(sanitizedAgy.env)) {
        const cleanKey = k.trim();
        if (cleanKey) cleanedEnv[cleanKey] = v;
      }
      if (Object.keys(cleanedEnv).length > 0) sanitizedAgy.env = cleanedEnv;
      else delete sanitizedAgy.env;
    }
    nextDraft = {
      ...nextDraft,
      persona: {
        ...nextDraft.persona,
        agy: sanitizedAgy,
      },
    };
  }
  if (typeof nextDraft.paths.skills_dir === "string" && nextDraft.paths.skills_dir.trim() === "") {
    const nextPaths = { ...nextDraft.paths };
    delete nextPaths.skills_dir;
    nextDraft = { ...nextDraft, paths: nextPaths };
  }
  if (
    nextDraft.web?.browser &&
    typeof nextDraft.web.browser.novnc_hint === "string" &&
    nextDraft.web.browser.novnc_hint.trim() === ""
  ) {
    const nextBrowser = { ...nextDraft.web.browser };
    delete nextBrowser.novnc_hint;
    nextDraft = { ...nextDraft, web: { ...nextDraft.web, browser: nextBrowser } };
  }
  const extCli = nextDraft.worker.external_cli;
  const sanitizedExtCli = { ...extCli };
  for (const cfgKey of [
    "codex_cli",
    "antigravity_cli",
    "opencode_v2",
    "external_pi",
    "claude_code",
  ] as const) {
    const section = sanitizedExtCli[cfgKey];
    if (section && Array.isArray(section.acp_args)) {
      const cleaned = section.acp_args.map((s) => s.trim()).filter(Boolean);
      const nextSection = { ...section };
      if (cleaned.length > 0) nextSection.acp_args = cleaned;
      else delete nextSection.acp_args;
      (sanitizedExtCli as Record<string, unknown>)[cfgKey] = nextSection;
    }
  }
  return { ...nextDraft, worker: { ...nextDraft.worker, external_cli: sanitizedExtCli } };
}

/** Save flow (sanitize → persist → restart hints) and the Cmd/Ctrl+S shortcut. */
export function useSettingsSave({
  draft,
  setDraft,
  initialConfig,
  onSavedConfig,
  onToast,
}: {
  draft: HatoConfig;
  setDraft: (next: HatoConfig) => void;
  initialConfig: HatoConfig;
  onSavedConfig: SettingsPanelProps["onSavedConfig"];
  onToast: SettingsPanelProps["onToast"];
}) {
  const [saveState, setSaveState] = useState<ButtonState>("idle");

  const handleSave = useCallback(async () => {
    if (saveState === "loading") return;
    setSaveState("loading");
    const nextDraft = sanitizeDraftForSave(draft);
    try {
      const consoleChanged =
        nextDraft.web?.console?.enabled !== initialConfig.web?.console?.enabled ||
        nextDraft.web?.console?.host !== initialConfig.web?.console?.host ||
        nextDraft.web?.console?.port !== initialConfig.web?.console?.port;
      const personaLoopChanged =
        (nextDraft.persona?.loop ?? "builtin") !== (initialConfig.persona?.loop ?? "builtin");
      const pathsChanged =
        nextDraft.paths.sqlite !== initialConfig.paths.sqlite ||
        nextDraft.paths.workspaces_dir !== initialConfig.paths.workspaces_dir ||
        nextDraft.paths.prompts_dir !== initialConfig.paths.prompts_dir ||
        (nextDraft.paths.skills_dir ?? "") !== (initialConfig.paths.skills_dir ?? "");
      const res = await api.saveHatoConfig(nextDraft, { preserveSections: ["prompts"] });
      const savedConfig = res.hatoConfig ?? nextDraft;
      setSaveState("success");
      setDraft(savedConfig);
      onSavedConfig(savedConfig, res.changes);
      const restartReasons: string[] = [];
      if (consoleChanged) restartReasons.push("Web 控制台监听设置需重启服务生效");
      if (personaLoopChanged) restartReasons.push("主对话引擎切换需重启服务生效");
      if (pathsChanged) restartReasons.push("路径配置变更需重启服务生效");
      onToast({
        title: "设置已保存",
        description:
          restartReasons.length > 0
            ? `配置已保存（${restartReasons.join("；")}）`
            : res.changes?.length
              ? res.changes.join("；")
              : "配置已生效",
        status: "success",
      });
      setTimeout(() => setSaveState("idle"), 1600);
    } catch (err) {
      setSaveState("error");
      onToast({
        title: "保存设置失败",
        description: err instanceof Error ? err.message : String(err),
        status: "error",
      });
      setTimeout(() => setSaveState("idle"), 2000);
    }
    // initialConfig intentionally omitted (matches pre-split behavior).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, onSavedConfig, onToast, saveState]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave]);

  return { saveState, handleSave };
}

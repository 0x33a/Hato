import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertAgyPersonaCompliance,
  isWorkerBackendEnabled,
  loadHatoConfig,
  resolvePersonaLoopConfig,
  validateHatoConfigObject,
  type HatoConfig,
} from "../config/app.js";
import { AGY_PERSONA_SLOT_ERROR, isAgyPersonaActive } from "../config/effective-slots.js";
import {
  probePersonaAgyModels,
  verifyExternalCliBackend,
  type ExternalCliBackend,
} from "../worker/cli-probe.js";
import {
  ALLOWED_SELF_CONFIG_PATHS,
  EXTERNAL_CLI_CONFIG_KEY_TO_BACKEND,
  buildConfigPatchDiff,
  collectPatchLeafPaths,
  deepMergeAllowedConfig,
  formatDiffValue,
  isHardDeniedSelfConfigPath,
  type SelfConfigAction,
  type SelfConfigAuditContext,
  type SelfConfigDeps,
  type SelfConfigDiffEntry,
  type SelfConfigInput,
  type SelfConfigTier,
} from "./self-config-policy.js";

const VALID_THINKING_LEVELS = new Set(["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function truncateTitle(text: string, maxLen = 48): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

export type SelfConfigValidationResult =
  | {
      ok: true;
      tier: SelfConfigTier;
      summaryTitle: string;
      promptText: string;
      diff?: SelfConfigDiffEntry[];
    }
  | { ok: false; summary: string; details: Record<string, unknown> };

/**
 * Validate a mutating self-config action without mutating files or DB,
 * and build a human-readable confirmation title, exact diff, and preview text.
 */
export function validateSelfConfigInput(
  deps: SelfConfigDeps,
  input: SelfConfigInput,
): SelfConfigValidationResult {
  const cfg = deps.getHatoConfig();
  const registry = deps.getModelRegistry();

  if (input.action === "patch_hato") {
    if (!input.config_patch || typeof input.config_patch !== "object" || Array.isArray(input.config_patch)) {
      return {
        ok: false,
        summary: "patch_hato 必须提供对象格式的 config_patch。",
        details: { ok: false },
      };
    }
    const leafPaths = collectPatchLeafPaths(input.config_patch);
    if (leafPaths.length === 0) {
      return {
        ok: false,
        summary: "config_patch 为空，未执行任何修改。",
        details: { ok: false },
      };
    }
    const disallowed = leafPaths.filter(
      (p) => isHardDeniedSelfConfigPath(p) || !ALLOWED_SELF_CONFIG_PATHS.has(p),
    );
    if (disallowed.length > 0) {
      return {
        ok: false,
        summary: `拒绝修改受保护配置路径: ${disallowed.join(", ")}。仅允许调整白名单内的运行参数（可通过 action="inspect" 查看可改路径）。`,
        details: { ok: false, disallowed },
      };
    }
    const baseCfg = existsSync(resolve(deps.hatoConfigPath))
      ? loadHatoConfig(deps.hatoConfigPath)
      : cfg;
    const merged = deepMergeAllowedConfig(baseCfg, input.config_patch) as HatoConfig;
    try {
      validateHatoConfigObject(merged, deps.hatoConfigPath);
      assertAgyPersonaCompliance(merged);
    } catch (err) {
      return {
        ok: false,
        summary: `配置校验失败: ${err instanceof Error ? err.message : String(err)}`,
        details: { ok: false },
      };
    }
    const diff = buildConfigPatchDiff(baseCfg, merged, leafPaths).filter(
      (d) => JSON.stringify(d.before) !== JSON.stringify(d.after),
    );
    if (diff.length === 0) {
      return {
        ok: false,
        summary: "配置未发生实际变更（与当前生效值相同），已跳过确认。",
        details: { ok: false, unchanged: true },
      };
    }
    const tier: SelfConfigTier = diff.some((d) => d.tier === 2) ? 2 : 1;
    const diffLines = diff.map(
      (d) => `- [Tier ${d.tier}] ${d.path}: ${formatDiffValue(d.before)} -> ${formatDiffValue(d.after)}`,
    );
    const summaryTitle = truncateTitle(
      tier === 2
        ? `[高敏] 修改配置 ${diff.map((d) => d.path).join(", ")}`
        : `修改配置 ${diff.map((d) => d.path).join(", ")}`,
    );
    const promptText =
      tier === 2
        ? `[高敏配置变更 · Tier 2 · 5 分钟内有效]\n请求修改 hato.toml 配置项：\n${diffLines.join("\n")}`
        : `请求修改 hato.toml 配置项：\n${diffLines.join("\n")}`;
    return { ok: true, tier, summaryTitle, promptText, diff };
  }

  if (input.action === "set_model_slot") {
    const slot = input.slot?.trim() ?? "";
    const target = input.target?.trim() ?? "";
    if (!slot || !target) {
      return {
        ok: false,
        summary: "set_model_slot 需要同时提供 slot 与 target（格式: <provider>/<model_id>）。",
        details: { ok: false },
      };
    }
    if (slot === "persona" && isAgyPersonaActive(cfg)) {
      return {
        ok: false,
        summary: AGY_PERSONA_SLOT_ERROR,
        details: { ok: false, slot },
      };
    }
    const validSlots = new Set<string>(registry.listSlots().map((s) => s.slot));
    if (!validSlots.has(slot)) {
      return {
        ok: false,
        summary: `未知的模型槽位: ${slot}`,
        details: { ok: false, slot },
      };
    }
    const validTargets = new Set(registry.listTargets());
    if (!validTargets.has(target)) {
      return {
        ok: false,
        summary: `未知的模型目标: ${target}`,
        details: { ok: false, target },
      };
    }
    return {
      ok: true,
      tier: 1,
      summaryTitle: truncateTitle(`切换模型 ${slot} -> ${target}`),
      promptText: `请求将模型槽位 ${slot} 切换为 ${target}。`,
    };
  }

  if (input.action === "set_thinking_level") {
    const slot = input.slot?.trim() || "persona";
    const level = input.thinking_level?.trim() ?? "";
    if (!level || !VALID_THINKING_LEVELS.has(level)) {
      return {
        ok: false,
        summary: "set_thinking_level 需要提供 thinking_level（auto/off/minimal/low/medium/high/xhigh/max）。",
        details: { ok: false },
      };
    }
    if (slot === "persona" && isAgyPersonaActive(cfg)) {
      return {
        ok: false,
        summary: AGY_PERSONA_SLOT_ERROR,
        details: { ok: false, slot },
      };
    }
    const validSlots = new Set<string>(registry.listSlots().map((s) => s.slot));
    if (!validSlots.has(slot)) {
      return {
        ok: false,
        summary: `未知的模型槽位: ${slot}`,
        details: { ok: false, slot },
      };
    }
    return {
      ok: true,
      tier: 1,
      summaryTitle: truncateTitle(`调整思考强度 ${slot}=${level}`),
      promptText: `请求将槽位 ${slot} 的思考强度设置为 ${level}。`,
    };
  }

  if (input.action === "edit_soul") {
    const hasContent = typeof input.content === "string" && input.content.trim().length > 0;
    const hasAppend = typeof input.append_note === "string" && input.append_note.trim().length > 0;
    if (!hasContent && !hasAppend) {
      return {
        ok: false,
        summary: "edit_soul 需要提供 content（完整替换）或 append_note（追加一条设定）。",
        details: { ok: false },
      };
    }
    const preview = hasContent ? input.content!.trim() : `+ ${input.append_note!.trim()}`;
    return {
      ok: true,
      tier: 1,
      summaryTitle: truncateTitle(hasContent ? "更新人设 soul.md" : "追加人设 soul.md 设定"),
      promptText: `请求修改人设文件 soul.md：\n${preview.slice(0, 600)}`,
    };
  }

  if (input.action === "upsert_prompt_block") {
    const blockName = input.block_name?.trim() ?? "";
    const content = input.content?.trim() ?? "";
    if (!blockName || !content) {
      return {
        ok: false,
        summary: "upsert_prompt_block 需要提供 block_name 与非空 content。",
        details: { ok: false },
      };
    }
    return {
      ok: true,
      tier: 1,
      summaryTitle: truncateTitle(`写入提示词块 ${blockName}`),
      promptText: `请求写入提示词块 blocks/${blockName}：\n${content.slice(0, 600)}`,
    };
  }

  if (input.action === "delete_prompt_block") {
    const blockName = input.block_name?.trim() ?? "";
    if (!blockName) {
      return {
        ok: false,
        summary: "delete_prompt_block 需要提供 block_name。",
        details: { ok: false },
      };
    }
    const safeName = blockName.endsWith(".md") ? blockName : `${blockName}.md`;
    const blockPath = resolve(cfg.paths.prompts_dir, "blocks", safeName);
    if (!existsSync(blockPath)) {
      return {
        ok: false,
        summary: `提示词块 blocks/${safeName} 不存在。`,
        details: { ok: false, name: safeName },
      };
    }
    return {
      ok: true,
      tier: 1,
      summaryTitle: truncateTitle(`删除提示词块 ${safeName}`),
      promptText: `请求删除提示词块 blocks/${safeName}。`,
    };
  }

  if (input.action === "set_relationship_fact") {
    const key = input.fact_key?.trim() ?? "";
    const value = input.fact_value?.trim() ?? "";
    if (!key || !value) {
      return {
        ok: false,
        summary: "set_relationship_fact 需要提供 fact_key 与 fact_value。",
        details: { ok: false },
      };
    }
    return {
      ok: true,
      tier: 0,
      summaryTitle: truncateTitle(`写入关系约定 ${key}`),
      promptText: `请求写入固定关系约定：\n${key}: ${value}`,
    };
  }

  if (input.action === "delete_relationship_fact") {
    const key = input.fact_key?.trim() ?? "";
    if (!key) {
      return {
        ok: false,
        summary: "delete_relationship_fact 需要提供 fact_key。",
        details: { ok: false },
      };
    }
    const existing = deps.repo.listRelationshipFacts().some((f) => f.key === key);
    if (!existing) {
      return {
        ok: false,
        summary: `未找到固定关系约定 "${key}"。`,
        details: { ok: false, key },
      };
    }
    return {
      ok: true,
      tier: 0,
      summaryTitle: truncateTitle(`删除关系约定 ${key}`),
      promptText: `请求删除固定关系约定 "${key}"。`,
    };
  }

  return {
    ok: false,
    summary: `不支持的 self_config action: ${String(input.action)}`,
    details: { ok: false },
  };
}

/**
 * Validate + run fail-fast readiness checks for Tier 2 `self_config` mutations
 * (probing external CLIs or AGY models before generating a confirmation ticket).
 */
export async function preflightSelfConfigInput(
  deps: SelfConfigDeps,
  input: SelfConfigInput,
): Promise<SelfConfigValidationResult> {
  const validated = validateSelfConfigInput(deps, input);
  if (!validated.ok || input.action !== "patch_hato" || validated.tier !== 2) {
    return validated;
  }

  const cfg = deps.getHatoConfig();
  const baseCfg = existsSync(resolve(deps.hatoConfigPath))
    ? loadHatoConfig(deps.hatoConfigPath)
    : cfg;
  const merged = deepMergeAllowedConfig(baseCfg, input.config_patch!) as HatoConfig;

  if (
    merged.worker.default_backend !== "builtin-pi" &&
    !isWorkerBackendEnabled(merged, merged.worker.default_backend)
  ) {
    const backendKey = merged.worker.default_backend.replace(/-/g, "_");
    return {
      ok: false,
      summary: `不能将 worker.default_backend 切换到未启用的后端 "${merged.worker.default_backend}"，请同时开启 worker.external_cli.${backendKey}.enabled=true。`,
      details: { ok: false, backend: merged.worker.default_backend },
    };
  }

  const changedPaths = (validated.diff ?? []).map((d) => d.path);
  const impactedBackends = new Set<ExternalCliBackend>();
  if (
    changedPaths.includes("worker.default_backend") &&
    merged.worker.default_backend !== "builtin-pi"
  ) {
    impactedBackends.add(merged.worker.default_backend);
  }
  for (const path of changedPaths) {
    const match = /^worker\.external_cli\.([a-z0-9_]+)\.(enabled|model|effort)$/.exec(path);
    if (!match) continue;
    const backend = EXTERNAL_CLI_CONFIG_KEY_TO_BACKEND[match[1]!];
    if (backend && isWorkerBackendEnabled(merged, backend)) {
      impactedBackends.add(backend);
    }
  }

  const verifyFn =
    deps.verifyExternalCli ??
    ((backend: ExternalCliBackend, nextConfig: HatoConfig) =>
      verifyExternalCliBackend(backend, nextConfig, { force: true }));
  for (const backend of impactedBackends) {
    const probe = await verifyFn(backend, merged);
    if (!probe.ok) {
      return {
        ok: false,
        summary: `外部 CLI 后端 "${backend}" 探活未通过，已阻止生成确认单：${probe.reason ?? "不可用"}`,
        details: { ok: false, probeFailed: true, backend, reason: probe.reason },
      };
    }
  }

  if (changedPaths.some((p) => p.startsWith("persona.agy."))) {
    const probeAgyFn =
      deps.probePersonaAgy ??
      ((nextConfig: HatoConfig) =>
        probePersonaAgyModels(nextConfig, { proxyEnv: deps.getProxyEnv?.() }));
    const agyProbe = await probeAgyFn(merged);
    if (!agyProbe.installed || agyProbe.error) {
      return {
        ok: false,
        summary: `AGY 主对话引擎探活失败，已阻止生成确认单：${agyProbe.error ?? `未检测到 ${agyProbe.command}`}`,
        details: { ok: false, probeFailed: true, backend: "persona_agy" },
      };
    }
    if (changedPaths.includes("persona.agy.model") && agyProbe.models.length > 0) {
      const targetModel = resolvePersonaLoopConfig(merged).agy.model;
      if (!agyProbe.models.some((m) => m.id === targetModel)) {
        return {
          ok: false,
          summary: `AGY 不支持目标模型 "${targetModel}"。可用模型：${agyProbe.models.map((m) => m.id).join(", ")}`,
          details: {
            ok: false,
            probeFailed: true,
            backend: "persona_agy",
            targetModel,
            availableModels: agyProbe.models.map((m) => m.id),
          },
        };
      }
    }
  }

  return validated;
}

export function recordConfigAudit(
  deps: SelfConfigDeps,
  auditContext: SelfConfigAuditContext | undefined,
  params: {
    tier: 0 | 1 | 2;
    action: SelfConfigAction;
    summary: string;
    diff: unknown;
    backupPath?: string | null;
    status?: "applied" | "rejected" | "failed";
  },
): void {
  if (typeof deps.repo?.insertConfigAuditLog !== "function") return;
  const canonicalUserId =
    auditContext?.canonicalUserId?.trim() ||
    deps.getHatoConfig().owner.canonical_user_id ||
    "owner";
  deps.repo.insertConfigAuditLog({
    canonicalUserId,
    actor: auditContext?.actor?.trim() || "owner",
    channel: auditContext?.channel?.trim() || "system",
    ticketId: auditContext?.ticketId ?? null,
    tier: params.tier,
    action: params.action,
    summary: params.summary,
    diffJson: JSON.stringify(params.diff),
    backupPath: params.backupPath ?? null,
    status: params.status ?? "applied",
  });
}

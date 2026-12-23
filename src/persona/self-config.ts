import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertAgyPersonaCompliance,
  isWorkerBackendEnabled,
  listEnabledWorkerBackends,
  loadHatoConfig,
  resolveEffectiveDefaultBackend,
  resolvePersonaLoopConfig,
  resolvePromptDisabled,
  resolvePromptOrder,
  resolveWorkerExecutionMode,
  resolveWorkerExternalCliConfig,
  resolveWorkerVmWorkdir,
  validateHatoConfigObject,
  type HatoConfig,
} from "../config/app.js";
import { resolveEffectiveSlotViews } from "../config/effective-slots.js";
import { ConfigMutationService } from "../config/mutation.js";
import {
  updateModelSlotInFile,
  updateModelSlotThinkingInFile,
  writeHatoConfig,
} from "../config/store.js";
import { logInfo } from "../utils/logger.js";
import {
  deletePromptBlock,
  loadLayeredPrompts,
  syncPromptConfigAfterDeleteBlock,
  syncPromptConfigAfterUpsertBlock,
  upsertPromptBlock,
  writeFileWithBackup,
} from "./prompts.js";
import {
  ALLOWED_SELF_CONFIG_PATHS,
  TIER1_SELF_CONFIG_PATHS,
  TIER2_SELF_CONFIG_PATHS,
  buildSanitizedTunableSnapshot,
  deepMergeAllowedConfig,
  type SelfConfigAuditContext,
  type SelfConfigDeps,
  type SelfConfigInput,
  type SelfConfigOutput,
} from "./self-config-policy.js";
import { recordConfigAudit, validateSelfConfigInput } from "./self-config-validation.js";

export {
  ALLOWED_SELF_CONFIG_PATHS,
  SILENT_SELF_CONFIG_ACTIONS,
  TIER1_SELF_CONFIG_PATHS,
  TIER2_SELF_CONFIG_PATHS,
  buildConfigPatchDiff,
  classifySelfConfigTier,
  isHardDeniedSelfConfigPath,
  isSilentSelfConfigAction,
  type SelfConfigAction,
  type SelfConfigAuditContext,
  type SelfConfigDeps,
  type SelfConfigDiffEntry,
  type SelfConfigInput,
  type SelfConfigOutput,
  type SelfConfigTier,
} from "./self-config-policy.js";

export {
  preflightSelfConfigInput,
  validateSelfConfigInput,
  type SelfConfigValidationResult,
} from "./self-config-validation.js";

/**
 * Execute a schema-validated, allowlist-guarded self-configuration inspection or edit.
 */
export async function runSelfConfigAction(
  deps: SelfConfigDeps,
  input: SelfConfigInput,
  auditContext?: SelfConfigAuditContext,
): Promise<SelfConfigOutput> {
  const cfg = deps.getHatoConfig();
  const registry = deps.getModelRegistry();

  if (input.action === "inspect") {
    const prompts = loadLayeredPrompts(
      cfg.paths.prompts_dir,
      resolvePromptOrder(cfg),
      resolvePromptDisabled(cfg),
    );
    const loopCfg = resolvePersonaLoopConfig(cfg);
    const snapshot = {
      tunable_hato_config: buildSanitizedTunableSnapshot(cfg),
      persona_runtime: {
        loop: loopCfg.loop,
        agy: {
          model: loopCfg.agy.model,
          effort: loopCfg.agy.effort ?? null,
        },
      },
      worker_runtime: {
        default_backend: cfg.worker.default_backend,
        effective_default_backend: resolveEffectiveDefaultBackend(cfg),
        routing_mode: cfg.worker.routing_mode ?? "smart",
        execution_mode: resolveWorkerExecutionMode(cfg),
        vm_workdir: resolveWorkerVmWorkdir(cfg),
        enabled_backends: listEnabledWorkerBackends(cfg),
        external_cli: {
          timeout_ms: resolveWorkerExternalCliConfig(cfg).timeoutMs,
          idle_timeout_ms: resolveWorkerExternalCliConfig(cfg).idleTimeoutMs,
          "codex-cli": {
            enabled: isWorkerBackendEnabled(cfg, "codex-cli"),
            command: cfg.worker.external_cli.codex_cli?.command ?? "codex-acp",
            effort: cfg.worker.external_cli.codex_cli?.effort ?? null,
            model: cfg.worker.external_cli.codex_cli?.model ?? null,
          },
          "antigravity-cli": {
            enabled: isWorkerBackendEnabled(cfg, "antigravity-cli"),
            command: cfg.worker.external_cli.antigravity_cli?.command ?? "agy",
            effort: cfg.worker.external_cli.antigravity_cli?.effort ?? null,
            model: cfg.worker.external_cli.antigravity_cli?.model ?? null,
          },
          "opencode-v2": {
            enabled: isWorkerBackendEnabled(cfg, "opencode-v2"),
            command: cfg.worker.external_cli.opencode_v2?.command ?? "opencode",
            effort: cfg.worker.external_cli.opencode_v2?.effort ?? null,
            model: cfg.worker.external_cli.opencode_v2?.model ?? null,
          },
          "external-pi": {
            enabled: isWorkerBackendEnabled(cfg, "external-pi"),
            command: cfg.worker.external_cli.external_pi?.command ?? "pi-acp",
            effort: cfg.worker.external_cli.external_pi?.effort ?? null,
            model: cfg.worker.external_cli.external_pi?.model ?? null,
          },
          "claude-code": {
            enabled: isWorkerBackendEnabled(cfg, "claude-code"),
            command: cfg.worker.external_cli.claude_code?.command ?? "claude-agent-acp",
            effort: cfg.worker.external_cli.claude_code?.effort ?? null,
            model: cfg.worker.external_cli.claude_code?.model ?? null,
          },
        },
      },
      tier1_config_paths: [...TIER1_SELF_CONFIG_PATHS].sort(),
      tier2_config_paths: [...TIER2_SELF_CONFIG_PATHS].sort(),
      editable_config_paths: [...ALLOWED_SELF_CONFIG_PATHS].sort(),
      model_slots: resolveEffectiveSlotViews(cfg, registry).map((s) => ({
        slot: s.slot,
        target: s.target,
        api: s.api,
        reasoning: s.reasoning,
        thinking_level: s.thinkingLevel,
        managed_by: s.managedBy,
      })),
      available_models: registry.listTargets(),
      prompts: {
        mode: prompts.mode,
        order: prompts.order,
        disabled: prompts.disabled,
        blocks: prompts.blocks.map((b) => ({ name: b.name, chars: b.content.length, content: b.content })),
        system_chars: prompts.systemText.length,
        soul_path: prompts.soulPath,
        soul: prompts.soulText,
      },
      relationship_facts: deps.repo.listRelationshipFacts(),
    };

    return {
      ok: true,
      summary: JSON.stringify(snapshot, null, 2),
      details: snapshot,
    };
  }

  const validation = validateSelfConfigInput(deps, input);
  if (!validation.ok) {
    return {
      ok: false,
      summary: validation.summary,
      details: validation.details,
    };
  }

  const finishMutated = (params: {
    tier: 0 | 1 | 2;
    summary: string;
    diff: unknown;
    backupPath?: string | null;
    details: Record<string, unknown>;
  }): SelfConfigOutput => {
    recordConfigAudit(deps, auditContext, {
      tier: params.tier,
      action: input.action,
      summary: params.summary,
      diff: params.diff,
      backupPath: params.backupPath,
    });
    return {
      ok: true,
      summary: params.summary,
      details: params.details,
    };
  };

  if (input.action === "patch_hato") {
    const mutation =
      deps.configMutation ??
      new ConfigMutationService({
        hatoConfigPath: deps.hatoConfigPath,
        getFallbackConfig: () => cfg,
        onReload: deps.onReloadRuntime,
      });
    const writeRes = await mutation.patchHatoConfigAndReload(
      (baseCfg) => {
        const merged = deepMergeAllowedConfig(baseCfg, input.config_patch!) as HatoConfig;
        assertAgyPersonaCompliance(merged);
        return merged;
      },
      { backup: true },
    );

    const diff = validation.diff ?? [];
    const updatedPaths = diff.map((d) => d.path);
    logInfo("SELF_CONFIG", `patched hato.toml [Tier ${validation.tier}] (${updatedPaths.join(", ")}) -> ${writeRes.path}`);
    return finishMutated({
      tier: validation.tier,
      summary: `已更新并热重载配置项 [Tier ${validation.tier}]: ${updatedPaths.join(", ")}（原配置已备份）。`,
      diff,
      backupPath: writeRes.backupPath ?? null,
      details: {
        ok: true,
        tier: validation.tier,
        updatedPaths,
        diff,
        backupPath: writeRes.backupPath,
      },
    });
  }

  if (input.action === "set_model_slot") {
    const slot = input.slot!.trim();
    const target = input.target!.trim();
    const updatedRes = deps.configMutation
      ? await deps.configMutation.setModelSlotAndReload(slot, target, { backup: true })
      : (() => {
          const out = updateModelSlotInFile(registry, slot, target, { backup: true });
          return out;
        })();
    if (!deps.configMutation) {
      await deps.onReloadRuntime();
    }
    const updated = updatedRes.resolved;
    const summary = `已热切换槽位 ${updated.slot} -> ${updated.target} (${String(updated.model.api)})。`;
    logInfo("SELF_CONFIG", `switched model slot ${updated.slot} -> ${updated.target}`);
    return finishMutated({
      tier: 1,
      summary,
      diff: [{ path: `slots.${updated.slot}`, after: updated.target }],
      backupPath: updatedRes.backupPath ?? null,
      details: { ok: true, slot: updated.slot, target: updated.target, backupPath: updatedRes.backupPath },
    });
  }

  if (input.action === "set_thinking_level") {
    const slot = input.slot?.trim() || "persona";
    const level = input.thinking_level!.trim();
    const nextLevel = level === "auto" ? null : level;
    const updatedRes = deps.configMutation
      ? await deps.configMutation.setModelSlotThinkingAndReload(slot, nextLevel, { backup: true })
      : updateModelSlotThinkingInFile(registry, slot, nextLevel, { backup: true });
    if (!deps.configMutation) {
      await deps.onReloadRuntime();
    }
    const updated = updatedRes.result;
    deps.onThinkingUpdated?.(updated.slot, updated.effective);
    const summary = `已设置槽位 ${updated.slot} 思考强度为 ${updated.effective}（请求=${updated.requested ?? "auto"}）。`;
    logInfo("SELF_CONFIG", `set thinking level ${updated.slot} -> ${updated.effective} (requested=${updated.requested ?? "auto"})`);
    return finishMutated({
      tier: 1,
      summary,
      diff: [{ path: `slot_thinking.${updated.slot}`, after: updated.effective, requested: updated.requested ?? "auto" }],
      backupPath: updatedRes.backupPath ?? null,
      details: { ok: true, ...updated, backupPath: updatedRes.backupPath },
    });
  }

  const runWithPromptLock = <T>(task: () => Promise<T>): Promise<T> =>
    deps.configMutation ? deps.configMutation.runExclusive(task) : task();

  if (input.action === "edit_soul") {
    return runWithPromptLock(async () => {
      const activeCfg = deps.getHatoConfig();
      const layered = loadLayeredPrompts(
        activeCfg.paths.prompts_dir,
        resolvePromptOrder(activeCfg),
        resolvePromptDisabled(activeCfg),
      );
      const targetPath = resolve(activeCfg.paths.prompts_dir, "soul.md");
      const nextContent =
        typeof input.content === "string" && input.content.trim().length > 0
          ? input.content.endsWith("\n")
            ? input.content
            : `${input.content}\n`
          : (() => {
              const note = input.append_note!.trim();
              const base = layered.soulText.trim();
              return base ? `${base}\n- ${note}\n` : `- ${note}\n`;
            })();

      const writeRes = writeFileWithBackup(targetPath, nextContent);
      await deps.onReloadRuntime();
      const summary = `已更新人设 soul.md（${nextContent.length} 字符，原文件已备份）并立即生效。`;
      logInfo("SELF_CONFIG", `updated soul.md (${nextContent.length} chars)`);
      return finishMutated({
        tier: 1,
        summary,
        diff: [{ path: "prompts.soul", beforeChars: layered.soulText.length, afterChars: nextContent.length }],
        backupPath: writeRes.backupPath ?? null,
        details: { ok: true, path: writeRes.path, backupPath: writeRes.backupPath },
      });
    });
  }

  const persistSyncedPromptsConfig = (
    activeCfg: HatoConfig,
    nextPrompts: { order: string[]; disabled: string[] },
  ): void => {
    const absConfigPath = resolve(deps.hatoConfigPath);
    const base = existsSync(absConfigPath) ? loadHatoConfig(deps.hatoConfigPath) : activeCfg;
    const cleanedOrder = nextPrompts.order.map((s) => s.trim()).filter(Boolean);
    const cleanedDisabled = nextPrompts.disabled.map((s) => s.trim()).filter(Boolean);
    const nextConfig: HatoConfig = {
      ...base,
      prompts: {
        order: cleanedOrder,
        ...(cleanedDisabled.length > 0 ? { disabled: cleanedDisabled } : {}),
      },
    };
    const validated = validateHatoConfigObject(nextConfig, deps.hatoConfigPath);
    writeHatoConfig(deps.hatoConfigPath, validated, { backup: true });
  };

  if (input.action === "upsert_prompt_block") {
    const blockName = input.block_name!.trim();
    const content = input.content!.trim();
    return runWithPromptLock(async () => {
      const activeCfg = deps.getHatoConfig();
      const res = upsertPromptBlock(activeCfg.paths.prompts_dir, blockName, content);
      const synced = syncPromptConfigAfterUpsertBlock({
        order: resolvePromptOrder(activeCfg),
        disabled: resolvePromptDisabled(activeCfg),
        blockFilename: res.name,
      });
      if (synced.changed) {
        persistSyncedPromptsConfig(activeCfg, {
          order: synced.order,
          disabled: synced.disabled,
        });
      }
      await deps.onReloadRuntime();
      const summary = synced.changed
        ? `已写入提示词块 blocks/${res.name}、同步 prompts.order 并立即生效。`
        : `已写入提示词块 blocks/${res.name} 并立即生效。`;
      logInfo("SELF_CONFIG", `upserted prompt block blocks/${res.name} (${content.length} chars)`);
      return finishMutated({
        tier: 1,
        summary,
        diff: [
          { path: `prompts.blocks.${res.name}`, chars: content.length },
          ...(synced.changed ? [{ path: "prompts.order", after: synced.order }] : []),
        ],
        backupPath: res.backupPath ?? null,
        details: { ok: true, ...res, orderUpdated: synced.changed },
      });
    });
  }

  if (input.action === "delete_prompt_block") {
    const blockName = input.block_name!.trim();
    return runWithPromptLock(async () => {
      const activeCfg = deps.getHatoConfig();
      const res = deletePromptBlock(activeCfg.paths.prompts_dir, blockName);
      if (!res.deleted) {
        return {
          ok: false,
          summary: `提示词块 blocks/${res.name} 不存在。`,
          details: { ok: false, ...res },
        };
      }
      const synced = syncPromptConfigAfterDeleteBlock({
        order: resolvePromptOrder(activeCfg),
        disabled: resolvePromptDisabled(activeCfg),
        blockFilename: res.name,
      });
      if (synced.changed) {
        persistSyncedPromptsConfig(activeCfg, {
          order: synced.order,
          disabled: synced.disabled,
        });
      }
      await deps.onReloadRuntime();
      const summary = synced.changed
        ? `已删除提示词块 blocks/${res.name}（原文件已备份为 .bak）、同步清理 prompts.order/disabled 并热重载。`
        : `已删除提示词块 blocks/${res.name}（原文件已备份为 .bak）并热重载。`;
      logInfo("SELF_CONFIG", `deleted prompt block blocks/${res.name}`);
      return finishMutated({
        tier: 1,
        summary,
        diff: [
          { path: `prompts.blocks.${res.name}`, deleted: true },
          ...(synced.changed
            ? [{ path: "prompts.order", after: synced.order, disabled: synced.disabled }]
            : []),
        ],
        backupPath: res.backupPath ?? null,
        details: { ok: true, ...res, orderUpdated: synced.changed },
      });
    });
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
    deps.repo.upsertRelationshipFact(key, value);
    await deps.onReloadRuntime();
    logInfo("SELF_CONFIG", `upserted relationship fact "${key}"`);
    return {
      ok: true,
      summary: `已写入固定关系约定 "${key}: ${value}" 并热重载。`,
      details: { ok: true, key, value },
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
    const deleted = deps.repo.deleteRelationshipFact(key);
    if (!deleted) {
      return {
        ok: false,
        summary: `未找到固定关系约定 "${key}"。`,
        details: { ok: false, key },
      };
    }
    await deps.onReloadRuntime();
    logInfo("SELF_CONFIG", `deleted relationship fact "${key}"`);
    return {
      ok: true,
      summary: `已移除固定关系约定 "${key}" 并热重载。`,
      details: { ok: true, key },
    };
  }

  return {
    ok: false,
    summary: `未知 self_config 动作: ${String(input.action)}`,
    details: { ok: false },
  };
}

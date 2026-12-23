import { api } from "@/api";
import {
  buildTestDetailState,
  type TestDetailState,
} from "@/lib/models-config-helpers";
import { isTestOutcomeEmptyWarning, type ModelTestOutcome } from "./ModelDetailPanel";
import type { ModelsToastFn } from "./panelTypes";
import { parseHeadersJson, type UiProviderConfig } from "./types";

export interface RunModelTestParams {
  providers: UiProviderConfig[];
  providerUid: string;
  modelUid: string;
  pendingSecrets: Record<string, string>;
  onToast: ModelsToastFn;
  setTestingModelIds: (updater: (prev: Set<string>) => Set<string>) => void;
  setTestOutcomes: (
    updater: (prev: Record<string, ModelTestOutcome>) => Record<string, ModelTestOutcome>,
  ) => void;
  setCopiedDetail: (value: boolean) => void;
  setTestDetailModal: (value: TestDetailState | null) => void;
}

export async function runModelTest({
  providers,
  providerUid,
  modelUid,
  pendingSecrets,
  onToast,
  setTestingModelIds,
  setTestOutcomes,
  setCopiedDetail,
  setTestDetailModal,
}: RunModelTestParams): Promise<void> {
  const prov = providers.find((p) => p.uid === providerUid);
  const model = prov?.models.find((m) => m.uid === modelUid);
  if (!prov || !model) return;

  const slug = prov.name.trim();
  const modelId = model.id.trim();
  if (!slug || !prov.baseUrl.trim() || !modelId) {
    onToast({
      title: "无法发起模型测试",
      description: "请先完善供应商名称、Base URL 与模型 ID",
      status: "error",
    });
    return;
  }

  const provHeadersRes = parseHeadersJson(prov.customHeaders, `供应商 "${slug}" 请求头`);
  if (!provHeadersRes.ok) {
    onToast({ title: "无法发起模型测试", description: provHeadersRes.error, status: "error" });
    return;
  }

  const modHeadersRes = parseHeadersJson(
    model.advanced.customHeaders,
    `模型 "${slug}/${modelId}" 自定义请求头`,
  );
  if (!modHeadersRes.ok) {
    onToast({ title: "无法发起模型测试", description: modHeadersRes.error, status: "error" });
    return;
  }

  setTestingModelIds((prev) => new Set(prev).add(modelUid));
  try {
    const res = await api.testModel({
      providerSlug: slug,
      api: prov.protocol,
      baseUrl: prov.baseUrl.trim(),
      apiKeyEnv: prov.apiKeyEnv.trim() || undefined,
      apiKeyOverride: prov.apiKeyEnv.trim() ? pendingSecrets[prov.apiKeyEnv.trim()] : undefined,
      providerHeaders: provHeadersRes.headers,
      providerCompat: prov.preserved?.compat,
      model: {
        id: modelId,
        name: model.displayName.trim() || modelId,
        api:
          model.advanced.apiOverride && model.advanced.apiOverride !== "__inherit__"
            ? model.advanced.apiOverride
            : undefined,
        base_url: model.advanced.baseUrlOverride.trim() || undefined,
        headers: modHeadersRes.headers,
        reasoning: model.supportsThinking,
        input: model.supportsVision ? ["text", "image"] : ["text"],
        compat: model.preserved?.compat,
      },
    });

    const outcome = res.result;
    const nextOutcome: ModelTestOutcome = {
      ok: outcome.ok,
      latencyMs: outcome.latencyMs,
      replyPreview: outcome.replyPreview,
      error: outcome.error,
      testedAt: Date.now(),
    };
    const emptyWarn = isTestOutcomeEmptyWarning(nextOutcome);
    const detailPayload = buildTestDetailState(prov, model, {
      ...nextOutcome,
      target: outcome.target,
    });
    setTestOutcomes((prev) => ({
      ...prev,
      [modelUid]: nextOutcome,
    }));

    if (outcome.ok && !emptyWarn) {
      onToast({
        title: `测试成功 · ${outcome.target}`,
        description: `问好回复: "${outcome.replyPreview}" · 耗时 ${outcome.latencyMs}ms`,
        status: "success",
        duration: 6000,
        action: {
          label: "详情",
          onClick: () => {
            setCopiedDetail(false);
            setTestDetailModal(detailPayload);
          },
        },
      });
    } else if (outcome.ok && emptyWarn) {
      onToast({
        title: `测试返回空响应 · ${outcome.target}`,
        description: `上游连接正常但未返回文本内容 · 耗时 ${outcome.latencyMs}ms`,
        status: "info",
        duration: 7000,
        action: {
          label: "详情",
          onClick: () => {
            setCopiedDetail(false);
            setTestDetailModal(detailPayload);
          },
        },
      });
    } else {
      onToast({
        title: `测试失败 · ${outcome.target}`,
        description: outcome.error || "未知错误",
        status: "error",
        duration: 8000,
        action: {
          label: "详情",
          onClick: () => {
            setCopiedDetail(false);
            setTestDetailModal(detailPayload);
          },
        },
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const detailPayload = buildTestDetailState(prov, model, {
      ok: false,
      latencyMs: 0,
      error: msg,
    });
    setTestOutcomes((prev) => ({
      ...prev,
      [modelUid]: {
        ok: false,
        latencyMs: 0,
        error: msg,
        testedAt: Date.now(),
      },
    }));
    onToast({
      title: `测试失败 · ${slug}/${modelId}`,
      description: msg,
      status: "error",
      duration: 8000,
      action: {
        label: "详情",
        onClick: () => {
          setCopiedDetail(false);
          setTestDetailModal(detailPayload);
        },
      },
    });
  } finally {
    setTestingModelIds((prev) => {
      const next = new Set(prev);
      next.delete(modelUid);
      return next;
    });
  }
}

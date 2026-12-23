import type { Dispatch, SetStateAction } from "react";
import {
  Wrench,
  X,
} from "lucide-react";
import {
  ApiBadge,
  SlotBadge,
} from "@/components/console/ConsolePrimitives";
import {
  MarkdownContent,
} from "@/components/console/MarkdownContent";
import type { TraceStepRecord, TurnTraceRecord } from "@/api";
import {
  type InspectorTab,
  type LedgerKind,
  type LedgerEvent,
  tryParseCuratorJson,
  safeStringify,
  formatDateTime,
  getKindBadge,
  type ParsedRecalledMemory,
} from "./helpers";

interface TrajectoryInspectorProps {
  setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  slot: string;
  setInspectorTab: Dispatch<SetStateAction<InspectorTab>>;
  activeStep: TraceStepRecord | null;
  assistantOutputBlocks: Array<Extract<TraceStepRecord, { kind: "assistant" }>>;
  inspectorTab: InspectorTab;
  inspectorTabList: Array<[InspectorTab, string]>;
  selectedEvent: LedgerEvent | null;
  selectedRecalled: string[];
  selectedRecalledEntries: ParsedRecalledMemory[];
  selectedSteps: TraceStepRecord[];
  selectedTools: string[];
  selectedTurnNumber: number;
  selectedTrace: TurnTraceRecord;
}

export function TrajectoryInspector({ setInspectorOpen, slot, setInspectorTab, activeStep, assistantOutputBlocks, inspectorTab, inspectorTabList, selectedEvent, selectedRecalled, selectedRecalledEntries, selectedSteps, selectedTools, selectedTurnNumber, selectedTrace }: TrajectoryInspectorProps) {
  return (
    <aside className="flex h-[52%] min-h-0 min-w-0 w-full shrink-0 flex-col overflow-hidden border-t border-border bg-background md:h-auto md:w-[340px] md:border-t-0 md:border-l lg:w-[400px] xl:w-[440px]">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          {(() => {
            const headerKind: LedgerKind =
              selectedEvent?.kind ??
              (activeStep?.kind === "tool" ? "tool" : "assistant");
            const badge = getKindBadge(headerKind, selectedTrace.slot);
            return (
              <span
                className={`inline-flex h-4 items-center rounded border px-1.5 text-[10px] font-medium leading-none ${badge.cls}`}
              >
                {badge.text}
              </span>
            );
          })()}
          <span className="truncate text-xs font-medium text-foreground">
            第 {selectedTurnNumber} 轮
            {selectedEvent?.kind === "input"
              ? " · 触发输入与上下文"
              : selectedEvent?.kind === "recall"
                ? " · 记忆召回"
                : activeStep
                  ? ` · 第 ${activeStep.step} 步`
                  : ""}
            {activeStep?.kind === "tool" && selectedEvent?.kind !== "input"
              ? ` · ${activeStep.name}`
              : ""}
          </span>
          <SlotBadge slot={selectedTrace.slot} className="h-4 px-1 text-[10px]" />
        </div>
        <button
          type="button"
          aria-label="关闭检查器"
          onClick={() => setInspectorOpen(false)}
          className="grid size-6 place-items-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-3 overflow-x-auto border-b border-border px-3">
        {inspectorTabList.map(([tabId, label]) => (
          <button
            key={tabId}
            type="button"
            onClick={() => setInspectorTab(tabId)}
            className={`-mb-px shrink-0 border-b-2 py-1.5 text-[11px] transition-colors ${
              inspectorTab === tabId
                ? "border-primary font-medium text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-3.5 text-xs">
        {inspectorTab === "overview" && selectedEvent?.kind === "input" && (
          <div className="flex flex-col gap-3.5 divide-y divide-border/60">
            <div className="grid grid-cols-[64px_1fr] gap-y-1.5 pb-3 text-[11px]">
              <span className="text-muted-foreground">来源</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <SlotBadge slot={selectedTrace.slot} className="h-4 px-1 text-[10px]" />
                <span className="font-mono font-medium text-foreground">
                  {selectedTrace.provider}/{selectedTrace.modelId}
                </span>
              </div>
              <span className="text-muted-foreground">时间</span>
              <span className="font-mono text-foreground">
                {formatDateTime(selectedTrace.createdAt)}
              </span>
            </div>

            <div className="flex flex-col gap-1.5 pt-3">
              <span className="text-[11px] font-medium text-muted-foreground">触发输入 / 任务摘要</span>
              <div className="whitespace-pre-wrap break-words border-l-2 border-border pl-3 py-0.5 text-xs text-foreground">
                {selectedTrace.userPreview || "（无文本输入）"}
              </div>
            </div>

            <div className="flex flex-col gap-1.5 pt-3">
              <span className="text-[11px] font-medium text-muted-foreground">
                输入上下文 / 待处理日志
              </span>
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
                {selectedTrace.timeCardText || "（本次未记录输入上下文）"}
              </pre>
              {selectedTrace.slot === "curator" &&
              /^curator_messages:\s*\d+$/.test(selectedTrace.timeCardText.trim()) ? (
                <p className="text-[11px] text-muted-foreground">
                  旧版提炼记录（仅保存了日志条数）。
                </p>
              ) : null}
            </div>
          </div>
        )}

        {inspectorTab === "overview" &&
          selectedEvent?.kind !== "input" &&
          activeStep?.kind === "tool" && (
          <div className="flex flex-col gap-3.5 divide-y divide-border/60">
            <div className="grid grid-cols-[64px_1fr] gap-y-1.5 pb-3 text-[11px]">
              <span className="text-muted-foreground">工具名</span>
              <span className="font-mono font-medium text-foreground">{activeStep.name}</span>
              <span className="text-muted-foreground">状态</span>
              <span className={activeStep.isError ? "text-destructive" : "text-foreground"}>
                {activeStep.isError ? "执行异常" : "已完成"}
              </span>
              <span className="text-muted-foreground">归属槽位</span>
              <div className="flex items-center gap-1.5">
                <SlotBadge slot={selectedTrace.slot} className="h-4 px-1 text-[10px]" />
                <span className="font-mono text-[11px]">{selectedTrace.provider}/{selectedTrace.modelId}</span>
              </div>
            </div>

            <div className="flex flex-col gap-1.5 pt-3">
              <span className="text-[11px] font-medium text-muted-foreground">参数</span>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
                {safeStringify(activeStep.args, true) || "{}"}
              </pre>
            </div>

            <div className="flex flex-col gap-1.5 pt-3">
              <span className="text-[11px] font-medium text-muted-foreground">结果</span>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
                {activeStep.output || "（无文本返回）"}
              </pre>
            </div>
          </div>
        )}

        {inspectorTab === "overview" && selectedEvent?.kind === "recall" && (
          <div className="flex flex-col gap-3.5 divide-y divide-border/60">
            <div className="grid grid-cols-[64px_1fr] gap-y-1.5 pb-3 text-[11px]">
              <span className="text-muted-foreground">来源</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <SlotBadge slot={selectedTrace.slot} className="h-4 px-1 text-[10px]" />
                <span className="font-mono font-medium text-foreground">
                  {selectedTrace.provider}/{selectedTrace.modelId}
                </span>
              </div>
              <span className="text-muted-foreground">时间</span>
              <span className="font-mono text-foreground">
                {formatDateTime(selectedTrace.createdAt)}
              </span>
            </div>

            <div className="flex flex-col gap-1.5 pt-3">
              <span className="text-[11px] font-medium text-muted-foreground">触发检索输入</span>
              <div className="whitespace-pre-wrap break-words border-l-2 border-border pl-3 py-0.5 text-xs text-foreground">
                {selectedTrace.userPreview || "（无文本输入）"}
              </div>
            </div>

            <div className="flex flex-col gap-2 pt-3">
              <span className="text-[11px] font-medium text-muted-foreground">
                本次召回记忆 ({Math.max(selectedRecalled.length, selectedRecalledEntries.length)} 条)
              </span>
              {selectedRecalledEntries.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {selectedRecalledEntries.map((entry, idx) => (
                    <div
                      key={`${entry.key}-${idx}`}
                      className="rounded-lg border border-emerald-500/20 bg-emerald-500/[0.05] p-2.5"
                    >
                      <div className="mb-1 flex flex-wrap items-center gap-1.5">
                        <span className="rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300">
                          {entry.key}
                        </span>
                        {entry.date ? (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {entry.date}
                          </span>
                        ) : null}
                      </div>
                      <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                        {entry.content || "（空内容）"}
                      </p>
                    </div>
                  ))}
                </div>
              ) : selectedRecalled.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap gap-1.5">
                    {selectedRecalled.map((rid) => (
                      <span
                        key={rid}
                        className="rounded border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300"
                      >
                        {rid}
                      </span>
                    ))}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    （历史轮次仅记录了记忆 ID，新对话轮次将展示完整召回内容）
                  </p>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">（本次未召回记忆条目）</p>
              )}
            </div>
          </div>
        )}

        {inspectorTab === "overview" &&
          selectedEvent?.kind !== "input" &&
          selectedEvent?.kind !== "recall" &&
          activeStep?.kind !== "tool" && (
          <div className="flex flex-col gap-3.5 divide-y divide-border/60">
            <div className="grid grid-cols-[64px_1fr] gap-y-1.5 pb-3 text-[11px]">
              <span className="text-muted-foreground">来源</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <SlotBadge slot={selectedTrace.slot} className="h-4 px-1 text-[10px]" />
                <span className="font-mono font-medium text-foreground">
                  {selectedTrace.provider}/{selectedTrace.modelId}
                </span>
                <ApiBadge api={selectedTrace.api} className="h-4 px-1 text-[10px]" />
              </div>
              <span className="text-muted-foreground">状态</span>
              <span className="text-foreground">
                {activeStep?.kind === "assistant" &&
                (activeStep.stopReason === "error" || Boolean(activeStep.errorMessage)) ? (
                  <span className="font-medium text-rose-600 dark:text-rose-400">失败</span>
                ) : activeStep?.kind === "assistant" && activeStep.stopReason === "toolUse" ? (
                  "工具调用中"
                ) : (
                  "已完成"
                )}
              </span>
              <span className="text-muted-foreground">Token</span>
              <span className="font-mono tabular-nums text-foreground">
                输入 {(selectedTrace.inputTokens + selectedTrace.cacheReadTokens + selectedTrace.cacheWriteTokens).toLocaleString()} · 输出 {selectedTrace.outputTokens.toLocaleString()}
              </span>
            </div>

            {/* Actual LLM Output Preview */}
            <div className="flex flex-col gap-2.5 pt-3">
              <button
                type="button"
                onClick={() => setInspectorTab("preview")}
                className="flex items-center gap-1 text-left text-[11px] font-medium text-muted-foreground hover:text-foreground"
              >
                预览 &gt;
              </button>

              {assistantOutputBlocks.length > 0 ? (
                <div className="flex flex-col gap-3">
                  {assistantOutputBlocks.map((block) => (
                    <div key={block.step} className="flex flex-col gap-2">
                      {block.thinking && (
                        <details className="border-l-2 border-border pl-2.5 py-0.5">
                          <summary className="cursor-pointer select-none text-[11px] text-muted-foreground hover:text-foreground">
                            思考过程（第 {block.step} 步）
                          </summary>
                          <pre className="mt-1.5 whitespace-pre-wrap break-words font-sans text-[11px] leading-relaxed text-muted-foreground">
                            {block.thinking}
                          </pre>
                        </details>
                      )}
                      {(block.stopReason === "error" || block.errorMessage) && (
                        <pre className="overflow-auto whitespace-pre-wrap break-words rounded-md border border-rose-500/35 bg-rose-500/10 p-2.5 font-mono text-[11px] leading-relaxed text-rose-700 dark:text-rose-300">
                          {block.errorMessage || "请求失败"}
                        </pre>
                      )}
                      {block.text ? (() => {
                        const curatorParsed =
                          selectedTrace.slot === "curator"
                            ? tryParseCuratorJson(block.text)
                            : null;
                        if (curatorParsed) {
                          const totalItems =
                            curatorParsed.persona.length + curatorParsed.tech.length;
                          return (
                            <div className="flex flex-col gap-2.5 text-xs">
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="font-medium text-foreground">
                                  {totalItems === 0
                                    ? "本次未提炼出长期记忆（均跳过）"
                                    : `共提炼 ${totalItems} 条记忆`}
                                </span>
                                <span className="font-mono text-muted-foreground">
                                  persona: {curatorParsed.persona.length} · tech:{" "}
                                  {curatorParsed.tech.length}
                                </span>
                              </div>
                              {curatorParsed.persona.length > 0 && (
                                <div className="space-y-1.5 border-t border-border/50 pt-2">
                                  <div className="text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                                    persona（个人/关系）
                                  </div>
                                  <div className="space-y-1.5">
                                    {curatorParsed.persona.map((it, i) => {
                                      const rec = it as Record<string, unknown>;
                                      const factText =
                                        (typeof rec.content === "string" && rec.content) ||
                                        (typeof rec.fact === "string" && rec.fact) ||
                                        safeStringify(it);
                                      const occurredAt =
                                        typeof rec.occurred_at === "string" ? rec.occurred_at : null;
                                      return (
                                        <div
                                          key={i}
                                          className="rounded-lg border border-border/50 bg-muted/25 px-2.5 py-2 text-[11px] leading-relaxed text-foreground"
                                        >
                                          <div>{factText}</div>
                                          {occurredAt ? (
                                            <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                                              {occurredAt}
                                            </div>
                                          ) : null}
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}
                              {curatorParsed.tech.length > 0 && (
                                <div className="space-y-1.5 border-t border-border/50 pt-2">
                                  <div className="text-[10px] font-medium text-sky-600 dark:text-sky-400">
                                    tech（技术/配置）
                                  </div>
                                  <div className="space-y-1.5">
                                    {curatorParsed.tech.map((it, i) => {
                                      const rec = it as Record<string, unknown>;
                                      const factText =
                                        (typeof rec.content === "string" && rec.content) ||
                                        (typeof rec.fact === "string" && rec.fact) ||
                                        safeStringify(it);
                                      const occurredAt =
                                        typeof rec.occurred_at === "string" ? rec.occurred_at : null;
                                      return (
                                        <div
                                          key={i}
                                          className="rounded-lg border border-border/50 bg-muted/25 px-2.5 py-2 text-[11px] leading-relaxed text-foreground"
                                        >
                                          <div>{factText}</div>
                                          {occurredAt ? (
                                            <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                                              {occurredAt}
                                            </div>
                                          ) : null}
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}
                              {selectedTrace.timeCardText && (
                                <details className="border-t border-border/50 pt-2">
                                  <summary className="cursor-pointer select-none text-[11px] text-muted-foreground hover:text-foreground">
                                    查看输入日志与上下文快照
                                  </summary>
                                  <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2 font-mono text-[11px] leading-relaxed text-foreground">
                                    {selectedTrace.timeCardText}
                                  </pre>
                                </details>
                              )}
                            </div>
                          );
                        }
                        return (
                          <MarkdownContent content={block.text} className="break-words text-xs leading-relaxed" />
                        );
                      })() : block.toolCalls.length > 0 ? (
                        <div className="border-l-2 border-dashed border-border pl-2.5 py-0.5 text-[11px] text-muted-foreground">
                          该步直接发起工具调用：{block.toolCalls.map((c) => c.name).join("、")}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="border-l-2 border-dashed border-border pl-2.5 py-1 text-[11px] text-muted-foreground">
                  暂无原始输出正文。
                </div>
              )}
            </div>

            {selectedTools.length > 0 && (
              <div className="flex flex-col gap-1.5 pt-3">
                <span className="text-[11px] font-medium text-muted-foreground">
                  本轮工具调用 ({selectedTools.length})
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {selectedTools.map((t, i) => (
                    <span
                      key={`${t}-${i}`}
                      className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-300"
                    >
                      <Wrench className="size-2.5" />
                      {t}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {inspectorTab === "preview" && activeStep?.kind === "tool" && (
          <pre className="overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
            {safeStringify(activeStep.args, true) || "{}"}
          </pre>
        )}

        {inspectorTab === "preview" && activeStep?.kind !== "tool" && (
          <div className="flex flex-col gap-3.5 divide-y divide-border/50">
            {assistantOutputBlocks.length === 0 ? (
              <span className="text-[11px] text-muted-foreground">（暂无模型输出正文）</span>
            ) : (
              assistantOutputBlocks.map((block) => (
                <div key={block.step} className="flex flex-col gap-2 pt-3 first:pt-0">
                  <div className="text-[11px] font-medium text-muted-foreground">
                    第 {block.step} 步输出
                  </div>
                  {block.thinking && (
                    <pre className="whitespace-pre-wrap break-words border-l-2 border-border pl-2.5 py-0.5 font-sans text-[11px] leading-relaxed text-muted-foreground">
                      {block.thinking}
                    </pre>
                  )}
                  {(block.stopReason === "error" || block.errorMessage) && (
                    <pre className="overflow-auto whitespace-pre-wrap break-words rounded-md border border-rose-500/35 bg-rose-500/10 p-2.5 font-mono text-[11px] leading-relaxed text-rose-700 dark:text-rose-300">
                      {block.errorMessage || "请求失败"}
                    </pre>
                  )}
                  <div className="break-words text-xs leading-relaxed text-foreground">
                    {block.text ? <MarkdownContent content={block.text} /> :
                      (block.toolCalls.length > 0
                        ? `（仅调用工具：${block.toolCalls.map((c) => c.name).join(", ")}）`
                        : block.stopReason === "error" || block.errorMessage
                          ? ""
                          : "（无输出正文）")}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {inspectorTab === "raw" && activeStep?.kind === "tool" && (
          <pre className="overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
            {activeStep.output || "（无输出内容）"}
          </pre>
        )}

        {inspectorTab === "raw" && activeStep?.kind !== "tool" && (
          <pre className="overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
            {safeStringify(
              activeStep?.kind === "assistant" ? activeStep : selectedSteps,
              true,
            ) || "[]"}
          </pre>
        )}

        {inspectorTab === "snapshot" && (
          <div className="flex flex-col gap-3 divide-y divide-border/60">
            <div>
              <span className="text-[11px] font-medium text-muted-foreground">触发输入 / 任务目标</span>
              <p className="mt-1.5 whitespace-pre-wrap break-words border-l-2 border-border pl-2.5 py-0.5 text-xs text-foreground">
                {selectedTrace.userPreview || "（无文本输入）"}
              </p>
            </div>
            {selectedRecalled.length > 0 && (
              <div className="pt-3">
                <span className="text-[11px] font-medium text-muted-foreground">召回记忆 ID</span>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {selectedRecalled.map((rid) => (
                    <span
                      key={rid}
                      className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300"
                    >
                      {rid}
                    </span>
                  ))}
                </div>
              </div>
            )}
            <div className="pt-3">
              <span className="text-[11px] font-medium text-muted-foreground">时间卡片 / 上下文快照</span>
              <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
                {selectedTrace.timeCardText || "（本次未记录快照内容）"}
              </pre>
            </div>
          </div>
        )}

        {inspectorTab === "timing" && (
          <div className="flex flex-col divide-y divide-border/60">
            {(
              [
                ["调用时间", formatDateTime(selectedTrace.createdAt)],
                ["总耗时", `${selectedTrace.latencyMs} ms`],
                [
                  "首字延迟 (TTFT)",
                  selectedTrace.ttftMs !== null ? `${selectedTrace.ttftMs} ms` : "未测量",
                ],
                [
                  "生成阶段耗时",
                  selectedTrace.ttftMs !== null
                    ? `${Math.max(0, selectedTrace.latencyMs - selectedTrace.ttftMs)} ms`
                    : "--",
                ],
                [
                  "解码速率 (TPS)",
                  selectedTrace.tps !== null
                    ? `${selectedTrace.tps.toFixed(2)} tok/s`
                    : "未测量",
                ],
                ["未命中输入 Token", selectedTrace.inputTokens.toLocaleString()],
                ["缓存命中读 (Cache Read)", selectedTrace.cacheReadTokens.toLocaleString()],
                ["缓存写入 (Cache Write)", selectedTrace.cacheWriteTokens.toLocaleString()],
                ["缓存命中率", `${(selectedTrace.cacheHitRate * 100).toFixed(1)}%`],
                ["输出 Token", selectedTrace.outputTokens.toLocaleString()],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="flex items-center justify-between py-2">
                <span className="text-[11px] text-muted-foreground">{k}</span>
                <span className="font-mono text-[11px] font-medium tabular-nums text-foreground">
                  {v}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}

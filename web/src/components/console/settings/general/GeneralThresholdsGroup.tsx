import type { Dispatch, SetStateAction } from "react";
import type { HatoConfig } from "@/api";
import { generalGroups } from "@/components/console/settings/general/groups";
import {
  NumericConsoleInput,
  SettingsCardGroup,
  SettingsRow,
} from "@/components/console/settings/Primitives";

interface GeneralThresholdsGroupProps {
  draft: HatoConfig;
  setDraft: Dispatch<SetStateAction<HatoConfig>>;
}

export function GeneralThresholdsGroup({
  draft,
  setDraft,
}: GeneralThresholdsGroupProps) {
  return (
    <SettingsCardGroup
      id="general-thresholds"
      title={generalGroups.thresholds}
      description="控制热区消息水位、时间分割标记、历史回看窗口及 Open Loops 触发策略"
    >
      <SettingsRow
        title="热区高水位 (hot_messages_high_watermark)"
        description="热区消息数达到该值时触发压缩（最低 4）"
      >
        <div className="w-full sm:w-32">
          <NumericConsoleInput
            size="sm"
            value={draft.context.hot_messages_high_watermark}
            fallback={40}
            min={4}
            onCommit={(v) =>
              setDraft((p) => ({
                ...p,
                context: { ...p.context, hot_messages_high_watermark: v },
              }))
            }
          />
        </div>
      </SettingsRow>
      <SettingsRow
        title="压缩后保留消息数 (hot_messages_keep_after_compact)"
        description="每次压缩后保留在热区的最近消息条数（最低 1）"
      >
        <div className="w-full sm:w-32">
          <NumericConsoleInput
            size="sm"
            value={draft.context.hot_messages_keep_after_compact}
            fallback={12}
            min={1}
            onCommit={(v) =>
              setDraft((p) => ({
                ...p,
                context: { ...p.context, hot_messages_keep_after_compact: v },
              }))
            }
          />
        </div>
      </SettingsRow>
      <SettingsRow
        title="触发压缩最小消息数 (min_messages_to_compact)"
        description="待压缩区间至少包含的消息条数（最低 2）"
      >
        <div className="w-full sm:w-32">
          <NumericConsoleInput
            size="sm"
            value={draft.context.min_messages_to_compact}
            fallback={8}
            min={2}
            onCommit={(v) =>
              setDraft((p) => ({
                ...p,
                context: { ...p.context, min_messages_to_compact: v },
              }))
            }
          />
        </div>
      </SettingsRow>
      <SettingsRow
        title="对话间隔标记阈值 (gap_marker_threshold_minutes)"
        description="两条消息间隔超过该分钟数时在上下文中插入时间间隔标记（最低 1）"
      >
        <div className="w-full sm:w-32">
          <NumericConsoleInput
            size="sm"
            value={draft.context.gap_marker_threshold_minutes}
            fallback={30}
            min={1}
            onCommit={(v) =>
              setDraft((p) => ({
                ...p,
                context: { ...p.context, gap_marker_threshold_minutes: v },
              }))
            }
          />
        </div>
      </SettingsRow>
      <SettingsRow
        title="历史回看限制 (lookback)"
        description="单次热区回看的最大步数、总消息数与小时跨度"
      >
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <span>步数</span>
            <NumericConsoleInput
              size="sm"
              className="w-20"
              value={draft.context.lookback.max_step_count}
              fallback={10}
              min={1}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  context: {
                    ...p.context,
                    lookback: { ...p.context.lookback, max_step_count: v },
                  },
                }))
              }
            />
          </div>
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <span>消息</span>
            <NumericConsoleInput
              size="sm"
              className="w-20"
              value={draft.context.lookback.max_total_messages}
              fallback={80}
              min={1}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  context: {
                    ...p.context,
                    lookback: { ...p.context.lookback, max_total_messages: v },
                  },
                }))
              }
            />
          </div>
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <span>小时</span>
            <NumericConsoleInput
              size="sm"
              className="w-20"
              value={draft.context.lookback.max_hours}
              fallback={24}
              min={1}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  context: {
                    ...p.context,
                    lookback: { ...p.context.lookback, max_hours: v },
                  },
                }))
              }
            />
          </div>
        </div>
      </SettingsRow>
      <SettingsRow
        title="Open Loops 延迟与连发上限"
        description="聊天结束后延迟多少分钟跟进（min 0），以及连续未回复时的最大追问次数（min 1）"
      >
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <span>延迟(分)</span>
            <NumericConsoleInput
              size="sm"
              className="w-24"
              value={draft.memory.open_loops.defer_after_chat_minutes}
              fallback={30}
              min={0}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  memory: {
                    ...p.memory,
                    open_loops: { ...p.memory.open_loops, defer_after_chat_minutes: v },
                  },
                }))
              }
            />
          </div>
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <span>上限</span>
            <NumericConsoleInput
              size="sm"
              className="w-20"
              value={draft.memory.open_loops.max_unanswered_streak}
              fallback={2}
              min={1}
              onCommit={(v) =>
                setDraft((p) => ({
                  ...p,
                  memory: {
                    ...p.memory,
                    open_loops: { ...p.memory.open_loops, max_unanswered_streak: v },
                  },
                }))
              }
            />
          </div>
        </div>
      </SettingsRow>
    </SettingsCardGroup>
  );
}

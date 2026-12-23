export interface TicketSummary {
  id: string;
  status: string;
  backend: string;
  briefTitle: string;
  originChannel: string;
  progressNote: string | null;
  workspaceDir?: string;
  confirmToken?: string;
  confirmPrompt?: string;
  createdAt: number;
  updatedAt: number;
  revision?: number;
}

export function mergeTicketSummary(
  current: TicketSummary | null,
  incoming: TicketSummary,
): TicketSummary {
  if (!current || current.id !== incoming.id) {
    return incoming;
  }
  if (typeof current.revision === "number" && typeof incoming.revision === "number") {
    if (incoming.revision < current.revision) {
      return current;
    }
    if (incoming.revision > current.revision) {
      return incoming;
    }
    return incoming.updatedAt >= current.updatedAt ? incoming : current;
  }
  if (incoming.updatedAt < current.updatedAt) {
    return current;
  }
  return incoming;
}

export async function fetchLatestTicketSummaryWith(
  ticketId: string,
  fetcher: (id: string) => Promise<{ tickets: TicketSummary[] }>,
): Promise<TicketSummary | null> {
  const res = await fetcher(ticketId);
  return res.tickets.find((t) => t.id === ticketId) ?? null;
}

export type TicketAbortOutcome =
  | "stopped"
  | "process_exit_unconfirmed"
  | "non_cancellable"
  | "already_finished"
  | "not_found";

export function inferTicketAbortOutcomeFromMessage(message: string): TicketAbortOutcome {
  if (message.includes("进程退出尚未确认")) return "process_exit_unconfirmed";
  if (message.includes("未找到工单")) return "not_found";
  if (message.includes("已结束")) return "already_finished";
  if (message.includes("不可取消") || message.includes("无法中止")) return "non_cancellable";
  return "stopped";
}

export function resolveTicketAbortToast(res: {
  outcome?: TicketAbortOutcome;
  message: string;
}): { title: string; status: "info" | "success" | "error" } {
  const outcome = res.outcome ?? inferTicketAbortOutcomeFromMessage(res.message);
  switch (outcome) {
    case "stopped":
      return { title: "已中止后台任务", status: "info" };
    case "non_cancellable":
      return { title: "当前阶段无法中止", status: "error" };
    case "already_finished":
    case "not_found":
      return { title: "工单已结束", status: "info" };
    case "process_exit_unconfirmed":
      return { title: "工单已中止，进程退出待确认", status: "error" };
  }
}

export type ConfirmActionOutcome =
  | "approved"
  | "cancelled"
  | "expired"
  | "already_finished"
  | "not_found"
  | "failed";

export function inferConfirmOutcomeFromMessage(
  message: string,
  approved: boolean,
): ConfirmActionOutcome {
  if (message.includes("已过期")) return "expired";
  if (message.includes("未找到工单")) return "not_found";
  if (message.includes("无需确认") || message.includes("当前状态为")) return "already_finished";
  if (message.includes("缺少确认") || message.includes("执行失败")) return "failed";
  return approved ? "approved" : "cancelled";
}

export function resolveConfirmToastMeta(
  res: { outcome?: ConfirmActionOutcome; message: string },
  approved: boolean,
): { title: string; status: "info" | "success" | "error" } {
  const outcome = res.outcome ?? inferConfirmOutcomeFromMessage(res.message, approved);
  switch (outcome) {
    case "approved":
      return { title: "已确认执行", status: "info" };
    case "cancelled":
      return { title: "已取消工单", status: "info" };
    case "expired":
      return { title: "确认按钮已过期", status: "error" };
    case "already_finished":
      return { title: "工单状态已变更", status: "info" };
    case "not_found":
    case "failed":
      return { title: "操作未生效", status: "error" };
  }
}

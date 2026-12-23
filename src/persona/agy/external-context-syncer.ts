import type { HatoRepository } from "../../db/repo.js";
import { stripPersistedBubbleDelimiter } from "../bubbles.js";
import { rawRecordToAgentMessage } from "../context.js";

function trackBoundedId(set: Set<string>, id: string | null | undefined, limit = 500): void {
  if (!id) return;
  set.add(id);
  if (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

/**
 * Tracks message IDs persisted by the active AGY session vs external DB updates
 * (other channels, ticket routing, or console actions) and synthesizes compact
 * `<external_context_updates>` blocks on the next turn.
 */
export class AgyExternalContextSyncer {
  private readonly ownPersistedMsgIds = new Set<string>();
  private readonly injectedExternalMsgIds = new Set<string>();
  private syncFloorMs = Date.now();
  private externalDbDirty = false;

  get ownMessageIds(): Set<string> {
    return this.ownPersistedMsgIds;
  }

  trackOwnMessageId(id: string | null | undefined): void {
    trackBoundedId(this.ownPersistedMsgIds, id);
  }

  markDirty(): void {
    this.externalDbDirty = true;
  }

  reset(nowMs = Date.now()): void {
    this.ownPersistedMsgIds.clear();
    this.injectedExternalMsgIds.clear();
    this.syncFloorMs = nowMs;
    this.externalDbDirty = false;
  }

  collectExternalContextBlock(params: {
    repo: HatoRepository;
    canonicalUserId: string;
    wmState: ReturnType<HatoRepository["getWorkingMemory"]>;
    bubbleDelimiter: string;
    excludeIds?: Set<string>;
  }): string | null {
    const { repo, canonicalUserId, wmState, bubbleDelimiter, excludeIds } = params;
    const hotRows = repo.getHotMessages(
      canonicalUserId,
      wmState.compactedUntilTs,
      wmState.compactedUntilMsgId,
    );
    const forceInclude = this.externalDbDirty;
    this.externalDbDirty = false;
    const unseen = hotRows.filter(
      (row) =>
        !this.ownPersistedMsgIds.has(row.id) &&
        !this.injectedExternalMsgIds.has(row.id) &&
        !excludeIds?.has(row.id) &&
        (forceInclude || row.createdAt >= this.syncFloorMs),
    );
    if (unseen.length === 0) return null;

    for (const row of unseen) {
      trackBoundedId(this.injectedExternalMsgIds, row.id);
    }
    const lines: string[] = [];
    for (const row of unseen.slice(-20)) {
      const formatted = rawRecordToAgentMessage(row, repo);
      let label = "对话记录";
      let body = "";
      if (formatted.role === "hato_user_batch") {
        label = `用户 (${formatted.channel.toUpperCase()})`;
        body = formatted.text;
      } else if (formatted.role === "hato_persona_turn") {
        label = `你的回复 (${formatted.channel.toUpperCase()})`;
        body = stripPersistedBubbleDelimiter(formatted.text, bubbleDelimiter);
      } else if (formatted.role === "hato_executed_event") {
        label = "系统事件";
        body = formatted.text;
      } else {
        body = row.content;
      }
      const clean = body.replace(/\s+/g, " ").trim().slice(0, 600);
      if (clean) {
        lines.push(`- [${label}] ${clean}`);
      }
    }
    if (lines.length === 0) return null;
    return `<external_context_updates>\n以下为你活跃轮次之外发生或路由到工单的近期上下文记录（系统已同步到当前视野）：\n${lines.join("\n")}\n</external_context_updates>`;
  }
}

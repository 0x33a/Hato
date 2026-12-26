import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, lte, or, type SQL } from "drizzle-orm";
import type { ChannelName, InboundAttachment } from "../../gateway/types.js";
import { logWarn, summarizeError } from "../../utils/logger.js";
import type { HatoDb } from "../client.js";
import { rawMessages, runtimeSettings, tickets } from "../schema.js";
import {
  ACTIVE_TICKET_STATUSES,
  type ActiveTicketsCursor,
  type RawMessageRecord,
} from "./types.js";

export type TicketChangeEvent = {
  kind: "created" | "updated";
  ticket: typeof tickets.$inferSelect & { revision: number };
  previousStatus?: string;
};

/**
 * Manages background delegation / confirmation tickets and monotonic ticket revision counters.
 */
export class TicketRepo {
  private readonly ticketListeners = new Set<(ev: TicketChangeEvent) => void>();

  constructor(
    private readonly db: HatoDb,
    private readonly replyMessageHooks?: {
      prepareAttachments?: (params: {
        canonicalUserId: string;
        messageId: string;
        attachments: InboundAttachment[];
      }) => InboundAttachment[];
      notifyMessageCreated?: (record: RawMessageRecord) => void;
    },
  ) {}

  subscribeTicketChange(listener: (ev: TicketChangeEvent) => void): () => void {
    this.ticketListeners.add(listener);
    return () => {
      this.ticketListeners.delete(listener);
    };
  }

  private notifyTicketChange(ev: TicketChangeEvent): void {
    for (const listener of this.ticketListeners) {
      try {
        listener(ev);
      } catch (err) {
        logWarn("DB", `ticket change listener failed: ${summarizeError(err)}`);
      }
    }
  }

  private ticketRevisionKey(ticketId: string): string {
    return `ticket_revision:${ticketId}`;
  }

  private writeTicketRevision(
    ticketId: string,
    revision: number,
    dbConn: Pick<HatoDb, "insert"> = this.db,
  ): number {
    const key = this.ticketRevisionKey(ticketId);
    const now = Date.now();
    const valueJson = JSON.stringify({ revision });
    dbConn
      .insert(runtimeSettings)
      .values({ key, valueJson, updatedAt: now })
      .onConflictDoUpdate({
        target: runtimeSettings.key,
        set: { valueJson, updatedAt: now },
      })
      .run();
    return revision;
  }

  private bumpTicketRevision(
    ticketId: string,
    dbConn: Pick<HatoDb, "select" | "insert"> = this.db,
  ): number {
    const key = this.ticketRevisionKey(ticketId);
    const existing = dbConn
      .select()
      .from(runtimeSettings)
      .where(eq(runtimeSettings.key, key))
      .get();
    let prev = 1;
    if (existing) {
      try {
        const parsed = JSON.parse(existing.valueJson) as { revision?: unknown };
        if (typeof parsed?.revision === "number" && Number.isFinite(parsed.revision) && parsed.revision >= 1) {
          prev = Math.floor(parsed.revision);
        }
      } catch {
        prev = 1;
      }
    }
    return this.writeTicketRevision(ticketId, prev + 1, dbConn);
  }

  private attachTicketRevisions<T extends { id: string }>(
    rows: T[],
  ): Array<T & { revision: number }> {
    if (rows.length === 0) return [];
    const keys = rows.map((row) => this.ticketRevisionKey(row.id));
    const settingRows = this.db
      .select()
      .from(runtimeSettings)
      .where(inArray(runtimeSettings.key, keys))
      .all();
    const revByTicketId = new Map<string, number>();
    for (const s of settingRows) {
      const ticketId = s.key.slice("ticket_revision:".length);
      try {
        const parsed = JSON.parse(s.valueJson) as { revision?: unknown };
        if (typeof parsed?.revision === "number" && Number.isFinite(parsed.revision) && parsed.revision >= 1) {
          revByTicketId.set(ticketId, Math.floor(parsed.revision));
        }
      } catch {
        // fallback to 1
      }
    }
    return rows.map((row) => ({
      ...row,
      revision: revByTicketId.get(row.id) ?? 1,
    }));
  }

  private attachTicketRevision<T extends { id: string }>(
    row: T | null | undefined,
  ): (T & { revision: number }) | null {
    if (!row) return null;
    return this.attachTicketRevisions([row])[0]!;
  }

  listTickets(canonicalUserId: string, limit = 15) {
    const rows = this.db
      .select()
      .from(tickets)
      .where(eq(tickets.canonicalUserId, canonicalUserId))
      .orderBy(desc(tickets.updatedAt))
      .limit(limit)
      .all();
    return this.attachTicketRevisions(rows);
  }

  listAllActiveTickets(canonicalUserId: string) {
    const rows = this.db
      .select()
      .from(tickets)
      .where(
        and(
          eq(tickets.canonicalUserId, canonicalUserId),
          inArray(tickets.status, [...ACTIVE_TICKET_STATUSES]),
        ),
      )
      .orderBy(desc(tickets.updatedAt), desc(tickets.id))
      .all();
    return this.attachTicketRevisions(rows);
  }

  listActiveTickets(
    canonicalUserId: string,
    limit = 15,
    cursor?: ActiveTicketsCursor,
  ) {
    const conditions: SQL[] = [
      eq(tickets.canonicalUserId, canonicalUserId),
      inArray(tickets.status, [...ACTIVE_TICKET_STATUSES]),
    ];
    if (cursor && typeof cursor === "object") {
      const cursorFilter = or(
        lt(tickets.updatedAt, cursor.updatedAt),
        and(eq(tickets.updatedAt, cursor.updatedAt), lt(tickets.id, cursor.id)),
      );
      if (cursorFilter) {
        conditions.push(cursorFilter);
      }
    }
    const baseQuery = this.db
      .select()
      .from(tickets)
      .where(and(...conditions))
      .orderBy(desc(tickets.updatedAt), desc(tickets.id))
      .limit(limit);
    const rows =
      typeof cursor === "number" && Number.isFinite(cursor) && cursor > 0
        ? baseQuery.offset(Math.floor(cursor)).all()
        : baseQuery.all();
    return this.attachTicketRevisions(rows);
  }

  listTicketsByStatus(canonicalUserId: string, status: string, limit = 15) {
    const rows = this.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.canonicalUserId, canonicalUserId), eq(tickets.status, status)))
      .orderBy(desc(tickets.updatedAt))
      .limit(limit)
      .all();
    return this.attachTicketRevisions(rows);
  }

  listExpiredWorkspaceTickets(nowMs = Date.now(), limit = 50) {
    const rows = this.db
      .select()
      .from(tickets)
      .where(lte(tickets.workspaceExpiresAt, nowMs))
      .orderBy(asc(tickets.workspaceExpiresAt))
      .limit(limit)
      .all();
    return this.attachTicketRevisions(rows);
  }

  clearTicketWorkspaceExpiry(ticketId: string): void {
    this.db.transaction((tx) => {
      const updated = tx
        .update(tickets)
        .set({ workspaceExpiresAt: null })
        .where(eq(tickets.id, ticketId))
        .returning({ id: tickets.id })
        .get();
      if (updated) {
        this.bumpTicketRevision(ticketId, tx);
      }
    });
  }

  createTicket(params: {
    id?: string;
    canonicalUserId: string;
    status: string;
    backend: string;
    briefTitle: string;
    originChannel: ChannelName;
    contextId?: string | null;
    contextFromMsgId?: string | null;
    contextToMsgId?: string | null;
    maxLookbackMsgId?: string | null;
    progressNote?: string | null;
    mandateJson?: string | null;
    resultJson?: string | null;
  }) {
    const now = Date.now();
    const id = params.id ?? `t_${randomBytes(4).toString("hex")}`;
    this.db.transaction((tx) => {
      tx
        .insert(tickets)
        .values({
          id,
          canonicalUserId: params.canonicalUserId,
          status: params.status,
          backend: params.backend,
          briefTitle: params.briefTitle,
          contextId: params.contextId ?? null,
          contextFromMsgId: params.contextFromMsgId ?? null,
          contextToMsgId: params.contextToMsgId ?? null,
          maxLookbackMsgId: params.maxLookbackMsgId ?? null,
          externalSessionId: null,
          progressNote: params.progressNote ?? null,
          originChannel: params.originChannel,
          mandateJson: params.mandateJson ?? null,
          modelSnapshotJson: null,
          resultJson: params.resultJson ?? null,
          workspaceExpiresAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      this.writeTicketRevision(id, 1, tx);
    });
    const created = this.getTicket(id)!;
    this.notifyTicketChange({ kind: "created", ticket: created });
    return created;
  }

  getTicket(ticketId: string) {
    const row = this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get() ?? null;
    return this.attachTicketRevision(row);
  }

  getTicketByContextId(contextId: string) {
    const row =
      this.db.select().from(tickets).where(eq(tickets.contextId, contextId)).get() ?? null;
    return this.attachTicketRevision(row);
  }

  updateTicket(
    ticketId: string,
    patch: Partial<{
      status: string;
      backend: string;
      briefTitle: string;
      contextId: string | null;
      contextFromMsgId: string | null;
      contextToMsgId: string | null;
      maxLookbackMsgId: string | null;
      externalSessionId: string | null;
      progressNote: string | null;
      mandateJson: string | null;
      modelSnapshotJson: string | null;
      resultJson: string | null;
      workspaceExpiresAt: number | null;
    }>,
  ) {
    const previousStatus =
      patch.status !== undefined && this.ticketListeners.size > 0
        ? this.db.select({ status: tickets.status }).from(tickets).where(eq(tickets.id, ticketId)).get()?.status
        : undefined;
    this.db.transaction((tx) => {
      const updated = tx
        .update(tickets)
        .set({
          ...patch,
          updatedAt: Date.now(),
        })
        .where(eq(tickets.id, ticketId))
        .returning({ id: tickets.id })
        .get();
      if (updated) {
        this.bumpTicketRevision(ticketId, tx);
      }
    });
    const next = this.getTicket(ticketId);
    if (next) {
      this.notifyTicketChange({ kind: "updated", ticket: next, previousStatus });
    }
    return next;
  }

  updateTicketIfStatus(
    ticketId: string,
    expectedStatuses: readonly string[],
    patch: Partial<{
      backend: string;
      briefTitle: string;
      contextId: string | null;
      contextFromMsgId: string | null;
      contextToMsgId: string | null;
      maxLookbackMsgId: string | null;
      externalSessionId: string | null;
      progressNote: string | null;
      mandateJson: string | null;
      modelSnapshotJson: string | null;
      resultJson: string | null;
      workspaceExpiresAt: number | null;
    }>,
  ) {
    if (expectedStatuses.length === 0) return null;
    const previousStatus =
      this.ticketListeners.size > 0
        ? this.db.select({ status: tickets.status }).from(tickets).where(eq(tickets.id, ticketId)).get()?.status
        : undefined;
    const result = this.db.transaction((tx) => {
      const updated =
        tx
          .update(tickets)
          .set({
            ...patch,
            updatedAt: Date.now(),
          })
          .where(and(eq(tickets.id, ticketId), inArray(tickets.status, [...expectedStatuses])))
          .returning()
          .get() ?? null;
      if (!updated) return null;
      const revision = this.bumpTicketRevision(ticketId, tx);
      return { ...updated, revision };
    });
    if (result) {
      this.notifyTicketChange({ kind: "updated", ticket: result, previousStatus });
    }
    return result;
  }

  transitionTicketStatus(
    ticketId: string,
    params: {
      fromStatuses: readonly string[];
      toStatus: string;
      canonicalUserId?: string;
      expectedResultJson?: string | null;
      patch?: Partial<{
        backend: string;
        briefTitle: string;
        contextId: string | null;
        contextFromMsgId: string | null;
        contextToMsgId: string | null;
        maxLookbackMsgId: string | null;
        externalSessionId: string | null;
        progressNote: string | null;
        mandateJson: string | null;
        modelSnapshotJson: string | null;
        resultJson: string | null;
        workspaceExpiresAt: number | null;
      }>;
    },
  ) {
    if (params.fromStatuses.length === 0) return null;
    const conditions: SQL[] = [
      eq(tickets.id, ticketId),
      inArray(tickets.status, [...params.fromStatuses]),
    ];
    if (params.canonicalUserId !== undefined) {
      conditions.push(eq(tickets.canonicalUserId, params.canonicalUserId));
    }
    if (params.expectedResultJson !== undefined) {
      conditions.push(
        params.expectedResultJson === null
          ? isNull(tickets.resultJson)
          : eq(tickets.resultJson, params.expectedResultJson),
      );
    }
    const previousStatus =
      this.ticketListeners.size > 0
        ? this.db.select({ status: tickets.status }).from(tickets).where(eq(tickets.id, ticketId)).get()?.status
        : undefined;
    const result = this.db.transaction((tx) => {
      const updated =
        tx
          .update(tickets)
          .set({
            ...(params.patch ?? {}),
            status: params.toStatus,
            updatedAt: Date.now(),
          })
          .where(and(...conditions))
          .returning()
          .get() ?? null;
      if (!updated) return null;
      const revision = this.bumpTicketRevision(ticketId, tx);
      return { ...updated, revision };
    });
    if (result) {
      this.notifyTicketChange({ kind: "updated", ticket: result, previousStatus });
    }
    return result;
  }

  claimNeedsInputTicket(params: {
    ticketId: string;
    canonicalUserId: string;
    expectedUpdatedAt: number;
    expectedResultJson: string | null;
    expectedContextToMsgId: string | null;
    existingReplyMsgId?: string;
    replyMessage: {
      channel: ChannelName;
      platformMsgId?: string | null;
      replyToId?: string | null;
      content: string;
      attachments?: InboundAttachment[];
      createdAt?: number;
    };
  }) {
    const claimed = this.db.transaction((tx) => {
      const current = tx
        .select()
        .from(tickets)
        .where(and(eq(tickets.id, params.ticketId), eq(tickets.canonicalUserId, params.canonicalUserId)))
        .get();
      if (!current || current.status !== "needs_input") {
        return null;
      }
      if (current.updatedAt !== params.expectedUpdatedAt) {
        return null;
      }
      if ((current.resultJson ?? null) !== (params.expectedResultJson ?? null)) {
        return null;
      }
      if ((current.contextToMsgId ?? null) !== (params.expectedContextToMsgId ?? null)) {
        return null;
      }

      const nextStatus = current.mandateJson ? "running" : "routing";
      const progressNote = current.mandateJson
        ? "收到补充回复，继续执行中"
        : "收到补充回复，正在重新规划任务";
      const existingRow = params.existingReplyMsgId
        ? tx
            .select()
            .from(rawMessages)
            .where(
              and(
                eq(rawMessages.id, params.existingReplyMsgId),
                eq(rawMessages.canonicalUserId, params.canonicalUserId),
                eq(rawMessages.role, "user"),
              ),
            )
            .get()
        : params.replyMessage.channel === "app" && params.replyMessage.platformMsgId
          ? tx
              .select()
              .from(rawMessages)
              .where(
                and(
                  eq(rawMessages.canonicalUserId, params.canonicalUserId),
                  eq(rawMessages.channel, "app"),
                  eq(rawMessages.role, "user"),
                  eq(rawMessages.platformMsgId, params.replyMessage.platformMsgId),
                ),
              )
              .get()
          : null;

      const replyMsgId = existingRow ? existingRow.id : `msg_${Date.now()}_${randomUUID().slice(0, 8)}`;
      const replyCreatedAt = existingRow ? existingRow.createdAt : (params.replyMessage.createdAt ?? Date.now());
      const rawAttachments = params.replyMessage.attachments ?? [];
      const attachments =
        !existingRow && rawAttachments.length > 0 && this.replyMessageHooks?.prepareAttachments
          ? this.replyMessageHooks.prepareAttachments({
              canonicalUserId: params.canonicalUserId,
              messageId: replyMsgId,
              attachments: rawAttachments,
            })
          : rawAttachments;

      const updated = tx
        .update(tickets)
        .set({
          status: nextStatus,
          progressNote,
          contextToMsgId: replyMsgId,
          updatedAt: Date.now(),
        })
        .where(
          and(
            eq(tickets.id, params.ticketId),
            eq(tickets.canonicalUserId, params.canonicalUserId),
            eq(tickets.status, "needs_input"),
            eq(tickets.updatedAt, params.expectedUpdatedAt),
            params.expectedResultJson === null
              ? isNull(tickets.resultJson)
              : eq(tickets.resultJson, params.expectedResultJson),
            params.expectedContextToMsgId === null
              ? isNull(tickets.contextToMsgId)
              : eq(tickets.contextToMsgId, params.expectedContextToMsgId),
          ),
        )
        .returning()
        .get();
      if (!updated) {
        return null;
      }
      const revision = this.bumpTicketRevision(params.ticketId, tx);

      let replyRecord: RawMessageRecord;
      if (existingRow) {
        let parsedAtts: InboundAttachment[] = [];
        try {
          parsedAtts = JSON.parse(existingRow.attachmentsJson) as InboundAttachment[];
        } catch {
          parsedAtts = [];
        }
        replyRecord = {
          id: existingRow.id,
          canonicalUserId: existingRow.canonicalUserId,
          channel: existingRow.channel as ChannelName,
          platformMsgId: existingRow.platformMsgId ?? null,
          replyToId: existingRow.replyToId ?? null,
          role: existingRow.role as RawMessageRecord["role"],
          content: existingRow.content,
          attachments: parsedAtts,
          createdAt: existingRow.createdAt,
        };
      } else {
        tx.insert(rawMessages)
          .values({
            id: replyMsgId,
            canonicalUserId: params.canonicalUserId,
            channel: params.replyMessage.channel,
            platformMsgId: params.replyMessage.platformMsgId ?? null,
            replyToId: params.replyMessage.replyToId ?? null,
            role: "user",
            content: params.replyMessage.content,
            attachmentsJson: JSON.stringify(attachments),
            createdAt: replyCreatedAt,
          })
          .run();

        replyRecord = {
          id: replyMsgId,
          canonicalUserId: params.canonicalUserId,
          channel: params.replyMessage.channel,
          platformMsgId: params.replyMessage.platformMsgId ?? null,
          replyToId: params.replyMessage.replyToId ?? null,
          role: "user",
          content: params.replyMessage.content,
          attachments,
          createdAt: replyCreatedAt,
        };
      }

      return {
        ticket: { ...updated, revision },
        previousResultJson: current.resultJson,
        replyMessage: replyRecord,
        reusedReplyMessage: Boolean(existingRow),
      };
    });
    if (claimed) {
      this.notifyTicketChange({
        kind: "updated",
        ticket: claimed.ticket,
        previousStatus: "needs_input",
      });
      if (!claimed.reusedReplyMessage) {
        this.replyMessageHooks?.notifyMessageCreated?.(claimed.replyMessage);
      }
    }
    return claimed;
  }

  failStaleInFlightTickets(reason = "服务重启，中断未完成的后台任务"): number {
    const stale = this.db
      .select()
      .from(tickets)
      .where(inArray(tickets.status, ["routing", "running"]))
      .all();
    if (stale.length === 0) return 0;
    const now = Date.now();
    this.db.transaction((tx) => {
      for (const row of stale) {
        tx
          .update(tickets)
          .set({
            status: "failed",
            progressNote: reason,
            resultJson:
              row.resultJson ??
              JSON.stringify({
                ticket_id: row.id,
                status: "failed",
                narration_hint: reason,
                verbatim_blocks: [],
                artifacts: [],
                required_secrets: [],
                caveats: ["process restarted while ticket was in progress"],
              }),
            updatedAt: now,
          })
          .where(eq(tickets.id, row.id))
          .run();
        this.bumpTicketRevision(row.id, tx);
      }
    });
    return stale.length;
  }
}

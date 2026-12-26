import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { normalizePlatformMsgIds } from "../../gateway/reply-context.js";
import type { ChannelName, HomeChannelPlatform, InboundAttachment } from "../../gateway/types.js";
import { logWarn, summarizeError } from "../../utils/logger.js";
import type { HatoDb } from "../client.js";
import { chatSessions, rawMessages, turnTraces, workingMemoryBlocks } from "../schema.js";
import type { SettingsRepo } from "./settings-repo.js";
import {
  archiveSearchFilter,
  limitedArchiveMatches,
  isHiddenInternalTicketEvent,
  toRawMessageRecord,
  type ChatSessionRecord,
  type HotzoneKind,
  type HotzoneNearbyMessagesResult,
  type RawMessageRecord,
  type WorkingMemoryState,
} from "./types.js";

const QUOTED_TEXT_FALLBACK_MIN_CHARS = 6;
const QUOTED_TEXT_SUBSTRING_MIN_CHARS = 10;
const QUOTED_TEXT_SUPERSTRING_MIN_CHARS = 16;
const QUOTED_TEXT_DEFAULT_SCAN_LIMIT = 500;

function normalizeQuotedComparableText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\n*\[SPLIT\]\n*/g, "\n")
    .replace(/\s+/g, " ")
    .trim();
}

function stripPersistedReplyPrefixes(content: string): string {
  return content
    .replace(/^(?:\[(?:Reply to quoted message|Quoted message element):[^\n]*\]\n)+/, "")
    .trim();
}

const PURE_SYNTHETIC_MEDIA_PLACEHOLDER_RE =
  /^(?:\[(?:图片|文件|视频|语音)(?::[^\]]*)?\]\s*)+$/;

function extractPrimaryQuotedNeedle(quotedText: string): string {
  const withoutNestedQuotes = quotedText
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("[内嵌引用:"))
    .join("\n");
  const primary = normalizeQuotedComparableText(withoutNestedQuotes);
  const candidate = primary || normalizeQuotedComparableText(quotedText);
  if (PURE_SYNTHETIC_MEDIA_PLACEHOLDER_RE.test(candidate)) {
    return "";
  }
  return candidate;
}

/**
 * Persists raw chat transcripts, working-memory watermarks, compaction states,
 * and archived chat session search.
 */
export type RawMessageChangeEvent = {
  kind: "created" | "updated";
  record: RawMessageRecord;
};

export type PrepareMessageAttachmentsFn = (params: {
  canonicalUserId: string;
  messageId: string;
  attachments: InboundAttachment[];
}) => InboundAttachment[];

export class MessageRepo {
  private readonly messageListeners = new Set<(ev: RawMessageChangeEvent) => void>();

  constructor(
    private readonly db: HatoDb,
    private readonly settings: SettingsRepo,
    private readonly getLatestTurnTrace: (
      canonicalUserId: string,
    ) => { createdAt: number } | null,
    private readonly onPrepareAttachments?: PrepareMessageAttachmentsFn,
  ) {}

  subscribeMessageChange(listener: (ev: RawMessageChangeEvent) => void): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  notifyMessageChange(ev: RawMessageChangeEvent): void {
    for (const listener of this.messageListeners) {
      try {
        listener(ev);
      } catch (err) {
        logWarn("DB", `message change listener failed: ${summarizeError(err)}`);
      }
    }
  }

  appendRawMessage(params: {
    id?: string;
    canonicalUserId: string;
    channel: ChannelName;
    platformMsgId?: string | null;
    replyToId?: string | null;
    role: "user" | "assistant" | "executed_event";
    content: string;
    attachments?: InboundAttachment[];
    createdAt?: number;
  }): RawMessageRecord {
    const id = params.id ?? `msg_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const createdAt = params.createdAt ?? Date.now();
    const rawAttachments = params.attachments ?? [];
    const attachments =
      rawAttachments.length > 0 && this.onPrepareAttachments
        ? this.onPrepareAttachments({
            canonicalUserId: params.canonicalUserId,
            messageId: id,
            attachments: rawAttachments,
          })
        : rawAttachments;

    this.db
      .insert(rawMessages)
      .values({
        id,
        canonicalUserId: params.canonicalUserId,
        channel: params.channel,
        platformMsgId: params.platformMsgId ?? null,
        replyToId: params.replyToId ?? null,
        role: params.role,
        content: params.content,
        attachmentsJson: JSON.stringify(attachments),
        createdAt,
      })
      .run();

    const record: RawMessageRecord = {
      id,
      canonicalUserId: params.canonicalUserId,
      channel: params.channel,
      platformMsgId: params.platformMsgId ?? null,
      replyToId: params.replyToId ?? null,
      role: params.role,
      content: params.content,
      attachments,
      createdAt,
    };
    this.notifyMessageChange({ kind: "created", record });
    return record;
  }

  updateRawMessage(id: string, patch: { content: string; createdAt?: number }): void {
    this.db
      .update(rawMessages)
      .set({
        content: patch.content,
        ...(patch.createdAt !== undefined ? { createdAt: patch.createdAt } : {}),
      })
      .where(eq(rawMessages.id, id))
      .run();

    if (this.messageListeners.size > 0) {
      const updated = this.db.select().from(rawMessages).where(eq(rawMessages.id, id)).get();
      if (updated) {
        this.notifyMessageChange({ kind: "updated", record: toRawMessageRecord(updated) });
      }
    }
  }

  findMessageByPlatformId(channel: ChannelName, platformMsgId: string): RawMessageRecord | null {
    const trimmed = platformMsgId.trim();
    if (!trimmed) return null;

    const exact = this.db
      .select()
      .from(rawMessages)
      .where(and(eq(rawMessages.channel, channel), eq(rawMessages.platformMsgId, trimmed)))
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(1)
      .get();

    if (exact) return toRawMessageRecord(exact);

    const multi = this.db
      .select()
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.channel, channel),
          sql`instr(',' || ${rawMessages.platformMsgId} || ',', ',' || ${trimmed} || ',') > 0`,
        ),
      )
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(1)
      .get();

    return multi ? toRawMessageRecord(multi) : null;
  }

  /**
   * Fallback lookup for quoted messages whose platform ID (e.g. QQ `REFIDX_...`) is absent from
   * historical rows. Matches normalized full text or `[SPLIT]` bubbles for the same user/channel,
   * requiring a minimum length to avoid false matches on short generic phrases.
   */
  findMessageByQuotedText(
    canonicalUserId: string,
    channel: ChannelName,
    quotedText: string,
    opts?: {
      beforeRow?: Pick<RawMessageRecord, "id" | "createdAt">;
      scanLimit?: number;
    },
  ): RawMessageRecord | null {
    const needle = extractPrimaryQuotedNeedle(quotedText);
    if (needle.length < QUOTED_TEXT_FALLBACK_MIN_CHARS) return null;

    const scanLimit = Math.max(20, Math.min(2000, opts?.scanLimit ?? QUOTED_TEXT_DEFAULT_SCAN_LIMIT));
    const conditions: SQL[] = [
      eq(rawMessages.canonicalUserId, canonicalUserId),
      eq(rawMessages.channel, channel),
      inArray(rawMessages.role, ["user", "assistant"]),
    ];
    if (opts?.beforeRow) {
      conditions.push(
        or(
          lt(rawMessages.createdAt, opts.beforeRow.createdAt),
          and(
            eq(rawMessages.createdAt, opts.beforeRow.createdAt),
            lt(rawMessages.id, opts.beforeRow.id),
          ),
        )!,
      );
    }

    const rows = this.db
      .select()
      .from(rawMessages)
      .where(and(...conditions))
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(scanLimit)
      .all();

    let fuzzyMatch: RawMessageRecord | null = null;
    for (const row of rows) {
      const cleaned = stripPersistedReplyPrefixes(row.content);
      if (!cleaned) continue;

      const fullNorm = normalizeQuotedComparableText(cleaned);
      if (!fullNorm) continue;

      if (fullNorm === needle) {
        return toRawMessageRecord(row);
      }

      const bubbles = cleaned.split(/\s*\[SPLIT\]\s*/);
      if (bubbles.length > 1) {
        for (const bubble of bubbles) {
          if (normalizeQuotedComparableText(bubble) === needle) {
            return toRawMessageRecord(row);
          }
        }
      }

      if (!fuzzyMatch && needle.length >= QUOTED_TEXT_SUBSTRING_MIN_CHARS) {
        if (fullNorm.includes(needle)) {
          fuzzyMatch = toRawMessageRecord(row);
        } else if (
          needle.length >= QUOTED_TEXT_SUPERSTRING_MIN_CHARS &&
          fullNorm.length >= QUOTED_TEXT_SUPERSTRING_MIN_CHARS &&
          needle.includes(fullNorm)
        ) {
          fuzzyMatch = toRawMessageRecord(row);
        }
      }
    }

    return fuzzyMatch;
  }

  /**
   * Fetches nearby messages around `anchor` strictly inside the same hotzone / archived session.
   * When `beforeRow` is supplied, enforces a strict causal ceiling (`< beforeRow`) so future
   * messages never leak into historical reply rendering and KV-cache prefixes stay deterministic.
   */
  getSameHotzoneNearbyMessages(
    anchor: Pick<RawMessageRecord, "id" | "canonicalUserId" | "createdAt">,
    opts?: {
      beforeRow?: Pick<RawMessageRecord, "id" | "createdAt">;
      before?: number;
      after?: number;
      maxTotal?: number;
    },
  ): HotzoneNearbyMessagesResult {
    const uid = anchor.canonicalUserId;
    const baseBefore = Math.max(0, Math.min(10, Math.trunc(opts?.before ?? 2)));
    const baseAfter = Math.max(0, Math.min(10, Math.trunc(opts?.after ?? 2)));
    const maxTotal = Math.max(0, Math.min(12, Math.trunc(opts?.maxTotal ?? baseBefore + baseAfter)));

    const archivedSession = this.db
      .select()
      .from(chatSessions)
      .where(
        and(
          eq(chatSessions.canonicalUserId, uid),
          lte(chatSessions.startedAt, anchor.createdAt),
          gte(chatSessions.endedAt, anchor.createdAt),
        ),
      )
      .orderBy(asc(chatSessions.endedAt), asc(chatSessions.startedAt))
      .limit(1)
      .get();

    const rangeConditions: SQL[] = [eq(rawMessages.canonicalUserId, uid)];
    let hotzoneKind: HotzoneKind;
    let sessionId: string | undefined;
    let sessionTitle: string | undefined;

    if (archivedSession) {
      hotzoneKind = "archived_session";
      sessionId = archivedSession.id;
      sessionTitle = archivedSession.title;
      rangeConditions.push(
        gte(rawMessages.createdAt, archivedSession.startedAt),
        lte(rawMessages.createdAt, archivedSession.endedAt),
      );
    } else {
      const resetAt = this.getSessionResetAt(uid);
      const prevArchived = this.db
        .select({ endedAt: chatSessions.endedAt })
        .from(chatSessions)
        .where(
          and(
            eq(chatSessions.canonicalUserId, uid),
            lt(chatSessions.endedAt, anchor.createdAt),
          ),
        )
        .orderBy(desc(chatSessions.endedAt))
        .limit(1)
        .get();

      if (resetAt === null || anchor.createdAt > resetAt) {
        const sessionFloorTs = Math.max(
          resetAt ?? -Infinity,
          prevArchived?.endedAt ?? -Infinity,
        );
        if (Number.isFinite(sessionFloorTs)) {
          rangeConditions.push(gt(rawMessages.createdAt, sessionFloorTs));
        }

        // Read working_memory_blocks strictly read-only (do not insert a default row).
        const wmRow = this.db
          .select({
            compactedUntilTs: workingMemoryBlocks.compactedUntilTs,
            compactedUntilMsgId: workingMemoryBlocks.compactedUntilMsgId,
          })
          .from(workingMemoryBlocks)
          .where(eq(workingMemoryBlocks.canonicalUserId, uid))
          .get();

        const hasIntraSessionCompaction =
          Boolean(wmRow?.compactedUntilMsgId) &&
          (wmRow?.compactedUntilTs ?? 0) > (resetAt ?? 0);

        if (hasIntraSessionCompaction && wmRow?.compactedUntilMsgId) {
          const compactTs = wmRow.compactedUntilTs;
          const compactId = wmRow.compactedUntilMsgId;
          const isAfterCompaction =
            anchor.createdAt > compactTs ||
            (anchor.createdAt === compactTs && anchor.id > compactId);

          if (isAfterCompaction) {
            hotzoneKind = "current_hotzone";
            rangeConditions.push(
              or(
                gt(rawMessages.createdAt, compactTs),
                and(eq(rawMessages.createdAt, compactTs), gt(rawMessages.id, compactId)),
              )!,
            );
          } else {
            hotzoneKind = "compacted_hotzone";
            rangeConditions.push(
              or(
                lt(rawMessages.createdAt, compactTs),
                and(eq(rawMessages.createdAt, compactTs), lte(rawMessages.id, compactId)),
              )!,
            );
          }
        } else {
          hotzoneKind = "current_hotzone";
        }
      } else {
        hotzoneKind = "historical_hotzone";
        if (prevArchived) {
          rangeConditions.push(gt(rawMessages.createdAt, prevArchived.endedAt));
        }
        rangeConditions.push(lte(rawMessages.createdAt, resetAt));

        const nextArchived = this.db
          .select({ startedAt: chatSessions.startedAt })
          .from(chatSessions)
          .where(
            and(
              eq(chatSessions.canonicalUserId, uid),
              gt(chatSessions.startedAt, anchor.createdAt),
            ),
          )
          .orderBy(asc(chatSessions.startedAt))
          .limit(1)
          .get();
        if (nextArchived) {
          rangeConditions.push(lt(rawMessages.createdAt, nextArchived.startedAt));
        }
      }
    }

    if (opts?.beforeRow) {
      rangeConditions.push(
        or(
          lt(rawMessages.createdAt, opts.beforeRow.createdAt),
          and(
            eq(rawMessages.createdAt, opts.beforeRow.createdAt),
            lt(rawMessages.id, opts.beforeRow.id),
          ),
        )!,
      );
    }

    if (maxTotal === 0 || (baseBefore === 0 && baseAfter === 0)) {
      return {
        hotzoneKind,
        ...(sessionId ? { sessionId } : {}),
        ...(sessionTitle ? { sessionTitle } : {}),
        before: [],
        after: [],
      };
    }

    const fetchBeforeLimit =
      baseBefore > 0 ? Math.min(maxTotal, baseBefore + Math.min(1, baseAfter)) : 0;
    const fetchAfterLimit =
      baseAfter > 0 ? Math.min(maxTotal, baseAfter + Math.min(1, baseBefore)) : 0;

    const beforeRaw =
      fetchBeforeLimit > 0
        ? this.db
            .select()
            .from(rawMessages)
            .where(
              and(
                ...rangeConditions,
                or(
                  lt(rawMessages.createdAt, anchor.createdAt),
                  and(eq(rawMessages.createdAt, anchor.createdAt), lt(rawMessages.id, anchor.id)),
                )!,
              ),
            )
            .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
            .limit(fetchBeforeLimit)
            .all()
            .reverse()
            .map(toRawMessageRecord)
        : [];

    const afterRaw =
      fetchAfterLimit > 0
        ? this.db
            .select()
            .from(rawMessages)
            .where(
              and(
                ...rangeConditions,
                or(
                  gt(rawMessages.createdAt, anchor.createdAt),
                  and(eq(rawMessages.createdAt, anchor.createdAt), gt(rawMessages.id, anchor.id)),
                )!,
              ),
            )
            .orderBy(asc(rawMessages.createdAt), asc(rawMessages.id))
            .limit(fetchAfterLimit)
            .all()
            .map(toRawMessageRecord)
        : [];

    let takeBefore = Math.min(beforeRaw.length, baseBefore);
    let takeAfter = Math.min(afterRaw.length, baseAfter);
    let remaining = Math.max(0, maxTotal - (takeBefore + takeAfter));

    if (remaining > 0 && baseBefore > 0 && beforeRaw.length > takeBefore) {
      const extra = Math.min(remaining, beforeRaw.length - takeBefore);
      takeBefore += extra;
      remaining -= extra;
    }
    if (remaining > 0 && baseAfter > 0 && afterRaw.length > takeAfter) {
      const extra = Math.min(remaining, afterRaw.length - takeAfter);
      takeAfter += extra;
      remaining -= extra;
    }

    return {
      hotzoneKind,
      ...(sessionId ? { sessionId } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
      before: takeBefore > 0 ? beforeRaw.slice(beforeRaw.length - takeBefore) : [],
      after: takeAfter > 0 ? afterRaw.slice(0, takeAfter) : [],
    };
  }

  updateLatestAssistantPlatformMsgId(
    canonicalUserId: string,
    channel: ChannelName,
    platformMsgIds: readonly string[],
  ): void {
    const cleaned = normalizePlatformMsgIds(platformMsgIds);
    if (cleaned.length === 0) return;

    const latest = this.db
      .select({ id: rawMessages.id })
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          eq(rawMessages.channel, channel),
          eq(rawMessages.role, "assistant"),
        ),
      )
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(1)
      .get();

    if (!latest) return;
    this.db
      .update(rawMessages)
      .set({ platformMsgId: cleaned.join(",") })
      .where(eq(rawMessages.id, latest.id))
      .run();
  }

  /**
   * Update a specific raw_messages row with its actual delivered channel and platform message IDs.
   * Preserves existing mapping untouched when no valid platformMsgIds are provided.
   */
  updateMessageDeliveryMapping(
    messageId: string,
    channel: ChannelName,
    platformMsgIds: readonly string[],
  ): void {
    const cleaned = normalizePlatformMsgIds(platformMsgIds);
    if (cleaned.length === 0) return;

    this.db
      .update(rawMessages)
      .set({
        channel,
        platformMsgId: cleaned.join(","),
      })
      .where(eq(rawMessages.id, messageId))
      .run();
  }

  getWorkingMemory(canonicalUserId: string): WorkingMemoryState {
    const row = this.db
      .select()
      .from(workingMemoryBlocks)
      .where(eq(workingMemoryBlocks.canonicalUserId, canonicalUserId))
      .get();

    if (row) {
      return {
        canonicalUserId: row.canonicalUserId,
        summaryText: row.summaryText,
        compactedUntilMsgId: row.compactedUntilMsgId,
        compactedUntilTs: row.compactedUntilTs,
        draftSummary: row.draftSummary,
        draftUntilMsgId: row.draftUntilMsgId,
        draftUntilTs: row.draftUntilTs,
        retainedUntilMsgId: row.retainedUntilMsgId,
      };
    }

    const now = Date.now();
    this.db
      .insert(workingMemoryBlocks)
      .values({
        canonicalUserId,
        summaryText: "",
        compactedUntilMsgId: null,
        compactedUntilTs: 0,
        draftSummary: null,
        draftUntilMsgId: null,
        draftUntilTs: null,
        retainedUntilMsgId: null,
        updatedAt: now,
      })
      .run();

    return {
      canonicalUserId,
      summaryText: "",
      compactedUntilMsgId: null,
      compactedUntilTs: 0,
      draftSummary: null,
      draftUntilMsgId: null,
      draftUntilTs: null,
      retainedUntilMsgId: null,
    };
  }

  listWorkingMemoryUserIds(): string[] {
    const rows = this.db
      .select({ canonicalUserId: workingMemoryBlocks.canonicalUserId })
      .from(workingMemoryBlocks)
      .all();
    return rows.map((r) => r.canonicalUserId);
  }

  /**
   * Fetch all messages after the compaction watermark in chronological order.
   * Uses composite cursor (createdAt, id) when `compactedUntilMsgId` is present
   * (normal compaction), and strict `createdAt > compactedUntilTs` when null
   * (initial state or `/new` reset boundary).
   */
  getHotMessages(
    canonicalUserId: string,
    compactedUntilTs: number,
    compactedUntilMsgId?: string | null,
  ): RawMessageRecord[] {
    const resetAt = this.getSessionResetAt(canonicalUserId);
    const isResetBoundary =
      !compactedUntilMsgId || (resetAt !== null && compactedUntilTs <= resetAt);
    const cursorFilter = isResetBoundary
      ? gt(rawMessages.createdAt, compactedUntilTs)
      : or(
          gt(rawMessages.createdAt, compactedUntilTs),
          and(
            eq(rawMessages.createdAt, compactedUntilTs),
            gt(rawMessages.id, compactedUntilMsgId),
          ),
        )!;

    const rows = this.db
      .select()
      .from(rawMessages)
      .where(and(eq(rawMessages.canonicalUserId, canonicalUserId), cursorFilter))
      .orderBy(asc(rawMessages.createdAt), asc(rawMessages.id))
      .all();

    return rows.map(toRawMessageRecord);
  }

  getRawMessageById(canonicalUserId: string, msgId: string): RawMessageRecord | null {
    const row = this.db
      .select()
      .from(rawMessages)
      .where(and(eq(rawMessages.canonicalUserId, canonicalUserId), eq(rawMessages.id, msgId)))
      .get();
    return row ? toRawMessageRecord(row) : null;
  }

  getLastUserMessage(canonicalUserId: string): RawMessageRecord | null {
    const resetMeta = this.settings.getRuntimeSetting<{ resetAt?: number }>(
      `session_reset_at:${canonicalUserId}`,
    );
    const conditions: SQL[] = [
      eq(rawMessages.canonicalUserId, canonicalUserId),
      eq(rawMessages.role, "user"),
    ];
    if (typeof resetMeta?.resetAt === "number") {
      conditions.push(gt(rawMessages.createdAt, resetMeta.resetAt));
    }

    const row = this.db
      .select()
      .from(rawMessages)
      .where(and(...conditions))
      .orderBy(desc(rawMessages.createdAt))
      .limit(1)
      .get();
    return row ? toRawMessageRecord(row) : null;
  }

  getLastAnyMessage(canonicalUserId: string): RawMessageRecord | null {
    const row = this.db
      .select()
      .from(rawMessages)
      .where(eq(rawMessages.canonicalUserId, canonicalUserId))
      .orderBy(desc(rawMessages.createdAt))
      .limit(1)
      .get();
    return row ? toRawMessageRecord(row) : null;
  }

  getMessageById(id: string): RawMessageRecord | null {
    const row = this.db.select().from(rawMessages).where(eq(rawMessages.id, id)).get();
    return row ? toRawMessageRecord(row) : null;
  }

  listRecentMessages(canonicalUserId: string, limit = 15): RawMessageRecord[] {
    const rows = this.db
      .select()
      .from(rawMessages)
      .where(eq(rawMessages.canonicalUserId, canonicalUserId))
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(limit)
      .all();
    return rows.reverse().map(toRawMessageRecord);
  }

  getMessagesInIdRange(
    canonicalUserId: string,
    fromMsgId: string,
    toMsgId: string,
    maxCount = 80,
  ): RawMessageRecord[] {
    const fromMsg = this.getMessageById(fromMsgId);
    const toMsg = this.getMessageById(toMsgId);
    if (!fromMsg || !toMsg) {
      return [];
    }
    const startTs = Math.min(fromMsg.createdAt, toMsg.createdAt);
    const endTs = Math.max(fromMsg.createdAt, toMsg.createdAt);
    const rows = this.db
      .select()
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          gte(rawMessages.createdAt, startTs),
          lte(rawMessages.createdAt, endTs),
        ),
      )
      .orderBy(asc(rawMessages.createdAt), asc(rawMessages.id))
      .limit(maxCount)
      .all();
    return rows.map(toRawMessageRecord);
  }

  getMessagesBeforeId(
    canonicalUserId: string,
    beforeMsgId: string,
    limit: number,
    minCreatedAt?: number,
  ): RawMessageRecord[] {
    const anchor = this.getMessageById(beforeMsgId);
    if (!anchor) return [];
    const conditions: SQL[] = [
      eq(rawMessages.canonicalUserId, canonicalUserId),
      lt(rawMessages.createdAt, anchor.createdAt),
    ];
    if (minCreatedAt !== undefined) {
      conditions.push(gte(rawMessages.createdAt, minCreatedAt));
    }
    const rows = this.db
      .select()
      .from(rawMessages)
      .where(and(...conditions))
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(limit)
      .all();
    return rows.reverse().map(toRawMessageRecord);
  }

  saveDraftCompaction(params: {
    canonicalUserId: string;
    draftSummary: string;
    draftUntilMsgId: string;
    draftUntilTs: number;
  }): void {
    this.getWorkingMemory(params.canonicalUserId);
    this.db
      .update(workingMemoryBlocks)
      .set({
        draftSummary: params.draftSummary,
        draftUntilMsgId: params.draftUntilMsgId,
        draftUntilTs: params.draftUntilTs,
        updatedAt: Date.now(),
      })
      .where(eq(workingMemoryBlocks.canonicalUserId, params.canonicalUserId))
      .run();
  }

  invalidateDraftCompaction(canonicalUserId: string): void {
    this.db
      .update(workingMemoryBlocks)
      .set({
        draftSummary: null,
        draftUntilMsgId: null,
        draftUntilTs: null,
        updatedAt: Date.now(),
      })
      .where(eq(workingMemoryBlocks.canonicalUserId, canonicalUserId))
      .run();
  }

  commitCompaction(params: {
    canonicalUserId: string;
    summaryText: string;
    compactedUntilMsgId: string;
    compactedUntilTs: number;
  }): void {
    this.getWorkingMemory(params.canonicalUserId);
    this.db
      .update(workingMemoryBlocks)
      .set({
        summaryText: params.summaryText,
        compactedUntilMsgId: params.compactedUntilMsgId,
        compactedUntilTs: params.compactedUntilTs,
        draftSummary: null,
        draftUntilMsgId: null,
        draftUntilTs: null,
        updatedAt: Date.now(),
      })
      .where(eq(workingMemoryBlocks.canonicalUserId, params.canonicalUserId))
      .run();
  }

  getSessionResetAt(canonicalUserId: string): number | null {
    const resetMeta = this.settings.getRuntimeSetting<{ resetAt?: number }>(
      `session_reset_at:${canonicalUserId}`,
    );
    return typeof resetMeta?.resetAt === "number" ? resetMeta.resetAt : null;
  }

  resetWorkingContext(
    canonicalUserId: string,
    resetAtMs = Date.now(),
    options?: { summaryOverride?: string },
  ): { clearedHotMessages: number; hadSummary: boolean; archivedSessionId: string | null } {
    const state = this.getWorkingMemory(canonicalUserId);
    const hot = this.getHotMessages(
      canonicalUserId,
      state.compactedUntilTs,
      state.compactedUntilMsgId,
    );
    const prevResetAt = this.getSessionResetAt(canonicalUserId) ?? 0;
    const lastAny = this.getLastAnyMessage(canonicalUserId);
    const lastTrace = this.getLatestTurnTrace(canonicalUserId);
    const cutoffTs = Math.max(
      resetAtMs,
      lastAny?.createdAt ?? 0,
      lastTrace?.createdAt ?? 0,
      state.compactedUntilTs,
    );

    const sessionMsgs = this.db
      .select()
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          gt(rawMessages.createdAt, prevResetAt),
          lte(rawMessages.createdAt, cutoffTs),
        ),
      )
      .orderBy(asc(rawMessages.createdAt), asc(rawMessages.id))
      .all();

    const sessionTraces = this.db
      .select()
      .from(turnTraces)
      .where(
        and(
          eq(turnTraces.canonicalUserId, canonicalUserId),
          gt(turnTraces.createdAt, prevResetAt),
          lte(turnTraces.createdAt, cutoffTs),
        ),
      )
      .orderBy(asc(turnTraces.createdAt))
      .all();

    const effectiveSummary = options?.summaryOverride?.trim() || state.summaryText.trim();
    let archivedSessionId: string | null = null;
    if (sessionMsgs.length > 0 || sessionTraces.length > 0 || effectiveSummary.length > 0) {
      const firstUserMsg = sessionMsgs.find((m) => m.role === "user" && m.content.trim());
      const rawTitle =
        firstUserMsg?.content ??
        sessionTraces.find((t) => t.userPreview)?.userPreview ??
        effectiveSummary ??
        "历史会话";
      const normalizedTitle = rawTitle.replace(/\s+/g, " ").trim().slice(0, 36) || "历史会话";
      const minMsgTs = sessionMsgs[0]?.createdAt ?? Infinity;
      const minTraceTs = sessionTraces[0]?.createdAt ?? Infinity;
      const startedAt = Number.isFinite(Math.min(minMsgTs, minTraceTs))
        ? Math.min(minMsgTs, minTraceTs)
        : cutoffTs;

      archivedSessionId = `sess_${cutoffTs}_${randomUUID().slice(0, 6)}`;
      this.db
        .insert(chatSessions)
        .values({
          id: archivedSessionId,
          canonicalUserId,
          title: normalizedTitle,
          summaryText: effectiveSummary,
          startedAt,
          endedAt: cutoffTs,
          messageCount: sessionMsgs.length,
          traceCount: sessionTraces.length,
          createdAt: Date.now(),
        })
        .run();
    }

    this.db
      .update(workingMemoryBlocks)
      .set({
        summaryText: "",
        compactedUntilMsgId: null,
        compactedUntilTs: cutoffTs,
        draftSummary: null,
        draftUntilMsgId: null,
        draftUntilTs: null,
        updatedAt: Date.now(),
      })
      .where(eq(workingMemoryBlocks.canonicalUserId, canonicalUserId))
      .run();

    this.settings.setRuntimeSetting(`session_reset_at:${canonicalUserId}`, { resetAt: cutoffTs });

    return {
      clearedHotMessages: hot.length,
      hadSummary: effectiveSummary.length > 0,
      archivedSessionId,
    };
  }

  listChatSessions(canonicalUserId: string, limit = 40): ChatSessionRecord[] {
    return this.db
      .select()
      .from(chatSessions)
      .where(eq(chatSessions.canonicalUserId, canonicalUserId))
      .orderBy(desc(chatSessions.endedAt), desc(chatSessions.createdAt))
      .limit(limit)
      .all();
  }

  getChatSession(sessionId: string): ChatSessionRecord | null {
    return (
      this.db.select().from(chatSessions).where(eq(chatSessions.id, sessionId)).get() ?? null
    );
  }

  getSessionMessages(
    canonicalUserId: string,
    sessionId: string,
  ): { session: ChatSessionRecord; messages: RawMessageRecord[] } | null {
    const session = this.getChatSession(sessionId);
    if (!session || session.canonicalUserId !== canonicalUserId) return null;

    const rows = this.db
      .select()
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          gte(rawMessages.createdAt, session.startedAt),
          lte(rawMessages.createdAt, session.endedAt),
        ),
      )
      .orderBy(asc(rawMessages.createdAt), asc(rawMessages.id))
      .all();

    return {
      session,
      messages: rows.map(toRawMessageRecord),
    };
  }

  searchPastSessions(
    canonicalUserId: string,
    opts?: { query?: string; sessionId?: string; limit?: number },
  ): {
    sessions: ChatSessionRecord[];
    matches: Array<{
      sessionId: string;
      sessionTitle: string;
      messageId: string;
      role: RawMessageRecord["role"];
      channel: ChannelName;
      content: string;
      createdAt: number;
    }>;
  } {
    const requestedLimit = opts?.limit ?? 10;
    const limit = Number.isFinite(requestedLimit) ? Math.min(30, Math.max(1, Math.trunc(requestedLimit))) : 10;
    const needle = opts?.query?.trim().toLowerCase() ?? "";
    const sessionId = opts?.sessionId?.trim();

    if (!needle && !sessionId) {
      return { sessions: this.listChatSessions(canonicalUserId, limit), matches: [] };
    }

    const whichSession = sessionId ? eq(chatSessions.id, sessionId) : undefined;
    const titleQuery = sessionId ? "" : needle;
    const sessionsQuery = this.db
      .select({
        id: chatSessions.id,
        canonicalUserId: sql<string>`${chatSessions.canonicalUserId}`.as("canonicalUserId"),
        title: chatSessions.title,
        summaryText: sql<string>`${chatSessions.summaryText}`.as("summaryText"),
        startedAt: sql<number>`${chatSessions.startedAt}`.as("startedAt"),
        endedAt: sql<number>`${chatSessions.endedAt}`.as("endedAt"),
        messageCount: sql<number>`${chatSessions.messageCount}`.as("messageCount"),
        traceCount: sql<number>`${chatSessions.traceCount}`.as("traceCount"),
        createdAt: sql<number>`${chatSessions.createdAt}`.as("createdAt"),
      })
      .from(chatSessions)
      .where(
        and(
          eq(chatSessions.canonicalUserId, canonicalUserId),
          whichSession,
          archiveSearchFilter(titleQuery, chatSessions.title, chatSessions.summaryText),
        ),
      )
      .orderBy(desc(chatSessions.endedAt), desc(chatSessions.createdAt));
    const sessions = limitedArchiveMatches(this.db, sessionsQuery, titleQuery, limit, (row) =>
      row.title.toLowerCase().includes(titleQuery) || row.summaryText.toLowerCase().includes(titleQuery),
    );

    const messagesQuery = this.db
      .select({
        sessionId: sql<string>`${chatSessions.id}`.as("sessionId"),
        sessionTitle: sql<string>`${chatSessions.title}`.as("sessionTitle"),
        messageId: sql<string>`${rawMessages.id}`.as("messageId"),
        role: sql<RawMessageRecord["role"]>`${rawMessages.role}`,
        channel: sql<ChannelName>`${rawMessages.channel}`,
        content: rawMessages.content,
        createdAt: sql<number>`${rawMessages.createdAt}`.as("createdAt"),
      })
      .from(rawMessages)
      .innerJoin(
        chatSessions,
        and(
          eq(rawMessages.canonicalUserId, chatSessions.canonicalUserId),
          gte(rawMessages.createdAt, chatSessions.startedAt),
          lte(rawMessages.createdAt, chatSessions.endedAt),
        ),
      )
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          whichSession,
          archiveSearchFilter(needle, rawMessages.content),
        ),
      )
      .orderBy(
        ...(sessionId && needle
          ? [asc(rawMessages.createdAt), asc(rawMessages.id)]
          : [desc(rawMessages.createdAt), desc(rawMessages.id)]),
      );
    const matches = limitedArchiveMatches(this.db, messagesQuery, needle, limit, (row) =>
      row.content.toLowerCase().includes(needle),
    );
    if (sessionId && !needle) {
      matches.reverse();
    }
    return { sessions, matches };
  }

  getLastUserMessageTimestamp(canonicalUserId: string): number | null {
    const row = this.db
      .select({ createdAt: rawMessages.createdAt })
      .from(rawMessages)
      .where(and(eq(rawMessages.canonicalUserId, canonicalUserId), eq(rawMessages.role, "user")))
      .orderBy(desc(rawMessages.createdAt))
      .limit(1)
      .get();
    return row ? row.createdAt : null;
  }

  getLastActiveImChannel(canonicalUserId: string): HomeChannelPlatform | null {
    const row = this.db
      .select({ channel: rawMessages.channel })
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          eq(rawMessages.role, "user"),
          inArray(rawMessages.channel, ["tg", "qq"]),
        ),
      )
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(1)
      .get();
    if (!row) return null;
    return row.channel === "tg" || row.channel === "qq" ? row.channel : null;
  }

  getLastActiveChannel(canonicalUserId: string): ChannelName | null {
    const row = this.db
      .select({ channel: rawMessages.channel })
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          eq(rawMessages.role, "user"),
          inArray(rawMessages.channel, ["tg", "qq", "app"]),
        ),
      )
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(1)
      .get();
    if (!row) return null;
    return row.channel === "tg" || row.channel === "qq" || row.channel === "app"
      ? row.channel
      : null;
  }

  listUnifiedTimeline(
    canonicalUserId: string,
    opts?: { beforeId?: string; limit?: number; channel?: ChannelName },
  ): { messages: RawMessageRecord[]; hasMore: boolean; nextBeforeId: string | null } {
    const limit = Math.max(1, Math.min(100, Math.round(opts?.limit ?? 40)));
    const conditions = [eq(rawMessages.canonicalUserId, canonicalUserId)];
    if (opts?.channel) {
      conditions.push(eq(rawMessages.channel, opts.channel));
    }

    if (opts?.beforeId) {
      const anchor = this.db
        .select({ id: rawMessages.id, createdAt: rawMessages.createdAt })
        .from(rawMessages)
        .where(
          and(
            eq(rawMessages.canonicalUserId, canonicalUserId),
            eq(rawMessages.id, opts.beforeId),
          ),
        )
        .get();
      if (!anchor) {
        return { messages: [], hasMore: false, nextBeforeId: null };
      }
      conditions.push(
        or(
          lt(rawMessages.createdAt, anchor.createdAt),
          and(eq(rawMessages.createdAt, anchor.createdAt), lt(rawMessages.id, anchor.id)),
        )!,
      );
    }

    const fetchBatch = Math.min(400, Math.max(limit * 3, limit + 20));
    const visible: RawMessageRecord[] = [];
    let cursorCreatedAt: number | null = null;
    let cursorId: string | null = null;
    let exhausted = false;

    while (visible.length <= limit) {
      const pageConds = [...conditions];
      if (cursorCreatedAt !== null && cursorId !== null) {
        pageConds.push(
          or(
            lt(rawMessages.createdAt, cursorCreatedAt),
            and(eq(rawMessages.createdAt, cursorCreatedAt), lt(rawMessages.id, cursorId)),
          )!,
        );
      }
      const rows = this.db
        .select()
        .from(rawMessages)
        .where(and(...pageConds))
        .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
        .limit(fetchBatch)
        .all();

      for (const row of rows) {
        const rec = toRawMessageRecord(row);
        if (isHiddenInternalTicketEvent(rec)) {
          continue;
        }
        visible.push(rec);
        if (visible.length > limit) break;
      }

      if (rows.length < fetchBatch || visible.length > limit) {
        exhausted = rows.length < fetchBatch;
        break;
      }
      const tail = rows[rows.length - 1]!;
      cursorCreatedAt = tail.createdAt;
      cursorId = tail.id;
    }

    const hasMore = visible.length > limit || !exhausted;
    const pageDesc = visible.slice(0, limit);
    const chronological = pageDesc.reverse();
    return {
      messages: chronological,
      hasMore,
      nextBeforeId: hasMore && chronological.length > 0 ? chronological[0]!.id : null,
    };
  }
}

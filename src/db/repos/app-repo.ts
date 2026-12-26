import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gt, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import type { HatoDb } from "../client.js";
import {
  appDevices,
  appEvents,
  appFeedItems,
  appMedia,
  appPairingTokens,
} from "../schema.js";

export type AppDeviceRecord = typeof appDevices.$inferSelect;
export type AppPairingTokenRecord = typeof appPairingTokens.$inferSelect;
export type AppEventRecord = typeof appEvents.$inferSelect;
export type AppMediaRecord = typeof appMedia.$inferSelect;
export type AppFeedItemRecord = typeof appFeedItems.$inferSelect;

export type ConsumePairingResult =
  | { ok: true; device: AppDeviceRecord; token: AppPairingTokenRecord }
  | { ok: false; reason: "invalid" | "expired" | "consumed" | "duplicate_key" };

function makeId(prefix: string): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(4).toString("hex");
  return `${prefix}_${ts}_${rand}`;
}

export class AppRepo {
  constructor(private readonly db: HatoDb) {}

  // --- Pairing tokens ---

  createPairingToken(params: {
    id?: string;
    canonicalUserId: string;
    codeHash: string;
    label?: string;
    createdBy?: "console" | "cli";
    expiresAt: number;
    createdAt?: number;
  }): AppPairingTokenRecord {
    const now = params.createdAt ?? Date.now();
    const record: AppPairingTokenRecord = {
      id: params.id ?? makeId("pair"),
      canonicalUserId: params.canonicalUserId,
      codeHash: params.codeHash.toLowerCase(),
      label: params.label ?? "",
      createdBy: params.createdBy ?? "console",
      expiresAt: params.expiresAt,
      consumedAt: null,
      consumedDeviceId: null,
      createdAt: now,
    };
    this.db.insert(appPairingTokens).values(record).run();
    return record;
  }

  consumePairingTokenAndCreateDevice(params: {
    codeHash: string;
    expectedCanonicalUserId?: string;
    now?: number;
    device: {
      deviceId?: string;
      canonicalUserId?: string;
      name: string;
      platform: string;
      appVersion?: string;
      suite?: string;
      ed25519Pk: string;
      mldsa65Pk: string;
      keyFingerprint: string;
    };
  }): ConsumePairingResult {
    const sqlite = this.db.$client;
    const now = params.now ?? Date.now();
    const codeHash = params.codeHash.toLowerCase();
    const keyFingerprint = params.device.keyFingerprint.toLowerCase();

    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const token = this.db
        .select()
        .from(appPairingTokens)
        .where(eq(appPairingTokens.codeHash, codeHash))
        .get();
      if (!token) {
        sqlite.exec("ROLLBACK");
        return { ok: false, reason: "invalid" };
      }
      if (token.consumedAt !== null) {
        sqlite.exec("ROLLBACK");
        return { ok: false, reason: "consumed" };
      }
      if (token.expiresAt <= now) {
        sqlite.exec("ROLLBACK");
        return { ok: false, reason: "expired" };
      }
      if (params.expectedCanonicalUserId && token.canonicalUserId !== params.expectedCanonicalUserId) {
        sqlite.exec("ROLLBACK");
        return { ok: false, reason: "invalid" };
      }

      const existingKey = this.db
        .select({ deviceId: appDevices.deviceId })
        .from(appDevices)
        .where(eq(appDevices.keyFingerprint, keyFingerprint))
        .get();
      if (existingKey) {
        sqlite.exec("ROLLBACK");
        return { ok: false, reason: "duplicate_key" };
      }

      const deviceRecord: AppDeviceRecord = {
        deviceId: params.device.deviceId ?? makeId("dev"),
        canonicalUserId: params.device.canonicalUserId ?? token.canonicalUserId,
        name: params.device.name,
        platform: params.device.platform,
        appVersion: params.device.appVersion ?? "",
        suite: params.device.suite ?? "hybrid-pqc-v1",
        ed25519Pk: params.device.ed25519Pk,
        mldsa65Pk: params.device.mldsa65Pk,
        keyFingerprint,
        pushToken: null,
        lastAckSeq: 0,
        lastSeenAt: now,
        createdAt: now,
        revokedAt: null,
      };

      this.db.insert(appDevices).values(deviceRecord).run();
      this.db
        .update(appPairingTokens)
        .set({
          consumedAt: now,
          consumedDeviceId: deviceRecord.deviceId,
        })
        .where(eq(appPairingTokens.id, token.id))
        .run();

      const updatedToken: AppPairingTokenRecord = {
        ...token,
        consumedAt: now,
        consumedDeviceId: deviceRecord.deviceId,
      };

      sqlite.exec("COMMIT");
      return { ok: true, device: deviceRecord, token: updatedToken };
    } catch (err) {
      try {
        sqlite.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if transaction already closed.
      }
      throw err;
    }
  }

  pruneExpiredPairingTokens(beforeMs: number): number {
    const rows = this.db
      .delete(appPairingTokens)
      .where(lte(appPairingTokens.expiresAt, beforeMs))
      .returning({ id: appPairingTokens.id })
      .all();
    return rows.length;
  }

  // --- Devices ---

  getDeviceById(deviceId: string): AppDeviceRecord | null {
    return this.db
      .select()
      .from(appDevices)
      .where(eq(appDevices.deviceId, deviceId))
      .get() ?? null;
  }

  listDevices(canonicalUserId: string, opts?: { includeRevoked?: boolean }): AppDeviceRecord[] {
    const whereClause = opts?.includeRevoked
      ? eq(appDevices.canonicalUserId, canonicalUserId)
      : and(eq(appDevices.canonicalUserId, canonicalUserId), isNull(appDevices.revokedAt));
    return this.db
      .select()
      .from(appDevices)
      .where(whereClause)
      .orderBy(desc(appDevices.lastSeenAt), desc(appDevices.createdAt))
      .all();
  }

  updateDevice(
    deviceId: string,
    patch: { name?: string; pushToken?: string | null; appVersion?: string },
  ): AppDeviceRecord | null {
    const setObj: Partial<AppDeviceRecord> = {};
    if (patch.name !== undefined) setObj.name = patch.name;
    if (patch.pushToken !== undefined) setObj.pushToken = patch.pushToken;
    if (patch.appVersion !== undefined) setObj.appVersion = patch.appVersion;
    if (Object.keys(setObj).length === 0) {
      return this.getDeviceById(deviceId);
    }
    this.db.update(appDevices).set(setObj).where(eq(appDevices.deviceId, deviceId)).run();
    return this.getDeviceById(deviceId);
  }

  touchDeviceLastSeen(deviceId: string, atMs = Date.now()): void {
    this.db
      .update(appDevices)
      .set({ lastSeenAt: atMs })
      .where(eq(appDevices.deviceId, deviceId))
      .run();
  }

  updateDeviceAckSeq(deviceId: string, seq: number): void {
    this.db
      .update(appDevices)
      .set({
        lastAckSeq: sql`MAX(${appDevices.lastAckSeq}, ${seq})`,
        lastSeenAt: Date.now(),
      })
      .where(eq(appDevices.deviceId, deviceId))
      .run();
  }

  revokeDevice(deviceId: string, revokedAt = Date.now()): boolean {
    const rows = this.db
      .update(appDevices)
      .set({ revokedAt })
      .where(and(eq(appDevices.deviceId, deviceId), isNull(appDevices.revokedAt)))
      .returning({ deviceId: appDevices.deviceId })
      .all();
    return rows.length > 0;
  }

  // --- Durable Events ---

  appendEvent(params: {
    canonicalUserId: string;
    threadId?: string;
    eventType: string;
    entityId: string;
    payloadJson: string;
    createdAt?: number;
  }): { seq: number; createdAt: number } {
    const createdAt = params.createdAt ?? Date.now();
    const inserted = this.db
      .insert(appEvents)
      .values({
        canonicalUserId: params.canonicalUserId,
        threadId: params.threadId ?? "main",
        eventType: params.eventType,
        entityId: params.entityId,
        payloadJson: params.payloadJson,
        createdAt,
      })
      .returning({ seq: appEvents.seq })
      .get();
    return { seq: Number(inserted.seq), createdAt };
  }

  getEventSeqBounds(canonicalUserId: string): { currentSeq: number; minRetainedSeq: number } {
    const row = this.db
      .select({
        minSeq: sql<number | null>`MIN(${appEvents.seq})`,
        maxSeq: sql<number | null>`MAX(${appEvents.seq})`,
      })
      .from(appEvents)
      .where(eq(appEvents.canonicalUserId, canonicalUserId))
      .get();

    const seqRow = this.db.$client
      .query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'app_events'")
      .get();
    const globalSeq = Number(seqRow?.seq ?? 0);

    const maxSeq = row?.maxSeq !== null && row?.maxSeq !== undefined ? Number(row.maxSeq) : globalSeq;
    const minSeq =
      row?.minSeq !== null && row?.minSeq !== undefined
        ? Number(row.minSeq)
        : maxSeq + 1;
    return {
      currentSeq: Math.max(maxSeq, globalSeq),
      minRetainedSeq: minSeq,
    };
  }

  listEventsAfterSeq(canonicalUserId: string, afterSeq: number, limit = 500): AppEventRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 2000));
    return this.db
      .select()
      .from(appEvents)
      .where(and(eq(appEvents.canonicalUserId, canonicalUserId), gt(appEvents.seq, afterSeq)))
      .orderBy(asc(appEvents.seq))
      .limit(safeLimit)
      .all();
  }

  pruneEvents(
    canonicalUserId: string,
    opts: { maxAgeMs: number; maxKeepCount: number; now?: number },
  ): number {
    const now = opts.now ?? Date.now();
    const cutoffTs = now - opts.maxAgeMs;
    let deleted = 0;

    const ageRows = this.db
      .delete(appEvents)
      .where(and(eq(appEvents.canonicalUserId, canonicalUserId), lt(appEvents.createdAt, cutoffTs)))
      .returning({ seq: appEvents.seq })
      .all();
    deleted += ageRows.length;

    const keepCount = Math.max(0, opts.maxKeepCount);
    if (keepCount === 0) {
      const allRows = this.db
        .delete(appEvents)
        .where(eq(appEvents.canonicalUserId, canonicalUserId))
        .returning({ seq: appEvents.seq })
        .all();
      return deleted + allRows.length;
    }

    const nth = this.db
      .select({ seq: appEvents.seq })
      .from(appEvents)
      .where(eq(appEvents.canonicalUserId, canonicalUserId))
      .orderBy(desc(appEvents.seq))
      .limit(1)
      .offset(keepCount)
      .get();

    if (nth) {
      const countRows = this.db
        .delete(appEvents)
        .where(and(eq(appEvents.canonicalUserId, canonicalUserId), lte(appEvents.seq, nth.seq)))
        .returning({ seq: appEvents.seq })
        .all();
      deleted += countRows.length;
    }
    return deleted;
  }

  // --- Media registry ---

  registerMedia(params: {
    id?: string;
    canonicalUserId: string;
    kind: string;
    filename: string;
    mimeType: string;
    byteSize: number;
    sha256: string;
    width?: number | null;
    height?: number | null;
    durationMs?: number | null;
    localPath: string;
    thumbPath?: string | null;
    sourceType: string;
    sourceId?: string | null;
    createdAt?: number;
  }): AppMediaRecord {
    const sha256 = params.sha256.toLowerCase();
    if (params.sourceId) {
      const existing = this.db
        .select()
        .from(appMedia)
        .where(
          and(
            eq(appMedia.canonicalUserId, params.canonicalUserId),
            eq(appMedia.sourceType, params.sourceType),
            eq(appMedia.sourceId, params.sourceId),
            eq(appMedia.sha256, sha256),
          ),
        )
        .get();
      if (existing) return existing;
    }

    const record: AppMediaRecord = {
      id: params.id ?? makeId("med"),
      canonicalUserId: params.canonicalUserId,
      kind: params.kind,
      filename: params.filename,
      mimeType: params.mimeType,
      byteSize: params.byteSize,
      sha256,
      width: params.width ?? null,
      height: params.height ?? null,
      durationMs: params.durationMs ?? null,
      localPath: params.localPath,
      thumbPath: params.thumbPath ?? null,
      sourceType: params.sourceType,
      sourceId: params.sourceId ?? null,
      createdAt: params.createdAt ?? Date.now(),
    };
    this.db.insert(appMedia).values(record).run();
    return record;
  }

  getMediaById(id: string): AppMediaRecord | null {
    return this.db.select().from(appMedia).where(eq(appMedia.id, id)).get() ?? null;
  }

  findMediaBySha256(canonicalUserId: string, sha256: string): AppMediaRecord | null {
    return (
      this.db
        .select()
        .from(appMedia)
        .where(and(eq(appMedia.canonicalUserId, canonicalUserId), eq(appMedia.sha256, sha256.toLowerCase())))
        .orderBy(asc(appMedia.createdAt))
        .get() ?? null
    );
  }

  listMediaBySource(canonicalUserId: string, sourceType: string, sourceId: string): AppMediaRecord[] {
    return this.db
      .select()
      .from(appMedia)
      .where(
        and(
          eq(appMedia.canonicalUserId, canonicalUserId),
          eq(appMedia.sourceType, sourceType),
          eq(appMedia.sourceId, sourceId),
        ),
      )
      .orderBy(asc(appMedia.createdAt))
      .all();
  }

  // --- Feed items ---

  createFeedItem(params: {
    id?: string;
    canonicalUserId: string;
    kind: string;
    originChannel?: string | null;
    title: string;
    summary: string;
    bodyMd?: string;
    attachmentsJson?: string;
    sourceRefType?: string | null;
    sourceRefId?: string | null;
    relatedMsgId?: string | null;
    readAt?: number | null;
    archivedAt?: number | null;
    createdAt?: number;
  }): AppFeedItemRecord {
    const record: AppFeedItemRecord = {
      id: params.id ?? makeId("feed"),
      canonicalUserId: params.canonicalUserId,
      kind: params.kind,
      originChannel: params.originChannel ?? null,
      title: params.title,
      summary: params.summary,
      bodyMd: params.bodyMd ?? "",
      attachmentsJson: params.attachmentsJson ?? "[]",
      sourceRefType: params.sourceRefType ?? null,
      sourceRefId: params.sourceRefId ?? null,
      relatedMsgId: params.relatedMsgId ?? null,
      readAt: params.readAt ?? null,
      archivedAt: params.archivedAt ?? null,
      createdAt: params.createdAt ?? Date.now(),
    };
    this.db.insert(appFeedItems).values(record).run();
    return record;
  }

  getFeedItemById(canonicalUserId: string, id: string): AppFeedItemRecord | null {
    return (
      this.db
        .select()
        .from(appFeedItems)
        .where(and(eq(appFeedItems.canonicalUserId, canonicalUserId), eq(appFeedItems.id, id)))
        .get() ?? null
    );
  }

  listFeedItems(
    canonicalUserId: string,
    opts?: {
      filter?: "all" | "unread" | "archived";
      kind?: string;
      beforeId?: string;
      limit?: number;
    },
  ): { items: AppFeedItemRecord[]; hasMore: boolean; nextBeforeId: string | null } {
    const limit = Math.max(1, Math.min(opts?.limit ?? 30, 100));
    const filter = opts?.filter ?? "all";
    const conditions = [eq(appFeedItems.canonicalUserId, canonicalUserId)];

    if (filter === "unread") {
      conditions.push(isNull(appFeedItems.readAt), isNull(appFeedItems.archivedAt));
    } else if (filter === "archived") {
      conditions.push(isNotNull(appFeedItems.archivedAt));
    } else {
      conditions.push(isNull(appFeedItems.archivedAt));
    }

    if (opts?.kind) {
      conditions.push(eq(appFeedItems.kind, opts.kind));
    }

    if (opts?.beforeId) {
      const anchor = this.getFeedItemById(canonicalUserId, opts.beforeId);
      if (!anchor) {
        return { items: [], hasMore: false, nextBeforeId: null };
      }
      conditions.push(
        sql`(${appFeedItems.createdAt} < ${anchor.createdAt} OR (${appFeedItems.createdAt} = ${anchor.createdAt} AND ${appFeedItems.id} < ${anchor.id}))`,
      );
    }

    const rows = this.db
      .select()
      .from(appFeedItems)
      .where(and(...conditions))
      .orderBy(desc(appFeedItems.createdAt), desc(appFeedItems.id))
      .limit(limit + 1)
      .all();

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    return {
      items,
      hasMore,
      nextBeforeId: hasMore && last ? last.id : null,
    };
  }

  countUnreadFeed(canonicalUserId: string): number {
    const row = this.db
      .select({ cnt: sql<number>`COUNT(*)` })
      .from(appFeedItems)
      .where(
        and(
          eq(appFeedItems.canonicalUserId, canonicalUserId),
          isNull(appFeedItems.readAt),
          isNull(appFeedItems.archivedAt),
        ),
      )
      .get();
    return Number(row?.cnt ?? 0);
  }

  markFeedRead(canonicalUserId: string, id: string, readAt = Date.now()): boolean {
    const rows = this.db
      .update(appFeedItems)
      .set({ readAt })
      .where(
        and(
          eq(appFeedItems.canonicalUserId, canonicalUserId),
          eq(appFeedItems.id, id),
          isNull(appFeedItems.readAt),
        ),
      )
      .returning({ id: appFeedItems.id })
      .all();
    return rows.length > 0;
  }

  markAllFeedRead(canonicalUserId: string, untilTs: number, readAt = Date.now()): number {
    return this.markAllFeedReadIds(canonicalUserId, untilTs, readAt).length;
  }

  markAllFeedReadIds(canonicalUserId: string, untilTs: number, readAt = Date.now()): string[] {
    const rows = this.db
      .update(appFeedItems)
      .set({ readAt })
      .where(
        and(
          eq(appFeedItems.canonicalUserId, canonicalUserId),
          isNull(appFeedItems.readAt),
          isNull(appFeedItems.archivedAt),
          lte(appFeedItems.createdAt, untilTs),
        ),
      )
      .returning({ id: appFeedItems.id })
      .all();
    return rows.map((r) => r.id);
  }

  setFeedArchived(
    canonicalUserId: string,
    id: string,
    archived: boolean,
    archivedAt = Date.now(),
  ): boolean {
    const rows = this.db
      .update(appFeedItems)
      .set({ archivedAt: archived ? archivedAt : null })
      .where(and(eq(appFeedItems.canonicalUserId, canonicalUserId), eq(appFeedItems.id, id)))
      .returning({ id: appFeedItems.id })
      .all();
    return rows.length > 0;
  }
}

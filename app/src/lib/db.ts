import Dexie, { type Table } from "dexie";
import type {
  AppFeedItem,
  AppLibraryItem,
  AppMediaRef,
  AppMessage,
  AppStickerItem,
  ServerDurableEvent,
} from "@hato/protocol";

interface KvRecord {
  key: string;
  value: string | number;
}

export interface PendingOutboxEntry {
  client_msg_id: string;
  thread_id: string;
  text?: string;
  media?: AppMediaRef[];
  sticker_id?: string;
  reply_to?: { msg_id: string; preview: string } | null;
  created_at: number;
}

class HatoAppDatabase extends Dexie {
  messages!: Table<AppMessage, string>;
  feed!: Table<AppFeedItem, string>;
  library!: Table<AppLibraryItem, string>;
  stickers!: Table<AppStickerItem, string>;
  kv!: Table<KvRecord, string>;

  constructor(name = "hato_app_cache_v2_default") {
    super(name);
    this.version(1).stores({
      messages: "id, client_msg_id, thread_id, origin_channel, created_at",
      feed: "id, kind, read_at, archived_at, created_at",
      library: "id, kind, updated_at",
      stickers: "id, use_count, last_used_at",
      kv: "key",
    });
  }
}

let activeDbName = "hato_app_cache_v2_default";
export let appDb = new HatoAppDatabase(activeDbName);

function normalizeScopeName(scopeKey: string): string {
  const safe = scopeKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 96);
  return `hato_app_cache_v2_${safe || "default"}`;
}

export function setActiveCacheScope(scopeKey: string | null): void {
  const nextName = scopeKey ? normalizeScopeName(scopeKey) : "hato_app_cache_v2_default";
  if (nextName === activeDbName) return;
  try {
    appDb.close();
  } catch {
    // Ignore close errors.
  }
  activeDbName = nextName;
  appDb = new HatoAppDatabase(nextName);
}

export async function getLastAckSeq(): Promise<number> {
  const row = await appDb.kv.get("last_seq");
  return typeof row?.value === "number" && Number.isFinite(row.value) ? row.value : 0;
}

export async function setLastAckSeq(seq: number): Promise<void> {
  if (!Number.isFinite(seq) || seq < 0) return;
  await appDb.kv.put({ key: "last_seq", value: Math.floor(seq) });
}

export async function loadPendingOutbox(): Promise<PendingOutboxEntry[]> {
  try {
    const row = await appDb.kv.get("pending_outbox");
    if (typeof row?.value !== "string") return [];
    const parsed = JSON.parse(row.value) as unknown;
    return Array.isArray(parsed) ? (parsed as PendingOutboxEntry[]) : [];
  } catch {
    return [];
  }
}

export async function savePendingOutbox(entries: PendingOutboxEntry[]): Promise<void> {
  await appDb.kv.put({ key: "pending_outbox", value: JSON.stringify(entries) });
}

export async function clearAllAppCache(): Promise<void> {
  await appDb.transaction("rw", [appDb.messages, appDb.feed, appDb.library, appDb.stickers, appDb.kv], async () => {
    await appDb.messages.clear();
    await appDb.feed.clear();
    await appDb.library.clear();
    await appDb.stickers.clear();
    await appDb.kv.clear();
  });
}

export async function deleteActiveAppCache(): Promise<void> {
  const target = appDb;
  const targetName = activeDbName;
  try {
    await clearAllAppCache();
  } catch {
    // Continue to delete database.
  }
  try {
    target.close();
  } catch {
    // Ignore close errors.
  }
  if (typeof (globalThis as { indexedDB?: unknown }).indexedDB !== "undefined") {
    await Dexie.delete(targetName).catch(() => undefined);
  }
  activeDbName = "hato_app_cache_v2_default";
  appDb = new HatoAppDatabase(activeDbName);
}

function logCacheError(op: string, err: unknown): void {
  console.warn(`[hato-app] Dexie ${op} failed`, err);
}

async function putMessageCoalesced(db: HatoAppDatabase, msg: AppMessage): Promise<void> {
  if (msg.client_msg_id) {
    const existing = await db.messages
      .where("client_msg_id")
      .equals(msg.client_msg_id)
      .toArray();
    for (const row of existing) {
      if (row.id !== msg.id) {
        await db.messages.delete(row.id);
      }
    }
  }
  await db.messages.put(msg);
}

async function applyDurableEventInTx(db: HatoAppDatabase, ev: ServerDurableEvent): Promise<void> {
  switch (ev.type) {
    case "message.created":
    case "message.updated":
      await putMessageCoalesced(db, ev.message);
      break;
    case "feed.item.created":
    case "feed.item.updated":
      await db.feed.put(ev.item);
      break;
    case "library.item.upserted":
      await db.library.put(ev.item);
      break;
    case "library.item.deleted":
      await db.library.delete(ev.id);
      break;
    case "sticker.upserted":
      await db.stickers.put(ev.sticker);
      break;
    case "sticker.deleted":
      await db.stickers.delete(ev.id);
      break;
    default:
      break;
  }
}

/**
 * Atomically persists a batch of durable events and advances `last_seq` in ONE
 * Dexie transaction so reconnect replay can never skip failed writes.
 */
export async function persistDurableEventsWithCursor(
  events: readonly ServerDurableEvent[],
  cursorSeq?: number,
): Promise<boolean> {
  const db = appDb;
  try {
    await db.transaction(
      "rw",
      [db.messages, db.feed, db.library, db.stickers, db.kv],
      async () => {
        for (const ev of events) {
          await applyDurableEventInTx(db, ev);
        }
        if (typeof cursorSeq === "number" && Number.isFinite(cursorSeq) && cursorSeq >= 0) {
          const prevRow = await db.kv.get("last_seq");
          const prev = typeof prevRow?.value === "number" ? prevRow.value : 0;
          if (Math.floor(cursorSeq) >= prev) {
            await db.kv.put({ key: "last_seq", value: Math.floor(cursorSeq) });
          }
        }
      },
    );
    return true;
  } catch (err) {
    logCacheError("persistDurableEventsWithCursor", err);
    return false;
  }
}

export async function bulkPersistSnapshot(
  snap: {
    messages: AppMessage[];
    feedItems: AppFeedItem[];
    libraryItems: AppLibraryItem[];
    stickers: AppStickerItem[];
    currentSeq: number;
  },
  opts?: { replace?: boolean; replayEvents?: readonly ServerDurableEvent[] },
): Promise<boolean> {
  const db = appDb;
  try {
    await db.transaction(
      "rw",
      [db.messages, db.feed, db.library, db.stickers, db.kv],
      async () => {
        if (opts?.replace) {
          await db.messages.clear();
          await db.feed.clear();
          await db.library.clear();
          await db.stickers.clear();
        }
        await db.messages.bulkPut(snap.messages);
        await db.feed.bulkPut(snap.feedItems);
        await db.library.bulkPut(snap.libraryItems);
        await db.stickers.bulkPut(snap.stickers);
        if (opts?.replayEvents) {
          for (const ev of opts.replayEvents) {
            await applyDurableEventInTx(db, ev);
          }
        }
        if (Number.isFinite(snap.currentSeq) && snap.currentSeq >= 0) {
          await db.kv.put({ key: "last_seq", value: Math.floor(snap.currentSeq) });
        }
      },
    );
    return true;
  } catch (err) {
    logCacheError("bulkPersistSnapshot", err);
    return false;
  }
}

import Dexie, { type Table } from "dexie";
import type {
  AppFeedItem,
  AppLibraryItem,
  AppMessage,
  AppStickerItem,
  ServerDurableEvent,
} from "@hato/protocol";

interface KvRecord {
  key: string;
  value: string | number;
}

class HatoAppDatabase extends Dexie {
  messages!: Table<AppMessage, string>;
  feed!: Table<AppFeedItem, string>;
  library!: Table<AppLibraryItem, string>;
  stickers!: Table<AppStickerItem, string>;
  kv!: Table<KvRecord, string>;

  constructor() {
    super("hato_app_cache_v1");
    this.version(1).stores({
      messages: "id, client_msg_id, thread_id, origin_channel, created_at",
      feed: "id, kind, read_at, archived_at, created_at",
      library: "id, kind, updated_at",
      stickers: "id, use_count, last_used_at",
      kv: "key",
    });
  }
}

export const appDb = new HatoAppDatabase();

export async function getLastAckSeq(): Promise<number> {
  const row = await appDb.kv.get("last_seq");
  return typeof row?.value === "number" && Number.isFinite(row.value) ? row.value : 0;
}

export async function setLastAckSeq(seq: number): Promise<void> {
  if (!Number.isFinite(seq) || seq < 0) return;
  await appDb.kv.put({ key: "last_seq", value: Math.floor(seq) });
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

function logCacheError(op: string, err: unknown): void {
  console.warn(`[hato-app] Dexie ${op} failed`, err);
}

const DURABLE_PERSIST_HANDLERS: {
  [K in ServerDurableEvent["type"]]?: (ev: Extract<ServerDurableEvent, { type: K }>) => Promise<unknown>;
} = {
  "message.created": (ev) => appDb.messages.put(ev.message),
  "message.updated": (ev) => appDb.messages.put(ev.message),
  "feed.item.created": (ev) => appDb.feed.put(ev.item),
  "feed.item.updated": (ev) => appDb.feed.put(ev.item),
  "library.item.upserted": (ev) => appDb.library.put(ev.item),
  "library.item.deleted": (ev) => appDb.library.delete(ev.id),
  "sticker.upserted": (ev) => appDb.stickers.put(ev.sticker),
  "sticker.deleted": (ev) => appDb.stickers.delete(ev.id),
};

export function persistDurableEvent(ev: ServerDurableEvent): void {
  const handler = DURABLE_PERSIST_HANDLERS[ev.type] as
    | ((event: ServerDurableEvent) => Promise<unknown>)
    | undefined;
  if (!handler) return;
  void handler(ev).catch((err) => logCacheError(`persist(${ev.type})`, err));
}

export function bulkPersistSnapshot(snap: {
  messages: AppMessage[];
  feedItems: AppFeedItem[];
  libraryItems: AppLibraryItem[];
  stickers: AppStickerItem[];
  currentSeq: number;
}): void {
  void setLastAckSeq(snap.currentSeq).catch((err) => logCacheError("setLastAckSeq", err));
  void appDb.messages.bulkPut(snap.messages).catch((err) => logCacheError("bulkPut(messages)", err));
  void appDb.feed.bulkPut(snap.feedItems).catch((err) => logCacheError("bulkPut(feed)", err));
  void appDb.library.bulkPut(snap.libraryItems).catch((err) => logCacheError("bulkPut(library)", err));
  void appDb.stickers.bulkPut(snap.stickers).catch((err) => logCacheError("bulkPut(stickers)", err));
}

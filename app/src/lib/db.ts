import Dexie, { type Table } from "dexie";
import type {
  AppFeedItem,
  AppLibraryItem,
  AppMessage,
  AppStickerItem,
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

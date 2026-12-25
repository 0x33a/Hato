import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deriveHybridIdentityKeypair,
  generateHybridIdentitySeed,
  hashPairingCodeHex,
} from "@hato/protocol";
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hato-app-repo-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLite schema v2 guard & AppRepo", () => {
  test("empty DB initializes with PRAGMA user_version = 2", () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, "fresh.db");
    const handle = openDatabase(dbPath);
    try {
      expect(getSchemaVersion(handle.sqlite)).toBe(CURRENT_SCHEMA_VERSION);
      expect(CURRENT_SCHEMA_VERSION).toBe(2);
    } finally {
      handle.close();
    }

    // Re-opening readonly succeeds when version matches 2.
    const ro = openDatabase(dbPath, { readonly: true });
    try {
      expect(getSchemaVersion(ro.sqlite)).toBe(2);
    } finally {
      ro.close();
    }
  });

  test("non-empty legacy DB (user_version = 0) fails fast in openDatabase()", () => {
    const dir = makeTmpDir();
    const legacyPath = join(dir, "legacy.db");
    const raw = new Database(legacyPath);
    raw.exec("CREATE TABLE owners (canonical_user_id TEXT PRIMARY KEY);");
    raw.close();

    expect(() => openDatabase(legacyPath)).toThrow(/migrate-app-v1\.ts/);
    expect(() => openDatabase(legacyPath, { readonly: true })).toThrow(/migrate-app-v1\.ts/);
  });

  test("pairing token atomic consumption, expiry, double-consume, and device revocation", () => {
    const handle = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(handle.db);
      const kp1 = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
      const kp2 = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
      const now = 1_798_000_000_000;
      const codeHash = hashPairingCodeHex("K7M9P2XQ");

      repo.app.createPairingToken({
        canonicalUserId: "owner_1",
        codeHash,
        label: "MacBook",
        expiresAt: now + 300_000,
        createdAt: now,
      });

      // Expired check
      const expired = repo.app.consumePairingTokenAndCreateDevice({
        codeHash,
        now: now + 400_000,
        device: {
          name: "MacBook",
          platform: "macos",
          ed25519Pk: "pk1",
          mldsa65Pk: "pq1",
          keyFingerprint: kp1.keyFingerprintHex,
        },
      });
      expect(expired).toEqual({ ok: false, reason: "expired" });

      // Valid consume
      const okRes = repo.app.consumePairingTokenAndCreateDevice({
        codeHash,
        now: now + 10_000,
        device: {
          name: "MacBook Pro",
          platform: "macos",
          appVersion: "0.1.0",
          ed25519Pk: "pk1",
          mldsa65Pk: "pq1",
          keyFingerprint: kp1.keyFingerprintHex,
        },
      });
      expect(okRes.ok).toBe(true);
      if (!okRes.ok) return;

      // Double consume fails
      const dup = repo.app.consumePairingTokenAndCreateDevice({
        codeHash,
        now: now + 11_000,
        device: {
          name: "Other",
          platform: "windows",
          ed25519Pk: "pk2",
          mldsa65Pk: "pq2",
          keyFingerprint: kp2.keyFingerprintHex,
        },
      });
      expect(dup).toEqual({ ok: false, reason: "consumed" });

      // List / update / ack / revoke
      expect(repo.app.listDevices("owner_1").length).toBe(1);
      repo.app.updateDevice(okRes.device.deviceId, { name: "Renamed Mac" });
      repo.app.updateDeviceAckSeq(okRes.device.deviceId, 42);
      repo.app.updateDeviceAckSeq(okRes.device.deviceId, 10); // monotonic MAX
      const updated = repo.app.getDeviceById(okRes.device.deviceId);
      expect(updated?.name).toBe("Renamed Mac");
      expect(updated?.lastAckSeq).toBe(42);

      expect(repo.app.revokeDevice(okRes.device.deviceId, now + 20_000)).toBe(true);
      expect(repo.app.revokeDevice(okRes.device.deviceId, now + 21_000)).toBe(false);
      expect(repo.app.listDevices("owner_1").length).toBe(0);
      expect(repo.app.listDevices("owner_1", { includeRevoked: true }).length).toBe(1);
    } finally {
      handle.close();
    }
  });

  test("app_events monotonic seq, replay, and pruning keep currentSeq stable", () => {
    const handle = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(handle.db);
      const t0 = 1_798_000_000_000;
      for (let i = 1; i <= 5; i++) {
        repo.app.appendEvent({
          canonicalUserId: "owner_1",
          eventType: "message.created",
          entityId: `m_${i}`,
          payloadJson: JSON.stringify({ idx: i }),
          createdAt: t0 + i * 1000,
        });
      }

      const replay = repo.app.listEventsAfterSeq("owner_1", 2);
      expect(replay.map((e) => e.seq)).toEqual([3, 4, 5]);

      const deleted = repo.app.pruneEvents("owner_1", {
        maxAgeMs: 999_999,
        maxKeepCount: 2,
        now: t0 + 10_000,
      });
      expect(deleted).toBe(3);

      const bounds = repo.app.getEventSeqBounds("owner_1");
      expect(bounds.currentSeq).toBe(5);
      expect(bounds.minRetainedSeq).toBe(4);

      // Even after deleting all events, currentSeq must not reset to 0.
      repo.app.pruneEvents("owner_1", { maxAgeMs: 0, maxKeepCount: 0, now: t0 + 20_000 });
      const afterAll = repo.app.getEventSeqBounds("owner_1");
      expect(afterAll.currentSeq).toBe(5);
      expect(afterAll.minRetainedSeq).toBe(6);
    } finally {
      handle.close();
    }
  });

  test("app_media idempotent registration and app_feed_items pagination/read/archive", () => {
    const handle = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(handle.db);
      const m1 = repo.app.registerMedia({
        canonicalUserId: "owner_1",
        kind: "image",
        filename: "pic.png",
        mimeType: "image/png",
        byteSize: 1234,
        sha256: "ABCDEF",
        localPath: "/tmp/pic.png",
        sourceType: "inbound",
        sourceId: "msg_1",
      });
      const m2 = repo.app.registerMedia({
        canonicalUserId: "owner_1",
        kind: "image",
        filename: "pic.png",
        mimeType: "image/png",
        byteSize: 1234,
        sha256: "abcdef",
        localPath: "/tmp/pic.png",
        sourceType: "inbound",
        sourceId: "msg_1",
      });
      expect(m2.id).toBe(m1.id);
      expect(repo.app.findMediaBySha256("owner_1", "ABCDEF")?.id).toBe(m1.id);
      expect(repo.app.listMediaBySource("owner_1", "inbound", "msg_1").length).toBe(1);

      const f1 = repo.app.createFeedItem({
        id: "feed_1",
        canonicalUserId: "owner_1",
        kind: "briefing",
        originChannel: "app",
        title: "Morning 1",
        summary: "sum 1",
        createdAt: 1000,
      });
      const f2 = repo.app.createFeedItem({
        id: "feed_2",
        canonicalUserId: "owner_1",
        kind: "reminder",
        originChannel: "qq",
        title: "Morning 2",
        summary: "sum 2",
        createdAt: 2000,
      });
      const f3 = repo.app.createFeedItem({
        id: "feed_3",
        canonicalUserId: "owner_1",
        kind: "task_delivery",
        originChannel: "tg",
        title: "Morning 3",
        summary: "sum 3",
        createdAt: 3000,
      });

      expect(repo.app.countUnreadFeed("owner_1")).toBe(3);

      const p1 = repo.app.listFeedItems("owner_1", { limit: 2 });
      expect(p1.items.map((x) => x.id)).toEqual([f3.id, f2.id]);
      expect(p1.hasMore).toBe(true);
      expect(p1.nextBeforeId).toBe(f2.id);

      const p2 = repo.app.listFeedItems("owner_1", { limit: 2, beforeId: p1.nextBeforeId! });
      expect(p2.items.map((x) => x.id)).toEqual([f1.id]);
      expect(p2.hasMore).toBe(false);

      expect(repo.app.markAllFeedRead("owner_1", 2500)).toBe(2);
      expect(repo.app.countUnreadFeed("owner_1")).toBe(1);

      expect(repo.app.setFeedArchived("owner_1", f3.id, true)).toBe(true);
      expect(repo.app.countUnreadFeed("owner_1")).toBe(0);
      expect(repo.app.listFeedItems("owner_1", { filter: "archived" }).items.map((x) => x.id)).toEqual([f3.id]);
    } finally {
      handle.close();
    }
  });
});

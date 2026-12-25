import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrateAppV1, type MigrateAppV1Report } from "../scripts/migrate-app-v1.js";
import { getSchemaVersion, openDatabase } from "../src/db/client.js";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hato-mig-v1-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createLegacyFixture(rootDir: string) {
  const mediaDir = join(rootDir, "media");
  const scriptsDir = join(rootDir, "user-scripts");
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });

  const msgFile = join(mediaDir, "inbound.png");
  const missingFile = join(mediaDir, "deleted.png");
  const stickerFile = join(mediaDir, "stk.webp");
  const noteFile = join(mediaDir, "note.png");
  writeFileSync(msgFile, Buffer.from("fake-png-content-1"));
  writeFileSync(stickerFile, Buffer.from("fake-webp-content-2"));
  writeFileSync(noteFile, Buffer.from("fake-note-img-3"));

  const legacyScript = join(scriptsDir, "notify.sh");
  writeFileSync(
    legacyScript,
    `#!/usr/bin/env bash\ncurl -X POST http://127.0.0.1:3820/api/internal/events -d '{"channel": "web", "title": "hi"}'\n`,
  );

  const configPath = join(rootDir, "hato.toml");
  writeFileSync(
    configPath,
    `# Main Hato config\n[owner]\nname = "owner"\nproactive_channel = "web"\ntimezone = "Asia/Shanghai"\n`,
  );

  const dbPath = join(rootDir, "hato.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE owners (
      canonical_user_id TEXT PRIMARY KEY,
      tg_user_id TEXT,
      qq_open_id TEXT,
      timezone TEXT NOT NULL,
      proactive_channel TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE raw_messages (
      id TEXT PRIMARY KEY,
      canonical_user_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      platform_msg_id TEXT,
      reply_to_id TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE tickets (
      id TEXT PRIMARY KEY,
      canonical_user_id TEXT NOT NULL,
      status TEXT NOT NULL,
      backend TEXT NOT NULL,
      brief_title TEXT NOT NULL,
      context_id TEXT,
      context_from_msg_id TEXT,
      context_to_msg_id TEXT,
      max_lookback_msg_id TEXT,
      external_session_id TEXT,
      progress_note TEXT,
      origin_channel TEXT NOT NULL,
      mandate_json TEXT,
      model_snapshot_json TEXT,
      result_json TEXT,
      workspace_expires_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE script_registry (
      id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL,
      name TEXT NOT NULL,
      script_path TEXT NOT NULL,
      cron_expr TEXT NOT NULL,
      notify_channel TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      required_secrets_json TEXT NOT NULL DEFAULT '[]',
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE open_loops (
      id TEXT PRIMARY KEY,
      canonical_user_id TEXT NOT NULL,
      content TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      notify_channel TEXT NOT NULL,
      status TEXT NOT NULL,
      unanswered_streak INTEGER NOT NULL DEFAULT 0,
      source_msg_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE config_audit_logs (
      id TEXT PRIMARY KEY,
      canonical_user_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      channel TEXT NOT NULL,
      ticket_id TEXT,
      tier INTEGER NOT NULL,
      action TEXT NOT NULL,
      summary TEXT NOT NULL,
      diff_json TEXT NOT NULL DEFAULT '[]',
      backup_path TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE stickers (
      id TEXT PRIMARY KEY,
      canonical_user_id TEXT NOT NULL,
      source TEXT NOT NULL,
      set_name TEXT,
      emoji TEXT,
      tg_file_id TEXT,
      tg_file_unique_id TEXT,
      local_path TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'image/webp',
      sha256 TEXT NOT NULL,
      is_animated INTEGER NOT NULL DEFAULT 0,
      caption TEXT NOT NULL DEFAULT '',
      emotions_json TEXT NOT NULL DEFAULT '[]',
      scenes_json TEXT NOT NULL DEFAULT '[]',
      style TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      error_message TEXT,
      use_count INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE notebook_entries (
      id TEXT PRIMARY KEY,
      canonical_user_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL,
      reason TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      content TEXT NOT NULL DEFAULT '',
      image_path TEXT,
      image_mime_type TEXT,
      image_sha256 TEXT,
      memory_provider TEXT,
      memory_vault_id TEXT,
      external_memory_id TEXT,
      index_status TEXT NOT NULL DEFAULT 'local_only',
      index_error TEXT,
      access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    INSERT INTO owners VALUES ('owner', NULL, NULL, 'Asia/Shanghai', 'web', 1000);
    INSERT INTO raw_messages VALUES (
      'msg_1', 'owner', 'web', 'pm_1', NULL, 'user', 'hello',
      '${JSON.stringify([{ type: "image", localPath: msgFile, mimeType: "image/png" }, { type: "image", localPath: missingFile, mimeType: "image/png" }])}',
      1001
    );
    INSERT INTO raw_messages VALUES ('msg_2', 'owner', 'qq', 'pm_2', 'msg_1', 'assistant', 'reply', '[]', 1002);
    INSERT INTO tickets VALUES (
      't_1', 'owner', 'awaiting_confirm', 'builtin-pi', 'send file',
      NULL, NULL, NULL, NULL, NULL, NULL, 'web', NULL, NULL,
      '${JSON.stringify({ kind: "send_env_file", payload: { channel: "web", file: "x" } })}',
      NULL, 1003, 1003
    );
    INSERT INTO script_registry VALUES ('sc_1', 't_1', 'notify', '${legacyScript}', '0 9 * * *', 'web', 1, '[]', 0, 1004, 1004);
    INSERT INTO open_loops VALUES ('ol_1', 'owner', 'follow up', 2000, 'web', 'pending', 0, 'msg_1', 1005);
    INSERT INTO config_audit_logs VALUES ('ca_1', 'owner', 'owner', 'web', 't_1', 2, 'update', 'changed', '[]', NULL, 'ok', 1006);
    INSERT INTO stickers VALUES ('stk_1', 'owner', 'user_send', NULL, NULL, NULL, NULL, '${stickerFile}', 'image/webp', 'abc123', 0, 'hi', '[]', '[]', '', 'ready', NULL, 0, NULL, 1007, 1007);
    INSERT INTO notebook_entries VALUES ('nb_1', 'owner', 'art', 'sum', 'reason', '[]', 'body', '${noteFile}', 'image/png', NULL, NULL, NULL, NULL, 'local_only', NULL, 0, NULL, 1008, 1008);
  `);
  db.close();

  return { dbPath, configPath, scriptsDir, backupDir: join(rootDir, "backups"), msgFile, missingFile };
}

describe("scripts/migrate-app-v1.ts", () => {
  test("CLI --help exits 0 and documents options", () => {
    const proc = Bun.spawnSync({
      cmd: ["bun", "scripts/migrate-app-v1.ts", "--help"],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toContain("--dry-run");
    expect(proc.stdout.toString()).toContain("--scan-scripts");
  });

  test("dry-run leaves DB and config untouched and reports warnings", () => {
    const dir = makeTmpDir();
    const fix = createLegacyFixture(dir);

    const proc = Bun.spawnSync({
      cmd: [
        "bun",
        "scripts/migrate-app-v1.ts",
        "--db",
        fix.dbPath,
        "--config",
        fix.configPath,
        "--scan-scripts",
        fix.scriptsDir,
        "--dry-run",
      ],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const report = JSON.parse(proc.stdout.toString()) as MigrateAppV1Report;
    expect(report.dryRun).toBe(true);
    expect(report.beforeUserVersion).toBe(0);
    expect(report.afterUserVersion).toBe(0);
    expect(report.migratedRows).toEqual({
      rawMessages: 1,
      tickets: 1,
      ticketConfirmPayloads: 1,
      scriptRegistry: 1,
      openLoops: 1,
      configAuditLogs: 1,
      owners: 1,
    });
    expect(report.appMediaBackfilled).toEqual({ messages: 1, stickers: 1, notebook: 1 });
    expect(report.missingMediaFiles).toContain(fix.missingFile);
    expect(report.scriptWarnings.length).toBe(1);
    expect(report.configUpdated).toBe(true);

    // Config must still have "web" after dry-run
    expect(readFileSync(fix.configPath, "utf8")).toContain('proactive_channel = "web"');
    // DB must still fail openDatabase() guard
    expect(() => openDatabase(fix.dbPath)).toThrow(/migrate-app-v1\.ts/);
  });

  test("transaction failure rolls back cleanly without modifying DB", () => {
    const dir = makeTmpDir();
    const fix = createLegacyFixture(dir);

    expect(() =>
      runMigrateAppV1({
        dbPath: fix.dbPath,
        configPath: fix.configPath,
        skipBackup: true,
        __failBeforeCommitForTest: true,
      }),
    ).toThrow(/Simulated failure before COMMIT/);

    const check = new Database(fix.dbPath, { readonly: true });
    try {
      const uv = check.query<{ user_version: number }, []>("PRAGMA user_version").get();
      expect(uv?.user_version).toBe(0);
      const webCnt = check.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM raw_messages WHERE channel = 'web'").get();
      expect(webCnt?.cnt).toBe(1);
    } finally {
      check.close();
    }
    expect(readFileSync(fix.configPath, "utf8")).toContain('proactive_channel = "web"');
  });

  test("full migration creates backup, migrates all 6 tables + media, passes openDatabase(), and is idempotent", () => {
    const dir = makeTmpDir();
    const fix = createLegacyFixture(dir);

    const proc = Bun.spawnSync({
      cmd: [
        "bun",
        "scripts/migrate-app-v1.ts",
        "--db",
        fix.dbPath,
        "--config",
        fix.configPath,
        "--backup-dir",
        fix.backupDir,
        "--scan-scripts",
        fix.scriptsDir,
      ],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const report = JSON.parse(proc.stdout.toString()) as MigrateAppV1Report;
    expect(report.alreadyMigrated).toBe(false);
    expect(report.beforeUserVersion).toBe(0);
    expect(report.afterUserVersion).toBe(2);
    expect(report.backupPath && existsSync(report.backupPath)).toBe(true);
    expect(report.appMediaBackfilled).toEqual({ messages: 1, stickers: 1, notebook: 1 });
    expect(report.missingMediaFiles).toContain(fix.missingFile);
    expect(report.configUpdated).toBe(true);

    // Config rewritten cleanly preserving comment
    const updatedCfg = readFileSync(fix.configPath, "utf8");
    expect(updatedCfg).toContain("# Main Hato config");
    expect(updatedCfg).toContain('proactive_channel = "app"');
    expect(updatedCfg).not.toContain('proactive_channel = "web"');

    // Runtime openDatabase() now succeeds and reports user_version = 2
    const handle = openDatabase(fix.dbPath);
    try {
      expect(getSchemaVersion(handle.sqlite)).toBe(2);
      const t = handle.sqlite.query<{ origin_channel: string; result_json: string }, []>("SELECT origin_channel, result_json FROM tickets WHERE id = 't_1'").get();
      expect(t?.origin_channel).toBe("app");
      expect(JSON.parse(t!.result_json).payload.channel).toBe("app");

      // Attachment JSON updated with mediaId while missing file untouched
      const m = handle.sqlite.query<{ channel: string; attachments_json: string }, []>("SELECT channel, attachments_json FROM raw_messages WHERE id = 'msg_1'").get();
      expect(m?.channel).toBe("app");
      const atts = JSON.parse(m!.attachments_json) as Array<Record<string, unknown>>;
      expect(typeof atts[0]?.mediaId).toBe("string");
      expect(atts[1]?.mediaId).toBeUndefined();

      // Reply chain preserved intact
      const r2 = handle.sqlite.query<{ reply_to_id: string }, []>("SELECT reply_to_id FROM raw_messages WHERE id = 'msg_2'").get();
      expect(r2?.reply_to_id).toBe("msg_1");
    } finally {
      handle.close();
    }

    // Re-running is strictly idempotent
    const second = runMigrateAppV1({
      dbPath: fix.dbPath,
      configPath: fix.configPath,
      skipBackup: true,
    });
    expect(second.alreadyMigrated).toBe(true);
    expect(second.appMediaBackfilled).toEqual({ messages: 0, stickers: 0, notebook: 0 });
  });
});

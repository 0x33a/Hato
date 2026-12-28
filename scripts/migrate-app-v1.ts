#!/usr/bin/env bun
/**
 * External sidecar migration script: Hato v0.1.x -> App v1 (SQLite schema v2).
 * Zero third-party npm dependencies (uses only bun:sqlite and node:* builtins).
 */
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";

const TARGET_SCHEMA_VERSION = 2;

const APP_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS app_devices (
  device_id TEXT PRIMARY KEY,
  canonical_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  app_version TEXT NOT NULL DEFAULT '',
  suite TEXT NOT NULL DEFAULT 'hybrid-pqc-v1',
  ed25519_pk TEXT NOT NULL,
  mldsa65_pk TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL UNIQUE,
  push_token TEXT,
  last_ack_seq INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_app_devices_user ON app_devices (canonical_user_id, revoked_at);

CREATE TABLE IF NOT EXISTS app_pairing_tokens (
  id TEXT PRIMARY KEY,
  canonical_user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'console',
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  consumed_device_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_pairing_exp ON app_pairing_tokens (expires_at);

CREATE TABLE IF NOT EXISTS app_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  canonical_user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT 'main',
  event_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_events_user_seq ON app_events (canonical_user_id, seq);
CREATE INDEX IF NOT EXISTS idx_app_events_created ON app_events (created_at);

CREATE TABLE IF NOT EXISTS app_media (
  id TEXT PRIMARY KEY,
  canonical_user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  duration_ms INTEGER,
  local_path TEXT NOT NULL,
  thumb_path TEXT,
  source_type TEXT NOT NULL,
  source_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_media_user_source ON app_media (canonical_user_id, source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_app_media_sha256 ON app_media (canonical_user_id, sha256);

CREATE TABLE IF NOT EXISTS app_feed_items (
  id TEXT PRIMARY KEY,
  canonical_user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  origin_channel TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  body_md TEXT NOT NULL DEFAULT '',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  source_ref_type TEXT,
  source_ref_id TEXT,
  related_msg_id TEXT,
  read_at INTEGER,
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_feed_user_time ON app_feed_items (canonical_user_id, archived_at, created_at DESC);
`;

export interface ScriptWarning {
  file: string;
  line: number;
  snippet: string;
}

export interface MigrateAppV1Options {
  dbPath: string;
  configPath?: string;
  dataDir?: string;
  backupDir?: string;
  skipBackup?: boolean;
  scanScriptDirs?: string[];
  dryRun?: boolean;
  allowLive?: boolean;
  /** Internal test hook: inject an error inside transaction before COMMIT to verify rollback. */
  __failBeforeCommitForTest?: boolean;
}

export interface MigrateAppV1Report {
  dryRun: boolean;
  alreadyMigrated: boolean;
  backupPath: string | null;
  beforeUserVersion: number;
  afterUserVersion: number;
  migratedRows: {
    rawMessages: number;
    tickets: number;
    ticketConfirmPayloads: number;
    scriptRegistry: number;
    openLoops: number;
    configAuditLogs: number;
    owners: number;
  };
  appMediaBackfilled: {
    messages: number;
    stickers: number;
    notebook: number;
  };
  missingMediaFiles: string[];
  configUpdated: boolean;
  configHints: string[];
  scriptWarnings: ScriptWarning[];
}

const WEB_CHANNEL_TABLES: ReadonlyArray<{
  table: string;
  column: string;
  key: keyof Omit<MigrateAppV1Report["migratedRows"], "ticketConfirmPayloads">;
}> = [
  { table: "raw_messages", column: "channel", key: "rawMessages" },
  { table: "tickets", column: "origin_channel", key: "tickets" },
  { table: "script_registry", column: "notify_channel", key: "scriptRegistry" },
  { table: "open_loops", column: "notify_channel", key: "openLoops" },
  { table: "config_audit_logs", column: "channel", key: "configAuditLogs" },
  { table: "owners", column: "proactive_channel", key: "owners" },
];

function makeMediaId(): string {
  return `med_${Date.now().toString(36)}_${randomBytes(6).toString("hex")}`;
}

const SENSITIVE_DIRS = new Set([".ssh", ".codex", ".claude", ".gemini", ".aws", ".gnupg"]);
const AUTH_JSON_PARENT_DIRS = new Set([".codex", ".claude", ".gemini", ".hato", ".config"]);

function isSensitiveMigrationPath(filePath: string): boolean {
  const candidates = [resolve(filePath)];
  try {
    if (existsSync(candidates[0]!)) {
      const real = realpathSync(candidates[0]!);
      if (real !== candidates[0]) candidates.push(real);
    }
  } catch {
    // ignore realpath errors
  }
  for (const candidate of candidates) {
    const lower = basename(candidate).toLowerCase();
    const segments = candidate.split(/[/\\]+/).map((s) => s.toLowerCase());
    const parentSegments = segments.slice(0, -1);
    if (
      lower === ".env" ||
      lower.startsWith(".env.") ||
      lower === "hato.toml" ||
      lower.startsWith("hato.toml.") ||
      lower === "models.toml" ||
      lower.startsWith("models.toml.") ||
      lower === "mcp.toml" ||
      lower.startsWith("mcp.toml.") ||
      lower === "antigravity-oauth-token" ||
      lower.startsWith("antigravity-oauth-token.") ||
      lower === "id_rsa" ||
      lower.startsWith("id_rsa.") ||
      lower === "id_ed25519" ||
      lower.startsWith("id_ed25519.") ||
      lower === "id_ecdsa" ||
      lower.startsWith("id_ecdsa.") ||
      lower === "id_dsa" ||
      lower.startsWith("id_dsa.") ||
      lower === "server-identity.key" ||
      lower === ".credentials.json" ||
      lower === "oauth_creds.json" ||
      (lower === "credentials.json" && parentSegments.some((s) => s.length > 1 && s.startsWith("."))) ||
      (lower === "auth.json" && parentSegments.some((s) => AUTH_JSON_PARENT_DIRS.has(s))) ||
      lower.endsWith(".key") ||
      lower.endsWith(".pem") ||
      lower.endsWith(".p12") ||
      lower.endsWith(".pfx") ||
      lower.endsWith(".db") ||
      lower.endsWith(".db-wal") ||
      lower.endsWith(".db-shm") ||
      lower.endsWith(".sqlite") ||
      lower.endsWith(".sqlite3") ||
      lower.endsWith(".bak")
    ) {
      return true;
    }
    if (segments.some((s) => SENSITIVE_DIRS.has(s))) return true;
  }
  return false;
}

function resolveCandidateRoots(opts: { dbPath: string; configPath?: string; dataDir?: string }): string[] {
  const roots: string[] = [];
  const push = (p?: string) => {
    if (!p) return;
    const abs = resolve(p);
    if (!roots.includes(abs)) roots.push(abs);
  };
  push(opts.dataDir);
  push(dirname(opts.dbPath));
  push(dirname(dirname(opts.dbPath)));
  if (opts.configPath) push(dirname(resolve(opts.configPath)));
  push(process.cwd());
  return roots;
}

function resolveExistingRegularFile(rawPath: string, roots: string[]): string | null {
  const candidates = isAbsolute(rawPath) ? [rawPath] : roots.map((r) => resolve(r, rawPath));
  for (const c of candidates) {
    if (!existsSync(c)) continue;
    try {
      if (statSync(c).isFile()) return c;
    } catch {
      continue;
    }
  }
  return null;
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(name);
  return Boolean(row);
}

function inferMimeFromPath(filePath: string, fallback = "application/octet-stream"): string {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".ogg":
      return "audio/ogg";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".m4a":
      return "audio/mp4";
    case ".mp4":
      return "video/mp4";
    case ".pdf":
      return "application/pdf";
    case ".txt":
    case ".log":
      return "text/plain";
    case ".json":
      return "application/json";
    case ".md":
      return "text/markdown";
    default:
      return fallback;
  }
}

function inferMediaKind(mimeType: string, rawType?: string): string {
  const t = (rawType ?? "").toLowerCase();
  if (t === "sticker") return "sticker";
  if (t === "audio" || t === "voice" || mimeType.startsWith("audio/")) return "audio";
  if (mimeType === "image/gif") return "gif";
  if (t === "image" || t === "photo" || mimeType.startsWith("image/")) return "image";
  return "file";
}

function hashFileSha256(filePath: string): { sha256: string; byteSize: number } {
  const buf = readFileSync(filePath);
  return {
    sha256: createHash("sha256").update(buf).digest("hex"),
    byteSize: buf.byteLength,
  };
}

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

const CONFIRM_NESTED_KEYS = ["payload", "confirm_payload", "sensitive_file_confirm", "self_config_confirm"] as const;

function updateTicketConfirmPayload(raw: string): { updated: string; changed: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { updated: raw, changed: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { updated: raw, changed: false };
  }
  const obj = parsed as Record<string, unknown>;
  let changed = false;

  if (obj.channel === "web") {
    obj.channel = "app";
    changed = true;
  }
  for (const key of CONFIRM_NESTED_KEYS) {
    const nested = obj[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const rec = nested as Record<string, unknown>;
      if (rec.channel === "web") {
        rec.channel = "app";
        changed = true;
      }
    }
  }
  if (!changed) return { updated: raw, changed: false };
  return { updated: JSON.stringify(obj), changed: true };
}

function inspectConfig(configPath: string, apply: boolean): { updated: boolean; hints: string[] } {
  const hints: string[] = [];
  if (!existsSync(configPath)) {
    hints.push(`Config file not found: ${configPath}`);
    return { updated: false, hints };
  }

  const targetPath = realpathSync(configPath);
  const original = readFileSync(targetPath, "utf8");
  const lines = original.split(/\r?\n/);
  let currentSection = "";
  let hasAppSection = false;
  let hasConsoleSection = false;
  let changed = false;

  const nextLines = lines.map((line) => {
    const sectionMatch = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (sectionMatch) {
      currentSection = sectionMatch[1]!.trim();
      if (currentSection === "app") hasAppSection = true;
      if (currentSection === "console" || currentSection === "web.console") hasConsoleSection = true;
      return line;
    }
    if (currentSection === "owner") {
      const m = /^(\s*proactive_channel\s*=\s*)(["'])web\2(.*)$/.exec(line);
      if (m) {
        changed = true;
        return `${m[1]}${m[2]}app${m[2]}${m[3]}`;
      }
    }
    if (currentSection === "web.console") {
      const pm = /^(\s*port\s*=\s*)3820(\s*(?:#.*)?)$/.exec(line);
      if (pm) {
        changed = true;
        return `${pm[1]}3821${pm[2]}`;
      }
    }
    return line;
  });

  if (!hasAppSection) {
    hints.push("Add [app] section (listen = \"127.0.0.1:3820\", public_url, trusted_proxies) to hato.toml before public exposure.");
  }
  if (!hasConsoleSection) {
    hints.push("Add [web.console] section (host = \"127.0.0.1\", port = 3821) to keep Console isolated on trusted network.");
  }

  if (changed && apply) {
    const eol = original.includes("\r\n") ? "\r\n" : "\n";
    const mode = statSync(targetPath).mode & 0o777;
    const backupPath = `${targetPath}.bak.${new Date().toISOString().replace(/[:.]/g, "-")}`;
    copyFileSync(targetPath, backupPath);
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
    let fd: number | null = null;
    try {
      fd = openSync(tmpPath, "w", mode);
      writeFileSync(fd, nextLines.join(eol), "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(tmpPath, targetPath);
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  return { updated: changed, hints };
}

function collectFilesRecursive(dir: string, out: string[], depth = 0): void {
  if (depth > 5 || !existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === ".git" || name === "dist") continue;
    const full = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      collectFilesRecursive(full, out, depth + 1);
    } else if (st.isFile() && st.size <= 512 * 1024) {
      const ext = extname(name).toLowerCase();
      if ([".sh", ".py", ".ts", ".js", ".mjs", ".cjs", ".rb", ".go", ".toml", ".json", ""].includes(ext)) {
        out.push(full);
      }
    }
  }
}

function scanScriptsForWebChannel(paths: string[]): ScriptWarning[] {
  const warnings: ScriptWarning[] = [];
  const seenFiles = new Set<string>();
  const files: string[] = [];

  for (const p of paths) {
    const abs = resolve(p);
    if (!existsSync(abs)) continue;
    try {
      const st = statSync(abs);
      if (st.isFile()) {
        if (!seenFiles.has(abs)) {
          seenFiles.add(abs);
          files.push(abs);
        }
      } else if (st.isDirectory()) {
        const sub: string[] = [];
        collectFilesRecursive(abs, sub);
        for (const f of sub) {
          if (!seenFiles.has(f)) {
            seenFiles.add(f);
            files.push(f);
          }
        }
      }
    } catch {
      continue;
    }
  }

  const webChannelRe = /["']channel["']\s*:\s*["']web["']|\bchannel\s*=\s*["']?web["']?/i;
  for (const file of files) {
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (!content.includes("/api/internal/events") && !content.includes("internal/events")) continue;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (webChannelRe.test(line)) {
        warnings.push({
          file,
          line: i + 1,
          snippet: line.trim().slice(0, 160),
        });
      }
    }
  }
  return warnings;
}

function assertBackupQuickCheck(backupPath: string): void {
  const bdb = new Database(backupPath, { readonly: true });
  try {
    const res = bdb.query<{ quick_check: string }, []>("PRAGMA quick_check").get();
    if (res?.quick_check !== "ok") {
      throw new Error(`Backup integrity check failed for ${backupPath}: ${res?.quick_check ?? "unknown"}`);
    }
  } finally {
    bdb.close();
  }
}

export function runMigrateAppV1(opts: MigrateAppV1Options): MigrateAppV1Report {
  const dbPath = resolve(opts.dbPath);
  if (!existsSync(dbPath)) {
    throw new Error(`Database file not found: ${dbPath}`);
  }

  const dryRun = Boolean(opts.dryRun);
  const missingMediaFiles: string[] = [];
  const report: MigrateAppV1Report = {
    dryRun,
    alreadyMigrated: false,
    backupPath: null,
    beforeUserVersion: 0,
    afterUserVersion: 0,
    migratedRows: {
      rawMessages: 0,
      tickets: 0,
      ticketConfirmPayloads: 0,
      scriptRegistry: 0,
      openLoops: 0,
      configAuditLogs: 0,
      owners: 0,
    },
    appMediaBackfilled: {
      messages: 0,
      stickers: 0,
      notebook: 0,
    },
    missingMediaFiles,
    configUpdated: false,
    configHints: [],
    scriptWarnings: [],
  };

  const scriptPathsToScan = [...(opts.scanScriptDirs ?? [])];
  const candidateRoots = resolveCandidateRoots({
    dbPath,
    configPath: opts.configPath,
    dataDir: opts.dataDir,
  });

  // Open read-only first to inspect state and collect script paths safely.
  const probeDb = new Database(dbPath, { readonly: true });
  let hasPendingMedia = false;
  try {
    const vRow = probeDb.query<{ user_version: number }, []>("PRAGMA user_version").get();
    report.beforeUserVersion = Number(vRow?.user_version ?? 0);
    if (report.beforeUserVersion > TARGET_SCHEMA_VERSION) {
      throw new Error(
        `Database user_version (${report.beforeUserVersion}) is newer than target schema version (${TARGET_SCHEMA_VERSION}); refusing to downgrade.`,
      );
    }

    for (const spec of WEB_CHANNEL_TABLES) {
      if (!tableExists(probeDb, spec.table)) continue;
      const cRow = probeDb
        .query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM "${spec.table}" WHERE "${spec.column}" = 'web'`)
        .get();
      report.migratedRows[spec.key] = Number(cRow?.cnt ?? 0);
    }

    if (tableExists(probeDb, "tickets")) {
      const confirmRows = probeDb
        .query<{ id: string; result_json: string }, []>(
          "SELECT id, result_json FROM tickets WHERE status = 'awaiting_confirm' AND result_json IS NOT NULL",
        )
        .all();
      for (const r of confirmRows) {
        if (updateTicketConfirmPayload(r.result_json).changed) {
          report.migratedRows.ticketConfirmPayloads += 1;
        }
      }
    }

    if (tableExists(probeDb, "script_registry")) {
      const sRows = probeDb
        .query<{ script_path: string }, []>("SELECT script_path FROM script_registry")
        .all();
      for (const r of sRows) {
        if (!r.script_path) continue;
        const resolvedScript = resolveExistingRegularFile(r.script_path, candidateRoots);
        scriptPathsToScan.push(resolvedScript ?? r.script_path);
      }
    }

    const hasAppMediaTable = tableExists(probeDb, "app_media");
    const hasExistingMessageMedia = (sourceId: string, sha256: string): boolean => {
      if (!hasAppMediaTable) return false;
      const row = probeDb
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM app_media WHERE source_type IN ('message', 'inbound') AND source_id = ? AND sha256 = ? LIMIT 1",
        )
        .get(sourceId, sha256.toLowerCase());
      return Boolean(row);
    };
    const hasExistingMedia = (sourceType: string, sourceId: string, sha256: string): boolean => {
      if (!hasAppMediaTable) return false;
      const row = probeDb
        .query<{ id: string }, [string, string, string]>(
          "SELECT id FROM app_media WHERE source_type = ? AND source_id = ? AND sha256 = ? LIMIT 1",
        )
        .get(sourceType, sourceId, sha256.toLowerCase());
      return Boolean(row);
    };

    if (tableExists(probeDb, "raw_messages")) {
      const msgRows = probeDb
        .query<{ id: string; attachments_json: string }, []>(
          "SELECT id, attachments_json FROM raw_messages WHERE attachments_json IS NOT NULL AND attachments_json != '[]'",
        )
        .all();
      for (const r of msgRows) {
        let list: unknown;
        try {
          list = JSON.parse(r.attachments_json);
        } catch {
          continue;
        }
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const att = item as Record<string, unknown>;
          if (typeof att.mediaId === "string" && att.mediaId.trim()) continue;
          const lp = typeof att.localPath === "string" ? att.localPath.trim() : "";
          if (!lp) continue;
          const resolvedLp = resolveExistingRegularFile(lp, candidateRoots);
          if (!resolvedLp) {
            missingMediaFiles.push(lp);
            continue;
          }
          if (isSensitiveMigrationPath(resolvedLp)) continue;
          const { sha256 } = hashFileSha256(resolvedLp);
          if (!hasExistingMessageMedia(r.id, sha256)) {
            report.appMediaBackfilled.messages += 1;
            hasPendingMedia = true;
          } else {
            // Existing app_media row without mediaId reference in raw_messages still needs backfill.
            hasPendingMedia = true;
          }
        }
      }
    }

    if (tableExists(probeDb, "stickers")) {
      const stkRows = probeDb
        .query<{ id: string; local_path: string; sha256: string }, []>(
          "SELECT id, local_path, sha256 FROM stickers",
        )
        .all();
      for (const r of stkRows) {
        const lp = r.local_path?.trim();
        if (!lp) continue;
        const resolvedLp = resolveExistingRegularFile(lp, candidateRoots);
        if (!resolvedLp) {
          missingMediaFiles.push(lp);
          continue;
        }
        if (isSensitiveMigrationPath(resolvedLp)) continue;
        if (!hasExistingMedia("sticker", r.id, r.sha256)) {
          report.appMediaBackfilled.stickers += 1;
          hasPendingMedia = true;
        }
      }
    }

    if (tableExists(probeDb, "notebook_entries")) {
      const nbRows = probeDb
        .query<{ id: string; image_path: string; image_sha256: string | null }, []>(
          "SELECT id, image_path, image_sha256 FROM notebook_entries WHERE image_path IS NOT NULL AND image_path != ''",
        )
        .all();
      for (const r of nbRows) {
        const lp = r.image_path.trim();
        const resolvedLp = resolveExistingRegularFile(lp, candidateRoots);
        if (!resolvedLp) {
          missingMediaFiles.push(lp);
          continue;
        }
        if (isSensitiveMigrationPath(resolvedLp)) continue;
        const sha = r.image_sha256?.trim() || hashFileSha256(resolvedLp).sha256;
        if (!hasExistingMedia("notebook", r.id, sha)) {
          report.appMediaBackfilled.notebook += 1;
          hasPendingMedia = true;
        }
      }
    }
  } finally {
    probeDb.close();
  }

  report.scriptWarnings = scanScriptsForWebChannel(scriptPathsToScan);

  const webRowTotal =
    report.migratedRows.rawMessages +
    report.migratedRows.tickets +
    report.migratedRows.ticketConfirmPayloads +
    report.migratedRows.scriptRegistry +
    report.migratedRows.openLoops +
    report.migratedRows.configAuditLogs +
    report.migratedRows.owners;

  const configProbe = opts.configPath ? inspectConfig(resolve(opts.configPath), false) : { updated: false, hints: [] };
  report.configUpdated = configProbe.updated;
  report.configHints = configProbe.hints;

  const requiredSchemaPresent = (() => {
    const checkDb = new Database(dbPath, { readonly: true });
    try {
      const hasTables = ["app_devices", "app_pairing_tokens", "app_events", "app_media", "app_feed_items"].every((t) =>
        tableExists(checkDb, t),
      );
      if (!hasTables) return false;
      if (tableExists(checkDb, "raw_messages")) {
        const idx = checkDb
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_raw_messages_app_client_msg'",
          )
          .get();
        if (!idx) return false;
      }
      return true;
    } finally {
      checkDb.close();
    }
  })();

  if (
    report.beforeUserVersion === TARGET_SCHEMA_VERSION &&
    requiredSchemaPresent &&
    webRowTotal === 0 &&
    !hasPendingMedia &&
    !configProbe.updated
  ) {
    report.alreadyMigrated = true;
    report.afterUserVersion = TARGET_SCHEMA_VERSION;
    return report;
  }

  if (dryRun) {
    report.afterUserVersion = report.beforeUserVersion;
    return report;
  }

  // Backup step (VACUUM INTO) before modifying DB
  const rwDb = new Database(dbPath);
  rwDb.exec("PRAGMA busy_timeout = 5000;");

  if (!opts.allowLive) {
    // Verify we can acquire an immediate write lock cleanly without contending with a live service.
    try {
      rwDb.exec("BEGIN IMMEDIATE; ROLLBACK;");
    } catch (err) {
      rwDb.close();
      throw new Error(
        `Database appears to be locked by a live process. Stop Hato before migrating (or pass --allow-live). Cause: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  try {
    if (!opts.skipBackup) {
      const backupDir = resolve(opts.backupDir ?? join(dirname(dbPath), "backups"));
      mkdirSync(backupDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const backupPath = join(backupDir, `pre-migrate-app-v1-${ts}.db`);
      rwDb.exec(`VACUUM INTO ${sqlStringLiteral(backupPath)};`);
      assertBackupQuickCheck(backupPath);
      report.backupPath = backupPath;
    }

    // Reset counts to reflect exact applied mutations.
    report.appMediaBackfilled = { messages: 0, stickers: 0, notebook: 0 };
    const appliedMissing = new Set<string>();

    rwDb.exec("BEGIN IMMEDIATE;");
    try {
      // Step 1: Create App v1 tables & indexes.
      rwDb.exec(APP_TABLES_SQL);

      // Step 2–5: Convert legacy 'web' channel values -> 'app'.
      for (const spec of WEB_CHANNEL_TABLES) {
        if (!tableExists(rwDb, spec.table)) continue;
        const res = rwDb
          .query(`UPDATE "${spec.table}" SET "${spec.column}" = 'app' WHERE "${spec.column}" = 'web'`)
          .run();
        report.migratedRows[spec.key] = Number(res.changes ?? 0);
      }

      if (tableExists(rwDb, "raw_messages")) {
        const dups = rwDb
          .query<{ canonical_user_id: string; platform_msg_id: string; cnt: number }, []>(
            "SELECT canonical_user_id, platform_msg_id, COUNT(*) AS cnt FROM raw_messages WHERE channel = 'app' AND role = 'user' AND platform_msg_id IS NOT NULL GROUP BY canonical_user_id, platform_msg_id HAVING cnt > 1 LIMIT 5",
          )
          .all();
        if (dups.length > 0) {
          throw new Error(
            `Duplicate (canonical_user_id, platform_msg_id) rows found in raw_messages for channel='app': ${dups.map((d) => `${d.canonical_user_id}/${d.platform_msg_id} (x${d.cnt})`).join(", ")}. Reconcile duplicates before creating unique index.`,
          );
        }
        rwDb.exec(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_raw_messages_app_client_msg ON raw_messages (canonical_user_id, platform_msg_id) WHERE channel = 'app' AND role = 'user' AND platform_msg_id IS NOT NULL;",
        );
      }

      if (tableExists(rwDb, "tickets")) {
        let confirmUpdated = 0;
        const rows = rwDb
          .query<{ id: string; result_json: string }, []>(
            "SELECT id, result_json FROM tickets WHERE status = 'awaiting_confirm' AND result_json IS NOT NULL",
          )
          .all();
        const updStmt = rwDb.prepare("UPDATE tickets SET result_json = ? WHERE id = ?");
        for (const r of rows) {
          const { updated, changed } = updateTicketConfirmPayload(r.result_json);
          if (changed) {
            updStmt.run(updated, r.id);
            confirmUpdated += 1;
          }
        }
        report.migratedRows.ticketConfirmPayloads = confirmUpdated;
      }

      // Step 6: Zero-residue assertion across all 6 tables + awaiting_confirm tickets.result_json.
      for (const spec of WEB_CHANNEL_TABLES) {
        if (!tableExists(rwDb, spec.table)) continue;
        const cntRow = rwDb
          .query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM "${spec.table}" WHERE "${spec.column}" = 'web'`)
          .get();
        const cnt = Number(cntRow?.cnt ?? 0);
        if (cnt > 0) {
          throw new Error(`Zero-residue assertion failed: ${spec.table}.${spec.column} still has ${cnt} 'web' rows`);
        }
      }
      if (tableExists(rwDb, "tickets")) {
        const leftoverRows = rwDb
          .query<{ id: string; result_json: string }, []>(
            "SELECT id, result_json FROM tickets WHERE status = 'awaiting_confirm' AND result_json IS NOT NULL",
          )
          .all();
        for (const r of leftoverRows) {
          if (updateTicketConfirmPayload(r.result_json).changed) {
            throw new Error(
              `Zero-residue assertion failed: tickets.result_json for ${r.id} still contains channel='web'`,
            );
          }
        }
      }

      // Step 7: Backfill app_media index for historical messages, stickers, and notebook entries.
      const findMessageMediaStmt = rwDb.prepare(
        "SELECT id FROM app_media WHERE canonical_user_id = ? AND source_type IN ('message', 'inbound') AND source_id = ? AND sha256 = ? LIMIT 1",
      );
      const findMediaStmt = rwDb.prepare(
        "SELECT id FROM app_media WHERE canonical_user_id = ? AND source_type = ? AND source_id = ? AND sha256 = ? LIMIT 1",
      );
      const insertMediaStmt = rwDb.prepare(`
        INSERT INTO app_media (
          id, canonical_user_id, kind, filename, mime_type, byte_size, sha256,
          width, height, duration_ms, local_path, thumb_path, source_type, source_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      if (tableExists(rwDb, "raw_messages")) {
        const msgRows = rwDb
          .query<{ id: string; canonical_user_id: string; attachments_json: string; created_at: number }, []>(
            "SELECT id, canonical_user_id, attachments_json, created_at FROM raw_messages WHERE attachments_json IS NOT NULL AND attachments_json != '[]'",
          )
          .all();
        const updMsgStmt = rwDb.prepare("UPDATE raw_messages SET attachments_json = ? WHERE id = ?");

        for (const r of msgRows) {
          let list: unknown;
          try {
            list = JSON.parse(r.attachments_json);
          } catch {
            continue;
          }
          if (!Array.isArray(list)) continue;
          let modified = false;

          for (const item of list) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const att = item as Record<string, unknown>;
            if (typeof att.mediaId === "string" && att.mediaId.trim()) continue;
            const lp = typeof att.localPath === "string" ? att.localPath.trim() : "";
            if (!lp) continue;
            const resolvedLp = resolveExistingRegularFile(lp, candidateRoots);
            if (!resolvedLp) {
              appliedMissing.add(lp);
              continue;
            }
            if (isSensitiveMigrationPath(resolvedLp)) continue;
            const { sha256, byteSize } = hashFileSha256(resolvedLp);
            const existing = findMessageMediaStmt.get(r.canonical_user_id, r.id, sha256) as { id: string } | null;
            let mediaId: string;
            if (existing) {
              mediaId = existing.id;
            } else {
              mediaId = makeMediaId();
              const mimeType =
                typeof att.mimeType === "string" && att.mimeType.trim()
                  ? att.mimeType.trim()
                  : inferMimeFromPath(resolvedLp);
              const rawKind =
                typeof att.kind === "string"
                  ? att.kind
                  : typeof att.type === "string"
                    ? att.type
                    : undefined;
              const kind = inferMediaKind(mimeType, rawKind);
              const filename =
                typeof att.filename === "string" && att.filename.trim()
                  ? att.filename.trim()
                  : basename(resolvedLp);
              insertMediaStmt.run(
                mediaId,
                r.canonical_user_id,
                kind,
                filename,
                mimeType,
                byteSize,
                sha256,
                typeof att.width === "number" ? att.width : null,
                typeof att.height === "number" ? att.height : null,
                typeof att.durationMs === "number" ? att.durationMs : null,
                resolvedLp,
                null,
                "message",
                r.id,
                r.created_at,
              );
              report.appMediaBackfilled.messages += 1;
            }
            att.mediaId = mediaId;
            modified = true;
          }

          if (modified) {
            updMsgStmt.run(JSON.stringify(list), r.id);
          }
        }
      }

      if (tableExists(rwDb, "stickers")) {
        const updStickerPathStmt = rwDb.prepare("UPDATE stickers SET local_path = ? WHERE id = ?");
        const stkRows = rwDb
          .query<{ id: string; canonical_user_id: string; local_path: string; mime_type: string; sha256: string; created_at: number }, []>(
            "SELECT id, canonical_user_id, local_path, mime_type, sha256, created_at FROM stickers",
          )
          .all();
        for (const r of stkRows) {
          const lp = r.local_path?.trim();
          if (!lp) continue;
          const resolvedLp = resolveExistingRegularFile(lp, candidateRoots);
          if (!resolvedLp) {
            appliedMissing.add(lp);
            continue;
          }
          if (isSensitiveMigrationPath(resolvedLp)) continue;
          if (!isAbsolute(lp) && resolvedLp !== lp) {
            updStickerPathStmt.run(resolvedLp, r.id);
          }
          const { sha256: fileSha, byteSize } = hashFileSha256(resolvedLp);
          const sha = r.sha256?.trim().toLowerCase() || fileSha;
          const existing = findMediaStmt.get(r.canonical_user_id, "sticker", r.id, sha) as { id: string } | null;
          if (!existing) {
            insertMediaStmt.run(
              makeMediaId(),
              r.canonical_user_id,
              "sticker",
              basename(resolvedLp),
              r.mime_type || inferMimeFromPath(resolvedLp, "image/webp"),
              byteSize,
              sha,
              null,
              null,
              null,
              resolvedLp,
              null,
              "sticker",
              r.id,
              r.created_at,
            );
            report.appMediaBackfilled.stickers += 1;
          }
        }
      }

      if (tableExists(rwDb, "notebook_entries")) {
        const updNotebookPathStmt = rwDb.prepare("UPDATE notebook_entries SET image_path = ? WHERE id = ?");
        const nbRows = rwDb
          .query<{ id: string; canonical_user_id: string; image_path: string; image_mime_type: string | null; image_sha256: string | null; created_at: number }, []>(
            "SELECT id, canonical_user_id, image_path, image_mime_type, image_sha256, created_at FROM notebook_entries WHERE image_path IS NOT NULL AND image_path != ''",
          )
          .all();
        for (const r of nbRows) {
          const lp = r.image_path.trim();
          const resolvedLp = resolveExistingRegularFile(lp, candidateRoots);
          if (!resolvedLp) {
            appliedMissing.add(lp);
            continue;
          }
          if (isSensitiveMigrationPath(resolvedLp)) continue;
          if (!isAbsolute(lp) && resolvedLp !== lp) {
            updNotebookPathStmt.run(resolvedLp, r.id);
          }
          const { sha256: fileSha, byteSize } = hashFileSha256(resolvedLp);
          const sha = r.image_sha256?.trim().toLowerCase() || fileSha;
          const existing = findMediaStmt.get(r.canonical_user_id, "notebook", r.id, sha) as { id: string } | null;
          if (!existing) {
            const mimeType = r.image_mime_type?.trim() || inferMimeFromPath(resolvedLp, "image/png");
            insertMediaStmt.run(
              makeMediaId(),
              r.canonical_user_id,
              inferMediaKind(mimeType, "image"),
              basename(resolvedLp),
              mimeType,
              byteSize,
              sha,
              null,
              null,
              null,
              resolvedLp,
              null,
              "notebook",
              r.id,
              r.created_at,
            );
            report.appMediaBackfilled.notebook += 1;
          }
        }
      }

      if (opts.__failBeforeCommitForTest) {
        throw new Error("Simulated failure before COMMIT");
      }

      // Step 8: Bump PRAGMA user_version to 2.
      rwDb.exec(`PRAGMA user_version = ${TARGET_SCHEMA_VERSION};`);
      rwDb.exec("COMMIT;");
      report.afterUserVersion = TARGET_SCHEMA_VERSION;
      report.missingMediaFiles = Array.from(appliedMissing);
    } catch (err) {
      try {
        rwDb.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }

    const qc = rwDb.query<{ quick_check: string }, []>("PRAGMA quick_check").get();
    if (qc?.quick_check !== "ok") {
      throw new Error(
        `Post-migration PRAGMA quick_check failed: ${qc?.quick_check ?? "unknown"}. Restore from backup: ${report.backupPath ?? "none"}`,
      );
    }
  } finally {
    rwDb.close();
  }

  // Step 9: Update hato.toml [owner].proactive_channel if set to "web"
  if (opts.configPath) {
    const cfgRes = inspectConfig(resolve(opts.configPath), true);
    report.configUpdated = cfgRes.updated;
    report.configHints = cfgRes.hints;
  }

  return report;
}

function printHelp(): void {
  console.log(`Usage: bun scripts/migrate-app-v1.ts --db <path> [options]

Options:
  --db <path>             Path to hato.db (required)
  --config <path>         Path to hato.toml (updates [owner].proactive_channel = "web" -> "app")
  --data-dir <dir>        Root directory for resolving relative media/script paths
  --backup-dir <dir>      Directory for pre-migration VACUUM INTO snapshot (default: <db-dir>/backups)
  --skip-backup           Skip creating pre-migration snapshot (use when hatod backup already ran)
  --scan-scripts <dir>    Directory or file to scan for legacy /api/internal/events "web" usage (repeatable)
  --dry-run               Inspect and print migration report without modifying DB or config
  --allow-live            Proceed even if write-lock probe detects contention
  --help                  Show this help message
`);
}

function parseArgs(argv: string[]): MigrateAppV1Options | "help" {
  let dbPath = "";
  let configPath: string | undefined;
  let dataDir: string | undefined;
  let backupDir: string | undefined;
  let skipBackup = false;
  let dryRun = false;
  let allowLive = false;
  const scanScriptDirs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--db") {
      dbPath = argv[++i] ?? "";
    } else if (arg === "--config") {
      configPath = argv[++i];
    } else if (arg === "--data-dir") {
      dataDir = argv[++i];
    } else if (arg === "--backup-dir") {
      backupDir = argv[++i];
    } else if (arg === "--skip-backup") {
      skipBackup = true;
    } else if (arg === "--scan-scripts") {
      const val = argv[++i];
      if (val) scanScriptDirs.push(val);
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--allow-live") {
      allowLive = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!dbPath) {
    throw new Error("Missing required flag: --db <path>");
  }

  return {
    dbPath,
    configPath,
    dataDir,
    backupDir,
    skipBackup,
    scanScriptDirs,
    dryRun,
    allowLive,
  };
}

if (import.meta.main) {
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed === "help") {
      printHelp();
      process.exit(0);
    }
    const report = runMigrateAppV1(parsed);
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

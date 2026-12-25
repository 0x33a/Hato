package sqlitebackup

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// ErrDBNotFound indicates the configured SQLite database file does not exist yet.
var ErrDBNotFound = errors.New("sqlite database file not found")

// SchemaFingerprint captures both PRAGMA user_version and a normalized hash of
// sqlite_master DDL statements so any schema change is detected even when
// user_version is not bumped.
type SchemaFingerprint struct {
	UserVersion int    `json:"user_version"`
	DDLHash     string `json:"ddl_hash"`
	TableCount  int    `json:"table_count"`
}

// ChangedFrom returns true if the schema user_version or DDL fingerprint differs.
func (f SchemaFingerprint) ChangedFrom(other SchemaFingerprint) bool {
	return f.UserVersion != other.UserVersion || f.DDLHash != other.DDLHash
}

// Metadata describes a single SQLite online backup snapshot.
type Metadata struct {
	ID            string            `json:"id"`
	CreatedAt     time.Time         `json:"created_at"`
	SourceDB      string            `json:"source_db"`
	BackupPath    string            `json:"backup_path"`
	SizeBytes     int64             `json:"size_bytes"`
	SHA256        string            `json:"sha256"`
	FromVersion   string            `json:"from_version,omitempty"`
	TargetVersion string            `json:"target_version,omitempty"`
	Schema        SchemaFingerprint `json:"schema"`
}

func openSQLite(dbPath string) (*sql.DB, error) {
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		return nil, fmt.Errorf("resolve db path: %w", err)
	}
	// Use URI query parameters with busy_timeout so online snapshots cooperate
	// cleanly with a live WAL-mode Hato process.
	dsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(10000)", abs)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite %q: %w", abs, err)
	}
	db.SetMaxOpenConns(1)
	return db, nil
}

// InspectSchema computes the current schema fingerprint of a SQLite database.
func InspectSchema(ctx context.Context, dbPath string) (SchemaFingerprint, error) {
	if strings.TrimSpace(dbPath) == "" {
		return SchemaFingerprint{}, ErrDBNotFound
	}
	if _, err := os.Stat(dbPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return SchemaFingerprint{}, ErrDBNotFound
		}
		return SchemaFingerprint{}, err
	}

	db, err := openSQLite(dbPath)
	if err != nil {
		return SchemaFingerprint{}, err
	}
	defer db.Close()

	var userVer int
	if err := db.QueryRowContext(ctx, "PRAGMA user_version;").Scan(&userVer); err != nil {
		return SchemaFingerprint{}, fmt.Errorf("query PRAGMA user_version: %w", err)
	}

	rows, err := db.QueryContext(ctx, `
		SELECT type, name, tbl_name, COALESCE(sql, '')
		FROM sqlite_master
		WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
		ORDER BY type, name
	`)
	if err != nil {
		return SchemaFingerprint{}, fmt.Errorf("query sqlite_master: %w", err)
	}
	defer rows.Close()

	h := sha256.New()
	tableCount := 0
	for rows.Next() {
		var typ, name, tbl, ddl string
		if err := rows.Scan(&typ, &name, &tbl, &ddl); err != nil {
			return SchemaFingerprint{}, fmt.Errorf("scan sqlite_master: %w", err)
		}
		if typ == "table" {
			tableCount++
		}
		normalized := strings.Join(strings.Fields(ddl), " ")
		_, _ = fmt.Fprintf(h, "%s|%s|%s|%s\n", typ, name, tbl, normalized)
	}
	if err := rows.Err(); err != nil {
		return SchemaFingerprint{}, fmt.Errorf("iterate sqlite_master: %w", err)
	}

	return SchemaFingerprint{
		UserVersion: userVer,
		DDLHash:     hex.EncodeToString(h.Sum(nil)),
		TableCount:  tableCount,
	}, nil
}

// QuickCheck runs SQLite PRAGMA quick_check and verifies the database reports "ok".
func QuickCheck(ctx context.Context, dbPath string) error {
	db, err := openSQLite(dbPath)
	if err != nil {
		return err
	}
	defer db.Close()

	rows, err := db.QueryContext(ctx, "PRAGMA quick_check;")
	if err != nil {
		return fmt.Errorf("PRAGMA quick_check failed: %w", err)
	}
	defer rows.Close()

	var results []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			return fmt.Errorf("scan quick_check: %w", err)
		}
		results = append(results, line)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(results) != 1 || strings.ToLower(strings.TrimSpace(results[0])) != "ok" {
		return fmt.Errorf("sqlite quick_check failed: %v", results)
	}
	return nil
}

// CreateOnlineSnapshot performs a safe SQLite online snapshot using VACUUM INTO
// (WAL-safe, never raw file-copying active WAL files), verifies integrity via
// PRAGMA quick_check, and persists companion metadata JSON.
func CreateOnlineSnapshot(
	ctx context.Context,
	dbPath string,
	backupsDir string,
	fromVersion string,
	targetVersion string,
) (Metadata, error) {
	if strings.TrimSpace(dbPath) == "" {
		return Metadata{}, ErrDBNotFound
	}
	absSrc, err := filepath.Abs(dbPath)
	if err != nil {
		return Metadata{}, fmt.Errorf("resolve source db: %w", err)
	}
	if _, err := os.Stat(absSrc); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Metadata{}, ErrDBNotFound
		}
		return Metadata{}, err
	}

	if err := os.MkdirAll(backupsDir, 0o755); err != nil {
		return Metadata{}, fmt.Errorf("mkdir backups dir: %w", err)
	}

	schemaFP, err := InspectSchema(ctx, absSrc)
	if err != nil {
		return Metadata{}, fmt.Errorf("inspect source db schema: %w", err)
	}

	now := time.Now().UTC()
	id := fmt.Sprintf("%s-%s-to-%s",
		now.Format("20060102T150405.000Z"),
		sanitizeToken(fromVersion, "unknown"),
		sanitizeToken(targetVersion, "snapshot"),
	)
	dstPath := filepath.Join(backupsDir, id+".db")
	absDst, err := filepath.Abs(dstPath)
	if err != nil {
		return Metadata{}, fmt.Errorf("resolve snapshot path: %w", err)
	}

	db, err := openSQLite(absSrc)
	if err != nil {
		return Metadata{}, err
	}
	defer db.Close()

	// VACUUM INTO creates a standalone consistent snapshot without needing
	// to copy -wal/-shm sidecar files or block readers.
	escapedDst := strings.ReplaceAll(absDst, "'", "''")
	stmt := fmt.Sprintf("VACUUM INTO '%s';", escapedDst)
	if _, err := db.ExecContext(ctx, stmt); err != nil {
		_ = os.Remove(absDst)
		return Metadata{}, fmt.Errorf("sqlite VACUUM INTO %q failed: %w", absDst, err)
	}
	_ = db.Close()

	if err := os.Chmod(absDst, 0o600); err != nil {
		_ = os.Remove(absDst)
		return Metadata{}, fmt.Errorf("chmod snapshot: %w", err)
	}

	if err := QuickCheck(ctx, absDst); err != nil {
		_ = os.Remove(absDst)
		return Metadata{}, fmt.Errorf("verify snapshot integrity: %w", err)
	}

	sum, size, err := fileSHA256(absDst)
	if err != nil {
		_ = os.Remove(absDst)
		return Metadata{}, fmt.Errorf("hash snapshot: %w", err)
	}

	meta := Metadata{
		ID:            id,
		CreatedAt:     now,
		SourceDB:      absSrc,
		BackupPath:    absDst,
		SizeBytes:     size,
		SHA256:        sum,
		FromVersion:   fromVersion,
		TargetVersion: targetVersion,
		Schema:        schemaFP,
	}

	metaPath := absDst + ".meta.json"
	if err := writeJSONAtomic(metaPath, meta); err != nil {
		_ = os.Remove(absDst)
		return Metadata{}, fmt.Errorf("write snapshot metadata: %w", err)
	}
	return meta, nil
}

// RestoreSnapshot safely replaces targetDBPath with a verified snapshot while
// preserving the previous DB + WAL/SHM files in a quarantine directory.
// Caller MUST ensure the Hato process is stopped before calling RestoreSnapshot.
func RestoreSnapshot(
	ctx context.Context,
	snapshotPath string,
	targetDBPath string,
	backupsDir string,
) (string, error) {
	absSnap, err := filepath.Abs(snapshotPath)
	if err != nil {
		return "", fmt.Errorf("resolve snapshot path: %w", err)
	}
	absTarget, err := filepath.Abs(targetDBPath)
	if err != nil {
		return "", fmt.Errorf("resolve target db path: %w", err)
	}

	// Verify the snapshot is healthy before touching the target DB.
	if err := QuickCheck(ctx, absSnap); err != nil {
		return "", fmt.Errorf("refusing restore from unhealthy snapshot %q: %w", absSnap, err)
	}

	quarantineDir := filepath.Join(backupsDir, "quarantine-"+time.Now().UTC().Format("20060102T150405.000Z"))
	if err := os.MkdirAll(quarantineDir, 0o700); err != nil {
		return "", fmt.Errorf("create quarantine dir: %w", err)
	}

	// Preserve existing DB and WAL/SHM sidecars in quarantine (never blindly delete user data).
	sidecars := []string{absTarget, absTarget + "-wal", absTarget + "-shm"}
	moved := make([]struct{ src, dst string }, 0, len(sidecars))
	for _, p := range sidecars {
		if _, err := os.Stat(p); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return "", fmt.Errorf("stat %q: %w", p, err)
		}
		qDst := filepath.Join(quarantineDir, filepath.Base(p))
		if err := moveFile(p, qDst); err != nil {
			// Best-effort restore already moved files
			for _, m := range moved {
				_ = moveFile(m.dst, m.src)
			}
			return "", fmt.Errorf("quarantine %q: %w", p, err)
		}
		moved = append(moved, struct{ src, dst string }{src: p, dst: qDst})
	}

	// Copy snapshot into a temp file in the target DB directory, fsync, and atomically rename.
	if err := os.MkdirAll(filepath.Dir(absTarget), 0o755); err != nil {
		return quarantineDir, fmt.Errorf("mkdir target db dir: %w", err)
	}
	tmpPath := fmt.Sprintf("%s.restoring.%d", absTarget, os.Getpid())
	if err := copyFileSync(absSnap, tmpPath, 0o600); err != nil {
		_ = os.Remove(tmpPath)
		for _, m := range moved {
			_ = moveFile(m.dst, m.src)
		}
		return quarantineDir, fmt.Errorf("copy snapshot to temp: %w", err)
	}
	if err := os.Rename(tmpPath, absTarget); err != nil {
		_ = os.Remove(tmpPath)
		for _, m := range moved {
			_ = moveFile(m.dst, m.src)
		}
		return quarantineDir, fmt.Errorf("rename restored db: %w", err)
	}
	if df, err := os.Open(filepath.Dir(absTarget)); err == nil {
		_ = df.Sync()
		_ = df.Close()
	}

	if err := QuickCheck(ctx, absTarget); err != nil {
		return quarantineDir, fmt.Errorf("post-restore quick_check failed: %w", err)
	}
	return quarantineDir, nil
}

// ListBackups returns all snapshot metadata entries sorted newest-first.
func ListBackups(backupsDir string) ([]Metadata, error) {
	entries, err := os.ReadDir(backupsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []Metadata{}, nil
		}
		return nil, fmt.Errorf("read backups dir: %w", err)
	}
	out := make([]Metadata, 0)
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".db.meta.json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(backupsDir, entry.Name()))
		if err != nil {
			continue
		}
		var m Metadata
		if err := json.Unmarshal(data, &m); err != nil {
			continue
		}
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	return out, nil
}

// PruneBackups deletes snapshots beyond the retain count (newest kept).
func PruneBackups(backupsDir string, retain int) ([]string, error) {
	if retain < 1 {
		retain = 1
	}
	list, err := ListBackups(backupsDir)
	if err != nil {
		return nil, err
	}
	if len(list) <= retain {
		return nil, nil
	}
	var removed []string
	for _, item := range list[retain:] {
		_ = os.Remove(item.BackupPath)
		_ = os.Remove(item.BackupPath + ".meta.json")
		removed = append(removed, item.ID)
	}
	return removed, nil
}

func sanitizeToken(raw, fallback string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return fallback
	}
	var b strings.Builder
	for _, r := range raw {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return fallback
	}
	return b.String()
}

func fileSHA256(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

func copyFileSync(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func moveFile(src, dst string) error {
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	// Fallback for cross-device moves (EXDEV).
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if err := copyFileSync(src, dst, info.Mode().Perm()); err != nil {
		return err
	}
	return os.Remove(src)
}

func writeJSONAtomic(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := fmt.Sprintf("%s.tmp.%d", path, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

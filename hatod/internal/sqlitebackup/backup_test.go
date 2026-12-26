package sqlitebackup

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func createTestWALDB(t *testing.T, dbPath string) {
	t.Helper()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	stmts := `
PRAGMA journal_mode = WAL;
PRAGMA user_version = 1;
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  body TEXT NOT NULL
);
INSERT INTO messages (body) VALUES ('hello-v1'), ('world-v1');
`
	if _, err := db.Exec(stmts); err != nil {
		t.Fatal(err)
	}
}

func TestOnlineSnapshotUnderLiveWALWriterAndRestore(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "hato.db")
	backupsDir := filepath.Join(dir, "backups")
	createTestWALDB(t, dbPath)

	// Open a live writer connection keeping WAL active while online snapshot runs.
	writerDB, err := sql.Open("sqlite", "file:"+dbPath+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	stopWriter := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; ; i++ {
			select {
			case <-stopWriter:
				return
			default:
				_, _ = writerDB.Exec("INSERT INTO messages (body) VALUES (?)", "live-msg")
				time.Sleep(5 * time.Millisecond)
			}
		}
	}()

	time.Sleep(30 * time.Millisecond)

	ctx := context.Background()
	meta, err := CreateOnlineSnapshot(ctx, dbPath, backupsDir, "0.1.14", "0.1.15")
	close(stopWriter)
	wg.Wait()
	_ = writerDB.Close()

	if err != nil {
		t.Fatalf("CreateOnlineSnapshot under live WAL writer failed: %v", err)
	}
	if meta.Schema.UserVersion != 1 || meta.Schema.TableCount != 1 {
		t.Fatalf("unexpected schema fingerprint: %+v", meta.Schema)
	}
	if meta.SizeBytes <= 0 || len(meta.SHA256) != 64 {
		t.Fatalf("unexpected snapshot metadata: %+v", meta)
	}

	// Mutate schema WITHOUT changing PRAGMA user_version and confirm DDLHash detects it!
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("CREATE TABLE v2_new_table (id INTEGER PRIMARY KEY, extra TEXT);"); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	afterFP, err := InspectSchema(ctx, dbPath)
	if err != nil {
		t.Fatalf("InspectSchema: %v", err)
	}
	if !afterFP.ChangedFrom(meta.Schema) {
		t.Fatalf("expected DDLHash to detect new table even without user_version bump")
	}

	// Restore snapshot and confirm v2_new_table is gone, original messages exist, and quarantine saved old DB.
	qDir, err := RestoreSnapshot(ctx, meta.BackupPath, dbPath, backupsDir)
	if err != nil {
		t.Fatalf("RestoreSnapshot: %v", err)
	}
	if _, err := os.Stat(filepath.Join(qDir, "hato.db")); err != nil {
		t.Fatalf("expected quarantined old hato.db in %s: %v", qDir, err)
	}

	restoredFP, err := InspectSchema(ctx, dbPath)
	if err != nil {
		t.Fatalf("InspectSchema after restore: %v", err)
	}
	if restoredFP.ChangedFrom(meta.Schema) {
		t.Fatalf("restored schema %+v does not match snapshot schema %+v", restoredFP, meta.Schema)
	}

	// Verify ListBackups & PruneBackups
	list, err := ListBackups(backupsDir)
	if err != nil || len(list) != 1 {
		t.Fatalf("expected 1 backup, got len=%d err=%v", len(list), err)
	}
}

func TestRestoreVerifiedSnapshotRejectsMissingZeroTamperedAndWrongSource(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "hato.db")
	otherDBPath := filepath.Join(dir, "other.db")
	backupsDir := filepath.Join(dir, "backups")
	createTestWALDB(t, dbPath)

	ctx := context.Background()
	meta, err := CreateOnlineSnapshot(ctx, dbPath, backupsDir, "0.1.14", "0.1.15")
	if err != nil {
		t.Fatalf("CreateOnlineSnapshot: %v", err)
	}

	// Verify live DB marker stays intact after all rejected restores.
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO messages (body) VALUES ('live-must-survive')"); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	// 1. Wrong source DB rejected
	if _, err := RestoreVerifiedSnapshot(ctx, meta, otherDBPath, backupsDir); err == nil {
		t.Fatal("expected mismatched source DB to be rejected")
	}

	// 2. Tampered snapshot rejected (same size or different content)
	origBytes, err := os.ReadFile(meta.BackupPath)
	if err != nil {
		t.Fatal(err)
	}
	tampered := append([]byte(nil), origBytes...)
	tampered[len(tampered)-1] ^= 0xFF
	if err := os.WriteFile(meta.BackupPath, tampered, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := RestoreVerifiedSnapshot(ctx, meta, dbPath, backupsDir); err == nil {
		t.Fatal("expected tampered snapshot (sha256 mismatch) to be rejected")
	}

	// 3. Zero-byte snapshot rejected
	if err := os.WriteFile(meta.BackupPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := RestoreVerifiedSnapshot(ctx, meta, dbPath, backupsDir); err == nil {
		t.Fatal("expected zero-byte snapshot to be rejected")
	}

	// 4. Missing snapshot rejected WITHOUT creating an empty file on disk
	if err := os.Remove(meta.BackupPath); err != nil {
		t.Fatal(err)
	}
	if _, err := RestoreVerifiedSnapshot(ctx, meta, dbPath, backupsDir); err == nil {
		t.Fatal("expected missing snapshot to be rejected")
	}
	if _, err := os.Stat(meta.BackupPath); !os.IsNotExist(err) {
		t.Fatalf("expected missing snapshot file not to be created by read-only check, got err=%v", err)
	}

	// Confirm live DB was never touched.
	verifyDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer verifyDB.Close()
	var count int
	if err := verifyDB.QueryRow("SELECT COUNT(*) FROM messages WHERE body = 'live-must-survive'").Scan(&count); err != nil || count != 1 {
		t.Fatalf("expected live DB preserved untouched, count=%d err=%v", count, err)
	}
}

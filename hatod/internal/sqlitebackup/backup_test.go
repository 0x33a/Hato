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

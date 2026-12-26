package updater

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/0x33a/Hato/hatod/internal/config"
	"github.com/0x33a/Hato/hatod/internal/sqlitebackup"
)

func TestFindBackupForRollbackDoesNotFallbackToWrongVersion(t *testing.T) {
	backupsDir := t.TempDir()
	meta := sqlitebackup.Metadata{
		ID:            "snap-0.2.0",
		CreatedAt:     time.Now().UTC(),
		BackupPath:    filepath.Join(backupsDir, "snap-0.2.0.db"),
		FromVersion:   "0.2.0",
		TargetVersion: "0.2.1",
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(meta.BackupPath+".meta.json", raw, 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := config.Default()
	cfg.RootDir = t.TempDir()
	cfg.DBPath = filepath.Join(cfg.RootDir, "hato.db")
	eng := &Engine{cfg: cfg}
	// Point backups dir via cfg.RootDir
	if err := os.MkdirAll(cfg.BackupsDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	dstMeta := filepath.Join(cfg.BackupsDir(), "snap-0.2.0.db.meta.json")
	if err := os.WriteFile(dstMeta, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := eng.findBackupForRollback("", "0.1.14"); !errors.Is(err, errNoMatchingBackup) {
		t.Fatalf("expected errNoMatchingBackup for unmatched target version, got %v", err)
	}
	if got, err := eng.findBackupForRollback("", "v0.2.0"); err != nil || got.ID != "snap-0.2.0" {
		t.Fatalf("expected exact version match snap-0.2.0, got got=%+v err=%v", got, err)
	}
	if got, err := eng.findBackupForRollback("snap-0.2.0", "0.1.14"); err != nil || got.ID != "snap-0.2.0" {
		t.Fatalf("expected explicit backup_id match, got got=%+v err=%v", got, err)
	}
}

func TestCompareSemverPrereleaseAndMalformed(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"0.1.15", "0.1.14", 1},
		{"0.1.15-alpha.1", "0.1.15-alpha.2", -1},
		{"0.1.15-alpha.2", "0.1.15-alpha.10", -1},
		{"0.1.15-alpha", "0.1.15-alpha.1", -1},
		{"0.1.15-alpha.1", "0.1.15-1", 1},
		{"0.1.15-rc.1", "0.1.15", -1},
		{"0.1.15+build.1", "0.1.15+build.2", 0},
		{"0.1.15abc", "0.1.14", 0}, // malformed -> uncomparable (0)
		{"0.1.15-", "0.1.15", 0},   // empty prerelease -> malformed
	}
	for _, tc := range cases {
		if got := compareSemver(tc.a, tc.b); got != tc.want {
			t.Errorf("compareSemver(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestEngineWaitIdleWaitsForInFlightOp(t *testing.T) {
	eng := &Engine{}
	if err := eng.tryBeginOp(); err != nil {
		t.Fatalf("tryBeginOp: %v", err)
	}

	// While an op is active, WaitIdle with a short timeout must time out.
	shortCtx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	if err := eng.WaitIdle(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded while op active, got %v", err)
	}

	// Once closing is set, new ops must be rejected with ErrDaemonShuttingDown.
	if err := eng.tryBeginOp(); !errors.Is(err, ErrDaemonShuttingDown) {
		t.Fatalf("expected ErrDaemonShuttingDown after MarkClosing/WaitIdle, got %v", err)
	}

	// Completing the in-flight op lets WaitIdle return nil promptly.
	doneCh := make(chan error, 1)
	go func() {
		waitCtx, wCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer wCancel()
		doneCh <- eng.WaitIdle(waitCtx)
	}()
	time.Sleep(25 * time.Millisecond)
	eng.endOp()

	if err := <-doneCh; err != nil {
		t.Fatalf("expected WaitIdle to return nil after op finishes, got %v", err)
	}
}

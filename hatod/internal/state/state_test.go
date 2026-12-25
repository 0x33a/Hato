package state

import (
	"path/filepath"
	"testing"
	"time"
)

func TestStoreAtomicPersistenceAndHistoryCap(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "state", "state.json")

	s, err := OpenStore(statePath)
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}

	for i := 0; i < 40; i++ {
		err := s.RecordOperation(OperationRecord{
			ID:            "op",
			Kind:          "upgrade",
			Status:        OpSucceeded,
			StartedAt:     time.Now().UTC(),
			FinishedAt:    time.Now().UTC(),
			ActiveRelease: "v0.1.15",
		})
		if err != nil {
			t.Fatalf("RecordOperation %d: %v", i, err)
		}
	}

	reloaded, err := OpenStore(statePath)
	if err != nil {
		t.Fatalf("reload OpenStore: %v", err)
	}
	snap := reloaded.Snapshot()
	if len(snap.History) != maxHistoryEntries {
		t.Fatalf("expected %d history entries, got %d", maxHistoryEntries, len(snap.History))
	}
	if snap.LastOperation == nil || snap.LastOperation.ActiveRelease != "v0.1.15" {
		t.Fatalf("unexpected LastOperation: %#v", snap.LastOperation)
	}
}

func TestAcquireLockExclusivity(t *testing.T) {
	lockPath := filepath.Join(t.TempDir(), "hatod.lock")
	l1, err := AcquireLock(lockPath)
	if err != nil {
		t.Fatalf("first AcquireLock failed: %v", err)
	}
	defer l1.Release()

	if _, err := AcquireLock(lockPath); err == nil {
		t.Fatal("expected second AcquireLock to fail while lock is held")
	}

	if err := l1.Release(); err != nil {
		t.Fatalf("release failed: %v", err)
	}
	l2, err := AcquireLock(lockPath)
	if err != nil {
		t.Fatalf("AcquireLock after release failed: %v", err)
	}
	_ = l2.Release()
}

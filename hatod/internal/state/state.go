package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// OperationStatus describes the outcome of an upgrade or rollback transaction.
type OperationStatus string

const (
	OpSucceeded  OperationStatus = "succeeded"
	OpRolledBack OperationStatus = "rolled_back"
	OpFailed     OperationStatus = "failed"
)

// OperationRecord records a completed upgrade or rollback event for auditing and diagnostics.
type OperationRecord struct {
	ID              string          `json:"id"`
	Kind            string          `json:"kind"` // "upgrade" | "rollback"
	Status          OperationStatus `json:"status"`
	StartedAt       time.Time       `json:"started_at"`
	FinishedAt      time.Time       `json:"finished_at"`
	FromRelease     string          `json:"from_release,omitempty"`
	FromVersion     string          `json:"from_version,omitempty"`
	TargetRelease   string          `json:"target_release,omitempty"`
	TargetVersion   string          `json:"target_version,omitempty"`
	ActiveRelease   string          `json:"active_release,omitempty"`
	ActiveVersion   string          `json:"active_version,omitempty"`
	BackupPath      string          `json:"backup_path,omitempty"`
	DBSchemaChanged bool            `json:"db_schema_changed,omitempty"`
	DBRestored      bool            `json:"db_restored,omitempty"`
	Error           string          `json:"error,omitempty"`
	RollbackError   string          `json:"rollback_error,omitempty"`
	LogsTail        []string        `json:"logs_tail,omitempty"`
}

// TxnPhase tracks the durable lifecycle phase of an in-flight upgrade or rollback.
type TxnPhase string

const (
	TxnPhasePrepared    TxnPhase = "prepared"
	TxnPhaseSwitching   TxnPhase = "switching"
	TxnPhaseVerifying   TxnPhase = "verifying"
	TxnPhaseRollingBack TxnPhase = "rolling_back"
)

// PendingTransaction persists enough state before symlink switch so a daemon crash
// during upgrade/rollback can recover safely on next startup without promoting an
// unverified candidate release.
type PendingTransaction struct {
	OpID           string    `json:"op_id"`
	Kind           string    `json:"kind"` // "upgrade" | "rollback"
	Phase          TxnPhase  `json:"phase"`
	StartedAt      time.Time `json:"started_at"`
	FromRelease    string    `json:"from_release,omitempty"`
	FromVersion    string    `json:"from_version,omitempty"`
	TargetRelease  string    `json:"target_release"`
	TargetVersion  string    `json:"target_version"`
	OldCurrentRaw  string    `json:"old_current_raw,omitempty"`
	OldPreviousRaw string    `json:"old_previous_raw,omitempty"`
	BackupID       string    `json:"backup_id,omitempty"`
	BackupPath     string    `json:"backup_path,omitempty"`
	ForceDBRestore bool      `json:"force_db_restore,omitempty"`
}

// PersistentState is persisted atomically to <root>/state/state.json.
type PersistentState struct {
	SchemaVersion      int                 `json:"schema_version"`
	ActiveRelease      string              `json:"active_release,omitempty"`
	ActiveVersion      string              `json:"active_version,omitempty"`
	PreviousRelease    string              `json:"previous_release,omitempty"`
	PreviousVersion    string              `json:"previous_version,omitempty"`
	FailedReleases     map[string]string   `json:"failed_releases,omitempty"`
	PendingTxn         *PendingTransaction `json:"pending_txn,omitempty"`
	RecoveryHold       bool                `json:"recovery_hold,omitempty"`
	RecoveryHoldReason string              `json:"recovery_hold_reason,omitempty"`
	ManualMaintenance  bool                `json:"manual_maintenance,omitempty"`
	MaintenanceReason  string              `json:"maintenance_reason,omitempty"`
	LastOperation      *OperationRecord    `json:"last_operation,omitempty"`
	History            []OperationRecord   `json:"history,omitempty"`
	UpdatedAt          time.Time           `json:"updated_at"`
}

const maxHistoryEntries = 30

// Store provides thread-safe atomic load/save access to state.json.
type Store struct {
	path  string
	mu    sync.RWMutex
	state PersistentState
}

// OpenStore loads existing state.json (or initializes empty state if absent).
func OpenStore(path string) (*Store, error) {
	s := &Store{
		path: path,
		state: PersistentState{
			SchemaVersion:  1,
			FailedReleases: map[string]string{},
		},
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, fmt.Errorf("read state file %q: %w", path, err)
	}
	var loaded PersistentState
	if err := json.Unmarshal(data, &loaded); err != nil {
		return nil, fmt.Errorf("parse state file %q: %w", path, err)
	}
	if loaded.SchemaVersion == 0 {
		loaded.SchemaVersion = 1
	}
	if loaded.FailedReleases == nil {
		loaded.FailedReleases = map[string]string{}
	}
	s.state = loaded
	return s, nil
}

// Snapshot returns a deep copy of the current persistent state.
func (s *Store) Snapshot() PersistentState {
	s.mu.RLock()
	defer s.mu.RUnlock()

	cp := s.state
	cp.FailedReleases = make(map[string]string, len(s.state.FailedReleases))
	for k, v := range s.state.FailedReleases {
		cp.FailedReleases[k] = v
	}
	if s.state.PendingTxn != nil {
		pt := *s.state.PendingTxn
		cp.PendingTxn = &pt
	}
	if s.state.LastOperation != nil {
		op := *s.state.LastOperation
		if len(op.LogsTail) > 0 {
			op.LogsTail = append([]string(nil), op.LogsTail...)
		}
		cp.LastOperation = &op
	}
	if len(s.state.History) > 0 {
		cp.History = make([]OperationRecord, len(s.state.History))
		for i, h := range s.state.History {
			if len(h.LogsTail) > 0 {
				h.LogsTail = append([]string(nil), h.LogsTail...)
			}
			cp.History[i] = h
		}
	}
	return cp
}

// Update mutates state under lock and writes it atomically to disk.
func (s *Store) Update(fn func(st *PersistentState)) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	fn(&s.state)
	if s.state.FailedReleases == nil {
		s.state.FailedReleases = map[string]string{}
	}
	if len(s.state.History) > maxHistoryEntries {
		s.state.History = s.state.History[len(s.state.History)-maxHistoryEntries:]
	}
	s.state.UpdatedAt = time.Now().UTC()
	return writeFileAtomic(s.path, s.state)
}

// RecordOperation appends an OperationRecord to history and sets LastOperation.
func (s *Store) RecordOperation(rec OperationRecord) error {
	return s.Update(func(st *PersistentState) {
		r := rec
		st.LastOperation = &r
		st.History = append(st.History, r)
	})
}

func writeFileAtomic(path string, v any) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("mkdir %q: %w", dir, err)
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal state: %w", err)
	}
	data = append(data, '\n')

	tmp, err := os.CreateTemp(dir, ".state-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp state file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp state file: %w", err)
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp state file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp state file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp state file: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("rename temp state file: %w", err)
	}
	cleanup = false

	// Fsync directory entry for crash durability.
	if df, err := os.Open(dir); err == nil {
		_ = df.Sync()
		_ = df.Close()
	}
	return nil
}

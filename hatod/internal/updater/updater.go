package updater

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/0x33a/Hato/hatod/internal/config"
	"github.com/0x33a/Hato/hatod/internal/release"
	"github.com/0x33a/Hato/hatod/internal/sdnotify"
	"github.com/0x33a/Hato/hatod/internal/sqlitebackup"
	"github.com/0x33a/Hato/hatod/internal/state"
	"github.com/0x33a/Hato/hatod/internal/supervisor"
)

// ErrOperationInProgress is returned when a second upgrade/rollback/restart is requested concurrently.
var ErrOperationInProgress = errors.New("another lifecycle operation is already in progress")

// UpgradeRequest configures a safe atomic upgrade transaction.
type UpgradeRequest struct {
	Channel         string `json:"channel,omitempty"`          // "stable" | "nightly"
	Version         string `json:"version,omitempty"`          // optional tag e.g. "v0.1.15"
	ArchivePath     string `json:"archive_path,omitempty"`     // local .tar.gz path
	ArchiveURL      string `json:"archive_url,omitempty"`      // direct archive URL
	ChecksumsURL    string `json:"checksums_url,omitempty"`    // optional SHA256SUMS URL for ArchiveURL
	SHA256          string `json:"sha256,omitempty"`           // explicit expected hex digest
	ReleaseID       string `json:"release_id,omitempty"`       // optional override for releases/<id>
	AllowUnverified bool   `json:"allow_unverified,omitempty"` // allow skipping SHA-256 (local dev only)
	Force           bool   `json:"force,omitempty"`            // allow upgrading even if same version
	ForceDBRestore  bool   `json:"force_db_restore,omitempty"` // always restore DB snapshot if rollback triggers
	DryRun          bool   `json:"dry_run,omitempty"`          // verify + preflight only, do not switch
}

// UpgradeResult summarizes the outcome of an Upgrade call.
type UpgradeResult struct {
	Operation       state.OperationRecord `json:"operation"`
	DryRun          bool                  `json:"dry_run,omitempty"`
	PreflightOutput string                `json:"preflight_output,omitempty"`
	PrunedReleases  []string              `json:"pruned_releases,omitempty"`
	PrunedBackups   []string              `json:"pruned_backups,omitempty"`
}

// RollbackRequest configures a manual rollback transaction.
type RollbackRequest struct {
	TargetRelease string `json:"target_release,omitempty"` // defaults to "previous" symlink
	RestoreDB     string `json:"restore_db,omitempty"`     // "auto" (default) | "always" | "never"
	BackupID      string `json:"backup_id,omitempty"`      // optional specific backup ID when RestoreDB="always"
}

// CheckUpdateResult combines local active version with remote GitHub Release info.
type CheckUpdateResult struct {
	CurrentRelease string                    `json:"current_release,omitempty"`
	CurrentVersion string                    `json:"current_version,omitempty"`
	Channel        string                    `json:"channel"`
	HasUpdate      bool                      `json:"has_update"`
	Remote         release.RemoteReleaseInfo `json:"remote"`
}

// PruneResult summarizes pruned releases and DB backups.
type PruneResult struct {
	RemovedReleases []string `json:"removed_releases"`
	RemovedBackups  []string `json:"removed_backups"`
}

// Engine coordinates safe 5-step upgrades, automatic & manual rollbacks,
// SQLite online snapshots, and update checks.
type Engine struct {
	cfg        config.Config
	store      *release.Store
	stateStore *state.Store
	sup        *supervisor.Supervisor
	prober     *supervisor.HealthProber
	gh         *release.GitHubClient

	opMu sync.Mutex
}

// NewEngine constructs an updater Engine.
func NewEngine(
	cfg config.Config,
	store *release.Store,
	stateStore *state.Store,
	sup *supervisor.Supervisor,
) *Engine {
	return &Engine{
		cfg:        cfg,
		store:      store,
		stateStore: stateStore,
		sup:        sup,
		prober:     supervisor.NewHealthProber(cfg.HealthURL),
		gh:         release.NewGitHubClient(cfg.GitHubAPIBase, cfg.GitHubRepo),
	}
}

// CheckUpdate queries GitHub Releases for the requested (or default) channel.
func (e *Engine) CheckUpdate(ctx context.Context, channel string) (CheckUpdateResult, error) {
	if strings.TrimSpace(channel) == "" {
		channel = e.cfg.Channel
	}
	remote, err := e.gh.FetchRelease(ctx, channel, "")
	if err != nil {
		return CheckUpdateResult{}, err
	}
	res := CheckUpdateResult{
		Channel: channel,
		Remote:  remote,
	}
	if spec, err := e.store.CurrentLaunchSpec(); err == nil {
		res.CurrentRelease = spec.ReleaseID
		res.CurrentVersion = spec.Manifest.Version
		if channel == "nightly" {
			// Nightly updates if remote published_at or tag differs; simple non-empty check
			res.HasUpdate = remote.Tag != "" && remote.Tag != spec.ReleaseID
		} else if remote.Version != "" && spec.Manifest.Version != "" {
			res.HasUpdate = compareSemver(remote.Version, spec.Manifest.Version) > 0
		}
	} else {
		res.HasUpdate = remote.AssetURL != ""
	}
	return res, nil
}

// CreateManualBackup performs an on-demand SQLite online snapshot.
func (e *Engine) CreateManualBackup(ctx context.Context) (sqlitebackup.Metadata, error) {
	fromVer := "unknown"
	if spec, err := e.store.CurrentLaunchSpec(); err == nil {
		fromVer = spec.Manifest.Version
	}
	return sqlitebackup.CreateOnlineSnapshot(ctx, e.cfg.DBPath, e.cfg.BackupsDir(), fromVer, "manual")
}

// Prune cleans old releases and backups while protecting current & previous releases.
func (e *Engine) Prune() (PruneResult, error) {
	if !e.opMu.TryLock() {
		return PruneResult{}, ErrOperationInProgress
	}
	defer e.opMu.Unlock()

	removedRel, err := e.store.PruneReleases(e.cfg.RetainReleases)
	if err != nil {
		return PruneResult{}, err
	}
	removedBak, err := sqlitebackup.PruneBackups(e.cfg.BackupsDir(), e.cfg.RetainBackups)
	if err != nil {
		return PruneResult{}, err
	}
	if removedRel == nil {
		removedRel = []string{}
	}
	if removedBak == nil {
		removedBak = []string{}
	}
	return PruneResult{
		RemovedReleases: removedRel,
		RemovedBackups:  removedBak,
	}, nil
}

// Restart gracefully stops and restarts the currently active Hato release.
func (e *Engine) Restart(ctx context.Context) (supervisor.HealthResponse, error) {
	if !e.opMu.TryLock() {
		return supervisor.HealthResponse{}, ErrOperationInProgress
	}
	defer e.opMu.Unlock()

	e.sup.EnterMaintenance()
	defer e.sup.LeaveMaintenance()

	spec, err := e.store.CurrentLaunchSpec()
	if err != nil {
		return supervisor.HealthResponse{}, err
	}
	if err := e.sup.StopGraceful(e.cfg.StopTimeout.Duration); err != nil {
		return supervisor.HealthResponse{}, fmt.Errorf("stop current hato: %w", err)
	}
	exitedCh, err := e.sup.StartSpec(spec)
	if err != nil {
		return supervisor.HealthResponse{}, fmt.Errorf("start hato: %w", err)
	}
	hr, err := e.prober.ObserveCandidate(
		ctx,
		spec.ExpectedVersion,
		e.cfg.HealthTimeout.Duration,
		e.cfg.HealthInterval.Duration,
		minDuration(e.cfg.StabilityWindow.Duration, 3*time.Second),
		exitedCh,
	)
	return hr, err
}

// Upgrade executes the full 5-step atomic safe upgrade workflow:
//  1. Download / verify SHA-256 / extract to staging / preflight --version check
//  2. Online SQLite VACUUM INTO snapshot + schema fingerprint
//  3. Graceful stop old process -> atomic symlink swap -> start candidate
//  4. Health observation window (/api/health version match + stability soak)
//  5. Automatic rollback on any failure (symlink restore + conditional DB restore + restart old)
func (e *Engine) Upgrade(ctx context.Context, req UpgradeRequest) (UpgradeResult, error) {
	if !e.opMu.TryLock() {
		return UpgradeResult{}, ErrOperationInProgress
	}
	defer e.opMu.Unlock()

	opID := newOpID("upg")
	startedAt := time.Now().UTC()

	var fromRelease, fromVersion string
	if curSpec, err := e.store.CurrentLaunchSpec(); err == nil {
		fromRelease = curSpec.ReleaseID
		fromVersion = curSpec.Manifest.Version
	}

	rec := state.OperationRecord{
		ID:          opID,
		Kind:        "upgrade",
		StartedAt:   startedAt,
		FromRelease: fromRelease,
		FromVersion: fromVersion,
	}

	e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: starting step 1/5 (prepare & verify)", opID))
	sdnotify.Status(fmt.Sprintf("upgrading (%s): preparing", opID))

	// Step 1: Acquire archive, verify SHA-256, extract to staging, run --version preflight.
	archivePath, expectedSHA, releaseIDHint, dlCleanup, err := e.resolveArchive(ctx, req)
	if dlCleanup != nil {
		defer dlCleanup()
	}
	if err != nil {
		rec.Status = state.OpFailed
		rec.Error = fmt.Sprintf("prepare archive failed: %v", err)
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec}, err
	}

	stageTxnDir, stagedContentDir, manifest, err := e.store.StageArchive(archivePath, expectedSHA, req.AllowUnverified)
	if err != nil {
		rec.Status = state.OpFailed
		rec.Error = fmt.Sprintf("stage archive failed: %v", err)
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec}, err
	}
	defer os.RemoveAll(stageTxnDir)

	rec.TargetVersion = manifest.Version

	if !req.Force && !req.DryRun && fromVersion != "" &&
		release.NormalizeVersion(manifest.Version) == release.NormalizeVersion(fromVersion) &&
		strings.ToLower(req.Channel) != "nightly" {
		err = fmt.Errorf("already running version %s (pass force=true to reinstall)", fromVersion)
		rec.Status = state.OpFailed
		rec.Error = err.Error()
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec}, err
	}

	preflightOut, err := e.store.PreflightCheck(ctx, stagedContentDir, manifest, e.cfg.PreflightTimeout.Duration)
	if err != nil {
		rec.Status = state.OpFailed
		rec.Error = fmt.Sprintf("preflight check failed: %v", err)
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec, PreflightOutput: preflightOut}, err
	}
	e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: preflight passed (%s)", opID, preflightOut))

	if req.DryRun {
		rec.Status = state.OpSucceeded
		rec.FinishedAt = time.Now().UTC()
		return UpgradeResult{
			Operation:       rec,
			DryRun:          true,
			PreflightOutput: preflightOut,
		}, nil
	}

	// Determine immutable release ID under <root>/releases/.
	desiredID := strings.TrimSpace(req.ReleaseID)
	if desiredID == "" {
		desiredID = releaseIDHint
	}
	if desiredID == "" {
		if manifest.Tag != "" {
			desiredID = manifest.Tag
		} else {
			desiredID = "v" + release.NormalizeVersion(manifest.Version)
		}
	}
	if strings.EqualFold(desiredID, "nightly") {
		suffix := manifest.Commit
		if len(suffix) > 7 {
			suffix = suffix[:7]
		}
		if suffix == "" {
			suffix = time.Now().UTC().Format("20060102T150405Z")
		}
		desiredID = fmt.Sprintf("nightly-%s", suffix)
	}

	finalReleaseID, finalReleaseDir, err := e.store.CommitStaged(stagedContentDir, desiredID)
	if err != nil {
		rec.Status = state.OpFailed
		rec.Error = fmt.Sprintf("commit release failed: %v", err)
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec, PreflightOutput: preflightOut}, err
	}
	rec.TargetRelease = finalReleaseID

	// Step 2: Online SQLite snapshot BEFORE touching the live Hato process or symlinks.
	e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: step 2/5 (SQLite online snapshot)", opID))
	var backupMeta sqlitebackup.Metadata
	hasBackup := false
	if strings.TrimSpace(e.cfg.DBPath) != "" {
		meta, bErr := sqlitebackup.CreateOnlineSnapshot(ctx, e.cfg.DBPath, e.cfg.BackupsDir(), fromVersion, manifest.Version)
		if bErr != nil {
			if errors.Is(bErr, sqlitebackup.ErrDBNotFound) {
				e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: no existing DB at %s; skipping snapshot", opID, e.cfg.DBPath))
			} else {
				_ = os.RemoveAll(finalReleaseDir)
				rec.Status = state.OpFailed
				rec.Error = fmt.Sprintf("pre-upgrade DB snapshot failed: %v", bErr)
				rec.FinishedAt = time.Now().UTC()
				_ = e.stateStore.RecordOperation(rec)
				return UpgradeResult{Operation: rec, PreflightOutput: preflightOut}, bErr
			}
		} else {
			backupMeta = meta
			hasBackup = true
			rec.BackupPath = meta.BackupPath
			e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: DB snapshot created at %s (%d bytes, schema_ver=%d)",
				opID, meta.BackupPath, meta.SizeBytes, meta.Schema.UserVersion))
		}
	}

	// Step 3: Enter maintenance mode, gracefully stop old Hato, atomically switch symlinks, launch candidate.
	e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: step 3/5 (atomic switch -> %s & graceful restart)", opID, finalReleaseID))
	sdnotify.Status(fmt.Sprintf("upgrading to %s", finalReleaseID))
	e.sup.EnterMaintenance()
	defer e.sup.LeaveMaintenance()

	if err := e.sup.StopGraceful(e.cfg.StopTimeout.Duration); err != nil {
		rec.Status = state.OpFailed
		rec.Error = fmt.Sprintf("graceful stop of previous hato failed: %v", err)
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec, PreflightOutput: preflightOut}, err
	}

	oldCurRaw, oldPrevRaw, err := e.store.AtomicSwitch(finalReleaseID)
	if err != nil {
		// Old process was stopped; attempt to bring it back.
		if oldSpec, sErr := e.store.CurrentLaunchSpec(); sErr == nil {
			_, _ = e.sup.StartSpec(oldSpec)
		}
		rec.Status = state.OpFailed
		rec.Error = fmt.Sprintf("atomic symlink switch failed: %v", err)
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec, PreflightOutput: preflightOut}, err
	}

	logSeqStart := e.sup.Logs().CurrentSeq()
	newSpec, specErr := e.store.CurrentLaunchSpec()
	var exitedCh <-chan supervisor.ExitEvent
	var startErr error
	if specErr == nil {
		exitedCh, startErr = e.sup.StartSpec(newSpec)
	} else {
		startErr = specErr
	}

	// Step 4: Health observation window (startup readiness + version verification + stability soak).
	var healthErr error
	if startErr != nil {
		healthErr = fmt.Errorf("start candidate release %s failed: %w", finalReleaseID, startErr)
	} else {
		e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: step 4/5 (health observation window: timeout=%s, stability=%s)",
			opID, e.cfg.HealthTimeout.Duration, e.cfg.StabilityWindow.Duration))
		_, healthErr = e.prober.ObserveCandidate(
			ctx,
			newSpec.ExpectedVersion,
			e.cfg.HealthTimeout.Duration,
			e.cfg.HealthInterval.Duration,
			e.cfg.StabilityWindow.Duration,
			exitedCh,
		)
	}

	if healthErr == nil {
		// Upgrade SUCCEEDED!
		rec.Status = state.OpSucceeded
		rec.ActiveRelease = finalReleaseID
		rec.ActiveVersion = manifest.Version
		rec.FinishedAt = time.Now().UTC()

		_ = e.stateStore.Update(func(st *state.PersistentState) {
			st.ActiveRelease = finalReleaseID
			st.ActiveVersion = manifest.Version
			if fromRelease != "" && fromRelease != finalReleaseID {
				st.PreviousRelease = fromRelease
				st.PreviousVersion = fromVersion
			}
			delete(st.FailedReleases, finalReleaseID)
			r := rec
			st.LastOperation = &r
			st.History = append(st.History, r)
		})

		prunedRel, _ := e.store.PruneReleases(e.cfg.RetainReleases)
		prunedBak, _ := sqlitebackup.PruneBackups(e.cfg.BackupsDir(), e.cfg.RetainBackups)

		e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: SUCCEEDED (%s -> %s)", opID, fromVersion, manifest.Version))
		sdnotify.Status(fmt.Sprintf("running %s (%s)", finalReleaseID, manifest.Version))
		go e.sendNotification("done",
			fmt.Sprintf("Hato 安全升级成功 (%s)", finalReleaseID),
			fmt.Sprintf("已从 %s 原子切换至 %s（健康检查与稳定性观察均通过）。", fromVersion, manifest.Version),
		)

		return UpgradeResult{
			Operation:       rec,
			PreflightOutput: preflightOut,
			PrunedReleases:  prunedRel,
			PrunedBackups:   prunedBak,
		}, nil
	}

	// Step 5: Automatic Rollback!
	e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: step 5/5 (AUTOMATIC ROLLBACK triggered: %v)", opID, healthErr))
	sdnotify.Status(fmt.Sprintf("rolling back from %s", finalReleaseID))

	rec.Error = healthErr.Error()
	rec.LogsTail = e.sup.Logs().Since(logSeqStart, 60)

	_ = e.sup.StopGraceful(e.cfg.StopTimeout.Duration)

	if oldCurRaw == "" {
		// No previous release existed (initial bootstrap failed).
		rec.Status = state.OpFailed
		rec.RollbackError = "no previous release available to roll back to"
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec, PreflightOutput: preflightOut}, healthErr
	}

	if rErr := e.store.AtomicRestoreSymlinks(oldCurRaw, oldPrevRaw); rErr != nil {
		rec.Status = state.OpFailed
		rec.RollbackError = fmt.Sprintf("restore symlinks failed: %v", rErr)
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec, PreflightOutput: preflightOut}, fmt.Errorf("%w (rollback failed: %v)", healthErr, rErr)
	}

	// Conditionally restore SQLite snapshot if schema changed, DB is corrupted, or forced.
	if hasBackup {
		postFP, fpErr := sqlitebackup.InspectSchema(ctx, e.cfg.DBPath)
		qcErr := sqlitebackup.QuickCheck(ctx, e.cfg.DBPath)
		schemaChanged := fpErr != nil || postFP.ChangedFrom(backupMeta.Schema)
		rec.DBSchemaChanged = schemaChanged

		if req.ForceDBRestore || schemaChanged || qcErr != nil {
			e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: restoring SQLite snapshot %s (schema_changed=%v, quick_check_err=%v, forced=%v)",
				opID, backupMeta.BackupPath, schemaChanged, qcErr, req.ForceDBRestore))
			qDir, restoreErr := sqlitebackup.RestoreSnapshot(ctx, backupMeta.BackupPath, e.cfg.DBPath, e.cfg.BackupsDir())
			if restoreErr != nil {
				rec.RollbackError = fmt.Sprintf("DB snapshot restore failed: %v", restoreErr)
			} else {
				rec.DBRestored = true
				e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: DB snapshot restored cleanly (previous DB quarantined in %s)", opID, qDir))
			}
		} else {
			e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: DB schema unchanged and healthy; keeping current database intact", opID))
		}
	}

	// Bring previous release back online and verify it recovers cleanly.
	oldSpec, oldSpecErr := e.store.CurrentLaunchSpec()
	if oldSpecErr != nil {
		rec.Status = state.OpFailed
		rec.RollbackError = appendErr(rec.RollbackError, fmt.Sprintf("load previous release failed: %v", oldSpecErr))
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec, PreflightOutput: preflightOut}, healthErr
	}

	oldExitCh, oldStartErr := e.sup.StartSpec(oldSpec)
	if oldStartErr != nil {
		rec.Status = state.OpFailed
		rec.RollbackError = appendErr(rec.RollbackError, fmt.Sprintf("restart previous release failed: %v", oldStartErr))
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return UpgradeResult{Operation: rec, PreflightOutput: preflightOut}, healthErr
	}

	_, oldHealthErr := e.prober.ObserveCandidate(
		ctx,
		oldSpec.ExpectedVersion,
		e.cfg.HealthTimeout.Duration,
		e.cfg.HealthInterval.Duration,
		minDuration(e.cfg.StabilityWindow.Duration, 2*time.Second),
		oldExitCh,
	)

	rec.FinishedAt = time.Now().UTC()
	rec.ActiveRelease = oldSpec.ReleaseID
	rec.ActiveVersion = oldSpec.Manifest.Version
	if oldHealthErr != nil {
		rec.Status = state.OpFailed
		rec.RollbackError = appendErr(rec.RollbackError, fmt.Sprintf("previous release failed health check after rollback: %v", oldHealthErr))
	} else if rec.RollbackError != "" {
		rec.Status = state.OpFailed
	} else {
		rec.Status = state.OpRolledBack
	}

	_ = e.stateStore.Update(func(st *state.PersistentState) {
		st.ActiveRelease = oldSpec.ReleaseID
		st.ActiveVersion = oldSpec.Manifest.Version
		st.FailedReleases[finalReleaseID] = healthErr.Error()
		r := rec
		st.LastOperation = &r
		st.History = append(st.History, r)
	})

	e.sup.Logs().Append("hatod", fmt.Sprintf("upgrade[%s]: ROLLED BACK to %s (%s); db_restored=%v",
		opID, oldSpec.ReleaseID, oldSpec.Manifest.Version, rec.DBRestored))
	sdnotify.Status(fmt.Sprintf("rolled back to %s (%s)", oldSpec.ReleaseID, oldSpec.Manifest.Version))

	go e.sendNotification("failed",
		fmt.Sprintf("Hato 升级失败并已自动回滚至 %s", oldSpec.ReleaseID),
		fmt.Sprintf("目标版本 %s (%s) 验收失败：%s。已自动回滚至 %s (%s)，DB 回滚：%v。",
			finalReleaseID, manifest.Version, healthErr.Error(), oldSpec.ReleaseID, oldSpec.Manifest.Version, rec.DBRestored),
	)

	return UpgradeResult{Operation: rec, PreflightOutput: preflightOut}, healthErr
}

// Rollback manually rolls back to the previous (or explicitly specified) release.
func (e *Engine) Rollback(ctx context.Context, req RollbackRequest) (state.OperationRecord, error) {
	if !e.opMu.TryLock() {
		return state.OperationRecord{}, ErrOperationInProgress
	}
	defer e.opMu.Unlock()

	opID := newOpID("rbk")
	startedAt := time.Now().UTC()

	var fromRelease, fromVersion string
	if curSpec, err := e.store.CurrentLaunchSpec(); err == nil {
		fromRelease = curSpec.ReleaseID
		fromVersion = curSpec.Manifest.Version
	}

	targetID := strings.TrimSpace(req.TargetRelease)
	if targetID == "" {
		prevID, _, _, err := e.store.ResolveLink("previous")
		if err != nil {
			return state.OperationRecord{}, fmt.Errorf("no previous release symlink found: %w", err)
		}
		targetID = prevID
	}

	targetSpec, err := e.store.LaunchSpecForID(targetID)
	if err != nil {
		return state.OperationRecord{}, fmt.Errorf("target release %q invalid: %w", targetID, err)
	}

	rec := state.OperationRecord{
		ID:            opID,
		Kind:          "rollback",
		StartedAt:     startedAt,
		FromRelease:   fromRelease,
		FromVersion:   fromVersion,
		TargetRelease: targetID,
		TargetVersion: targetSpec.Manifest.Version,
	}

	restoreMode := strings.ToLower(strings.TrimSpace(req.RestoreDB))
	if restoreMode == "" {
		restoreMode = "auto"
	}
	if restoreMode != "auto" && restoreMode != "always" && restoreMode != "never" {
		return rec, fmt.Errorf("restore_db must be auto, always, or never (got %q)", restoreMode)
	}

	e.sup.EnterMaintenance()
	defer e.sup.LeaveMaintenance()

	e.sup.Logs().Append("hatod", fmt.Sprintf("rollback[%s]: stopping current release %s", opID, fromRelease))
	if err := e.sup.StopGraceful(e.cfg.StopTimeout.Duration); err != nil {
		rec.Status = state.OpFailed
		rec.Error = fmt.Sprintf("stop current release failed: %v", err)
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return rec, err
	}

	oldCurRaw, oldPrevRaw, err := e.store.AtomicSwitch(targetID)
	if err != nil {
		rec.Status = state.OpFailed
		rec.Error = fmt.Sprintf("switch symlink to %s failed: %v", targetID, err)
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return rec, err
	}

	// Handle optional DB snapshot restore while Hato is stopped.
	if restoreMode != "never" && strings.TrimSpace(e.cfg.DBPath) != "" {
		chosenBackup, findErr := e.findBackupForRollback(req.BackupID, targetSpec.Manifest.Version)
		if findErr == nil {
			needRestore := restoreMode == "always"
			if restoreMode == "auto" {
				curFP, fpErr := sqlitebackup.InspectSchema(ctx, e.cfg.DBPath)
				qcErr := sqlitebackup.QuickCheck(ctx, e.cfg.DBPath)
				schemaDiff := fpErr != nil || curFP.ChangedFrom(chosenBackup.Schema)
				rec.DBSchemaChanged = schemaDiff
				needRestore = schemaDiff || qcErr != nil
			}
			if needRestore {
				if _, rErr := sqlitebackup.RestoreSnapshot(ctx, chosenBackup.BackupPath, e.cfg.DBPath, e.cfg.BackupsDir()); rErr != nil {
					_ = e.store.AtomicRestoreSymlinks(oldCurRaw, oldPrevRaw)
					rec.Status = state.OpFailed
					rec.Error = fmt.Sprintf("restore DB snapshot %s failed: %v", chosenBackup.ID, rErr)
					rec.FinishedAt = time.Now().UTC()
					_ = e.stateStore.RecordOperation(rec)
					return rec, rErr
				}
				rec.BackupPath = chosenBackup.BackupPath
				rec.DBRestored = true
			}
		} else if restoreMode == "always" {
			_ = e.store.AtomicRestoreSymlinks(oldCurRaw, oldPrevRaw)
			rec.Status = state.OpFailed
			rec.Error = fmt.Sprintf("requested DB restore but no matching backup found: %v", findErr)
			rec.FinishedAt = time.Now().UTC()
			_ = e.stateStore.RecordOperation(rec)
			return rec, findErr
		}
	}

	logSeqStart := e.sup.Logs().CurrentSeq()
	exitedCh, err := e.sup.StartSpec(targetSpec)
	if err != nil {
		rec.Status = state.OpFailed
		rec.Error = fmt.Sprintf("start rollback target %s failed: %v", targetID, err)
		rec.FinishedAt = time.Now().UTC()
		_ = e.stateStore.RecordOperation(rec)
		return rec, err
	}

	_, hErr := e.prober.ObserveCandidate(
		ctx,
		targetSpec.ExpectedVersion,
		e.cfg.HealthTimeout.Duration,
		e.cfg.HealthInterval.Duration,
		minDuration(e.cfg.StabilityWindow.Duration, 3*time.Second),
		exitedCh,
	)
	rec.FinishedAt = time.Now().UTC()
	rec.ActiveRelease = targetID
	rec.ActiveVersion = targetSpec.Manifest.Version
	if hErr != nil {
		rec.Status = state.OpFailed
		rec.Error = fmt.Sprintf("rollback target failed health check: %v", hErr)
		rec.LogsTail = e.sup.Logs().Since(logSeqStart, 60)
		_ = e.stateStore.RecordOperation(rec)
		return rec, hErr
	}

	rec.Status = state.OpSucceeded
	_ = e.stateStore.Update(func(st *state.PersistentState) {
		st.ActiveRelease = targetID
		st.ActiveVersion = targetSpec.Manifest.Version
		if fromRelease != "" && fromRelease != targetID {
			st.PreviousRelease = fromRelease
			st.PreviousVersion = fromVersion
		}
		r := rec
		st.LastOperation = &r
		st.History = append(st.History, r)
	})

	sdnotify.Status(fmt.Sprintf("running %s (%s)", targetID, targetSpec.Manifest.Version))
	return rec, nil
}

func (e *Engine) resolveArchive(ctx context.Context, req UpgradeRequest) (archivePath, expectedSHA, releaseIDHint string, cleanup func(), err error) {
	// Case 1: Local tarball file.
	if strings.TrimSpace(req.ArchivePath) != "" {
		absPath, err := filepath.Abs(req.ArchivePath)
		if err != nil {
			return "", "", "", nil, err
		}
		if _, err := os.Stat(absPath); err != nil {
			return "", "", "", nil, fmt.Errorf("local archive %q: %w", absPath, err)
		}
		sha := strings.TrimSpace(req.SHA256)
		if sha == "" {
			// Auto-discover sibling SHA256SUMS file if present.
			sumsPath := filepath.Join(filepath.Dir(absPath), "SHA256SUMS")
			if content, rErr := os.ReadFile(sumsPath); rErr == nil {
				sums := release.ParseSHA256Sums(content)
				if h, ok := sums[filepath.Base(absPath)]; ok {
					sha = h
				}
			}
		}
		return absPath, sha, "", nil, nil
	}

	if err := e.store.EnsureLayout(); err != nil {
		return "", "", "", nil, err
	}
	dlDir, err := os.MkdirTemp(e.store.StagingDir, "download-*")
	if err != nil {
		return "", "", "", nil, err
	}
	cleanupFn := func() { _ = os.RemoveAll(dlDir) }

	// Case 2: Direct archive URL.
	if strings.TrimSpace(req.ArchiveURL) != "" {
		assetName := filepath.Base(strings.Split(req.ArchiveURL, "?")[0])
		if assetName == "" || assetName == "." || assetName == "/" {
			assetName = "hato-release.tar.gz"
		}
		dst := filepath.Join(dlDir, assetName)
		if err := e.gh.DownloadFile(ctx, req.ArchiveURL, dst); err != nil {
			cleanupFn()
			return "", "", "", nil, err
		}
		sha := strings.TrimSpace(req.SHA256)
		if sha == "" && strings.TrimSpace(req.ChecksumsURL) != "" {
			sha, err = e.gh.FetchExpectedSHA256(ctx, req.ChecksumsURL, assetName)
			if err != nil {
				cleanupFn()
				return "", "", "", nil, err
			}
		}
		return dst, sha, "", cleanupFn, nil
	}

	// Case 3: GitHub Releases (stable / nightly / explicit tag).
	channel := strings.TrimSpace(req.Channel)
	if channel == "" {
		channel = e.cfg.Channel
	}
	remote, err := e.gh.FetchRelease(ctx, channel, req.Version)
	if err != nil {
		cleanupFn()
		return "", "", "", nil, err
	}
	if remote.AssetURL == "" {
		cleanupFn()
		return "", "", "", nil, fmt.Errorf("release %s has no compatible tarball asset", remote.Tag)
	}
	dst := filepath.Join(dlDir, remote.AssetName)
	if err := e.gh.DownloadFile(ctx, remote.AssetURL, dst); err != nil {
		cleanupFn()
		return "", "", "", nil, err
	}
	sha := strings.TrimSpace(req.SHA256)
	if sha == "" && remote.ChecksumsURL != "" {
		sha, err = e.gh.FetchExpectedSHA256(ctx, remote.ChecksumsURL, remote.AssetName)
		if err != nil && !req.AllowUnverified {
			cleanupFn()
			return "", "", "", nil, err
		}
	}
	return dst, sha, remote.Tag, cleanupFn, nil
}

func (e *Engine) findBackupForRollback(backupID, targetVersion string) (sqlitebackup.Metadata, error) {
	list, err := sqlitebackup.ListBackups(e.cfg.BackupsDir())
	if err != nil {
		return sqlitebackup.Metadata{}, err
	}
	if len(list) == 0 {
		return sqlitebackup.Metadata{}, errors.New("no snapshots found in backups directory")
	}
	if strings.TrimSpace(backupID) != "" {
		for _, m := range list {
			if m.ID == backupID {
				return m, nil
			}
		}
		return sqlitebackup.Metadata{}, fmt.Errorf("backup %q not found", backupID)
	}
	normTarget := release.NormalizeVersion(targetVersion)
	for _, m := range list {
		if release.NormalizeVersion(m.FromVersion) == normTarget {
			return m, nil
		}
	}
	return list[0], nil
}

func (e *Engine) sendNotification(status, title, summary string) {
	if strings.TrimSpace(e.cfg.NotifyURL) == "" {
		return
	}
	payload := map[string]string{
		"source":  "hatod",
		"title":   title,
		"status":  status,
		"summary": summary,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, e.cfg.NotifyURL, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if tok := e.cfg.NotifyToken(); tok != "" {
		req.Header.Set("X-Hato-Event-Token", tok)
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err == nil {
		_ = resp.Body.Close()
	}
}

func newOpID(prefix string) string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%s_%s_%s", prefix, time.Now().UTC().Format("20060102T150405"), hex.EncodeToString(b[:]))
}

func appendErr(existing, extra string) string {
	if existing == "" {
		return extra
	}
	return existing + "; " + extra
}

func minDuration(a, b time.Duration) time.Duration {
	if a <= 0 {
		return 0
	}
	if a < b {
		return a
	}
	return b
}

func compareSemver(a, b string) int {
	pa, okA := parseSemver(a)
	pb, okB := parseSemver(b)
	if !okA || !okB {
		return 0
	}
	for i := 0; i < 3; i++ {
		if pa.nums[i] != pb.nums[i] {
			if pa.nums[i] > pb.nums[i] {
				return 1
			}
			return -1
		}
	}
	if pa.prerelease != pb.prerelease {
		if pa.prerelease {
			return -1
		}
		return 1
	}
	return 0
}

type semverTuple struct {
	nums       [3]int
	prerelease bool
}

func parseSemver(raw string) (semverTuple, bool) {
	s := release.NormalizeVersion(raw)
	if s == "" {
		return semverTuple{}, false
	}
	pre := false
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = true
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return semverTuple{}, false
	}
	var t semverTuple
	t.prerelease = pre
	for i := 0; i < 3; i++ {
		var n int
		if _, err := fmt.Sscanf(parts[i], "%d", &n); err != nil {
			return semverTuple{}, false
		}
		t.nums[i] = n
	}
	return t, true
}

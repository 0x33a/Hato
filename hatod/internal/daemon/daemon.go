package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/0x33a/Hato/hatod/internal/api"
	"github.com/0x33a/Hato/hatod/internal/config"
	"github.com/0x33a/Hato/hatod/internal/release"
	"github.com/0x33a/Hato/hatod/internal/sdnotify"
	"github.com/0x33a/Hato/hatod/internal/state"
	"github.com/0x33a/Hato/hatod/internal/supervisor"
	"github.com/0x33a/Hato/hatod/internal/updater"
)

// Daemon coordinates the file lock, release store, process supervisor,
// atomic updater, control API server, and OS signal lifecycle.
type Daemon struct {
	cfg        config.Config
	lock       *state.FileLock
	stateStore *state.Store
	relStore   *release.Store
	sup        *supervisor.Supervisor
	engine     *updater.Engine
	apiSrv     *api.Server
	logMirror  io.Writer
}

// Options configures optional Daemon hooks.
type Options struct {
	LogMirror io.Writer // defaults to os.Stdout
}

// New initializes all Daemon subsystems without starting background loops yet.
func New(cfg config.Config, opts Options) (*Daemon, error) {
	if err := cfg.NormalizeAndValidate(); err != nil {
		return nil, err
	}
	stripEnv := []string{"NOTIFY_SOCKET", "HATOD_API_TOKEN", "HATOD_NOTIFY_TOKEN", cfg.HTTPTokenEnv, cfg.NotifyTokenEnv}
	relStore := release.NewStore(cfg.RootDir, cfg.BunBin)
	relStore.StripEnvKeys = stripEnv
	if err := relStore.EnsureLayout(); err != nil {
		return nil, err
	}

	lock, err := state.AcquireLock(cfg.LockFile())
	if err != nil {
		return nil, err
	}

	stateStore, err := state.OpenStore(cfg.StateFile())
	if err != nil {
		_ = lock.Release()
		return nil, err
	}

	mirror := opts.LogMirror
	if mirror == nil {
		mirror = os.Stdout
	}

	sup := supervisor.New(supervisor.Options{
		HatoHome:       cfg.HatoHome,
		ChildEnv:       cfg.ChildEnv,
		StripEnvKeys:   stripEnv,
		StopTimeout:    cfg.StopTimeout.Duration,
		BackoffMin:     cfg.RestartBackoffMin.Duration,
		BackoffMax:     cfg.RestartBackoffMax.Duration,
		MaxLogLines:    cfg.MaxLogLines,
		LogMirror:      mirror,
		ResolveCurrent: relStore.CurrentLaunchSpec,
	})

	engine := updater.NewEngine(cfg, relStore, stateStore, sup)
	apiSrv := api.NewServer(cfg, relStore, stateStore, sup, engine)

	return &Daemon{
		cfg:        cfg,
		lock:       lock,
		stateStore: stateStore,
		relStore:   relStore,
		sup:        sup,
		engine:     engine,
		apiSrv:     apiSrv,
		logMirror:  mirror,
	}, nil
}

// Start launches the control API server, recovers any interrupted upgrade transaction,
// respects persistent maintenance/recovery-hold latches, and supervises the current release.
func (d *Daemon) Start() error {
	if err := d.apiSrv.Start(); err != nil {
		return err
	}

	if err := d.engine.RecoverInterruptedTransaction(context.Background()); err != nil {
		d.sup.Logs().Append("hatod", fmt.Sprintf("interrupted transaction recovery failed: %v", err))
	}

	st := d.stateStore.Snapshot()
	if st.RecoveryHold {
		d.sup.EnterRecoveryHold(st.RecoveryHoldReason)
		d.sup.Logs().Append("hatod", fmt.Sprintf("staying in recovery hold (%s); automatic restarts paused", st.RecoveryHoldReason))
		d.sup.StartWatchLoopOnly()
		sdnotify.Ready("recovery-hold")
		return nil
	}
	if st.ManualMaintenance {
		d.sup.EnterPersistentMaintenance(st.MaintenanceReason)
		d.sup.Logs().Append("hatod", fmt.Sprintf("staying in persistent maintenance mode (%s); automatic restarts paused", st.MaintenanceReason))
		d.sup.StartWatchLoopOnly()
		sdnotify.Ready("maintenance")
		return nil
	}

	spec, err := d.relStore.CurrentLaunchSpec()
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			d.sup.Logs().Append("hatod", fmt.Sprintf("no current release linked at %s yet; waiting for bootstrap/upgrade via API", d.relStore.CurrentLink()))
			d.sup.StartWatchLoopOnly()
			sdnotify.Ready("idle (no current release yet)")
			return nil
		}
		d.sup.Logs().Append("hatod", fmt.Sprintf("failed to load current release: %v; staying online in standby for recovery", err))
		d.sup.StartWatchLoopOnly()
		sdnotify.Ready("standby (current release load failed)")
		return nil
	}

	if err := d.sup.StartInitial(); err != nil {
		d.sup.Logs().Append("hatod", fmt.Sprintf("initial hato launch failed: %v; watch loop will retry", err))
		d.sup.StartWatchLoopOnly()
		sdnotify.Ready("retrying initial launch")
		return nil
	}

	_ = d.stateStore.Update(func(st *state.PersistentState) {
		st.ActiveRelease = spec.ReleaseID
		st.ActiveVersion = spec.Manifest.Version
	})
	sdnotify.Ready(fmt.Sprintf("supervising %s (%s)", spec.ReleaseID, spec.Manifest.Version))
	return nil
}

// Run starts the daemon and blocks until ctx is cancelled or SIGTERM/SIGINT arrives.
func (d *Daemon) Run(ctx context.Context) error {
	if err := d.Start(); err != nil {
		_ = d.lock.Release()
		return err
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	select {
	case <-ctx.Done():
	case sig := <-sigCh:
		d.sup.Logs().Append("hatod", fmt.Sprintf("received signal %s; shutting down cleanly...", sig))
	}

	return d.Shutdown()
}

// Shutdown gracefully waits for in-flight lifecycle operations, stops the API server,
// drains Hato, and releases the flock.
func (d *Daemon) Shutdown() error {
	sdnotify.Stopping("draining in-flight operations and hato")
	d.engine.MarkClosing()

	drainTimeout := d.cfg.StopTimeout.Duration + d.cfg.HealthTimeout.Duration + d.cfg.StabilityWindow.Duration + 15*time.Second
	if drainTimeout < 30*time.Second {
		drainTimeout = 30 * time.Second
	}
	drainCtx, drainCancel := context.WithTimeout(context.Background(), drainTimeout)
	defer drainCancel()
	if err := d.engine.WaitIdle(drainCtx); err != nil {
		d.sup.Logs().Append("hatod", fmt.Sprintf("timed out waiting for in-flight operation during shutdown: %v", err))
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = d.apiSrv.Shutdown(shutdownCtx)
	err := d.sup.Shutdown()
	_ = d.lock.Release()
	return err
}

// APIServer exposes the underlying API server (useful in integration tests).
func (d *Daemon) APIServer() *api.Server {
	return d.apiSrv
}

// Engine exposes the underlying updater Engine (useful in integration tests).
func (d *Daemon) Engine() *updater.Engine {
	return d.engine
}

package supervisor

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"github.com/0x33a/Hato/hatod/internal/release"
)

// ExitEvent describes the termination of a supervised Hato child process.
type ExitEvent struct {
	PID      int
	ExitCode int
	Err      error
	ExitedAt time.Time
}

// StatusSnapshot is a point-in-time read-only summary of the supervised process.
type StatusSnapshot struct {
	Running               bool      `json:"running"`
	Maintenance           bool      `json:"maintenance"`
	PersistentMaintenance bool      `json:"persistent_maintenance"`
	MaintenanceReason     string    `json:"maintenance_reason,omitempty"`
	RecoveryHold          bool      `json:"recovery_hold"`
	RecoveryHoldReason    string    `json:"recovery_hold_reason,omitempty"`
	PID                   int       `json:"pid,omitempty"`
	ReleaseID             string    `json:"release_id,omitempty"`
	Version               string    `json:"version,omitempty"`
	StartedAt             time.Time `json:"started_at,omitempty"`
	UptimeSec             int64     `json:"uptime_sec,omitempty"`
	RestartCount          int       `json:"restart_count"`
	LastExitCode          int       `json:"last_exit_code,omitempty"`
	LastExitError         string    `json:"last_exit_error,omitempty"`
	LastExitedAt          time.Time `json:"last_exited_at,omitempty"`
}

type runningChild struct {
	cmd        *exec.Cmd
	pid        int
	pgid       int
	spec       release.LaunchSpec
	startedAt  time.Time
	exitedCh   chan ExitEvent
	manualStop bool
}

// Options configures Supervisor behavior.
type Options struct {
	HatoHome       string
	ChildEnv       map[string]string
	StripEnvKeys   []string
	StopTimeout    time.Duration
	BackoffMin     time.Duration
	BackoffMax     time.Duration
	MaxLogLines    int
	LogMirror      io.Writer
	ResolveCurrent func() (release.LaunchSpec, error)
}

// Supervisor manages the Hato child process lifecycle in its own process group,
// providing graceful SIGTERM->SIGKILL shutdown, log capture, and crash-loop backoff.
type Supervisor struct {
	opts Options
	logs *RingBuffer

	mu                    sync.Mutex
	child                 *runningChild
	maintenance           bool
	persistentMaintenance bool
	maintenanceReason     string
	recoveryHold          bool
	recoveryHoldReason    string
	shuttingDown          bool
	restartCount          int
	lastExitCode          int
	lastExitError         string
	lastExitedAt          time.Time
	backoff               time.Duration
	loopStarted           bool
	loopStopCh            chan struct{}
	loopDoneCh            chan struct{}
}

// New creates a Supervisor instance.
func New(opts Options) *Supervisor {
	if opts.StopTimeout <= 0 {
		opts.StopTimeout = 20 * time.Second
	}
	if opts.BackoffMin <= 0 {
		opts.BackoffMin = 1 * time.Second
	}
	if opts.BackoffMax < opts.BackoffMin {
		opts.BackoffMax = opts.BackoffMin
	}
	return &Supervisor{
		opts:       opts,
		logs:       NewRingBuffer(opts.MaxLogLines, opts.LogMirror),
		backoff:    opts.BackoffMin,
		loopStopCh: make(chan struct{}),
		loopDoneCh: make(chan struct{}),
	}
}

// Logs returns the supervisor's child log ring buffer.
func (s *Supervisor) Logs() *RingBuffer {
	return s.logs
}

// Status returns a thread-safe snapshot of the supervised child state.
func (s *Supervisor) Status() StatusSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()

	snap := StatusSnapshot{
		Maintenance:           s.maintenance || s.persistentMaintenance,
		PersistentMaintenance: s.persistentMaintenance,
		MaintenanceReason:     s.maintenanceReason,
		RecoveryHold:          s.recoveryHold,
		RecoveryHoldReason:    s.recoveryHoldReason,
		RestartCount:          s.restartCount,
		LastExitCode:          s.lastExitCode,
		LastExitError:         s.lastExitError,
		LastExitedAt:          s.lastExitedAt,
	}
	if s.child != nil {
		snap.Running = true
		snap.PID = s.child.pid
		snap.ReleaseID = s.child.spec.ReleaseID
		snap.Version = s.child.spec.Manifest.Version
		snap.StartedAt = s.child.startedAt
		snap.UptimeSec = int64(time.Since(s.child.startedAt).Seconds())
	}
	return snap
}

// StartInitial launches the current release and starts the background crash-recovery loop.
func (s *Supervisor) StartInitial() error {
	if s.opts.ResolveCurrent == nil {
		return errors.New("ResolveCurrent callback not configured")
	}
	spec, err := s.opts.ResolveCurrent()
	if err != nil {
		return err
	}
	if _, err := s.StartSpec(spec); err != nil {
		return err
	}
	s.startWatchLoop()
	return nil
}

// StartWatchLoopOnly starts the supervision watch loop without immediately launching a child
// (useful when bootstrapping or testing).
func (s *Supervisor) StartWatchLoopOnly() {
	s.startWatchLoop()
}

func (s *Supervisor) startWatchLoop() {
	s.mu.Lock()
	if s.loopStarted {
		s.mu.Unlock()
		return
	}
	s.loopStarted = true
	s.mu.Unlock()
	go s.watchLoop()
}

// EnterMaintenance disables automatic crash-restart so the updater can orchestrate
// stop -> symlink swap -> candidate start -> health observation -> rollback cleanly.
func (s *Supervisor) EnterMaintenance() {
	s.mu.Lock()
	s.maintenance = true
	s.mu.Unlock()
}

// LeaveMaintenance re-enables automatic crash-restart (unless persistent maintenance or
// recovery hold is active) and resets backoff.
func (s *Supervisor) LeaveMaintenance() {
	s.mu.Lock()
	s.maintenance = false
	s.backoff = s.opts.BackoffMin
	s.mu.Unlock()
}

// EnterPersistentMaintenance pauses automatic restarts across operations and daemon restarts.
func (s *Supervisor) EnterPersistentMaintenance(reason string) {
	s.mu.Lock()
	s.persistentMaintenance = true
	s.maintenanceReason = reason
	s.mu.Unlock()
}

// LeavePersistentMaintenance clears persistent maintenance mode.
func (s *Supervisor) LeavePersistentMaintenance() {
	s.mu.Lock()
	s.persistentMaintenance = false
	s.maintenanceReason = ""
	s.backoff = s.opts.BackoffMin
	s.mu.Unlock()
}

// EnterRecoveryHold latches automatic restarts off after a rollback/recovery failure
// so hatod never restarts an incompatible or unhealthy release automatically.
func (s *Supervisor) EnterRecoveryHold(reason string) {
	s.mu.Lock()
	s.recoveryHold = true
	s.recoveryHoldReason = reason
	s.mu.Unlock()
}

// ClearRecoveryHold clears the recovery-hold latch after operator or transaction recovery.
func (s *Supervisor) ClearRecoveryHold() {
	s.mu.Lock()
	s.recoveryHold = false
	s.recoveryHoldReason = ""
	s.backoff = s.opts.BackoffMin
	s.mu.Unlock()
}

// StartSpec starts a child process for the given LaunchSpec. Any existing child must be stopped first.
// Returns the child's exit event channel (buffered size 1, closed after sending ExitEvent).
func (s *Supervisor) StartSpec(spec release.LaunchSpec) (<-chan ExitEvent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shuttingDown {
		return nil, errors.New("cannot start child: supervisor is shutting down")
	}
	if s.child != nil {
		return nil, fmt.Errorf("cannot start %s: child pid %d is still running", spec.ReleaseID, s.child.pid)
	}
	return s.startLocked(spec)
}

func (s *Supervisor) startLocked(spec release.LaunchSpec) (<-chan ExitEvent, error) {
	cmd := exec.Command(spec.Command, spec.Args...)
	cmd.Dir = spec.WorkDir
	cmd.Env = s.buildChildEnv()
	// Place child in its own process group so graceful stop & SIGKILL clean up
	// Hato and any subprocesses (MCP servers, Playwright, etc.) cleanly.
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}

	stdoutW := s.logs.LineWriter("stdout", defaultMaxLineBytes)
	stderrW := s.logs.LineWriter("stderr", defaultMaxLineBytes)
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW
	// Bound Wait() after child exit even if an orphaned grandchild still holds stdout/stderr FDs.
	cmd.WaitDelay = 2 * time.Second

	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start %q %v: %w", spec.Command, spec.Args, err)
	}

	pid := cmd.Process.Pid
	pgid, pgErr := syscall.Getpgid(pid)
	if pgErr != nil {
		pgid = pid
	}

	ch := &runningChild{
		cmd:       cmd,
		pid:       pid,
		pgid:      pgid,
		spec:      spec,
		startedAt: time.Now().UTC(),
		exitedCh:  make(chan ExitEvent, 1),
	}
	s.child = ch
	s.logs.Append("hatod", fmt.Sprintf("started hato release=%s version=%s pid=%d pgid=%d cmd=%s",
		spec.ReleaseID, spec.Manifest.Version, pid, pgid, spec.Command))

	go func() {
		waitErr := cmd.Wait()
		stdoutW.Flush()
		stderrW.Flush()

		exitCode := 0
		if cmd.ProcessState != nil {
			exitCode = cmd.ProcessState.ExitCode()
		}
		if errors.Is(waitErr, exec.ErrWaitDelay) {
			s.logs.Append("hatod", fmt.Sprintf("hato pid=%d exited with WaitDelay exceeded (lingering stdio fd closed)", pid))
			if exitCode == 0 {
				waitErr = nil
			}
		} else if waitErr != nil {
			var ee *exec.ExitError
			if errors.As(waitErr, &ee) {
				exitCode = ee.ExitCode()
			} else if cmd.ProcessState == nil {
				exitCode = -1
			}
		}

		ev := ExitEvent{
			PID:      pid,
			ExitCode: exitCode,
			Err:      waitErr,
			ExitedAt: time.Now().UTC(),
		}

		s.mu.Lock()
		if s.child == ch {
			s.child = nil
		}
		s.lastExitCode = exitCode
		s.lastExitedAt = ev.ExitedAt
		if waitErr != nil {
			s.lastExitError = waitErr.Error()
		} else {
			s.lastExitError = ""
		}
		if time.Since(ch.startedAt) >= 60*time.Second {
			s.backoff = s.opts.BackoffMin
		}
		wasManual := ch.manualStop
		s.mu.Unlock()

		if wasManual {
			s.logs.Append("hatod", fmt.Sprintf("hato pid=%d stopped gracefully (exit_code=%d)", pid, exitCode))
		} else {
			s.logs.Append("hatod", fmt.Sprintf("hato pid=%d exited unexpectedly (exit_code=%d, err=%v)", pid, exitCode, waitErr))
		}

		ch.exitedCh <- ev
		close(ch.exitedCh)
	}()

	return ch.exitedCh, nil
}

// StopGraceful sends SIGTERM to Hato, waits up to StopTimeout for clean shutdown,
// escalates to SIGKILL on the child process group if needed, and sweeps stragglers.
func (s *Supervisor) StopGraceful(timeout time.Duration) error {
	if timeout <= 0 {
		timeout = s.opts.StopTimeout
	}

	s.mu.Lock()
	ch := s.child
	if ch == nil {
		s.mu.Unlock()
		return nil
	}
	ch.manualStop = true
	pid := ch.pid
	pgid := ch.pgid
	exitedCh := ch.exitedCh
	s.mu.Unlock()

	s.logs.Append("hatod", fmt.Sprintf("sending SIGTERM to hato pid=%d (timeout=%s)", pid, timeout))
	_ = syscall.Kill(pid, syscall.SIGTERM)

	timer := time.NewTimer(timeout)
	defer timer.Stop()

	select {
	case <-exitedCh:
		// Give sub-processes in the group a short moment, then sweep any lingering orphans in -pgid.
		if pgid > 0 {
			_ = syscall.Kill(-pgid, syscall.SIGTERM)
			time.Sleep(150 * time.Millisecond)
			_ = syscall.Kill(-pgid, syscall.SIGKILL)
		}
		return nil
	case <-timer.C:
		s.logs.Append("hatod", fmt.Sprintf("hato pid=%d did not exit within %s; sending SIGKILL to pgid=%d", pid, timeout, pgid))
		if pgid > 0 {
			_ = syscall.Kill(-pgid, syscall.SIGKILL)
		} else {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		select {
		case <-exitedCh:
			return nil
		case <-time.After(5 * time.Second):
			return fmt.Errorf("timed out waiting for killed process pid=%d to reap", pid)
		}
	}
}

// Shutdown stops the crash-recovery loop and gracefully terminates the child process.
func (s *Supervisor) Shutdown() error {
	s.mu.Lock()
	started := s.loopStarted
	if !s.shuttingDown {
		s.shuttingDown = true
		close(s.loopStopCh)
	}
	s.mu.Unlock()

	if started {
		<-s.loopDoneCh
	}
	return s.StopGraceful(s.opts.StopTimeout)
}

func (s *Supervisor) watchLoop() {
	defer close(s.loopDoneCh)
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-s.loopStopCh:
			return
		case <-ticker.C:
		}

		s.mu.Lock()
		if s.shuttingDown || s.maintenance || s.persistentMaintenance || s.recoveryHold || s.child != nil {
			s.mu.Unlock()
			continue
		}
		wait := s.backoff
		nextBackoff := s.backoff * 2
		if nextBackoff > s.opts.BackoffMax {
			nextBackoff = s.opts.BackoffMax
		}
		s.backoff = nextBackoff
		s.mu.Unlock()

		s.logs.Append("hatod", fmt.Sprintf("restarting hato in %s...", wait))
		timer := time.NewTimer(wait)
		select {
		case <-s.loopStopCh:
			timer.Stop()
			return
		case <-timer.C:
		}

		s.mu.Lock()
		if s.shuttingDown || s.maintenance || s.persistentMaintenance || s.recoveryHold || s.child != nil {
			s.mu.Unlock()
			continue
		}
		s.mu.Unlock()

		if s.opts.ResolveCurrent == nil {
			continue
		}
		spec, err := s.opts.ResolveCurrent()
		if err != nil {
			s.logs.Append("hatod", fmt.Sprintf("failed to resolve current release for restart: %v", err))
			continue
		}

		s.mu.Lock()
		if s.shuttingDown || s.maintenance || s.persistentMaintenance || s.recoveryHold || s.child != nil {
			s.mu.Unlock()
			continue
		}
		if _, err := s.startLocked(spec); err != nil {
			s.logs.Append("hatod", fmt.Sprintf("failed to restart hato: %v", err))
		} else {
			s.restartCount++
		}
		s.mu.Unlock()
	}
}

func (s *Supervisor) buildChildEnv() []string {
	strip := map[string]bool{
		"NOTIFY_SOCKET": true,
	}
	for _, k := range s.opts.StripEnvKeys {
		if trimmed := trimSpace(k); trimmed != "" {
			strip[trimmed] = true
		}
	}

	envMap := make(map[string]string)
	for _, kv := range os.Environ() {
		if idx := indexByte(kv, '='); idx > 0 {
			key := kv[:idx]
			if strip[key] {
				continue
			}
			envMap[key] = kv[idx+1:]
		}
	}
	if s.opts.HatoHome != "" {
		envMap["HATO_HOME"] = s.opts.HatoHome
	}
	for k, v := range s.opts.ChildEnv {
		envMap[k] = v
	}
	out := make([]string, 0, len(envMap))
	for k, v := range envMap {
		out = append(out, k+"="+v)
	}
	return out
}

func trimSpace(s string) string {
	start, end := 0, len(s)
	for start < end && (s[start] == ' ' || s[start] == '\t' || s[start] == '\r' || s[start] == '\n') {
		start++
	}
	for end > start && (s[end-1] == ' ' || s[end-1] == '\t' || s[end-1] == '\r' || s[end-1] == '\n') {
		end--
	}
	return s[start:end]
}

func indexByte(s string, b byte) int {
	for i := 0; i < len(s); i++ {
		if s[i] == b {
			return i
		}
	}
	return -1
}

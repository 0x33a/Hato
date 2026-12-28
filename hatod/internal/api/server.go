package api

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/0x33a/Hato/hatod/internal/config"
	"github.com/0x33a/Hato/hatod/internal/release"
	"github.com/0x33a/Hato/hatod/internal/sqlitebackup"
	"github.com/0x33a/Hato/hatod/internal/state"
	"github.com/0x33a/Hato/hatod/internal/supervisor"
	"github.com/0x33a/Hato/hatod/internal/updater"
	"github.com/0x33a/Hato/hatod/internal/version"
)

// StatusResponse is returned by GET /v1/status.
type StatusResponse struct {
	OK            bool                       `json:"ok"`
	DaemonVersion string                     `json:"daemon_version"`
	DaemonPID     int                        `json:"daemon_pid"`
	DaemonUptime  int64                      `json:"daemon_uptime_sec"`
	RootDir       string                     `json:"root_dir"`
	DBPath        string                     `json:"db_path"`
	Channel       string                     `json:"channel"`
	CurrentLink   string                     `json:"current_release,omitempty"`
	PreviousLink  string                     `json:"previous_release,omitempty"`
	Supervisor    supervisor.StatusSnapshot  `json:"supervisor"`
	Health        *supervisor.HealthResponse `json:"health,omitempty"`
	HealthError   string                     `json:"health_error,omitempty"`
	State         state.PersistentState      `json:"state"`
}

// Server serves hatod's JSON control API over a local Unix socket (0600)
// and an optional loopback TCP listener protected by Bearer token auth.
type Server struct {
	cfg        config.Config
	store      *release.Store
	stateStore *state.Store
	sup        *supervisor.Supervisor
	engine     *updater.Engine
	prober     *supervisor.HealthProber
	startedAt  time.Time

	unixServer *http.Server
	unixLn     net.Listener
	tcpServer  *http.Server
	tcpLn      net.Listener
}

// NewServer creates a control API server.
func NewServer(
	cfg config.Config,
	store *release.Store,
	stateStore *state.Store,
	sup *supervisor.Supervisor,
	engine *updater.Engine,
) *Server {
	return &Server{
		cfg:        cfg,
		store:      store,
		stateStore: stateStore,
		sup:        sup,
		engine:     engine,
		prober:     supervisor.NewHealthProber(cfg.HealthURL),
		startedAt:  time.Now().UTC(),
	}
}

// Start binds the Unix domain socket and optional loopback HTTP server.
func (s *Server) Start() error {
	if err := os.MkdirAll(filepath.Dir(s.cfg.SocketPath), 0o700); err != nil {
		return fmt.Errorf("mkdir socket dir: %w", err)
	}
	// Safe because daemon holds exclusive flock before calling Start().
	_ = os.Remove(s.cfg.SocketPath)

	unixLn, err := net.Listen("unix", s.cfg.SocketPath)
	if err != nil {
		return fmt.Errorf("listen unix socket %q: %w", s.cfg.SocketPath, err)
	}
	if err := os.Chmod(s.cfg.SocketPath, 0o600); err != nil {
		_ = unixLn.Close()
		return fmt.Errorf("chmod unix socket %q: %w", s.cfg.SocketPath, err)
	}
	s.unixLn = unixLn
	s.unixServer = &http.Server{
		Handler:           s.routes(false),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		_ = s.unixServer.Serve(unixLn)
	}()

	if strings.TrimSpace(s.cfg.HTTPListen) != "" {
		tcpLn, err := net.Listen("tcp", s.cfg.HTTPListen)
		if err != nil {
			_ = s.unixServer.Close()
			return fmt.Errorf("listen tcp %q: %w", s.cfg.HTTPListen, err)
		}
		s.tcpLn = tcpLn
		s.tcpServer = &http.Server{
			Handler:           s.routes(true),
			ReadHeaderTimeout: 10 * time.Second,
		}
		go func() {
			_ = s.tcpServer.Serve(tcpLn)
		}()
	}
	return nil
}

// Shutdown gracefully closes both API listeners and removes the Unix socket file.
func (s *Server) Shutdown(ctx context.Context) error {
	var firstErr error
	if s.unixServer != nil {
		if err := s.unixServer.Shutdown(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
		_ = os.Remove(s.cfg.SocketPath)
	}
	if s.tcpServer != nil {
		if err := s.tcpServer.Shutdown(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// TCPAddr returns the bound loopback TCP address if enabled (useful in tests with :0).
func (s *Server) TCPAddr() string {
	if s.tcpLn == nil {
		return ""
	}
	return s.tcpLn.Addr().String()
}

func (s *Server) routes(requireTokenAuth bool) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/status", s.handleStatus)
	mux.HandleFunc("/v1/releases", s.handleReleases)
	mux.HandleFunc("/v1/backups", s.handleBackups)
	mux.HandleFunc("/v1/logs", s.handleLogs)
	mux.HandleFunc("/v1/check-update", s.handleCheckUpdate)
	mux.HandleFunc("/v1/upgrade", s.handleUpgrade)
	mux.HandleFunc("/v1/rollback", s.handleRollback)
	mux.HandleFunc("/v1/restart", s.handleRestart)
	mux.HandleFunc("/v1/backup", s.handleBackup)
	mux.HandleFunc("/v1/prune", s.handlePrune)
	mux.HandleFunc("/v1/maintenance", s.handleMaintenance)

	if !requireTokenAuth {
		return mux
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		expected := s.cfg.HTTPToken()
		if expected == "" {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{
				"ok":    false,
				"error": fmt.Sprintf("TCP API token env %q is not set", s.cfg.HTTPTokenEnv),
			})
			return
		}
		auth := r.Header.Get("Authorization")
		token := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
		if !strings.HasPrefix(auth, "Bearer ") || subtle.ConstantTimeCompare([]byte(token), []byte(expected)) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]any{
				"ok":    false,
				"error": "unauthorized: invalid or missing Bearer token",
			})
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	curID, _, _, _ := s.store.ResolveLink("current")
	prevID, _, _, _ := s.store.ResolveLink("previous")

	resp := StatusResponse{
		OK:            true,
		DaemonVersion: version.Version,
		DaemonPID:     os.Getpid(),
		DaemonUptime:  int64(time.Since(s.startedAt).Seconds()),
		RootDir:       s.cfg.RootDir,
		DBPath:        s.cfg.DBPath,
		Channel:       s.cfg.Channel,
		CurrentLink:   curID,
		PreviousLink:  prevID,
		Supervisor:    s.sup.Status(),
		State:         s.stateStore.Snapshot(),
	}
	if hr, err := s.prober.Probe(r.Context()); err == nil {
		resp.Health = &hr
	} else {
		resp.HealthError = err.Error()
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleReleases(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	list, err := s.store.ListReleases()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "releases": list})
}

func (s *Server) handleBackups(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	list, err := sqlitebackup.ListBackups(s.cfg.BackupsDir())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "backups": list})
}

func (s *Server) handleLogs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	lines := 100
	if raw := r.URL.Query().Get("lines"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			lines = n
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"lines": s.sup.Logs().Tail(lines),
	})
}

func (s *Server) handleCheckUpdate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	channel := r.URL.Query().Get("channel")
	res, err := s.engine.CheckUpdate(r.Context(), channel)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "result": res})
}

func isAsyncRequest(r *http.Request) bool {
	q := strings.TrimSpace(r.URL.Query().Get("async"))
	return q == "1" || strings.EqualFold(q, "true")
}

func (s *Server) writeAsyncAccepted(w http.ResponseWriter, opID, action string) {
	writeJSON(w, http.StatusAccepted, map[string]any{
		"ok":       true,
		"accepted": true,
		"operation": map[string]any{
			"operation_id": opID,
			"action":       action,
			"status":       "accepted",
		},
	})
}

func (s *Server) handleUpgrade(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var req updater.UpgradeRequest
	if err := decodeJSONOptional(r.Body, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if isAsyncRequest(r) {
		opID, err := s.engine.UpgradeAsync(req)
		if err != nil {
			code := http.StatusInternalServerError
			if errors.Is(err, updater.ErrOperationInProgress) {
				code = http.StatusConflict
			} else if errors.Is(err, updater.ErrDaemonShuttingDown) {
				code = http.StatusServiceUnavailable
			}
			writeError(w, code, err)
			return
		}
		s.writeAsyncAccepted(w, opID, "upgrade")
		return
	}
	res, err := s.engine.Upgrade(context.WithoutCancel(r.Context()), req)
	if err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, updater.ErrOperationInProgress) {
			code = http.StatusConflict
		} else if errors.Is(err, updater.ErrDaemonShuttingDown) {
			code = http.StatusServiceUnavailable
		}
		writeJSON(w, code, map[string]any{
			"ok":     false,
			"error":  err.Error(),
			"result": res,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"result": res,
	})
}

func (s *Server) handleRollback(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var req updater.RollbackRequest
	if err := decodeJSONOptional(r.Body, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if isAsyncRequest(r) {
		opID, err := s.engine.RollbackAsync(req)
		if err != nil {
			code := http.StatusInternalServerError
			if errors.Is(err, updater.ErrOperationInProgress) {
				code = http.StatusConflict
			} else if errors.Is(err, updater.ErrDaemonShuttingDown) {
				code = http.StatusServiceUnavailable
			}
			writeError(w, code, err)
			return
		}
		s.writeAsyncAccepted(w, opID, "rollback")
		return
	}
	rec, err := s.engine.Rollback(context.WithoutCancel(r.Context()), req)
	if err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, updater.ErrOperationInProgress) {
			code = http.StatusConflict
		} else if errors.Is(err, updater.ErrDaemonShuttingDown) {
			code = http.StatusServiceUnavailable
		}
		writeJSON(w, code, map[string]any{
			"ok":        false,
			"error":     err.Error(),
			"operation": rec,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"operation": rec,
	})
}

func (s *Server) handleRestart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	if isAsyncRequest(r) {
		opID, err := s.engine.RestartAsync()
		if err != nil {
			code := http.StatusInternalServerError
			if errors.Is(err, updater.ErrOperationInProgress) {
				code = http.StatusConflict
			} else if errors.Is(err, updater.ErrDaemonShuttingDown) {
				code = http.StatusServiceUnavailable
			}
			writeError(w, code, err)
			return
		}
		s.writeAsyncAccepted(w, opID, "restart")
		return
	}
	hr, err := s.engine.Restart(context.WithoutCancel(r.Context()))
	if err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, updater.ErrOperationInProgress) {
			code = http.StatusConflict
		} else if errors.Is(err, updater.ErrDaemonShuttingDown) {
			code = http.StatusServiceUnavailable
		}
		writeError(w, code, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "health": hr})
}

func (s *Server) handleBackup(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	meta, err := s.engine.CreateManualBackup(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "backup": meta})
}

func (s *Server) handlePrune(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	res, err := s.engine.Prune()
	if err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, updater.ErrOperationInProgress) {
			code = http.StatusConflict
		} else if errors.Is(err, updater.ErrDaemonShuttingDown) {
			code = http.StatusServiceUnavailable
		}
		writeError(w, code, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "result": res})
}

func (s *Server) handleMaintenance(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var req updater.MaintenanceRequest
	if err := decodeJSONOptional(r.Body, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if err := s.engine.SetMaintenance(context.WithoutCancel(r.Context()), req); err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, updater.ErrOperationInProgress) {
			code = http.StatusConflict
		} else if errors.Is(err, updater.ErrDaemonShuttingDown) {
			code = http.StatusServiceUnavailable
		}
		writeError(w, code, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                     true,
		"persistent_maintenance": req.Enabled,
		"reason":                 req.Reason,
	})
}

func decodeJSONOptional(body io.Reader, dst any) error {
	raw, err := io.ReadAll(io.LimitReader(body, 1<<20))
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	return json.Unmarshal(raw, dst)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}

func writeError(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]any{
		"ok":    false,
		"error": err.Error(),
	})
}

func writeMethodNotAllowed(w http.ResponseWriter) {
	writeJSON(w, http.StatusMethodNotAllowed, map[string]any{
		"ok":    false,
		"error": "method not allowed",
	})
}

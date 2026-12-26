package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/0x33a/Hato/hatod/internal/config"
	"github.com/0x33a/Hato/hatod/internal/release"
	"github.com/0x33a/Hato/hatod/internal/state"
	"github.com/0x33a/Hato/hatod/internal/supervisor"
	"github.com/0x33a/Hato/hatod/internal/updater"
)

func TestAsyncRestartAcceptedConflictAndWaitIdle(t *testing.T) {
	root := t.TempDir()
	cfg := config.Default()
	cfg.RootDir = root
	cfg.HatoHome = filepath.Join(root, "home")
	cfg.DBPath = filepath.Join(cfg.HatoHome, "data", "hato.db")
	cfg.SocketPath = filepath.Join(root, "state", "hatod.sock")
	cfg.HealthURL = "http://127.0.0.1:1/api/health"
	cfg.StopTimeout = config.Duration{Duration: 300 * time.Millisecond}
	cfg.HealthTimeout = config.Duration{Duration: 200 * time.Millisecond}
	cfg.HealthInterval = config.Duration{Duration: 25 * time.Millisecond}
	cfg.StabilityWindow = config.Duration{Duration: 50 * time.Millisecond}

	store := release.NewStore(root, "bun")
	if err := store.EnsureLayout(); err != nil {
		t.Fatalf("EnsureLayout: %v", err)
	}
	stStore, err := state.OpenStore(filepath.Join(root, "state", "state.json"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	sup := supervisor.New(supervisor.Options{
		HatoHome:    cfg.HatoHome,
		StopTimeout: cfg.StopTimeout.Duration,
	})
	defer func() { _ = sup.Shutdown() }()

	// Launch a child process that traps SIGTERM briefly so RestartAsync deterministically
	// holds the engine lifecycle lock while we send the concurrent request.
	relDir := filepath.Join(root, "releases", "v0.1.0")
	if err := os.MkdirAll(filepath.Join(relDir, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(relDir, "bin", "hato")
	script := "#!/bin/sh\ntrap 'sleep 0.25; exit 0' TERM\nsleep 10\n"
	if err := os.WriteFile(scriptPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := `{"manifest_version":1,"version":"0.1.0","tag":"v0.1.0","channel":"stable","entrypoint":"bin/hato","args":["start"],"version_args":["--version"],"runtime_mode":"binary"}`
	if err := os.WriteFile(filepath.Join(relDir, "manifest.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.AtomicSwitch("v0.1.0"); err != nil {
		t.Fatalf("AtomicSwitch: %v", err)
	}
	spec, err := store.CurrentLaunchSpec()
	if err != nil {
		t.Fatalf("CurrentLaunchSpec: %v", err)
	}
	if _, err := sup.StartSpec(spec); err != nil {
		t.Fatalf("StartSpec: %v", err)
	}

	eng := updater.NewEngine(cfg, store, stStore, sup)
	srv := NewServer(cfg, store, stStore, sup, eng)
	handler := srv.routes(false)

	req1 := httptest.NewRequest(http.MethodPost, "/v1/restart?async=1", nil)
	rec1 := httptest.NewRecorder()
	handler.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d body=%s", rec1.Code, rec1.Body.String())
	}

	var body struct {
		OK        bool `json:"ok"`
		Accepted  bool `json:"accepted"`
		Operation struct {
			OperationID string `json:"operation_id"`
			Action      string `json:"action"`
			Status      string `json:"status"`
		} `json:"operation"`
	}
	if err := json.Unmarshal(rec1.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal 202 body: %v", err)
	}
	if !body.OK || !body.Accepted || body.Operation.Status != "accepted" || body.Operation.Action != "restart" || body.Operation.OperationID == "" {
		t.Fatalf("unexpected 202 payload: %+v", body)
	}

	req2 := httptest.NewRequest(http.MethodPost, "/v1/restart?async=1", nil)
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict while async restart is active, got %d body=%s", rec2.Code, rec2.Body.String())
	}

	waitCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := eng.WaitIdle(waitCtx); err != nil {
		t.Fatalf("WaitIdle failed: %v", err)
	}
}

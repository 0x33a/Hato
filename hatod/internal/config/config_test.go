package config

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLoadTOMLAndValidation(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "hatod.toml")
	content := `
root_dir = "` + filepath.Join(dir, "root") + `"
hato_home = "` + filepath.Join(dir, "home") + `"
http_listen = "127.0.0.1:3821"
channel = "nightly"
health_timeout = "12s"
health_interval = "250ms"
stability_window = "3s"
stop_timeout = "15s"
retain_releases = 4
retain_backups = 6

[child_env]
FOO = "bar"
`
	if err := os.WriteFile(cfgPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := Load(cfgPath)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if cfg.Channel != "nightly" {
		t.Fatalf("expected nightly, got %q", cfg.Channel)
	}
	if cfg.HealthTimeout.Duration != 12*time.Second {
		t.Fatalf("expected 12s, got %v", cfg.HealthTimeout.Duration)
	}
	if cfg.HealthInterval.Duration != 250*time.Millisecond {
		t.Fatalf("expected 250ms, got %v", cfg.HealthInterval.Duration)
	}
	if cfg.DBPath != filepath.Join(dir, "home", "hato.db") {
		t.Fatalf("unexpected derived db_path: %q", cfg.DBPath)
	}
	if cfg.SocketPath != filepath.Join(dir, "root", "state", "hatod.sock") {
		t.Fatalf("unexpected derived socket_path: %q", cfg.SocketPath)
	}
	if cfg.ChildEnv["FOO"] != "bar" {
		t.Fatalf("expected child_env FOO=bar, got %#v", cfg.ChildEnv)
	}
}

func TestRejectNonLoopbackHTTPListen(t *testing.T) {
	cfg := Default()
	cfg.RootDir = t.TempDir()
	cfg.HTTPListen = "0.0.0.0:3821"
	if err := cfg.NormalizeAndValidate(); err == nil {
		t.Fatal("expected error for non-loopback http_listen, got nil")
	}
}

func TestLoadRawOverrideRootDerivesSocketPath(t *testing.T) {
	cfg, err := LoadRaw("")
	if err != nil {
		t.Fatalf("LoadRaw: %v", err)
	}
	customRoot := filepath.Join(t.TempDir(), "custom-root")
	cfg.RootDir = customRoot
	if err := cfg.NormalizeAndValidate(); err != nil {
		t.Fatalf("NormalizeAndValidate: %v", err)
	}
	wantSock := filepath.Join(customRoot, "state", "hatod.sock")
	if cfg.SocketPath != wantSock {
		t.Fatalf("expected SocketPath=%q, got %q", wantSock, cfg.SocketPath)
	}
}

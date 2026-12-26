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
http_listen = "127.0.0.1:3822"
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
	cfg.HTTPListen = "0.0.0.0:3822"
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

func TestRestartBackoffMaxClampsToMin(t *testing.T) {
	cfg := Default()
	cfg.RootDir = t.TempDir()
	cfg.RestartBackoffMin = Duration{45 * time.Second}
	cfg.RestartBackoffMax = Duration{10 * time.Second}
	if err := cfg.NormalizeAndValidate(); err != nil {
		t.Fatalf("NormalizeAndValidate: %v", err)
	}
	if cfg.RestartBackoffMax.Duration != 45*time.Second {
		t.Fatalf("expected RestartBackoffMax=45s, got %v", cfg.RestartBackoffMax.Duration)
	}
}

func TestValidateAndResolveHatoPaths(t *testing.T) {
	writeToml := func(home, body string) {
		t.Helper()
		if err := os.MkdirAll(home, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(home, "hato.toml"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Relative paths.sqlite rejected
	root1, home1 := t.TempDir(), t.TempDir()
	writeToml(home1, "[paths]\nsqlite = \"./data/hato.db\"\n")
	c1 := Default()
	c1.RootDir, c1.HatoHome = root1, home1
	if err := c1.NormalizeAndValidate(); err == nil {
		t.Fatal("expected error for relative paths.sqlite")
	}

	// 2. Omitted paths.sqlite rejected when hato.toml exists
	root2, home2 := t.TempDir(), t.TempDir()
	writeToml(home2, "[owner]\ncanonical_user_id = \"owner\"\n")
	c2 := Default()
	c2.RootDir, c2.HatoHome = root2, home2
	if err := c2.NormalizeAndValidate(); err == nil {
		t.Fatal("expected error for omitted paths.sqlite")
	}

	// 3. paths.sqlite inside releases/ rejected
	root3, home3 := t.TempDir(), t.TempDir()
	badInside := filepath.Join(root3, "releases", "v0.1.15", "data", "hato.db")
	writeToml(home3, "[paths]\nsqlite = \""+badInside+"\"\n")
	c3 := Default()
	c3.RootDir, c3.HatoHome = root3, home3
	if err := c3.NormalizeAndValidate(); err == nil {
		t.Fatal("expected error for paths.sqlite inside releases/")
	}

	// 4. Relative workspaces_dir rejected
	root4, home4 := t.TempDir(), t.TempDir()
	goodDB := filepath.Join(home4, "persistent.db")
	writeToml(home4, "[paths]\nsqlite = \""+goodDB+"\"\nworkspaces_dir = \"./data/workspaces\"\n")
	c4 := Default()
	c4.RootDir, c4.HatoHome = root4, home4
	if err := c4.NormalizeAndValidate(); err == nil {
		t.Fatal("expected error for relative paths.workspaces_dir")
	}

	// 5. Mismatched hatod db_path rejected
	root5, home5 := t.TempDir(), t.TempDir()
	writeToml(home5, "[paths]\nsqlite = \""+filepath.Join(home5, "real.db")+"\"\n")
	c5 := Default()
	c5.RootDir, c5.HatoHome, c5.DBPath = root5, home5, filepath.Join(home5, "other.db")
	if err := c5.NormalizeAndValidate(); err == nil {
		t.Fatal("expected error for mismatched db_path")
	}

	// 6. Valid absolute paths.sqlite auto-adopted as cfg.DBPath
	root6, home6 := t.TempDir(), t.TempDir()
	absDB := filepath.Join(home6, "custom-hato.db")
	absWS := filepath.Join(home6, "workspaces")
	writeToml(home6, "[paths]\nsqlite = \""+absDB+"\"\nworkspaces_dir = \""+absWS+"\"\n")
	c6 := Default()
	c6.RootDir, c6.HatoHome = root6, home6
	if err := c6.NormalizeAndValidate(); err != nil {
		t.Fatalf("expected valid absolute hato.toml to pass, got %v", err)
	}
	if c6.DBPath != filepath.Clean(absDB) {
		t.Fatalf("expected adopted DBPath=%q, got %q", absDB, c6.DBPath)
	}
}

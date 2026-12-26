package updater_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/0x33a/Hato/hatod/internal/api"
	"github.com/0x33a/Hato/hatod/internal/config"
	"github.com/0x33a/Hato/hatod/internal/daemon"
	"github.com/0x33a/Hato/hatod/internal/release"
	"github.com/0x33a/Hato/hatod/internal/sqlitebackup"
	"github.com/0x33a/Hato/hatod/internal/state"
	"github.com/0x33a/Hato/hatod/internal/updater"
	_ "modernc.org/sqlite"
)

// mockHatoSource is compiled once per test suite into a real standalone ELF executable
// simulating Hato's CLI (--version), HTTP /api/health, SIGTERM handling, SQLite WAL DB
// access, schema migration, and configurable failure modes.
const mockHatoSource = `package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"time"

	_ "modernc.org/sqlite"
)

type behaviorConfig struct {
	Version        string ` + "`json:\"version\"`" + `
	ReportVersion  string ` + "`json:\"report_version\"`" + `
	Mode           string ` + "`json:\"mode\"`" + ` // normal | crash_on_boot | crash_after_health | migrate_then_crash | hang_stop | bad_preflight
	DBPath         string ` + "`json:\"db_path\"`" + `
	ListenAddr     string ` + "`json:\"listen_addr\"`" + `
	CrashAfterHits int32  ` + "`json:\"crash_after_hits\"`" + `
}

func loadBehavior() behaviorConfig {
	exe, _ := os.Executable()
	cfgPath := filepath.Join(filepath.Dir(exe), "..", "mock-behavior.json")
	data, err := os.ReadFile(cfgPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "mock-hato: read behavior: %v\n", err)
		os.Exit(2)
	}
	var c behaviorConfig
	if err := json.Unmarshal(data, &c); err != nil {
		fmt.Fprintf(os.Stderr, "mock-hato: parse behavior: %v\n", err)
		os.Exit(2)
	}
	if c.ReportVersion == "" {
		c.ReportVersion = c.Version
	}
	return c
}

func main() {
	cfg := loadBehavior()
	if len(os.Args) > 1 && os.Args[1] == "--version" {
		if cfg.Mode == "bad_preflight" {
			fmt.Fprintln(os.Stderr, "mock-hato: broken binary preflight failure")
			os.Exit(1)
		}
		fmt.Printf("hato v%s\n", cfg.Version)
		return
	}

	if cfg.Mode == "crash_on_boot" {
		fmt.Fprintln(os.Stderr, "FATAL: simulated boot crash in candidate release")
		os.Exit(1)
	}

	if cfg.Mode == "migrate_then_crash" {
		db, err := sql.Open("sqlite", "file:"+cfg.DBPath+"?_pragma=busy_timeout(5000)")
		if err != nil {
			fmt.Fprintf(os.Stderr, "open db err: %v\n", err)
			os.Exit(1)
		}
		_, err = db.Exec("PRAGMA user_version = 2; CREATE TABLE v2_breaking (id INTEGER PRIMARY KEY, payload TEXT); INSERT INTO v2_breaking (payload) VALUES ('mutated');")
		_ = db.Close()
		if err != nil {
			fmt.Fprintf(os.Stderr, "migrate err: %v\n", err)
			os.Exit(1)
		}
		fmt.Fprintln(os.Stderr, "FATAL: schema migrated to v2 then crashed during init")
		os.Exit(1)
	}

	// Open WAL DB cleanly in normal operation.
	var db *sql.DB
	if cfg.DBPath != "" {
		var err error
		db, err = sql.Open("sqlite", "file:"+cfg.DBPath+"?_pragma=busy_timeout(5000)")
		if err == nil {
			_, _ = db.Exec("PRAGMA journal_mode = WAL;")
		}
	}

	var hits atomic.Int32
	started := time.Now()
	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":        true,
			"version":   cfg.ReportVersion,
			"uptimeSec": int64(time.Since(started).Seconds()),
		})
		if cfg.Mode == "crash_after_health" && cfg.CrashAfterHits > 0 && n >= cfg.CrashAfterHits {
			go func() {
				time.Sleep(80 * time.Millisecond)
				fmt.Fprintln(os.Stderr, "FATAL: simulated delayed crash during stability soak")
				os.Exit(1)
			}()
		}
	})

	srv := &http.Server{Addr: cfg.ListenAddr, Handler: mux}
	go func() {
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			fmt.Fprintf(os.Stderr, "listen failed on %s: %v\n", cfg.ListenAddr, err)
			os.Exit(1)
		}
	}()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	for {
		<-sigCh
		if cfg.Mode == "hang_stop" {
			fmt.Fprintln(os.Stderr, "mock-hato: ignoring SIGTERM (simulating hung shutdown)")
			continue
		}
		_ = srv.Close()
		if db != nil {
			_ = db.Close()
		}
		os.Exit(0)
	}
}
`

var compiledMockBin string

func TestMain(m *testing.M) {
	tmpDir, err := os.MkdirTemp("", "hatod-mock-bin-*")
	if err != nil {
		panic(err)
	}
	srcPath := filepath.Join(tmpDir, "main.go")
	if err := os.WriteFile(srcPath, []byte(mockHatoSource), 0o644); err != nil {
		panic(err)
	}
	compiledMockBin = filepath.Join(tmpDir, "mock-hato")
	cmd := exec.Command("go", "build", "-o", compiledMockBin, srcPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		panic(fmt.Sprintf("compile mock-hato failed: %v\n%s", err, string(out)))
	}
	code := m.Run()
	_ = os.RemoveAll(tmpDir)
	os.Exit(code)
}

func freeLoopbackAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return addr
}

type mockBundleOpts struct {
	Tag            string
	Version        string
	ReportVersion  string
	Mode           string
	DBPath         string
	ListenAddr     string
	CrashAfterHits int32
}

func buildMockReleaseArchive(t *testing.T, outDir string, opts mockBundleOpts) (archivePath string, sha256Hex string) {
	t.Helper()
	if opts.Tag == "" {
		opts.Tag = "v" + opts.Version
	}
	if opts.Mode == "" {
		opts.Mode = "normal"
	}
	binBytes, err := os.ReadFile(compiledMockBin)
	if err != nil {
		t.Fatal(err)
	}

	manifestBytes, _ := json.MarshalIndent(release.Manifest{
		ManifestVersion: 1,
		Version:         opts.Version,
		Tag:             opts.Tag,
		Channel:         "stable",
		Entrypoint:      "bin/hato",
		Args:            []string{"start"},
		VersionArgs:     []string{"--version"},
		RuntimeMode:     release.RuntimeModeBinary,
	}, "", "  ")

	behaviorBytes, _ := json.MarshalIndent(map[string]any{
		"version":          opts.Version,
		"report_version":   opts.ReportVersion,
		"mode":             opts.Mode,
		"db_path":          opts.DBPath,
		"listen_addr":      opts.ListenAddr,
		"crash_after_hits": opts.CrashAfterHits,
	}, "", "  ")

	arch := runtime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	bundleName := fmt.Sprintf("hato-%s-%s-%s", opts.Tag, runtime.GOOS, arch)
	archiveName := bundleName + ".tar.gz"
	archivePath = filepath.Join(outDir, archiveName)

	var buf bytes.Buffer
	gzw, err := gzip.NewWriterLevel(&buf, gzip.NoCompression)
	if err != nil {
		t.Fatal(err)
	}
	tw := tar.NewWriter(gzw)
	addFile := func(rel string, content []byte, mode int64) {
		hdr := &tar.Header{
			Name:    filepath.ToSlash(filepath.Join(bundleName, rel)),
			Mode:    mode,
			Size:    int64(len(content)),
			ModTime: time.Now(),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	addFile("manifest.json", manifestBytes, 0o644)
	addFile("mock-behavior.json", behaviorBytes, 0o644)
	addFile("bin/hato", binBytes, 0o755)
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(archivePath, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(buf.Bytes())
	sha256Hex = hex.EncodeToString(sum[:])

	sumsPath := filepath.Join(outDir, "SHA256SUMS")
	if err := os.WriteFile(sumsPath, []byte(fmt.Sprintf("%s  %s\n", sha256Hex, archiveName)), 0o644); err != nil {
		t.Fatal(err)
	}
	return archivePath, sha256Hex
}

type e2eHarness struct {
	t          *testing.T
	rootDir    string
	hatoHome   string
	dbPath     string
	listenAddr string
	cfg        config.Config
	d          *daemon.Daemon
	client     *api.Client
}

func startE2EHarness(t *testing.T, initialMode string, opts ...func(*config.Config)) *e2eHarness {
	t.Helper()
	base := t.TempDir()
	rootDir := filepath.Join(base, "opt-hato")
	hatoHome := filepath.Join(base, "hato-home")
	if err := os.MkdirAll(hatoHome, 0o755); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(hatoHome, "hato.db")
	listenAddr := freeLoopbackAddr(t)

	// Initialize real WAL-mode SQLite DB with user_version=1.
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA user_version = 1;
		CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);
		INSERT INTO messages (body) VALUES ('keep-me-safe');
	`)
	_ = db.Close()
	if err != nil {
		t.Fatal(err)
	}

	// Bootstrap v0.1.14 via archive.
	initArcDir := filepath.Join(base, "arc-init")
	_ = os.MkdirAll(initArcDir, 0o755)
	arc14, sha14 := buildMockReleaseArchive(t, initArcDir, mockBundleOpts{
		Tag:        "v0.1.14",
		Version:    "0.1.14",
		Mode:       initialMode,
		DBPath:     dbPath,
		ListenAddr: listenAddr,
	})

	store := release.NewStore(rootDir, "bun")
	stageDir, contentDir, manifest, err := store.StageArchive(arc14, sha14, false)
	if err != nil {
		t.Fatalf("stage initial v0.1.14: %v", err)
	}
	finalID, _, err := store.CommitStaged(contentDir, "v0.1.14")
	_ = os.RemoveAll(stageDir)
	if err != nil {
		t.Fatalf("commit initial v0.1.14: %v", err)
	}
	if _, _, err := store.AtomicSwitch(finalID); err != nil {
		t.Fatalf("switch initial v0.1.14: %v", err)
	}
	if manifest.Version != "0.1.14" {
		t.Fatalf("unexpected initial manifest version: %s", manifest.Version)
	}

	// Use a short directory under /tmp so the Unix socket path stays within
	// Darwin's 104-byte sun_path limit. Registered before d.Start() so LIFO
	// t.Cleanup runs d.Shutdown() before removing sockDir.
	sockDir, err := os.MkdirTemp("/tmp", "hatod-t-")
	if err != nil {
		t.Fatalf("mkdirtemp socket dir: %v", err)
	}
	t.Cleanup(func() {
		_ = os.RemoveAll(sockDir)
	})

	cfg := config.Default()
	cfg.RootDir = rootDir
	cfg.HatoHome = hatoHome
	cfg.DBPath = dbPath
	cfg.SocketPath = filepath.Join(sockDir, "h.sock")
	cfg.HealthURL = "http://" + listenAddr + "/api/health"
	cfg.HealthTimeout = config.Duration{Duration: 4 * time.Second}
	cfg.HealthInterval = config.Duration{Duration: 100 * time.Millisecond}
	cfg.StabilityWindow = config.Duration{Duration: 400 * time.Millisecond}
	cfg.StopTimeout = config.Duration{Duration: 2 * time.Second}
	cfg.RetainReleases = 3
	cfg.RetainBackups = 5
	for _, fn := range opts {
		fn(&cfg)
	}
	if err := cfg.NormalizeAndValidate(); err != nil {
		t.Fatalf("config validate: %v", err)
	}

	d, err := daemon.New(cfg, daemon.Options{LogMirror: os.Stderr})
	if err != nil {
		t.Fatalf("daemon.New: %v", err)
	}
	if err := d.Start(); err != nil {
		t.Fatalf("daemon.Start: %v", err)
	}
	t.Cleanup(func() {
		_ = d.Shutdown()
	})

	client := api.NewUnixClient(cfg.SocketPath)

	// Wait for initial v0.1.14 health ready.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		raw, code, err := client.DoJSON(context.Background(), "GET", "/v1/status", nil)
		if err == nil && code == 200 {
			var st api.StatusResponse
			if json.Unmarshal(raw, &st) == nil && st.Health != nil && st.Health.OK && st.Health.Version == "0.1.14" {
				return &e2eHarness{
					t:          t,
					rootDir:    rootDir,
					hatoHome:   hatoHome,
					dbPath:     dbPath,
					listenAddr: listenAddr,
					cfg:        cfg,
					d:          d,
					client:     client,
				}
			}
		}
		time.Sleep(80 * time.Millisecond)
	}
	t.Fatalf("initial v0.1.14 failed to become healthy")
	return nil
}

func (h *e2eHarness) getStatus() api.StatusResponse {
	h.t.Helper()
	raw, code, err := h.client.DoJSON(context.Background(), "GET", "/v1/status", nil)
	if err != nil || code != 200 {
		h.t.Fatalf("GET /v1/status failed code=%d err=%v body=%s", code, err, string(raw))
	}
	var st api.StatusResponse
	if err := json.Unmarshal(raw, &st); err != nil {
		h.t.Fatal(err)
	}
	return st
}

func TestE2E_HappyPathAtomicUpgradeDryRunAndManualRollback(t *testing.T) {
	t.Setenv("HATOD_TEST_API_TOKEN", "super-secret-test-token")
	h := startE2EHarness(t, "normal", func(c *config.Config) {
		c.HTTPListen = "127.0.0.1:0"
		c.HTTPTokenEnv = "HATOD_TEST_API_TOKEN"
	})

	// Verify TCP loopback auth guard rejects unauthorized and accepts valid Bearer token.
	tcpAddr := h.d.APIServer().TCPAddr()
	if tcpAddr == "" {
		t.Fatal("expected TCP listener to be bound")
	}
	unauthClient := api.NewHTTPClient(tcpAddr, "wrong-token")
	if _, code, err := unauthClient.DoJSON(context.Background(), "GET", "/v1/status", nil); err != nil || code != 401 {
		t.Fatalf("expected HTTP 401 for wrong token, got code=%d err=%v", code, err)
	}
	authClient := api.NewHTTPClient(tcpAddr, "super-secret-test-token")
	if _, code, err := authClient.DoJSON(context.Background(), "GET", "/v1/status", nil); err != nil || code != 200 {
		t.Fatalf("expected HTTP 200 for valid Bearer token, got code=%d err=%v", code, err)
	}

	arcDir := filepath.Join(t.TempDir(), "v15")
	_ = os.MkdirAll(arcDir, 0o755)
	arc15, _ := buildMockReleaseArchive(t, arcDir, mockBundleOpts{
		Tag:        "v0.1.15",
		Version:    "0.1.15",
		Mode:       "normal",
		DBPath:     h.dbPath,
		ListenAddr: h.listenAddr,
	})

	// 1. Dry-run upgrade should verify SHA256SUMS + preflight without switching active version.
	rawDry, codeDry, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath: arc15,
		DryRun:      true,
	})
	if err != nil || codeDry != 200 {
		t.Fatalf("dry-run upgrade failed code=%d err=%v body=%s", codeDry, err, string(rawDry))
	}
	if st := h.getStatus(); st.CurrentLink != "v0.1.14" {
		t.Fatalf("dry-run unexpectedly switched current to %s", st.CurrentLink)
	}

	// 2. Real atomic upgrade (auto-reads sibling SHA256SUMS).
	rawUp, codeUp, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath: arc15,
	})
	if err != nil || codeUp != 200 {
		t.Fatalf("real upgrade failed code=%d err=%v body=%s", codeUp, err, string(rawUp))
	}

	st := h.getStatus()
	if st.CurrentLink != "v0.1.15" || st.PreviousLink != "v0.1.14" {
		t.Fatalf("unexpected symlinks after upgrade: current=%s previous=%s", st.CurrentLink, st.PreviousLink)
	}
	if st.Health == nil || !st.Health.OK || st.Health.Version != "0.1.15" {
		t.Fatalf("expected healthy 0.1.15, got %+v", st.Health)
	}
	if st.State.LastOperation == nil || st.State.LastOperation.Status != state.OpSucceeded {
		t.Fatalf("unexpected last operation: %+v", st.State.LastOperation)
	}

	backups, err := sqlitebackup.ListBackups(h.cfg.BackupsDir())
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected 1 pre-upgrade DB snapshot, got len=%d err=%v", len(backups), err)
	}

	// 3. Manual rollback back to v0.1.14.
	rawRb, codeRb, err := h.client.DoJSON(context.Background(), "POST", "/v1/rollback", updater.RollbackRequest{
		RestoreDB: "auto",
	})
	if err != nil || codeRb != 200 {
		t.Fatalf("manual rollback failed code=%d err=%v body=%s", codeRb, err, string(rawRb))
	}
	st2 := h.getStatus()
	if st2.CurrentLink != "v0.1.14" || st2.Health == nil || st2.Health.Version != "0.1.14" {
		t.Fatalf("expected rollback to v0.1.14, got current=%s health=%+v", st2.CurrentLink, st2.Health)
	}
}

func TestE2E_CrashOnBootAutoRollbackKeepsDBUntouched(t *testing.T) {
	h := startE2EHarness(t, "normal")

	arcDir := filepath.Join(t.TempDir(), "v15-crash")
	_ = os.MkdirAll(arcDir, 0o755)
	arcBad, _ := buildMockReleaseArchive(t, arcDir, mockBundleOpts{
		Tag:        "v0.1.15",
		Version:    "0.1.15",
		Mode:       "crash_on_boot",
		DBPath:     h.dbPath,
		ListenAddr: h.listenAddr,
	})

	start := time.Now()
	raw, code, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath: arcBad,
	})
	elapsed := time.Since(start)
	if err != nil || code == 200 {
		t.Fatalf("expected upgrade failure, got code=%d err=%v body=%s", code, err, string(raw))
	}
	if elapsed > 3*time.Second {
		t.Fatalf("crash-on-boot should roll back immediately without waiting full timeout (took %s)", elapsed)
	}

	st := h.getStatus()
	if st.CurrentLink != "v0.1.14" {
		t.Fatalf("expected current symlink restored to v0.1.14, got %s", st.CurrentLink)
	}
	if st.Health == nil || !st.Health.OK || st.Health.Version != "0.1.14" {
		t.Fatalf("expected old v0.1.14 recovered & healthy, got %+v", st.Health)
	}
	op := st.State.LastOperation
	if op == nil || op.Status != state.OpRolledBack {
		t.Fatalf("expected OpRolledBack, got %+v", op)
	}
	if op.DBSchemaChanged || op.DBRestored {
		t.Fatalf("expected DB untouched when schema unchanged, got schemaChanged=%v restored=%v", op.DBSchemaChanged, op.DBRestored)
	}
	joinedLogs := strings.Join(op.LogsTail, "\n")
	if !strings.Contains(joinedLogs, "simulated boot crash") {
		t.Fatalf("expected crash diagnostics in LogsTail, got:\n%s", joinedLogs)
	}
}

func TestE2E_SchemaBreakingUpgradeAutoRollbackRestoresDBSnapshot(t *testing.T) {
	h := startE2EHarness(t, "normal")

	arcDir := filepath.Join(t.TempDir(), "v20-migrate-crash")
	_ = os.MkdirAll(arcDir, 0o755)
	arcV2, _ := buildMockReleaseArchive(t, arcDir, mockBundleOpts{
		Tag:        "v0.2.0",
		Version:    "0.2.0",
		Mode:       "migrate_then_crash",
		DBPath:     h.dbPath,
		ListenAddr: h.listenAddr,
	})

	raw, code, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath: arcV2,
	})
	if err != nil || code == 200 {
		t.Fatalf("expected schema-breaking upgrade to fail & roll back, got code=%d err=%v body=%s", code, err, string(raw))
	}

	st := h.getStatus()
	if st.CurrentLink != "v0.1.14" || st.Health == nil || st.Health.Version != "0.1.14" {
		t.Fatalf("expected recovered v0.1.14, got current=%s health=%+v", st.CurrentLink, st.Health)
	}
	op := st.State.LastOperation
	if op == nil || op.Status != state.OpRolledBack || !op.DBSchemaChanged || !op.DBRestored {
		t.Fatalf("expected schema-triggered DB restore on rollback, got %+v", op)
	}

	// Verify DB really reverted to user_version=1 without v2_breaking table and WITH original message!
	fp, err := sqlitebackup.InspectSchema(context.Background(), h.dbPath)
	if err != nil {
		t.Fatalf("InspectSchema after rollback: %v", err)
	}
	if fp.UserVersion != 1 || fp.TableCount != 1 {
		t.Fatalf("expected restored schema user_version=1 table_count=1, got %+v", fp)
	}
	db, err := sql.Open("sqlite", h.dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var body string
	if err := db.QueryRow("SELECT body FROM messages LIMIT 1").Scan(&body); err != nil || body != "keep-me-safe" {
		t.Fatalf("expected original row preserved, got body=%q err=%v", body, err)
	}
}

func TestE2E_CrashDuringStabilitySoakAndVersionMismatchAutoRollback(t *testing.T) {
	h := startE2EHarness(t, "normal")

	// Case A: Passes first health probe then crashes during stability soak window.
	arcDir1 := filepath.Join(t.TempDir(), "v16-soak")
	_ = os.MkdirAll(arcDir1, 0o755)
	arcSoak, _ := buildMockReleaseArchive(t, arcDir1, mockBundleOpts{
		Tag:            "v0.1.16",
		Version:        "0.1.16",
		Mode:           "crash_after_health",
		CrashAfterHits: 1,
		DBPath:         h.dbPath,
		ListenAddr:     h.listenAddr,
	})
	if _, code, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath: arcSoak,
	}); err != nil || code == 200 {
		t.Fatalf("expected soak crash rollback, got code=%d err=%v", code, err)
	}
	if st := h.getStatus(); st.CurrentLink != "v0.1.14" || st.State.LastOperation.Status != state.OpRolledBack {
		t.Fatalf("expected rollback to v0.1.14 after soak crash, got %+v", st.State.LastOperation)
	}

	// Case B: Serves /api/health ok=true but reports mismatched version.
	arcDir2 := filepath.Join(t.TempDir(), "v17-mismatch")
	_ = os.MkdirAll(arcDir2, 0o755)
	arcMismatch, _ := buildMockReleaseArchive(t, arcDir2, mockBundleOpts{
		Tag:           "v0.1.17",
		Version:       "0.1.17",
		ReportVersion: "9.9.9",
		Mode:          "normal",
		DBPath:        h.dbPath,
		ListenAddr:    h.listenAddr,
	})
	if _, code, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath: arcMismatch,
	}); err != nil || code == 200 {
		t.Fatalf("expected version mismatch rollback, got code=%d err=%v", code, err)
	}
	if st := h.getStatus(); st.CurrentLink != "v0.1.14" || st.State.LastOperation.Status != state.OpRolledBack {
		t.Fatalf("expected rollback to v0.1.14 after version mismatch, got %+v", st.State.LastOperation)
	}
}

func TestE2E_HungShutdownSIGKILLEscalationAndMockGitHubUpgrade(t *testing.T) {
	// Start initial v0.1.14 in hang_stop mode (ignores SIGTERM) + serve v0.1.15 over mock GitHub Releases API!
	arcDir := filepath.Join(t.TempDir(), "gh-assets")
	_ = os.MkdirAll(arcDir, 0o755)

	var ghSrv *httptest.Server
	var arcBytes []byte
	var sumsBytes []byte
	var arcName string

	ghSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/0x33a/Hato/releases/latest":
			_ = json.NewEncoder(w).Encode(release.GitHubRelease{
				TagName:     "v0.1.15",
				HTMLURL:     "https://github.com/0x33a/Hato/releases/tag/v0.1.15",
				PublishedAt: time.Now().UTC().Format(time.RFC3339),
				Assets: []release.GitHubAsset{
					{Name: arcName, Size: int64(len(arcBytes)), BrowserDownloadURL: ghSrv.URL + "/dl/" + arcName},
					{Name: "SHA256SUMS", Size: int64(len(sumsBytes)), BrowserDownloadURL: ghSrv.URL + "/dl/SHA256SUMS"},
				},
			})
		case "/dl/" + arcName:
			_, _ = w.Write(arcBytes)
		case "/dl/SHA256SUMS":
			_, _ = w.Write(sumsBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ghSrv.Close()

	h := startE2EHarness(t, "hang_stop", func(c *config.Config) {
		c.GitHubAPIBase = ghSrv.URL
		c.StopTimeout = config.Duration{Duration: 400 * time.Millisecond}
	})

	arcPath, _ := buildMockReleaseArchive(t, arcDir, mockBundleOpts{
		Tag:        "v0.1.15",
		Version:    "0.1.15",
		Mode:       "normal",
		DBPath:     h.dbPath,
		ListenAddr: h.listenAddr,
	})
	arcName = filepath.Base(arcPath)
	var err error
	arcBytes, err = os.ReadFile(arcPath)
	if err != nil {
		t.Fatal(err)
	}
	sumsBytes, err = os.ReadFile(filepath.Join(arcDir, "SHA256SUMS"))
	if err != nil {
		t.Fatal(err)
	}

	// Check update via /v1/check-update
	rawChk, codeChk, err := h.client.DoJSON(context.Background(), "GET", "/v1/check-update?channel=stable", nil)
	if err != nil || codeChk != 200 || !strings.Contains(string(rawChk), `"has_update": true`) {
		t.Fatalf("expected has_update=true from mock GitHub API, got code=%d err=%v body=%s", codeChk, err, string(rawChk))
	}

	// Trigger upgrade directly from mock GitHub Release; old process ignores SIGTERM -> SIGKILL escalation -> v0.1.15 healthy!
	rawUp, codeUp, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		Channel: "stable",
	})
	if err != nil || codeUp != 200 {
		t.Fatalf("GitHub upgrade over hung SIGTERM failed: code=%d err=%v body=%s", codeUp, err, string(rawUp))
	}
	if st := h.getStatus(); st.CurrentLink != "v0.1.15" || st.Health == nil || st.Health.Version != "0.1.15" {
		t.Fatalf("expected healthy v0.1.15 after SIGKILL escalation, got current=%s health=%+v", st.CurrentLink, st.Health)
	}
}

func TestE2E_ClientCancelDuringUpgradeStillRollsBackCleanly(t *testing.T) {
	h := startE2EHarness(t, "normal")

	arcDir := filepath.Join(t.TempDir(), "v15-cancel-rollback")
	_ = os.MkdirAll(arcDir, 0o755)
	arcBad, _ := buildMockReleaseArchive(t, arcDir, mockBundleOpts{
		Tag:        "v0.1.15",
		Version:    "0.1.15",
		Mode:       "migrate_then_crash",
		DBPath:     h.dbPath,
		ListenAddr: h.listenAddr,
	})

	// Cancel the HTTP caller context almost immediately after dispatching /v1/upgrade;
	// hatod must detach the lifecycle transaction and still roll back symlink + DB cleanly.
	reqCtx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	_, _, _ = h.client.DoJSON(reqCtx, "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath: arcBad,
	})

	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		st := h.getStatus()
		if st.State.LastOperation != nil && st.State.LastOperation.TargetRelease == "v0.1.15" && !st.Supervisor.Maintenance {
			if st.State.LastOperation.Status != state.OpRolledBack {
				t.Fatalf("expected OpRolledBack despite caller disconnect, got %+v", st.State.LastOperation)
			}
			if !st.State.LastOperation.DBRestored {
				t.Fatalf("expected DB snapshot restored despite caller disconnect, got %+v", st.State.LastOperation)
			}
			if st.CurrentLink != "v0.1.14" || st.Health == nil || !st.Health.OK || st.Health.Version != "0.1.14" {
				t.Fatalf("expected healthy v0.1.14 after rollback, got current=%s health=%+v", st.CurrentLink, st.Health)
			}
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for detached rollback to finish; last status=%+v", h.getStatus())
}

func TestE2E_InterruptedUpgradeRecoveredOnDaemonStartup(t *testing.T) {
	h := startE2EHarness(t, "normal")

	// Simulate a daemon crash right after switching current -> unverified v0.1.15 and mutating DB schema.
	if err := h.d.Shutdown(); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}

	ctx := context.Background()
	snapMeta, err := sqlitebackup.CreateOnlineSnapshot(ctx, h.dbPath, h.cfg.BackupsDir(), "0.1.14", "0.1.15")
	if err != nil {
		t.Fatalf("CreateOnlineSnapshot: %v", err)
	}

	arcDir := filepath.Join(t.TempDir(), "v15-interrupted")
	_ = os.MkdirAll(arcDir, 0o755)
	arc15, sha15 := buildMockReleaseArchive(t, arcDir, mockBundleOpts{
		Tag:        "v0.1.15",
		Version:    "0.1.15",
		Mode:       "normal",
		DBPath:     h.dbPath,
		ListenAddr: h.listenAddr,
	})
	relStore := release.NewStore(h.cfg.RootDir, h.cfg.BunBin)
	stageDir, contentDir, _, err := relStore.StageArchive(arc15, sha15, false)
	if err != nil {
		t.Fatalf("StageArchive: %v", err)
	}
	defer os.RemoveAll(stageDir)
	if _, _, err := relStore.CommitStaged(contentDir, "v0.1.15"); err != nil {
		t.Fatalf("CommitStaged: %v", err)
	}

	db, err := sql.Open("sqlite", h.dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("PRAGMA user_version = 2; CREATE TABLE v2_unverified (id INTEGER PRIMARY KEY);"); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	_ = db.Close()

	oldCur, oldPrev, err := relStore.AtomicSwitch("v0.1.15")
	if err != nil {
		t.Fatalf("AtomicSwitch: %v", err)
	}

	stStore, err := state.OpenStore(h.cfg.StateFile())
	if err != nil {
		t.Fatal(err)
	}
	if err := stStore.Update(func(st *state.PersistentState) {
		st.PendingTxn = &state.PendingTransaction{
			OpID:           "upg_crash_test",
			Kind:           "upgrade",
			Phase:          state.TxnPhaseVerifying,
			StartedAt:      time.Now().UTC(),
			FromRelease:    "v0.1.14",
			FromVersion:    "0.1.14",
			TargetRelease:  "v0.1.15",
			TargetVersion:  "0.1.15",
			OldCurrentRaw:  oldCur,
			OldPreviousRaw: oldPrev,
			BackupID:       snapMeta.ID,
			BackupPath:     snapMeta.BackupPath,
		}
	}); err != nil {
		t.Fatal(err)
	}

	// Start a fresh daemon on the exact same root/config.
	d2, err := daemon.New(h.cfg, daemon.Options{})
	if err != nil {
		t.Fatalf("daemon.New: %v", err)
	}
	if err := d2.Start(); err != nil {
		t.Fatalf("d2.Start: %v", err)
	}
	defer func() { _ = d2.Shutdown() }()

	// Verify startup recovery rolled back to v0.1.14, restored Schema 1 DB, and cleared PendingTxn.
	client2 := api.NewUnixClient(h.cfg.SocketPath)
	raw, code, err := client2.DoJSON(ctx, "GET", "/v1/status", nil)
	if err != nil || code != 200 {
		t.Fatalf("status after recovery failed: code=%d err=%v body=%s", code, err, string(raw))
	}
	var st api.StatusResponse
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatal(err)
	}
	if st.CurrentLink != "v0.1.14" {
		t.Fatalf("expected startup recovery to restore v0.1.14, got %s", st.CurrentLink)
	}
	if st.State.PendingTxn != nil {
		t.Fatalf("expected PendingTxn cleared after recovery, got %+v", st.State.PendingTxn)
	}
	if _, flagged := st.State.FailedReleases["v0.1.15"]; !flagged {
		t.Fatalf("expected v0.1.15 marked in FailedReleases, got %+v", st.State.FailedReleases)
	}
	if st.State.LastOperation == nil || !st.State.LastOperation.DBRestored || st.State.LastOperation.Status != state.OpRolledBack {
		t.Fatalf("expected OpRolledBack with DBRestored=true, got %+v", st.State.LastOperation)
	}
	fp, err := sqlitebackup.InspectSchema(ctx, h.dbPath)
	if err != nil || fp.UserVersion != 1 || fp.TableCount != 1 {
		t.Fatalf("expected restored Schema 1 DB (1 table), got fp=%+v err=%v", fp, err)
	}
}

func TestE2E_RollbackDBRestoreFailureEntersRecoveryHold(t *testing.T) {
	h := startE2EHarness(t, "normal", func(c *config.Config) {
		c.HealthTimeout = config.Duration{Duration: 900 * time.Millisecond}
	})

	arcDir := filepath.Join(t.TempDir(), "v15-bad-backup")
	_ = os.MkdirAll(arcDir, 0o755)
	arcMismatch, _ := buildMockReleaseArchive(t, arcDir, mockBundleOpts{
		Tag:           "v0.1.15",
		Version:       "0.1.15",
		ReportVersion: "0.9.9",
		Mode:          "normal",
		DBPath:        h.dbPath,
		ListenAddr:    h.listenAddr,
	})

	// Delete the freshly created pre-upgrade snapshot while candidate waits out HealthTimeout,
	// forcing Gate 2 (RestoreVerifiedSnapshot) to fail during Step 5 automatic rollback.
	doneDel := make(chan struct{})
	go func() {
		defer close(doneDel)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			list, err := sqlitebackup.ListBackups(h.cfg.BackupsDir())
			if err == nil && len(list) > 0 {
				_ = os.Remove(list[0].BackupPath)
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
	}()

	_, code, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath:    arcMismatch,
		ForceDBRestore: true,
	})
	<-doneDel
	if err != nil || code == 200 {
		t.Fatalf("expected upgrade rollback failure, got code=%d err=%v", code, err)
	}

	st := h.getStatus()
	if st.State.LastOperation == nil || st.State.LastOperation.Status != state.OpFailed {
		t.Fatalf("expected OpFailed when DB restore fails, got %+v", st.State.LastOperation)
	}
	if !st.Supervisor.RecoveryHold || !st.State.RecoveryHold {
		t.Fatalf("expected RecoveryHold engaged in supervisor and state, got sup=%v state=%v", st.Supervisor.RecoveryHold, st.State.RecoveryHold)
	}
	if st.Supervisor.Running {
		t.Fatalf("expected old release NOT restarted after Gate 2 DB restore failure (pid=%d)", st.Supervisor.PID)
	}
	// Verify watchLoop does not auto-restart while RecoveryHold is latched.
	time.Sleep(800 * time.Millisecond)
	if st2 := h.getStatus(); st2.Supervisor.Running {
		t.Fatalf("expected watchLoop to stay paused during RecoveryHold (pid=%d)", st2.Supervisor.PID)
	}
}

func TestE2E_MaintenanceModeCrossSchemaUpgradeAndAutoRollback(t *testing.T) {
	h := startE2EHarness(t, "normal")

	// 1. Enter persistent maintenance mode: stops Hato cleanly and pauses watchLoop.
	rawM, codeM, err := h.client.DoJSON(context.Background(), "POST", "/v1/maintenance", updater.MaintenanceRequest{
		Enabled: true,
		Reason:  "app-v1 migration",
	})
	if err != nil || codeM != 200 {
		t.Fatalf("maintenance on failed: code=%d err=%v body=%s", codeM, err, string(rawM))
	}
	stM := h.getStatus()
	if stM.Supervisor.Running || !stM.Supervisor.PersistentMaintenance || !stM.State.ManualMaintenance {
		t.Fatalf("expected stopped child & persistent maintenance, got sup=%+v state=%v", stM.Supervisor, stM.State.ManualMaintenance)
	}
	time.Sleep(700 * time.Millisecond)
	if stCheck := h.getStatus(); stCheck.Supervisor.Running {
		t.Fatalf("watchLoop unexpectedly restarted Hato during persistent maintenance")
	}

	// 2. Take quiescent pre-migration Schema 1 snapshot.
	rawBak, codeBak, err := h.client.DoJSON(context.Background(), "POST", "/v1/backup", nil)
	if err != nil || codeBak != 200 {
		t.Fatalf("manual backup failed: code=%d err=%v body=%s", codeBak, err, string(rawBak))
	}
	var bakResp struct {
		Backup sqlitebackup.Metadata `json:"backup"`
	}
	if err := json.Unmarshal(rawBak, &bakResp); err != nil || bakResp.Backup.ID == "" {
		t.Fatalf("unexpected backup response: %s", string(rawBak))
	}

	// 3. Simulate external sidecar schema migration (Schema 1 -> 2).
	db, err := sql.Open("sqlite", h.dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("PRAGMA user_version = 2; CREATE TABLE app_devices (device_id TEXT PRIMARY KEY);"); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	_ = db.Close()

	// 4. Upgrade with PreUpgradeBackupID + CandidateHealthURL (different loopback port).
	candAddr := freeLoopbackAddr(t)
	arcDir := filepath.Join(t.TempDir(), "v20-cand-crash")
	_ = os.MkdirAll(arcDir, 0o755)
	arcV2, _ := buildMockReleaseArchive(t, arcDir, mockBundleOpts{
		Tag:        "v0.2.0",
		Version:    "0.2.0",
		Mode:       "crash_on_boot",
		DBPath:     h.dbPath,
		ListenAddr: candAddr,
	})

	_, codeUp, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath:        arcV2,
		PreUpgradeBackupID: bakResp.Backup.ID,
		CandidateHealthURL: "http://" + candAddr + "/api/health",
	})
	if err != nil || codeUp == 200 {
		t.Fatalf("expected crashing v0.2.0 upgrade to fail & roll back, got code=%d err=%v", codeUp, err)
	}

	// Verify auto-rollback restored pre-migration Schema 1 snapshot and brought v0.1.14 back on original health_url!
	stAfter := h.getStatus()
	if stAfter.CurrentLink != "v0.1.14" || stAfter.Health == nil || !stAfter.Health.OK || stAfter.Health.Version != "0.1.14" {
		t.Fatalf("expected healthy v0.1.14 after rollback, got current=%s health=%+v", stAfter.CurrentLink, stAfter.Health)
	}
	if stAfter.State.LastOperation == nil || !stAfter.State.LastOperation.DBRestored || stAfter.State.LastOperation.Status != state.OpRolledBack {
		t.Fatalf("expected OpRolledBack with pre-migration DB restored, got %+v", stAfter.State.LastOperation)
	}
	fp, err := sqlitebackup.InspectSchema(context.Background(), h.dbPath)
	if err != nil || fp.UserVersion != 1 || fp.TableCount != 1 {
		t.Fatalf("expected DB reverted to Schema 1 (1 table), got fp=%+v err=%v", fp, err)
	}
}

func TestE2E_UpgradeFailsWhenExistingDBMissing(t *testing.T) {
	h := startE2EHarness(t, "normal")

	// Remove DB files to simulate a misconfigured db_path on an existing active release.
	for _, p := range []string{h.dbPath, h.dbPath + "-wal", h.dbPath + "-shm"} {
		_ = os.Remove(p)
	}

	arcDir := filepath.Join(t.TempDir(), "v15-missing-db")
	_ = os.MkdirAll(arcDir, 0o755)
	arc15, _ := buildMockReleaseArchive(t, arcDir, mockBundleOpts{
		Tag:        "v0.1.15",
		Version:    "0.1.15",
		Mode:       "normal",
		DBPath:     h.dbPath,
		ListenAddr: h.listenAddr,
	})

	// Without AllowMissingDB -> MUST refuse upgrade loudly.
	rawFail, codeFail, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath: arc15,
	})
	if err != nil || codeFail == 200 {
		t.Fatalf("expected upgrade rejected when existing DB is missing, got code=%d err=%v body=%s", codeFail, err, string(rawFail))
	}
	if st := h.getStatus(); st.CurrentLink != "v0.1.14" {
		t.Fatalf("expected current release unchanged at v0.1.14, got %s", st.CurrentLink)
	}

	// With AllowMissingDB: true -> proceeds cleanly.
	rawOK, codeOK, err := h.client.DoJSON(context.Background(), "POST", "/v1/upgrade", updater.UpgradeRequest{
		ArchivePath:    arc15,
		AllowMissingDB: true,
	})
	if err != nil || codeOK != 200 {
		t.Fatalf("expected upgrade to succeed with AllowMissingDB=true, got code=%d err=%v body=%s", codeOK, err, string(rawOK))
	}
}

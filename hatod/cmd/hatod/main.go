package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/0x33a/Hato/hatod/internal/api"
	"github.com/0x33a/Hato/hatod/internal/config"
	"github.com/0x33a/Hato/hatod/internal/daemon"
	"github.com/0x33a/Hato/hatod/internal/release"
	"github.com/0x33a/Hato/hatod/internal/state"
	"github.com/0x33a/Hato/hatod/internal/updater"
	"github.com/0x33a/Hato/hatod/internal/version"
)

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(1)
	}

	cmd := os.Args[1]
	args := os.Args[2:]

	var err error
	switch cmd {
	case "serve":
		err = cmdServe(args)
	case "status":
		err = cmdStatus(args)
	case "releases":
		err = cmdReleases(args)
	case "backups":
		err = cmdBackups(args)
	case "logs":
		err = cmdLogs(args)
	case "check-update":
		err = cmdCheckUpdate(args)
	case "upgrade":
		err = cmdUpgrade(args)
	case "rollback":
		err = cmdRollback(args)
	case "restart":
		err = cmdSimplePost(args, "/v1/restart")
	case "backup":
		err = cmdSimplePost(args, "/v1/backup")
	case "prune":
		err = cmdSimplePost(args, "/v1/prune")
	case "maintenance":
		err = cmdMaintenance(args)
	case "bootstrap":
		err = cmdBootstrap(args)
	case "version", "-v", "--version":
		fmt.Println(version.String())
		return
	case "help", "-h", "--help":
		printUsage()
		return
	default:
		fmt.Fprintf(os.Stderr, "hatod: unknown subcommand %q\n\n", cmd)
		printUsage()
		os.Exit(1)
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Print(`hatod - Safe atomic updater and process supervisor for Hato

Usage:
  hatod <command> [flags]

Commands:
  serve         Run the hatod supervisor daemon (for systemd)
  bootstrap     Initialize <root>/releases & current symlink from a source dir or archive
  status        Show daemon, child process, symlink, and health status
  releases      List installed immutable releases
  backups       List SQLite online snapshots
  logs          Show recent Hato child stdout/stderr lines
  check-update  Query GitHub Releases for a newer version (stable / nightly)
  upgrade       Execute atomic 5-step safe upgrade with auto-rollback
  rollback      Manually roll back to previous (or target) release
  restart       Gracefully restart Hato
  backup        Trigger an immediate online SQLite snapshot
  maintenance   Toggle persistent maintenance mode (on|off) for external migrations
  prune         Prune old releases and DB snapshots (never deletes current/previous)
  version       Print hatod build version
`)
}

type commonClientFlags struct {
	configPath string
	rootDir    string
	socketPath string
	httpAddr   string
	tokenEnv   string
	asJSON     bool
}

func registerClientFlags(fs *flag.FlagSet, c *commonClientFlags) {
	fs.StringVar(&c.configPath, "config", "", "Path to hatod.toml config file")
	fs.StringVar(&c.rootDir, "root", "", "Override root directory (to derive <root>/state/hatod.sock)")
	fs.StringVar(&c.socketPath, "socket", "", "Path to hatod Unix domain socket")
	fs.StringVar(&c.httpAddr, "http", "", "Connect via loopback HTTP address instead of Unix socket (e.g. 127.0.0.1:3822)")
	fs.StringVar(&c.tokenEnv, "token-env", "HATOD_API_TOKEN", "Env var containing Bearer token when using --http")
	fs.BoolVar(&c.asJSON, "json", false, "Output raw JSON response")
}

func buildClient(c commonClientFlags) (*api.Client, error) {
	if strings.TrimSpace(c.httpAddr) != "" {
		tok := ""
		if strings.TrimSpace(c.tokenEnv) != "" {
			tok = os.Getenv(c.tokenEnv)
		}
		return api.NewHTTPClient(c.httpAddr, tok), nil
	}
	sock := strings.TrimSpace(c.socketPath)
	if sock == "" {
		cfg, err := config.LoadRaw(c.configPath)
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(c.rootDir) != "" {
			cfg.RootDir = c.rootDir
		}
		if err := cfg.NormalizeAndValidate(); err != nil {
			return nil, err
		}
		sock = cfg.SocketPath
	}
	return api.NewUnixClient(sock), nil
}

func cmdServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	var configPath, rootDir, dbPath, socketPath, httpListen, healthURL, channel string
	fs.StringVar(&configPath, "config", "", "Path to hatod.toml config file")
	fs.StringVar(&rootDir, "root", "", "Override root directory (default /opt/hato)")
	fs.StringVar(&dbPath, "db-path", "", "Override SQLite DB path (default <hato_home>/hato.db)")
	fs.StringVar(&socketPath, "socket", "", "Override Unix socket path")
	fs.StringVar(&httpListen, "http-listen", "", "Optional loopback HTTP listen address (e.g. 127.0.0.1:3822)")
	fs.StringVar(&healthURL, "health-url", "", "Override Hato health endpoint URL")
	fs.StringVar(&channel, "channel", "", "Override default update channel (stable|nightly)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cfg, err := config.LoadRaw(configPath)
	if err != nil {
		return err
	}
	if rootDir != "" {
		cfg.RootDir = rootDir
	}
	if dbPath != "" {
		cfg.DBPath = dbPath
	}
	if socketPath != "" {
		cfg.SocketPath = socketPath
	}
	if httpListen != "" {
		cfg.HTTPListen = httpListen
	}
	if healthURL != "" {
		cfg.HealthURL = healthURL
	}
	if channel != "" {
		cfg.Channel = channel
	}
	if err := cfg.NormalizeAndValidate(); err != nil {
		return err
	}

	d, err := daemon.New(cfg, daemon.Options{})
	if err != nil {
		return err
	}
	return d.Run(context.Background())
}

func cmdBootstrap(args []string) error {
	fs := flag.NewFlagSet("bootstrap", flag.ExitOnError)
	var configPath, rootDir, sourceDir, archivePath, sha256Hex, releaseID string
	var allowUnverified, force bool
	fs.StringVar(&configPath, "config", "", "Path to hatod.toml config file")
	fs.StringVar(&rootDir, "root", "", "Target hatod root directory")
	fs.StringVar(&sourceDir, "source", "", "Copy existing Hato directory into releases/<id> and link current")
	fs.StringVar(&archivePath, "archive", "", "Install release .tar.gz archive into releases/<id> and link current")
	fs.StringVar(&sha256Hex, "sha256", "", "Expected SHA-256 hex digest for --archive")
	fs.StringVar(&releaseID, "release-id", "", "Explicit release directory name under releases/")
	fs.BoolVar(&allowUnverified, "allow-unverified", false, "Allow --archive without SHA-256 checksum (local dev)")
	fs.BoolVar(&force, "force", false, "Overwrite existing current symlink")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if (sourceDir == "" && archivePath == "") || (sourceDir != "" && archivePath != "") {
		return fmt.Errorf("specify exactly one of --source or --archive")
	}

	cfg, err := config.LoadRaw(configPath)
	if err != nil {
		return err
	}
	if rootDir != "" {
		cfg.RootDir = rootDir
	}
	if err := cfg.NormalizeAndValidate(); err != nil {
		return err
	}

	store := release.NewStore(cfg.RootDir, cfg.BunBin)
	if err := store.EnsureLayout(); err != nil {
		return err
	}
	lock, err := state.AcquireLock(cfg.LockFile())
	if err != nil {
		return fmt.Errorf("cannot bootstrap while hatod is running: %w", err)
	}
	defer func() { _ = lock.Release() }()

	if sourceDir != "" {
		legacyDB := filepath.Join(sourceDir, "data", "hato.db")
		if !force {
			if _, statErr := os.Stat(legacyDB); statErr == nil {
				if _, dstErr := os.Stat(cfg.DBPath); errors.Is(dstErr, os.ErrNotExist) {
					return fmt.Errorf("found existing DB at %s while configured db_path %s does not exist; move data/ out of source into persistent storage and update hato.toml before bootstrapping (or pass --force)", legacyDB, cfg.DBPath)
				}
			}
		}
		info, err := store.BootstrapFromDirectory(sourceDir, releaseID, force)
		if err != nil {
			return err
		}
		fmt.Printf("Bootstrapped release %s (version=%s, mode=%s) -> %s\n", info.ID, info.Version, info.Mode, info.Path)
		return nil
	}

	// Bootstrap from archive
	if !force {
		if _, _, _, err := store.ResolveLink("current"); err == nil {
			return fmt.Errorf("current release already initialized (pass --force to overwrite)")
		}
	}
	if strings.TrimSpace(sha256Hex) == "" {
		if sumsRaw, err := os.ReadFile(filepath.Join(filepath.Dir(archivePath), "SHA256SUMS")); err == nil {
			sums := release.ParseSHA256Sums(sumsRaw)
			if h, ok := sums[filepath.Base(archivePath)]; ok {
				sha256Hex = h
			}
		}
	}
	stageDir, contentDir, manifest, err := store.StageArchive(archivePath, sha256Hex, allowUnverified)
	if err != nil {
		return err
	}
	defer os.RemoveAll(stageDir)

	if err := store.PrepareStaged(context.Background(), contentDir, manifest, 5*time.Minute); err != nil {
		return err
	}

	out, err := store.PreflightCheck(context.Background(), contentDir, manifest, cfg.PreflightTimeout.Duration)
	if err != nil {
		return err
	}
	if releaseID == "" {
		if manifest.Tag != "" {
			releaseID = manifest.Tag
		} else {
			releaseID = "v" + release.NormalizeVersion(manifest.Version)
		}
	}
	finalID, finalDir, err := store.CommitStaged(contentDir, releaseID)
	if err != nil {
		return err
	}
	if _, _, err := store.AtomicSwitch(finalID); err != nil {
		return err
	}
	fmt.Printf("Bootstrapped release %s (version=%s, mode=%s, preflight=%q) -> %s\n", finalID, manifest.Version, manifest.RuntimeMode, out, finalDir)
	return nil
}

func cmdStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ExitOnError)
	var cf commonClientFlags
	registerClientFlags(fs, &cf)
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, err := buildClient(cf)
	if err != nil {
		return err
	}
	raw, code, err := client.DoJSON(context.Background(), "GET", "/v1/status", nil)
	if err != nil {
		return err
	}
	if cf.asJSON || code >= 400 {
		fmt.Println(string(raw))
		if code >= 400 {
			return fmt.Errorf("daemon returned HTTP %d", code)
		}
		return nil
	}
	var st api.StatusResponse
	if err := json.Unmarshal(raw, &st); err != nil {
		fmt.Println(string(raw))
		return nil
	}
	fmt.Printf("hatod %s (pid=%d, uptime=%ds)\n", st.DaemonVersion, st.DaemonPID, st.DaemonUptime)
	fmt.Printf("  root:     %s\n", st.RootDir)
	fmt.Printf("  current:  %s\n", fallbackDash(st.CurrentLink))
	fmt.Printf("  previous: %s\n", fallbackDash(st.PreviousLink))
	fmt.Printf("  child:    running=%v pid=%d release=%s version=%s restarts=%d\n",
		st.Supervisor.Running, st.Supervisor.PID, fallbackDash(st.Supervisor.ReleaseID),
		fallbackDash(st.Supervisor.Version), st.Supervisor.RestartCount)
	if st.Health != nil {
		fmt.Printf("  health:   ok=%v version=%s uptime=%ds\n", st.Health.OK, st.Health.Version, st.Health.UptimeSec)
	} else if st.HealthError != "" {
		fmt.Printf("  health:   UNHEALTHY (%s)\n", st.HealthError)
	}
	if st.State.LastOperation != nil {
		op := st.State.LastOperation
		fmt.Printf("  last_op:  %s [%s] %s -> %s (db_restored=%v)\n",
			op.Kind, op.Status, fallbackDash(op.FromRelease), fallbackDash(op.TargetRelease), op.DBRestored)
		if op.Error != "" {
			fmt.Printf("  last_err: %s\n", op.Error)
		}
	}
	return nil
}

func cmdReleases(args []string) error {
	fs := flag.NewFlagSet("releases", flag.ExitOnError)
	var cf commonClientFlags
	registerClientFlags(fs, &cf)
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, err := buildClient(cf)
	if err != nil {
		return err
	}
	raw, code, err := client.DoJSON(context.Background(), "GET", "/v1/releases", nil)
	if err != nil {
		return err
	}
	if cf.asJSON || code >= 400 {
		fmt.Println(string(raw))
		if code >= 400 {
			return fmt.Errorf("daemon returned HTTP %d", code)
		}
		return nil
	}
	var payload struct {
		Releases []release.Info `json:"releases"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		fmt.Println(string(raw))
		return nil
	}
	if len(payload.Releases) == 0 {
		fmt.Println("No releases installed.")
		return nil
	}
	for _, r := range payload.Releases {
		marker := " "
		if r.IsCurrent {
			marker = "*"
		} else if r.IsPrevious {
			marker = "-"
		}
		fmt.Printf("%s %-24s version=%-12s mode=%-10s installed=%s\n",
			marker, r.ID, r.Version, r.Mode, r.InstalledAt.Format("2006-01-02 15:04:05Z"))
	}
	return nil
}

func cmdBackups(args []string) error {
	fs := flag.NewFlagSet("backups", flag.ExitOnError)
	var cf commonClientFlags
	registerClientFlags(fs, &cf)
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, err := buildClient(cf)
	if err != nil {
		return err
	}
	raw, code, err := client.DoJSON(context.Background(), "GET", "/v1/backups", nil)
	if err != nil {
		return err
	}
	fmt.Println(string(raw))
	if code >= 400 {
		return fmt.Errorf("daemon returned HTTP %d", code)
	}
	return nil
}

func cmdLogs(args []string) error {
	fs := flag.NewFlagSet("logs", flag.ExitOnError)
	var cf commonClientFlags
	var lines int
	registerClientFlags(fs, &cf)
	fs.IntVar(&lines, "lines", 100, "Number of recent log lines")
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, err := buildClient(cf)
	if err != nil {
		return err
	}
	raw, code, err := client.DoJSON(context.Background(), "GET", fmt.Sprintf("/v1/logs?lines=%d", lines), nil)
	if err != nil {
		return err
	}
	if cf.asJSON || code >= 400 {
		fmt.Println(string(raw))
		if code >= 400 {
			return fmt.Errorf("daemon returned HTTP %d", code)
		}
		return nil
	}
	var payload struct {
		Lines []string `json:"lines"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		fmt.Println(string(raw))
		return nil
	}
	for _, line := range payload.Lines {
		fmt.Println(line)
	}
	return nil
}

func cmdCheckUpdate(args []string) error {
	fs := flag.NewFlagSet("check-update", flag.ExitOnError)
	var cf commonClientFlags
	var channel string
	registerClientFlags(fs, &cf)
	fs.StringVar(&channel, "channel", "", "Release channel (stable|nightly)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, err := buildClient(cf)
	if err != nil {
		return err
	}
	path := "/v1/check-update"
	if channel != "" {
		path += "?channel=" + url.QueryEscape(channel)
	}
	raw, code, err := client.DoJSON(context.Background(), "GET", path, nil)
	if err != nil {
		return err
	}
	fmt.Println(string(raw))
	if code >= 400 {
		return fmt.Errorf("daemon returned HTTP %d", code)
	}
	return nil
}

func cmdUpgrade(args []string) error {
	fs := flag.NewFlagSet("upgrade", flag.ExitOnError)
	var cf commonClientFlags
	var req updater.UpgradeRequest
	registerClientFlags(fs, &cf)
	fs.StringVar(&req.Channel, "channel", "", "Release channel (stable|nightly)")
	fs.StringVar(&req.Version, "version", "", "Target release tag (e.g. v0.1.15)")
	fs.StringVar(&req.ArchivePath, "archive", "", "Local release .tar.gz path")
	fs.StringVar(&req.ArchiveURL, "url", "", "Direct release .tar.gz URL")
	fs.StringVar(&req.ChecksumsURL, "checksums-url", "", "Optional SHA256SUMS URL for --url")
	fs.StringVar(&req.SHA256, "sha256", "", "Expected SHA-256 hex digest")
	fs.StringVar(&req.ReleaseID, "release-id", "", "Optional release directory ID override")
	fs.StringVar(&req.PreUpgradeBackupID, "backup-id", "", "Reuse an existing verified pre-migration SQLite snapshot ID")
	fs.StringVar(&req.CandidateHealthURL, "health-url", "", "Override loopback health URL probed for candidate release only")
	fs.BoolVar(&req.AllowUnverified, "allow-unverified", false, "Allow archive without SHA-256 verification (local dev)")
	fs.BoolVar(&req.AllowMissingDB, "allow-missing-db", false, "Allow upgrading an existing release even when db_path is missing")
	fs.BoolVar(&req.Force, "force", false, "Force upgrade even if version matches current")
	fs.BoolVar(&req.ForceDBRestore, "force-db-restore", false, "Always restore DB snapshot on rollback")
	fs.BoolVar(&req.DryRun, "dry-run", false, "Verify and run --version preflight only without switching")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, err := buildClient(cf)
	if err != nil {
		return err
	}
	raw, code, err := client.DoJSON(context.Background(), "POST", "/v1/upgrade", req)
	if err != nil {
		return err
	}
	fmt.Println(string(raw))
	if code >= 400 {
		return fmt.Errorf("upgrade failed (HTTP %d)", code)
	}
	return nil
}

func cmdRollback(args []string) error {
	fs := flag.NewFlagSet("rollback", flag.ExitOnError)
	var cf commonClientFlags
	var req updater.RollbackRequest
	registerClientFlags(fs, &cf)
	fs.StringVar(&req.TargetRelease, "target", "", "Target release ID (defaults to previous symlink)")
	fs.StringVar(&req.RestoreDB, "restore-db", "auto", "DB restore policy: auto|always|never")
	fs.StringVar(&req.BackupID, "backup-id", "", "Specific DB snapshot ID to restore")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, err := buildClient(cf)
	if err != nil {
		return err
	}
	raw, code, err := client.DoJSON(context.Background(), "POST", "/v1/rollback", req)
	if err != nil {
		return err
	}
	fmt.Println(string(raw))
	if code >= 400 {
		return fmt.Errorf("rollback failed (HTTP %d)", code)
	}
	return nil
}

func cmdSimplePost(args []string, endpoint string) error {
	fs := flag.NewFlagSet(endpoint, flag.ExitOnError)
	var cf commonClientFlags
	registerClientFlags(fs, &cf)
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, err := buildClient(cf)
	if err != nil {
		return err
	}
	raw, code, err := client.DoJSON(context.Background(), "POST", endpoint, nil)
	if err != nil {
		return err
	}
	fmt.Println(string(raw))
	if code >= 400 {
		return fmt.Errorf("request %s failed (HTTP %d)", endpoint, code)
	}
	return nil
}

func cmdMaintenance(args []string) error {
	if len(args) == 0 || (args[0] != "on" && args[0] != "off") {
		return fmt.Errorf("usage: hatod maintenance <on|off> [--reason \"...\"] [client flags]")
	}
	enabled := args[0] == "on"
	fs := flag.NewFlagSet("maintenance", flag.ExitOnError)
	var cf commonClientFlags
	var reason string
	registerClientFlags(fs, &cf)
	fs.StringVar(&reason, "reason", "", "Reason stored while maintenance mode is active")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	client, err := buildClient(cf)
	if err != nil {
		return err
	}
	raw, code, err := client.DoJSON(context.Background(), "POST", "/v1/maintenance", updater.MaintenanceRequest{
		Enabled: enabled,
		Reason:  reason,
	})
	if err != nil {
		return err
	}
	fmt.Println(string(raw))
	if code >= 400 {
		return fmt.Errorf("maintenance request failed (HTTP %d)", code)
	}
	return nil
}

func fallbackDash(s string) string {
	if strings.TrimSpace(s) == "" {
		return "-"
	}
	return s
}

package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/BurntSushi/toml"
)

// Duration wraps time.Duration so it unmarshals cleanly from TOML strings like "25s".
type Duration struct {
	time.Duration
}

// UnmarshalText parses a Go duration string (e.g. "20s", "500ms").
func (d *Duration) UnmarshalText(text []byte) error {
	s := strings.TrimSpace(string(text))
	if s == "" {
		d.Duration = 0
		return nil
	}
	parsed, err := time.ParseDuration(s)
	if err != nil {
		return fmt.Errorf("invalid duration %q: %w", s, err)
	}
	d.Duration = parsed
	return nil
}

// MarshalText formats the duration as a Go duration string.
func (d Duration) MarshalText() ([]byte, error) {
	return []byte(d.String()), nil
}

// Config defines the runtime configuration for hatod.
type Config struct {
	RootDir           string            `toml:"root_dir" json:"root_dir"`
	HatoHome          string            `toml:"hato_home" json:"hato_home"`
	DBPath            string            `toml:"db_path" json:"db_path"`
	SocketPath        string            `toml:"socket_path" json:"socket_path"`
	HTTPListen        string            `toml:"http_listen" json:"http_listen"`
	HTTPTokenEnv      string            `toml:"http_token_env" json:"http_token_env"`
	GitHubRepo        string            `toml:"github_repo" json:"github_repo"`
	GitHubAPIBase     string            `toml:"github_api_base" json:"github_api_base"`
	Channel           string            `toml:"channel" json:"channel"`
	BunBin            string            `toml:"bun_bin" json:"bun_bin"`
	HealthURL         string            `toml:"health_url" json:"health_url"`
	HealthTimeout     Duration          `toml:"health_timeout" json:"health_timeout"`
	HealthInterval    Duration          `toml:"health_interval" json:"health_interval"`
	StabilityWindow   Duration          `toml:"stability_window" json:"stability_window"`
	StopTimeout       Duration          `toml:"stop_timeout" json:"stop_timeout"`
	PreflightTimeout  Duration          `toml:"preflight_timeout" json:"preflight_timeout"`
	RetainReleases    int               `toml:"retain_releases" json:"retain_releases"`
	RetainBackups     int               `toml:"retain_backups" json:"retain_backups"`
	MaxLogLines       int               `toml:"max_log_lines" json:"max_log_lines"`
	RestartBackoffMin Duration          `toml:"restart_backoff_min" json:"restart_backoff_min"`
	RestartBackoffMax Duration          `toml:"restart_backoff_max" json:"restart_backoff_max"`
	NotifyURL         string            `toml:"notify_url" json:"notify_url"`
	NotifyTokenEnv    string            `toml:"notify_token_env" json:"notify_token_env"`
	ChildEnv          map[string]string `toml:"child_env" json:"child_env"`
}

// Default returns a Config populated with production-ready defaults matching Hato's layout.
func Default() Config {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		home = "/root"
	}
	hatoHome := os.Getenv("HATO_HOME")
	if strings.TrimSpace(hatoHome) == "" {
		hatoHome = filepath.Join(home, ".hato")
	}

	rootDir := "/opt/hato"
	if v := strings.TrimSpace(os.Getenv("HATOD_ROOT")); v != "" {
		rootDir = v
	}

	return Config{
		RootDir:           rootDir,
		HatoHome:          hatoHome,
		DBPath:            "", // derived from HatoHome/hato.db if unset
		SocketPath:        "", // derived from RootDir/state/hatod.sock if unset
		HTTPListen:        "", // disabled by default; set e.g. "127.0.0.1:3822" to enable
		HTTPTokenEnv:      "HATOD_API_TOKEN",
		GitHubRepo:        "0x33a/Hato",
		GitHubAPIBase:     "https://api.github.com",
		Channel:           "stable",
		BunBin:            "/usr/local/bin/bun",
		HealthURL:         "http://127.0.0.1:3820/api/health",
		HealthTimeout:     Duration{25 * time.Second},
		HealthInterval:    Duration{500 * time.Millisecond},
		StabilityWindow:   Duration{5 * time.Second},
		StopTimeout:       Duration{20 * time.Second},
		PreflightTimeout:  Duration{10 * time.Second},
		RetainReleases:    3,
		RetainBackups:     5,
		MaxLogLines:       500,
		RestartBackoffMin: Duration{1 * time.Second},
		RestartBackoffMax: Duration{30 * time.Second},
		NotifyURL:         "",
		NotifyTokenEnv:    "HATOD_NOTIFY_TOKEN",
		ChildEnv:          map[string]string{"NODE_ENV": "production"},
	}
}

// LoadRaw loads configuration from an optional TOML file and applies defaults & env overrides
// without deriving dependent paths yet (allowing CLI flags to override root_dir/hato_home cleanly).
func LoadRaw(path string) (Config, error) {
	cfg := Default()
	if strings.TrimSpace(path) != "" {
		data, err := os.ReadFile(path)
		if err != nil {
			return Config{}, fmt.Errorf("read config %q: %w", path, err)
		}
		if err := toml.Unmarshal(data, &cfg); err != nil {
			return Config{}, fmt.Errorf("parse TOML config %q: %w", path, err)
		}
	}
	applyEnvOverrides(&cfg)
	return cfg, nil
}

// Load loads configuration from an optional TOML file, applies defaults and env overrides, and validates.
func Load(path string) (Config, error) {
	cfg, err := LoadRaw(path)
	if err != nil {
		return Config{}, err
	}
	if err := cfg.NormalizeAndValidate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func applyEnvOverrides(cfg *Config) {
	if v := strings.TrimSpace(os.Getenv("HATOD_ROOT")); v != "" {
		cfg.RootDir = v
	}
	if v := strings.TrimSpace(os.Getenv("HATOD_HATO_HOME")); v != "" {
		cfg.HatoHome = v
	}
	if v := strings.TrimSpace(os.Getenv("HATOD_DB_PATH")); v != "" {
		cfg.DBPath = v
	}
	if v := strings.TrimSpace(os.Getenv("HATOD_SOCKET")); v != "" {
		cfg.SocketPath = v
	}
	if v := strings.TrimSpace(os.Getenv("HATOD_HTTP_LISTEN")); v != "" {
		cfg.HTTPListen = v
	}
	if v := strings.TrimSpace(os.Getenv("HATOD_GITHUB_REPO")); v != "" {
		cfg.GitHubRepo = v
	}
	if v := strings.TrimSpace(os.Getenv("HATOD_CHANNEL")); v != "" {
		cfg.Channel = v
	}
	if v := strings.TrimSpace(os.Getenv("HATOD_HEALTH_URL")); v != "" {
		cfg.HealthURL = v
	}
}

// NormalizeAndValidate fills derived paths and enforces safety invariants.
func (c *Config) NormalizeAndValidate() error {
	var err error
	if strings.TrimSpace(c.RootDir) == "" {
		return errors.New("root_dir must not be empty")
	}
	c.RootDir, err = filepath.Abs(expandHome(c.RootDir))
	if err != nil {
		return fmt.Errorf("resolve root_dir: %w", err)
	}

	if strings.TrimSpace(c.HatoHome) != "" {
		c.HatoHome, err = filepath.Abs(expandHome(c.HatoHome))
		if err != nil {
			return fmt.Errorf("resolve hato_home: %w", err)
		}
	}

	if strings.TrimSpace(c.DBPath) != "" {
		c.DBPath, err = filepath.Abs(expandHome(c.DBPath))
		if err != nil {
			return fmt.Errorf("resolve db_path: %w", err)
		}
	}

	if err := c.ValidateAndResolveHatoPaths(); err != nil {
		return err
	}

	if strings.TrimSpace(c.DBPath) == "" && c.HatoHome != "" {
		c.DBPath = filepath.Join(c.HatoHome, "hato.db")
	}

	if strings.TrimSpace(c.SocketPath) == "" {
		c.SocketPath = filepath.Join(c.StateDir(), "hatod.sock")
	} else {
		c.SocketPath, err = filepath.Abs(expandHome(c.SocketPath))
		if err != nil {
			return fmt.Errorf("resolve socket_path: %w", err)
		}
	}

	c.Channel = strings.ToLower(strings.TrimSpace(c.Channel))
	if c.Channel == "" {
		c.Channel = "stable"
	}
	if c.Channel != "stable" && c.Channel != "nightly" {
		return fmt.Errorf("channel must be \"stable\" or \"nightly\", got %q", c.Channel)
	}

	if c.HealthTimeout.Duration <= 0 {
		c.HealthTimeout.Duration = 25 * time.Second
	}
	if c.HealthInterval.Duration <= 0 {
		c.HealthInterval.Duration = 500 * time.Millisecond
	}
	if c.StabilityWindow.Duration < 0 {
		c.StabilityWindow.Duration = 0
	}
	if c.StopTimeout.Duration <= 0 {
		c.StopTimeout.Duration = 20 * time.Second
	}
	if c.PreflightTimeout.Duration <= 0 {
		c.PreflightTimeout.Duration = 10 * time.Second
	}
	if c.RetainReleases < 2 {
		c.RetainReleases = 2
	}
	if c.RetainBackups < 1 {
		c.RetainBackups = 1
	}
	if c.MaxLogLines <= 0 {
		c.MaxLogLines = 500
	}
	if c.RestartBackoffMin.Duration <= 0 {
		c.RestartBackoffMin.Duration = 1 * time.Second
	}
	if c.RestartBackoffMax.Duration < c.RestartBackoffMin.Duration {
		c.RestartBackoffMax = c.RestartBackoffMin
	}
	if c.ChildEnv == nil {
		c.ChildEnv = map[string]string{}
	}
	if c.GitHubAPIBase == "" {
		c.GitHubAPIBase = "https://api.github.com"
	}
	c.GitHubAPIBase = strings.TrimRight(c.GitHubAPIBase, "/")

	// Security check: if HTTPListen is configured, require loopback binding unless explicitly safe.
	if c.HTTPListen != "" {
		if !IsLoopbackListenAddr(c.HTTPListen) {
			return fmt.Errorf("http_listen %q must bind to loopback (127.0.0.1, ::1, or localhost) for safety", c.HTTPListen)
		}
	}

	return nil
}

// ValidateAndResolveHatoPaths inspects <hato_home>/hato.toml (when present) to ensure
// mutable Hato data paths are explicit absolute paths outside <root_dir>/releases and
// aligned with hatod's db_path.
func (c *Config) ValidateAndResolveHatoPaths() error {
	if strings.TrimSpace(c.HatoHome) == "" {
		return nil
	}
	hatoTomlPath := filepath.Join(c.HatoHome, "hato.toml")
	data, err := os.ReadFile(hatoTomlPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read %q: %w", hatoTomlPath, err)
	}

	var parsed struct {
		Paths struct {
			SQLite        string `toml:"sqlite"`
			WorkspacesDir string `toml:"workspaces_dir"`
			SkillsDir     string `toml:"skills_dir"`
		} `toml:"paths"`
		Web struct {
			Browser struct {
				ProfileDir string `toml:"profile_dir"`
			} `toml:"browser"`
		} `toml:"web"`
	}
	if err := toml.Unmarshal(data, &parsed); err != nil {
		return fmt.Errorf("parse %q: %w", hatoTomlPath, err)
	}

	releasesDir := filepath.Clean(c.ReleasesDir())
	validateAbsOutsideReleases := func(field, raw string) (string, error) {
		val := strings.TrimSpace(raw)
		if val == "" {
			return "", fmt.Errorf("%s in %s must be an explicit absolute path (got empty)", field, hatoTomlPath)
		}
		if strings.HasPrefix(val, "~") {
			return "", fmt.Errorf("%s in %s must be an absolute path without '~' (got %q)", field, hatoTomlPath, raw)
		}
		if !filepath.IsAbs(val) {
			return "", fmt.Errorf("%s in %s must be an absolute path outside %s (got relative %q)", field, hatoTomlPath, releasesDir, raw)
		}
		clean := filepath.Clean(val)
		if rel, rErr := filepath.Rel(releasesDir, clean); rErr == nil && (rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator)))) {
			return "", fmt.Errorf("%s in %s must not reside inside immutable releases directory %s (got %q)", field, hatoTomlPath, releasesDir, raw)
		}
		return clean, nil
	}

	sqlitePath, err := validateAbsOutsideReleases("paths.sqlite", parsed.Paths.SQLite)
	if err != nil {
		return err
	}
	for _, opt := range []struct {
		field string
		raw   string
	}{
		{"paths.workspaces_dir", parsed.Paths.WorkspacesDir},
		{"paths.skills_dir", parsed.Paths.SkillsDir},
		{"web.browser.profile_dir", parsed.Web.Browser.ProfileDir},
	} {
		if strings.TrimSpace(opt.raw) == "" {
			continue
		}
		if _, err := validateAbsOutsideReleases(opt.field, opt.raw); err != nil {
			return err
		}
	}

	if strings.TrimSpace(c.DBPath) == "" {
		c.DBPath = sqlitePath
	} else {
		cleanDB := filepath.Clean(c.DBPath)
		if cleanDB != sqlitePath {
			return fmt.Errorf("db_path (%q) does not match paths.sqlite in %s (%q)", cleanDB, hatoTomlPath, sqlitePath)
		}
	}
	return nil
}

// IsLoopbackListenAddr reports whether addr targets 127.0.0.1, ::1, or localhost.
func IsLoopbackListenAddr(addr string) bool {
	host := addr
	if idx := strings.LastIndex(addr, ":"); idx >= 0 {
		host = addr[:idx]
	}
	host = strings.Trim(host, "[]")
	switch strings.ToLower(host) {
	case "127.0.0.1", "::1", "localhost":
		return true
	default:
		return false
	}
}

func expandHome(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if p == "~" {
				return home
			}
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

// ReleasesDir returns <root>/releases.
func (c Config) ReleasesDir() string { return filepath.Join(c.RootDir, "releases") }

// StagingDir returns <root>/staging.
func (c Config) StagingDir() string { return filepath.Join(c.RootDir, "staging") }

// BackupsDir returns <root>/backups.
func (c Config) BackupsDir() string { return filepath.Join(c.RootDir, "backups") }

// StateDir returns <root>/state.
func (c Config) StateDir() string { return filepath.Join(c.RootDir, "state") }

// StateFile returns <root>/state/state.json.
func (c Config) StateFile() string { return filepath.Join(c.StateDir(), "state.json") }

// LockFile returns <root>/state/hatod.lock.
func (c Config) LockFile() string { return filepath.Join(c.StateDir(), "hatod.lock") }

// CurrentLink returns <root>/current.
func (c Config) CurrentLink() string { return filepath.Join(c.RootDir, "current") }

// PreviousLink returns <root>/previous.
func (c Config) PreviousLink() string { return filepath.Join(c.RootDir, "previous") }

// HTTPToken returns the resolved bearer token from the configured env var (never hardcoded).
func (c Config) HTTPToken() string {
	if strings.TrimSpace(c.HTTPTokenEnv) == "" {
		return ""
	}
	return strings.TrimSpace(os.Getenv(c.HTTPTokenEnv))
}

// NotifyToken returns the resolved notification bearer/event token from env var.
func (c Config) NotifyToken() string {
	if strings.TrimSpace(c.NotifyTokenEnv) == "" {
		return ""
	}
	return strings.TrimSpace(os.Getenv(c.NotifyTokenEnv))
}

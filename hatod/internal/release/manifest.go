package release

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	RuntimeModeBinary    = "binary"
	RuntimeModeBunSource = "bun-source"
)

// Manifest describes a self-contained Hato release directory.
type Manifest struct {
	ManifestVersion    int      `json:"manifest_version,omitempty"`
	Version            string   `json:"version"`
	Tag                string   `json:"tag,omitempty"`
	Channel            string   `json:"channel,omitempty"`
	Commit             string   `json:"commit,omitempty"`
	DBSchemaVersion    int      `json:"db_schema_version,omitempty"`
	AppProtocolVersion int      `json:"app_protocol_version,omitempty"`
	Entrypoint         string   `json:"entrypoint,omitempty"`
	Args               []string `json:"args,omitempty"`
	VersionArgs        []string `json:"version_args,omitempty"`
	Platform           string   `json:"platform,omitempty"`
	BuiltAt            string   `json:"built_at,omitempty"`
	RuntimeMode        string   `json:"runtime_mode,omitempty"`
}

// LaunchSpec holds the concrete command and working directory used to launch a release.
type LaunchSpec struct {
	ReleaseID       string
	ReleaseDir      string
	Manifest        Manifest
	Command         string
	Args            []string
	WorkDir         string
	PreflightCmd    string
	PreflightArgs   []string
	ExpectedVersion string
}

// LoadOrSynthesizeManifest loads manifest.json from releaseDir, or synthesizes a
// compatible Manifest from package.json + directory layout for legacy/source releases.
func LoadOrSynthesizeManifest(releaseDir string) (Manifest, error) {
	absDir, err := filepath.Abs(releaseDir)
	if err != nil {
		return Manifest{}, err
	}

	manifestPath := filepath.Join(absDir, "manifest.json")
	if data, err := os.ReadFile(manifestPath); err == nil {
		var m Manifest
		if err := json.Unmarshal(data, &m); err != nil {
			return Manifest{}, fmt.Errorf("parse %q: %w", manifestPath, err)
		}
		if err := normalizeManifest(absDir, &m); err != nil {
			return Manifest{}, err
		}
		return m, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return Manifest{}, fmt.Errorf("read %q: %w", manifestPath, err)
	}

	// Synthesize from package.json or binary layout.
	m := Manifest{
		ManifestVersion: 1,
		Version:         "0.0.0",
	}
	pkgPath := filepath.Join(absDir, "package.json")
	if data, err := os.ReadFile(pkgPath); err == nil {
		var pkg struct {
			Version string `json:"version"`
		}
		if json.Unmarshal(data, &pkg) == nil && strings.TrimSpace(pkg.Version) != "" {
			m.Version = strings.TrimSpace(pkg.Version)
		}
	}

	if err := normalizeManifest(absDir, &m); err != nil {
		return Manifest{}, err
	}
	return m, nil
}

func normalizeManifest(absDir string, m *Manifest) error {
	m.Version = strings.TrimSpace(m.Version)
	if m.Version == "" {
		return errors.New("manifest version is empty")
	}

	if strings.TrimSpace(m.Entrypoint) == "" {
		if fileExists(filepath.Join(absDir, "bin", "hato")) {
			m.Entrypoint = "bin/hato"
			if m.RuntimeMode == "" {
				m.RuntimeMode = RuntimeModeBinary
			}
		} else if fileExists(filepath.Join(absDir, "src", "main.ts")) {
			m.Entrypoint = "src/main.ts"
			if m.RuntimeMode == "" {
				m.RuntimeMode = RuntimeModeBunSource
			}
		} else {
			return fmt.Errorf("release dir %q contains neither bin/hato nor src/main.ts", absDir)
		}
	}

	if m.RuntimeMode == "" {
		if strings.HasSuffix(m.Entrypoint, ".ts") || strings.HasSuffix(m.Entrypoint, ".js") {
			m.RuntimeMode = RuntimeModeBunSource
		} else {
			m.RuntimeMode = RuntimeModeBinary
		}
	}

	if m.RuntimeMode == RuntimeModeBinary {
		if len(m.Args) == 0 && m.Entrypoint == "bin/hato" {
			m.Args = []string{"start"}
		}
		if len(m.VersionArgs) == 0 {
			m.VersionArgs = []string{"--version"}
		}
	}
	return nil
}

// ResolveLaunchSpec validates the entrypoint path and returns concrete exec arguments.
func ResolveLaunchSpec(releaseID, releaseDir string, m Manifest, bunBin string) (LaunchSpec, error) {
	absDir, err := filepath.Abs(releaseDir)
	if err != nil {
		return LaunchSpec{}, err
	}
	entryPath, err := safeJoinUnder(absDir, m.Entrypoint)
	if err != nil {
		return LaunchSpec{}, fmt.Errorf("invalid manifest entrypoint %q: %w", m.Entrypoint, err)
	}
	info, err := os.Stat(entryPath)
	if err != nil {
		return LaunchSpec{}, fmt.Errorf("entrypoint %q not found: %w", entryPath, err)
	}
	if info.IsDir() {
		return LaunchSpec{}, fmt.Errorf("entrypoint %q is a directory", entryPath)
	}

	spec := LaunchSpec{
		ReleaseID:       releaseID,
		ReleaseDir:      absDir,
		Manifest:        m,
		WorkDir:         absDir,
		ExpectedVersion: NormalizeVersion(m.Version),
	}

	switch m.RuntimeMode {
	case RuntimeModeBinary:
		if info.Mode()&0o111 == 0 {
			return LaunchSpec{}, fmt.Errorf("binary entrypoint %q is not executable", entryPath)
		}
		spec.Command = entryPath
		spec.Args = append([]string(nil), m.Args...)
		spec.PreflightCmd = entryPath
		spec.PreflightArgs = append([]string(nil), m.VersionArgs...)
	case RuntimeModeBunSource:
		if strings.TrimSpace(bunBin) == "" {
			bunBin = "bun"
		}
		spec.Command = bunBin
		spec.Args = append([]string{entryPath}, m.Args...)
		cliPath := filepath.Join(absDir, "src", "cli", "hato.ts")
		if fileExists(cliPath) {
			spec.PreflightCmd = bunBin
			spec.PreflightArgs = []string{cliPath, "--version"}
		} else {
			spec.PreflightCmd = bunBin
			spec.PreflightArgs = []string{"--version"}
		}
	default:
		return LaunchSpec{}, fmt.Errorf("unsupported runtime_mode %q", m.RuntimeMode)
	}

	return spec, nil
}

// NormalizeVersion strips a leading "v"/"V" and whitespace for version comparison.
func NormalizeVersion(v string) string {
	v = strings.TrimSpace(v)
	v = strings.TrimPrefix(v, "v")
	v = strings.TrimPrefix(v, "V")
	return v
}

func safeJoinUnder(baseDir, rel string) (string, error) {
	if strings.TrimSpace(rel) == "" {
		return "", errors.New("empty relative path")
	}
	if filepath.IsAbs(rel) {
		return "", errors.New("absolute path not allowed")
	}
	cleaned := filepath.Clean(rel)
	joined := filepath.Join(baseDir, cleaned)
	relCheck, err := filepath.Rel(baseDir, joined)
	if err != nil {
		return "", err
	}
	if relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(os.PathSeparator)) {
		return "", errors.New("path escapes base directory")
	}
	return joined, nil
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

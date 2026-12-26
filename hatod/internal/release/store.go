package release

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	maxExtractedFiles = 50000
	maxExtractedBytes = 2 << 30 // 2 GiB safety cap against tar bombs
)

// Info summarizes an installed release directory in <root>/releases/.
type Info struct {
	ID         string    `json:"id"`
	Path       string    `json:"path"`
	Version    string    `json:"version"`
	Tag        string    `json:"tag,omitempty"`
	Channel    string    `json:"channel,omitempty"`
	Commit     string    `json:"commit,omitempty"`
	Mode       string    `json:"runtime_mode"`
	IsCurrent  bool      `json:"is_current"`
	IsPrevious bool      `json:"is_previous"`
	InstalledAt time.Time `json:"installed_at"`
	Manifest   Manifest  `json:"manifest"`
}

// Store manages immutable release directories, staging extraction, checksum verification,
// preflight binary checks, atomic symlink swaps, and release pruning.
type Store struct {
	RootDir      string
	ReleasesDir  string
	StagingDir   string
	BunBin       string
	StripEnvKeys []string
}

// NewStore creates a Store rooted at rootDir.
func NewStore(rootDir, bunBin string) *Store {
	return &Store{
		RootDir:     rootDir,
		ReleasesDir: filepath.Join(rootDir, "releases"),
		StagingDir:  filepath.Join(rootDir, "staging"),
		BunBin:      bunBin,
	}
}

// EnsureLayout creates the expected directory structure under RootDir.
func (s *Store) EnsureLayout() error {
	for _, item := range []struct {
		dir  string
		mode os.FileMode
	}{
		{s.RootDir, 0o755},
		{s.ReleasesDir, 0o755},
		{s.StagingDir, 0o755},
		{filepath.Join(s.RootDir, "backups"), 0o700},
		{filepath.Join(s.RootDir, "state"), 0o700},
	} {
		if err := os.MkdirAll(item.dir, item.mode); err != nil {
			return fmt.Errorf("mkdir %q: %w", item.dir, err)
		}
	}
	return nil
}

// CurrentLink returns <root>/current.
func (s *Store) CurrentLink() string { return filepath.Join(s.RootDir, "current") }

// PreviousLink returns <root>/previous.
func (s *Store) PreviousLink() string { return filepath.Join(s.RootDir, "previous") }

// ResolveLink resolves either "current" or "previous" symlink to its release ID and absolute directory.
func (s *Store) ResolveLink(linkName string) (releaseID string, absDir string, rawTarget string, err error) {
	linkPath := filepath.Join(s.RootDir, linkName)
	rawTarget, err = os.Readlink(linkPath)
	if err != nil {
		return "", "", "", err
	}
	if filepath.IsAbs(rawTarget) {
		absDir = filepath.Clean(rawTarget)
	} else {
		absDir = filepath.Clean(filepath.Join(s.RootDir, rawTarget))
	}
	releaseID = filepath.Base(absDir)
	return releaseID, absDir, rawTarget, nil
}

// CurrentLaunchSpec resolves the currently active release symlink into a LaunchSpec.
func (s *Store) CurrentLaunchSpec() (LaunchSpec, error) {
	id, absDir, _, err := s.ResolveLink("current")
	if err != nil {
		return LaunchSpec{}, fmt.Errorf("resolve current release: %w", err)
	}
	m, err := LoadOrSynthesizeManifest(absDir)
	if err != nil {
		return LaunchSpec{}, fmt.Errorf("load manifest for %q: %w", id, err)
	}
	return ResolveLaunchSpec(id, absDir, m, s.BunBin)
}

// LaunchSpecForID loads and validates a LaunchSpec for a specific release ID under releases/.
func (s *Store) LaunchSpecForID(releaseID string) (LaunchSpec, error) {
	dir, err := safeJoinUnder(s.ReleasesDir, releaseID)
	if err != nil {
		return LaunchSpec{}, fmt.Errorf("invalid release id %q: %w", releaseID, err)
	}
	m, err := LoadOrSynthesizeManifest(dir)
	if err != nil {
		return LaunchSpec{}, fmt.Errorf("load manifest for %q: %w", releaseID, err)
	}
	return ResolveLaunchSpec(releaseID, dir, m, s.BunBin)
}

// AtomicSwitch atomically updates previous (to old current, if distinct) and current -> releases/<targetReleaseID>.
// It returns the prior raw symlink targets so callers can restore exact symlink state on rollback.
func (s *Store) AtomicSwitch(targetReleaseID string) (oldCurrentRaw string, oldPreviousRaw string, err error) {
	targetAbs, err := safeJoinUnder(s.ReleasesDir, targetReleaseID)
	if err != nil {
		return "", "", fmt.Errorf("invalid target release id %q: %w", targetReleaseID, err)
	}
	if info, statErr := os.Stat(targetAbs); statErr != nil || !info.IsDir() {
		return "", "", fmt.Errorf("target release directory %q does not exist", targetAbs)
	}

	if _, _, raw, rErr := s.ResolveLink("current"); rErr == nil {
		oldCurrentRaw = raw
	}
	if _, _, raw, rErr := s.ResolveLink("previous"); rErr == nil {
		oldPreviousRaw = raw
	}

	newTargetRel := filepath.Join("releases", targetReleaseID)
	if oldCurrentRaw != "" && filepath.Clean(oldCurrentRaw) != filepath.Clean(newTargetRel) {
		if err := atomicSymlink(s.RootDir, "previous", oldCurrentRaw); err != nil {
			return oldCurrentRaw, oldPreviousRaw, fmt.Errorf("switch previous symlink: %w", err)
		}
	}
	if err := atomicSymlink(s.RootDir, "current", newTargetRel); err != nil {
		return oldCurrentRaw, oldPreviousRaw, fmt.Errorf("switch current symlink: %w", err)
	}
	return oldCurrentRaw, oldPreviousRaw, nil
}

// AtomicRestoreSymlinks atomically restores current and previous symlinks to their prior raw targets.
func (s *Store) AtomicRestoreSymlinks(currentRaw, previousRaw string) error {
	if currentRaw != "" {
		if err := atomicSymlink(s.RootDir, "current", currentRaw); err != nil {
			return fmt.Errorf("restore current symlink: %w", err)
		}
	}
	if previousRaw != "" {
		if err := atomicSymlink(s.RootDir, "previous", previousRaw); err != nil {
			return fmt.Errorf("restore previous symlink: %w", err)
		}
	} else {
		_ = os.Remove(s.PreviousLink())
	}
	return nil
}

func atomicSymlink(dir, linkName, target string) error {
	var randBuf [6]byte
	_, _ = rand.Read(randBuf[:])
	tmpName := fmt.Sprintf(".%s.tmp.%d.%s", linkName, os.Getpid(), hex.EncodeToString(randBuf[:]))
	tmpPath := filepath.Join(dir, tmpName)
	finalPath := filepath.Join(dir, linkName)

	if err := os.Symlink(target, tmpPath); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if df, err := os.Open(dir); err == nil {
		_ = df.Sync()
		_ = df.Close()
	}
	return nil
}

// ParseSHA256Sums parses a standard sha256sum / shasum -a 256 manifest into map[filename]hexhash.
func ParseSHA256Sums(content []byte) map[string]string {
	out := make(map[string]string)
	scanner := bufio.NewScanner(bytes.NewReader(content))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		hash := strings.ToLower(fields[0])
		if len(hash) != 64 {
			continue
		}
		name := strings.TrimPrefix(fields[1], "*")
		name = filepath.Base(name)
		out[name] = hash
	}
	return out
}

// VerifyFileSHA256 validates a file against an expected lowercase hex SHA-256 digest.
func VerifyFileSHA256(path, expectedHex string) (string, error) {
	expectedHex = strings.ToLower(strings.TrimSpace(expectedHex))
	if len(expectedHex) != 64 {
		return "", fmt.Errorf("invalid expected sha256 length (%d)", len(expectedHex))
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	actual := hex.EncodeToString(h.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(actual), []byte(expectedHex)) != 1 {
		return actual, fmt.Errorf("sha256 mismatch: expected %s, got %s", expectedHex, actual)
	}
	return actual, nil
}

// StageArchive verifies checksum (unless allowUnverified) and safely extracts a .tar.gz
// archive into a fresh staging directory, returning the unpacked release directory and Manifest.
func (s *Store) StageArchive(
	archivePath string,
	expectedSHA256 string,
	allowUnverified bool,
) (stageTxnDir string, releaseContentDir string, manifest Manifest, err error) {
	if err := s.EnsureLayout(); err != nil {
		return "", "", Manifest{}, err
	}

	if strings.TrimSpace(expectedSHA256) != "" {
		if _, err := VerifyFileSHA256(archivePath, expectedSHA256); err != nil {
			return "", "", Manifest{}, err
		}
	} else if !allowUnverified {
		return "", "", Manifest{}, errors.New("sha256 checksum is required (pass allow_unverified=true only for local dev)")
	}

	stageTxnDir, err = os.MkdirTemp(s.StagingDir, "stage-*")
	if err != nil {
		return "", "", Manifest{}, fmt.Errorf("create staging dir: %w", err)
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.RemoveAll(stageTxnDir)
		}
	}()

	unpackDir := filepath.Join(stageTxnDir, "unpacked")
	if err := os.MkdirAll(unpackDir, 0o755); err != nil {
		return "", "", Manifest{}, err
	}
	if err := extractTarGzSafe(archivePath, unpackDir); err != nil {
		return "", "", Manifest{}, fmt.Errorf("extract archive: %w", err)
	}

	// Unwrap single top-level directory if the archive wraps files in e.g. hato-v0.1.15/.
	releaseContentDir = unwrapSingleTopDir(unpackDir)

	manifest, err = LoadOrSynthesizeManifest(releaseContentDir)
	if err != nil {
		return "", "", Manifest{}, fmt.Errorf("validate staged release manifest: %w", err)
	}
	cleanup = false
	return stageTxnDir, releaseContentDir, manifest, nil
}

func (s *Store) sanitizedEnv() []string {
	strip := map[string]bool{
		"NOTIFY_SOCKET":      true,
		"HATOD_API_TOKEN":    true,
		"HATOD_NOTIFY_TOKEN": true,
	}
	for _, k := range s.StripEnvKeys {
		if trimmed := strings.TrimSpace(k); trimmed != "" {
			strip[trimmed] = true
		}
	}
	raw := os.Environ()
	out := make([]string, 0, len(raw))
	for _, kv := range raw {
		if idx := strings.IndexByte(kv, '='); idx > 0 && strip[kv[:idx]] {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// PrepareStaged installs production dependencies for bun-source releases when node_modules/
// is absent and package.json declares runtime dependencies. It is a no-op for binary bundles.
func (s *Store) PrepareStaged(ctx context.Context, releaseDir string, m Manifest, timeout time.Duration) error {
	if m.RuntimeMode != RuntimeModeBunSource {
		return nil
	}
	if _, err := os.Stat(filepath.Join(releaseDir, "node_modules")); err == nil {
		return nil
	}
	pkgPath := filepath.Join(releaseDir, "package.json")
	data, err := os.ReadFile(pkgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read staged package.json: %w", err)
	}
	var pkg struct {
		Dependencies map[string]string `json:"dependencies"`
	}
	if err := json.Unmarshal(data, &pkg); err != nil {
		return fmt.Errorf("parse staged package.json: %w", err)
	}
	if len(pkg.Dependencies) == 0 {
		return nil
	}

	bunBin := strings.TrimSpace(s.BunBin)
	if bunBin == "" {
		bunBin = "bun"
	}
	if timeout <= 0 {
		timeout = 5 * time.Minute
	}
	ictx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	args := []string{"install", "--production"}
	if fileExists(filepath.Join(releaseDir, "bun.lock")) {
		args = append(args, "--frozen-lockfile")
	}
	cmd := exec.CommandContext(ictx, bunBin, args...)
	cmd.Dir = releaseDir
	cmd.Env = s.sanitizedEnv()
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("bun install failed in staged bun-source release (%q %v): %w (output: %s)",
			bunBin, args, err, truncateStr(out.String(), 400))
	}
	return nil
}

// PreflightCheck runs the release binary's `--version` check with a strict timeout
// before switching symlinks or stopping the live Hato service.
func (s *Store) PreflightCheck(ctx context.Context, releaseDir string, m Manifest, timeout time.Duration) (string, error) {
	spec, err := ResolveLaunchSpec("preflight", releaseDir, m, s.BunBin)
	if err != nil {
		return "", err
	}
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	pctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(pctx, spec.PreflightCmd, spec.PreflightArgs...)
	cmd.Dir = spec.WorkDir
	cmd.Env = s.sanitizedEnv()
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		return strings.TrimSpace(out.String()), fmt.Errorf("preflight command %q %v failed: %w (output: %s)",
			spec.PreflightCmd, spec.PreflightArgs, err, truncateStr(out.String(), 400))
	}
	return strings.TrimSpace(out.String()), nil
}

// CommitStaged moves a verified staged release directory atomically into <root>/releases/<releaseID>.
func (s *Store) CommitStaged(releaseContentDir, desiredReleaseID string) (finalID string, finalDir string, err error) {
	if err := s.EnsureLayout(); err != nil {
		return "", "", err
	}
	baseID := sanitizeReleaseID(desiredReleaseID)
	if baseID == "" {
		baseID = "release-" + time.Now().UTC().Format("20060102T150405Z")
	}

	finalID = baseID
	finalDir = filepath.Join(s.ReleasesDir, finalID)
	if _, statErr := os.Stat(finalDir); statErr == nil {
		// Release ID already exists; append unique timestamp suffix so immutable releases are never overwritten.
		finalID = fmt.Sprintf("%s-%s", baseID, time.Now().UTC().Format("20060102T150405"))
		finalDir = filepath.Join(s.ReleasesDir, finalID)
	}

	if err := os.Rename(releaseContentDir, finalDir); err != nil {
		return "", "", fmt.Errorf("commit staged release to %q: %w", finalDir, err)
	}
	// Ensure deterministic mtime reflecting install time for pruning order.
	now := time.Now()
	_ = os.Chtimes(finalDir, now, now)
	return finalID, finalDir, nil
}

// BootstrapFromDirectory copies an existing Hato installation directory into releases/<id>
// and points current -> releases/<id> (only when current does not yet exist, unless force=true).
func (s *Store) BootstrapFromDirectory(srcDir, releaseID string, force bool) (Info, error) {
	if err := s.EnsureLayout(); err != nil {
		return Info{}, err
	}
	if !force {
		if _, _, _, err := s.ResolveLink("current"); err == nil {
			return Info{}, errors.New("current release already initialized (pass --force to overwrite)")
		}
	}
	absSrc, err := filepath.Abs(srcDir)
	if err != nil {
		return Info{}, err
	}
	manifest, err := LoadOrSynthesizeManifest(absSrc)
	if err != nil {
		return Info{}, fmt.Errorf("validate source dir %q: %w", absSrc, err)
	}
	if strings.TrimSpace(releaseID) == "" {
		releaseID = "v" + NormalizeVersion(manifest.Version)
	}
	stageTxn, err := os.MkdirTemp(s.StagingDir, "bootstrap-*")
	if err != nil {
		return Info{}, err
	}
	defer os.RemoveAll(stageTxn)

	stagedContent := filepath.Join(stageTxn, "content")
	if err := copyDirFiltered(absSrc, stagedContent); err != nil {
		return Info{}, fmt.Errorf("copy source release: %w", err)
	}
	finalID, finalDir, err := s.CommitStaged(stagedContent, releaseID)
	if err != nil {
		return Info{}, err
	}
	if _, _, err := s.AtomicSwitch(finalID); err != nil {
		return Info{}, err
	}
	return Info{
		ID:          finalID,
		Path:        finalDir,
		Version:     manifest.Version,
		Tag:         manifest.Tag,
		Channel:     manifest.Channel,
		Commit:      manifest.Commit,
		Mode:        manifest.RuntimeMode,
		IsCurrent:   true,
		InstalledAt: time.Now().UTC(),
		Manifest:    manifest,
	}, nil
}

// ListReleases returns all releases under <root>/releases sorted newest-first.
func (s *Store) ListReleases() ([]Info, error) {
	curID, _, _, _ := s.ResolveLink("current")
	prevID, _, _, _ := s.ResolveLink("previous")

	entries, err := os.ReadDir(s.ReleasesDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []Info{}, nil
		}
		return nil, err
	}

	out := make([]Info, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		id := entry.Name()
		dir := filepath.Join(s.ReleasesDir, id)
		fi, err := entry.Info()
		if err != nil {
			continue
		}
		m, err := LoadOrSynthesizeManifest(dir)
		if err != nil {
			m = Manifest{Version: "invalid", RuntimeMode: "unknown"}
		}
		out = append(out, Info{
			ID:          id,
			Path:        dir,
			Version:     m.Version,
			Tag:         m.Tag,
			Channel:     m.Channel,
			Commit:      m.Commit,
			Mode:        m.RuntimeMode,
			IsCurrent:   id == curID,
			IsPrevious:  id == prevID,
			InstalledAt: fi.ModTime().UTC(),
			Manifest:    m,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].InstalledAt.After(out[j].InstalledAt)
	})
	return out, nil
}

// PruneReleases removes releases beyond retain count while NEVER deleting current or previous.
func (s *Store) PruneReleases(retain int) ([]string, error) {
	if retain < 2 {
		retain = 2
	}
	list, err := s.ListReleases()
	if err != nil {
		return nil, err
	}
	protectedCount := 0
	for _, r := range list {
		if r.IsCurrent || r.IsPrevious {
			protectedCount++
		}
	}
	extraSlots := retain - protectedCount
	if extraSlots < 0 {
		extraSlots = 0
	}

	var removed []string
	for _, r := range list {
		if r.IsCurrent || r.IsPrevious {
			continue
		}
		if extraSlots > 0 {
			extraSlots--
			continue
		}
		if err := os.RemoveAll(r.Path); err == nil {
			removed = append(removed, r.ID)
		}
	}
	return removed, nil
}

func extractTarGzSafe(archivePath, dstDir string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()

	gzr, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("gzip open: %w", err)
	}
	defer gzr.Close()

	tr := tar.NewReader(gzr)
	absDst, err := filepath.Abs(dstDir)
	if err != nil {
		return err
	}

	var totalFiles int
	var totalBytes int64
	type deferredLink struct {
		linkPath string
		target   string
		isHard   bool
	}
	var symlinks []deferredLink

	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("read tar header: %w", err)
		}
		totalFiles++
		if totalFiles > maxExtractedFiles {
			return fmt.Errorf("archive exceeds max file limit (%d)", maxExtractedFiles)
		}

		// Clean and reject traversal / absolute names.
		name := hdr.Name
		if name == "." || name == "./" {
			continue
		}
		if filepath.IsAbs(name) || strings.HasPrefix(name, "/") {
			return fmt.Errorf("unsafe absolute tar entry %q", name)
		}
		targetPath, err := safeJoinUnder(absDst, name)
		if err != nil {
			return fmt.Errorf("unsafe tar entry %q: %w", name, err)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(targetPath, os.FileMode(hdr.Mode)&0o777|0o700); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
				return err
			}
			mode := os.FileMode(hdr.Mode) & 0o777
			if mode == 0 {
				mode = 0o644
			}
			out, err := os.OpenFile(targetPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return err
			}
			n, copyErr := io.Copy(out, io.LimitReader(tr, maxExtractedBytes-totalBytes+1))
			closeErr := out.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
			totalBytes += n
			if totalBytes > maxExtractedBytes {
				return fmt.Errorf("archive exceeds max extracted size (%d bytes)", maxExtractedBytes)
			}
		case tar.TypeSymlink:
			symlinks = append(symlinks, deferredLink{linkPath: targetPath, target: hdr.Linkname, isHard: false})
		case tar.TypeLink:
			symlinks = append(symlinks, deferredLink{linkPath: targetPath, target: hdr.Linkname, isHard: true})
		case tar.TypeXHeader, tar.TypeXGlobalHeader, tar.TypeGNULongName, tar.TypeGNULongLink:
			// Metadata headers handled internally by archive/tar
		default:
			return fmt.Errorf("unsupported tar entry type %d for %q", hdr.Typeflag, name)
		}
	}

	// Validate and materialize symlinks/hardlinks strictly inside realDst, preventing
	// intermediate symlink traversal and multi-hop symlink chain escapes.
	realDst, err := filepath.EvalSymlinks(absDst)
	if err != nil {
		return fmt.Errorf("resolve extraction root %q: %w", absDst, err)
	}
	isWithinRoot := func(p string) bool {
		rel, rErr := filepath.Rel(realDst, p)
		return rErr == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
	}

	var createdSymlinks []string
	for _, sl := range symlinks {
		parentDir := filepath.Dir(sl.linkPath)
		if err := os.MkdirAll(parentDir, 0o755); err != nil {
			return err
		}
		realParent, err := filepath.EvalSymlinks(parentDir)
		if err != nil {
			return fmt.Errorf("resolve link parent %q: %w", parentDir, err)
		}
		relParent, err := filepath.Rel(absDst, parentDir)
		if err != nil || !isWithinRoot(realParent) || realParent != filepath.Clean(filepath.Join(realDst, relParent)) {
			return fmt.Errorf("unsafe link parent traversing symlink %q", sl.linkPath)
		}

		if sl.isHard {
			resolved, err := safeJoinUnder(absDst, sl.target)
			if err != nil {
				return fmt.Errorf("unsafe hardlink %q -> %q: %w", sl.linkPath, sl.target, err)
			}
			relTarget, err := filepath.Rel(absDst, resolved)
			if err != nil {
				return fmt.Errorf("unsafe hardlink target %q: %w", sl.target, err)
			}
			realTarget, err := filepath.EvalSymlinks(resolved)
			if err != nil {
				return fmt.Errorf("resolve hardlink target %q: %w", sl.target, err)
			}
			if !isWithinRoot(realTarget) || realTarget != filepath.Clean(filepath.Join(realDst, relTarget)) {
				return fmt.Errorf("unsafe hardlink traversing symlink %q -> %q", sl.linkPath, sl.target)
			}
			if err := os.Link(realTarget, sl.linkPath); err != nil {
				return err
			}
			continue
		}
		if filepath.IsAbs(sl.target) {
			return fmt.Errorf("unsafe absolute symlink %q -> %q", sl.linkPath, sl.target)
		}
		resolved := filepath.Clean(filepath.Join(realParent, sl.target))
		if !isWithinRoot(resolved) {
			return fmt.Errorf("unsafe escaping symlink %q -> %q", sl.linkPath, sl.target)
		}
		if err := os.Symlink(sl.target, sl.linkPath); err != nil {
			return err
		}
		createdSymlinks = append(createdSymlinks, sl.linkPath)
	}

	// Second pass: catch multi-hop symlink chains whose final resolved destination escapes realDst.
	for _, lp := range createdSymlinks {
		if eval, err := filepath.EvalSymlinks(lp); err == nil {
			if !isWithinRoot(eval) {
				return fmt.Errorf("unsafe multi-hop escaping symlink %q -> %q", lp, eval)
			}
		}
	}
	return nil
}

func unwrapSingleTopDir(unpackDir string) string {
	entries, err := os.ReadDir(unpackDir)
	if err != nil {
		return unpackDir
	}
	var nonHidden []os.DirEntry
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".") {
			continue
		}
		nonHidden = append(nonHidden, e)
	}
	if len(nonHidden) == 1 && nonHidden[0].IsDir() {
		candidate := filepath.Join(unpackDir, nonHidden[0].Name())
		if fileExists(filepath.Join(candidate, "manifest.json")) ||
			fileExists(filepath.Join(candidate, "package.json")) ||
			fileExists(filepath.Join(candidate, "bin", "hato")) ||
			fileExists(filepath.Join(candidate, "src", "main.ts")) {
			return candidate
		}
	}
	return unpackDir
}

func sanitizeReleaseID(raw string) string {
	raw = strings.TrimSpace(raw)
	var b strings.Builder
	for _, r := range raw {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	return strings.Trim(b.String(), ".-")
}

func truncateStr(s string, max int) string {
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "..."
}

func copyDirFiltered(src, dst string) error {
	skipNames := map[string]bool{
		".git":          true,
		"data":          true,
		"release":       true,
		"releases":      true,
		"staging":       true,
		"backups":       true,
		"state":         true,
		"current":       true,
		"previous":      true,
		"hatod":         true,
		"hatod.toml":    true,
		"hatod.service": true,
	}
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return os.MkdirAll(dst, 0o755)
		}
		base := filepath.Base(rel)
		// Never copy secret .env files or top-level runtime/git directories during bootstrap.
		if strings.HasPrefix(base, ".env") && base != ".env.example" {
			return nil
		}
		top := strings.Split(rel, string(os.PathSeparator))[0]
		if skipNames[top] || strings.HasPrefix(top, ".current.tmp.") || strings.HasPrefix(top, ".previous.tmp.") {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		target := filepath.Join(dst, rel)
		if info.Mode()&os.ModeSymlink != 0 {
			linkTarget, err := os.Readlink(path)
			if err != nil {
				return err
			}
			return os.Symlink(linkTarget, target)
		}
		if info.IsDir() {
			return os.MkdirAll(target, info.Mode().Perm())
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode().Perm())
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, in); err != nil {
			_ = out.Close()
			return err
		}
		return out.Close()
	})
}

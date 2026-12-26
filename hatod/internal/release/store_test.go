package release

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func buildTarGz(t *testing.T, dst string, entries []struct {
	name     string
	body     string
	mode     int64
	typeflag byte
	linkname string
}) string {
	t.Helper()
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	for _, e := range entries {
		tf := e.typeflag
		if tf == 0 {
			tf = tar.TypeReg
		}
		mode := e.mode
		if mode == 0 {
			mode = 0o644
		}
		hdr := &tar.Header{
			Name:     e.name,
			Mode:     mode,
			Size:     int64(len(e.body)),
			Typeflag: tf,
			Linkname: e.linkname,
			ModTime:  time.Now(),
		}
		if tf != tar.TypeReg {
			hdr.Size = 0
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if tf == tar.TypeReg {
			if _, err := tw.Write([]byte(e.body)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dst, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(buf.Bytes())
	return hex.EncodeToString(sum[:])
}

func TestTarSlipAndSymlinkEscapeRejected(t *testing.T) {
	store := NewStore(t.TempDir(), "bun")

	// Path traversal
	bad1 := filepath.Join(t.TempDir(), "bad1.tar.gz")
	sha1 := buildTarGz(t, bad1, []struct {
		name     string
		body     string
		mode     int64
		typeflag byte
		linkname string
	}{
		{name: "../escape.txt", body: "pwned"},
	})
	if _, _, _, err := store.StageArchive(bad1, sha1, false); err == nil {
		t.Fatal("expected tar-slip archive to be rejected")
	}

	// Escaping symlink
	bad2 := filepath.Join(t.TempDir(), "bad2.tar.gz")
	sha2 := buildTarGz(t, bad2, []struct {
		name     string
		body     string
		mode     int64
		typeflag byte
		linkname string
	}{
		{name: "pkg/link", typeflag: tar.TypeSymlink, linkname: "../../../etc/passwd"},
	})
	if _, _, _, err := store.StageArchive(bad2, sha2, false); err == nil {
		t.Fatal("expected escaping symlink archive to be rejected")
	}
}

func TestSHA256MismatchRejected(t *testing.T) {
	store := NewStore(t.TempDir(), "bun")
	arc := filepath.Join(t.TempDir(), "rel.tar.gz")
	_ = buildTarGz(t, arc, []struct {
		name     string
		body     string
		mode     int64
		typeflag byte
		linkname string
	}{
		{name: "hato-v0.1.15/manifest.json", body: `{"version":"0.1.15","entrypoint":"bin/hato","runtime_mode":"binary"}`},
		{name: "hato-v0.1.15/bin/hato", body: "#!/bin/sh\necho ok\n", mode: 0o755},
	})
	badHash := "0000000000000000000000000000000000000000000000000000000000000000"
	if _, _, _, err := store.StageArchive(arc, badHash, false); err == nil {
		t.Fatal("expected checksum mismatch error")
	}
}

func TestAtomicSwitchAndPruneProtectsCurrentAndPrevious(t *testing.T) {
	store := NewStore(t.TempDir(), "bun")
	if err := store.EnsureLayout(); err != nil {
		t.Fatal(err)
	}

	makeRel := func(id, ver string, modOffset time.Duration) {
		dir := filepath.Join(store.ReleasesDir, id)
		if err := os.MkdirAll(filepath.Join(dir, "bin"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "manifest.json"),
			[]byte(`{"version":"`+ver+`","entrypoint":"bin/hato","runtime_mode":"binary"}`), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "bin", "hato"), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		ts := time.Now().Add(modOffset)
		_ = os.Chtimes(dir, ts, ts)
	}

	makeRel("v0.1.11", "0.1.11", -4*time.Hour)
	makeRel("v0.1.12", "0.1.12", -3*time.Hour)
	makeRel("v0.1.13", "0.1.13", -2*time.Hour)
	makeRel("v0.1.14", "0.1.14", -1*time.Hour)

	if _, _, err := store.AtomicSwitch("v0.1.11"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.AtomicSwitch("v0.1.14"); err != nil {
		t.Fatal(err)
	}

	// Retain=2 -> current (v0.1.14) and previous (v0.1.11, even though oldest!) MUST be kept.
	removed, err := store.PruneReleases(2)
	if err != nil {
		t.Fatal(err)
	}
	if len(removed) != 2 {
		t.Fatalf("expected 2 pruned releases, got %v", removed)
	}
	for _, id := range []string{"v0.1.14", "v0.1.11"} {
		if _, err := os.Stat(filepath.Join(store.ReleasesDir, id)); err != nil {
			t.Fatalf("protected release %s was unexpectedly deleted", id)
		}
	}
}

func TestSelectPlatformAsset(t *testing.T) {
	assets := []GitHubAsset{
		{Name: "SHA256SUMS", BrowserDownloadURL: "https://example.com/SHA256SUMS"},
		{Name: "hato-v0.1.15.tar.gz", BrowserDownloadURL: "https://example.com/legacy.tar.gz"},
		{Name: "hato-v0.1.15-linux-x64.tar.gz", BrowserDownloadURL: "https://example.com/linux-x64.tar.gz"},
		{Name: "hato-v0.1.15-linux-arm64.tar.gz", BrowserDownloadURL: "https://example.com/linux-arm64.tar.gz"},
	}

	a, isBin, sums := selectPlatformAsset("v0.1.15", assets, "linux", "amd64")
	if a == nil || !isBin || a.Name != "hato-v0.1.15-linux-x64.tar.gz" || sums == nil {
		t.Fatalf("unexpected selection for linux/amd64: asset=%+v isBin=%v sums=%+v", a, isBin, sums)
	}

	a2, isBin2, _ := selectPlatformAsset("v0.1.15", assets[:2], "linux", "amd64")
	if a2 == nil || isBin2 || a2.Name != "hato-v0.1.15.tar.gz" {
		t.Fatalf("expected legacy fallback, got asset=%+v isBin=%v", a2, isBin2)
	}
}

func TestChainedSymlinkAndHardlinkThroughSymlinkRejected(t *testing.T) {
	store := NewStore(t.TempDir(), "bun")

	// Chained symlink escape: a/b -> .. then a/b/escape -> ../.. (resolves to absDst/escape -> ../..)
	badChain := filepath.Join(t.TempDir(), "chain.tar.gz")
	shaChain := buildTarGz(t, badChain, []struct {
		name     string
		body     string
		mode     int64
		typeflag byte
		linkname string
	}{
		{name: "a/b", typeflag: tar.TypeSymlink, linkname: ".."},
		{name: "a/b/escape", typeflag: tar.TypeSymlink, linkname: "../.."},
	})
	if _, _, _, err := store.StageArchive(badChain, shaChain, false); err == nil {
		t.Fatal("expected chained symlink escape to be rejected")
	}

	// Hardlink through symlink parent: a/b -> .. then hardlink a/b/hl -> secret.txt
	badHard := filepath.Join(t.TempDir(), "hard.tar.gz")
	shaHard := buildTarGz(t, badHard, []struct {
		name     string
		body     string
		mode     int64
		typeflag byte
		linkname string
	}{
		{name: "secret.txt", body: "topsecret"},
		{name: "a/b", typeflag: tar.TypeSymlink, linkname: ".."},
		{name: "a/b/hl", typeflag: tar.TypeLink, linkname: "secret.txt"},
	})
	if _, _, _, err := store.StageArchive(badHard, shaHard, false); err == nil {
		t.Fatal("expected hardlink through symlink parent to be rejected")
	}

	// Multi-hop symlink escaping root: d1/s1 -> .., s2 -> d1/s1/.. (lexically inside, resolves outside)
	badMulti := filepath.Join(t.TempDir(), "multi.tar.gz")
	shaMulti := buildTarGz(t, badMulti, []struct {
		name     string
		body     string
		mode     int64
		typeflag byte
		linkname string
	}{
		{name: "d1/s1", typeflag: tar.TypeSymlink, linkname: ".."},
		{name: "s2", typeflag: tar.TypeSymlink, linkname: "d1/s1/.."},
	})
	if _, _, _, err := store.StageArchive(badMulti, shaMulti, false); err == nil {
		t.Fatal("expected multi-hop symlink escape to be rejected")
	}
}

func TestCopyDirFilteredSkipsHatodRuntimeFiles(t *testing.T) {
	src := t.TempDir()
	dst := t.TempDir()

	files := map[string]string{
		"package.json":        `{"version":"0.1.15"}`,
		"src/main.ts":         "console.log('hi')",
		".env":                "SECRET=1",
		".env.example":        "SECRET=",
		"hatod":               "binary",
		"hatod.toml":          "root_dir='/opt/hato'",
		"hatod.service":       "[Unit]",
		".current.tmp.123.ab": "temp",
		"releases/v0.1.14/x":  "old",
	}
	for rel, content := range files {
		p := filepath.Join(src, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.Symlink("releases/v0.1.14", filepath.Join(src, "current"))
	_ = os.Symlink("releases/v0.1.13", filepath.Join(src, "previous"))

	if err := copyDirFiltered(src, dst); err != nil {
		t.Fatalf("copyDirFiltered: %v", err)
	}
	for _, kept := range []string{"package.json", "src/main.ts", ".env.example"} {
		if _, err := os.Lstat(filepath.Join(dst, kept)); err != nil {
			t.Fatalf("expected %s to be copied: %v", kept, err)
		}
	}
	for _, skipped := range []string{".env", "hatod", "hatod.toml", "hatod.service", "current", "previous", ".current.tmp.123.ab", "releases"} {
		if _, err := os.Lstat(filepath.Join(dst, skipped)); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be skipped, got err=%v", skipped, err)
		}
	}
}

func TestUTF8SafeTruncation(t *testing.T) {
	cn := strings.Repeat("鸠", 400)
	notes := summarizeNotes(cn)
	if !utf8.ValidString(notes) {
		t.Fatalf("summarizeNotes produced invalid UTF-8")
	}
	if !strings.HasSuffix(notes, "...") {
		t.Fatalf("expected ellipsis suffix on long notes")
	}
	if got := len([]rune(strings.TrimSuffix(notes, "..."))); got != 280 {
		t.Fatalf("expected 280 runes before ellipsis, got %d", got)
	}

	short := truncateStr(cn, 50)
	if !utf8.ValidString(short) || len([]rune(strings.TrimSuffix(short, "..."))) != 50 {
		t.Fatalf("truncateStr produced invalid UTF-8 or wrong rune count: len=%d", len([]rune(short)))
	}
}

func TestPrepareStagedBunSource(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "bun-called.txt")
	fakeBun := filepath.Join(dir, "fake-bun")
	script := "#!/bin/sh\necho \"$@\" > " + marker + "\nmkdir -p node_modules\n"
	if err := os.WriteFile(fakeBun, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	store := NewStore(t.TempDir(), fakeBun)
	m := Manifest{Version: "0.1.15", Entrypoint: "src/main.ts", RuntimeMode: RuntimeModeBunSource}

	// 1. No dependencies -> skipped.
	relNoDeps := filepath.Join(t.TempDir(), "nodeps")
	_ = os.MkdirAll(relNoDeps, 0o755)
	_ = os.WriteFile(filepath.Join(relNoDeps, "package.json"), []byte(`{"version":"0.1.15"}`), 0o644)
	if err := store.PrepareStaged(context.Background(), relNoDeps, m, 5*time.Second); err != nil {
		t.Fatalf("PrepareStaged (no deps): %v", err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("expected bun install skipped when no dependencies declared")
	}

	// 2. Dependencies + node_modules absent + bun.lock present -> runs frozen-lockfile install.
	relDeps := filepath.Join(t.TempDir(), "deps")
	_ = os.MkdirAll(relDeps, 0o755)
	_ = os.WriteFile(filepath.Join(relDeps, "package.json"), []byte(`{"version":"0.1.15","dependencies":{"zod":"^4.0.0"}}`), 0o644)
	_ = os.WriteFile(filepath.Join(relDeps, "bun.lock"), []byte("{}"), 0o644)
	if err := store.PrepareStaged(context.Background(), relDeps, m, 5*time.Second); err != nil {
		t.Fatalf("PrepareStaged (deps): %v", err)
	}
	got, err := os.ReadFile(marker)
	if err != nil {
		t.Fatalf("expected fake bun invoked: %v", err)
	}
	if strings.TrimSpace(string(got)) != "install --production --frozen-lockfile" {
		t.Fatalf("unexpected bun args: %q", string(got))
	}

	// 3. node_modules already present -> skipped.
	_ = os.Remove(marker)
	if err := store.PrepareStaged(context.Background(), relDeps, m, 5*time.Second); err != nil {
		t.Fatalf("PrepareStaged (existing node_modules): %v", err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("expected bun install skipped when node_modules already exists")
	}
}

func TestPreflightCheckStripsDaemonSecrets(t *testing.T) {
	t.Setenv("HATOD_API_TOKEN", "secret-api-tok")
	t.Setenv("HATOD_NOTIFY_TOKEN", "secret-notify-tok")
	t.Setenv("CUSTOM_SECRET_ENV", "secret-custom")
	t.Setenv("NOTIFY_SOCKET", "/run/systemd/notify")
	t.Setenv("SAFE_PREFLIGHT_ENV", "visible")

	dir := t.TempDir()
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\nenv\n"
	if err := os.WriteFile(filepath.Join(binDir, "hato"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	store := NewStore(t.TempDir(), "bun")
	store.StripEnvKeys = []string{"CUSTOM_SECRET_ENV"}
	m := Manifest{
		Version:     "0.1.15",
		Entrypoint:  "bin/hato",
		RuntimeMode: RuntimeModeBinary,
		VersionArgs: []string{"--version"},
	}

	out, err := store.PreflightCheck(context.Background(), dir, m, 5*time.Second)
	if err != nil {
		t.Fatalf("PreflightCheck: %v", err)
	}
	for _, forbidden := range []string{"HATOD_API_TOKEN=", "HATOD_NOTIFY_TOKEN=", "CUSTOM_SECRET_ENV=", "NOTIFY_SOCKET="} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("expected %s stripped from preflight env, got:\n%s", forbidden, out)
		}
	}
	if !strings.Contains(out, "SAFE_PREFLIGHT_ENV=visible") {
		t.Fatalf("expected SAFE_PREFLIGHT_ENV preserved, got:\n%s", out)
	}
}

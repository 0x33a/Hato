package release

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"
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

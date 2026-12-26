package supervisor

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/0x33a/Hato/hatod/internal/release"
)

func TestLineWriterHandlesOversizedLineWithoutDeadlock(t *testing.T) {
	rb := NewRingBuffer(10, nil)
	w := rb.LineWriter("stdout", 1024)

	oversized := append(bytes.Repeat([]byte("A"), 2*1024*1024), '\n')
	n, err := w.Write(oversized)
	if err != nil || n != len(oversized) {
		t.Fatalf("expected full write of %d bytes, got n=%d err=%v", len(oversized), n, err)
	}
	if _, err := w.Write([]byte("after-big-line\r\npartial-tail")); err != nil {
		t.Fatalf("write after oversized line: %v", err)
	}
	w.Flush()

	lines := rb.Tail(10)
	if len(lines) != 3 {
		t.Fatalf("expected 3 lines, got %d: %v", len(lines), lines)
	}
	if !strings.Contains(lines[0], "...[truncated]") {
		t.Fatalf("expected truncated marker on oversized line, got len=%d", len(lines[0]))
	}
	if !strings.HasSuffix(lines[1], "] after-big-line") {
		t.Fatalf("expected clean subsequent line without CR, got %q", lines[1])
	}
	if !strings.HasSuffix(lines[2], "] partial-tail") {
		t.Fatalf("expected flushed partial tail, got %q", lines[2])
	}
}

func TestBuildChildEnvStripsDaemonSecrets(t *testing.T) {
	t.Setenv("HATOD_API_TOKEN", "secret-api")
	t.Setenv("HATOD_NOTIFY_TOKEN", "secret-notify")
	t.Setenv("CUSTOM_DAEMON_TOKEN", "secret-custom")
	t.Setenv("NOTIFY_SOCKET", "/run/systemd/notify")
	t.Setenv("SAFE_KEEP_VAR", "keep-me")

	sup := New(Options{
		HatoHome:     "/tmp/hato-home",
		StripEnvKeys: []string{"HATOD_API_TOKEN", "HATOD_NOTIFY_TOKEN", "CUSTOM_DAEMON_TOKEN"},
		ChildEnv:     map[string]string{"NODE_ENV": "production"},
	})
	envList := sup.buildChildEnv()
	env := make(map[string]string, len(envList))
	for _, kv := range envList {
		k, v, ok := strings.Cut(kv, "=")
		if ok {
			env[k] = v
		}
	}

	for _, forbidden := range []string{"HATOD_API_TOKEN", "HATOD_NOTIFY_TOKEN", "CUSTOM_DAEMON_TOKEN", "NOTIFY_SOCKET"} {
		if _, exists := env[forbidden]; exists {
			t.Fatalf("expected %s to be stripped from child env", forbidden)
		}
	}
	if env["SAFE_KEEP_VAR"] != "keep-me" || env["HATO_HOME"] != "/tmp/hato-home" || env["NODE_ENV"] != "production" {
		t.Fatalf("expected safe/explicit vars preserved, got %#v", env)
	}
}

func TestSupervisorBackoffMaxClampsToMin(t *testing.T) {
	sup := New(Options{
		BackoffMin: 45 * time.Second,
		BackoffMax: 5 * time.Second,
	})
	if sup.opts.BackoffMax != 45*time.Second {
		t.Fatalf("expected BackoffMax=45s, got %v", sup.opts.BackoffMax)
	}
}

func TestSupervisorCapturesCrashTailAndOversizedStdout(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "emit.sh")
	body := `#!/bin/sh
python3 -c 'import sys; sys.stdout.write("X"*(128*1024) + "\n"); sys.stdout.write("final-crash-line\n"); sys.stderr.write("stderr-tail-line\n"); sys.stdout.flush(); sys.stderr.flush()'
exit 7
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}

	sup := New(Options{
		MaxLogLines: 20,
		StopTimeout: 2 * time.Second,
	})
	exitedCh, err := sup.StartSpec(release.LaunchSpec{
		ReleaseID: "test",
		Manifest:  release.Manifest{Version: "0.1.0"},
		Command:   script,
		WorkDir:   dir,
	})
	if err != nil {
		t.Fatalf("StartSpec: %v", err)
	}

	select {
	case ev := <-exitedCh:
		if ev.ExitCode != 7 {
			t.Fatalf("expected exit code 7, got %d (err=%v)", ev.ExitCode, ev.Err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for child exit (possible pipe deadlock)")
	}

	joined := strings.Join(sup.Logs().Tail(20), "\n")
	if !strings.Contains(joined, "...[truncated]") {
		t.Fatalf("expected truncated marker for oversized line in logs:\n%s", joined)
	}
	if !strings.Contains(joined, "final-crash-line") || !strings.Contains(joined, "stderr-tail-line") {
		t.Fatalf("expected complete stdout and stderr crash tail lines in logs:\n%s", joined)
	}
}

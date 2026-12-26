package supervisor

import (
	"bytes"
	"fmt"
	"io"
	"sync"
	"time"
)

const defaultMaxLineBytes = 64 * 1024

type logEntry struct {
	seq  uint64
	line string
}

// RingBuffer stores the most recent N lines of child process stdout/stderr
// while optionally mirroring them to a sink (e.g. os.Stdout for journald).
type RingBuffer struct {
	mu       sync.Mutex
	mirrorMu sync.Mutex
	cap      int
	entries  []logEntry
	nextSeq  uint64
	mirror   io.Writer
}

// NewRingBuffer creates a thread-safe log ring buffer with capacity maxLines.
func NewRingBuffer(maxLines int, mirror io.Writer) *RingBuffer {
	if maxLines <= 0 {
		maxLines = 500
	}
	return &RingBuffer{
		cap:     maxLines,
		entries: make([]logEntry, 0, maxLines),
		mirror:  mirror,
	}
}

// Append adds a single formatted log line to the ring buffer and mirrors it.
func (r *RingBuffer) Append(stream, line string) {
	ts := time.Now().UTC().Format("15:04:05.000Z")
	formatted := fmt.Sprintf("%s [%s] %s", ts, stream, line)

	r.mu.Lock()
	r.nextSeq++
	entry := logEntry{seq: r.nextSeq, line: formatted}
	if len(r.entries) < r.cap {
		r.entries = append(r.entries, entry)
	} else {
		copy(r.entries, r.entries[1:])
		r.entries[len(r.entries)-1] = entry
	}
	mirror := r.mirror
	r.mu.Unlock()

	if mirror != nil {
		r.mirrorMu.Lock()
		_, _ = io.WriteString(mirror, formatted+"\n")
		r.mirrorMu.Unlock()
	}
}

// CurrentSeq returns the latest sequence number for capturing a slice of subsequent logs.
func (r *RingBuffer) CurrentSeq() uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.nextSeq
}

// Tail returns up to n most recent lines.
func (r *RingBuffer) Tail(n int) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if n <= 0 || n > len(r.entries) {
		n = len(r.entries)
	}
	start := len(r.entries) - n
	out := make([]string, n)
	for i := 0; i < n; i++ {
		out[i] = r.entries[start+i].line
	}
	return out
}

// Since returns lines appended after afterSeq (capped to maxLines if > 0).
func (r *RingBuffer) Since(afterSeq uint64, maxLines int) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]string, 0)
	for _, e := range r.entries {
		if e.seq > afterSeq {
			out = append(out, e.line)
		}
	}
	if maxLines > 0 && len(out) > maxLines {
		out = out[len(out)-maxLines:]
	}
	return out
}

// StreamLineWriter implements io.Writer that splits output into lines for RingBuffer,
// capping individual line length while always draining all input bytes so child processes
// can never block on a full stdout/stderr pipe.
type StreamLineWriter struct {
	rb        *RingBuffer
	stream    string
	maxBytes  int
	mu        sync.Mutex
	buf       []byte
	truncated bool
}

// LineWriter returns a draining line-buffered writer bound to stream.
func (r *RingBuffer) LineWriter(stream string, maxLineBytes int) *StreamLineWriter {
	if maxLineBytes <= 0 {
		maxLineBytes = defaultMaxLineBytes
	}
	return &StreamLineWriter{
		rb:       r,
		stream:   stream,
		maxBytes: maxLineBytes,
	}
}

// Write consumes all bytes in p, emitting complete lines immediately and always returning len(p), nil.
func (w *StreamLineWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()

	total := len(p)
	for len(p) > 0 {
		idx := bytes.IndexByte(p, '\n')
		if idx < 0 {
			w.appendChunkLocked(p)
			break
		}
		w.appendChunkLocked(p[:idx])
		w.emitLocked()
		p = p[idx+1:]
	}
	return total, nil
}

// Flush emits any buffered partial line (if non-empty).
func (w *StreamLineWriter) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.buf) > 0 || w.truncated {
		w.emitLocked()
	}
}

func (w *StreamLineWriter) appendChunkLocked(chunk []byte) {
	if w.truncated || len(chunk) == 0 {
		return
	}
	rem := w.maxBytes - len(w.buf)
	if rem <= 0 {
		w.truncated = true
		return
	}
	if len(chunk) <= rem {
		w.buf = append(w.buf, chunk...)
		return
	}
	w.buf = append(w.buf, chunk[:rem]...)
	w.truncated = true
}

func (w *StreamLineWriter) emitLocked() {
	line := w.buf
	if len(line) > 0 && line[len(line)-1] == '\r' {
		line = line[:len(line)-1]
	}
	text := string(line)
	if w.truncated {
		text += " ...[truncated]"
	}
	w.buf = w.buf[:0]
	w.truncated = false
	w.rb.Append(w.stream, text)
}

// PumpStream reads lines from rc and appends them to the ring buffer until EOF.
func (r *RingBuffer) PumpStream(stream string, rc io.Reader) {
	w := r.LineWriter(stream, defaultMaxLineBytes)
	_, _ = io.Copy(w, rc)
	w.Flush()
}

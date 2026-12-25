package supervisor

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/0x33a/Hato/hatod/internal/release"
)

// HealthResponse mirrors Hato's GET /api/health (or /health) JSON payload.
type HealthResponse struct {
	OK            bool   `json:"ok"`
	Version       string `json:"version"`
	SchemaVersion int    `json:"schemaVersion,omitempty"`
	SchemaVerAlt  int    `json:"schema_version,omitempty"`
	UptimeSec     int64  `json:"uptimeSec,omitempty"`
}

// EffectiveSchemaVersion returns whichever schema version field was populated.
func (h HealthResponse) EffectiveSchemaVersion() int {
	if h.SchemaVersion != 0 {
		return h.SchemaVersion
	}
	return h.SchemaVerAlt
}

// HealthProber checks Hato's local HTTP health endpoint.
type HealthProber struct {
	URL        string
	HTTPClient *http.Client
}

// NewHealthProber builds a prober with tight per-request timeouts.
func NewHealthProber(url string) *HealthProber {
	return &HealthProber{
		URL: url,
		HTTPClient: &http.Client{
			Timeout: 3 * time.Second,
		},
	}
}

// Probe performs a single health check request against Hato.
func (p *HealthProber) Probe(ctx context.Context) (HealthResponse, error) {
	if strings.TrimSpace(p.URL) == "" {
		return HealthResponse{}, fmt.Errorf("health_url is empty")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.URL, nil)
	if err != nil {
		return HealthResponse{}, err
	}
	resp, err := p.HTTPClient.Do(req)
	if err != nil {
		return HealthResponse{}, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return HealthResponse{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return HealthResponse{}, fmt.Errorf("health endpoint returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var hr HealthResponse
	if err := json.Unmarshal(body, &hr); err != nil {
		return HealthResponse{}, fmt.Errorf("decode health json: %w", err)
	}
	if !hr.OK {
		return hr, fmt.Errorf("health endpoint reported ok=false")
	}
	return hr, nil
}

// ObserveCandidate verifies that a newly started Hato process:
//  1. Does not exit prematurely (immediately fails if exitedCh closes).
//  2. Becomes healthy on /api/health within healthTimeout and reports expectedVersion (if set).
//  3. Remains alive and healthy throughout stabilityWindow (soak check).
func (p *HealthProber) ObserveCandidate(
	ctx context.Context,
	expectedVersion string,
	healthTimeout time.Duration,
	pollInterval time.Duration,
	stabilityWindow time.Duration,
	exitedCh <-chan ExitEvent,
) (HealthResponse, error) {
	if pollInterval <= 0 {
		pollInterval = 500 * time.Millisecond
	}
	if healthTimeout <= 0 {
		healthTimeout = 25 * time.Second
	}

	normExpected := release.NormalizeVersion(expectedVersion)
	checkVersion := normExpected != "" && !strings.EqualFold(normExpected, "nightly")

	deadline := time.Now().Add(healthTimeout)
	var lastErr error
	var lastHealth HealthResponse
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	// Phase 1: wait for initial healthy response with matching version.
	ready := false
	for !ready {
		select {
		case <-ctx.Done():
			return lastHealth, fmt.Errorf("health observation cancelled: %w", ctx.Err())
		case ev, ok := <-exitedCh:
			if !ok {
				return lastHealth, fmt.Errorf("candidate process exited unexpectedly during startup")
			}
			return lastHealth, fmt.Errorf("candidate process crashed during startup (exit_code=%d, err=%v)", ev.ExitCode, ev.Err)
		default:
		}

		hr, err := p.Probe(ctx)
		if err == nil {
			actualVer := release.NormalizeVersion(hr.Version)
			if checkVersion && actualVer != normExpected {
				lastErr = fmt.Errorf("health version mismatch: expected %q, got %q", normExpected, actualVer)
			} else {
				lastHealth = hr
				ready = true
				break
			}
		} else {
			lastErr = err
		}

		if time.Now().After(deadline) {
			return lastHealth, fmt.Errorf("health check timed out after %s (last error: %v)", healthTimeout, lastErr)
		}

		select {
		case <-ctx.Done():
			return lastHealth, fmt.Errorf("health observation cancelled: %w", ctx.Err())
		case ev, ok := <-exitedCh:
			if !ok {
				return lastHealth, fmt.Errorf("candidate process exited unexpectedly during startup")
			}
			return lastHealth, fmt.Errorf("candidate process crashed during startup (exit_code=%d, err=%v)", ev.ExitCode, ev.Err)
		case <-ticker.C:
		}
	}

	// Phase 2: stability soak window to catch delayed post-boot crashes.
	if stabilityWindow <= 0 {
		return lastHealth, nil
	}
	soakEnd := time.Now().Add(stabilityWindow)
	for time.Now().Before(soakEnd) {
		remaining := time.Until(soakEnd)
		wait := pollInterval
		if remaining < wait {
			wait = remaining
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return lastHealth, fmt.Errorf("stability soak cancelled: %w", ctx.Err())
		case ev, ok := <-exitedCh:
			timer.Stop()
			if !ok {
				return lastHealth, fmt.Errorf("candidate process exited during stability window")
			}
			return lastHealth, fmt.Errorf("candidate process crashed during stability window (exit_code=%d, err=%v)", ev.ExitCode, ev.Err)
		case <-timer.C:
		}

		hr, err := p.Probe(ctx)
		if err != nil {
			return lastHealth, fmt.Errorf("health probe failed during stability window: %w", err)
		}
		actualVer := release.NormalizeVersion(hr.Version)
		if checkVersion && actualVer != normExpected {
			return lastHealth, fmt.Errorf("version changed unexpectedly during stability window: expected %q, got %q", normExpected, actualVer)
		}
		lastHealth = hr
	}
	return lastHealth, nil
}

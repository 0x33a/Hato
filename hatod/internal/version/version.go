package version

import "fmt"

// Build-time variables overridden via -ldflags.
var (
	Version   = "0.1.0"
	Commit    = "dev"
	BuildTime = "unknown"
)

// String returns a human-readable build identifier.
func String() string {
	return fmt.Sprintf("hatod %s (commit=%s, built=%s)", Version, Commit, BuildTime)
}

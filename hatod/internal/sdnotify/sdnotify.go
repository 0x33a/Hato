package sdnotify

import (
	"net"
	"os"
)

// Notify sends a state notification string (e.g. "READY=1", "STATUS=...", "STOPPING=1")
// to systemd if NOTIFY_SOCKET is set in the environment.
// It is a no-op when not running under systemd Type=notify.
func Notify(state string) error {
	sockPath := os.Getenv("NOTIFY_SOCKET")
	if sockPath == "" {
		return nil
	}
	conn, err := net.DialUnix("unixgram", nil, &net.UnixAddr{
		Name: sockPath,
		Net:  "unixgram",
	})
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	_, err = conn.Write([]byte(state))
	return err
}

// Ready notifies systemd that daemon initialization is complete.
func Ready(status string) {
	msg := "READY=1"
	if status != "" {
		msg += "\nSTATUS=" + status
	}
	_ = Notify(msg)
}

// Status updates the systemd status line.
func Status(status string) {
	if status == "" {
		return
	}
	_ = Notify("STATUS=" + status)
}

// Stopping notifies systemd that graceful shutdown has begun.
func Stopping(status string) {
	msg := "STOPPING=1"
	if status != "" {
		msg += "\nSTATUS=" + status
	}
	_ = Notify(msg)
}

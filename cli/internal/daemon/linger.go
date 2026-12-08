package daemon

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// LingerEnableCmd is what a user runs to keep their systemd --user services
// running after logout and starting at boot.
const LingerEnableCmd = "loginctl enable-linger $USER"

// lingerDir is where logind records which users linger; overridable in tests.
var lingerDir = "/var/lib/systemd/linger"

// LingerStatus reports whether systemd keeps this user's services running without
// a login session. known is false off Linux or when the user can't be resolved.
func LingerStatus() (enabled, known bool) {
	if runtime.GOOS != "linux" {
		return false, false
	}
	name := currentUsername()
	if name == "" {
		return false, false
	}
	_, err := os.Stat(filepath.Join(lingerDir, name))
	switch {
	case err == nil:
		return true, true
	case os.IsNotExist(err):
		return false, true
	default:
		// Unreadable (permissions, SELinux): don't claim it's off.
		return false, false
	}
}

// EnableLinger runs 'loginctl enable-linger' for the current user without ever
// prompting for a password: if polkit wants admin auth it fails and the caller
// prints the command instead.
func EnableLinger() error {
	if runtime.GOOS != "linux" {
		return fmt.Errorf("lingering is a systemd feature (got %s)", runtime.GOOS)
	}
	name := currentUsername()
	if name == "" {
		return fmt.Errorf("could not resolve current user")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "loginctl", "--no-ask-password", "enable-linger", name).CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			msg = err.Error()
		}
		return fmt.Errorf("loginctl enable-linger: %s", msg)
	}
	return nil
}

func currentUsername() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	return os.Getenv("USER")
}

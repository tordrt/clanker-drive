//go:build unix

package daemon

import (
	"os"
	"os/signal"
	"syscall"
)

func notifyReloadSignals() (<-chan os.Signal, func()) {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGHUP)
	return ch, func() {
		signal.Stop(ch)
	}
}

// ReloadIfRunning signals a running daemon process via SIGHUP to reload config.json,
// falling back to restarting the installed OS service if no live PID is found.
func ReloadIfRunning(stateDir string) error {
	if st, ok := ReadStatus(stateDir); ok && st.PID > 0 && st.State != "stopped" && IsPIDAlive(st.PID) {
		if proc, err := os.FindProcess(st.PID); err == nil {
			if err := proc.Signal(syscall.SIGHUP); err == nil {
				return nil
			}
		}
	}
	if ServiceInstalled() {
		return RestartIfInstalled(stateDir)
	}
	return nil
}

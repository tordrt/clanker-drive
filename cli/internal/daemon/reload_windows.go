//go:build windows

package daemon

import "os"

func notifyReloadSignals() (<-chan os.Signal, func()) {
	return nil, func() {}
}

// ReloadIfRunning restarts the installed daemon service on Windows (which lacks SIGHUP).
func ReloadIfRunning(stateDir string) error {
	if ServiceInstalled() {
		return RestartIfInstalled(stateDir)
	}
	return nil
}

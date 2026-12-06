//go:build windows

package daemon

import "log/slog"

// bumpNofileLimit is a no-op on Windows (fsnotify uses ReadDirectoryChangesW, not kqueue).
func bumpNofileLimit(_ *slog.Logger) {}

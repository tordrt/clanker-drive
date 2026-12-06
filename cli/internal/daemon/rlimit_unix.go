//go:build unix

package daemon

import (
	"log/slog"
	"syscall"
)

// bumpNofileLimit raises RLIMIT_NOFILE toward 65536 (clamped to the hard limit)
// so macOS kqueue (which opens 1 FD per file and dir) never crashes at 256 files.
func bumpNofileLimit(logger *slog.Logger) {
	var rlim syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &rlim); err != nil {
		return
	}
	const desired uint64 = 65536
	target := desired
	if rlim.Max < target {
		target = rlim.Max
	}
	if rlim.Cur >= target {
		return
	}
	rlim.Cur = target
	if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &rlim); err != nil && logger != nil {
		logger.Debug("failed to raise RLIMIT_NOFILE", "target", target, "err", err)
	}
}

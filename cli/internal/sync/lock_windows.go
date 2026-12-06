//go:build windows

package sync

import (
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

type FileLock struct {
	file *os.File
}

// AcquireLock takes an exclusive LockFileEx lock on <stateDir>\sync.lock.
func AcquireLock(stateDir string, nonBlocking bool) (*FileLock, error) {
	return AcquireNamedLock(stateDir, "sync.lock", nonBlocking)
}

// AcquireNamedLock takes an exclusive LockFileEx lock on <stateDir>\<name>.
func AcquireNamedLock(stateDir, name string, nonBlocking bool) (*FileLock, error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(stateDir, name)
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	var flags uint32 = windows.LOCKFILE_EXCLUSIVE_LOCK
	if nonBlocking {
		flags |= windows.LOCKFILE_FAIL_IMMEDIATELY
	}
	var ol windows.Overlapped
	if err := windows.LockFileEx(windows.Handle(f.Fd()), flags, 0, 1, 0, &ol); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("acquire lock %s: %w", lockPath, err)
	}
	return &FileLock{file: f}, nil
}

func (l *FileLock) Close() error {
	if l == nil || l.file == nil {
		return nil
	}
	var ol windows.Overlapped
	_ = windows.UnlockFileEx(windows.Handle(l.file.Fd()), 0, 1, 0, &ol)
	err := l.file.Close()
	l.file = nil
	return err
}

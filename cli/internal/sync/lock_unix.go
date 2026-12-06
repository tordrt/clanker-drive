//go:build unix

package sync

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

type FileLock struct {
	file *os.File
}

// AcquireLock takes an exclusive advisory flock on <stateDir>/sync.lock.
func AcquireLock(stateDir string, nonBlocking bool) (*FileLock, error) {
	return AcquireNamedLock(stateDir, "sync.lock", nonBlocking)
}

// AcquireNamedLock takes an exclusive advisory flock on <stateDir>/<name>.
func AcquireNamedLock(stateDir, name string, nonBlocking bool) (*FileLock, error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(stateDir, name)
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	how := syscall.LOCK_EX
	if nonBlocking {
		how |= syscall.LOCK_NB
	}
	if err := syscall.Flock(int(f.Fd()), how); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("acquire lock %s: %w", lockPath, err)
	}
	return &FileLock{file: f}, nil
}

func (l *FileLock) Close() error {
	if l == nil || l.file == nil {
		return nil
	}
	_ = syscall.Flock(int(l.file.Fd()), syscall.LOCK_UN)
	err := l.file.Close()
	l.file = nil
	return err
}

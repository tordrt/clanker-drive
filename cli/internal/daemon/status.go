package daemon

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const MaxLogBytes = 5 * 1024 * 1024 // 5 MiB

type DriveStatus struct {
	ID           string            `json:"id,omitempty"`
	Slug         string            `json:"slug,omitempty"`
	Name         string            `json:"name,omitempty"`
	Role         string            `json:"role,omitempty"`
	Scope        string            `json:"scope,omitempty"` // rw | ro
	IsShared     bool              `json:"is_shared,omitempty"`
	State        string            `json:"state"` // starting | connected | reconnecting | auth_error | access_revoked | stopped
	URL          string            `json:"url"`
	Dir          string            `json:"dir"`
	LastSyncAt   string            `json:"last_sync_at,omitempty"`
	LastSeq      int64             `json:"last_seq"`
	Conflicts    []string          `json:"conflicts,omitempty"`
	SkippedFiles map[string]string `json:"skipped_files,omitempty"`
	LastError    string            `json:"last_error,omitempty"`
	UpdatedAt    string            `json:"updated_at"`
}

type Status struct {
	PID          int                    `json:"pid"`
	State        string                 `json:"state"` // starting | connected | reconnecting | auth_error | stopped
	URL          string                 `json:"url,omitempty"`
	Dir          string                 `json:"dir,omitempty"`
	LastSyncAt   string                 `json:"last_sync_at,omitempty"`
	LastSeq      int64                  `json:"last_seq"`
	Conflicts    []string               `json:"conflicts,omitempty"`
	SkippedFiles map[string]string      `json:"skipped_files,omitempty"`
	LastError    string                 `json:"last_error,omitempty"`
	Drives       map[string]DriveStatus `json:"drives,omitempty"`
	UpdatedAt    string                 `json:"updated_at"`
}

func StatusPath(stateDir string) string {
	return filepath.Join(stateDir, "status.json")
}

func LogPath(stateDir string) string {
	return filepath.Join(stateDir, "daemon.log")
}

func WriteStatus(stateDir string, st Status) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(stateDir, ".status-tmp-*")
	if err != nil {
		return
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return
	}
	if err := os.Rename(tmpName, StatusPath(stateDir)); err != nil {
		_ = os.Remove(tmpName)
	}
}

func ReadStatus(stateDir string) (Status, bool) {
	var st Status
	raw, err := os.ReadFile(StatusPath(stateDir))
	if err != nil {
		return st, false
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		return st, false
	}
	return st, true
}

// RotatingLogWriter writes to a single log file and rotates it to <path>.1 whenever
// it reaches maxBytes so long-running daemons never grow daemon.log without bound.
type RotatingLogWriter struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	file     *os.File
	size     int64
}

func OpenRotatingLog(path string, maxBytes int64) (*RotatingLogWriter, error) {
	if maxBytes <= 0 {
		maxBytes = MaxLogBytes
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	w := &RotatingLogWriter{path: path, maxBytes: maxBytes}
	if err := w.openLocked(); err != nil {
		return nil, err
	}
	return w, nil
}

func (w *RotatingLogWriter) openLocked() error {
	if info, err := os.Stat(w.path); err == nil && info.Size() >= w.maxBytes {
		_ = os.Remove(w.path + ".1")
		_ = os.Rename(w.path, w.path+".1")
	}
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	var sz int64
	if info, err := f.Stat(); err == nil {
		sz = info.Size()
	}
	w.file = f
	w.size = sz
	return nil
}

func (w *RotatingLogWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		if err := w.openLocked(); err != nil {
			return 0, err
		}
	}
	if w.size+int64(len(p)) >= w.maxBytes && w.size > 0 {
		_ = w.file.Close()
		w.file = nil
		_ = os.Remove(w.path + ".1")
		_ = os.Rename(w.path, w.path+".1")
		if err := w.openLocked(); err != nil {
			return 0, err
		}
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

func (w *RotatingLogWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		return nil
	}
	err := w.file.Close()
	w.file = nil
	return err
}

// ReadTailLines reads at most the last maxBytes of path and returns up to maxLines lines.
func ReadTailLines(path string, maxLines int, maxBytes int64) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	size := info.Size()
	if maxBytes <= 0 {
		maxBytes = 256 * 1024
	}
	start := int64(0)
	truncated := false
	if size > maxBytes {
		start = size - maxBytes
		truncated = true
	}
	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return "", err
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return "", err
	}
	text := strings.TrimRight(string(raw), "\r\n")
	if text == "" {
		return "", nil
	}
	lines := strings.Split(text, "\n")
	if truncated && len(lines) > 1 {
		lines = lines[1:] // drop partial leading line
	}
	if maxLines > 0 && len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	return strings.Join(lines, "\n"), nil
}

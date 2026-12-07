package sync

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

type ManifestEntry struct {
	Seq     int64  `json:"seq"`
	Hash    string `json:"hash"`
	Size    int64  `json:"size,omitempty"`
	ModTime int64  `json:"mtime,omitempty"`
}

// ConflictMeta stores exact provenance for a conflict file created by this device,
// preserving the true canonical path even for dotfiles or length-truncated names.
type ConflictMeta struct {
	CanonicalPath string `json:"canonical_path"`
	Device        string `json:"device"`
	CreatedAt     string `json:"created_at"`
	LocalHash     string `json:"local_hash"`
	RemoteHash    string `json:"remote_hash,omitempty"`
	RemoteSeq     int64  `json:"remote_seq,omitempty"`
	BaseSeq       int64  `json:"base_seq,omitempty"`
	Reason        string `json:"reason,omitempty"` // "pull-dirty" | "push-409" | "case-collision"
}

type Manifest struct {
	LastSeq          int64                    `json:"last_seq"`
	SavedAt          int64                    `json:"saved_at,omitempty"`
	MaxSyncFileBytes int64                    `json:"max_sync_file_bytes,omitempty"`
	Files            map[string]ManifestEntry `json:"files"`
	Conflicts        map[string]ConflictMeta  `json:"conflicts,omitempty"`
}

func NewManifest() Manifest {
	return Manifest{
		LastSeq: 0,
		Files:   make(map[string]ManifestEntry),
	}
}

func ManifestPath(stateDir string) string {
	return filepath.Join(stateDir, "manifest.json")
}

func LoadManifest(stateDir string) (Manifest, error) {
	m := NewManifest()
	raw, err := os.ReadFile(ManifestPath(stateDir))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return m, nil
		}
		return m, err
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return NewManifest(), err
	}
	if m.Files == nil {
		m.Files = make(map[string]ManifestEntry)
	}
	return m, nil
}

func SaveManifest(stateDir string, m Manifest) error {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return err
	}
	if m.SavedAt == 0 {
		m.SavedAt = time.Now().UnixNano()
	}
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	dst := ManifestPath(stateDir)
	tmp, err := os.CreateTemp(stateDir, ".manifest-tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		return err
	}
	cleanup = false
	return nil
}

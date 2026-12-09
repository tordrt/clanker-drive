package sync

import (
	"errors"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"clanker-drive/internal/client"
)

// CompareResult groups every path of a local folder and a remote drive listing.
type CompareResult struct {
	Identical  []string `json:"identical"`
	LocalOnly  []string `json:"local_only"`
	RemoteOnly []string `json:"remote_only"`
	Differ     []string `json:"differ"`

	LocalFiles    int   `json:"local_files"`
	LocalBytes    int64 `json:"local_bytes"`
	RemoteFiles   int   `json:"remote_files"`
	RemoteBytes   int64 `json:"remote_bytes"`
	UploadBytes   int64 `json:"upload_bytes"`   // local-only + differ (local side)
	DownloadBytes int64 `json:"download_bytes"` // remote-only + differ (remote side)

	// LocalSizes holds the local size of every local-only or differing path (used for per-file limit checks).
	LocalSizes map[string]int64 `json:"-"`
}

// LocalEmpty reports whether no syncable local file was found.
func (r CompareResult) LocalEmpty() bool { return r.LocalFiles == 0 }

// RemoteEmpty reports whether the remote drive has no live files.
func (r CompareResult) RemoteEmpty() bool { return r.RemoteFiles == 0 }

// CompareOptions tunes CompareWithRemote.
type CompareOptions struct {
	// Exclude lists normalized relative paths treated as absent locally.
	Exclude map[string]bool
}

// CompareWithRemote walks dir (honouring .clankerignore, skipping symlinks and invalid names
// exactly like PushAll) and groups each path against the remote listing. Sizes are compared
// first; only same-path, same-size files are hashed, so large folders stay fast.
// A missing dir is treated as empty.
func CompareWithRemote(dir string, remote []client.FileMeta, opts CompareOptions) (CompareResult, error) {
	res := CompareResult{LocalSizes: make(map[string]int64)}

	remoteByPath := make(map[string]client.FileMeta, len(remote))
	for _, f := range remote {
		if f.Deleted {
			continue
		}
		remoteByPath[f.Path] = f
	}

	local := make(map[string]string) // normRel -> actual rel (slash form)
	localSize := make(map[string]int64)
	var root *os.Root
	var ignore *IgnoreMatcher

	if st, err := os.Stat(dir); err == nil && st.IsDir() {
		root, err = os.OpenRoot(dir)
		if err != nil {
			return res, err
		}
		defer root.Close()
		ignore = LoadIgnoreFileRoot(root)

		walkErr := filepath.WalkDir(dir, func(full string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil || full == dir {
				return nil
			}
			rel, err := filepath.Rel(dir, full)
			if err != nil {
				return nil
			}
			if ignore.Match(rel, d.IsDir()) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.Type()&os.ModeSymlink != 0 {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.IsDir() {
				if IsInvalidCrossOSSegment(d.Name()) {
					return filepath.SkipDir
				}
				return nil
			}
			if !d.Type().IsRegular() {
				return nil
			}
			normRel, err := NormalizeRelPath(rel)
			if err != nil || opts.Exclude[normRel] {
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return nil
			}
			local[normRel] = filepath.ToSlash(rel)
			localSize[normRel] = info.Size()
			return nil
		})
		if walkErr != nil {
			return res, walkErr
		}
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return res, err
	}

	for p, rf := range remoteByPath {
		if ignore != nil && ignore.Match(p, false) {
			delete(remoteByPath, p)
			continue
		}
		res.RemoteFiles++
		res.RemoteBytes += rf.Size
	}

	for p, actual := range local {
		size := localSize[p]
		res.LocalFiles++
		res.LocalBytes += size
		rf, onRemote := remoteByPath[p]
		switch {
		case !onRemote:
			res.LocalOnly = append(res.LocalOnly, p)
			res.UploadBytes += size
			res.LocalSizes[p] = size
		case rf.Size != size:
			res.Differ = append(res.Differ, p)
			res.UploadBytes += size
			res.DownloadBytes += rf.Size
			res.LocalSizes[p] = size
		default:
			st, err := readLocalStateWithLimits(root, p, actual, math.MaxInt64, 1)
			if err != nil || !st.exists || !st.isRegular || st.isSymlink {
				// Vanished or unreadable mid-walk: let the sync engine sort it out.
				res.Differ = append(res.Differ, p)
				res.UploadBytes += size
				res.DownloadBytes += rf.Size
				res.LocalSizes[p] = size
				continue
			}
			if strings.EqualFold(st.hash, rf.Hash) {
				res.Identical = append(res.Identical, p)
			} else {
				res.Differ = append(res.Differ, p)
				res.UploadBytes += size
				res.DownloadBytes += rf.Size
				res.LocalSizes[p] = size
			}
		}
	}
	for p, rf := range remoteByPath {
		if _, ok := local[p]; !ok {
			res.RemoteOnly = append(res.RemoteOnly, p)
			res.DownloadBytes += rf.Size
		}
	}

	sort.Strings(res.Identical)
	sort.Strings(res.LocalOnly)
	sort.Strings(res.RemoteOnly)
	sort.Strings(res.Differ)
	return res, nil
}

package sync

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"clanker-drive/internal/client"
	"golang.org/x/text/unicode/norm"
)

type Summary struct {
	Pulled    int               `json:"pulled"`
	Pushed    int               `json:"pushed"`
	Deleted   int               `json:"deleted"`
	Conflicts []string          `json:"conflicts,omitempty"`
	Skipped   map[string]string `json:"skipped,omitempty"`
	LastSeq   int64             `json:"last_seq"`
}

type Engine struct {
	Client   *client.Client
	SyncDir  string
	StateDir string
	Device   string
	Manifest Manifest
	Skipped  map[string]string
	Now      func() time.Time
}

func NewEngine(c *client.Client, syncDir, stateDir, device string) (*Engine, error) {
	if err := os.MkdirAll(syncDir, 0o755); err != nil {
		return nil, err
	}
	m, err := LoadManifest(stateDir)
	if err != nil {
		return nil, err
	}
	return &Engine{
		Client:   c,
		SyncDir:  syncDir,
		StateDir: stateDir,
		Device:   device,
		Manifest: m,
		Skipped:  make(map[string]string),
		Now:      time.Now,
	}, nil
}

func (e *Engine) LastSeq() int64 {
	return e.Manifest.LastSeq
}

func (e *Engine) now() time.Time {
	if e.Now != nil {
		return e.Now()
	}
	return time.Now()
}

func (e *Engine) openRoot() (*os.Root, error) {
	if err := os.MkdirAll(e.SyncDir, 0o755); err != nil {
		return nil, err
	}
	return os.OpenRoot(e.SyncDir)
}

// hasSymlinkComponent reports whether any segment in rel (including intermediate
// directories) is a symbolic link inside root.
func hasSymlinkComponent(root *os.Root, rel string) (bool, error) {
	parts := strings.Split(rel, "/")
	cur := ""
	for _, seg := range parts {
		if seg == "" || seg == "." {
			continue
		}
		if cur == "" {
			cur = seg
		} else {
			cur = cur + "/" + seg
		}
		info, err := root.Lstat(cur)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return false, nil
			}
			return false, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return true, nil
		}
	}
	return false, nil
}

// findActualCasePath walks directory entries inside root for normRel (UTF-8 NFC POSIX)
// so case-insensitive filesystems (macOS APFS, Windows NTFS) cannot hide case-only
// renames or collisions, and NFD filenames on macOS resolve to their exact on-disk path.
func findActualCasePath(root *os.Root, normRel string) (actualRel string, exactMatch bool, exists bool, isSymlink bool, err error) {
	parts := strings.Split(normRel, "/")
	curDir := "."
	actualParts := make([]string, 0, len(parts))
	exactMatch = true

	for i, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return "", false, false, false, nil
		}
		dirFile, openErr := root.Open(curDir)
		if openErr != nil {
			if errors.Is(openErr, os.ErrNotExist) {
				return "", false, false, false, nil
			}
			return "", false, false, false, openErr
		}
		entries, readErr := dirFile.ReadDir(-1)
		_ = dirFile.Close()
		if readErr != nil {
			return "", false, false, false, readErr
		}

		var exactEntry fs.DirEntry
		var foldEntry fs.DirEntry
		for _, ent := range entries {
			entNFC := norm.NFC.String(ent.Name())
			if entNFC == seg {
				exactEntry = ent
				break
			}
			if foldEntry == nil && strings.EqualFold(entNFC, seg) {
				foldEntry = ent
			}
		}

		matched := exactEntry
		if matched == nil {
			if foldEntry == nil {
				return "", false, false, false, nil
			}
			matched = foldEntry
			exactMatch = false
		}

		actualParts = append(actualParts, matched.Name())
		matchedPath := strings.Join(actualParts, "/")

		if matched.Type()&os.ModeSymlink != 0 {
			return matchedPath, exactMatch, true, true, nil
		}
		if i < len(parts)-1 {
			if !matched.IsDir() {
				return "", false, false, false, nil
			}
			curDir = matchedPath
		}
	}

	return strings.Join(actualParts, "/"), exactMatch, true, false, nil
}

func randomHex(nBytes int) (string, error) {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// writeAtomicRoot writes data to a .cd-tmp-* file in the same parent directory inside
// root and atomically renames it into place, refusing to traverse any symlink component.
func writeAtomicRoot(root *os.Root, normRel string, data []byte) error {
	if isSym, err := hasSymlinkComponent(root, normRel); err != nil {
		return err
	} else if isSym {
		return fmt.Errorf("refusing to write through symlink at %q", normRel)
	}

	dir := path.Dir(normRel)
	if dir != "." && dir != "" {
		if err := root.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}

	suffix, err := randomHex(8)
	if err != nil {
		return err
	}
	tmpName := ".cd-tmp-" + suffix
	tmpRel := tmpName
	if dir != "." && dir != "" {
		tmpRel = dir + "/" + tmpName
	}

	f, err := root.OpenFile(tmpRel, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = root.Remove(tmpRel)
		}
	}()

	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := root.Rename(tmpRel, normRel); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func pruneEmptyParentsRoot(root *os.Root, normRel string) {
	dir := path.Dir(normRel)
	for dir != "." && dir != "" && dir != "/" {
		if isSym, err := hasSymlinkComponent(root, dir); err != nil || isSym {
			break
		}
		f, err := root.Open(dir)
		if err != nil {
			break
		}
		entries, readErr := f.ReadDir(1)
		_ = f.Close()
		if readErr != nil || len(entries) > 0 {
			break
		}
		if err := root.Remove(dir); err != nil {
			break
		}
		dir = path.Dir(dir)
	}
}

type localFileState struct {
	exists    bool
	exactCase bool
	actualRel string
	isRegular bool
	isSymlink bool
	tooLarge  bool
	size      int64
	bytes     []byte
	hash      string
}

func readLocalStateRoot(root *os.Root, normRel string) (localFileState, error) {
	return readLocalStateKnown(root, normRel, "")
}

// readLocalStateKnown reads a file inside root, avoiding an O(N) ReadDir walk when
// knownActualRel was already discovered by WalkDir in the current PushAll pass.
func readLocalStateKnown(root *os.Root, normRel, knownActualRel string) (localFileState, error) {
	var actualRel string
	var exactCase, exists, isSym bool
	var err error
	if knownActualRel != "" {
		isSym, err = hasSymlinkComponent(root, knownActualRel)
		if err != nil {
			return localFileState{}, err
		}
		actualRel = knownActualRel
		exactCase = true
		exists = true
	} else {
		actualRel, exactCase, exists, isSym, err = findActualCasePath(root, normRel)
		if err != nil {
			return localFileState{}, err
		}
	}
	if !exists {
		return localFileState{exists: false}, nil
	}
	if isSym {
		return localFileState{exists: true, exactCase: exactCase, actualRel: actualRel, isSymlink: true}, nil
	}

	lstatInfo, err := root.Lstat(actualRel)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return localFileState{exists: false}, nil
		}
		return localFileState{}, err
	}
	if lstatInfo.Mode()&os.ModeSymlink != 0 {
		return localFileState{exists: true, exactCase: exactCase, actualRel: actualRel, isSymlink: true}, nil
	}
	if !lstatInfo.Mode().IsRegular() {
		return localFileState{exists: true, exactCase: exactCase, actualRel: actualRel, isRegular: false}, nil
	}
	if lstatInfo.Size() > MaxFileBytes {
		return localFileState{
			exists:    true,
			exactCase: exactCase,
			actualRel: actualRel,
			isRegular: true,
			tooLarge:  true,
			size:      lstatInfo.Size(),
		}, nil
	}

	f, err := root.Open(actualRel)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return localFileState{exists: false}, nil
		}
		return localFileState{}, err
	}
	defer f.Close()

	// Verify the opened handle still refers to the same regular file (no Lstat-to-Open symlink swap).
	fstatInfo, err := f.Stat()
	if err != nil {
		return localFileState{}, err
	}
	if !os.SameFile(lstatInfo, fstatInfo) || !fstatInfo.Mode().IsRegular() {
		return localFileState{exists: true, exactCase: exactCase, actualRel: actualRel, isSymlink: true}, nil
	}

	data, err := io.ReadAll(io.LimitReader(f, MaxFileBytes+1))
	if err != nil {
		return localFileState{}, err
	}
	if len(data) > MaxFileBytes {
		return localFileState{
			exists:    true,
			exactCase: exactCase,
			actualRel: actualRel,
			isRegular: true,
			tooLarge:  true,
			size:      int64(len(data)),
		}, nil
	}

	return localFileState{
		exists:    true,
		exactCase: exactCase,
		actualRel: actualRel,
		isRegular: true,
		size:      int64(len(data)),
		bytes:     data,
		hash:      SHA256Hex(data),
	}, nil
}

// SyncAll runs a full pull-then-push two-way sync pass. Caller must hold sync.lock
// or use SyncAllLocked.
func (e *Engine) SyncAll(ctx context.Context) (Summary, error) {
	var sum Summary
	createdConflicts, pullCount, delCount, err := e.PullRemote(ctx)
	if err != nil {
		return sum, err
	}
	sum.Pulled += pullCount
	sum.Deleted += delCount
	sum.Conflicts = append(sum.Conflicts, createdConflicts...)

	pushSum, err := e.PushAll(ctx)
	if err != nil {
		return sum, err
	}
	sum.Pushed += pushSum.Pushed
	sum.Deleted += pushSum.Deleted
	sum.Pulled += pushSum.Pulled
	sum.Conflicts = append(sum.Conflicts, pushSum.Conflicts...)
	sum.LastSeq = e.Manifest.LastSeq
	if len(e.Skipped) > 0 {
		sum.Skipped = make(map[string]string, len(e.Skipped))
		for k, v := range e.Skipped {
			sum.Skipped[k] = v
		}
	}
	return sum, nil
}

// SyncAllLocked acquires the advisory sync.lock, reloads manifest, runs SyncAll, and releases the lock.
func (e *Engine) SyncAllLocked(ctx context.Context) (Summary, error) {
	lock, err := AcquireLock(e.StateDir, false)
	if err != nil {
		return Summary{}, err
	}
	defer lock.Close()

	m, err := LoadManifest(e.StateDir)
	if err != nil {
		return Summary{}, err
	}
	e.Manifest = m
	return e.SyncAll(ctx)
}

// PullRemote fetches all remote changes with seq > LastSeq in byte-paginated chunks
// and reconciles them against local disk without blindly overwriting dirty files.
func (e *Engine) PullRemote(ctx context.Context) (createdConflicts []string, pulled int, deleted int, err error) {
	root, err := e.openRoot()
	if err != nil {
		return nil, 0, 0, err
	}
	defer root.Close()

	for {
		resp, err := e.Client.GetChanges(ctx, e.Manifest.LastSeq, 100, 4*1024*1024)
		if err != nil {
			return createdConflicts, pulled, deleted, err
		}

		for _, ch := range resp.Changes {
			cPath, didPull, didDel, err := e.applyRemoteChange(root, ch)
			if err != nil {
				return createdConflicts, pulled, deleted, err
			}
			if cPath != "" {
				createdConflicts = append(createdConflicts, cPath)
			}
			if didPull {
				pulled++
			}
			if didDel {
				deleted++
			}
			if ch.Seq > e.Manifest.LastSeq {
				e.Manifest.LastSeq = ch.Seq
			}
		}

		if !resp.HasMore {
			if resp.LatestSeq > e.Manifest.LastSeq {
				e.Manifest.LastSeq = resp.LatestSeq
			}
			if err := SaveManifest(e.StateDir, e.Manifest); err != nil {
				return createdConflicts, pulled, deleted, err
			}
			break
		}

		if err := SaveManifest(e.StateDir, e.Manifest); err != nil {
			return createdConflicts, pulled, deleted, err
		}
	}
	return createdConflicts, pulled, deleted, nil
}

func (e *Engine) applyRemoteChange(root *os.Root, ch client.FileRecord) (conflictPath string, pulled bool, deleted bool, err error) {
	// Validate remote path before touching the local filesystem (blocks path traversal
	// and OS-unrepresentable names without stalling LastSeq).
	normPath, pathErr := NormalizeRelPath(ch.Path)
	if pathErr != nil {
		if ch.Deleted {
			delete(e.Manifest.Files, norm.NFC.String(ch.Path))
			delete(e.Skipped, ch.Path)
			return "", false, false, nil
		}
		e.Skipped[ch.Path] = "invalid-remote-path: " + pathErr.Error()
		return "", false, false, nil
	}

	if !ch.Deleted {
		actualHash := SHA256Hex([]byte(ch.Content))
		if ch.Hash != "" && actualHash != ch.Hash {
			return "", false, false, fmt.Errorf("server content hash mismatch for %q", normPath)
		}
		if ch.Hash == "" {
			ch.Hash = actualHash
		}
	}

	local, err := readLocalStateRoot(root, normPath)
	if err != nil {
		return "", false, false, err
	}

	entry, tracked := e.Manifest.Files[normPath]

	// Remote tombstone (delete)
	if ch.Deleted {
		if !local.exists || !local.exactCase {
			// Either already absent or disk has a differently-cased file — never delete it.
			delete(e.Manifest.Files, normPath)
			return "", false, false, nil
		}
		if local.isSymlink || !local.isRegular || local.tooLarge {
			delete(e.Manifest.Files, normPath)
			e.Skipped[normPath] = "non-regular-or-symlink"
			return "", false, false, nil
		}
		if tracked && local.hash == entry.Hash {
			// Local is clean: safe to remove.
			if err := root.Remove(local.actualRel); err != nil && !errors.Is(err, os.ErrNotExist) {
				return "", false, false, err
			}
			pruneEmptyParentsRoot(root, local.actualRel)
			delete(e.Manifest.Files, normPath)
			return "", false, true, nil
		}
		// Local file is dirty or untracked (local edit vs remote delete):
		// Preserve local file by untracking it so next push resurrects with base_seq=0.
		delete(e.Manifest.Files, normPath)
		return "", false, false, nil
	}

	// Remote live file
	if local.exists && (local.isSymlink || !local.isRegular) {
		e.Skipped[normPath] = "non-regular-or-symlink"
		return "", false, false, nil
	}
	if local.exists && local.tooLarge {
		e.Skipped[normPath] = fmt.Sprintf("too-large (%d bytes > %d)", local.size, MaxFileBytes)
		return "", false, false, nil
	}

	if local.exists && local.exactCase && local.hash == ch.Hash {
		// Already identical on disk with exact case.
		e.Manifest.Files[normPath] = ManifestEntry{Seq: ch.Seq, Hash: ch.Hash}
		return "", false, false, nil
	}

	// Same content on a case-insensitive filesystem with different on-disk case:
	// remove old-case file and any emptied old-case parent dirs before recreating
	// with canonical remote casing so APFS/NTFS updates directory casing too.
	if local.exists && !local.exactCase && local.hash == ch.Hash {
		if err := root.Remove(local.actualRel); err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", false, false, err
		}
		pruneEmptyParentsRoot(root, local.actualRel)
		if err := writeAtomicRoot(root, normPath, []byte(ch.Content)); err != nil {
			return "", false, false, err
		}
		e.Manifest.Files[normPath] = ManifestEntry{Seq: ch.Seq, Hash: ch.Hash}
		return "", true, false, nil
	}

	if !local.exists || (local.exactCase && tracked && local.hash == entry.Hash) {
		// Local is absent OR local is clean and matches manifest -> safe to apply remote.
		if err := writeAtomicRoot(root, normPath, []byte(ch.Content)); err != nil {
			return "", false, false, err
		}
		e.Manifest.Files[normPath] = ManifestEntry{Seq: ch.Seq, Hash: ch.Hash}
		return "", true, false, nil
	}

	// Local is dirty, untracked, or case-colliding AND differs from remote -> Conflict!
	cPath := ConflictPath(normPath, e.Device, e.now(), local.hash)
	if _, statErr := root.Lstat(cPath); statErr != nil {
		if !errors.Is(statErr, os.ErrNotExist) {
			return "", false, false, statErr
		}
		if err := writeAtomicRoot(root, cPath, local.bytes); err != nil {
			return "", false, false, err
		}
	}
	// On case-insensitive filesystems, remove old-cased file and emptied old-cased
	// parent dirs before writing normPath so the path adopts normPath's exact casing.
	if local.exists && !local.exactCase {
		if err := root.Remove(local.actualRel); err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", false, false, err
		}
		pruneEmptyParentsRoot(root, local.actualRel)
	}
	if err := writeAtomicRoot(root, normPath, []byte(ch.Content)); err != nil {
		return "", false, false, err
	}
	e.Manifest.Files[normPath] = ManifestEntry{Seq: ch.Seq, Hash: ch.Hash}
	return cPath, true, false, nil
}

// handleCaseOnlyRenames detects pairs where a manifest-tracked path disappeared at exact
// case while a new untracked disk path appeared with the same lowercase key, and uses
// POST /v1/move with base_seq optimistic locking so concurrent remote edits are never
// silently overwritten.
func (e *Engine) handleCaseOnlyRenames(
	ctx context.Context,
	root *os.Root,
	deletedPaths []string,
	presentPaths []string,
	sum *Summary,
) (remainingDeleted []string, err error) {
	if len(deletedPaths) == 0 || len(presentPaths) == 0 {
		return deletedPaths, nil
	}

	delByLower := make(map[string]string, len(deletedPaths))
	for _, dp := range deletedPaths {
		delByLower[strings.ToLower(dp)] = dp
	}

	handledOld := make(map[string]struct{})
	for _, np := range presentPaths {
		if _, alreadyTracked := e.Manifest.Files[np]; alreadyTracked {
			continue
		}
		lower := strings.ToLower(np)
		oldPath, ok := delByLower[lower]
		if !ok || oldPath == np {
			continue
		}
		oldEntry, tracked := e.Manifest.Files[oldPath]
		if !tracked {
			continue
		}
		resp, moveErr := e.Client.MoveFileWithBaseSeq(ctx, oldPath, np, &oldEntry.Seq)
		if moveErr != nil {
			var apiErr *client.APIError
			if errors.As(moveErr, &apiErr) && apiErr.Status == 409 {
				// Remote edited oldPath before our local case-only rename: pull remote
				// state first so we never silently overwrite the concurrent remote edit.
				conflicts, pulled, del, pullErr := e.PullRemote(ctx)
				if pullErr != nil {
					return nil, pullErr
				}
				sum.Conflicts = append(sum.Conflicts, conflicts...)
				sum.Pulled += pulled
				sum.Deleted += del
				for _, c := range conflicts {
					_ = e.pushOne(ctx, root, c, "", sum)
				}
				delete(delByLower, lower)
				handledOld[oldPath] = struct{}{}
			}
			continue
		}
		delete(delByLower, lower)
		delete(e.Manifest.Files, oldPath)
		delete(e.Skipped, oldPath)
		delete(e.Skipped, np)
		e.Manifest.Files[np] = ManifestEntry{Seq: resp.File.Seq, Hash: resp.File.Hash}
		if resp.File.Seq == e.Manifest.LastSeq+2 || resp.File.Seq == e.Manifest.LastSeq+1 {
			e.Manifest.LastSeq = resp.File.Seq
		}
		sum.Pushed++
		handledOld[oldPath] = struct{}{}
	}

	if len(handledOld) == 0 {
		return deletedPaths, nil
	}
	remainingDeleted = make([]string, 0, len(deletedPaths)-len(handledOld))
	for _, dp := range deletedPaths {
		if _, done := handledOld[dp]; !done {
			remainingDeleted = append(remainingDeleted, dp)
		}
	}
	return remainingDeleted, nil
}

// PushAll walks SyncDir and pushes all local creations, edits, renames, and deletions.
func (e *Engine) PushAll(ctx context.Context) (Summary, error) {
	var sum Summary
	root, err := e.openRoot()
	if err != nil {
		return sum, err
	}
	defer root.Close()

	seen := make(map[string]struct{})
	actualByNorm := make(map[string]string)
	var diskPaths []string

	err = filepath.WalkDir(e.SyncDir, func(full string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if full == e.SyncDir {
			return nil
		}
		name := d.Name()
		if IsIgnoredName(name) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(e.SyncDir, full)
		if err != nil {
			return nil
		}
		// Never follow symlinks.
		if d.Type()&os.ModeSymlink != 0 {
			normRel := norm.NFC.String(filepath.ToSlash(rel))
			e.Skipped[normRel] = "symlink"
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if IsInvalidCrossOSSegment(name) {
				normRel := norm.NFC.String(filepath.ToSlash(rel))
				e.Skipped[normRel] = "invalid-cross-os-name"
				return filepath.SkipDir
			}
			return nil
		}
		normRel, err := NormalizeRelPath(rel)
		if err != nil {
			rawRel := norm.NFC.String(filepath.ToSlash(rel))
			e.Skipped[rawRel] = "invalid-path: " + err.Error()
			return nil
		}
		seen[normRel] = struct{}{}
		actualByNorm[normRel] = filepath.ToSlash(rel)
		diskPaths = append(diskPaths, normRel)
		return nil
	})
	if err != nil {
		return sum, err
	}

	sort.Strings(diskPaths)

	// Detect local deletions (in manifest, absent at exact case on disk).
	var deletedPaths []string
	for p := range e.Manifest.Files {
		if _, ok := seen[p]; !ok {
			deletedPaths = append(deletedPaths, p)
		}
	}
	sort.Strings(deletedPaths)

	// Handle local case-only renames via POST /v1/move first.
	deletedPaths, err = e.handleCaseOnlyRenames(ctx, root, deletedPaths, diskPaths, &sum)
	if err != nil {
		return sum, err
	}

	// Process deletions BEFORE creates/updates so replacing a file with a directory
	// (or vice versa) never hits 409 path_conflict.
	for _, p := range deletedPaths {
		if err := e.deleteOne(ctx, p, &sum); err != nil {
			return sum, err
		}
	}

	for _, p := range diskPaths {
		if err := e.pushOne(ctx, root, p, actualByNorm[p], &sum); err != nil {
			return sum, err
		}
	}

	// Clean stale local Skipped entries for files no longer on disk, preserving
	// remote-origin invalid-remote-path entries until tombstoned remotely.
	for p, reason := range e.Skipped {
		if strings.HasPrefix(reason, "invalid-remote-path:") {
			continue
		}
		if _, _, exists, _, lErr := findActualCasePath(root, p); lErr == nil && !exists {
			delete(e.Skipped, p)
		}
	}

	if err := SaveManifest(e.StateDir, e.Manifest); err != nil {
		return sum, err
	}
	sum.LastSeq = e.Manifest.LastSeq
	return sum, nil
}

// PushPaths pushes a specific list of relative paths (used by debounced fsnotify events).
func (e *Engine) PushPaths(ctx context.Context, relPaths []string) (Summary, error) {
	var sum Summary
	root, err := e.openRoot()
	if err != nil {
		return sum, err
	}
	defer root.Close()

	uniq := make(map[string]struct{}, len(relPaths))
	var ordered []string
	for _, raw := range relPaths {
		p, err := NormalizeRelPath(raw)
		if err != nil {
			continue
		}
		if _, ok := uniq[p]; !ok {
			uniq[p] = struct{}{}
			ordered = append(ordered, p)
		}
	}
	sort.Strings(ordered)

	var deletedPaths []string
	var presentPaths []string
	presentLowers := make(map[string]struct{})

	for _, p := range ordered {
		actualRel, exactCase, exists, isSym, findErr := findActualCasePath(root, p)
		if findErr != nil {
			return sum, findErr
		}
		if !exists || !exactCase {
			if _, tracked := e.Manifest.Files[p]; tracked {
				deletedPaths = append(deletedPaths, p)
			} else {
				delete(e.Skipped, p)
			}
			continue
		}
		if isSym {
			e.Skipped[p] = "symlink"
			continue
		}
		info, statErr := root.Lstat(actualRel)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				if _, tracked := e.Manifest.Files[p]; tracked {
					deletedPaths = append(deletedPaths, p)
				}
				continue
			}
			return sum, statErr
		}
		if !info.Mode().IsRegular() {
			// If a tracked file was replaced by a directory on disk, delete the old file remotely
			// rather than passing a directory into handleCaseOnlyRenames.
			if info.IsDir() {
				if _, tracked := e.Manifest.Files[p]; tracked {
					deletedPaths = append(deletedPaths, p)
				}
			}
			continue
		}
		presentPaths = append(presentPaths, p)
		presentLowers[strings.ToLower(p)] = struct{}{}
	}

	// On case-insensitive filesystems, an fsnotify rename event may only fire for the new
	// case; check if any tracked manifest path sharing strings.ToLower disappeared at exact case.
	delSet := make(map[string]struct{}, len(deletedPaths))
	for _, dp := range deletedPaths {
		delSet[dp] = struct{}{}
	}
	for mp := range e.Manifest.Files {
		if _, ok := presentLowers[strings.ToLower(mp)]; !ok {
			continue
		}
		if _, already := delSet[mp]; already {
			continue
		}
		if _, exactCase, exists, _, findErr := findActualCasePath(root, mp); findErr == nil && (!exists || !exactCase) {
			deletedPaths = append(deletedPaths, mp)
			delSet[mp] = struct{}{}
		}
	}
	sort.Strings(deletedPaths)

	deletedPaths, err = e.handleCaseOnlyRenames(ctx, root, deletedPaths, presentPaths, &sum)
	if err != nil {
		return sum, err
	}

	// Process deletions BEFORE creates/updates.
	for _, p := range deletedPaths {
		if err := e.deleteOne(ctx, p, &sum); err != nil {
			return sum, err
		}
	}

	for _, p := range presentPaths {
		if err := e.pushOne(ctx, root, p, "", &sum); err != nil {
			return sum, err
		}
	}

	if err := SaveManifest(e.StateDir, e.Manifest); err != nil {
		return sum, err
	}
	sum.LastSeq = e.Manifest.LastSeq
	return sum, nil
}

func (e *Engine) deleteOne(ctx context.Context, normPath string, sum *Summary) error {
	delete(e.Skipped, normPath)
	entry, tracked := e.Manifest.Files[normPath]
	if !tracked {
		return nil
	}
	resp, err := e.Client.DeleteFile(ctx, normPath, &entry.Seq, false)
	if err != nil {
		var apiErr *client.APIError
		if errors.As(err, &apiErr) && apiErr.Status == 409 {
			// Remote changed after our last pull; pull to restore newer remote state.
			conflicts, pulled, del, pullErr := e.PullRemote(ctx)
			if pullErr != nil {
				return pullErr
			}
			sum.Conflicts = append(sum.Conflicts, conflicts...)
			sum.Pulled += pulled
			sum.Deleted += del
			if len(conflicts) > 0 {
				root, rErr := e.openRoot()
				if rErr == nil {
					defer root.Close()
					for _, c := range conflicts {
						_ = e.pushOne(ctx, root, c, "", sum)
					}
				}
			}
			return nil
		}
		return err
	}
	delete(e.Manifest.Files, normPath)
	if resp.Seq == e.Manifest.LastSeq+1 {
		e.Manifest.LastSeq = resp.Seq
	}
	if !resp.Unchanged {
		sum.Deleted++
	}
	return nil
}

func (e *Engine) pushOne(ctx context.Context, root *os.Root, normPath, knownActualRel string, sum *Summary) error {
	local, err := readLocalStateKnown(root, normPath, knownActualRel)
	if err != nil {
		return err
	}

	// Missing on disk at exact case -> local delete if tracked.
	if !local.exists || !local.exactCase {
		return e.deleteOne(ctx, normPath, sum)
	}

	// Ignore symlinks & non-regular files.
	if local.isSymlink {
		e.Skipped[normPath] = "symlink"
		return nil
	}
	if !local.isRegular {
		return nil
	}
	if local.tooLarge {
		e.Skipped[normPath] = fmt.Sprintf("too-large (%d bytes > %d)", local.size, MaxFileBytes)
		return nil
	}
	if !utf8.Valid(local.bytes) {
		e.Skipped[normPath] = "non-utf8"
		return nil
	}
	delete(e.Skipped, normPath)

	entry, tracked := e.Manifest.Files[normPath]
	if tracked && entry.Hash == local.hash {
		// Unchanged since manifest -> skip (prevents echo loops).
		return nil
	}

	baseSeq := int64(0)
	if tracked {
		baseSeq = entry.Seq
	}
	resp, err := e.Client.PutFile(ctx, normPath, string(local.bytes), &baseSeq, false)
	if err != nil {
		var apiErr *client.APIError
		if errors.As(err, &apiErr) && apiErr.Status == 409 {
			switch apiErr.Code {
			case "conflict":
				if apiErr.Current == nil || apiErr.Current.Deleted {
					// Remote deleted or reset while we edited locally -> resurrect with base_seq=0.
					delete(e.Manifest.Files, normPath)
					zero := int64(0)
					resp2, err2 := e.Client.PutFile(ctx, normPath, string(local.bytes), &zero, false)
					if err2 != nil {
						return err2
					}
					e.Manifest.Files[normPath] = ManifestEntry{Seq: resp2.Seq, Hash: resp2.Hash}
					if resp2.Seq == e.Manifest.LastSeq+1 {
						e.Manifest.LastSeq = resp2.Seq
					}
					sum.Pushed++
					return nil
				}
				// True edit-vs-edit conflict: verify remote hash, save local copy to .conflict file, apply remote.
				remoteHash := SHA256Hex([]byte(apiErr.Current.Content))
				if apiErr.Current.Hash != "" && remoteHash != apiErr.Current.Hash {
					return fmt.Errorf("server content hash mismatch on 409 for %q", normPath)
				}
				cPath := ConflictPath(normPath, e.Device, e.now(), local.hash)
				if _, statErr := root.Lstat(cPath); statErr != nil {
					if !errors.Is(statErr, os.ErrNotExist) {
						return statErr
					}
					if err := writeAtomicRoot(root, cPath, local.bytes); err != nil {
						return err
					}
				}
				if err := writeAtomicRoot(root, normPath, []byte(apiErr.Current.Content)); err != nil {
					return err
				}
				e.Manifest.Files[normPath] = ManifestEntry{Seq: apiErr.Current.Seq, Hash: remoteHash}
				sum.Conflicts = append(sum.Conflicts, cPath)
				sum.Pulled++
				// Push conflict file so all devices see it.
				return e.pushOne(ctx, root, cPath, "", sum)
			case "case_conflict", "path_conflict":
				e.Skipped[normPath] = apiErr.Code + ": " + apiErr.Message
				return nil
			}
		}
		return err
	}

	e.Manifest.Files[normPath] = ManifestEntry{Seq: resp.Seq, Hash: resp.Hash}
	if resp.Seq == e.Manifest.LastSeq+1 {
		e.Manifest.LastSeq = resp.Seq
	}
	if !resp.Unchanged {
		sum.Pushed++
	}
	return nil
}

// ListConflicts scans SyncDir for any existing *.conflict-* files.
func (e *Engine) ListConflicts() []string {
	var out []string
	_ = filepath.WalkDir(e.SyncDir, func(full string, d fs.DirEntry, err error) error {
		if err != nil || full == e.SyncDir {
			return nil
		}
		if IsIgnoredName(d.Name()) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() || d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		rel, err := filepath.Rel(e.SyncDir, full)
		if err != nil {
			return nil
		}
		normRel := norm.NFC.String(filepath.ToSlash(rel))
		if IsConflictPath(normRel) {
			out = append(out, normRel)
		}
		return nil
	})
	sort.Strings(out)
	return out
}

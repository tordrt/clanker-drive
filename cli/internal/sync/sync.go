package sync

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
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
	Merged    int               `json:"merged,omitempty"`
	Conflicts []string          `json:"conflicts,omitempty"`
	Skipped   map[string]string `json:"skipped,omitempty"`
	LastSeq   int64             `json:"last_seq"`
}

// PullResult describes the outcome of PullRemoteDetailed, including paths that
// were cleanly 3-way merged locally and need to be pushed back to the server.
type PullResult struct {
	Conflicts []string
	Merged    []string
	Pulled    int
	Deleted   int
}

type Engine struct {
	Client           *client.Client
	SyncDir          string
	StateDir         string
	Device           string
	ReadOnly         bool
	MaxSyncFileBytes int64 // 0 = unlimited (follow server max_file_bytes)
	Manifest         Manifest
	Skipped          map[string]string
	Now              func() time.Time

	// quotaFullAt is the smallest new-file size that hit 402 quota_exceeded during the current
	// push pass (0 = none). Larger new files are skipped without another doomed upload.
	quotaFullAt int64

	// AfterLock, when set, runs once sync.lock is held and can refuse the locked operation,
	// e.g. because the drive was switched while this process waited for the lock.
	AfterLock func() error
}

// Skip-reason prefixes for files the server refused for plan limits. They are retried on the
// next pass (space may have been freed or the plan upgraded).
const (
	SkipQuotaExceeded = "quota_exceeded"
	SkipFileTooLarge  = "file_too_large"
)

// IsStorageFullSkip reports whether a Skipped reason means the drive's storage quota is full.
func IsStorageFullSkip(reason string) bool {
	return strings.HasPrefix(reason, SkipQuotaExceeded)
}

// IsPlanFileLimitSkip reports whether a Skipped reason means the server rejected the file as too large.
func IsPlanFileLimitSkip(reason string) bool {
	return strings.HasPrefix(reason, SkipFileTooLarge)
}

// skipPlanLimit records a per-file plan-limit refusal in Skipped (retried next pass) and
// reports whether err was one. A quota refusal of an untracked file lowers quotaFullAt.
func (e *Engine) skipPlanLimit(normPath string, size int64, tracked bool, err error) bool {
	apiErr, ok := isPlanLimitError(err)
	if !ok {
		return false
	}
	e.Skipped[normPath] = apiErr.Code + ": " + apiErr.Message
	if apiErr.Code == SkipQuotaExceeded && !tracked && (e.quotaFullAt == 0 || size < e.quotaFullAt) {
		e.quotaFullAt = size
	}
	return true
}

// isPlanLimitError reports whether err is a per-file plan-limit refusal (402 quota_exceeded
// or 413 file_too_large) that should skip just this file instead of aborting the push pass.
func isPlanLimitError(err error) (*client.APIError, bool) {
	var apiErr *client.APIError
	if !errors.As(err, &apiErr) {
		return nil, false
	}
	if (apiErr.Status == 402 && apiErr.Code == SkipQuotaExceeded) || (apiErr.Status == 413 && apiErr.Code == SkipFileTooLarge) {
		return apiErr, true
	}
	return nil, false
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

func (e *Engine) saveManifest() error {
	return e.saveManifestWithCap(true)
}

func (e *Engine) saveManifestWithCap(updateCap bool) error {
	e.Manifest.SavedAt = e.now().UnixNano()
	if updateCap {
		e.Manifest.MaxSyncFileBytes = e.MaxSyncFileBytes
	}
	return SaveManifest(e.StateDir, e.Manifest)
}

func (e *Engine) serverCaps(ctx context.Context) client.ServerCapabilities {
	if e.Client == nil {
		return client.DefaultCapabilities()
	}
	caps, err := e.Client.Capabilities(ctx)
	if err != nil {
		return client.DefaultCapabilities()
	}
	return caps
}

func (e *Engine) effectiveMaxFileBytes(caps client.ServerCapabilities) int64 {
	limit := caps.MaxFileBytes
	if limit <= 0 {
		limit = MaxFileBytes
	}
	if e.MaxSyncFileBytes > 0 && e.MaxSyncFileBytes < limit {
		return e.MaxSyncFileBytes
	}
	return limit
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

// writeAtomicStreamRoot creates a .cd-tmp-* file in the same parent directory inside
// root, invokes writeFn to stream bytes into it, syncs, closes, and atomically renames
// it into place while refusing to traverse any symlink component.
func writeAtomicStreamRoot(root *os.Root, normRel string, writeFn func(w io.Writer) error) error {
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

	if err := writeFn(f); err != nil {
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

func isValidSHA256HexString(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

// writeAtomicResumableBlobRoot stages a large blob download directly inside the destination
// directory under a hard-ignored .cd-tmp-dl-<hash16>.part name so interrupted downloads can
// resume via HTTP Range and complete via an atomic same-filesystem os.Root.Rename.
func writeAtomicResumableBlobRoot(root *os.Root, normRel, hash string, fn func(f *os.File) error) error {
	if !isValidSHA256HexString(hash) {
		return fmt.Errorf("invalid blob sha256 hash %q", hash)
	}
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

	tag := strings.ToLower(hash)[:16]
	tmpName := ".cd-tmp-dl-" + tag + ".part"
	tmpRel := tmpName
	if dir != "." && dir != "" {
		tmpRel = dir + "/" + tmpName
	}

	// Refuse to follow an existing symlink or non-regular file at the staging path.
	if existingInfo, lErr := root.Lstat(tmpRel); lErr == nil {
		if existingInfo.Mode()&os.ModeSymlink != 0 || !existingInfo.Mode().IsRegular() {
			return fmt.Errorf("refusing to write resumable staging file through non-regular/symlink %q", tmpRel)
		}
	} else if !errors.Is(lErr, os.ErrNotExist) {
		return lErr
	}

	f, err := root.OpenFile(tmpRel, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	lstatInfo, lErr := root.Lstat(tmpRel)
	fstatInfo, fErr := f.Stat()
	if lErr != nil || fErr != nil || lstatInfo.Mode()&os.ModeSymlink != 0 || !fstatInfo.Mode().IsRegular() || !os.SameFile(lstatInfo, fstatInfo) {
		_ = f.Close()
		return fmt.Errorf("refusing to write resumable staging file through changed/symlink %q", tmpRel)
	}

	if err := fn(f); err != nil {
		_ = f.Close()
		var apiErr *client.APIError
		if errors.As(err, &apiErr) && (apiErr.Status == 404 || apiErr.Status == 410) {
			_ = root.Remove(tmpRel)
		}
		// Keep .part file intact on retriable errors so subsequent sync passes can resume via Range.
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
	return nil
}

// writeAtomicRoot writes data to a .cd-tmp-* file in the same parent directory inside
// root and atomically renames it into place, refusing to traverse any symlink component.
func writeAtomicRoot(root *os.Root, normRel string, data []byte) error {
	return writeAtomicStreamRoot(root, normRel, func(w io.Writer) error {
		_, err := w.Write(data)
		return err
	})
}

// copyFileAtomicRoot streams srcRel to dstRel inside root with O(1) RAM (32 KiB buffer).
func copyFileAtomicRoot(root *os.Root, srcRel, dstRel string) error {
	if isSym, err := hasSymlinkComponent(root, srcRel); err != nil {
		return err
	} else if isSym {
		return fmt.Errorf("refusing to read through symlink at %q", srcRel)
	}
	lstatInfo, err := root.Lstat(srcRel)
	if err != nil {
		return err
	}
	if !lstatInfo.Mode().IsRegular() {
		return fmt.Errorf("refusing to copy non-regular file at %q", srcRel)
	}
	src, err := root.Open(srcRel)
	if err != nil {
		return err
	}
	defer src.Close()
	fstatInfo, err := src.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(lstatInfo, fstatInfo) || !fstatInfo.Mode().IsRegular() {
		return fmt.Errorf("refusing to read through symlink or replaced file at %q", srcRel)
	}
	return writeAtomicStreamRoot(root, dstRel, func(w io.Writer) error {
		buf := make([]byte, 32*1024)
		_, err := io.CopyBuffer(w, src, buf)
		return err
	})
}

func (e *Engine) recordManifestEntry(root *os.Root, normRel string, seq int64, hash string) {
	entry := ManifestEntry{Seq: seq, Hash: hash}
	if root != nil {
		if info, err := root.Lstat(normRel); err == nil && info.Mode().IsRegular() {
			entry.Size = info.Size()
			entry.ModTime = info.ModTime().UnixNano()
		}
	}
	e.Manifest.Files[normRel] = entry
}

func (e *Engine) recordConflictMeta(conflictPath string, meta ConflictMeta) {
	if e.Manifest.Conflicts == nil {
		e.Manifest.Conflicts = make(map[string]ConflictMeta)
	}
	e.Manifest.Conflicts[conflictPath] = meta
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
		// ReadDir(n > 0) reports an empty directory as io.EOF, not as a nil error.
		entries, readErr := f.ReadDir(1)
		_ = f.Close()
		if (readErr != nil && !errors.Is(readErr, io.EOF)) || len(entries) > 0 {
			break
		}
		if err := root.Remove(dir); err != nil {
			break
		}
		dir = path.Dir(dir)
	}
}

type localFileState struct {
	exists      bool
	exactCase   bool
	actualRel   string
	isRegular   bool
	isSymlink   bool
	tooLarge    bool
	isUTF8      bool
	size        int64
	modTime     time.Time
	bytes       []byte // populated only when size <= InlineMaxBytes && isUTF8
	contentType string
	hash        string
}

func readLocalStateRoot(root *os.Root, normRel string) (localFileState, error) {
	return readLocalStateWithLimits(root, normRel, "", MaxFileBytes, InlineMaxBytes)
}

func readLocalStateKnown(root *os.Root, normRel, knownActualRel string) (localFileState, error) {
	return readLocalStateWithLimits(root, normRel, knownActualRel, MaxFileBytes, InlineMaxBytes)
}

// readLocalStateWithLimits streams a file inside root in 32 KiB chunks to compute its SHA-256
// and MIME type without buffering large/binary files in RAM. Only UTF-8 files <= inlineMaxBytes
// retain their bytes in memory.
func readLocalStateWithLimits(root *os.Root, normRel, knownActualRel string, maxFileBytes, inlineMaxBytes int64) (localFileState, error) {
	if maxFileBytes <= 0 {
		maxFileBytes = MaxFileBytes
	}
	if inlineMaxBytes <= 0 {
		inlineMaxBytes = InlineMaxBytes
	}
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
	if lstatInfo.Size() > maxFileBytes {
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

	hasher := sha256.New()
	chunk := make([]byte, 32*1024)
	var inlineBuf []byte
	keepInline := true
	sniff := make([]byte, 0, 512)
	var total int64

	for {
		n, readErr := f.Read(chunk)
		if n > 0 {
			part := chunk[:n]
			total += int64(n)
			if total > maxFileBytes {
				return localFileState{
					exists:    true,
					exactCase: exactCase,
					actualRel: actualRel,
					isRegular: true,
					tooLarge:  true,
					size:      total,
				}, nil
			}
			_, _ = hasher.Write(part)
			if len(sniff) < 512 {
				need := 512 - len(sniff)
				if need > len(part) {
					need = len(part)
				}
				sniff = append(sniff, part[:need]...)
			}
			if keepInline {
				if total <= inlineMaxBytes {
					inlineBuf = append(inlineBuf, part...)
				} else {
					inlineBuf = nil
					keepInline = false
				}
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return localFileState{}, readErr
		}
	}

	isUTF8 := false
	if keepInline {
		isUTF8 = utf8.Valid(inlineBuf)
		if !isUTF8 {
			inlineBuf = nil
		}
	}

	return localFileState{
		exists:      true,
		exactCase:   exactCase,
		actualRel:   actualRel,
		isRegular:   true,
		isUTF8:      isUTF8,
		size:        total,
		modTime:     fstatInfo.ModTime(),
		bytes:       inlineBuf,
		contentType: DetectContentType(normRel, sniff, isUTF8),
		hash:        hex.EncodeToString(hasher.Sum(nil)),
	}, nil
}

// SyncAll runs a full pull-then-push two-way sync pass. Caller must hold sync.lock
// or use SyncAllLocked.
func (e *Engine) SyncAll(ctx context.Context) (Summary, error) {
	var sum Summary
	pullRes, err := e.PullRemoteDetailed(ctx)
	if err != nil {
		return sum, err
	}
	sum.Pulled += pullRes.Pulled
	sum.Deleted += pullRes.Deleted
	sum.Merged += len(pullRes.Merged)
	sum.Conflicts = append(sum.Conflicts, pullRes.Conflicts...)

	if !e.ReadOnly {
		pushSum, err := e.PushAll(ctx)
		if err != nil {
			return sum, err
		}
		sum.Pushed += pushSum.Pushed
		sum.Deleted += pushSum.Deleted
		sum.Pulled += pushSum.Pulled
		sum.Merged += pushSum.Merged
		sum.Conflicts = append(sum.Conflicts, pushSum.Conflicts...)
	}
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
	if e.AfterLock != nil {
		if err := e.AfterLock(); err != nil {
			return Summary{}, err
		}
	}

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
	res, err := e.PullRemoteDetailed(ctx)
	return res.Conflicts, res.Pulled, res.Deleted, err
}

// PullRemoteDetailed is like PullRemote but also returns paths that were cleanly
// 3-way merged locally so callers (such as the daemon's wsWake handler) can push
// the merged result back to the server immediately.
func (e *Engine) PullRemoteDetailed(ctx context.Context) (PullResult, error) {
	var res PullResult
	root, err := e.openRoot()
	if err != nil {
		return res, err
	}
	defer root.Close()

	ignore := LoadIgnoreFileRoot(root)

	applyOne := func(ch client.FileRecord, advanceSeq bool) error {
		cPath, mergedPath, didPull, didDel, err := e.applyRemoteChange(ctx, root, ch, ignore)
		if err != nil {
			return err
		}
		if cPath != "" {
			res.Conflicts = append(res.Conflicts, cPath)
		}
		if mergedPath != "" {
			res.Merged = append(res.Merged, mergedPath)
		}
		if didPull {
			res.Pulled++
		}
		if didDel {
			res.Deleted++
		}
		if advanceSeq && ch.Seq > e.Manifest.LastSeq {
			e.Manifest.LastSeq = ch.Seq
		}
		return nil
	}

	// If the user raised (or removed) this device's max_sync_file_bytes cap since the last
	// sync, scan from seq 0 once so previously skipped large remote files are now pulled.
	sinceSeq := e.Manifest.LastSeq
	if sinceSeq > 0 && e.Manifest.MaxSyncFileBytes > 0 &&
		(e.MaxSyncFileBytes == 0 || e.MaxSyncFileBytes > e.Manifest.MaxSyncFileBytes) {
		sinceSeq = 0
	}

	for {
		resp, err := e.Client.GetChanges(ctx, sinceSeq, 100, 4*1024*1024)
		if err != nil {
			return res, err
		}

		// Apply `.clankerignore` changes first in the batch and reload rules so subsequent
		// changes in the same page (e.g. initial clone of a custom-configured drive) see them.
		// Do not advance LastSeq during Pass 1 so a transient error in Pass 2 never skips earlier seqs.
		appliedIdx := make(map[int]struct{})
		var maxPass1Seq int64
		for i, ch := range resp.Changes {
			if normPath, pathErr := NormalizeRelPath(ch.Path); pathErr == nil &&
				strings.EqualFold(normPath, IgnoreFileName) {
				if err := applyOne(ch, false); err != nil {
					return res, err
				}
				ignore = LoadIgnoreFileRoot(root)
				appliedIdx[i] = struct{}{}
				if ch.Seq > maxPass1Seq {
					maxPass1Seq = ch.Seq
				}
			}
		}

		for i, ch := range resp.Changes {
			if _, done := appliedIdx[i]; done {
				continue
			}
			if err := applyOne(ch, true); err != nil {
				return res, err
			}
		}
		if maxPass1Seq > e.Manifest.LastSeq {
			e.Manifest.LastSeq = maxPass1Seq
		}
		for _, ch := range resp.Changes {
			if ch.Seq > sinceSeq {
				sinceSeq = ch.Seq
			}
		}

		if !resp.HasMore {
			if resp.LatestSeq > e.Manifest.LastSeq {
				e.Manifest.LastSeq = resp.LatestSeq
			}
			if err := e.saveManifestWithCap(true); err != nil {
				return res, err
			}
			break
		}

		if err := e.saveManifestWithCap(false); err != nil {
			return res, err
		}
	}
	return res, nil
}

func (e *Engine) writeRemoteRecord(ctx context.Context, root *os.Root, normPath string, rec client.FileRecord) (string, error) {
	if !rec.IsR2() {
		actualHash := SHA256Hex([]byte(rec.Content))
		if rec.Hash != "" && actualHash != rec.Hash {
			return "", fmt.Errorf("server content hash mismatch for %q", normPath)
		}
		if err := writeAtomicRoot(root, normPath, []byte(rec.Content)); err != nil {
			return "", err
		}
		return actualHash, nil
	}
	if rec.Hash == "" {
		return "", fmt.Errorf("server returned R2 file %q without hash", normPath)
	}
	caps := e.serverCaps(ctx)
	maxDown := e.effectiveMaxFileBytes(caps)
	if rec.Size > 0 && rec.Size < maxDown {
		maxDown = rec.Size
	} else if rec.Size == 0 {
		maxDown = 1
	}
	usePresigned := caps.DirectUpload && rec.Size > caps.DirectUploadThresholdBytes
	if usePresigned {
		var actualHash string
		err := writeAtomicResumableBlobRoot(root, normPath, rec.Hash, func(f *os.File) error {
			written, gotHash, dlErr := e.Client.DownloadBlobResumable(ctx, rec.Hash, rec.Size, f, true, maxDown)
			if dlErr != nil {
				return dlErr
			}
			if !strings.EqualFold(gotHash, rec.Hash) {
				return fmt.Errorf("blob hash mismatch for %q: expected %s, got %s", normPath, rec.Hash, gotHash)
			}
			if rec.Size >= 0 && written != rec.Size {
				return fmt.Errorf("blob size mismatch for %q: expected %d, got %d", normPath, rec.Size, written)
			}
			actualHash = gotHash
			return nil
		})
		if err != nil {
			return "", err
		}
		return actualHash, nil
	}
	var actualHash string
	var written int64
	err := writeAtomicStreamRoot(root, normPath, func(w io.Writer) error {
		var dlErr error
		written, actualHash, dlErr = e.Client.DownloadBlob(ctx, rec.Hash, w, maxDown)
		if dlErr != nil {
			return dlErr
		}
		if !strings.EqualFold(actualHash, rec.Hash) {
			return fmt.Errorf("blob hash mismatch for %q: expected %s, got %s", normPath, rec.Hash, actualHash)
		}
		if rec.Size >= 0 && written != rec.Size {
			return fmt.Errorf("blob size mismatch for %q: expected %d, got %d", normPath, rec.Size, written)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	return actualHash, nil
}

const maxMergeRetries = 3

func isMergeFallbackDownloadErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, client.ErrStreamLimitExceeded) {
		return true
	}
	var apiErr *client.APIError
	if errors.As(err, &apiErr) {
		switch apiErr.Status {
		case 404, 410, 413, 503:
			return true
		}
	}
	return false
}

func (e *Engine) fetchAncestorBytes(ctx context.Context, normPath string, baseSeq int64, expectedHash string) (data []byte, available bool, err error) {
	if baseSeq <= 0 {
		return nil, false, nil
	}
	var buf bytes.Buffer
	_, hdrHash, actualHash, _, dlErr := e.Client.DownloadFileRaw(ctx, normPath, &baseSeq, &buf, MaxMergeBytes)
	if dlErr != nil {
		if isMergeFallbackDownloadErr(dlErr) {
			return nil, false, nil
		}
		return nil, false, dlErr
	}
	if expectedHash != "" && !strings.EqualFold(actualHash, expectedHash) {
		return nil, false, nil
	}
	if hdrHash != "" && !strings.EqualFold(actualHash, hdrHash) {
		return nil, false, nil
	}
	b := buf.Bytes()
	if !isMergeableText(b) {
		return nil, false, nil
	}
	return b, true, nil
}

func (e *Engine) fetchRemoteMergeBytes(ctx context.Context, normPath string, rec client.FileRecord) (data []byte, available bool, err error) {
	if rec.Deleted || rec.Size > MaxMergeBytes {
		return nil, false, nil
	}
	if !rec.IsR2() {
		b := []byte(rec.Content)
		if rec.Hash != "" && !strings.EqualFold(SHA256Hex(b), rec.Hash) {
			return nil, false, fmt.Errorf("server content hash mismatch for %q", normPath)
		}
		if !isMergeableText(b) {
			return nil, false, nil
		}
		return b, true, nil
	}
	if rec.Hash == "" {
		return nil, false, nil
	}
	var buf bytes.Buffer
	_, actualHash, dlErr := e.Client.DownloadBlob(ctx, rec.Hash, &buf, MaxMergeBytes)
	if dlErr != nil {
		if isMergeFallbackDownloadErr(dlErr) {
			return nil, false, nil
		}
		return nil, false, dlErr
	}
	if !strings.EqualFold(actualHash, rec.Hash) {
		return nil, false, fmt.Errorf("blob hash mismatch for %q: expected %s, got %s", normPath, rec.Hash, actualHash)
	}
	b := buf.Bytes()
	if !isMergeableText(b) {
		return nil, false, nil
	}
	return b, true, nil
}

func localStillMatchesHash(root *os.Root, normPath string, local localFileState) bool {
	cur, err := readLocalStateKnown(root, normPath, local.actualRel)
	return err == nil && cur.exists && cur.isRegular && !cur.isSymlink && cur.hash == local.hash
}

func (e *Engine) applyRemoteChange(ctx context.Context, root *os.Root, ch client.FileRecord, ignore *IgnoreMatcher) (conflictPath string, mergedPath string, pulled bool, deleted bool, err error) {
	// Validate remote path before touching the local filesystem (blocks path traversal
	// and OS-unrepresentable names without stalling LastSeq).
	normPath, pathErr := NormalizeRelPath(ch.Path)
	if pathErr != nil {
		if ch.Deleted {
			delete(e.Manifest.Files, norm.NFC.String(ch.Path))
			delete(e.Skipped, ch.Path)
			return "", "", false, false, nil
		}
		e.Skipped[ch.Path] = "invalid-remote-path: " + pathErr.Error()
		return "", "", false, false, nil
	}

	// Respect `.clankerignore` on pull so remote updates/deletes never overwrite, remove,
	// or leak locally ignored files via `.conflict-*` copies.
	if ignore != nil && ignore.Match(normPath, false) {
		if ch.Deleted {
			delete(e.Manifest.Files, normPath)
		}
		return "", "", false, false, nil
	}

	if !ch.Deleted && !ch.IsR2() {
		actualHash := SHA256Hex([]byte(ch.Content))
		if ch.Hash != "" && actualHash != ch.Hash {
			return "", "", false, false, fmt.Errorf("server content hash mismatch for %q", normPath)
		}
		if ch.Hash == "" {
			ch.Hash = actualHash
		}
	}

	caps := e.serverCaps(ctx)
	maxSyncBytes := e.effectiveMaxFileBytes(caps)

	// Remote tombstone (delete): clear any stale skipped marker.
	if ch.Deleted {
		delete(e.Skipped, normPath)
	} else if e.MaxSyncFileBytes > 0 && ch.Size > e.MaxSyncFileBytes {
		// Remote file exceeds this device's max_sync_file_bytes cap: keep any prior manifest
		// tracking intact so a stale local copy is neither repeatedly pushed (409 loop) nor
		// resurrected on remote delete, and skip auto-download.
		e.Skipped[normPath] = fmt.Sprintf("too-large-for-device-sync (%d bytes > %d)", ch.Size, e.MaxSyncFileBytes)
		return "", "", false, false, nil
	}

	local, err := readLocalStateWithLimits(root, normPath, "", maxSyncBytes, caps.InlineMaxBytes)
	if err != nil {
		return "", "", false, false, err
	}

	entry, tracked := e.Manifest.Files[normPath]

	// Remote tombstone (delete)
	if ch.Deleted {
		if !local.exists || !local.exactCase {
			// Either already absent or disk has a differently-cased file — never delete it.
			delete(e.Manifest.Files, normPath)
			delete(e.Manifest.Conflicts, normPath)
			return "", "", false, false, nil
		}
		if local.isSymlink || !local.isRegular || local.tooLarge {
			delete(e.Manifest.Files, normPath)
			delete(e.Manifest.Conflicts, normPath)
			e.Skipped[normPath] = "non-regular-or-symlink"
			return "", "", false, false, nil
		}
		if tracked && local.hash == entry.Hash {
			// Local is clean: safe to remove.
			if err := root.Remove(local.actualRel); err != nil && !errors.Is(err, os.ErrNotExist) {
				return "", "", false, false, err
			}
			pruneEmptyParentsRoot(root, local.actualRel)
			delete(e.Manifest.Files, normPath)
			delete(e.Manifest.Conflicts, normPath)
			return "", "", false, true, nil
		}
		// Local file is dirty or untracked (local edit vs remote delete):
		// Preserve local file by untracking it so next push resurrects with base_seq=0.
		delete(e.Manifest.Files, normPath)
		return "", "", false, false, nil
	}

	// Remote live file
	if local.exists && (local.isSymlink || !local.isRegular) {
		e.Skipped[normPath] = "non-regular-or-symlink"
		return "", "", false, false, nil
	}
	if local.exists && local.tooLarge {
		e.Skipped[normPath] = fmt.Sprintf("too-large (%d bytes > %d)", local.size, maxSyncBytes)
		return "", "", false, false, nil
	}
	delete(e.Skipped, normPath)

	if local.exists && local.exactCase && local.hash == ch.Hash {
		// Already identical on disk with exact case (0 bytes downloaded for R2!).
		e.recordManifestEntry(root, normPath, ch.Seq, ch.Hash)
		return "", "", false, false, nil
	}

	// Same content on a case-insensitive filesystem with different on-disk case:
	// copy to temp or rewrite with canonical casing without re-downloading R2 blobs.
	if local.exists && !local.exactCase && local.hash == ch.Hash {
		if ch.IsR2() {
			tmpSuffix, rErr := randomHex(8)
			if rErr != nil {
				return "", "", false, false, rErr
			}
			stageRel := ".cd-tmp-case-" + tmpSuffix
			if err := copyFileAtomicRoot(root, local.actualRel, stageRel); err != nil {
				return "", "", false, false, err
			}
			defer func() { _ = root.Remove(stageRel) }()
			if err := root.Remove(local.actualRel); err != nil && !errors.Is(err, os.ErrNotExist) {
				return "", "", false, false, err
			}
			pruneEmptyParentsRoot(root, local.actualRel)
			if err := copyFileAtomicRoot(root, stageRel, normPath); err != nil {
				return "", "", false, false, err
			}
		} else {
			if err := root.Remove(local.actualRel); err != nil && !errors.Is(err, os.ErrNotExist) {
				return "", "", false, false, err
			}
			pruneEmptyParentsRoot(root, local.actualRel)
			if err := writeAtomicRoot(root, normPath, []byte(ch.Content)); err != nil {
				return "", "", false, false, err
			}
		}
		e.recordManifestEntry(root, normPath, ch.Seq, ch.Hash)
		return "", "", true, false, nil
	}

	if !local.exists || (local.exactCase && tracked && local.hash == entry.Hash) {
		// Local is absent OR local is clean and matches manifest -> safe to apply remote.
		if _, err := e.writeRemoteRecord(ctx, root, normPath, ch); err != nil {
			return "", "", false, false, err
		}
		e.recordManifestEntry(root, normPath, ch.Seq, ch.Hash)
		return "", "", true, false, nil
	}

	// Attempt automatic strict non-overlapping 3-way merge when we have a common ancestor
	// (skipped on read-only drives since the merged result cannot be pushed back).
	if !e.ReadOnly && tracked && entry.Seq > 0 && local.exactCase && local.isUTF8 && local.size <= MaxMergeBytes &&
		ch.Size <= MaxMergeBytes && isMergeableText(local.bytes) {
		ancestor, okAnc, ancErr := e.fetchAncestorBytes(ctx, normPath, entry.Seq, entry.Hash)
		if ancErr != nil {
			return "", "", false, false, ancErr
		}
		if okAnc {
			remoteBytes, okRem, remErr := e.fetchRemoteMergeBytes(ctx, normPath, ch)
			if remErr != nil {
				return "", "", false, false, remErr
			}
			if okRem {
				if merged, okMerge := Merge3(ancestor, local.bytes, remoteBytes); okMerge {
					if localStillMatchesHash(root, normPath, local) {
						if err := writeAtomicRoot(root, normPath, merged); err != nil {
							return "", "", false, false, err
						}
						mergedHash := SHA256Hex(merged)
						if strings.EqualFold(mergedHash, ch.Hash) {
							e.recordManifestEntry(root, normPath, ch.Seq, ch.Hash)
							return "", "", true, false, nil
						}
						// Leave stat-cache empty so the subsequent PushAll/PushPaths uploads merged.
						e.Manifest.Files[normPath] = ManifestEntry{Seq: ch.Seq, Hash: ch.Hash}
						return "", normPath, true, false, nil
					}
				}
			}
		}
	}

	// Local is dirty, untracked, or case-colliding AND differs from remote -> Conflict!
	now := e.now()
	cPath := ConflictPath(normPath, e.Device, now, local.hash)
	if _, statErr := root.Lstat(cPath); statErr != nil {
		if !errors.Is(statErr, os.ErrNotExist) {
			return "", "", false, false, statErr
		}
		if err := copyFileAtomicRoot(root, local.actualRel, cPath); err != nil {
			return "", "", false, false, err
		}
	}
	// On case-insensitive filesystems, remove old-cased file and emptied old-cased
	// parent dirs before writing normPath so the path adopts normPath's exact casing.
	if local.exists && !local.exactCase {
		if err := root.Remove(local.actualRel); err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", "", false, false, err
		}
		pruneEmptyParentsRoot(root, local.actualRel)
	}
	if _, err := e.writeRemoteRecord(ctx, root, normPath, ch); err != nil {
		return "", "", false, false, err
	}
	e.recordManifestEntry(root, normPath, ch.Seq, ch.Hash)
	reason := "pull-dirty"
	if local.exists && !local.exactCase {
		reason = "case-collision"
	}
	baseSeq := int64(0)
	if tracked {
		baseSeq = entry.Seq
	}
	e.recordConflictMeta(cPath, ConflictMeta{
		CanonicalPath: normPath,
		Device:        e.Device,
		CreatedAt:     now.UTC().Format(time.RFC3339),
		LocalHash:     local.hash,
		RemoteHash:    ch.Hash,
		RemoteSeq:     ch.Seq,
		BaseSeq:       baseSeq,
		Reason:        reason,
	})
	return cPath, "", true, false, nil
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
				pullRes, pullErr := e.PullRemoteDetailed(ctx)
				if pullErr != nil {
					return nil, pullErr
				}
				sum.Conflicts = append(sum.Conflicts, pullRes.Conflicts...)
				sum.Pulled += pullRes.Pulled
				sum.Deleted += pullRes.Deleted
				sum.Merged += len(pullRes.Merged)
				for _, c := range pullRes.Conflicts {
					_ = e.pushOne(ctx, root, c, "", sum)
				}
				for _, mp := range pullRes.Merged {
					_ = e.pushOne(ctx, root, mp, "", sum)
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
		// Leave stat-cache (Size/ModTime) empty so the subsequent PushAll loop hashes np
		// and pushes any local edits made alongside the case-only rename.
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

type plannedMove struct {
	oldPath  string
	newPath  string
	oldEntry ManifestEntry
	newState localFileState
}

func commonSuffixSegmentsParts(pa, pb []string) int {
	i, j := len(pa)-1, len(pb)-1
	n := 0
	for i >= 0 && j >= 0 && pa[i] == pb[j] {
		n++
		i--
		j--
	}
	return n
}

const maxQuadraticMovePairs = 10_000

// planContentMoves pairs manifest-tracked deletedPaths with untracked presentPaths
// that have identical SHA-256 content so cross-directory moves and renames can use
// POST /v1/move instead of DELETE + PUT.
func (e *Engine) planContentMoves(
	root *os.Root,
	deletedPaths []string,
	presentPaths []string,
	actualByNorm map[string]string,
) (moves []plannedMove, unpairedDeleted []string, err error) {
	if len(deletedPaths) == 0 || len(presentPaths) == 0 {
		return nil, deletedPaths, nil
	}

	var newPaths []string
	for _, np := range presentPaths {
		if _, tracked := e.Manifest.Files[np]; !tracked {
			newPaths = append(newPaths, np)
		}
	}
	if len(newPaths) == 0 {
		return nil, deletedPaths, nil
	}

	delByHash := make(map[string][]string, len(deletedPaths))
	delSizes := make(map[int64]struct{}, len(deletedPaths))
	canFilterBySize := true
	for _, dp := range deletedPaths {
		entry, tracked := e.Manifest.Files[dp]
		if !tracked || entry.Hash == "" {
			continue
		}
		delByHash[entry.Hash] = append(delByHash[entry.Hash], dp)
		if entry.ModTime == 0 {
			canFilterBySize = false
		} else {
			delSizes[entry.Size] = struct{}{}
		}
	}
	if len(delByHash) == 0 {
		return nil, deletedPaths, nil
	}

	newByHash := make(map[string][]string)
	newStates := make(map[string]localFileState)
	for _, np := range newPaths {
		knownActual := ""
		if actualByNorm != nil {
			knownActual = actualByNorm[np]
		}
		// Skip streaming SHA-256 hashing when all deleted entries have known sizes
		// and this untracked file's size cannot match any deleted file.
		if canFilterBySize && knownActual != "" {
			if info, statErr := root.Lstat(knownActual); statErr == nil && info.Mode().IsRegular() {
				if _, ok := delSizes[info.Size()]; !ok {
					continue
				}
			}
		}
		st, readErr := readLocalStateKnown(root, np, knownActual)
		if readErr != nil {
			return nil, nil, readErr
		}
		if !st.exists || !st.exactCase || st.isSymlink || !st.isRegular || st.tooLarge || st.hash == "" {
			continue
		}
		if _, hasDel := delByHash[st.hash]; !hasDel {
			continue
		}
		newStates[np] = st
		newByHash[st.hash] = append(newByHash[st.hash], np)
	}
	if len(newByHash) == 0 {
		return nil, deletedPaths, nil
	}

	hashes := make([]string, 0, len(newByHash))
	for h := range newByHash {
		hashes = append(hashes, h)
	}
	sort.Strings(hashes)

	type candidatePair struct {
		oldPath      string
		newPath      string
		sameBase     int
		commonSuffix int
		sameDir      int
	}

	pairedDel := make(map[string]struct{})
	matchGroup := func(dels, news []string) {
		if len(dels) == 0 || len(news) == 0 {
			return
		}
		// Fast linear fallback when a hash has too many identical files for O(D*N) scoring.
		if len(dels)*len(news) > maxQuadraticMovePairs {
			usedDel := make(map[string]struct{}, len(dels))
			usedNew := make(map[string]struct{}, len(news))
			newsByBase := make(map[string][]string)
			for _, n := range news {
				b := path.Base(n)
				newsByBase[b] = append(newsByBase[b], n)
			}
			for _, d := range dels {
				b := path.Base(d)
				bucket := newsByBase[b]
				if len(bucket) == 0 {
					continue
				}
				n := bucket[0]
				newsByBase[b] = bucket[1:]
				usedDel[d] = struct{}{}
				usedNew[n] = struct{}{}
				pairedDel[d] = struct{}{}
				moves = append(moves, plannedMove{
					oldPath:  d,
					newPath:  n,
					oldEntry: e.Manifest.Files[d],
					newState: newStates[n],
				})
			}
			// Pair any remaining unmatched non-empty files deterministically in sorted order.
			if newStates[news[0]].size > 0 {
				var remDels, remNews []string
				for _, d := range dels {
					if _, ok := usedDel[d]; !ok {
						remDels = append(remDels, d)
					}
				}
				for _, n := range news {
					if _, ok := usedNew[n]; !ok {
						remNews = append(remNews, n)
					}
				}
				for i := 0; i < len(remDels) && i < len(remNews); i++ {
					d, n := remDels[i], remNews[i]
					pairedDel[d] = struct{}{}
					moves = append(moves, plannedMove{
						oldPath:  d,
						newPath:  n,
						oldEntry: e.Manifest.Files[d],
						newState: newStates[n],
					})
				}
			}
			return
		}

		delParts := make([][]string, len(dels))
		delBases := make([]string, len(dels))
		delDirs := make([]string, len(dels))
		for i, d := range dels {
			delParts[i] = strings.Split(d, "/")
			delBases[i] = delParts[i][len(delParts[i])-1]
			delDirs[i] = path.Dir(d)
		}
		newParts := make([][]string, len(news))
		newBases := make([]string, len(news))
		newDirs := make([]string, len(news))
		for j, n := range news {
			newParts[j] = strings.Split(n, "/")
			newBases[j] = newParts[j][len(newParts[j])-1]
			newDirs[j] = path.Dir(n)
		}

		candidates := make([]candidatePair, 0, len(dels)*len(news))
		for i, d := range dels {
			for j, n := range news {
				sameBase := 0
				if delBases[i] == newBases[j] {
					sameBase = 1
				}
				sameDir := 0
				if delDirs[i] == newDirs[j] {
					sameDir = 1
				}
				candidates = append(candidates, candidatePair{
					oldPath:      d,
					newPath:      n,
					sameBase:     sameBase,
					commonSuffix: commonSuffixSegmentsParts(delParts[i], newParts[j]),
					sameDir:      sameDir,
				})
			}
		}

		sort.Slice(candidates, func(i, j int) bool {
			a, b := candidates[i], candidates[j]
			if a.sameBase != b.sameBase {
				return a.sameBase > b.sameBase
			}
			if a.commonSuffix != b.commonSuffix {
				return a.commonSuffix > b.commonSuffix
			}
			if a.sameDir != b.sameDir {
				return a.sameDir > b.sameDir
			}
			if a.oldPath != b.oldPath {
				return a.oldPath < b.oldPath
			}
			return a.newPath < b.newPath
		})

		usedDel := make(map[string]struct{}, len(dels))
		usedNew := make(map[string]struct{}, len(news))
		for _, c := range candidates {
			if _, ok := usedDel[c.oldPath]; ok {
				continue
			}
			if _, ok := usedNew[c.newPath]; ok {
				continue
			}
			usedDel[c.oldPath] = struct{}{}
			usedNew[c.newPath] = struct{}{}
			pairedDel[c.oldPath] = struct{}{}
			moves = append(moves, plannedMove{
				oldPath:  c.oldPath,
				newPath:  c.newPath,
				oldEntry: e.Manifest.Files[c.oldPath],
				newState: newStates[c.newPath],
			})
		}
	}

	for _, h := range hashes {
		dels := delByHash[h]
		news := newByHash[h]
		if newStates[news[0]].size == 0 {
			// Partition 0-byte files by basename before pairing so unrelated empty files
			// (e.g. .gitkeep vs __init__.py) are never cross-matched or quadratically scored.
			delByBase := make(map[string][]string)
			for _, d := range dels {
				b := path.Base(d)
				delByBase[b] = append(delByBase[b], d)
			}
			newByBase := make(map[string][]string)
			for _, n := range news {
				b := path.Base(n)
				newByBase[b] = append(newByBase[b], n)
			}
			bases := make([]string, 0, len(newByBase))
			for b := range newByBase {
				if len(delByBase[b]) > 0 {
					bases = append(bases, b)
				}
			}
			sort.Strings(bases)
			for _, b := range bases {
				matchGroup(delByBase[b], newByBase[b])
			}
			continue
		}
		matchGroup(dels, news)
	}

	if len(moves) == 0 {
		return nil, deletedPaths, nil
	}

	// Execute deeper source paths first so moving a file out of a directory runs
	// before moving another file to occupy that directory's path.
	sort.Slice(moves, func(i, j int) bool {
		di := strings.Count(moves[i].oldPath, "/")
		dj := strings.Count(moves[j].oldPath, "/")
		if di != dj {
			return di > dj
		}
		if moves[i].oldPath != moves[j].oldPath {
			return moves[i].oldPath < moves[j].oldPath
		}
		return moves[i].newPath < moves[j].newPath
	})

	unpairedDeleted = make([]string, 0, len(deletedPaths)-len(pairedDel))
	for _, dp := range deletedPaths {
		if _, ok := pairedDel[dp]; !ok {
			unpairedDeleted = append(unpairedDeleted, dp)
		}
	}
	return moves, unpairedDeleted, nil
}

// executeContentMoves runs planned content-matched moves via POST /v1/move with
// base_seq optimistic locking and handles 404/409 conflicts safely without data loss.
func (e *Engine) executeContentMoves(
	ctx context.Context,
	root *os.Root,
	moves []plannedMove,
	sum *Summary,
) (map[string]struct{}, error) {
	if len(moves) == 0 {
		return nil, nil
	}

	movedNew := make(map[string]struct{}, len(moves))

	tryMove := func(m plannedMove, allowDefer bool) (deferred bool, err error) {
		oldEntry, tracked := e.Manifest.Files[m.oldPath]
		// If a mid-batch PullRemote already updated or removed oldPath (or reconciled
		// newPath), skip the planned move so we never tombstone a newer remote edit.
		if !tracked || oldEntry.Seq != m.oldEntry.Seq || oldEntry.Hash != m.oldEntry.Hash {
			return false, nil
		}
		if _, dstTracked := e.Manifest.Files[m.newPath]; dstTracked {
			return false, nil
		}
		resp, moveErr := e.Client.MoveFileWithBaseSeq(ctx, m.oldPath, m.newPath, &oldEntry.Seq)
		if moveErr == nil {
			delete(e.Manifest.Files, m.oldPath)
			delete(e.Skipped, m.oldPath)
			delete(e.Skipped, m.newPath)
			e.Manifest.Files[m.newPath] = ManifestEntry{
				Seq:     resp.File.Seq,
				Hash:    resp.File.Hash,
				Size:    m.newState.size,
				ModTime: m.newState.modTime.UnixNano(),
			}
			if resp.File.Seq == e.Manifest.LastSeq+2 || resp.File.Seq == e.Manifest.LastSeq+1 {
				e.Manifest.LastSeq = resp.File.Seq
			}
			sum.Pushed++
			movedNew[m.newPath] = struct{}{}
			return false, nil
		}

		var apiErr *client.APIError
		if !errors.As(moveErr, &apiErr) {
			return false, moveErr
		}

		if apiErr.Status == 404 {
			// Source was already deleted remotely: untrack oldPath and let pushOne upload newPath.
			delete(e.Manifest.Files, m.oldPath)
			delete(e.Skipped, m.oldPath)
			return false, nil
		}

		if apiErr.Status == 409 && apiErr.Code == "path_conflict" {
			if allowDefer {
				return true, nil
			}
			// Persistent prefix collision: fall back to deleteOne + pushOne.
			if err := e.deleteOne(ctx, m.oldPath, sum); err != nil {
				return false, err
			}
			return false, nil
		}

		if apiErr.Status == 409 && apiErr.Code == "conflict" {
			pullRes, pullErr := e.PullRemoteDetailed(ctx)
			if pullErr != nil {
				return false, pullErr
			}
			sum.Conflicts = append(sum.Conflicts, pullRes.Conflicts...)
			sum.Pulled += pullRes.Pulled
			sum.Deleted += pullRes.Deleted
			sum.Merged += len(pullRes.Merged)
			for _, c := range pullRes.Conflicts {
				if err := e.pushOne(ctx, root, c, "", sum); err != nil {
					return false, err
				}
			}
			for _, mp := range pullRes.Merged {
				if err := e.pushOne(ctx, root, mp, "", sum); err != nil {
					return false, err
				}
			}
			if apiErr.ExistingPath != "" {
				// Destination already existed remotely and has now been reconciled by PullRemote;
				// remove oldPath remotely if it is still absent at exact case on disk.
				if _, exactCase, exists, _, findErr := findActualCasePath(root, m.oldPath); findErr == nil && (!exists || !exactCase) {
					if err := e.deleteOne(ctx, m.oldPath, sum); err != nil {
						return false, err
					}
				}
			}
			// If source changed remotely (ExistingPath == ""), PullRemote restored remote's
			// newer oldPath on disk; leaving newPath out of movedNew lets pushOne upload it.
			return false, nil
		}

		return false, moveErr
	}

	var deferred []plannedMove
	for _, m := range moves {
		shouldDefer, err := tryMove(m, true)
		if err != nil {
			return movedNew, err
		}
		if shouldDefer {
			deferred = append(deferred, m)
		}
	}
	for _, m := range deferred {
		if _, err := tryMove(m, false); err != nil {
			return movedNew, err
		}
	}

	return movedNew, nil
}

// PushAll walks SyncDir and pushes all local creations, edits, renames, and deletions.
func (e *Engine) PushAll(ctx context.Context) (Summary, error) {
	if e.ReadOnly {
		return Summary{LastSeq: e.Manifest.LastSeq}, nil
	}
	var sum Summary
	e.quotaFullAt = 0
	root, err := e.openRoot()
	if err != nil {
		return sum, err
	}
	defer root.Close()

	ignore := LoadIgnoreFileRoot(root)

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
		rel, err := filepath.Rel(e.SyncDir, full)
		if err != nil {
			return nil
		}
		if ignore.Match(rel, d.IsDir()) {
			if d.IsDir() {
				return filepath.SkipDir
			}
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
	// Paths ignored by `.clankerignore` are left untouched remotely rather than deleted.
	var deletedPaths []string
	for p := range e.Manifest.Files {
		if _, ok := seen[p]; !ok {
			if ignore.Match(p, false) {
				continue
			}
			deletedPaths = append(deletedPaths, p)
		}
	}
	sort.Strings(deletedPaths)

	// Handle local case-only renames via POST /v1/move first.
	deletedPaths, err = e.handleCaseOnlyRenames(ctx, root, deletedPaths, diskPaths, &sum)
	if err != nil {
		return sum, err
	}

	// Plan content-based moves/renames (matching SHA-256 of deleted tracked files to
	// untracked files on disk) before executing true deletions.
	plannedMoves, unpairedDeleted, err := e.planContentMoves(root, deletedPaths, diskPaths, actualByNorm)
	if err != nil {
		return sum, err
	}

	// Process true deletions BEFORE moves and creates/updates so replacing a file with
	// a directory (or vice versa) never hits 409 path_conflict.
	for _, p := range unpairedDeleted {
		if err := e.deleteOne(ctx, p, &sum); err != nil {
			return sum, err
		}
	}

	movedNew, err := e.executeContentMoves(ctx, root, plannedMoves, &sum)
	if err != nil {
		return sum, err
	}

	caps := e.serverCaps(ctx)
	sizeByPath := make(map[string]int64, len(diskPaths))
	for _, p := range diskPaths {
		if info, statErr := root.Lstat(actualByNorm[p]); statErr == nil && info.Mode().IsRegular() {
			sizeByPath[p] = info.Size()
		}
	}
	// Push small/inline files ahead of large blobs so multi-hundred-MiB uploads don't stall
	// quick Markdown/text edits within the same pass.
	sort.Slice(diskPaths, func(i, j int) bool {
		si, sj := sizeByPath[diskPaths[i]], sizeByPath[diskPaths[j]]
		largeI, largeJ := si > caps.InlineMaxBytes, sj > caps.InlineMaxBytes
		if largeI != largeJ {
			return !largeI
		}
		if largeI && si != sj {
			return si < sj
		}
		return diskPaths[i] < diskPaths[j]
	})

	for _, p := range diskPaths {
		if _, wasMoved := movedNew[p]; wasMoved {
			continue
		}
		// Fast-path stat cache in PushAll: skip re-hashing unchanged files when size + mtime match
		// and mtime was at least 2s older than when the manifest was saved (classic racy-git check).
		if entry, tracked := e.Manifest.Files[p]; tracked && entry.ModTime != 0 && e.Manifest.SavedAt > 0 {
			if info, statErr := root.Lstat(actualByNorm[p]); statErr == nil &&
				info.Mode().IsRegular() &&
				info.Size() == entry.Size &&
				info.ModTime().UnixNano() == entry.ModTime &&
				e.Manifest.SavedAt-info.ModTime().UnixNano() > int64(2*time.Second) {
				continue
			}
		}
		if err := e.pushOne(ctx, root, p, actualByNorm[p], &sum); err != nil {
			return sum, err
		}
		// Checkpoint manifest after pushing a large blob so interrupted passes don't redo work.
		if sizeByPath[p] > caps.DirectUploadThresholdBytes {
			_ = e.saveManifest()
		}
	}

	// Clean stale local Skipped entries for files no longer on disk or newly ignored,
	// preserving remote-origin skip entries until pulled or tombstoned remotely.
	for p, reason := range e.Skipped {
		if strings.HasPrefix(reason, "invalid-remote-path:") || strings.HasPrefix(reason, "too-large-for-device-sync") {
			continue
		}
		if ignore.Match(p, false) || ignore.Match(p, true) {
			delete(e.Skipped, p)
			continue
		}
		if _, _, exists, _, lErr := findActualCasePath(root, p); lErr == nil && !exists {
			delete(e.Skipped, p)
		}
	}

	// Prune stale conflict metadata for conflict files no longer present on disk or in manifest.
	for cp := range e.Manifest.Conflicts {
		if _, onDisk := seen[cp]; !onDisk {
			if _, inManifest := e.Manifest.Files[cp]; !inManifest {
				delete(e.Manifest.Conflicts, cp)
			}
		}
	}
	if len(e.Manifest.Conflicts) == 0 {
		e.Manifest.Conflicts = nil
	}

	if err := e.saveManifest(); err != nil {
		return sum, err
	}
	sum.LastSeq = e.Manifest.LastSeq
	return sum, nil
}

// PushPaths pushes a specific list of relative paths (used by debounced fsnotify events).
func (e *Engine) PushPaths(ctx context.Context, relPaths []string) (Summary, error) {
	if e.ReadOnly {
		return Summary{LastSeq: e.Manifest.LastSeq}, nil
	}
	var sum Summary
	e.quotaFullAt = 0
	root, err := e.openRoot()
	if err != nil {
		return sum, err
	}
	defer root.Close()

	ignore := LoadIgnoreFileRoot(root)

	uniq := make(map[string]struct{}, len(relPaths))
	var ordered []string
	for _, raw := range relPaths {
		p, err := NormalizeRelPath(raw)
		if err != nil {
			continue
		}
		if ignore.Match(p, false) {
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
	actualByNorm := make(map[string]string)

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
		actualByNorm[p] = actualRel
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

	plannedMoves, unpairedDeleted, err := e.planContentMoves(root, deletedPaths, presentPaths, actualByNorm)
	if err != nil {
		return sum, err
	}

	// Process true deletions BEFORE moves and creates/updates.
	for _, p := range unpairedDeleted {
		if err := e.deleteOne(ctx, p, &sum); err != nil {
			return sum, err
		}
	}

	movedNew, err := e.executeContentMoves(ctx, root, plannedMoves, &sum)
	if err != nil {
		return sum, err
	}

	for _, p := range presentPaths {
		if _, wasMoved := movedNew[p]; wasMoved {
			continue
		}
		if err := e.pushOne(ctx, root, p, "", &sum); err != nil {
			return sum, err
		}
	}

	if err := e.saveManifestWithCap(false); err != nil {
		return sum, err
	}
	sum.LastSeq = e.Manifest.LastSeq
	return sum, nil
}

func (e *Engine) deleteOne(ctx context.Context, normPath string, sum *Summary) error {
	if strings.HasPrefix(e.Skipped[normPath], "too-large-for-device-sync") {
		delete(e.Manifest.Files, normPath)
		return nil
	}
	delete(e.Skipped, normPath)
	entry, tracked := e.Manifest.Files[normPath]
	if !tracked {
		return nil
	}
	resp, err := e.Client.DeleteFile(ctx, normPath, &entry.Seq, false)
	if err != nil {
		var apiErr *client.APIError
		if errors.As(err, &apiErr) && apiErr.Status == 409 {
			if apiErr.Current != nil && !apiErr.Current.Deleted && e.MaxSyncFileBytes > 0 && apiErr.Current.Size > e.MaxSyncFileBytes {
				e.Skipped[normPath] = fmt.Sprintf("too-large-for-device-sync (%d bytes > %d)", apiErr.Current.Size, e.MaxSyncFileBytes)
				delete(e.Manifest.Files, normPath)
				return nil
			}
			// Remote changed after our last pull; pull to restore newer remote state.
			pullRes, pullErr := e.PullRemoteDetailed(ctx)
			if pullErr != nil {
				return pullErr
			}
			sum.Conflicts = append(sum.Conflicts, pullRes.Conflicts...)
			sum.Pulled += pullRes.Pulled
			sum.Deleted += pullRes.Deleted
			sum.Merged += len(pullRes.Merged)
			if len(pullRes.Conflicts) > 0 || len(pullRes.Merged) > 0 {
				root, rErr := e.openRoot()
				if rErr == nil {
					defer root.Close()
					for _, c := range pullRes.Conflicts {
						_ = e.pushOne(ctx, root, c, "", sum)
					}
					for _, mp := range pullRes.Merged {
						_ = e.pushOne(ctx, root, mp, "", sum)
					}
				}
			}
			return nil
		}
		return err
	}
	delete(e.Manifest.Files, normPath)
	delete(e.Manifest.Conflicts, normPath)
	if len(e.Manifest.Conflicts) == 0 {
		e.Manifest.Conflicts = nil
	}
	if resp.Seq == e.Manifest.LastSeq+1 {
		e.Manifest.LastSeq = resp.Seq
	}
	if !resp.Unchanged {
		sum.Deleted++
	}
	return nil
}

var errLocalChangedDuringUpload = errors.New("local file changed during streaming upload")

func (e *Engine) uploadLocal(ctx context.Context, root *os.Root, normPath string, local localFileState, baseSeq *int64) (client.FileRecord, bool, error) {
	caps := e.serverCaps(ctx)

	// Fast path: small UTF-8 text goes inline via JSON PUT /v1/file.
	if local.isUTF8 && local.size <= caps.InlineMaxBytes {
		rec, err := e.Client.PutFileWithType(ctx, normPath, string(local.bytes), local.contentType, baseSeq, false)
		return rec, false, err
	}

	// Large blob path: direct-to-R2 presigned PUT or parallel resumable multipart when enabled.
	if caps.DirectUpload && local.size > caps.DirectUploadThresholdBytes {
		lstatInfo, statErr := root.Lstat(local.actualRel)
		if statErr != nil {
			return client.FileRecord{}, false, statErr
		}
		if lstatInfo.Mode()&os.ModeSymlink != 0 || !lstatInfo.Mode().IsRegular() {
			return client.FileRecord{}, false, errLocalChangedDuringUpload
		}
		f, openErr := root.Open(local.actualRel)
		if openErr != nil {
			return client.FileRecord{}, false, openErr
		}
		defer f.Close()

		fstatInfo, fstatErr := f.Stat()
		if fstatErr != nil {
			return client.FileRecord{}, false, fstatErr
		}
		if !os.SameFile(lstatInfo, fstatInfo) || !fstatInfo.Mode().IsRegular() ||
			fstatInfo.Size() != local.size || !fstatInfo.ModTime().Equal(local.modTime) {
			return client.FileRecord{}, false, errLocalChangedDuringUpload
		}

		rec, err := e.Client.UploadFileDirect(ctx, client.DirectUploadOptions{
			Path:        normPath,
			File:        f,
			Size:        local.size,
			Hash:        local.hash,
			ContentType: local.contentType,
			BaseSeq:     baseSeq,
			Force:       false,
			StateDir:    e.StateDir,
		})
		return rec, false, err
	}

	// Binary or > InlineMaxBytes (within Worker streaming threshold): try 0-byte dedup commit first, then stream PUT /v1/file/raw.
	rec, err := e.Client.CommitBlob(ctx, normPath, local.hash, local.size, local.contentType, baseSeq, false)
	if err == nil {
		return rec, false, nil
	}
	var apiErr *client.APIError
	if errors.As(err, &apiErr) {
		if apiErr.Status == 501 && apiErr.Code == "blob_storage_not_configured" {
			return e.fallbackNoR2Upload(ctx, root, normPath, local, baseSeq)
		}
		if apiErr.Status != 404 || apiErr.Code != "blob_missing" {
			return rec, false, err
		}
	} else {
		return rec, false, err
	}

	// Stream bytes directly from *os.Root into PUT /v1/file/raw.
	lstatInfo, statErr := root.Lstat(local.actualRel)
	if statErr != nil {
		return client.FileRecord{}, false, statErr
	}
	if lstatInfo.Mode()&os.ModeSymlink != 0 || !lstatInfo.Mode().IsRegular() {
		return client.FileRecord{}, false, errLocalChangedDuringUpload
	}
	f, openErr := root.Open(local.actualRel)
	if openErr != nil {
		return client.FileRecord{}, false, openErr
	}
	defer f.Close()

	fstatInfo, fstatErr := f.Stat()
	if fstatErr != nil {
		return client.FileRecord{}, false, fstatErr
	}
	if !os.SameFile(lstatInfo, fstatInfo) || !fstatInfo.Mode().IsRegular() ||
		fstatInfo.Size() != local.size || !fstatInfo.ModTime().Equal(local.modTime) {
		return client.FileRecord{}, false, errLocalChangedDuringUpload
	}

	rec, err = e.Client.PutFileRaw(ctx, normPath, io.LimitReader(f, local.size), local.size, local.hash, local.contentType, baseSeq, false)
	if err != nil && errors.As(err, &apiErr) && apiErr.Status == 501 && apiErr.Code == "blob_storage_not_configured" {
		return e.fallbackNoR2Upload(ctx, root, normPath, local, baseSeq)
	}
	return rec, false, err
}

// fallbackNoR2Upload preserves legacy 2 MiB UTF-8 support when DRIVE_BUCKET is not bound on the server.
func (e *Engine) fallbackNoR2Upload(ctx context.Context, root *os.Root, normPath string, local localFileState, baseSeq *int64) (client.FileRecord, bool, error) {
	if local.size <= LegacyInlineMaxBytes {
		f, err := root.Open(local.actualRel)
		if err == nil {
			raw, rErr := io.ReadAll(io.LimitReader(f, LegacyInlineMaxBytes+1))
			_ = f.Close()
			if rErr == nil && int64(len(raw)) <= LegacyInlineMaxBytes && utf8.Valid(raw) {
				rec, pErr := e.Client.PutFileWithType(ctx, normPath, string(raw), local.contentType, baseSeq, false)
				return rec, false, pErr
			}
		}
	}
	e.Skipped[normPath] = "blob-storage-not-configured"
	return client.FileRecord{}, true, nil
}

// tryPushMerge attempts a strict non-overlapping 3-way merge after a push-side
// 409 conflict, retrying up to maxMergeRetries if another remote write lands
// during the merge. It returns resolved=true only if the merged content was
// accepted by the server (or converged to remote) and local state/manifest were
// updated; otherwise it returns the latest remote record so the caller can fall
// back to the lossless .conflict-* flow.
func (e *Engine) tryPushMerge(
	ctx context.Context,
	root *os.Root,
	normPath string,
	local localFileState,
	entry ManifestEntry,
	tracked bool,
	initialRemote client.FileRecord,
	sum *Summary,
) (resolved bool, latestRemote client.FileRecord, err error) {
	cur := initialRemote
	if !tracked || entry.Seq <= 0 || !local.isUTF8 || local.size > MaxMergeBytes ||
		!isMergeableText(local.bytes) || cur.Deleted || cur.Size > MaxMergeBytes {
		return false, cur, nil
	}

	ancestor, okAnc, ancErr := e.fetchAncestorBytes(ctx, normPath, entry.Seq, entry.Hash)
	if ancErr != nil {
		return false, cur, ancErr
	}
	if !okAnc {
		return false, cur, nil
	}

	for retry := 0; retry < maxMergeRetries; retry++ {
		if cur.Deleted || cur.Size > MaxMergeBytes {
			return false, cur, nil
		}
		remoteBytes, okRem, remErr := e.fetchRemoteMergeBytes(ctx, normPath, cur)
		if remErr != nil {
			return false, cur, remErr
		}
		if !okRem {
			return false, cur, nil
		}

		merged, okMerge := Merge3(ancestor, local.bytes, remoteBytes)
		if !okMerge {
			return false, cur, nil
		}
		mergedHash := SHA256Hex(merged)

		if strings.EqualFold(mergedHash, cur.Hash) {
			if localStillMatchesHash(root, normPath, local) {
				if err := writeAtomicRoot(root, normPath, merged); err != nil {
					return false, cur, err
				}
				e.recordManifestEntry(root, normPath, cur.Seq, cur.Hash)
				sum.Pulled++
				sum.Merged++
			}
			// If local changed mid-flight, leave manifest at the original entry so the
			// next sync pass merges/pushes the newer disk edit against its true ancestor.
			return true, cur, nil
		}

		// Push merged bytes to server first (base_seq = cur.Seq) before updating local disk.
		// PUT /v1/file accepts up to 2 MiB UTF-8 and spills >256 KiB to R2 server-side.
		base := cur.Seq
		resp2, putErr := e.Client.PutFileWithType(ctx, normPath, string(merged), local.contentType, &base, false)
		if putErr != nil {
			var apiErr2 *client.APIError
			if errors.As(putErr, &apiErr2) && apiErr2.Status == 409 && apiErr2.Code == "conflict" {
				if apiErr2.Current == nil || apiErr2.Current.Deleted {
					// Remote deleted the file mid-merge; signal caller to resurrect with base_seq=0.
					return false, client.FileRecord{FileMeta: client.FileMeta{Path: normPath, Deleted: true}}, nil
				}
				cur = *apiErr2.Current
				continue
			}
			return false, cur, putErr
		}

		if localStillMatchesHash(root, normPath, local) {
			if err := writeAtomicRoot(root, normPath, merged); err != nil {
				return false, cur, err
			}
			e.recordManifestEntry(root, normPath, resp2.Seq, resp2.Hash)
			if resp2.Seq == e.Manifest.LastSeq+1 {
				e.Manifest.LastSeq = resp2.Seq
			}
		}
		// If user edited disk during the merge round-trip, leave disk and manifest at the
		// original entry (do not advance seq) so the next sync pass merges against the true
		// ancestor instead of clobbering resp2 with an edit based on the older seq.
		sum.Merged++
		if !resp2.Unchanged {
			sum.Pushed++
		}
		return true, cur, nil
	}

	return false, cur, nil
}

func (e *Engine) pushOne(ctx context.Context, root *os.Root, normPath, knownActualRel string, sum *Summary) error {
	return e.pushOneAttempt(ctx, root, normPath, knownActualRel, sum, 0)
}

func (e *Engine) pushOneAttempt(ctx context.Context, root *os.Root, normPath, knownActualRel string, sum *Summary, attempt int) error {
	if strings.HasPrefix(e.Skipped[normPath], "too-large-for-device-sync") {
		return nil
	}
	caps := e.serverCaps(ctx)
	maxSyncBytes := e.effectiveMaxFileBytes(caps)
	local, err := readLocalStateWithLimits(root, normPath, knownActualRel, maxSyncBytes, caps.InlineMaxBytes)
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
		e.Skipped[normPath] = fmt.Sprintf("too-large (%d bytes > %d)", local.size, maxSyncBytes)
		return nil
	}
	delete(e.Skipped, normPath)

	entry, tracked := e.Manifest.Files[normPath]
	if tracked && entry.Hash == local.hash {
		// Unchanged since manifest -> skip (prevents echo loops), refreshing stat cache.
		e.recordManifestEntry(root, normPath, entry.Seq, entry.Hash)
		return nil
	}

	baseSeq := int64(0)
	if tracked {
		baseSeq = entry.Seq
	}
	if !tracked && e.quotaFullAt > 0 && local.size >= e.quotaFullAt {
		e.Skipped[normPath] = SkipQuotaExceeded + ": drive storage is full"
		return nil
	}
	resp, skipped, err := e.uploadLocal(ctx, root, normPath, local, &baseSeq)
	if skipped {
		return nil
	}
	if err != nil {
		// Plan limits (storage full / file too large) skip just this file so smaller files and
		// edits later in the pass still upload. Retried next pass.
		if e.skipPlanLimit(normPath, local.size, tracked, err) {
			return nil
		}
		// Retry once on transient mid-write change or GC collision.
		var apiErr *client.APIError
		isTransient := errors.Is(err, errLocalChangedDuringUpload) ||
			(errors.As(err, &apiErr) && (apiErr.Code == "hash_mismatch" || apiErr.Code == "incomplete_body" || apiErr.Code == "retry_later"))
		if isTransient && attempt == 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(150 * time.Millisecond):
			}
			return e.pushOneAttempt(ctx, root, normPath, "", sum, attempt+1)
		}

		if errors.As(err, &apiErr) && apiErr.Status == 409 {
			switch apiErr.Code {
			case "conflict":
				if apiErr.Current == nil || apiErr.Current.Deleted {
					// Remote deleted or reset while we edited locally -> resurrect with base_seq=0.
					delete(e.Manifest.Files, normPath)
					zero := int64(0)
					resp2, skipped2, err2 := e.uploadLocal(ctx, root, normPath, local, &zero)
					if skipped2 {
						return nil
					}
					if err2 != nil {
						if e.skipPlanLimit(normPath, local.size, false, err2) {
							return nil
						}
						return err2
					}
					e.Manifest.Files[normPath] = ManifestEntry{
						Seq:     resp2.Seq,
						Hash:    resp2.Hash,
						Size:    local.size,
						ModTime: local.modTime.UnixNano(),
					}
					if resp2.Seq == e.Manifest.LastSeq+1 {
						e.Manifest.LastSeq = resp2.Seq
					}
					sum.Pushed++
					return nil
				}
				// Attempt automatic strict non-overlapping 3-way merge before falling back to .conflict-*.
				resolved, latestRemote, mergeErr := e.tryPushMerge(ctx, root, normPath, local, entry, tracked, *apiErr.Current, sum)
				if mergeErr != nil {
					if e.skipPlanLimit(normPath, local.size, true, mergeErr) {
						return nil
					}
					return mergeErr
				}
				if resolved {
					return nil
				}
				if latestRemote.Deleted {
					// Remote deleted the file while we were merging -> resurrect with base_seq=0.
					delete(e.Manifest.Files, normPath)
					zero := int64(0)
					resp2, skipped2, err2 := e.uploadLocal(ctx, root, normPath, local, &zero)
					if skipped2 {
						return nil
					}
					if err2 != nil {
						if e.skipPlanLimit(normPath, local.size, false, err2) {
							return nil
						}
						return err2
					}
					e.Manifest.Files[normPath] = ManifestEntry{
						Seq:     resp2.Seq,
						Hash:    resp2.Hash,
						Size:    local.size,
						ModTime: local.modTime.UnixNano(),
					}
					if resp2.Seq == e.Manifest.LastSeq+1 {
						e.Manifest.LastSeq = resp2.Seq
					}
					sum.Pushed++
					return nil
				}

				// True edit-vs-edit conflict: guard against bypassing max_sync_file_bytes when
				// the remote version exceeds this device's auto-sync cap.
				if e.MaxSyncFileBytes > 0 && latestRemote.Size > e.MaxSyncFileBytes {
					e.Skipped[normPath] = fmt.Sprintf("too-large-for-device-sync (%d bytes > %d)", latestRemote.Size, e.MaxSyncFileBytes)
					return nil
				}
				// Save local copy to .conflict file via streaming copy, apply remote.
				now := e.now()
				cPath := ConflictPath(normPath, e.Device, now, local.hash)
				if _, statErr := root.Lstat(cPath); statErr != nil {
					if !errors.Is(statErr, os.ErrNotExist) {
						return statErr
					}
					if err := copyFileAtomicRoot(root, local.actualRel, cPath); err != nil {
						return err
					}
				}
				remoteHash, err := e.writeRemoteRecord(ctx, root, normPath, latestRemote)
				if err != nil {
					return err
				}
				e.recordManifestEntry(root, normPath, latestRemote.Seq, remoteHash)
				e.recordConflictMeta(cPath, ConflictMeta{
					CanonicalPath: normPath,
					Device:        e.Device,
					CreatedAt:     now.UTC().Format(time.RFC3339),
					LocalHash:     local.hash,
					RemoteHash:    remoteHash,
					RemoteSeq:     latestRemote.Seq,
					BaseSeq:       baseSeq,
					Reason:        "push-409",
				})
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

	e.Manifest.Files[normPath] = ManifestEntry{
		Seq:     resp.Seq,
		Hash:    resp.Hash,
		Size:    local.size,
		ModTime: local.modTime.UnixNano(),
	}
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
	ignore := LoadIgnoreFile(e.SyncDir)
	var out []string
	_ = filepath.WalkDir(e.SyncDir, func(full string, d fs.DirEntry, err error) error {
		if err != nil || full == e.SyncDir {
			return nil
		}
		rel, err := filepath.Rel(e.SyncDir, full)
		if err != nil {
			return nil
		}
		if ignore.Match(rel, d.IsDir()) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() || d.Type()&os.ModeSymlink != 0 {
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

// CountUnpushedLocalEdits counts local creations, modifications, and deletions
// relative to the saved manifest (used to hint when a read-only mount has local
// edits that will not be pushed to the server).
func (e *Engine) CountUnpushedLocalEdits() int {
	root, err := os.OpenRoot(e.SyncDir)
	if err != nil {
		return 0
	}
	defer root.Close()

	ignore := LoadIgnoreFileRoot(root)
	seen := make(map[string]struct{}, len(e.Manifest.Files))
	count := 0

	_ = filepath.WalkDir(e.SyncDir, func(full string, d fs.DirEntry, err error) error {
		if err != nil || full == e.SyncDir {
			return nil
		}
		rel, err := filepath.Rel(e.SyncDir, full)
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
		if err != nil {
			return nil
		}
		if IsConflictPath(normRel) || strings.HasPrefix(path.Base(normRel), ".cd-tmp-") {
			return nil
		}
		seen[normRel] = struct{}{}
		entry, tracked := e.Manifest.Files[normRel]
		if !tracked {
			count++
			return nil
		}
		slashRel := filepath.ToSlash(rel)
		info, err := root.Lstat(slashRel)
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		if entry.ModTime != 0 {
			if info.Size() != entry.Size {
				count++
				return nil
			}
			if e.Manifest.SavedAt > 0 &&
				info.ModTime().UnixNano() == entry.ModTime &&
				e.Manifest.SavedAt-info.ModTime().UnixNano() > int64(2*time.Second) {
				return nil
			}
		}
		f, oErr := root.Open(slashRel)
		if oErr != nil {
			return nil
		}
		fi, sErr := f.Stat()
		if sErr != nil || !fi.Mode().IsRegular() {
			_ = f.Close()
			return nil
		}
		h := sha256.New()
		var n int64
		var cErr error
		if entry.ModTime != 0 {
			n, cErr = io.Copy(h, io.LimitReader(f, entry.Size+1))
			_ = f.Close()
			if cErr == nil && (n != entry.Size || hex.EncodeToString(h.Sum(nil)) != entry.Hash) {
				count++
			}
		} else {
			_, cErr = io.Copy(h, f)
			_ = f.Close()
			if cErr == nil && hex.EncodeToString(h.Sum(nil)) != entry.Hash {
				count++
			}
		}
		return nil
	})

	for p := range e.Manifest.Files {
		if IsConflictPath(p) {
			continue
		}
		if _, ok := seen[p]; !ok {
			if !ignore.Match(p, false) {
				count++
			}
		}
	}
	return count
}

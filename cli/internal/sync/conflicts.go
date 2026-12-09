package sync

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"clanker-drive/internal/client"
	"golang.org/x/text/unicode/norm"
)

const (
	ConfidenceExact     = "exact"
	ConfidenceVerified  = "verified"
	ConfidenceInferred  = "inferred"
	ConfidenceUncertain = "uncertain"
)

type ResolveStrategy string

const (
	ResolveKeepCanonical ResolveStrategy = "canonical"
	ResolveKeepConflict  ResolveStrategy = "conflict"
	ResolveDelete        ResolveStrategy = "delete"
)

// ConflictFileSnapshot describes one side (canonical or conflict copy) of a conflict.
type ConflictFileSnapshot struct {
	Path        string `json:"path"`
	Exists      bool   `json:"exists"`
	Size        int64  `json:"size,omitempty"`
	Hash        string `json:"hash,omitempty"`
	Seq         int64  `json:"seq,omitempty"`
	Storage     string `json:"storage,omitempty"`
	ContentType string `json:"content_type,omitempty"`
	IsBinary    bool   `json:"is_binary,omitempty"`
	UpdatedAt   string `json:"updated_at,omitempty"`
	UpdatedBy   string `json:"updated_by,omitempty"`
}

// ConflictEntry combines parsed/manifest provenance with live file metadata.
type ConflictEntry struct {
	ConflictPath        string               `json:"conflict_path"`
	CanonicalPath       string               `json:"canonical_path"`
	CanonicalConfidence string               `json:"canonical_confidence"`
	CanonicalExists     bool                 `json:"canonical_exists"`
	Location            string               `json:"location"` // "local" | "remote" | "both"
	Device              string               `json:"device,omitempty"`
	Timestamp           string               `json:"timestamp,omitempty"`
	FilenameHashPrefix  string               `json:"filename_hash_prefix,omitempty"`
	Reason              string               `json:"reason,omitempty"`
	BaseSeq             int64                `json:"base_seq,omitempty"`
	RemoteSeq           int64                `json:"remote_seq,omitempty"`
	Identical           bool                 `json:"identical"`
	IsBinary            bool                 `json:"is_binary"`
	Conflict            ConflictFileSnapshot `json:"conflict"`
	Canonical           ConflictFileSnapshot `json:"canonical"`
}

// ConflictDiffResult is returned by DiffLocalConflict and DiffRemoteConflict.
type ConflictDiffResult struct {
	Entry     ConflictEntry `json:"entry"`
	Identical bool          `json:"identical"`
	IsBinary  bool          `json:"is_binary"`
	TooLarge  bool          `json:"too_large,omitempty"`
	Diff      string        `json:"diff,omitempty"`
	Note      string        `json:"note,omitempty"`
}

// ResolveOptions controls how a conflict file is resolved.
type ResolveOptions struct {
	Strategy      ResolveStrategy
	CanonicalPath string
	Force         bool
	DryRun        bool
}

// ResolveResult summarizes a completed (or dry-run) conflict resolution.
type ResolveResult struct {
	ConflictPath  string          `json:"conflict_path"`
	CanonicalPath string          `json:"canonical_path,omitempty"`
	Strategy      ResolveStrategy `json:"strategy"`
	Mode          string          `json:"mode"` // "local" | "remote"
	DryRun        bool            `json:"dry_run,omitempty"`
	CanonicalSeq  int64           `json:"canonical_seq,omitempty"`
	DeletedSeq    int64           `json:"deleted_seq,omitempty"`
	Action        string          `json:"action"`
}

func ParseResolveStrategy(raw string) (ResolveStrategy, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "canonical", "keep-canonical":
		return ResolveKeepCanonical, nil
	case "conflict", "keep-conflict":
		return ResolveKeepConflict, nil
	case "delete", "discard", "rm":
		return ResolveDelete, nil
	default:
		return "", fmt.Errorf("invalid --keep value %q (expected canonical, conflict, or delete)", raw)
	}
}

func snapshotFromLocal(path string, st localFileState, seq int64) ConflictFileSnapshot {
	if !st.exists || !st.isRegular {
		return ConflictFileSnapshot{Path: path, Exists: false}
	}
	isBin := !st.isUTF8
	if !st.tooLarge && st.size > InlineMaxBytes {
		// For >256 KiB files, localFileState doesn't buffer bytes; infer from content type.
		isBin = !IsLikelyTextContentType(st.contentType)
	}
	snap := ConflictFileSnapshot{
		Path:        path,
		Exists:      true,
		Size:        st.size,
		Hash:        st.hash,
		Seq:         seq,
		ContentType: st.contentType,
		IsBinary:    isBin,
	}
	if !st.modTime.IsZero() {
		snap.UpdatedAt = st.modTime.UTC().Format(time.RFC3339)
	}
	return snap
}

func snapshotFromRemoteMeta(meta client.FileMeta) ConflictFileSnapshot {
	storage := meta.Storage
	if storage == "" {
		storage = "inline"
	}
	isBin := meta.IsR2() && !IsLikelyTextContentType(meta.ContentType)
	return ConflictFileSnapshot{
		Path:        meta.Path,
		Exists:      !meta.Deleted,
		Size:        meta.Size,
		Hash:        meta.Hash,
		Seq:         meta.Seq,
		Storage:     storage,
		ContentType: meta.ContentType,
		IsBinary:    isBin,
		UpdatedAt:   meta.UpdatedAt,
		UpdatedBy:   meta.UpdatedBy,
	}
}

func (e *Engine) resolveCanonicalForLocal(root *os.Root, conflictPath, canonicalOverride string) (canonicalPath, confidence string, parsed ParsedConflict, hasParsed bool, meta ConflictMeta, hasMeta bool) {
	parsed, hasParsed = ParseConflictPath(conflictPath)
	if e.Manifest.Conflicts != nil {
		meta, hasMeta = e.Manifest.Conflicts[conflictPath]
	}

	if canonicalOverride != "" {
		if normOverride, err := NormalizeRelPath(canonicalOverride); err == nil {
			return normOverride, ConfidenceExact, parsed, hasParsed, meta, hasMeta
		}
		return canonicalOverride, ConfidenceExact, parsed, hasParsed, meta, hasMeta
	}

	if hasMeta && meta.CanonicalPath != "" {
		return meta.CanonicalPath, ConfidenceExact, parsed, hasParsed, meta, hasMeta
	}

	if !hasParsed {
		return "", ConfidenceUncertain, parsed, false, meta, hasMeta
	}

	// Check parsed canonical path on disk first.
	if st, err := readLocalStateRoot(root, parsed.CanonicalPath); err == nil && st.exists && st.isRegular {
		return parsed.CanonicalPath, ConfidenceVerified, parsed, true, meta, hasMeta
	}

	// Dotfile fallback: ConflictPath(".env", ...) produces "file.conflict-...-.env".
	if parsed.DotfileSuspect && parsed.DotfileCandidate != "" {
		if st, err := readLocalStateRoot(root, parsed.DotfileCandidate); err == nil && st.exists && st.isRegular {
			return parsed.DotfileCandidate, ConfidenceInferred, parsed, true, meta, hasMeta
		}
	}

	if parsed.TruncatedSuspect || parsed.DotfileSuspect {
		return parsed.CanonicalPath, ConfidenceUncertain, parsed, true, meta, hasMeta
	}
	return parsed.CanonicalPath, ConfidenceVerified, parsed, true, meta, hasMeta
}

func (e *Engine) buildLocalConflictEntry(root *os.Root, conflictPath, canonicalOverride string) (ConflictEntry, error) {
	cState, err := readLocalStateRoot(root, conflictPath)
	if err != nil {
		return ConflictEntry{}, err
	}
	if !cState.exists {
		return ConflictEntry{}, fmt.Errorf("conflict file %q does not exist locally", conflictPath)
	}
	if cState.isSymlink || !cState.isRegular {
		return ConflictEntry{}, fmt.Errorf("refusing to inspect non-regular file or symlink %q", conflictPath)
	}

	canonPath, confidence, parsed, hasParsed, meta, hasMeta := e.resolveCanonicalForLocal(root, conflictPath, canonicalOverride)

	var canonState localFileState
	if canonPath != "" {
		canonState, err = readLocalStateRoot(root, canonPath)
		if err != nil {
			return ConflictEntry{}, err
		}
	}

	var cSeq, canonSeq int64
	if me, ok := e.Manifest.Files[conflictPath]; ok {
		cSeq = me.Seq
	}
	if canonPath != "" {
		if me, ok := e.Manifest.Files[canonPath]; ok {
			canonSeq = me.Seq
		}
	}

	cSnap := snapshotFromLocal(conflictPath, cState, cSeq)
	canonSnap := snapshotFromLocal(canonPath, canonState, canonSeq)

	entry := ConflictEntry{
		ConflictPath:        conflictPath,
		CanonicalPath:       canonPath,
		CanonicalConfidence: confidence,
		CanonicalExists:     canonSnap.Exists,
		Location:            "local",
		Identical:           canonSnap.Exists && cSnap.Hash != "" && cSnap.Hash == canonSnap.Hash,
		IsBinary:            cSnap.IsBinary || (canonSnap.Exists && canonSnap.IsBinary),
		Conflict:            cSnap,
		Canonical:           canonSnap,
	}

	if hasParsed {
		entry.Device = parsed.Device
		entry.Timestamp = parsed.Timestamp.UTC().Format(time.RFC3339)
		entry.FilenameHashPrefix = parsed.HashPrefix
	}
	if hasMeta {
		if meta.Device != "" {
			entry.Device = meta.Device
		}
		if meta.CreatedAt != "" {
			entry.Timestamp = meta.CreatedAt
		}
		entry.Reason = meta.Reason
		entry.BaseSeq = meta.BaseSeq
		entry.RemoteSeq = meta.RemoteSeq
	}
	return entry, nil
}

// InspectLocalConflicts scans SyncDir for conflict files and returns structured metadata for each.
func (e *Engine) InspectLocalConflicts(prefix string) ([]ConflictEntry, error) {
	root, err := e.openRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()

	normPrefix := strings.TrimPrefix(strings.ReplaceAll(prefix, "\\", "/"), "./")
	paths := e.ListConflicts()
	out := make([]ConflictEntry, 0, len(paths))
	for _, cp := range paths {
		entry, err := e.buildLocalConflictEntry(root, cp, "")
		if err != nil {
			continue
		}
		if normPrefix != "" && !strings.HasPrefix(entry.ConflictPath, normPrefix) && !strings.HasPrefix(entry.CanonicalPath, normPrefix) {
			continue
		}
		out = append(out, entry)
	}
	sortConflictEntries(out)
	return out, nil
}

// InspectRemoteConflicts queries GET /v1/files and returns structured metadata for remote conflict files.
func InspectRemoteConflicts(ctx context.Context, api *client.Client, prefix string) ([]ConflictEntry, error) {
	normPrefix := norm.NFC.String(strings.TrimPrefix(strings.ReplaceAll(prefix, "\\", "/"), "./"))
	listPrefix := ""
	if idx := strings.LastIndexByte(normPrefix, '/'); idx >= 0 {
		listPrefix = normPrefix[:idx+1]
	}

	resp, err := api.ListFiles(ctx, listPrefix)
	if err != nil {
		return nil, err
	}
	byPath := make(map[string]client.FileMeta, len(resp.Files))
	for _, f := range resp.Files {
		byPath[f.Path] = f
	}

	var out []ConflictEntry
	for _, f := range resp.Files {
		parsed, ok := ParseConflictPath(f.Path)
		if !ok {
			continue
		}
		canonPath := parsed.CanonicalPath
		confidence := ConfidenceVerified
		canonMeta, canonExists := byPath[canonPath]

		if !canonExists && parsed.DotfileSuspect && parsed.DotfileCandidate != "" {
			if dotMeta, ok := byPath[parsed.DotfileCandidate]; ok {
				canonPath = parsed.DotfileCandidate
				canonMeta = dotMeta
				canonExists = true
				confidence = ConfidenceInferred
			}
		}
		if !canonExists && (parsed.TruncatedSuspect || parsed.DotfileSuspect) {
			confidence = ConfidenceUncertain
		}

		if normPrefix != "" && !strings.HasPrefix(f.Path, normPrefix) && !strings.HasPrefix(canonPath, normPrefix) {
			continue
		}

		cSnap := snapshotFromRemoteMeta(f)
		var canonSnap ConflictFileSnapshot
		if canonExists {
			canonSnap = snapshotFromRemoteMeta(canonMeta)
		} else {
			canonSnap = ConflictFileSnapshot{Path: canonPath, Exists: false}
		}

		out = append(out, ConflictEntry{
			ConflictPath:        f.Path,
			CanonicalPath:       canonPath,
			CanonicalConfidence: confidence,
			CanonicalExists:     canonExists,
			Location:            "remote",
			Device:              parsed.Device,
			Timestamp:           parsed.Timestamp.UTC().Format(time.RFC3339),
			FilenameHashPrefix:  parsed.HashPrefix,
			Identical:           canonExists && cSnap.Hash != "" && cSnap.Hash == canonSnap.Hash,
			IsBinary:            cSnap.IsBinary || (canonExists && canonSnap.IsBinary),
			Conflict:            cSnap,
			Canonical:           canonSnap,
		})
	}
	sortConflictEntries(out)
	return out, nil
}

// MergeConflictEntries merges local and remote conflict lists, marking shared entries as "both".
func MergeConflictEntries(local, remote []ConflictEntry) []ConflictEntry {
	byPath := make(map[string]ConflictEntry, len(local)+len(remote))
	for _, r := range remote {
		byPath[r.ConflictPath] = r
	}
	for _, l := range local {
		if r, exists := byPath[l.ConflictPath]; exists {
			merged := l
			merged.Location = "both"
			if merged.Conflict.Seq == 0 {
				merged.Conflict.Seq = r.Conflict.Seq
			}
			if merged.Conflict.Storage == "" {
				merged.Conflict.Storage = r.Conflict.Storage
			}
			if merged.Canonical.Seq == 0 {
				merged.Canonical.Seq = r.Canonical.Seq
			}
			if merged.Canonical.Storage == "" {
				merged.Canonical.Storage = r.Canonical.Storage
			}
			byPath[l.ConflictPath] = merged
		} else {
			byPath[l.ConflictPath] = l
		}
	}
	out := make([]ConflictEntry, 0, len(byPath))
	for _, e := range byPath {
		out = append(out, e)
	}
	sortConflictEntries(out)
	return out
}

func sortConflictEntries(entries []ConflictEntry) {
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].CanonicalPath != entries[j].CanonicalPath {
			return entries[i].CanonicalPath < entries[j].CanonicalPath
		}
		return entries[i].ConflictPath < entries[j].ConflictPath
	})
}

func readLocalTextForDiff(root *os.Root, rel string) (text string, isBinary bool, tooLarge bool, err error) {
	if isSym, sErr := hasSymlinkComponent(root, rel); sErr != nil {
		return "", false, false, sErr
	} else if isSym {
		return "", false, false, fmt.Errorf("refusing to read through symlink at %q", rel)
	}
	info, err := root.Lstat(rel)
	if err != nil {
		return "", false, false, err
	}
	if !info.Mode().IsRegular() {
		return "", false, false, fmt.Errorf("non-regular file at %q", rel)
	}
	if info.Size() > MaxDiffBytes {
		return "", false, true, nil
	}
	f, err := root.Open(rel)
	if err != nil {
		return "", false, false, err
	}
	defer f.Close()

	fInfo, err := f.Stat()
	if err != nil {
		return "", false, false, err
	}
	if !os.SameFile(info, fInfo) || !fInfo.Mode().IsRegular() {
		return "", false, false, fmt.Errorf("refusing to read through symlink or replaced file at %q", rel)
	}

	raw, err := io.ReadAll(io.LimitReader(f, MaxDiffBytes+1))
	if err != nil {
		return "", false, false, err
	}
	if int64(len(raw)) > MaxDiffBytes {
		return "", false, true, nil
	}
	if !utf8.Valid(raw) || bytes.IndexByte(raw, 0) >= 0 {
		return "", true, false, nil
	}
	return string(raw), false, false, nil
}

// DiffLocalConflict computes a unified diff (or binary metadata summary) between a local conflict and its canonical file.
func (e *Engine) DiffLocalConflict(conflictPath, canonicalOverride string, contextLines int) (ConflictDiffResult, error) {
	normConflict, err := NormalizeRelPath(conflictPath)
	if err != nil {
		return ConflictDiffResult{}, err
	}
	normOverride := ""
	if canonicalOverride != "" {
		normOverride, err = NormalizeRelPath(canonicalOverride)
		if err != nil {
			return ConflictDiffResult{}, fmt.Errorf("invalid canonical path %q: %w", canonicalOverride, err)
		}
	}
	_, inManifestConflicts := e.Manifest.Conflicts[normConflict]
	if !IsConflictPath(normConflict) && !inManifestConflicts && normOverride == "" {
		return ConflictDiffResult{}, fmt.Errorf("%q is not a recognized .conflict-* path (pass --canonical PATH to override)", normConflict)
	}
	root, err := e.openRoot()
	if err != nil {
		return ConflictDiffResult{}, err
	}
	defer root.Close()

	entry, err := e.buildLocalConflictEntry(root, normConflict, normOverride)
	if err != nil {
		return ConflictDiffResult{}, err
	}
	res := ConflictDiffResult{
		Entry:     entry,
		Identical: entry.Identical,
		IsBinary:  entry.IsBinary,
	}
	if entry.Identical {
		res.Note = "files are byte-identical (safe to remove conflict copy)"
		return res, nil
	}

	conflictText, cBin, cLarge, err := readLocalTextForDiff(root, entry.ConflictPath)
	if err != nil {
		return ConflictDiffResult{}, err
	}
	if cLarge {
		res.TooLarge = true
		res.Note = fmt.Sprintf("conflict file exceeds %d byte diff limit", MaxDiffBytes)
		return res, nil
	}
	if cBin {
		res.IsBinary = true
		res.Entry.IsBinary = true
		res.Entry.Conflict.IsBinary = true
		res.Note = "binary file; compare metadata above instead of text diff"
		return res, nil
	}
	res.Entry.Conflict.IsBinary = false

	if !entry.CanonicalExists {
		res.IsBinary = false
		res.Entry.IsBinary = false
		res.Note = "canonical file does not exist; showing conflict file as additions"
		res.Diff = UnifiedDiff("/dev/null", entry.ConflictPath, "", conflictText, contextLines)
		return res, nil
	}

	canonText, kBin, kLarge, err := readLocalTextForDiff(root, entry.CanonicalPath)
	if err != nil {
		return ConflictDiffResult{}, err
	}
	if kLarge {
		res.TooLarge = true
		res.Note = fmt.Sprintf("canonical file exceeds %d byte diff limit", MaxDiffBytes)
		return res, nil
	}
	if kBin {
		res.IsBinary = true
		res.Entry.IsBinary = true
		res.Entry.Canonical.IsBinary = true
		res.Note = "binary file; compare metadata above instead of text diff"
		return res, nil
	}
	res.Entry.Canonical.IsBinary = false
	res.Entry.IsBinary = false
	res.IsBinary = false

	res.Diff = UnifiedDiff(entry.CanonicalPath, entry.ConflictPath, canonText, conflictText, contextLines)
	return res, nil
}

func fetchRemoteTextForDiff(ctx context.Context, api *client.Client, rec client.FileRecord) (text string, isBinary bool, tooLarge bool, err error) {
	if rec.Size > MaxDiffBytes {
		return "", false, true, nil
	}
	if !rec.IsR2() {
		raw := []byte(rec.Content)
		if !utf8.Valid(raw) || bytes.IndexByte(raw, 0) >= 0 {
			return "", true, false, nil
		}
		return rec.Content, false, false, nil
	}
	if !IsLikelyTextContentType(rec.ContentType) {
		return "", true, false, nil
	}
	var buf bytes.Buffer
	_, actualHash, err := api.DownloadBlob(ctx, rec.Hash, &buf, MaxDiffBytes)
	if err != nil {
		return "", false, false, err
	}
	if !strings.EqualFold(actualHash, rec.Hash) {
		return "", false, false, fmt.Errorf("blob sha256 mismatch for %q", rec.Path)
	}
	raw := buf.Bytes()
	if !utf8.Valid(raw) || bytes.IndexByte(raw, 0) >= 0 {
		return "", true, false, nil
	}
	return string(raw), false, false, nil
}

// DiffRemoteConflict computes a unified diff (or binary metadata summary) directly against the server API.
func DiffRemoteConflict(ctx context.Context, api *client.Client, conflictPath, canonicalOverride string, contextLines int) (ConflictDiffResult, error) {
	normConflict, err := NormalizeRelPath(conflictPath)
	if err != nil {
		return ConflictDiffResult{}, err
	}
	parsed, hasParsed := ParseConflictPath(normConflict)
	if !hasParsed && canonicalOverride == "" {
		return ConflictDiffResult{}, fmt.Errorf("%q is not a recognized .conflict-* path (pass --canonical PATH to override)", normConflict)
	}

	cRec, err := api.GetFile(ctx, normConflict)
	if err != nil {
		return ConflictDiffResult{}, err
	}

	canonPath := canonicalOverride
	confidence := ConfidenceExact
	if canonPath == "" {
		canonPath = parsed.CanonicalPath
		confidence = ConfidenceVerified
	} else {
		canonPath, err = NormalizeRelPath(canonPath)
		if err != nil {
			return ConflictDiffResult{}, fmt.Errorf("invalid canonical path %q: %w", canonicalOverride, err)
		}
	}

	var canonRec client.FileRecord
	canonExists := false
	if canonPath != "" {
		rec, gErr := api.GetFile(ctx, canonPath)
		if gErr == nil {
			canonRec = rec
			canonExists = true
		} else {
			var apiErr *client.APIError
			if !errors.As(gErr, &apiErr) || apiErr.Status != 404 {
				return ConflictDiffResult{}, gErr
			}
			// Try dotfile candidate if applicable.
			if canonicalOverride == "" && hasParsed && parsed.DotfileSuspect && parsed.DotfileCandidate != "" {
				if dotRec, dErr := api.GetFile(ctx, parsed.DotfileCandidate); dErr == nil {
					canonPath = parsed.DotfileCandidate
					canonRec = dotRec
					canonExists = true
					confidence = ConfidenceInferred
				}
			}
			if !canonExists && canonicalOverride == "" && hasParsed && (parsed.TruncatedSuspect || parsed.DotfileSuspect) {
				confidence = ConfidenceUncertain
			}
		}
	}

	cSnap := snapshotFromRemoteMeta(cRec.FileMeta)
	var canonSnap ConflictFileSnapshot
	if canonExists {
		canonSnap = snapshotFromRemoteMeta(canonRec.FileMeta)
	} else {
		canonSnap = ConflictFileSnapshot{Path: canonPath, Exists: false}
	}

	entry := ConflictEntry{
		ConflictPath:        cRec.Path,
		CanonicalPath:       canonPath,
		CanonicalConfidence: confidence,
		CanonicalExists:     canonExists,
		Location:            "remote",
		Identical:           canonExists && cSnap.Hash != "" && cSnap.Hash == canonSnap.Hash,
		IsBinary:            cSnap.IsBinary || (canonExists && canonSnap.IsBinary),
		Conflict:            cSnap,
		Canonical:           canonSnap,
	}
	if hasParsed {
		entry.Device = parsed.Device
		entry.Timestamp = parsed.Timestamp.UTC().Format(time.RFC3339)
		entry.FilenameHashPrefix = parsed.HashPrefix
	}

	res := ConflictDiffResult{
		Entry:     entry,
		Identical: entry.Identical,
		IsBinary:  entry.IsBinary,
	}
	if entry.Identical {
		res.Note = "files are byte-identical (safe to remove conflict copy)"
		return res, nil
	}

	cText, cBin, cLarge, err := fetchRemoteTextForDiff(ctx, api, cRec)
	if err != nil {
		return ConflictDiffResult{}, err
	}
	if cLarge {
		res.TooLarge = true
		res.Note = fmt.Sprintf("conflict file exceeds %d byte diff limit", MaxDiffBytes)
		return res, nil
	}
	if cBin {
		res.IsBinary = true
		res.Entry.IsBinary = true
		res.Entry.Conflict.IsBinary = true
		res.Note = "binary file; compare metadata above instead of text diff"
		return res, nil
	}
	res.Entry.Conflict.IsBinary = false

	if !canonExists {
		res.IsBinary = false
		res.Entry.IsBinary = false
		res.Note = "canonical file does not exist; showing conflict file as additions"
		res.Diff = UnifiedDiff("/dev/null", entry.ConflictPath, "", cText, contextLines)
		return res, nil
	}

	kText, kBin, kLarge, err := fetchRemoteTextForDiff(ctx, api, canonRec)
	if err != nil {
		return ConflictDiffResult{}, err
	}
	if kLarge {
		res.TooLarge = true
		res.Note = fmt.Sprintf("canonical file exceeds %d byte diff limit", MaxDiffBytes)
		return res, nil
	}
	if kBin {
		res.IsBinary = true
		res.Entry.IsBinary = true
		res.Entry.Canonical.IsBinary = true
		res.Note = "binary file; compare metadata above instead of text diff"
		return res, nil
	}
	res.Entry.Canonical.IsBinary = false
	res.Entry.IsBinary = false
	res.IsBinary = false

	res.Diff = UnifiedDiff(entry.CanonicalPath, entry.ConflictPath, kText, cText, contextLines)
	return res, nil
}

// ResolveLocalConflictLocked acquires sync.lock and resolves a conflict file on local disk
// using atomic streaming copies (safe for both text and large binary files).
func (e *Engine) ResolveLocalConflictLocked(conflictPath string, opts ResolveOptions) (ResolveResult, error) {
	normConflict, err := NormalizeRelPath(conflictPath)
	if err != nil {
		return ResolveResult{}, err
	}
	lock, err := AcquireLock(e.StateDir, false)
	if err != nil {
		return ResolveResult{}, err
	}
	defer lock.Close()
	if e.AfterLock != nil {
		if err := e.AfterLock(); err != nil {
			return ResolveResult{}, err
		}
	}

	m, err := LoadManifest(e.StateDir)
	if err != nil {
		return ResolveResult{}, err
	}
	e.Manifest = m

	_, inManifestConflicts := e.Manifest.Conflicts[normConflict]
	if !IsConflictPath(normConflict) && !inManifestConflicts {
		return ResolveResult{}, fmt.Errorf("refusing to resolve %q: not a .conflict-* file", normConflict)
	}

	root, err := e.openRoot()
	if err != nil {
		return ResolveResult{}, err
	}
	defer root.Close()

	entry, err := e.buildLocalConflictEntry(root, normConflict, opts.CanonicalPath)
	if err != nil {
		return ResolveResult{}, err
	}

	res := ResolveResult{
		ConflictPath:  entry.ConflictPath,
		CanonicalPath: entry.CanonicalPath,
		Strategy:      opts.Strategy,
		Mode:          "local",
		DryRun:        opts.DryRun,
	}

	switch opts.Strategy {
	case ResolveKeepCanonical:
		if !entry.CanonicalExists && !opts.Force {
			return ResolveResult{}, fmt.Errorf("canonical file %q does not exist (use --keep delete, --keep conflict, or --force)", entry.CanonicalPath)
		}
		res.Action = fmt.Sprintf("keep %s and delete %s", entry.CanonicalPath, entry.ConflictPath)
		if opts.DryRun {
			return res, nil
		}
		if err := root.Remove(entry.ConflictPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return ResolveResult{}, err
		}
		pruneEmptyParentsRoot(root, entry.ConflictPath)
		return res, nil

	case ResolveKeepConflict:
		if entry.CanonicalPath == "" || (entry.CanonicalConfidence == ConfidenceUncertain && opts.CanonicalPath == "") {
			return ResolveResult{}, fmt.Errorf("canonical path for %q is uncertain (guessed %q); pass --canonical <path> to confirm", entry.ConflictPath, entry.CanonicalPath)
		}
		if _, err := NormalizeRelPath(entry.CanonicalPath); err != nil {
			return ResolveResult{}, fmt.Errorf("invalid canonical path %q: %w", entry.CanonicalPath, err)
		}
		if strings.EqualFold(entry.CanonicalPath, entry.ConflictPath) {
			return ResolveResult{}, fmt.Errorf("refusing --keep conflict: canonical path %q matches conflict path %q", entry.CanonicalPath, entry.ConflictPath)
		}
		res.Action = fmt.Sprintf("replace %s with %s and delete %s", entry.CanonicalPath, entry.ConflictPath, entry.ConflictPath)
		if opts.DryRun {
			return res, nil
		}
		if err := copyFileAtomicRoot(root, entry.ConflictPath, entry.CanonicalPath); err != nil {
			return ResolveResult{}, err
		}
		if err := root.Remove(entry.ConflictPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return ResolveResult{}, err
		}
		pruneEmptyParentsRoot(root, entry.ConflictPath)
		return res, nil

	case ResolveDelete:
		res.Action = fmt.Sprintf("delete %s", entry.ConflictPath)
		if opts.DryRun {
			return res, nil
		}
		if err := root.Remove(entry.ConflictPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return ResolveResult{}, err
		}
		pruneEmptyParentsRoot(root, entry.ConflictPath)
		return res, nil

	default:
		return ResolveResult{}, fmt.Errorf("unsupported strategy %q", opts.Strategy)
	}
}

// ResolveRemoteConflict resolves a conflict directly against the Worker API.
// For R2 binary/large files, keep-conflict uses 0-byte CommitBlob dedup rather than downloading bytes.
func ResolveRemoteConflict(ctx context.Context, api *client.Client, conflictPath string, opts ResolveOptions) (ResolveResult, error) {
	normConflict, err := NormalizeRelPath(conflictPath)
	if err != nil {
		return ResolveResult{}, err
	}
	parsed, ok := ParseConflictPath(normConflict)
	if !ok {
		return ResolveResult{}, fmt.Errorf("refusing to resolve %q: not a .conflict-* file", normConflict)
	}

	cRec, err := api.GetFile(ctx, normConflict)
	if err != nil {
		return ResolveResult{}, err
	}

	canonPath := opts.CanonicalPath
	confidence := ConfidenceExact
	if canonPath == "" {
		canonPath = parsed.CanonicalPath
		confidence = ConfidenceVerified
	} else {
		canonPath, err = NormalizeRelPath(canonPath)
		if err != nil {
			return ResolveResult{}, fmt.Errorf("invalid canonical path %q: %w", opts.CanonicalPath, err)
		}
	}

	var canonRec client.FileRecord
	canonExists := false
	if opts.Strategy != ResolveDelete && canonPath != "" {
		rec, gErr := api.GetFile(ctx, canonPath)
		if gErr == nil {
			canonRec = rec
			canonExists = true
		} else {
			var apiErr *client.APIError
			if !errors.As(gErr, &apiErr) || apiErr.Status != 404 {
				return ResolveResult{}, gErr
			}
			if opts.CanonicalPath == "" && parsed.DotfileSuspect && parsed.DotfileCandidate != "" {
				if dotRec, dErr := api.GetFile(ctx, parsed.DotfileCandidate); dErr == nil {
					canonPath = parsed.DotfileCandidate
					canonRec = dotRec
					canonExists = true
					confidence = ConfidenceInferred
				}
			}
			if !canonExists && opts.CanonicalPath == "" && (parsed.TruncatedSuspect || parsed.DotfileSuspect) {
				confidence = ConfidenceUncertain
			}
		}
	}

	res := ResolveResult{
		ConflictPath:  cRec.Path,
		CanonicalPath: canonPath,
		Strategy:      opts.Strategy,
		Mode:          "remote",
		DryRun:        opts.DryRun,
	}

	cBaseSeq := &cRec.Seq
	if opts.Force {
		cBaseSeq = nil
	}

	switch opts.Strategy {
	case ResolveKeepCanonical:
		if !canonExists && !opts.Force {
			return ResolveResult{}, fmt.Errorf("canonical file %q does not exist remotely (use --keep delete, --keep conflict, or --force)", canonPath)
		}
		res.Action = fmt.Sprintf("keep %s and delete %s", canonPath, cRec.Path)
		if opts.DryRun {
			return res, nil
		}
		delResp, err := api.DeleteFile(ctx, cRec.Path, cBaseSeq, opts.Force)
		if err != nil {
			return ResolveResult{}, err
		}
		res.DeletedSeq = delResp.Seq
		return res, nil

	case ResolveKeepConflict:
		if canonPath == "" || (confidence == ConfidenceUncertain && opts.CanonicalPath == "") {
			return ResolveResult{}, fmt.Errorf("canonical path for %q is uncertain (guessed %q); pass --canonical <path> to confirm", cRec.Path, canonPath)
		}
		if strings.EqualFold(canonPath, cRec.Path) {
			return ResolveResult{}, fmt.Errorf("refusing --keep conflict: canonical path %q matches conflict path %q", canonPath, cRec.Path)
		}
		res.Action = fmt.Sprintf("replace %s with %s and delete %s", canonPath, cRec.Path, cRec.Path)
		if opts.DryRun {
			return res, nil
		}
		var canonBaseSeq *int64
		if !opts.Force {
			if canonExists {
				v := canonRec.Seq
				canonBaseSeq = &v
			} else {
				zero := int64(0)
				canonBaseSeq = &zero
			}
		}
		var writtenRec client.FileRecord
		if cRec.IsR2() {
			writtenRec, err = api.CommitBlob(ctx, canonPath, cRec.Hash, cRec.Size, cRec.ContentType, canonBaseSeq, opts.Force)
		} else {
			writtenRec, err = api.PutFileWithType(ctx, canonPath, cRec.Content, cRec.ContentType, canonBaseSeq, opts.Force)
		}
		if err != nil {
			return ResolveResult{}, err
		}
		res.CanonicalSeq = writtenRec.Seq

		delResp, err := api.DeleteFile(ctx, cRec.Path, cBaseSeq, opts.Force)
		if err != nil {
			return ResolveResult{}, err
		}
		res.DeletedSeq = delResp.Seq
		return res, nil

	case ResolveDelete:
		res.Action = fmt.Sprintf("delete %s", cRec.Path)
		if opts.DryRun {
			return res, nil
		}
		delResp, err := api.DeleteFile(ctx, cRec.Path, cBaseSeq, opts.Force)
		if err != nil {
			return ResolveResult{}, err
		}
		res.DeletedSeq = delResp.Seq
		return res, nil

	default:
		return ResolveResult{}, fmt.Errorf("unsupported strategy %q", opts.Strategy)
	}
}

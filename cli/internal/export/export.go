// Package export writes a drive's full retained history to a local directory in the
// clanker-drive export format (docs/export-format.md): manifest.json, versions.ndjson and
// content-addressed blobs. Runs are resumable: an interrupted or repeated run continues from the
// manifest's through_seq, and a rerun of a complete export fetches only versions written since.
package export

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"clanker-drive/internal/client"
	kbsync "clanker-drive/internal/sync"
)

const (
	Format        = "clanker-drive-export"
	FormatVersion = 1

	ManifestFile = "manifest.json"
	VersionsFile = "versions.ndjson"
	BlobsDir     = "blobs"
	partialDir   = ".partial"
	lockFile     = ".lock"

	pageLimit    = 500
	pageMaxBytes = 2 * 1024 * 1024
)

// Source identifies the drive an export was taken from. A rerun must match it.
type Source struct {
	URL          string   `json:"url"`
	DriveID      string   `json:"drive_id"`
	PathPrefixes []string `json:"path_prefixes,omitempty"`
}

// Manifest is manifest.json.
type Manifest struct {
	Format        string `json:"format"`
	FormatVersion int    `json:"format_version"`
	Source        Source `json:"source"`
	Exporter      string `json:"exporter,omitempty"`
	CreatedAt     string `json:"created_at"`
	UpdatedAt     string `json:"updated_at"`
	// Complete is true when, at UpdatedAt, every retained version up to ThroughSeq is present and
	// ThroughSeq was the drive's latest seq.
	Complete bool `json:"complete"`
	// ThroughSeq: every retained version with seq <= ThroughSeq is in versions.ndjson.
	ThroughSeq   int64 `json:"through_seq"`
	VersionCount int64 `json:"version_count"`
	BlobCount    int64 `json:"blob_count"`
	BlobBytes    int64 `json:"blob_bytes"`
	// VersionsBytes is the length of versions.ndjson this manifest covers. Bytes past it are
	// from an interrupted run and are discarded on resume; importers can ignore this field.
	VersionsBytes int64 `json:"versions_bytes"`
}

// Version is one line of versions.ndjson.
type Version struct {
	Seq         int64  `json:"seq"`
	Path        string `json:"path"`
	Op          string `json:"op"` // "put" or "delete"
	SHA256      string `json:"sha256,omitempty"`
	Size        int64  `json:"size"`
	ContentType string `json:"content_type,omitempty"`
	UpdatedAt   string `json:"updated_at"`
	UpdatedBy   string `json:"updated_by"`
}

const (
	OpPut    = "put"
	OpDelete = "delete"
)

// Options configures Run.
type Options struct {
	Dir       string
	ServerURL string
	Exporter  string
	// Verify re-hashes every blob already on disk instead of trusting files written by earlier runs.
	Verify      bool
	Concurrency int
	// Progress, if set, is called after each committed page.
	Progress func(Manifest, int64 /* latest seq */)
}

// Result summarises a run.
type Result struct {
	Manifest    Manifest `json:"manifest"`
	NewVersions int64    `json:"new_versions"`
	NewBlobs    int64    `json:"new_blobs"`
	NewBytes    int64    `json:"new_blob_bytes"`
	Dir         string   `json:"dir"`
}

// BlobPath returns where a blob with the given sha256 lives inside an export directory.
func BlobPath(dir, sha string) string {
	return filepath.Join(dir, BlobsDir, sha[:2], sha)
}

type exporter struct {
	api  *client.Client
	opts Options
	dir  string

	manifest Manifest
	// blobs maps every sha256 referenced by committed versions to its size.
	blobs map[string]int64

	// checked holds blobs hashed or written during this run (under mu).
	checked      map[string]bool
	usePresigned bool
	newBlobs     int64
	newBytes     int64
	mu           sync.Mutex
}

// Run exports (or continues exporting) the drive behind api into opts.Dir.
func Run(ctx context.Context, api *client.Client, opts Options) (Result, error) {
	if opts.Dir == "" {
		return Result{}, errors.New("export directory is required")
	}
	if opts.Concurrency <= 0 {
		opts.Concurrency = 4
	}
	dir, err := filepath.Abs(opts.Dir)
	if err != nil {
		return Result{}, err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return Result{}, err
	}
	lock, err := kbsync.AcquireNamedLock(dir, lockFile, true)
	if err != nil {
		return Result{}, fmt.Errorf("another export is running in %s: %w", dir, err)
	}
	// The lock file stays: deleting it would let a run that opened it before the delete and a run
	// that creates a new one both hold "the" lock.
	defer func() { _ = lock.Close() }()

	e := &exporter{api: api, opts: opts, dir: dir, blobs: map[string]int64{}, checked: map[string]bool{}}
	if err := e.load(); err != nil {
		return Result{}, err
	}
	if caps, err := api.Capabilities(ctx); err == nil {
		e.usePresigned = caps.DirectUpload
	}
	startVersions := e.manifest.VersionCount
	if err := e.loop(ctx); err != nil {
		return Result{}, err
	}
	if err := e.checkBlobs(); err != nil {
		return Result{}, err
	}
	_ = os.RemoveAll(filepath.Join(dir, partialDir))
	return Result{
		Manifest:    e.manifest,
		NewVersions: e.manifest.VersionCount - startVersions,
		NewBlobs:    e.newBlobs,
		NewBytes:    e.newBytes,
		Dir:         dir,
	}, nil
}

// load reads an existing manifest and the committed part of versions.ndjson, discarding any
// tail an interrupted run appended after its last manifest write.
func (e *exporter) load() error {
	raw, err := os.ReadFile(filepath.Join(e.dir, ManifestFile))
	if errors.Is(err, os.ErrNotExist) {
		entries, rErr := os.ReadDir(e.dir)
		if rErr != nil {
			return rErr
		}
		for _, ent := range entries {
			if ent.Name() != lockFile {
				return fmt.Errorf("%s is not empty and has no %s; export into a new or empty directory", e.dir, ManifestFile)
			}
		}
		return nil
	}
	if err != nil {
		return err
	}
	if err := json.Unmarshal(raw, &e.manifest); err != nil {
		return fmt.Errorf("read %s: %w", ManifestFile, err)
	}
	if e.manifest.Format != Format {
		return fmt.Errorf("%s: not a clanker-drive export (format %q)", ManifestFile, e.manifest.Format)
	}
	if e.manifest.FormatVersion != FormatVersion {
		return fmt.Errorf("%s: export format version %d is not supported by this CLI (want %d)", ManifestFile, e.manifest.FormatVersion, FormatVersion)
	}

	vpath := filepath.Join(e.dir, VersionsFile)
	f, err := os.OpenFile(vpath, os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	if st.Size() < e.manifest.VersionsBytes {
		return fmt.Errorf("%s is shorter than %s records (%d < %d bytes); the export is damaged", VersionsFile, ManifestFile, st.Size(), e.manifest.VersionsBytes)
	}
	if st.Size() > e.manifest.VersionsBytes {
		if err := f.Truncate(e.manifest.VersionsBytes); err != nil {
			return err
		}
	}
	var count int64
	var lastSeq int64
	sc := bufio.NewScanner(io.LimitReader(f, e.manifest.VersionsBytes))
	sc.Buffer(make([]byte, 64*1024), 16*1024*1024)
	for sc.Scan() {
		var v Version
		if err := json.Unmarshal(sc.Bytes(), &v); err != nil {
			return fmt.Errorf("%s line %d: %w", VersionsFile, count+1, err)
		}
		if v.Seq <= lastSeq {
			return fmt.Errorf("%s line %d: seq %d is not after %d", VersionsFile, count+1, v.Seq, lastSeq)
		}
		lastSeq = v.Seq
		count++
		if v.Op == OpPut {
			e.blobs[v.SHA256] = v.Size
		}
	}
	if err := sc.Err(); err != nil {
		return err
	}
	if count != e.manifest.VersionCount {
		return fmt.Errorf("%s has %d versions but %s records %d; the export is damaged", VersionsFile, count, ManifestFile, e.manifest.VersionCount)
	}
	return nil
}

// loop pages through the drive's versions from the manifest's cursor. With Verify it starts over
// from seq 0 so every blob is re-hashed (and fetched again if damaged or missing), while lines
// already in versions.ndjson are not appended twice.
func (e *exporter) loop(ctx context.Context) error {
	first := true
	after := e.manifest.ThroughSeq
	if e.opts.Verify {
		after = 0
	}
	for {
		page, err := e.api.ExportVersions(ctx, after, pageLimit, pageMaxBytes)
		if err != nil {
			var apiErr *client.APIError
			if errors.As(err, &apiErr) && apiErr.Status == 404 && first {
				return fmt.Errorf("this server does not support export (no /v1/export/versions); upgrade the server: %w", err)
			}
			return err
		}
		if page.Format != Format || page.FormatVersion != FormatVersion {
			return fmt.Errorf("server export format %q v%d is not supported by this CLI (want %s v%d)", page.Format, page.FormatVersion, Format, FormatVersion)
		}
		if first {
			if err := e.checkSource(page); err != nil {
				return err
			}
			first = false
		}
		if page.NextAfter < after {
			return fmt.Errorf("server cursor went backwards (%d < %d)", page.NextAfter, after)
		}
		lines, err := e.fetchBlobs(ctx, after, page.Versions)
		if err != nil {
			return err
		}
		// Only versions past the committed cursor are new (they all are, unless Verify rewinds).
		fresh := lines[:0]
		for _, l := range lines {
			if l.Seq > e.manifest.ThroughSeq {
				fresh = append(fresh, l)
			}
		}
		if page.NextAfter >= e.manifest.ThroughSeq {
			if err := e.commit(fresh, page); err != nil {
				return err
			}
		}
		after = page.NextAfter
		if e.opts.Progress != nil {
			e.opts.Progress(e.manifest, page.LatestSeq)
		}
		if !page.HasMore {
			return nil
		}
	}
}

func (e *exporter) checkSource(page client.ExportVersionsPage) error {
	src := Source{URL: strings.TrimRight(e.opts.ServerURL, "/"), DriveID: page.DriveID, PathPrefixes: page.PathPrefixes}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if e.manifest.Format == "" {
		e.manifest = Manifest{
			Format:        Format,
			FormatVersion: FormatVersion,
			Source:        src,
			Exporter:      e.opts.Exporter,
			CreatedAt:     now,
			UpdatedAt:     now,
		}
		return e.writeManifest()
	}
	old := e.manifest.Source
	if old.DriveID != src.DriveID || old.URL != src.URL || !slices.Equal(old.PathPrefixes, src.PathPrefixes) {
		return fmt.Errorf("%s holds an export of drive %q at %s (paths %v), not drive %q at %s (paths %v); use a new directory",
			e.dir, old.DriveID, old.URL, old.PathPrefixes, src.DriveID, src.URL, src.PathPrefixes)
	}
	return nil
}

// fetchBlobs makes sure every put version's bytes are on disk and verified, and returns the
// versions.ndjson lines for the page.
func (e *exporter) fetchBlobs(ctx context.Context, after int64, versions []client.ExportVersion) ([]Version, error) {
	lines := make([]Version, 0, len(versions))
	type job struct {
		v       client.ExportVersion
		content *string
	}
	jobs := map[string]job{}
	var order []string
	prev := after
	for _, v := range versions {
		if v.Seq <= prev {
			return nil, fmt.Errorf("server returned seq %d after %d; versions must be in ascending seq order", v.Seq, prev)
		}
		prev = v.Seq
		if v.Path == "" {
			return nil, fmt.Errorf("server returned a version with no path at seq %d", v.Seq)
		}
		line := Version{Seq: v.Seq, Path: v.Path, UpdatedAt: v.UpdatedAt, UpdatedBy: v.UpdatedBy}
		if v.Deleted {
			line.Op = OpDelete
			lines = append(lines, line)
			continue
		}
		sha := strings.ToLower(v.Hash)
		if !isSHA256Hex(sha) {
			return nil, fmt.Errorf("%s@%d: invalid sha256 %q", v.Path, v.Seq, v.Hash)
		}
		if v.Size < 0 {
			return nil, fmt.Errorf("%s@%d: invalid size %d", v.Path, v.Seq, v.Size)
		}
		line.Op = OpPut
		line.SHA256 = sha
		line.Size = v.Size
		line.ContentType = v.ContentType
		lines = append(lines, line)
		if size, ok := e.blobs[sha]; ok {
			if size != v.Size {
				return nil, fmt.Errorf("%s@%d: sha256 %s has size %d, earlier versions say %d", v.Path, v.Seq, sha, v.Size, size)
			}
			if !e.opts.Verify {
				continue
			}
		}
		if _, ok := jobs[sha]; !ok || (jobs[sha].content == nil && v.Content != nil) {
			if !ok {
				order = append(order, sha)
			}
			jobs[sha] = job{v: v, content: v.Content}
		}
	}

	sem := make(chan struct{}, e.opts.Concurrency)
	var wg sync.WaitGroup
	var firstErr error
	var errMu sync.Mutex
	for _, sha := range order {
		j := jobs[sha]
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			if err := e.ensureBlob(ctx, sha, j.v, j.content); err != nil {
				errMu.Lock()
				if firstErr == nil {
					firstErr = fmt.Errorf("%s@%d: %w", j.v.Path, j.v.Seq, err)
				}
				errMu.Unlock()
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	for _, sha := range order {
		e.blobs[sha] = jobs[sha].v.Size
	}
	return lines, nil
}

// ensureBlob writes a verified blob unless one is already on disk (re-hashed with --verify).
func (e *exporter) ensureBlob(ctx context.Context, sha string, v client.ExportVersion, content *string) error {
	dst := BlobPath(e.dir, sha)
	if st, err := os.Stat(dst); err == nil {
		if st.Size() == v.Size && (!e.opts.Verify || hashFile(dst) == sha) {
			if e.opts.Verify {
				e.mu.Lock()
				e.checked[sha] = true
				e.mu.Unlock()
			}
			return nil
		}
		// Damaged or wrong blob on disk: replace it.
	}
	stageDir := filepath.Join(e.dir, partialDir)
	if err := os.MkdirAll(stageDir, 0o755); err != nil {
		return err
	}
	stagePath := filepath.Join(stageDir, sha)
	stage, err := os.OpenFile(stagePath, os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		return err
	}
	ok := false
	defer func() {
		_ = stage.Close()
		if !ok {
			// Keep partial R2 downloads for a ranged resume; inline content is cheap to rewrite.
			if content != nil {
				_ = os.Remove(stagePath)
			}
		}
	}()

	var n int64
	var got string
	if content != nil {
		data := []byte(*content)
		if err := stage.Truncate(0); err != nil {
			return err
		}
		if _, err := stage.WriteAt(data, 0); err != nil {
			return err
		}
		sum := sha256.Sum256(data)
		n, got = int64(len(data)), hex.EncodeToString(sum[:])
	} else {
		maxBytes := v.Size
		if maxBytes <= 0 {
			maxBytes = 1
		}
		n, got, err = e.api.DownloadBlobResumable(ctx, sha, v.Size, stage, e.usePresigned, maxBytes)
		if err != nil {
			return fmt.Errorf("download blob %s: %w", sha, err)
		}
	}
	if got != sha {
		_ = stage.Truncate(0)
		return fmt.Errorf("sha256 mismatch: expected %s, got %s", sha, got)
	}
	if n != v.Size {
		_ = stage.Truncate(0)
		return fmt.Errorf("size mismatch: expected %d bytes, got %d", v.Size, n)
	}
	if err := stage.Sync(); err != nil {
		return err
	}
	if err := stage.Close(); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	if err := os.Rename(stagePath, dst); err != nil {
		return err
	}
	ok = true
	e.mu.Lock()
	e.checked[sha] = true
	e.newBlobs++
	e.newBytes += n
	e.mu.Unlock()
	return nil
}

// commit appends a page's lines to versions.ndjson, then records them in the manifest. A crash
// between the two leaves an uncommitted tail that the next run truncates.
func (e *exporter) commit(lines []Version, page client.ExportVersionsPage) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	for _, l := range lines {
		if err := enc.Encode(l); err != nil {
			return err
		}
	}
	if buf.Len() > 0 {
		f, err := os.OpenFile(filepath.Join(e.dir, VersionsFile), os.O_WRONLY|os.O_CREATE, 0o644)
		if err != nil {
			return err
		}
		if _, err := f.WriteAt(buf.Bytes(), e.manifest.VersionsBytes); err != nil {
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
	}
	e.manifest.VersionsBytes += int64(buf.Len())
	e.manifest.VersionCount += int64(len(lines))
	e.manifest.ThroughSeq = page.NextAfter
	e.manifest.Complete = !page.HasMore
	e.manifest.BlobCount = int64(len(e.blobs))
	var total int64
	for _, s := range e.blobs {
		total += s
	}
	e.manifest.BlobBytes = total
	e.manifest.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return e.writeManifest()
}

func (e *exporter) writeManifest() error {
	raw, err := json.MarshalIndent(e.manifest, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp := filepath.Join(e.dir, ManifestFile+".tmp")
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}
	if _, err := f.Write(raw); err != nil {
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
	return os.Rename(tmp, filepath.Join(e.dir, ManifestFile))
}

// checkBlobs confirms every blob versions.ndjson references is on disk at its recorded size and,
// with Verify, re-hashes the ones this run's walk did not reach: blobs of versions the server has
// pruned since they were exported, which no rerun can fetch again.
func (e *exporter) checkBlobs() error {
	var missing, lost []string
	for sha, size := range e.blobs {
		if e.checked[sha] {
			continue
		}
		path := BlobPath(e.dir, sha)
		st, err := os.Stat(path)
		bad := err != nil || st.Size() != size || (e.opts.Verify && hashFile(path) != sha)
		if !bad {
			continue
		}
		if e.opts.Verify {
			lost = append(lost, sha)
		} else {
			missing = append(missing, sha)
		}
	}
	if len(lost) > 0 {
		return fmt.Errorf("blobs damaged or missing, and the server no longer has their versions (pruned since they were exported), so they cannot be fetched again: %s. This export has lost those versions' bytes; to get a clean export of the history the server still has, export into a new directory", listShas(lost))
	}
	if len(missing) > 0 {
		return fmt.Errorf("blobs missing or the wrong size: %s; rerun with --verify to fetch them again", listShas(missing))
	}
	return nil
}

func listShas(shas []string) string {
	slices.Sort(shas)
	if len(shas) > 5 {
		shas = append(shas[:5], fmt.Sprintf("and %d more", len(shas)-5))
	}
	return strings.Join(shas, ", ")
}

func hashFile(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func isSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

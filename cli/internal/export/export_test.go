package export

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"

	"clanker-drive/internal/client"
	kbsync "clanker-drive/internal/sync"
)

func sha(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// fakeDrive serves /v1/health, /v1/export/versions and /v1/blob/<sha> from memory.
type fakeDrive struct {
	mu       sync.Mutex
	driveID  string
	prefixes []string
	versions []client.ExportVersion
	blobs    map[string][]byte
	// failBlobAfter makes the blob endpoint fail once this many blobs were served (0 = never).
	failBlobAfter int
	blobServed    int
	corrupt       map[string]bool
	exportCalls   int
}

func newFakeDrive() *fakeDrive {
	return &fakeDrive{driveID: "drv_1", blobs: map[string][]byte{}, corrupt: map[string]bool{}}
}

func (d *fakeDrive) seq() int64 {
	if len(d.versions) == 0 {
		return 0
	}
	return d.versions[len(d.versions)-1].Seq
}

func (d *fakeDrive) putText(path, content, by string) {
	c := content
	d.versions = append(d.versions, client.ExportVersion{
		Seq: d.seq() + 1, Path: path, Hash: sha([]byte(content)), Size: int64(len(content)),
		ContentType: "text/markdown", Storage: "inline", UpdatedAt: "2026-12-01T00:00:00Z", UpdatedBy: by, Content: &c,
	})
}

func (d *fakeDrive) putBlob(path string, data []byte) {
	h := sha(data)
	d.blobs[h] = data
	d.versions = append(d.versions, client.ExportVersion{
		Seq: d.seq() + 1, Path: path, Hash: h, Size: int64(len(data)),
		ContentType: "application/octet-stream", Storage: "r2", UpdatedAt: "2026-12-01T00:00:01Z", UpdatedBy: "bin",
	})
}

func (d *fakeDrive) del(path string) {
	d.versions = append(d.versions, client.ExportVersion{
		Seq: d.seq() + 1, Path: path, Deleted: true, Storage: "inline", UpdatedAt: "2026-12-01T00:00:02Z", UpdatedBy: "rm",
	})
}

func (d *fakeDrive) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	d.mu.Lock()
	defer d.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.URL.Path == "/v1/health":
		_ = json.NewEncoder(w).Encode(map[string]any{"blob_storage": true, "direct_upload": false, "latest_seq": d.seq()})
	case r.URL.Path == "/v1/export/versions":
		d.exportCalls++
		after, _ := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
		limit := 2 // small pages so tests cover paging
		var out []client.ExportVersion
		next := after
		more := false
		for _, v := range d.versions {
			if v.Seq <= after {
				continue
			}
			if len(out) == limit {
				more = true
				break
			}
			out = append(out, v)
			next = v.Seq
		}
		if !more {
			next = max(next, d.seq())
		}
		_ = json.NewEncoder(w).Encode(client.ExportVersionsPage{
			Format: Format, FormatVersion: FormatVersion, DriveID: d.driveID, PathPrefixes: d.prefixes,
			Versions: out, NextAfter: next, HasMore: more, LatestSeq: d.seq(),
		})
	case strings.HasPrefix(r.URL.Path, "/v1/blob/"):
		h := strings.TrimPrefix(r.URL.Path, "/v1/blob/")
		data, ok := d.blobs[h]
		if !ok {
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"error":{"code":"blob_not_found","message":"nope"}}`))
			return
		}
		if d.failBlobAfter > 0 && d.blobServed >= d.failBlobAfter {
			w.WriteHeader(500)
			_, _ = w.Write([]byte(`{"error":{"code":"boom","message":"injected"}}`))
			return
		}
		d.blobServed++
		if d.corrupt[h] {
			data = append([]byte("x"), data[1:]...)
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(data)
	default:
		w.WriteHeader(404)
		_, _ = w.Write([]byte(`{"error":{"code":"not_found","message":"no route"}}`))
	}
}

func seeded() *fakeDrive {
	d := newFakeDrive()
	d.putText("notes/a.md", "one", "alice")
	d.putText("notes/a.md", "two", "bob")
	d.putBlob("img/logo.png", []byte{0x89, 'P', 'N', 'G', 0, 1, 2, 3})
	d.del("notes/a.md")
	d.putText("notes/b.md", "two", "carol") // same bytes as a.md@2: stored once
	d.putBlob("img/big.bin", []byte(strings.Repeat("\x00\xff", 5000)))
	d.putText("empty.txt", "", "alice")
	return d
}

func run(t *testing.T, srv *httptest.Server, dir string, verify bool) (Result, error) {
	t.Helper()
	return Run(context.Background(), client.New(srv.URL, "tok"), Options{Dir: dir, ServerURL: srv.URL, Exporter: "test", Verify: verify, Concurrency: 2})
}

func readVersions(t *testing.T, dir string) []Version {
	t.Helper()
	f, err := os.Open(filepath.Join(dir, VersionsFile))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var out []Version
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		var v Version
		if err := json.Unmarshal(sc.Bytes(), &v); err != nil {
			t.Fatalf("bad line %.80q: %v", sc.Text(), err)
		}
		out = append(out, v)
	}
	return out
}

func readManifest(t *testing.T, dir string) Manifest {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, ManifestFile))
	if err != nil {
		t.Fatal(err)
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

// assertMatches checks the export holds exactly the drive's versions, with every blob's bytes.
func assertMatches(t *testing.T, d *fakeDrive, dir string) {
	t.Helper()
	got := readVersions(t, dir)
	if len(got) != len(d.versions) {
		t.Fatalf("got %d versions, want %d", len(got), len(d.versions))
	}
	hashes := map[string]bool{}
	for i, want := range d.versions {
		g := got[i]
		if g.Seq != want.Seq || g.Path != want.Path || g.UpdatedAt != want.UpdatedAt || g.UpdatedBy != want.UpdatedBy {
			t.Fatalf("version %d: got %+v, want %+v", i, g, want)
		}
		if want.Deleted {
			if g.Op != OpDelete || g.SHA256 != "" || g.Size != 0 {
				t.Fatalf("version %d: want delete, got %+v", i, g)
			}
			continue
		}
		if g.Op != OpPut || g.SHA256 != want.Hash || g.Size != want.Size || g.ContentType != want.ContentType {
			t.Fatalf("version %d: got %+v, want %+v", i, g, want)
		}
		data, err := os.ReadFile(BlobPath(dir, g.SHA256))
		if err != nil {
			t.Fatalf("blob for %s@%d: %v", g.Path, g.Seq, err)
		}
		if sha(data) != g.SHA256 {
			t.Fatalf("blob %s has wrong bytes", g.SHA256)
		}
		hashes[g.SHA256] = true
	}
	m := readManifest(t, dir)
	if !m.Complete || m.ThroughSeq != d.seq() || m.VersionCount != int64(len(d.versions)) || m.BlobCount != int64(len(hashes)) {
		t.Fatalf("manifest %+v does not match drive (seq %d, %d versions, %d blobs)", m, d.seq(), len(d.versions), len(hashes))
	}
	if m.Format != Format || m.FormatVersion != FormatVersion || m.Source.DriveID != d.driveID {
		t.Fatalf("manifest header %+v", m)
	}
	if _, err := os.Stat(filepath.Join(dir, partialDir)); !os.IsNotExist(err) {
		t.Fatalf("staging dir left behind: %v", err)
	}
}

func TestExportWritesEveryVersionAndBlob(t *testing.T) {
	d := seeded()
	srv := httptest.NewServer(d)
	defer srv.Close()
	dir := t.TempDir()

	res, err := run(t, srv, dir, false)
	if err != nil {
		t.Fatal(err)
	}
	assertMatches(t, d, dir)
	if res.NewVersions != 7 || res.NewBlobs != 5 {
		t.Fatalf("result %+v", res)
	}
	// Blobs dedupe: "two" is referenced by two versions but stored once.
	entries, _ := filepath.Glob(filepath.Join(dir, BlobsDir, "*", "*"))
	if len(entries) != 5 {
		t.Fatalf("want 5 blob files, got %d: %v", len(entries), entries)
	}
}

func TestExportResumesAfterInterruptionWithoutDuplicates(t *testing.T) {
	d := seeded()
	d.failBlobAfter = 1 // the second R2 blob fails
	srv := httptest.NewServer(d)
	defer srv.Close()
	dir := t.TempDir()

	if _, err := run(t, srv, dir, false); err == nil || !strings.Contains(err.Error(), "img/big.bin") {
		t.Fatalf("want failure naming img/big.bin, got %v", err)
	}
	m := readManifest(t, dir)
	if m.Complete || m.ThroughSeq == 0 || m.ThroughSeq >= d.seq() {
		t.Fatalf("partial manifest %+v", m)
	}
	// A crash between appending lines and writing the manifest leaves a tail; resume drops it.
	f, _ := os.OpenFile(filepath.Join(dir, VersionsFile), os.O_APPEND|os.O_WRONLY, 0o644)
	// Longer than what the resumed run writes, so overwriting in place would not hide it.
	_, _ = f.WriteString(`{"seq":999,"path":"torn` + strings.Repeat("x", 8192))
	_ = f.Close()

	d.mu.Lock()
	d.failBlobAfter = 0
	d.mu.Unlock()
	res, err := run(t, srv, dir, false)
	if err != nil {
		t.Fatal(err)
	}
	assertMatches(t, d, dir)
	if res.NewVersions != int64(len(d.versions))-m.VersionCount {
		t.Fatalf("resume re-exported old versions: %+v (had %d)", res, m.VersionCount)
	}
}

func TestExportRerunAddsOnlyNewVersions(t *testing.T) {
	d := seeded()
	srv := httptest.NewServer(d)
	defer srv.Close()
	dir := t.TempDir()
	if _, err := run(t, srv, dir, false); err != nil {
		t.Fatal(err)
	}
	d.mu.Lock()
	d.putText("notes/c.md", "three", "dave")
	d.del("notes/b.md")
	d.mu.Unlock()
	res, err := run(t, srv, dir, false)
	if err != nil {
		t.Fatal(err)
	}
	if res.NewVersions != 2 || res.NewBlobs != 1 {
		t.Fatalf("rerun result %+v", res)
	}
	assertMatches(t, d, dir)

	// Nothing new: a third run is a no-op.
	res, err = run(t, srv, dir, false)
	if err != nil || res.NewVersions != 0 || res.NewBlobs != 0 {
		t.Fatalf("no-op rerun: %+v, %v", res, err)
	}
}

func TestExportRejectsBlobWithWrongHash(t *testing.T) {
	d := seeded()
	d.corrupt[d.versions[2].Hash] = true
	srv := httptest.NewServer(d)
	defer srv.Close()
	dir := t.TempDir()
	_, err := run(t, srv, dir, false)
	if err == nil || !strings.Contains(err.Error(), "mismatch") {
		t.Fatalf("want hash mismatch, got %v", err)
	}
	if _, statErr := os.Stat(BlobPath(dir, d.versions[2].Hash)); !os.IsNotExist(statErr) {
		t.Fatal("corrupt blob was written")
	}
	if readManifest(t, dir).ThroughSeq >= d.versions[2].Seq {
		t.Fatal("cursor advanced past a version whose blob failed")
	}
}

func TestExportVerifyRepairsDamagedBlob(t *testing.T) {
	d := seeded()
	srv := httptest.NewServer(d)
	defer srv.Close()
	dir := t.TempDir()
	if _, err := run(t, srv, dir, false); err != nil {
		t.Fatal(err)
	}
	bin := BlobPath(dir, d.versions[5].Hash)
	text := BlobPath(dir, d.versions[0].Hash)
	data, _ := os.ReadFile(bin)
	data[0] ^= 0xff // same size, wrong bytes: only a re-hash notices
	_ = os.WriteFile(bin, data, 0o644)
	_ = os.Remove(text)

	// Without --verify, the missing blob is reported.
	if _, err := run(t, srv, dir, false); err == nil || !strings.Contains(err.Error(), "--verify") {
		t.Fatalf("want missing-blob error, got %v", err)
	}
	res, err := run(t, srv, dir, true)
	if err != nil {
		t.Fatal(err)
	}
	if res.NewVersions != 0 || res.NewBlobs != 2 {
		t.Fatalf("verify result %+v", res)
	}
	assertMatches(t, d, dir)
}

func TestExportRefusesForeignDirectories(t *testing.T) {
	d := seeded()
	srv := httptest.NewServer(d)
	defer srv.Close()

	busy := t.TempDir()
	_ = os.WriteFile(filepath.Join(busy, "notes.txt"), []byte("mine"), 0o644)
	if _, err := run(t, srv, busy, false); err == nil || !strings.Contains(err.Error(), "not empty") {
		t.Fatalf("want not-empty error, got %v", err)
	}

	dir := t.TempDir()
	if _, err := run(t, srv, dir, false); err != nil {
		t.Fatal(err)
	}
	d.mu.Lock()
	d.driveID = "drv_other"
	d.mu.Unlock()
	if _, err := run(t, srv, dir, false); err == nil || !strings.Contains(err.Error(), "new directory") {
		t.Fatalf("want source mismatch, got %v", err)
	}
}

func TestExportReportsServerWithoutExport(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(404)
		_, _ = w.Write([]byte(`{"error":{"code":"not_found","message":"no route"}}`))
	}))
	defer srv.Close()
	_, err := run(t, srv, t.TempDir(), false)
	if err == nil || !strings.Contains(err.Error(), "does not support export") {
		t.Fatalf("got %v", err)
	}
}

func TestExportVerifyChecksBlobsOfPrunedVersions(t *testing.T) {
	d := seeded()
	srv := httptest.NewServer(d)
	defer srv.Close()
	dir := t.TempDir()
	if _, err := run(t, srv, dir, false); err != nil {
		t.Fatal(err)
	}
	// The server prunes notes/a.md@1 ("one") and GCs its blob; the export keeps both.
	pruned := d.versions[0]
	d.mu.Lock()
	d.versions = d.versions[1:]
	d.mu.Unlock()

	// Intact, it still verifies.
	if _, err := run(t, srv, dir, true); err != nil {
		t.Fatalf("verify with an intact pruned blob: %v", err)
	}
	// Damaged at the same size, only a re-hash notices, and it cannot be fetched again.
	_ = os.WriteFile(BlobPath(dir, pruned.Hash), []byte("ONE"), 0o644)
	_, err := run(t, srv, dir, true)
	if err == nil || !strings.Contains(err.Error(), "pruned") || !strings.Contains(err.Error(), pruned.Hash) {
		t.Fatalf("want pruned-blob error naming %s, got %v", pruned.Hash, err)
	}
}

func TestExportLockKeepsConcurrentRunsOut(t *testing.T) {
	d := seeded()
	srv := httptest.NewServer(d)
	defer srv.Close()
	dir := t.TempDir()
	if _, err := run(t, srv, dir, false); err != nil {
		t.Fatal(err)
	}
	// The lock file stays after a run, so every run locks the same file.
	if _, err := os.Stat(filepath.Join(dir, lockFile)); err != nil {
		t.Fatalf("lock file removed: %v", err)
	}
	held, err := kbsync.AcquireNamedLock(dir, lockFile, true)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if _, err := run(t, srv, dir, false); err == nil || !strings.Contains(err.Error(), "another export") {
		t.Fatalf("want lock refusal, got %v", err)
	}
}

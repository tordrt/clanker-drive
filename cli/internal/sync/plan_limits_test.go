package sync

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"clanker-drive/internal/client"
)

func TestPushSkipsQuotaAndTooLargePerFile(t *testing.T) {
	ms, srv := newMockServerOpts(false)
	defer srv.Close()
	ms.rejectPut = func(path, content string, _ *int64) (int, string) {
		switch {
		case path == "big-new.md":
			return 402, "quota_exceeded"
		case path == "huge.md":
			return 413, "file_too_large"
		}
		return 0, ""
	}

	dir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "t"), dir, t.TempDir(), "laptop")
	if err != nil {
		t.Fatal(err)
	}
	// "a-" sorts before "big-new.md" and "z-" after it, so the pass must continue past the 402.
	_ = os.WriteFile(filepath.Join(dir, "a-small.md"), []byte("a\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "big-new.md"), []byte(strings.Repeat("x", 100)), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "huge.md"), []byte("h\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "z-even-bigger.md"), []byte(strings.Repeat("y", 200)), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "z-small.md"), []byte("z\n"), 0o644)

	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatalf("plan-limit errors must not abort the pass: %v", err)
	}
	ms.mu.Lock()
	_, haveA := ms.files["a-small.md"]
	_, haveZ := ms.files["z-small.md"]
	_, haveBig := ms.files["big-new.md"]
	_, haveBigger := ms.files["z-even-bigger.md"]
	ms.mu.Unlock()
	if !haveA || !haveZ {
		t.Fatalf("small files must upload despite earlier quota errors (skipped=%v)", sum.Skipped)
	}
	if haveBig {
		t.Fatalf("big-new.md must not be stored")
	}
	if !IsStorageFullSkip(sum.Skipped["big-new.md"]) {
		t.Errorf("big-new.md skip = %q", sum.Skipped["big-new.md"])
	}
	if !IsPlanFileLimitSkip(sum.Skipped["huge.md"]) {
		t.Errorf("huge.md skip = %q", sum.Skipped["huge.md"])
	}
	// A larger new file than one that already hit the quota is skipped without another upload attempt.
	if haveBigger || !IsStorageFullSkip(sum.Skipped["z-even-bigger.md"]) {
		t.Errorf("z-even-bigger.md should be skipped as storage full, got %q", sum.Skipped["z-even-bigger.md"])
	}
	if _, tracked := eng.Manifest.Files["big-new.md"]; tracked {
		t.Errorf("skipped file must stay untracked so it retries next pass")
	}

	// Space freed: next pass uploads the skipped files and clears the skip entries.
	ms.mu.Lock()
	ms.rejectPut = nil
	ms.mu.Unlock()
	sum, err = eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.Skipped) != 0 {
		t.Fatalf("expected no skips after space was freed, got %v", sum.Skipped)
	}
	ms.mu.Lock()
	_, haveBig = ms.files["big-new.md"]
	ms.mu.Unlock()
	if !haveBig {
		t.Fatalf("big-new.md should upload once space is available")
	}
}

// A resurrect upload (remote deleted while edited locally) refused for quota is a per-file
// skip too, not a pass error.
func TestResurrectUploadQuotaIsPerFileSkip(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()
	dir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "t"), dir, t.TempDir(), "laptop")
	if err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, "note.md"), []byte("v1\n"), 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	ms.mu.Lock()
	// Tombstone note.md just as the edit is pushed, so the 409 sends it down the resurrect path.
	ms.onPut = func(s *mockServer, path string, baseSeq *int64) {
		if path == "note.md" && baseSeq != nil && *baseSeq > 0 {
			s.seq++
			s.files["note.md"] = client.FileRecord{FileMeta: client.FileMeta{Path: "note.md", Seq: s.seq, Deleted: true}}
		}
	}
	ms.rejectPut = func(path, _ string, baseSeq *int64) (int, string) {
		if path == "note.md" && baseSeq != nil && *baseSeq == 0 {
			return 402, "quota_exceeded"
		}
		return 0, ""
	}
	ms.mu.Unlock()
	_ = os.WriteFile(filepath.Join(dir, "note.md"), []byte("local edit\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "z-other.md"), []byte("z\n"), 0o644)

	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatalf("quota refusal on resurrect must not abort the pass: %v", err)
	}
	if !IsStorageFullSkip(sum.Skipped["note.md"]) {
		t.Fatalf("note.md skip = %q", sum.Skipped["note.md"])
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "note.md")); string(got) != "local edit\n" {
		t.Fatalf("local edit lost: %q", got)
	}
	ms.mu.Lock()
	_, haveOther := ms.files["z-other.md"]
	ms.mu.Unlock()
	if !haveOther {
		t.Fatalf("later files must still upload")
	}
}

// A merged upload after a push-side 409 that is refused for quota is a per-file skip too.
func TestPushMergeUploadQuotaIsPerFileSkip(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()
	dir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "t"), dir, t.TempDir(), "laptop")
	if err != nil {
		t.Fatal(err)
	}
	base := "line1\nline2\nline3\nline4\nline5\nline6\nline7\n"
	remote := "LINE1-R\nline2\nline3\nline4\nline5\nline6\nline7\n"
	local := "line1\nline2\nline3\nline4\nline5\nline6\nLINE7-LOCAL\n"
	_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(base), 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	ms.mu.Lock()
	ms.seq++
	rSeq := ms.seq
	rec := client.FileRecord{
		FileMeta: client.FileMeta{Path: "doc.md", Hash: SHA256Hex([]byte(remote)), Size: int64(len(remote)), Seq: rSeq},
		Content:  remote,
	}
	ms.files["doc.md"] = rec
	ms.recordVersionLocked(rec)
	ms.rejectPut = func(path, _ string, baseSeq *int64) (int, string) {
		if path == "doc.md" && baseSeq != nil && *baseSeq == rSeq {
			return 402, "quota_exceeded"
		}
		return 0, ""
	}
	ms.mu.Unlock()
	_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(local), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "z-other.md"), []byte("z\n"), 0o644)

	sum, err := eng.PushPaths(context.Background(), []string{"doc.md", "z-other.md"})
	if err != nil {
		t.Fatalf("quota refusal of the merged upload must not abort the pass: %v", err)
	}
	if !IsStorageFullSkip(eng.Skipped["doc.md"]) {
		t.Fatalf("doc.md skip = %q (sum %+v, ops %v)", eng.Skipped["doc.md"], sum, ms.ops)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "doc.md")); !strings.Contains(string(got), "LINE7-LOCAL") {
		t.Fatalf("local edit lost: %q", got)
	}
	ms.mu.Lock()
	_, haveOther := ms.files["z-other.md"]
	ms.mu.Unlock()
	if !haveOther {
		t.Fatalf("later files must still upload")
	}
}

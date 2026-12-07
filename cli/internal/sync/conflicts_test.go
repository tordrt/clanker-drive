package sync

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"clanker-drive/internal/client"
)

func seedMockInline(ms *mockServer, path, content string) {
	ms.mu.Lock()
	defer ms.mu.Unlock()
	ms.seq++
	ms.files[path] = client.FileRecord{
		FileMeta: client.FileMeta{
			Path:        path,
			Hash:        SHA256Hex([]byte(content)),
			Size:        int64(len(content)),
			Seq:         ms.seq,
			Storage:     "inline",
			ContentType: "text/plain; charset=utf-8",
			UpdatedAt:   time.Now().UTC().Format(time.RFC3339),
			UpdatedBy:   "remote",
		},
		Content: content,
	}
}

func seedMockBinary(ms *mockServer, path string, data []byte, ct string) {
	ms.mu.Lock()
	defer ms.mu.Unlock()
	ms.seq++
	h := SHA256Hex(data)
	ms.blobs[h] = append([]byte(nil), data...)
	ms.files[path] = client.FileRecord{
		FileMeta: client.FileMeta{
			Path:        path,
			Hash:        h,
			Size:        int64(len(data)),
			Seq:         ms.seq,
			Storage:     "r2",
			ContentType: ct,
			UpdatedAt:   time.Now().UTC().Format(time.RFC3339),
			UpdatedBy:   "remote",
		},
	}
}

func TestManifestConflictProvenanceAndPrune(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "tok"), dir, stateDir, "mac-pro")
	if err != nil {
		t.Fatal(err)
	}
	fixed := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	eng.Now = func() time.Time { return fixed }

	// Seed a dotfile `.env` (a case where filename parsing alone is ambiguous!)
	seedMockInline(ms, ".env", "REMOTE=v1\n")
	if _, err := eng.SyncAllLocked(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Diverge both locally and remotely.
	if err := os.WriteFile(filepath.Join(dir, ".env"), []byte("LOCAL=dirty\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	seedMockInline(ms, ".env", "REMOTE=v2\n")

	sum, err := eng.SyncAllLocked(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.Conflicts) != 1 {
		t.Fatalf("expected 1 conflict, got %v", sum.Conflicts)
	}
	cPath := sum.Conflicts[0]

	// Manifest must preserve exact canonical path `.env`.
	m, err := LoadManifest(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	meta, ok := m.Conflicts[cPath]
	if !ok {
		t.Fatalf("expected Manifest.Conflicts[%q] to be recorded", cPath)
	}
	if meta.CanonicalPath != ".env" {
		t.Fatalf("expected exact CanonicalPath '.env', got %q", meta.CanonicalPath)
	}
	if meta.Device != "mac-pro" || meta.Reason != "pull-dirty" {
		t.Fatalf("unexpected conflict meta: %+v", meta)
	}

	// InspectLocalConflicts must report ConfidenceExact and CanonicalPath=".env".
	entries, err := eng.InspectLocalConflicts("")
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].CanonicalPath != ".env" || entries[0].CanonicalConfidence != ConfidenceExact {
		t.Fatalf("unexpected InspectLocalConflicts result: %+v", entries)
	}

	// Resolve with keep-canonical locally, then sync -> Manifest.Conflicts must prune.
	res, err := eng.ResolveLocalConflictLocked(cPath, ResolveOptions{Strategy: ResolveKeepCanonical})
	if err != nil {
		t.Fatal(err)
	}
	if res.CanonicalPath != ".env" {
		t.Fatalf("expected resolved canonical '.env', got %q", res.CanonicalPath)
	}
	if _, err := eng.SyncAllLocked(context.Background()); err != nil {
		t.Fatal(err)
	}
	m2, err := LoadManifest(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(m2.Conflicts) != 0 {
		t.Fatalf("expected Manifest.Conflicts pruned after resolution sync, got %+v", m2.Conflicts)
	}
}

func TestLocalDiffAndResolveTextAndBinary(t *testing.T) {
	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(nil, dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	// 1. Text conflict: diff, dry-run, keep-conflict.
	canonRel := "notes/plan.md"
	conflictRel := "notes/plan.conflict-laptop-20261207-120000-abcdef.md"
	if err := os.MkdirAll(filepath.Join(dir, "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, canonRel), []byte("# Plan\n- remote item\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, conflictRel), []byte("# Plan\n- local item\n"), 0o644)

	diffRes, err := eng.DiffLocalConflict(conflictRel, "", 3)
	if err != nil {
		t.Fatal(err)
	}
	if diffRes.IsBinary || diffRes.Identical {
		t.Fatalf("expected non-identical text diff, got %+v", diffRes)
	}
	if !strings.Contains(diffRes.Diff, "-- remote item") && !strings.Contains(diffRes.Diff, "- remote item") {
		t.Fatalf("expected diff to show remote line, got:\n%s", diffRes.Diff)
	}
	if !strings.Contains(diffRes.Diff, "+- local item") {
		t.Fatalf("expected diff to show local line, got:\n%s", diffRes.Diff)
	}

	// Dry-run must not modify files.
	dryRes, err := eng.ResolveLocalConflictLocked(conflictRel, ResolveOptions{Strategy: ResolveKeepConflict, DryRun: true})
	if err != nil || !dryRes.DryRun {
		t.Fatalf("unexpected dry-run result: %+v, err=%v", dryRes, err)
	}
	if _, err := os.Stat(filepath.Join(dir, conflictRel)); err != nil {
		t.Fatal("dry-run should not remove conflict file")
	}

	// Actual keep-conflict replaces canonical and deletes conflict copy.
	if _, err := eng.ResolveLocalConflictLocked(conflictRel, ResolveOptions{Strategy: ResolveKeepConflict}); err != nil {
		t.Fatal(err)
	}
	gotCanon, _ := os.ReadFile(filepath.Join(dir, canonRel))
	if string(gotCanon) != "# Plan\n- local item\n" {
		t.Fatalf("expected canonical replaced with conflict bytes, got %q", string(gotCanon))
	}
	if _, err := os.Stat(filepath.Join(dir, conflictRel)); !os.IsNotExist(err) {
		t.Fatal("expected conflict file removed after keep-conflict")
	}

	// 2. Binary conflict: diff reports IsBinary without dumping bytes; keep-conflict copies losslessly.
	binCanon := "img/photo.png"
	binConflict := "img/photo.conflict-laptop-20261207-120100-123456.png"
	if err := os.MkdirAll(filepath.Join(dir, "img"), 0o755); err != nil {
		t.Fatal(err)
	}
	remotePNG := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0xff}
	localPNG := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02, 0xee, 0xdd}
	_ = os.WriteFile(filepath.Join(dir, binCanon), remotePNG, 0o644)
	_ = os.WriteFile(filepath.Join(dir, binConflict), localPNG, 0o644)

	binDiff, err := eng.DiffLocalConflict(binConflict, "", 3)
	if err != nil {
		t.Fatal(err)
	}
	if !binDiff.IsBinary || binDiff.Diff != "" {
		t.Fatalf("expected binary diff metadata with empty Diff string, got %+v", binDiff)
	}

	if _, err := eng.ResolveLocalConflictLocked(binConflict, ResolveOptions{Strategy: ResolveKeepConflict}); err != nil {
		t.Fatal(err)
	}
	gotBin, _ := os.ReadFile(filepath.Join(dir, binCanon))
	if !bytes.Equal(gotBin, localPNG) {
		t.Fatalf("expected lossless binary replacement")
	}

	// 3. Guardrails: refuse non-conflict path, same-path keep-conflict, and missing canonical on keep-canonical without --force.
	if _, err := eng.DiffLocalConflict(canonRel, "", 3); err == nil {
		t.Fatal("expected error refusing to diff non-conflict path without --canonical")
	}
	if _, err := eng.ResolveLocalConflictLocked(canonRel, ResolveOptions{Strategy: ResolveDelete}); err == nil {
		t.Fatal("expected error refusing to resolve non-conflict path")
	}

	orphanConflict := "gone.conflict-laptop-20261207-120200-abcdef.md"
	_ = os.WriteFile(filepath.Join(dir, orphanConflict), []byte("orphan\n"), 0o644)
	if _, err := eng.ResolveLocalConflictLocked(orphanConflict, ResolveOptions{Strategy: ResolveKeepConflict, CanonicalPath: orphanConflict}); err == nil {
		t.Fatal("expected error refusing --keep conflict when canonical == conflictPath")
	}
	if _, err := eng.ResolveLocalConflictLocked(orphanConflict, ResolveOptions{Strategy: ResolveKeepCanonical}); err == nil {
		t.Fatal("expected error on keep-canonical when canonical is missing without --force")
	}
	if _, err := eng.ResolveLocalConflictLocked(orphanConflict, ResolveOptions{Strategy: ResolveDelete}); err != nil {
		t.Fatalf("expected delete to succeed for orphaned conflict: %v", err)
	}

	// 4. Large (>256 KiB) valid UTF-8 text file with non-text/* extension (e.g. .sh) must still produce a text diff with IsBinary=false.
	bigCanon := "scripts/deploy.sh"
	bigConflict := "scripts/deploy.conflict-laptop-20261207-120300-abcdef.sh"
	if err := os.MkdirAll(filepath.Join(dir, "scripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	bigBase := strings.Repeat("echo hello-world-line\n", 14000) // ~308 KiB > InlineMaxBytes
	_ = os.WriteFile(filepath.Join(dir, bigCanon), []byte(bigBase+"echo remote\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, bigConflict), []byte(bigBase+"echo local\n"), 0o644)

	bigDiff, err := eng.DiffLocalConflict(bigConflict, "", 2)
	if err != nil {
		t.Fatal(err)
	}
	if bigDiff.IsBinary || bigDiff.Entry.IsBinary {
		t.Fatalf("expected IsBinary=false for >256 KiB valid UTF-8 .sh file, got %+v", bigDiff)
	}
	if !strings.Contains(bigDiff.Diff, "-echo remote\n+echo local\n") {
		t.Fatalf("expected unified diff for large .sh file, got:\n%s", bigDiff.Diff)
	}
}

func TestRemoteInspectDiffAndResolveInlineAndR2(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()
	api := client.New(srv.URL, "tok")
	ctx := context.Background()

	// Seed inline text conflict and R2 binary conflict on mock server.
	seedMockInline(ms, "docs/guide.md", "remote text\n")
	cText := "docs/guide.conflict-dev-a-20261207-130000-abcdef.md"
	seedMockInline(ms, cText, "local text\n")

	pngRemote := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x10}
	pngLocal := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x20, 0x30}
	seedMockBinary(ms, "assets/logo.png", pngRemote, "image/png")
	cBin := "assets/logo.conflict-dev-b-20261207-130500-fedcba.png"
	seedMockBinary(ms, cBin, pngLocal, "image/png")

	entries, err := InspectRemoteConflicts(ctx, api, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected 2 remote conflicts, got %d: %+v", len(entries), entries)
	}

	// Prefix filter targeting a specific conflict path must still detect CanonicalExists=true.
	filtered, err := InspectRemoteConflicts(ctx, api, "docs/guide.conflict-dev-a")
	if err != nil {
		t.Fatal(err)
	}
	if len(filtered) != 1 || !filtered[0].CanonicalExists || filtered[0].CanonicalPath != "docs/guide.md" {
		t.Fatalf("expected filtered remote conflict with CanonicalExists=true, got %+v", filtered)
	}

	// Prefix filter on a dotfile canonical path must find its file.conflict-...-.env copy.
	seedMockInline(ms, ".env", "A=1\n")
	cDot := "file.conflict-dev-a-20261207-130600-abcdef.env"
	seedMockInline(ms, cDot, "A=2\n")
	dotFiltered, err := InspectRemoteConflicts(ctx, api, ".env")
	if err != nil {
		t.Fatal(err)
	}
	if len(dotFiltered) != 1 || dotFiltered[0].ConflictPath != cDot || dotFiltered[0].CanonicalPath != ".env" || !dotFiltered[0].CanonicalExists {
		t.Fatalf("expected dotfile conflict matched by '.env' prefix, got %+v", dotFiltered)
	}

	// Remote keep-conflict must refuse canonical == conflictPath.
	if _, err := ResolveRemoteConflict(ctx, api, cText, ResolveOptions{Strategy: ResolveKeepConflict, CanonicalPath: cText}); err == nil {
		t.Fatal("expected error refusing remote --keep conflict when canonical == conflictPath")
	}

	// Remote diff on text file returns unified diff.
	textDiff, err := DiffRemoteConflict(ctx, api, cText, "", 3)
	if err != nil {
		t.Fatal(err)
	}
	if textDiff.IsBinary || !strings.Contains(textDiff.Diff, "-remote text\n+local text\n") {
		t.Fatalf("unexpected remote text diff: %+v", textDiff)
	}

	// Remote diff on R2 binary returns IsBinary=true without diff text.
	binDiff, err := DiffRemoteConflict(ctx, api, cBin, "", 3)
	if err != nil {
		t.Fatal(err)
	}
	if !binDiff.IsBinary || binDiff.Diff != "" {
		t.Fatalf("expected binary remote diff metadata, got %+v", binDiff)
	}

	// Resolve remote text with keep-canonical -> deletes conflict, keeps canonical.
	if _, err := ResolveRemoteConflict(ctx, api, cText, ResolveOptions{Strategy: ResolveKeepCanonical}); err != nil {
		t.Fatal(err)
	}
	if _, err := api.GetFile(ctx, cText); err == nil {
		t.Fatal("expected remote conflict text file deleted")
	}
	rec, err := api.GetFile(ctx, "docs/guide.md")
	if err != nil || rec.Content != "remote text\n" {
		t.Fatalf("expected canonical text preserved, got %+v, err=%v", rec, err)
	}

	// Resolve remote R2 binary with keep-conflict -> 0-byte CommitBlob updates canonical hash and deletes conflict.
	res, err := ResolveRemoteConflict(ctx, api, cBin, ResolveOptions{Strategy: ResolveKeepConflict})
	if err != nil {
		t.Fatal(err)
	}
	if res.CanonicalSeq == 0 || res.DeletedSeq == 0 {
		t.Fatalf("expected seqs populated on remote resolve, got %+v", res)
	}
	binRec, err := api.GetFile(ctx, "assets/logo.png")
	if err != nil {
		t.Fatal(err)
	}
	if binRec.Hash != SHA256Hex(pngLocal) {
		t.Fatalf("expected canonical R2 hash %s, got %s", SHA256Hex(pngLocal), binRec.Hash)
	}
	if _, err := api.GetFile(ctx, cBin); err == nil {
		t.Fatal("expected remote binary conflict file deleted")
	}
}

package sync

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"clanker-drive/internal/client"
)

func TestDefaultIgnoreMatcher(t *testing.T) {
	m := DefaultIgnoreMatcher()

	ignoredFiles := []string{
		".git/config",
		".GIT/HEAD",
		".obsidian/workspace.json",
		".OBSIDIAN/app.json",
		"notes/.DS_Store",
		"sub/Thumbs.db",
		".Spotlight-V100/store",
		".Trashes/501/file.md",
		"notes/.#draft.md",
		"notes/foo.swp",
		"notes/foo.swo",
		"notes/foo.tmp",
		"notes/foo.md~",
		"notes/.cd-tmp-1234",
	}
	for _, p := range ignoredFiles {
		if !m.Match(p, false) {
			t.Errorf("expected default matcher to ignore file %q", p)
		}
	}

	ignoredDirs := []string{
		".git",
		".obsidian",
		"nested/.obsidian",
		".Trashes",
	}
	for _, d := range ignoredDirs {
		if !m.Match(d, true) {
			t.Errorf("expected default matcher to ignore dir %q", d)
		}
	}

	allowed := []string{
		".clankerignore",
		".claude/settings.json",
		".agents/skills/foo.md",
		"notes/hello.md",
		"obsidian/notes.md",
		"tmp/notes.md",
	}
	for _, p := range allowed {
		if m.Match(p, false) {
			t.Errorf("expected default matcher to allow %q", p)
		}
	}
}

func TestParseIgnoreGitignoreSemantics(t *testing.T) {
	m := ParseIgnore(`
# Comments and blank lines
*.log
!important.log

# Directory-only rule
build/

# Root-anchored rule
/root-only.txt

# Nested path & double-star
docs/drafts/*.md
**/cache/**
`)

	cases := []struct {
		path  string
		isDir bool
		want  bool
	}{
		{"app.log", false, true},
		{"sub/app.log", false, true},
		{"important.log", false, false},
		{"sub/important.log", false, false},
		{"build", true, true},
		{"build", false, false},
		{"build/out.txt", false, true},
		{"sub/build", true, true},
		{"root-only.txt", false, true},
		{"sub/root-only.txt", false, false},
		{"docs/drafts/wip.md", false, true},
		{"docs/final/ok.md", false, false},
		{"a/b/cache/x/y.bin", false, true},
		{"cache/z.bin", false, true},
		// Hard ignore always applies even when not listed.
		{".cd-tmp-abc123", false, true},
		// `.clankerignore` itself is never ignored.
		{".clankerignore", false, false},
	}

	for _, tc := range cases {
		if got := m.Match(tc.path, tc.isDir); got != tc.want {
			t.Errorf("Match(%q, isDir=%v) = %v, want %v", tc.path, tc.isDir, got, tc.want)
		}
	}
}

func TestEmptyClankerIgnoreOverridesDefaults(t *testing.T) {
	dir := t.TempDir()
	// Without `.clankerignore`, defaults apply.
	mDefault := LoadIgnoreFile(dir)
	if !mDefault.Match(".obsidian/app.json", false) {
		t.Fatal("expected .obsidian/app.json ignored when .clankerignore is absent")
	}

	// An empty `.clankerignore` overrides defaults completely (except protocol `.cd-tmp-*`).
	if err := os.WriteFile(filepath.Join(dir, IgnoreFileName), []byte("# allow everything\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mEmpty := LoadIgnoreFile(dir)
	if mEmpty.Match(".obsidian/app.json", false) {
		t.Fatal("expected .obsidian/app.json allowed when .clankerignore is empty")
	}
	if !mEmpty.Match(".cd-tmp-999", false) {
		t.Fatal("expected .cd-tmp-999 always hard-ignored")
	}
}

func TestClankerIgnoreSyncBehavior(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	// 1. Custom `.clankerignore` ignores `*.log` and `scratch/`, but ALLOWS `.obsidian/app.json`.
	ignoreContent := "*.log\nscratch/\n"
	_ = os.WriteFile(filepath.Join(dir, IgnoreFileName), []byte(ignoreContent), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "keep.md"), []byte("keep\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "debug.log"), []byte("ignored\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, "scratch"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "scratch", "temp.md"), []byte("ignored\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, ".obsidian"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, ".obsidian", "app.json"), []byte("{}\n"), 0o644)

	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	// Should push: .clankerignore, .obsidian/app.json, keep.md (3 files).
	if sum.Pushed != 3 {
		t.Fatalf("expected 3 pushes (.clankerignore, .obsidian/app.json, keep.md), got %d", sum.Pushed)
	}
	ms.mu.Lock()
	_, hasKeep := ms.files["keep.md"]
	_, hasObs := ms.files[".obsidian/app.json"]
	_, hasIgnore := ms.files[".clankerignore"]
	_, hasLog := ms.files["debug.log"]
	_, hasScratch := ms.files["scratch/temp.md"]
	ms.mu.Unlock()
	if !hasKeep || !hasObs || !hasIgnore {
		t.Fatalf("missing expected synced files: keep=%v obs=%v ignore=%v", hasKeep, hasObs, hasIgnore)
	}
	if hasLog || hasScratch {
		t.Fatalf("ignored files were pushed: log=%v scratch=%v", hasLog, hasScratch)
	}

	// 2. Adding an already-tracked file (`keep.md`) to `.clankerignore` must NOT delete it remotely.
	_ = os.WriteFile(filepath.Join(dir, IgnoreFileName), []byte("*.log\nscratch/\nkeep.md\n"), 0o644)
	sum2, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sum2.Deleted != 0 {
		t.Fatalf("adding tracked file to .clankerignore must not delete it remotely, got deleted=%d", sum2.Deleted)
	}
	ms.mu.Lock()
	keepRec, ok := ms.files["keep.md"]
	ms.mu.Unlock()
	if !ok || keepRec.Deleted {
		t.Fatalf("keep.md should still be live on remote, got ok=%v deleted=%v", ok, keepRec.Deleted)
	}

	// 3. Remote edit to an ignored file must NOT overwrite local file or leak a .conflict-* copy.
	_ = os.WriteFile(filepath.Join(dir, "keep.md"), []byte("local-secret-edit\n"), 0o644)
	ms.mu.Lock()
	ms.seq++
	ms.files["keep.md"] = client.FileRecord{
		FileMeta: client.FileMeta{
			Path: "keep.md",
			Hash: SHA256Hex([]byte("remote-update\n")),
			Size: int64(len("remote-update\n")),
			Seq:  ms.seq,
		},
		Content: "remote-update\n",
	}
	ms.mu.Unlock()

	conflicts, pulled, deleted, err := eng.PullRemote(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(conflicts) != 0 || pulled != 0 || deleted != 0 {
		t.Fatalf("remote update to ignored file should be skipped: conflicts=%v pulled=%d deleted=%d", conflicts, pulled, deleted)
	}
	gotLocal, _ := os.ReadFile(filepath.Join(dir, "keep.md"))
	if string(gotLocal) != "local-secret-edit\n" {
		t.Fatalf("local ignored file was modified: %q", string(gotLocal))
	}

	// 4. Initial clone of a drive with custom `.clankerignore` (allowing `.obsidian/`) must apply
	// `.clankerignore` first in the batch so `.obsidian/app.json` is pulled.
	dir2 := t.TempDir()
	stateDir2 := t.TempDir()
	eng2, err := NewEngine(client.New(srv.URL, "test-token"), dir2, stateDir2, "desktop")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := eng2.PullRemote(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir2, ".obsidian", "app.json")); err != nil {
		t.Fatalf("expected .obsidian/app.json pulled after applying remote .clankerignore: %v", err)
	}
}

func TestIgnoreEdgeCasesAndDoSBounds(t *testing.T) {
	// 1. `foo/**` + `!foo/keep.txt` re-inclusion & `**/cache/**` vs regular file `cache`.
	m := ParseIgnore("foo/**\n!foo/keep.txt\n**/cache/**\n[b-y].txt\n[!]a].log\n")
	cases := []struct {
		path  string
		isDir bool
		want  bool
	}{
		{"foo", true, false},
		{"foo/drop.txt", false, true},
		{"foo/sub/drop.txt", false, true},
		{"foo/keep.txt", false, false},
		{"cache", false, false},
		{"a/cache", false, false},
		{"cache/item.bin", false, true},
		{"a/cache/item.bin", false, true},
		{"b.txt", false, true},
		{"[b-y].txt", false, false}, // character class must not fall through to literal '['
		{"].log", false, false},     // negated class [!]a] excludes ']'
		{"a.log", false, false},     // negated class [!]a] excludes 'a'
		{"z.log", false, true},      // negated class [!]a] matches 'z'
		// Backslash in filename normalized identically to '/'.
		{`foo\drop.txt`, false, true},
		// Hard ignores always apply.
		{".git/config", false, true},
		{".cd-tmp-abc", false, true},
	}
	for _, tc := range cases {
		if got := m.Match(tc.path, tc.isDir); got != tc.want {
			t.Errorf("Match(%q, isDir=%v) = %v, want %v", tc.path, tc.isDir, got, tc.want)
		}
	}

	// 2. Pathological `**` backtracking DoS pattern must complete in linear/polynomial time.
	evil := ParseIgnore(strings.Repeat("**/*/", 15) + "nope\n")
	deep := strings.Repeat("a/", 30) + "b"
	start := time.Now()
	if evil.Match(deep, false) {
		t.Fatal("expected no match for evil pattern")
	}
	if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
		t.Fatalf("pathological ** pattern took too long: %v", elapsed)
	}

	// 3. Stale e.Skipped entries are cleared when newly ignored in `.clankerignore`.
	_, srv := newMockServer()
	defer srv.Close()
	dir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, t.TempDir(), "laptop")
	if err != nil {
		t.Fatal(err)
	}
	_ = os.Symlink("/etc/hosts", filepath.Join(dir, "badlink.md"))
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if eng.Skipped["badlink.md"] != "symlink" {
		t.Fatalf("expected badlink.md in Skipped, got %v", eng.Skipped)
	}
	_ = os.WriteFile(filepath.Join(dir, IgnoreFileName), []byte("badlink.md\n"), 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, still := eng.Skipped["badlink.md"]; still {
		t.Fatalf("expected badlink.md cleared from Skipped once ignored, got %v", eng.Skipped)
	}
}

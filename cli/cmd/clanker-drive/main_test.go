package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"

	"clanker-drive/internal/client"
	"clanker-drive/internal/config"
	kbsync "clanker-drive/internal/sync"
)

func TestSplitArgsEdgeCases(t *testing.T) {
	// Hyphen-prefixed search query (e.g. Markdown checkbox) must not break flag parsing.
	flags, pos, jsonOut := splitArgs(
		[]string{"- [ ]", "--prefix", "tasks/", "--json"},
		map[string]bool{"prefix": true, "limit": true},
		nil,
		true,
	)
	if !jsonOut {
		t.Fatal("expected jsonOut=true")
	}
	if !reflect.DeepEqual(flags, []string{"--prefix", "tasks/"}) {
		t.Fatalf("unexpected flags: %v", flags)
	}
	if !reflect.DeepEqual(pos, []string{"- [ ]"}) {
		t.Fatalf("unexpected pos: %v", pos)
	}

	// --json passed as a value to --old must NOT be stripped as a global flag.
	flags, pos, jsonOut = splitArgs(
		[]string{"doc.md", "--old", "--json", "-new", "json"},
		map[string]bool{"old": true, "new": true, "base-seq": true},
		nil,
		false,
	)
	if jsonOut {
		t.Fatal("expected jsonOut=false when --json is value of --old")
	}
	if !reflect.DeepEqual(flags, []string{"--old", "--json", "-new", "json"}) {
		t.Fatalf("unexpected flags: %v", flags)
	}
	if !reflect.DeepEqual(pos, []string{"doc.md"}) {
		t.Fatalf("unexpected pos: %v", pos)
	}

	// End-of-flags `--` preserves subsequent flag-like tokens verbatim.
	flags, pos, jsonOut = splitArgs(
		[]string{"--limit", "5", "--", "--prefix", "--json"},
		map[string]bool{"prefix": true, "limit": true},
		nil,
		true,
	)
	if jsonOut {
		t.Fatal("expected jsonOut=false after --")
	}
	if !reflect.DeepEqual(flags, []string{"--limit", "5"}) {
		t.Fatalf("unexpected flags: %v", flags)
	}
	if !reflect.DeepEqual(pos, []string{"--prefix", "--json"}) {
		t.Fatalf("unexpected pos: %v", pos)
	}

	// New read/ls/write flags (-o, --out, -l, --long, --content-type) are parsed as flags.
	flags, pos, _ = splitArgs(
		[]string{"photos/cat.png", "-o", "/tmp/cat.png"},
		map[string]bool{"o": true, "out": true},
		nil,
		false,
	)
	if !reflect.DeepEqual(flags, []string{"-o", "/tmp/cat.png"}) || !reflect.DeepEqual(pos, []string{"photos/cat.png"}) {
		t.Fatalf("unexpected read splitArgs: flags=%v pos=%v", flags, pos)
	}

	flags, pos, _ = splitArgs(
		[]string{"-l", "photos/"},
		nil,
		map[string]bool{"l": true, "long": true},
		false,
	)
	if !reflect.DeepEqual(flags, []string{"-l"}) || !reflect.DeepEqual(pos, []string{"photos/"}) {
		t.Fatalf("unexpected ls splitArgs: flags=%v pos=%v", flags, pos)
	}
}

func TestSeedDefaultIgnoreIfFresh(t *testing.T) {
	var latestSeq int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/health" {
			_ = json.NewEncoder(w).Encode(map[string]any{"latest_seq": latestSeq})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	// 1. Fresh drive (latest_seq == 0) seeds `.clankerignore`.
	freshDir := t.TempDir()
	cfg := config.Config{URL: srv.URL, Token: "tok", Dir: freshDir}
	if !seedDefaultIgnoreIfFresh(cfg) {
		t.Fatal("expected seedDefaultIgnoreIfFresh=true on fresh drive")
	}
	data, err := os.ReadFile(filepath.Join(freshDir, kbsync.IgnoreFileName))
	if err != nil {
		t.Fatalf("expected .clankerignore written: %v", err)
	}
	if string(data) != kbsync.DefaultClankerIgnore {
		t.Fatalf("seeded content mismatch")
	}

	// 2. Re-running when `.clankerignore` already exists returns false without overwriting.
	_ = os.WriteFile(filepath.Join(freshDir, kbsync.IgnoreFileName), []byte("custom\n"), 0o644)
	if seedDefaultIgnoreIfFresh(cfg) {
		t.Fatal("expected false when .clankerignore already exists")
	}
	data, _ = os.ReadFile(filepath.Join(freshDir, kbsync.IgnoreFileName))
	if string(data) != "custom\n" {
		t.Fatalf("existing .clankerignore was overwritten: %q", string(data))
	}

	// 3. Existing drive (latest_seq > 0) does NOT seed `.clankerignore`.
	latestSeq = 5
	existingDir := t.TempDir()
	if seedDefaultIgnoreIfFresh(config.Config{URL: srv.URL, Token: "tok", Dir: existingDir}) {
		t.Fatal("expected false on non-empty drive (latest_seq > 0)")
	}
	if _, err := os.Stat(filepath.Join(existingDir, kbsync.IgnoreFileName)); !os.IsNotExist(err) {
		t.Fatal("expected .clankerignore not created on existing drive")
	}
}

func TestConflictsHelpers(t *testing.T) {
	existingDir := t.TempDir()
	missingDir := filepath.Join(t.TempDir(), "does-not-exist")

	// Auto-detect picks local when dir exists, remote when stateless.
	if src, err := resolveConflictSource(config.Config{Dir: existingDir}, false, false, false); err != nil || src != "local" {
		t.Fatalf("expected local, got %q err=%v", src, err)
	}
	if src, err := resolveConflictSource(config.Config{Dir: missingDir}, false, false, false); err != nil || src != "remote" {
		t.Fatalf("expected remote, got %q err=%v", src, err)
	}
	if _, err := resolveConflictSource(config.Config{Dir: existingDir}, true, true, false); err == nil {
		t.Fatal("expected error for mutually exclusive --local and --remote")
	}

	// resolveDiffTarget resolves canonical -> single conflict, handles NFD/NFC, errors on missing or ambiguous.
	entries := []kbsync.ConflictEntry{
		{ConflictPath: "a.conflict-dev1-20261207-100000-111111.md", CanonicalPath: "a.md"},
		{ConflictPath: "caf\u00e9.conflict-dev1-20261207-100000-111111.md", CanonicalPath: "caf\u00e9.md"},
		{ConflictPath: "b.conflict-dev1-20261207-100000-222222.md", CanonicalPath: "b.md"},
		{ConflictPath: "b.conflict-dev2-20261207-100100-333333.md", CanonicalPath: "b.md"},
	}
	got, err := resolveDiffTarget(entries, "a.md", false)
	if err != nil || got != "a.conflict-dev1-20261207-100000-111111.md" {
		t.Fatalf("expected single match for a.md, got %q err=%v", got, err)
	}
	// NFD input from macOS should match NFC canonical path.
	gotNFC, err := resolveDiffTarget(entries, "cafe\u0301.md", false)
	if err != nil || gotNFC != "caf\u00e9.conflict-dev1-20261207-100000-111111.md" {
		t.Fatalf("expected NFD->NFC match, got %q err=%v", gotNFC, err)
	}
	if _, err := resolveDiffTarget(entries, "b.md", false); err == nil {
		t.Fatal("expected ambiguity error for b.md with 2 conflicts")
	}
	if _, err := resolveDiffTarget(entries, "no-conflict.md", false); err == nil {
		t.Fatal("expected error when non-conflict target has 0 active conflicts")
	}

	// splitArgs handles conflicts resolve flags cleanly.
	flags, pos, jsonOut := splitArgs(
		[]string{"notes.conflict-mac-20261207-100000-abcdef.md", "--keep", "conflict", "--remote", "--dry-run", "--json"},
		map[string]bool{"keep": true, "canonical": true},
		map[string]bool{"local": true, "remote": true, "force": true, "dry-run": true, "sync": true},
		false,
	)
	if !jsonOut {
		t.Fatal("expected jsonOut=true")
	}
	if !reflect.DeepEqual(pos, []string{"notes.conflict-mac-20261207-100000-abcdef.md"}) {
		t.Fatalf("unexpected pos: %v", pos)
	}
	if !reflect.DeepEqual(flags, []string{"--keep", "conflict", "--remote", "--dry-run"}) {
		t.Fatalf("unexpected flags: %v", flags)
	}
}

func TestCommandHelpAndWantsHelp(t *testing.T) {
	cmds := []string{
		"init", "sync", "daemon", "status", "conflicts",
		"ls", "tree", "read", "cat", "write", "put",
		"patch", "rm", "delete", "mv", "move",
		"search", "history", "restore", "upgrade", "version",
	}
	for _, cmd := range cmds {
		text, ok := commandHelp(cmd)
		if !ok || text == "" {
			t.Fatalf("expected help text for command %q", cmd)
		}
	}
	if _, ok := commandHelp("nonexistent"); ok {
		t.Fatal("expected unknown command to return ok=false")
	}

	if !wantsHelp("write", []string{"--help"}) {
		t.Fatal("expected wantsHelp=true for write --help")
	}
	if !wantsHelp("mv", []string{"-h"}) {
		t.Fatal("expected wantsHelp=true for mv -h")
	}
	if wantsHelp("search", []string{"--", "--help"}) {
		t.Fatal("expected wantsHelp=false after end-of-flags --")
	}
	if wantsHelp("patch", []string{"doc.md", "--old", "--help", "--new", "help"}) {
		t.Fatal("expected wantsHelp=false when --help is the value of --old")
	}
}

func TestSkillPathSafetyAndAtomicWrite(t *testing.T) {
	for _, good := range []string{"SKILL.md", "CLI.md", "HYGIENE.md", "refs/guide.md"} {
		if !isSafeSkillRelPath(good) {
			t.Fatalf("expected safe skill path: %q", good)
		}
	}
	for _, bad := range []string{
		"", "/SKILL.md", "../escape.md", "a/../b.md", `a\b.md`,
		"C:evil.md", "SKILL.md:stream", "CON.md", "nul", "notes/LPT1.txt",
		".hidden", "a/.hidden", "bad?.md", "trail.", "trail ", "a\x00b",
	} {
		if isSafeSkillRelPath(bad) {
			t.Fatalf("expected unsafe skill path rejected: %q", bad)
		}
	}

	// Symlink escape inside skillDir must be blocked by os.OpenRoot.
	if runtime.GOOS != "windows" {
		skillDir := t.TempDir()
		outsideDir := t.TempDir()
		if err := os.Symlink(outsideDir, filepath.Join(skillDir, "sub")); err != nil {
			t.Fatalf("symlink setup failed: %v", err)
		}
		if writeSkillFileAtomic(skillDir, "sub/pwn.md", []byte("nope")) {
			t.Fatal("expected writeSkillFileAtomic to reject symlink escape")
		}
		if _, err := os.Stat(filepath.Join(outsideDir, "pwn.md")); !os.IsNotExist(err) {
			t.Fatal("file escaped outside skillDir via symlink")
		}
	}
}

func TestUpdateSkillFiles(t *testing.T) {
	// 1. Multi-file manifest succeeds when all files download cleanly.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/skill/manifest.json":
			_ = json.NewEncoder(w).Encode(map[string]any{"files": []string{"SKILL.md", "CLI.md"}})
		case "/skill/SKILL.md":
			_, _ = w.Write([]byte("# Skill\n"))
		case "/skill/CLI.md":
			_, _ = w.Write([]byte("# CLI\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	claudeDir := filepath.Join(t.TempDir(), "claude", "skills", "clanker-drive")
	api := client.New(srv.URL, "tok")
	if !updateSkillFiles(context.Background(), api, []string{dir, claudeDir}) {
		t.Fatal("expected updateSkillFiles=true")
	}
	for _, d := range []string{dir, claudeDir} {
		if b, err := os.ReadFile(filepath.Join(d, "CLI.md")); err != nil || string(b) != "# CLI\n" {
			t.Fatalf("unexpected CLI.md in %s: %q (%v)", d, string(b), err)
		}
	}

	// 1b. An unwritable extra dir is best-effort: the primary dir still gets
	// every file and the result is true.
	primary := t.TempDir()
	blocker := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(blocker, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if !updateSkillFiles(context.Background(), api, []string{primary, filepath.Join(blocker, "skills")}) {
		t.Fatal("expected updateSkillFiles=true when only an extra dir fails")
	}
	for _, f := range []string{"SKILL.md", "CLI.md"} {
		if _, err := os.Stat(filepath.Join(primary, f)); err != nil {
			t.Fatalf("primary dir missing %s: %v", f, err)
		}
	}

	// 1c. An unwritable primary dir fails.
	if updateSkillFiles(context.Background(), api, []string{filepath.Join(blocker, "skills"), t.TempDir()}) {
		t.Fatal("expected updateSkillFiles=false when the primary dir fails")
	}

	// 2. Partial failure (one file 404s) returns false.
	partialSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/skill/manifest.json":
			_ = json.NewEncoder(w).Encode(map[string]any{"files": []string{"SKILL.md", "MISSING.md"}})
		case "/skill/SKILL.md":
			_, _ = w.Write([]byte("# Skill\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer partialSrv.Close()
	if updateSkillFiles(context.Background(), client.New(partialSrv.URL, "tok"), []string{t.TempDir()}) {
		t.Fatal("expected updateSkillFiles=false on partial failure")
	}

	// 3. Legacy server without /skill/manifest.json falls back to /skill.
	legacySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/skill" {
			_, _ = w.Write([]byte("# Legacy Skill\n"))
			return
		}
		http.NotFound(w, r)
	}))
	defer legacySrv.Close()
	legacyDir := t.TempDir()
	if !updateSkillFiles(context.Background(), client.New(legacySrv.URL, "tok"), []string{legacyDir}) {
		t.Fatal("expected legacy fallback updateSkillFiles=true")
	}
	if b, err := os.ReadFile(filepath.Join(legacyDir, "SKILL.md")); err != nil || string(b) != "# Legacy Skill\n" {
		t.Fatalf("unexpected legacy SKILL.md: %q (%v)", string(b), err)
	}

	// 4. Traversal entry in manifest causes rejection.
	badSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/skill/manifest.json" {
			_ = json.NewEncoder(w).Encode(map[string]any{"files": []string{"../evil.md"}})
			return
		}
		http.NotFound(w, r)
	}))
	defer badSrv.Close()
	if updateSkillFiles(context.Background(), client.New(badSrv.URL, "tok"), []string{t.TempDir()}) {
		t.Fatal("expected updateSkillFiles=false for traversal entry")
	}
}

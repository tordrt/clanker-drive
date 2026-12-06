package sync

import (
	"strings"
	"testing"
	"time"
)

func TestNormalizeRelPathNFC(t *testing.T) {
	// macOS NFD: "cafe" + combining acute accent U+0301
	nfd := "notes/cafe\u0301.md"
	nfc := "notes/caf\u00e9.md"

	got, err := NormalizeRelPath(nfd)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != nfc {
		t.Fatalf("expected NFC %q, got %q", nfc, got)
	}
}

func TestNormalizeRelPathRejectsBadPaths(t *testing.T) {
	bad := []string{
		"",
		"/abs.md",
		"dir/",
		"../escape.md",
		"a/../b.md",
		".git/config",
		"notes/.DS_Store",
		"notes/.cd-tmp-1234",
		"notes/foo.swp",
		"bad\x00name.md",
		".GIT/config",
		"notes/CON.md",
		"notes/nul",
		"notes/COM1.txt",
		"meetings/10:30.md",
		"faq/why?.md",
		"notes/a|b.md",
		"notes/trailing-dot.md.",
		"notes/trailing-space ",
	}
	for _, p := range bad {
		if _, err := NormalizeRelPath(p); err == nil {
			t.Errorf("expected error for %q, got nil", p)
		}
	}
}

func TestConflictPathNonCascading(t *testing.T) {
	ts := time.Date(2026, 12, 6, 17, 30, 0, 0, time.UTC)
	first := ConflictPath("projects/alpha/notes.md", "laptop", ts, "abcdef123456")
	wantFirst := "projects/alpha/notes.conflict-laptop-20261206-173000-abcdef.md"
	if first != wantFirst {
		t.Fatalf("got %q, want %q", first, wantFirst)
	}
	if !IsConflictPath(first) {
		t.Fatalf("expected IsConflictPath(%q) == true", first)
	}

	// Conflicting on an already-conflict file must NOT nest .conflict-... suffixes.
	second := ConflictPath(first, "desktop", ts.Add(time.Minute), "999999000000")
	wantSecond := "projects/alpha/notes.conflict-desktop-20261206-173100-999999.md"
	if second != wantSecond {
		t.Fatalf("nested conflict! got %q, want %q", second, wantSecond)
	}
	if strings.Count(second, ".conflict-") != 1 {
		t.Fatalf("expected exactly one .conflict- segment in %q", second)
	}
}

func TestConflictPathBoundsLength(t *testing.T) {
	ts := time.Date(2026, 12, 6, 17, 30, 0, 0, time.UTC)
	longName := strings.Repeat("a", 240) + ".md"
	got := ConflictPath("dir/"+longName, "my-laptop-device", ts, "abcdef123456")
	if len(got) > MaxPathBytes {
		t.Fatalf("conflict path exceeds MaxPathBytes (%d > %d)", len(got), MaxPathBytes)
	}
	parts := strings.Split(got, "/")
	base := parts[len(parts)-1]
	if len(base) > MaxBasenameBytes {
		t.Fatalf("conflict basename exceeds MaxBasenameBytes (%d > %d)", len(base), MaxBasenameBytes)
	}
	if _, err := NormalizeRelPath(got); err != nil {
		t.Fatalf("conflict path failed NormalizeRelPath: %v (%q)", err, got)
	}

	// Near MaxPathBytes full path must also stay <= MaxPathBytes and pass NormalizeRelPath.
	deepDir := strings.Repeat("sub/", 115) // 460 bytes
	deepPath := deepDir + "note.md"        // 467 bytes
	gotDeep := ConflictPath(deepPath, "laptop", ts, "123456")
	if len(gotDeep) > MaxPathBytes {
		t.Fatalf("deep conflict path exceeds MaxPathBytes (%d > %d): %q", len(gotDeep), MaxPathBytes, gotDeep)
	}
	if _, err := NormalizeRelPath(gotDeep); err != nil {
		t.Fatalf("deep conflict path failed NormalizeRelPath: %v (%q)", err, gotDeep)
	}
}

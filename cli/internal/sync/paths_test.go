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
		".GIT/config",
		"notes/.cd-tmp-1234",
		"bad\x00name.md",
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

func TestParseConflictPath(t *testing.T) {
	ts := time.Date(2026, 12, 6, 17, 30, 5, 0, time.UTC)

	tests := []struct {
		name             string
		input            string
		wantOK           bool
		wantCanonical    string
		wantDevice       string
		wantHash         string
		wantDotfile      bool
		wantDotCandidate string
		wantTruncated    bool
	}{
		{
			name:          "standard nested path",
			input:         "projects/alpha/notes.conflict-laptop-20261206-173005-abcdef.md",
			wantOK:        true,
			wantCanonical: "projects/alpha/notes.md",
			wantDevice:    "laptop",
			wantHash:      "abcdef",
		},
		{
			name:          "hyphenated device name",
			input:         "notes.conflict-my-macbook-pro-16-20261206-173005-012345.md",
			wantOK:        true,
			wantCanonical: "notes.md",
			wantDevice:    "my-macbook-pro-16",
			wantHash:      "012345",
		},
		{
			name:          "legacy without hash6",
			input:         "docs/readme.conflict-dev-box-20261206-173005.md",
			wantOK:        true,
			wantCanonical: "docs/readme.md",
			wantDevice:    "dev-box",
			wantHash:      "",
		},
		{
			name:          "multi-dot extension",
			input:         "backups/archive.tar.conflict-server-20261206-173005-fedcba.gz",
			wantOK:        true,
			wantCanonical: "backups/archive.tar.gz",
			wantDevice:    "server",
			wantHash:      "fedcba",
		},
		{
			name:          "extensionless file",
			input:         "Makefile.conflict-linux-20261206-173005-112233",
			wantOK:        true,
			wantCanonical: "Makefile",
			wantDevice:    "linux",
			wantHash:      "112233",
		},
		{
			name:          "earlier .conflict- in stem",
			input:         "notes.conflict-old.conflict-mac-20261206-173005-abcdef.md",
			wantOK:        true,
			wantCanonical: "notes.conflict-old.md",
			wantDevice:    "mac",
			wantHash:      "abcdef",
		},
		{
			name:             "dotfile fallback pattern",
			input:            "config/file.conflict-mac-20261206-173005-abcdef.env",
			wantOK:           true,
			wantCanonical:    "config/file.env",
			wantDevice:       "mac",
			wantHash:         "abcdef",
			wantDotfile:      true,
			wantDotCandidate: "config/.env",
		},
		{
			name:   "invalid calendar timestamp rejected",
			input:  "notes.conflict-mac-20269999-999999-abcdef.md",
			wantOK: false,
		},
		{
			name:   "normal file rejected",
			input:  "projects/alpha/notes.md",
			wantOK: false,
		},
		{
			name:   "bare suffix without stem rejected",
			input:  ".conflict-mac-20261206-173005-abcdef",
			wantOK: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := ParseConflictPath(tc.input)
			if ok != tc.wantOK {
				t.Fatalf("ParseConflictPath(%q) ok=%v, want %v", tc.input, ok, tc.wantOK)
			}
			if !tc.wantOK {
				return
			}
			if got.CanonicalPath != tc.wantCanonical {
				t.Errorf("CanonicalPath=%q, want %q", got.CanonicalPath, tc.wantCanonical)
			}
			if got.Device != tc.wantDevice {
				t.Errorf("Device=%q, want %q", got.Device, tc.wantDevice)
			}
			if got.HashPrefix != tc.wantHash {
				t.Errorf("HashPrefix=%q, want %q", got.HashPrefix, tc.wantHash)
			}
			if !got.Timestamp.Equal(ts) {
				t.Errorf("Timestamp=%v, want %v", got.Timestamp, ts)
			}
			if got.DotfileSuspect != tc.wantDotfile {
				t.Errorf("DotfileSuspect=%v, want %v", got.DotfileSuspect, tc.wantDotfile)
			}
			if got.DotfileCandidate != tc.wantDotCandidate {
				t.Errorf("DotfileCandidate=%q, want %q", got.DotfileCandidate, tc.wantDotCandidate)
			}
			if got.TruncatedSuspect != tc.wantTruncated {
				t.Errorf("TruncatedSuspect=%v, want %v", got.TruncatedSuspect, tc.wantTruncated)
			}
		})
	}

	// Truncated long filename should flag TruncatedSuspect=true.
	longName := strings.Repeat("x", 240) + ".md"
	cPath := ConflictPath("dir/"+longName, "my-laptop", ts, "abcdef123456")
	parsed, ok := ParseConflictPath(cPath)
	if !ok {
		t.Fatalf("expected truncated conflict path %q to parse", cPath)
	}
	if !parsed.TruncatedSuspect {
		t.Fatalf("expected TruncatedSuspect=true for %q", cPath)
	}
}

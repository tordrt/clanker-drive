package main

import (
	"reflect"
	"strings"
	"testing"

	"clanker-drive/internal/client"
)

func TestExtractDriveFlag(t *testing.T) {
	d, rem := extractDriveFlag("ls", []string{"notes/", "--drive", "shared/team", "-l"})
	if d != "shared/team" || !reflect.DeepEqual(rem, []string{"notes/", "-l"}) {
		t.Fatalf("unexpected extractDriveFlag result: drive=%q rem=%v", d, rem)
	}

	d2, rem2 := extractDriveFlag("ls", []string{"--drive=personal", "--", "--drive", "literal"})
	if d2 != "personal" || !reflect.DeepEqual(rem2, []string{"--", "--drive", "literal"}) {
		t.Fatalf("unexpected extractDriveFlag with --: drive=%q rem=%v", d2, rem2)
	}

	// Value of --old equal to "--drive" must not be consumed as the drive selector.
	d3, rem3 := extractDriveFlag("patch", []string{"f.md", "--old", "--drive", "--new", "x", "--drive", "work"})
	if d3 != "work" || !reflect.DeepEqual(rem3, []string{"f.md", "--old", "--drive", "--new", "x"}) {
		t.Fatalf("unexpected extractDriveFlag for patch: drive=%q rem=%v", d3, rem3)
	}
}

func TestStripControlCharsAndValidateCloudURL(t *testing.T) {
	got := stripControlChars("ok\x1b[31mred\x1b[0m\x1b]52;c;abc\x07\u009b2J\n")
	if got != "okred2J" {
		t.Fatalf("unexpected stripControlChars output: %q", got)
	}
	if err := validateCloudURL("https://api.clankerdrive.com", "https://api.clankerdrive.com/d/drv_1", "drive_url"); err != nil {
		t.Fatalf("expected same-origin drive_url to pass, got %v", err)
	}
	if err := validateCloudURL("https://api.clankerdrive.com", "http://api.clankerdrive.com/d/drv_1", "drive_url"); err == nil {
		t.Fatalf("expected https->http downgrade to be rejected")
	}
	if err := validateCloudURL("https://api.clankerdrive.com", "https://evil.example.com/d/drv_1", "drive_url"); err == nil {
		t.Fatalf("expected cross-origin drive_url to be rejected")
	}
}

func TestMatchRemoteDrive(t *testing.T) {
	drives := []client.RemoteDrive{
		{ID: "drv_1", Slug: "personal", Name: "Personal", Role: "owner", Scope: "rw", IsShared: false, OwnerEmail: "me@example.com"},
		{ID: "drv_2", Slug: "personal", Name: "Alice Personal", Role: "viewer", Scope: "ro", IsShared: true, OwnerEmail: "alice@example.com"},
		{ID: "drv_3", Slug: "work", Name: "Work A", Role: "editor", Scope: "rw", IsShared: true, OwnerEmail: "alice@example.com"},
		{ID: "drv_4", Slug: "work", Name: "Work B", Role: "viewer", Scope: "ro", IsShared: true, OwnerEmail: "bob@example.com"},
	}

	// "personal" prefers owned drive over shared drive with same slug.
	d, err := matchRemoteDrive(drives, "personal")
	if err != nil || d.ID != "drv_1" {
		t.Fatalf("expected drv_1 for 'personal', got %+v (err=%v)", d, err)
	}

	// "shared/personal" selects the shared drive.
	d, err = matchRemoteDrive(drives, "shared/personal")
	if err != nil || d.ID != "drv_2" {
		t.Fatalf("expected drv_2 for 'shared/personal', got %+v (err=%v)", d, err)
	}

	// Two shared drives named "work" -> ambiguous error.
	if _, err := matchRemoteDrive(drives, "work"); err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Fatalf("expected ambiguous error for 'work', got %v", err)
	}

	// Exact drive ID always resolves unambiguously.
	d, err = matchRemoteDrive(drives, "drv_4")
	if err != nil || d.ID != "drv_4" {
		t.Fatalf("expected drv_4 by ID, got %+v (err=%v)", d, err)
	}
}

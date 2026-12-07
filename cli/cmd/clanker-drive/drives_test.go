package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"clanker-drive/internal/client"
	"clanker-drive/internal/config"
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

func captureStdout(t *testing.T, fn func()) string {
	t.Helper()
	old := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	os.Stdout = w
	defer func() { os.Stdout = old }()

	fn()
	_ = w.Close()
	var buf bytes.Buffer
	_, _ = io.Copy(&buf, r)
	_ = r.Close()
	return buf.String()
}

func TestDrivesPauseResumeAndStatus(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("CLANKER_DRIVE_CONFIG", filepath.Join(home, ".config", "clanker-drive", "config.json"))
	t.Setenv("CLANKER_DRIVE_URL", "")
	t.Setenv("CLANKER_DRIVE_TOKEN", "")

	driveDir := filepath.Join(home, "clanker-drive", "personal")
	if err := os.MkdirAll(driveDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(driveDir, "local-note.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	stateDir := filepath.Join(home, ".config", "clanker-drive")
	cfg := config.Config{
		RootDir:      filepath.Join(home, "clanker-drive"),
		StateDir:     stateDir,
		Device:       "test-dev",
		DefaultDrive: "drv_1",
		Drives: []config.DriveMount{
			{
				ID:    "drv_1",
				Slug:  "personal",
				Name:  "Personal",
				URL:   "https://drive.example.com/d/drv_1",
				Token: "secret-tok-123",
				Dir:   driveDir,
				Scope: "ro",
			},
		},
	}
	if err := config.Save(cfg); err != nil {
		t.Fatalf("config.Save: %v", err)
	}

	// Pause via cmdDrivesSetPaused
	out := captureStdout(t, func() {
		cmdDrivesSetPaused(cfg, []string{"personal"}, true, true)
	})
	var pauseResp struct {
		Drive  config.DriveMount `json:"drive"`
		Paused bool              `json:"paused"`
	}
	if err := json.Unmarshal([]byte(out), &pauseResp); err != nil {
		t.Fatalf("unmarshal pause json: %v (out=%q)", err, out)
	}
	if !pauseResp.Paused || !pauseResp.Drive.Paused {
		t.Fatalf("expected paused=true, got %+v", pauseResp)
	}
	if pauseResp.Drive.Token != "" {
		t.Fatalf("expected redacted token in JSON output, got %q", pauseResp.Drive.Token)
	}

	loaded, err := config.Load()
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	if len(loaded.Drives) != 1 || !loaded.Drives[0].Paused {
		t.Fatalf("expected paused persisted in config.json, got %+v", loaded.Drives)
	}

	// Single-drive status on paused ro mount should report paused=true and unpushed_local_edits=1.
	scoped := scopedDriveConfig(loaded, loaded.Drives[0])
	scoped.URL = "" // skip live server health request
	statusOut := captureStdout(t, func() {
		cmdStatusSingle(context.Background(), scoped, loaded.StateDir, true)
	})
	var statusResp map[string]any
	if err := json.Unmarshal([]byte(statusOut), &statusResp); err != nil {
		t.Fatalf("unmarshal status json: %v (out=%q)", err, statusOut)
	}
	if pausedVal, _ := statusResp["paused"].(bool); !pausedVal {
		t.Fatalf("expected paused=true in single status JSON, got %v", statusResp["paused"])
	}
	if unpushed, _ := statusResp["unpushed_local_edits"].(float64); unpushed != 1 {
		t.Fatalf("expected unpushed_local_edits=1, got %v", statusResp["unpushed_local_edits"])
	}

	// Resume
	_ = captureStdout(t, func() {
		cmdDrivesSetPaused(loaded, []string{"personal"}, false, true)
	})
	loaded2, err := config.Load()
	if err != nil {
		t.Fatalf("config.Load after resume: %v", err)
	}
	if loaded2.Drives[0].Paused {
		t.Fatalf("expected paused=false after resume")
	}
}

func TestDrivesMountAll(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("CLANKER_DRIVE_CONFIG", filepath.Join(home, ".config", "clanker-drive", "config.json"))
	t.Setenv("CLANKER_DRIVE_URL", "")
	t.Setenv("CLANKER_DRIVE_TOKEN", "")

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/drives" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"drives": []map[string]any{
					{
						"id":          "drv_own",
						"slug":        "personal",
						"name":        "Personal",
						"role":        "owner",
						"scope":       "rw",
						"is_shared":   false,
						"owner_email": "me@example.com",
						"url":         srvURL + "/d/drv_own",
					},
					{
						"id":          "drv_shared",
						"slug":        "team",
						"name":        "Team",
						"role":        "viewer",
						"scope":       "ro",
						"is_shared":   true,
						"owner_email": "alice@example.com",
						"url":         srvURL + "/d/drv_shared",
					},
				},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	srvURL = srv.URL

	cfg := config.Config{
		RootDir:  filepath.Join(home, "clanker-drive"),
		StateDir: filepath.Join(home, ".config", "clanker-drive"),
		Device:   "test-dev",
		Cloud: &config.CloudAuth{
			URL:   srvURL,
			Token: "acct-tok-secret",
		},
	}
	if err := config.Save(cfg); err != nil {
		t.Fatalf("config.Save: %v", err)
	}

	// First mount --all --no-sync --json
	out1 := captureStdout(t, func() {
		cmdDrivesMountAll(context.Background(), cfg, false, true, true)
	})
	var res1 struct {
		Mounted []struct {
			Drive config.DriveMount `json:"drive"`
		} `json:"mounted"`
		AlreadyMounted []string `json:"already_mounted"`
	}
	if err := json.Unmarshal([]byte(out1), &res1); err != nil {
		t.Fatalf("unmarshal mount --all: %v (out=%q)", err, out1)
	}
	if len(res1.Mounted) != 2 {
		t.Fatalf("expected 2 mounted drives, got %d", len(res1.Mounted))
	}
	if res1.AlreadyMounted == nil || len(res1.AlreadyMounted) != 0 {
		t.Fatalf("expected empty non-nil already_mounted slice, got %#v", res1.AlreadyMounted)
	}
	for _, m := range res1.Mounted {
		if m.Drive.Token != "" {
			t.Fatalf("expected redacted token, got %q", m.Drive.Token)
		}
	}

	// Second mount --all should skip both already-mounted drives.
	loaded, err := config.Load()
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	out2 := captureStdout(t, func() {
		cmdDrivesMountAll(context.Background(), loaded, false, true, true)
	})
	var res2 struct {
		Mounted        []any    `json:"mounted"`
		AlreadyMounted []string `json:"already_mounted"`
	}
	if err := json.Unmarshal([]byte(out2), &res2); err != nil {
		t.Fatalf("unmarshal second mount --all: %v (out=%q)", err, out2)
	}
	if len(res2.Mounted) != 0 || len(res2.AlreadyMounted) != 2 {
		t.Fatalf("expected 0 mounted and 2 already_mounted, got %+v", res2)
	}
}

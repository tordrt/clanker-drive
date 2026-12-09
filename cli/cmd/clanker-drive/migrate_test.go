package main

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"clanker-drive/internal/config"
	kbsync "clanker-drive/internal/sync"
)

func TestClassifyComparison(t *testing.T) {
	cases := []struct {
		name string
		r    kbsync.CompareResult
		want compareCase
	}{
		{"missing folder", kbsync.CompareResult{RemoteFiles: 3, RemoteOnly: []string{"a", "b", "c"}}, caseLocalEmpty},
		{"both empty", kbsync.CompareResult{}, caseLocalEmpty},
		{"cloud empty", kbsync.CompareResult{LocalFiles: 2, LocalOnly: []string{"a", "b"}}, caseCloudEmpty},
		{"identical", kbsync.CompareResult{LocalFiles: 2, RemoteFiles: 2, Identical: []string{"a", "b"}}, caseSubset},
		{"local superset", kbsync.CompareResult{LocalFiles: 2, RemoteFiles: 1, Identical: []string{"a"}, LocalOnly: []string{"b"}}, caseSubset},
		{"cloud superset", kbsync.CompareResult{LocalFiles: 1, RemoteFiles: 2, Identical: []string{"a"}, RemoteOnly: []string{"b"}}, caseSubset},
		{"both extras", kbsync.CompareResult{LocalFiles: 2, RemoteFiles: 2, Identical: []string{"a"}, LocalOnly: []string{"b"}, RemoteOnly: []string{"c"}}, caseDiverged},
		{"one differs", kbsync.CompareResult{LocalFiles: 1, RemoteFiles: 1, Differ: []string{"a"}}, caseDiverged},
	}
	for _, tc := range cases {
		if got := classifyComparison(tc.r); got != tc.want {
			t.Errorf("%s: got %s, want %s", tc.name, got, tc.want)
		}
	}
}

func TestDecideHomeSwitch(t *testing.T) {
	cases := []struct {
		name             string
		c                compareCase
		existing         homeChoice
		yes, interactive bool
		want             homeDecision
	}{
		{"empty folder downloads silently", caseLocalEmpty, "", false, false, homeDecision{Choice: choiceMerge}},
		{"subset proceeds silently", caseSubset, "", false, false, homeDecision{Choice: choiceMerge}},
		{"cloud empty asks once", caseCloudEmpty, "", false, true, homeDecision{Choice: choiceMerge, Prompt: promptConfirmUpload}},
		{"cloud empty --yes", caseCloudEmpty, "", true, false, homeDecision{Choice: choiceMerge}},
		{"cloud empty non-interactive needs --yes", caseCloudEmpty, "", false, false, homeDecision{Prompt: promptConfirmUpload, NeedsInput: true}},
		{"diverged prompts", caseDiverged, "", false, true, homeDecision{Choice: choiceMerge, Prompt: promptChoose}},
		{"diverged non-interactive never guesses", caseDiverged, "", false, false, homeDecision{Prompt: promptChoose, NeedsInput: true}},
		{"diverged --yes still needs a choice", caseDiverged, "", true, false, homeDecision{Prompt: promptChoose, NeedsInput: true}},
		{"diverged --existing=cloud", caseDiverged, choiceCloud, false, false, homeDecision{Choice: choiceCloud}},
		{"explicit separate wins over silent merge", caseSubset, choiceSeparate, false, true, homeDecision{Choice: choiceSeparate}},
	}
	for _, tc := range cases {
		if got := decideHomeSwitch(tc.c, tc.existing, tc.yes, tc.interactive); got != tc.want {
			t.Errorf("%s: got %+v, want %+v", tc.name, got, tc.want)
		}
	}
	if _, err := parseExistingFlag("overwrite"); err == nil {
		t.Errorf("there must be no overwrite-cloud choice")
	}
	for _, v := range []string{"merge", "Cloud", " separate "} {
		if _, err := parseExistingFlag(v); err != nil {
			t.Errorf("parseExistingFlag(%q): %v", v, err)
		}
	}
}

func TestComputePreflight(t *testing.T) {
	r := kbsync.CompareResult{LocalSizes: map[string]int64{"a.md": 10, "video.mov": 500, "b.md": 30}}
	pf := computePreflight(r, 100, -1)
	if pf.QuotaKnown || !pf.Fits || pf.UploadBytes != 40 {
		t.Fatalf("unknown quota: %+v", pf)
	}
	if !reflect.DeepEqual(pf.Oversize, []oversizeFile{{Path: "video.mov", Size: 500}}) {
		t.Fatalf("oversize = %+v", pf.Oversize)
	}
	if pf := computePreflight(r, 100, 39); !pf.QuotaKnown || pf.Fits {
		t.Fatalf("40 bytes must not fit in 39: %+v", pf)
	}
	if pf := computePreflight(r, 100, 40); !pf.Fits {
		t.Fatalf("40 bytes fit in 40 (oversize files stay local): %+v", pf)
	}
	if pf := computePreflight(r, 0, 1000); len(pf.Oversize) != 0 || pf.UploadBytes != 540 {
		t.Fatalf("no per-file limit known: %+v", pf)
	}
}

func TestHomeLayoutApplies(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	defaultRoot := config.DefaultCloudRootDir()

	fresh := config.Config{Dir: filepath.Join(home, "clanker-drive")}
	if !homeLayoutApplies(fresh, defaultRoot, "", false) {
		t.Errorf("fresh login must use the home layout")
	}
	if homeLayoutApplies(fresh, defaultRoot, "team", false) {
		t.Errorf("fresh login with --drive keeps the root layout")
	}
	if homeLayoutApplies(fresh, filepath.Join(home, "clanker-drive"), "", false) {
		t.Errorf("--root-dir equal to the home folder would nest drives; keep the old layout")
	}
	if homeLayoutApplies(fresh, filepath.Join(home, "clanker-drive", "drives"), "", false) {
		t.Errorf("--root-dir inside the home folder would nest drives; keep the old layout")
	}

	legacy := config.Config{URL: "https://drive.example.workers.dev", Token: "t", Dir: filepath.Join(home, "clanker-drive")}
	if !homeLayoutApplies(legacy, defaultRoot, "", false) {
		t.Errorf("legacy config switches with the home layout")
	}
	if !homeLayoutApplies(legacy, defaultRoot, "personal", false) {
		t.Errorf("legacy config may name its target drive")
	}
	if homeLayoutApplies(legacy, defaultRoot, "", true) {
		t.Errorf("--reset-state keeps its previous behaviour")
	}

	multi := config.Config{Cloud: &config.CloudAuth{URL: "https://api.clankerdrive.com", Token: "t"}}
	if homeLayoutApplies(multi, defaultRoot, "", false) {
		t.Errorf("existing multi-drive configs must be left untouched")
	}

	if got, want := defaultRoot, filepath.Join(home, "clanker-drives"); got != want {
		t.Errorf("DefaultCloudRootDir = %s, want %s", got, want)
	}
	if got, want := config.DefaultMountDir(defaultRoot, "team", "d2", "", false, []string{fresh.Dir}), filepath.Join(home, "clanker-drives", "team"); got != want {
		t.Errorf("owned drive dir = %s, want %s", got, want)
	}
	if got, want := config.DefaultMountDir(defaultRoot, "notes", "d3", "a@b.c", true, []string{fresh.Dir}), filepath.Join(home, "clanker-drives", "shared", "notes"); got != want {
		t.Errorf("shared drive dir = %s, want %s", got, want)
	}
	if err := config.ValidateMountDirs([]config.DriveMount{
		{ID: "p", Dir: fresh.Dir}, {ID: "t", Dir: filepath.Join(defaultRoot, "team")}, {ID: "s", Dir: filepath.Join(defaultRoot, "shared", "notes")},
	}); err != nil {
		t.Errorf("home + sibling root must not overlap: %v", err)
	}
}

func TestArchiveAndLatestLegacyArchive(t *testing.T) {
	stateDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(stateDir, "manifest.json"), []byte(`{"last_seq":7,"files":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{URL: "https://drive.example.workers.dev", Token: "secret", Dir: "/tmp/cd", Device: "laptop", StateDir: stateDir}
	now := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)

	dir1, err := archiveLegacyState(cfg, now, legacyArchive{CloudDriveID: "d1", Choice: "merge"})
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(dir1) != "2026-12-08" {
		t.Errorf("archive dir = %s", dir1)
	}
	if _, err := os.Stat(filepath.Join(stateDir, "manifest.json")); !os.IsNotExist(err) {
		t.Errorf("legacy manifest must move into the archive")
	}
	if _, err := os.Stat(filepath.Join(dir1, "manifest.json")); err != nil {
		t.Errorf("archived manifest missing: %v", err)
	}
	if info, err := os.Stat(filepath.Join(dir1, legacyInfoFile)); err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("legacy.json must exist with 0600 perms (holds a token): %v %v", info, err)
	}

	dir2, err := archiveLegacyState(cfg, now.Add(time.Hour), legacyArchive{})
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(dir2) != "2026-12-08-2" {
		t.Errorf("second archive the same day = %s", dir2)
	}
	latest, info, err := latestLegacyArchive(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	if latest != dir2 || info.URL != cfg.URL || info.Token != "secret" || info.HadManifest {
		t.Errorf("latest = %s %+v", latest, info)
	}
	if _, _, err := latestLegacyArchive(t.TempDir()); err == nil {
		t.Errorf("expected an error without archives")
	}
}

func TestUnarchiveLegacyStateRestoresManifestAndDropsArchive(t *testing.T) {
	stateDir := t.TempDir()
	manifest := filepath.Join(stateDir, "manifest.json")
	if err := os.WriteFile(manifest, []byte(`{"last_seq":7,"files":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{URL: "https://drive.example.workers.dev", Token: "secret", Dir: "/tmp/cd", StateDir: stateDir}
	dir, err := archiveLegacyState(cfg, time.Now(), legacyArchive{})
	if err != nil {
		t.Fatal(err)
	}
	unarchiveLegacyState(cfg, dir)
	if raw, err := os.ReadFile(manifest); err != nil || !strings.Contains(string(raw), `"last_seq":7`) {
		t.Fatalf("manifest not restored: %q %v", raw, err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("archive dir should be gone after undo: %v", err)
	}
	if _, _, err := latestLegacyArchive(stateDir); err == nil {
		t.Fatalf("rollback must not find an undone archive")
	}
}

func TestAgentConfigsMentioning(t *testing.T) {
	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".cursor"), 0o755)
	_ = os.WriteFile(filepath.Join(home, ".claude.json"), []byte(`{"mcpServers":{"drive":{"url":"https://Drive.Example.workers.dev/mcp"}}}`), 0o600)
	_ = os.WriteFile(filepath.Join(home, ".cursor", "mcp.json"), []byte(`{"mcpServers":{}}`), 0o600)
	_ = os.WriteFile(filepath.Join(home, ".mcp.json"), []byte(`url = "https://drive.example.workers.dev/mcp"`), 0o600)
	before, _ := os.ReadFile(filepath.Join(home, ".claude.json"))

	got := agentConfigsMentioning(home, "https://drive.example.workers.dev")
	want := []string{filepath.Join(home, ".claude.json"), filepath.Join(home, ".mcp.json")}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
	after, _ := os.ReadFile(filepath.Join(home, ".claude.json"))
	if string(before) != string(after) {
		t.Errorf("agent configs must never be modified")
	}
}

func TestAsideDirAndFormatting(t *testing.T) {
	base := filepath.Join(t.TempDir(), "clanker-drive")
	now := time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC)
	first := asideDir(base, now)
	if first != base+".before-cloud-2026-12-08" {
		t.Errorf("aside = %s", first)
	}
	_ = os.MkdirAll(first, 0o755)
	if second := asideDir(base, now); second != first+"-2" {
		t.Errorf("aside when taken = %s", second)
	}
	for n, want := range map[int]string{0: "0", 999: "999", 1284: "1,284", 1234567: "1,234,567"} {
		if got := formatCount(n); got != want {
			t.Errorf("formatCount(%d) = %s", n, got)
		}
	}
	note := movedNoteContent(now, "tord-mbp", "personal")
	for _, s := range []string{"# This drive moved to Clanker Drive Cloud", "On 2026-12-08, tord-mbp switched", `(cloud drive "personal")`, "`clanker-drive login`"} {
		if !strings.Contains(note, s) {
			t.Errorf("note missing %q:\n%s", s, note)
		}
	}
}

func TestResolveWherePrefersHomeDrive(t *testing.T) {
	t.Setenv("CLANKER_DRIVE_DRIVE", "")
	cfg := config.Config{
		Cloud:        &config.CloudAuth{URL: "https://api.example.com", Token: "t"},
		RootDir:      "/r/clanker-drives",
		DefaultDrive: "team-id",
		HomeDrive:    "home-id",
		Drives: []config.DriveMount{
			{ID: "home-id", Slug: "personal", URL: "https://api.example.com/d/home-id", Dir: "/r/clanker-drive"},
			{ID: "team-id", Slug: "team", URL: "https://api.example.com/d/team-id", Dir: "/r/clanker-drives/team"},
		},
	}
	m, err := resolveWhere(cfg, "", "/r/clanker-drives/team/sub")
	if err != nil || m.Dir != "/r/clanker-drive" {
		t.Fatalf("no selector -> home drive, got %v %v", m.Dir, err)
	}
	m, err = resolveWhere(cfg, "team", "")
	if err != nil || m.Dir != "/r/clanker-drives/team" {
		t.Fatalf("--drive team, got %v %v", m.Dir, err)
	}
	cfg.HomeDrive = ""
	m, err = resolveWhere(cfg, "", "")
	if err != nil || m.Dir != "/r/clanker-drives/team" {
		t.Fatalf("no home drive -> default drive, got %v %v", m.Dir, err)
	}
	legacy := config.Config{URL: "https://drive.example.workers.dev", Token: "t", Dir: "/r/clanker-drive"}
	if m, err := resolveWhere(legacy, "", ""); err != nil || m.Dir != "/r/clanker-drive" {
		t.Fatalf("legacy config, got %v %v", m.Dir, err)
	}
}

func TestPlanLimitSkipLines(t *testing.T) {
	lines := planLimitSkipLines(map[string]string{
		"a": "quota_exceeded: drive storage quota exceeded",
		"b": kbsync.SkipQuotaExceeded + ": drive storage is full",
		"c": "file_too_large: file exceeds 10 bytes",
		"d": "symlink",
	})
	want := []string{
		"2 files not uploaded: storage full (upgrade or free space)",
		"1 file not uploaded: larger than your plan's file size limit",
	}
	if !reflect.DeepEqual(lines, want) {
		t.Errorf("got %q", lines)
	}
}

func TestLegacySwitchGuard(t *testing.T) {
	t.Setenv("CLANKER_DRIVE_CONFIG", filepath.Join(t.TempDir(), "config.json"))
	for _, k := range []string{"CLANKER_DRIVE_URL", "CLANKER_DRIVE_TOKEN", "CLANKER_DRIVE_DIR"} {
		t.Setenv(k, "")
	}
	legacy := config.Config{URL: "https://old.example.workers.dev", Token: "t", Dir: t.TempDir(), StateDir: t.TempDir()}
	if err := config.Save(legacy); err != nil {
		t.Fatal(err)
	}
	guard := legacySwitchGuard(legacy)
	if guard == nil || guard() != nil {
		t.Fatalf("guard must pass while the config is unchanged")
	}
	switched := config.Config{
		StateDir: legacy.StateDir,
		Cloud:    &config.CloudAuth{URL: "https://api.example.com", Token: "c"},
		Drives:   []config.DriveMount{{ID: "d1", Slug: "personal", URL: "https://api.example.com/d/d1", Dir: legacy.Dir}},
	}
	if err := config.Save(switched); err != nil {
		t.Fatal(err)
	}
	if guard() == nil {
		t.Fatalf("guard must refuse once login switched the device to the cloud")
	}
	if legacySwitchGuard(switched) != nil {
		t.Fatalf("multi-drive configs need no guard")
	}
}

func TestMergeOptionText(t *testing.T) {
	r := kbsync.CompareResult{LocalOnly: []string{"a"}, Differ: []string{"b", "c"}}
	got := mergeOptionText(r)
	want := "upload 1 file only here, keep both versions of 2 differing files\n     (yours saved as .conflict-* files)"
	if got != want {
		t.Fatalf("got %q\nwant %q", got, want)
	}
	if got := mergeOptionText(kbsync.CompareResult{RemoteOnly: []string{"x", "y"}}); got != "download 2 files only in the cloud" {
		t.Fatalf("got %q", got)
	}
}

func TestBillingMigrateURL(t *testing.T) {
	if got, want := billingMigrateURL(3_221_225_472), "https://app.clankerdrive.com/billing?need_bytes=3221225472&reason=migrate"; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
	if got, want := billingMigrateURL(0), "https://app.clankerdrive.com/billing?reason=migrate"; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

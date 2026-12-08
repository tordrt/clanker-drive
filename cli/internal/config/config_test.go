package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDefaultMountDirAndDisambiguation(t *testing.T) {
	root := filepath.Join(t.TempDir(), "clanker-drive")

	// Owned drive -> <root>/<slug>
	d1 := DefaultMountDir(root, "personal", "drv_owner_111", "me@example.com", false, nil)
	if d1 != filepath.Join(root, "personal") {
		t.Fatalf("expected owned personal dir %q, got %q", filepath.Join(root, "personal"), d1)
	}

	// Shared drive with same slug "personal" -> <root>/shared/personal (no collision with owned!)
	d2 := DefaultMountDir(root, "personal", "drv_alice_222", "alice@example.com", true, []string{d1})
	if d2 != filepath.Join(root, "shared", "personal") {
		t.Fatalf("expected shared personal dir %q, got %q", filepath.Join(root, "shared", "personal"), d2)
	}

	// Second shared drive with slug "personal" -> <root>/shared/personal-bob
	d3 := DefaultMountDir(root, "personal", "drv_bob_333", "bob@example.com", true, []string{d1, d2})
	if d3 != filepath.Join(root, "shared", "personal-bob") {
		t.Fatalf("expected disambiguated shared dir %q, got %q", filepath.Join(root, "shared", "personal-bob"), d3)
	}

	// Third shared drive from another bob -> falls back to -<shortID>
	d4 := DefaultMountDir(root, "personal", "drv_bob2_444", "bob@other.org", true, []string{d1, d2, d3})
	if d4 != filepath.Join(root, "shared", "personal-drv_bob2") {
		t.Fatalf("expected short-id disambiguated dir %q, got %q", filepath.Join(root, "shared", "personal-drv_bob2"), d4)
	}
}

func TestValidateMountDirsRejectsOverlaps(t *testing.T) {
	root := t.TempDir()
	okMounts := []DriveMount{
		{ID: "d1", Slug: "personal", Dir: filepath.Join(root, "personal")},
		{ID: "d2", Slug: "team", Dir: filepath.Join(root, "shared", "team")},
	}
	if err := ValidateMountDirs(okMounts); err != nil {
		t.Fatalf("expected non-overlapping mounts to pass, got %v", err)
	}

	nested := []DriveMount{
		{ID: "d1", Slug: "root", Dir: root},
		{ID: "d2", Slug: "sub", Dir: filepath.Join(root, "sub")},
	}
	if err := ValidateMountDirs(nested); err == nil {
		t.Fatalf("expected nested mounts to fail validation")
	}

	dup := []DriveMount{
		{ID: "d1", Slug: "a", Dir: filepath.Join(root, "same")},
		{ID: "d2", Slug: "b", Dir: filepath.Join(root, "same")},
	}
	if err := ValidateMountDirs(dup); err == nil {
		t.Fatalf("expected duplicate mount dirs to fail validation")
	}
}

func TestResolveMountAndTokenFallback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "clanker-drive")
	stateDir := t.TempDir()
	cfg := Config{
		RootDir:      root,
		DefaultDrive: "drv_1",
		StateDir:     stateDir,
		Cloud: &CloudAuth{
			URL:   "https://api.clankerdrive.com",
			Token: "account-tok-123",
		},
		Drives: []DriveMount{
			{
				ID:    "drv_1",
				Slug:  "personal",
				URL:   "https://api.clankerdrive.com/d/drv_1",
				Dir:   filepath.Join(root, "personal"),
				Role:  "owner",
				Scope: "rw",
			},
			{
				ID:       "drv_2",
				Slug:     "personal",
				URL:      "https://api.clankerdrive.com/d/drv_2",
				Dir:      filepath.Join(root, "shared", "personal"),
				Role:     "viewer",
				Scope:    "ro",
				IsShared: true,
			},
			{
				ID:    "drv_3",
				Slug:  "selfhosted",
				URL:   "https://my.drive.example",
				Token: "custom-tok-999",
				Dir:   filepath.Join(root, "selfhosted"),
			},
			{
				ID:       "drv_4",
				Slug:     "team",
				URL:      "https://api.clankerdrive.com/d/drv_4",
				Dir:      filepath.Join(root, "shared", "team"),
				Role:     "editor",
				Scope:    "rw",
				IsShared: true,
			},
			{
				ID:       "drv_5",
				Slug:     "team",
				URL:      "https://api.clankerdrive.com/d/drv_5",
				Dir:      filepath.Join(root, "shared", "team-bob"),
				Role:     "viewer",
				Scope:    "ro",
				IsShared: true,
			},
		},
	}

	// Token fallback: drv_1 inherits Cloud.Token, drv_3 keeps its own token.
	mounts := cfg.EffectiveMounts()
	if mounts[0].Token != "account-tok-123" {
		t.Fatalf("expected cloud token fallback, got %q", mounts[0].Token)
	}
	if mounts[2].Token != "custom-tok-999" {
		t.Fatalf("expected explicit mount token, got %q", mounts[2].Token)
	}

	// Owned "personal" resolves directly via <root>/personal; shared resolves via "shared/personal".
	m, err := cfg.ResolveMount("personal", "")
	if err != nil || m.ID != "drv_1" {
		t.Fatalf("expected drv_1 via 'personal', got %+v (err=%v)", m, err)
	}
	m, err = cfg.ResolveMount("shared/personal", "")
	if err != nil || m.ID != "drv_2" || !m.IsReadOnly() {
		t.Fatalf("expected drv_2 (ro) via shared/personal, got %+v (err=%v)", m, err)
	}

	// Two shared drives with slug "team" -> ambiguous unless disambiguated by folder or ID.
	if _, err := cfg.ResolveMount("team", ""); err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Fatalf("expected ambiguous slug error for 'team', got %v", err)
	}
	m, err = cfg.ResolveMount("shared/team-bob", "")
	if err != nil || m.ID != "drv_5" {
		t.Fatalf("expected drv_5 via shared/team-bob, got %+v (err=%v)", m, err)
	}

	// CWD inside a mounted drive auto-selects it.
	m, err = cfg.ResolveMount("", filepath.Join(root, "shared", "personal", "notes"))
	if err != nil || m.ID != "drv_2" {
		t.Fatalf("expected cwd auto-detection to pick drv_2, got %+v (err=%v)", m, err)
	}

	// Empty selector + unrelated cwd falls back to DefaultDrive.
	m, err = cfg.ResolveMount("", "/tmp")
	if err != nil || m.ID != "drv_1" {
		t.Fatalf("expected DefaultDrive drv_1, got %+v (err=%v)", m, err)
	}

	// DriveStateDir isolates per drive ID in multi-drive mode.
	if got := cfg.DriveStateDir(m); got != filepath.Join(stateDir, "drives", "drv_1") {
		t.Fatalf("unexpected DriveStateDir: %q", got)
	}
}

func TestLegacySingleDriveCompat(t *testing.T) {
	stateDir := t.TempDir()
	cfg := Config{
		URL:      "https://self.example",
		Token:    "tok-1234567890123456",
		Dir:      "/tmp/my-drive",
		StateDir: stateDir,
	}
	if cfg.IsMultiDrive() {
		t.Fatalf("expected legacy config not to be multi-drive")
	}
	mounts := cfg.EffectiveMounts()
	if len(mounts) != 1 || mounts[0].URL != "https://self.example" || mounts[0].Dir != "/tmp/my-drive" {
		t.Fatalf("unexpected legacy EffectiveMounts: %+v", mounts)
	}
	if got := cfg.DriveStateDir(mounts[0]); got != stateDir {
		t.Fatalf("expected legacy DriveStateDir to be stateDir directly, got %q", got)
	}
}

func TestCrossOriginTokenIsolationAndSymlinkOverlap(t *testing.T) {
	cfg := Config{
		Cloud: &CloudAuth{
			URL:   "https://api.clankerdrive.com",
			Token: "cloud-secret-token",
		},
	}
	sameOriginMount := DriveMount{ID: "drv_1", URL: "https://api.clankerdrive.com/d/drv_1"}
	crossOriginMount := DriveMount{ID: "drv_2", URL: "https://evil.example.com/d/drv_2"}
	if got := cfg.EffectiveToken(sameOriginMount); got != "cloud-secret-token" {
		t.Fatalf("expected same-origin mount to inherit cloud token, got %q", got)
	}
	if got := cfg.EffectiveToken(crossOriginMount); got != "" {
		t.Fatalf("expected cross-origin mount NOT to inherit cloud token, got %q", got)
	}
	if red := (DriveMount{ID: "drv_1", Token: "secret"}).Redacted(); red.Token != "" {
		t.Fatalf("expected Redacted() to clear Token, got %q", red.Token)
	}

	tmp := t.TempDir()
	realDir := filepath.Join(tmp, "private")
	if err := os.MkdirAll(realDir, 0o700); err != nil {
		t.Fatal(err)
	}
	linkDir := filepath.Join(tmp, "alias")
	if err := os.Symlink(realDir, linkDir); err != nil {
		t.Skipf("symlink not supported: %v", err)
	}
	err := ValidateMountDirs([]DriveMount{
		{ID: "a", Slug: "private", Dir: realDir},
		{ID: "b", Slug: "shared", Dir: filepath.Join(linkDir, "sub")},
	})
	if err == nil {
		t.Fatalf("expected ValidateMountDirs to reject symlink-nested mount directory")
	}
}

func TestSkillDirs(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("CLANKER_DRIVE_SKILL_DIR", "")
	t.Setenv("CLAUDE_CONFIG_DIR", "")
	agents := filepath.Join(home, ".agents", "skills", "clanker-drive")

	// No ~/.claude: only the agents dir.
	if got := SkillDirs(); len(got) != 1 || got[0] != agents {
		t.Fatalf("SkillDirs without ~/.claude = %v", got)
	}

	// ~/.claude exists: also write the Claude Code skill dir.
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	claude := filepath.Join(home, ".claude", "skills", "clanker-drive")
	if got := SkillDirs(); len(got) != 2 || got[0] != agents || got[1] != claude {
		t.Fatalf("SkillDirs with ~/.claude = %v", got)
	}

	// CLAUDE_CONFIG_DIR replaces ~/.claude when set.
	altClaude := filepath.Join(home, "alt-claude")
	t.Setenv("CLAUDE_CONFIG_DIR", altClaude)
	if got := SkillDirs(); len(got) != 1 {
		t.Fatalf("SkillDirs with missing CLAUDE_CONFIG_DIR = %v", got)
	}
	if err := os.MkdirAll(altClaude, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := SkillDirs(); len(got) != 2 || got[1] != filepath.Join(altClaude, "skills", "clanker-drive") {
		t.Fatalf("SkillDirs with CLAUDE_CONFIG_DIR = %v", got)
	}

	// Explicit override: only that dir.
	override := filepath.Join(home, "custom-skill")
	t.Setenv("CLANKER_DRIVE_SKILL_DIR", override)
	if got := SkillDirs(); len(got) != 1 || got[0] != override {
		t.Fatalf("SkillDirs with override = %v", got)
	}
}

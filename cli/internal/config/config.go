package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

const DefaultMaxSyncFileBytes int64 = 256 * 1024 * 1024 // 256 MiB per-device daemon auto-sync default

// CloudAuth stores account-scoped device credentials for Clanker Drive Cloud.
type CloudAuth struct {
	URL       string `json:"url"`
	Token     string `json:"token"`
	DeviceID  string `json:"device_id,omitempty"`
	UserEmail string `json:"user_email,omitempty"`
}

// DriveMount describes a single mounted drive in multi-drive mode.
type DriveMount struct {
	ID               string `json:"id"`
	Slug             string `json:"slug"`
	Name             string `json:"name,omitempty"`
	URL              string `json:"url"`
	Token            string `json:"token,omitempty"` // optional; falls back to Cloud.Token when empty
	Dir              string `json:"dir"`
	Role             string `json:"role,omitempty"`  // owner | editor | viewer
	Scope            string `json:"scope,omitempty"` // rw | ro
	IsShared         bool   `json:"is_shared,omitempty"`
	OwnerEmail       string `json:"owner_email,omitempty"`
	MaxSyncFileBytes *int64 `json:"max_sync_file_bytes,omitempty"`
	Paused           bool   `json:"paused,omitempty"`
}

// IsReadOnly reports whether this mount is known to be read-only.
func (m DriveMount) IsReadOnly() bool {
	return strings.EqualFold(strings.TrimSpace(m.Scope), "ro") ||
		strings.EqualFold(strings.TrimSpace(m.Role), "viewer")
}

// Redacted returns a copy of the mount with any per-mount bearer token cleared,
// safe for JSON output or logging.
func (m DriveMount) Redacted() DriveMount {
	m.Token = ""
	return m
}

// SameOrigin reports whether two URLs share the exact same scheme and host
// (normalizing case and default http/https ports).
func SameOrigin(rawA, rawB string) bool {
	a, err := url.Parse(strings.TrimSpace(rawA))
	if err != nil || a.Scheme == "" || a.Host == "" {
		return false
	}
	b, err := url.Parse(strings.TrimSpace(rawB))
	if err != nil || b.Scheme == "" || b.Host == "" {
		return false
	}
	sa := strings.ToLower(a.Scheme)
	sb := strings.ToLower(b.Scheme)
	if sa != sb {
		return false
	}
	return normalizeHostPort(sa, a) == normalizeHostPort(sb, b)
}

func normalizeHostPort(scheme string, u *url.URL) string {
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	if port == "" {
		return host
	}
	return host + ":" + port
}

// DisplayName returns a human-readable identifier for this mount.
func (m DriveMount) DisplayName() string {
	if m.Slug != "" {
		return m.Slug
	}
	if m.Name != "" {
		return m.Name
	}
	if m.ID != "" {
		return m.ID
	}
	return "default"
}

type Config struct {
	URL              string       `json:"url,omitempty"`
	Token            string       `json:"token,omitempty"`
	Dir              string       `json:"dir,omitempty"`
	RootDir          string       `json:"root_dir,omitempty"`
	DefaultDrive     string       `json:"default_drive,omitempty"`
	HomeDrive        string       `json:"home_drive,omitempty"` // drive ID mounted at the home folder (~/clanker-drive)
	Device           string       `json:"device,omitempty"`
	MaxSyncFileBytes *int64       `json:"max_sync_file_bytes,omitempty"` // nil = default (256 MiB), 0 = unlimited
	Cloud            *CloudAuth   `json:"cloud,omitempty"`
	Drives           []DriveMount `json:"drives,omitempty"`
	StateDir         string       `json:"-"`

	// envOverrideURLToken tracks whether CLANKER_DRIVE_URL and CLANKER_DRIVE_TOKEN were both supplied via env.
	envOverrideURLToken bool
}

// EffectiveMaxSyncFileBytes returns the per-device auto-sync file size cap (0 = unlimited).
func (c Config) EffectiveMaxSyncFileBytes() int64 {
	if c.MaxSyncFileBytes == nil {
		return DefaultMaxSyncFileBytes
	}
	if *c.MaxSyncFileBytes <= 0 {
		return 0
	}
	return *c.MaxSyncFileBytes
}

// EffectiveMaxSyncFileBytesFor returns the effective auto-sync file size cap for a specific mount.
func (c Config) EffectiveMaxSyncFileBytesFor(m DriveMount) int64 {
	if m.MaxSyncFileBytes != nil {
		if *m.MaxSyncFileBytes <= 0 {
			return 0
		}
		return *m.MaxSyncFileBytes
	}
	return c.EffectiveMaxSyncFileBytes()
}

// IsMultiDrive reports whether the config uses multi-drive / cloud account mode.
func (c Config) IsMultiDrive() bool {
	if c.envOverrideURLToken {
		return false
	}
	return len(c.Drives) > 0 || c.Cloud != nil
}

// EnvOverride reports whether CLANKER_DRIVE_URL and CLANKER_DRIVE_TOKEN env vars override the config file.
func (c Config) EnvOverride() bool {
	return c.envOverrideURLToken
}

// HomeMount returns the mount configured as the home drive (see HomeDrive), if any.
func (c Config) HomeMount() (DriveMount, bool) {
	id := strings.TrimSpace(c.HomeDrive)
	if id == "" {
		return DriveMount{}, false
	}
	for _, m := range c.EffectiveMounts() {
		if m.ID == id {
			return m, true
		}
	}
	return DriveMount{}, false
}

// EffectiveRootDir returns the root directory for multi-drive mounts.
func (c Config) EffectiveRootDir() string {
	if strings.TrimSpace(c.RootDir) != "" {
		return ExpandHome(strings.TrimSpace(c.RootDir))
	}
	return DefaultMultiDriveRootDir()
}

// EffectiveToken resolves the bearer token for a drive mount (mount token -> same-origin cloud token -> same-origin legacy token).
func (c Config) EffectiveToken(m DriveMount) string {
	if t := strings.TrimSpace(m.Token); t != "" {
		return t
	}
	if c.Cloud != nil && SameOrigin(m.URL, c.Cloud.URL) {
		if t := strings.TrimSpace(c.Cloud.Token); t != "" {
			return t
		}
	}
	if c.URL == "" || SameOrigin(m.URL, c.URL) {
		return strings.TrimSpace(c.Token)
	}
	return ""
}

// EffectiveMounts returns the list of configured drive mounts, synthesizing a single mount
// from legacy top-level url/token/dir when multi-drive mounts are not configured or when
// CLANKER_DRIVE_URL + CLANKER_DRIVE_TOKEN env overrides are active.
func (c Config) EffectiveMounts() []DriveMount {
	if !c.envOverrideURLToken && len(c.Drives) > 0 {
		out := make([]DriveMount, 0, len(c.Drives))
		for _, m := range c.Drives {
			cp := m
			cp.URL = strings.TrimRight(strings.TrimSpace(cp.URL), "/")
			cp.Token = c.EffectiveToken(cp)
			if cp.Dir != "" {
				cp.Dir = ExpandHome(cp.Dir)
			}
			out = append(out, cp)
		}
		return out
	}
	if c.URL != "" && c.Token != "" {
		dir := c.Dir
		if dir == "" {
			dir = DefaultSyncDir()
		}
		return []DriveMount{
			{
				ID:               "default",
				Slug:             "default",
				URL:              strings.TrimRight(strings.TrimSpace(c.URL), "/"),
				Token:            strings.TrimSpace(c.Token),
				Dir:              ExpandHome(dir),
				MaxSyncFileBytes: c.MaxSyncFileBytes,
			},
		}
	}
	return nil
}

// DriveStateDir returns the state directory for a drive mount.
// Legacy single-drive configs use StateDir directly; multi-drive configs isolate per drive_id.
func (c Config) DriveStateDir(m DriveMount) string {
	if !c.IsMultiDrive() {
		return c.StateDir
	}
	key := SanitizeDriveKey(m.ID, m.Slug)
	return filepath.Join(c.StateDir, "drives", key)
}

// ResolveMount selects a single drive mount using:
// 1. explicit selector (flag or CLANKER_DRIVE_DRIVE) matched by ID, slug, or relative dir under RootDir
// 2. current working directory inside a mounted drive's Dir
// 3. Config.DefaultDrive
// 4. the sole mounted drive (if exactly 1)
func (c Config) ResolveMount(selector, cwd string) (DriveMount, error) {
	mounts := c.EffectiveMounts()
	if len(mounts) == 0 {
		if c.Cloud != nil && c.Cloud.Token != "" {
			return DriveMount{}, errors.New("no drives mounted (run 'clanker-drive drives ls' and 'clanker-drive drives mount <slug>')")
		}
		return DriveMount{}, errors.New("CLANKER_DRIVE_URL and CLANKER_DRIVE_TOKEN not configured (run 'clanker-drive login' or 'clanker-drive init')")
	}

	sel := strings.TrimSpace(selector)
	if sel == "" {
		sel = strings.TrimSpace(os.Getenv("CLANKER_DRIVE_DRIVE"))
	}
	if sel != "" {
		return matchMount(mounts, sel, c.EffectiveRootDir())
	}

	// Auto-detect from cwd if inside a mounted drive directory.
	if cwd != "" {
		if m, ok := matchMountByCwd(mounts, cwd); ok {
			return m, nil
		}
	}

	if def := strings.TrimSpace(c.DefaultDrive); def != "" {
		if m, err := matchMount(mounts, def, c.EffectiveRootDir()); err == nil {
			return m, nil
		}
	}

	if len(mounts) == 1 {
		return mounts[0], nil
	}

	var names []string
	for _, m := range mounts {
		label := m.Slug
		if m.IsShared {
			label = "shared/" + label
		}
		if m.ID != "" {
			names = append(names, fmt.Sprintf("%s (%s)", label, m.ID))
		} else {
			names = append(names, label)
		}
	}
	return DriveMount{}, fmt.Errorf("multiple drives mounted; pass --drive <slug|id> (mounted: %s)", strings.Join(names, ", "))
}

func matchMount(mounts []DriveMount, sel, rootDir string) (DriveMount, error) {
	// 1. Exact ID match
	for _, m := range mounts {
		if m.ID != "" && m.ID == sel {
			return m, nil
		}
	}
	// 2. Match relative path under rootDir (e.g. "shared/personal" or "personal")
	selSlash := strings.Trim(filepath.ToSlash(sel), "/")
	if rootDir != "" && selSlash != "" {
		cleanRoot := filepath.Clean(rootDir)
		for _, m := range mounts {
			if m.Dir == "" {
				continue
			}
			if rel, err := filepath.Rel(cleanRoot, filepath.Clean(m.Dir)); err == nil && !strings.HasPrefix(rel, "..") {
				if strings.EqualFold(filepath.ToSlash(rel), selSlash) {
					return m, nil
				}
			}
		}
	}
	// 3. Slug match (case-insensitive)
	var slugMatches []DriveMount
	for _, m := range mounts {
		if strings.EqualFold(m.Slug, sel) {
			slugMatches = append(slugMatches, m)
		}
	}
	if len(slugMatches) == 1 {
		return slugMatches[0], nil
	}
	if len(slugMatches) > 1 {
		var choices []string
		for _, m := range slugMatches {
			choices = append(choices, fmt.Sprintf("%s (%s)", m.ID, m.Dir))
		}
		return DriveMount{}, fmt.Errorf("drive slug %q is ambiguous; specify drive ID or folder: %s", sel, strings.Join(choices, ", "))
	}
	// 4. Name match (case-insensitive)
	var nameMatches []DriveMount
	for _, m := range mounts {
		if m.Name != "" && strings.EqualFold(m.Name, sel) {
			nameMatches = append(nameMatches, m)
		}
	}
	if len(nameMatches) == 1 {
		return nameMatches[0], nil
	}
	return DriveMount{}, fmt.Errorf("drive %q is not mounted (run 'clanker-drive drives ls')", sel)
}

func matchMountByCwd(mounts []DriveMount, cwd string) (DriveMount, bool) {
	cleanCwd := CanonicalMountPath(cwd)
	bestLen := -1
	var best DriveMount
	found := false
	for _, m := range mounts {
		if m.Dir == "" {
			continue
		}
		cleanDir := CanonicalMountPath(m.Dir)
		if SameOrNestedPath(cleanDir, cleanCwd) {
			if len(cleanDir) > bestLen {
				bestLen = len(cleanDir)
				best = m
				found = true
			}
		}
	}
	return best, found
}

// CanonicalMountPath resolves a path to an absolute, cleaned path while resolving
// symlinks along the longest existing ancestor so symlinked mount paths cannot
// bypass overlap or protected-directory checks.
func CanonicalMountPath(p string) string {
	expanded := ExpandHome(strings.TrimSpace(p))
	abs, err := filepath.Abs(expanded)
	if err != nil {
		abs = filepath.Clean(expanded)
	}
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(resolved)
	}
	// Walk upward until an existing ancestor can be resolved, then re-append tail segments.
	var tail []string
	cur := abs
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return abs
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, len(tail)+1)
			parts = append(parts, resolved)
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...))
		}
	}
}

// ValidateMountDirs ensures no two mounts share or nest inside each other's local directories.
func ValidateMountDirs(mounts []DriveMount) error {
	cleaned := make([]string, len(mounts))
	for i, m := range mounts {
		if strings.TrimSpace(m.Dir) == "" {
			return fmt.Errorf("drive %q has an empty local dir", m.DisplayName())
		}
		cleaned[i] = CanonicalMountPath(m.Dir)
	}
	for i := 0; i < len(mounts); i++ {
		for j := i + 1; j < len(mounts); j++ {
			a, b := cleaned[i], cleaned[j]
			if SameOrNestedPath(a, b) || SameOrNestedPath(b, a) {
				return fmt.Errorf("overlapping mount directories: %q (%s) and %q (%s)",
					mounts[i].DisplayName(), a, mounts[j].DisplayName(), b)
			}
		}
	}
	return nil
}

// SameOrNestedPath reports whether child is equal to or nested inside parent.
func SameOrNestedPath(parent, child string) bool {
	p, c := filepath.Clean(parent), filepath.Clean(child)
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		p = strings.ToLower(p)
		c = strings.ToLower(c)
	}
	if p == c {
		return true
	}
	rel, err := filepath.Rel(p, c)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// SanitizeSlug cleans a drive slug into a safe single directory component.
func SanitizeSlug(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == ' ' || r == '.' {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-_")
	if out == "" || out == "." || out == ".." {
		return "drive"
	}
	if len(out) > 48 {
		out = out[:48]
	}
	return out
}

// SanitizeDriveKey returns a filesystem-safe state key for a drive, preferring drive ID.
func SanitizeDriveKey(id, slug string) string {
	raw := strings.TrimSpace(id)
	if raw == "" {
		raw = strings.TrimSpace(slug)
	}
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "._")
	if out == "" {
		return "default"
	}
	if len(out) > 64 {
		out = out[:64]
	}
	return out
}

// DefaultMountDir computes the default local folder for a drive:
//   - Owned drives:  <rootDir>/<slug> (disambiguated with -<shortID> on collision)
//   - Shared drives: <rootDir>/shared/<slug> (disambiguated with -<ownerPrefix> or -<shortID> on collision)
func DefaultMountDir(rootDir, slug, driveID, ownerEmail string, isShared bool, existingDirs []string) string {
	safeSlug := SanitizeSlug(slug)
	base := rootDir
	if isShared {
		base = filepath.Join(rootDir, "shared")
	}
	inUse := func(candidate string) bool {
		cleanCand := CanonicalMountPath(candidate)
		for _, ex := range existingDirs {
			cleanEx := CanonicalMountPath(ex)
			if SameOrNestedPath(cleanCand, cleanEx) || SameOrNestedPath(cleanEx, cleanCand) {
				return true
			}
		}
		return false
	}

	cand := filepath.Join(base, safeSlug)
	if !inUse(cand) {
		return cand
	}

	if isShared && ownerEmail != "" {
		localPart := ownerEmail
		if at := strings.IndexByte(localPart, '@'); at > 0 {
			localPart = localPart[:at]
		}
		ownerPrefix := SanitizeSlug(localPart)
		if len(ownerPrefix) > 16 {
			ownerPrefix = ownerPrefix[:16]
		}
		if ownerPrefix != "" && ownerPrefix != "drive" {
			candOwner := filepath.Join(base, safeSlug+"-"+ownerPrefix)
			if !inUse(candOwner) {
				return candOwner
			}
		}
	}

	shortID := SanitizeDriveKey(driveID, "")
	if len(shortID) > 8 {
		shortID = shortID[:8]
	}
	if shortID != "" && shortID != "default" {
		candID := filepath.Join(base, safeSlug+"-"+shortID)
		if !inUse(candID) {
			return candID
		}
	}

	for n := 2; n < 1000; n++ {
		candN := filepath.Join(base, fmt.Sprintf("%s-%d", safeSlug, n))
		if !inUse(candN) {
			return candN
		}
	}
	return cand
}

func homeDir() string {
	h, err := os.UserHomeDir()
	if err != nil {
		return os.Getenv("HOME")
	}
	return h
}

func ExpandHome(p string) string {
	if p == "~" {
		return homeDir()
	}
	if strings.HasPrefix(p, "~/") || (runtime.GOOS == "windows" && strings.HasPrefix(p, `~\`)) {
		return filepath.Join(homeDir(), p[2:])
	}
	return p
}

func ConfigPath() string {
	if p := os.Getenv("CLANKER_DRIVE_CONFIG"); p != "" {
		return ExpandHome(p)
	}
	if runtime.GOOS == "windows" {
		if appData := os.Getenv("APPDATA"); appData != "" {
			return filepath.Join(appData, "clanker-drive", "config.json")
		}
		if dir, err := os.UserConfigDir(); err == nil && dir != "" {
			return filepath.Join(dir, "clanker-drive", "config.json")
		}
	}
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(ExpandHome(xdg), "clanker-drive", "config.json")
	}
	return filepath.Join(homeDir(), ".config", "clanker-drive", "config.json")
}

func DefaultStateDir() string {
	if p := os.Getenv("CLANKER_DRIVE_STATE_DIR"); p != "" {
		return ExpandHome(p)
	}
	if runtime.GOOS == "windows" {
		if local := os.Getenv("LOCALAPPDATA"); local != "" {
			return filepath.Join(local, "clanker-drive", "state")
		}
	}
	if xdg := os.Getenv("XDG_STATE_HOME"); xdg != "" {
		return filepath.Join(ExpandHome(xdg), "clanker-drive")
	}
	return filepath.Join(homeDir(), ".local", "state", "clanker-drive")
}

func DefaultSyncDir() string {
	return filepath.Join(homeDir(), "clanker-drive")
}

// DefaultMultiDriveRootDir is the implicit root for configs without root_dir (kept as
// ~/clanker-drive so existing multi-drive configs keep their layout).
func DefaultMultiDriveRootDir() string {
	return DefaultSyncDir()
}

// DefaultHomeDriveDir is where new cloud logins mount the personal (home) drive.
func DefaultHomeDriveDir() string {
	return DefaultSyncDir()
}

// DefaultCloudRootDir is the sibling root new cloud logins use for every drive other than
// the home drive: owned drives at <root>/<slug>, shared ones at <root>/shared/<slug>.
func DefaultCloudRootDir() string {
	return filepath.Join(homeDir(), "clanker-drives")
}

func SkillDir() string {
	if d := os.Getenv("CLANKER_DRIVE_SKILL_DIR"); d != "" {
		return ExpandHome(d)
	}
	return filepath.Join(homeDir(), ".agents", "skills", "clanker-drive")
}

// SkillDirs returns every directory the skill files should be written to.
// The first entry is SkillDir() and is required; any others are best-effort
// copies. Claude Code only reads its own skills dir ($CLAUDE_CONFIG_DIR or
// ~/.claude), so that dir's skills/clanker-drive is added when it exists. An
// explicit CLANKER_DRIVE_SKILL_DIR override returns only that directory.
func SkillDirs() []string {
	dirs := []string{SkillDir()}
	if os.Getenv("CLANKER_DRIVE_SKILL_DIR") != "" {
		return dirs
	}
	claudeHome := filepath.Join(homeDir(), ".claude")
	if d := os.Getenv("CLAUDE_CONFIG_DIR"); d != "" {
		claudeHome = ExpandHome(d)
	}
	if st, err := os.Stat(claudeHome); err == nil && st.IsDir() {
		dirs = append(dirs, filepath.Join(claudeHome, "skills", "clanker-drive"))
	}
	return dirs
}

func SkillPath() string {
	return filepath.Join(SkillDir(), "SKILL.md")
}

func SanitizeDevice(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		} else if r == '.' || r == '_' || r == ' ' {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "device"
	}
	if len(out) > 24 {
		out = out[:24]
	}
	return out
}

func Load() (Config, error) {
	var cfg Config
	if raw, err := os.ReadFile(ConfigPath()); err == nil {
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return cfg, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return cfg, err
	}

	envURL := os.Getenv("CLANKER_DRIVE_URL")
	envToken := os.Getenv("CLANKER_DRIVE_TOKEN")
	if envURL != "" {
		cfg.URL = envURL
	}
	if envToken != "" {
		cfg.Token = envToken
	}
	if envURL != "" && envToken != "" {
		cfg.envOverrideURLToken = true
	}
	if v := os.Getenv("CLANKER_DRIVE_DIR"); v != "" {
		cfg.Dir = v
	}
	if v := os.Getenv("CLANKER_DRIVE_ROOT_DIR"); v != "" {
		cfg.RootDir = v
	}
	if v := os.Getenv("CLANKER_DRIVE_DEVICE"); v != "" {
		cfg.Device = v
	}
	if v := strings.TrimSpace(os.Getenv("CLANKER_DRIVE_MAX_SYNC_FILE_BYTES")); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n >= 0 {
			cfg.MaxSyncFileBytes = &n
		}
	}

	cfg.URL = strings.TrimRight(strings.TrimSpace(cfg.URL), "/")
	cfg.Token = strings.TrimSpace(cfg.Token)
	if cfg.Dir == "" {
		cfg.Dir = DefaultSyncDir()
	}
	cfg.Dir = ExpandHome(cfg.Dir)
	if cfg.RootDir != "" {
		cfg.RootDir = ExpandHome(cfg.RootDir)
	}
	if cfg.Cloud != nil {
		cfg.Cloud.URL = strings.TrimRight(strings.TrimSpace(cfg.Cloud.URL), "/")
		cfg.Cloud.Token = strings.TrimSpace(cfg.Cloud.Token)
	}
	for i := range cfg.Drives {
		cfg.Drives[i].URL = strings.TrimRight(strings.TrimSpace(cfg.Drives[i].URL), "/")
		cfg.Drives[i].Token = strings.TrimSpace(cfg.Drives[i].Token)
		if cfg.Drives[i].Dir != "" {
			cfg.Drives[i].Dir = ExpandHome(cfg.Drives[i].Dir)
		}
	}
	cfg.StateDir = DefaultStateDir()

	if cfg.Device == "" {
		host, _ := os.Hostname()
		cfg.Device = SanitizeDevice(host)
	} else {
		cfg.Device = SanitizeDevice(cfg.Device)
	}

	return cfg, nil
}

func Save(cfg Config) error {
	p := ConfigPath()
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(dir, 0o700)
	}
	var cloudOut *CloudAuth
	if cfg.Cloud != nil {
		cloudOut = &CloudAuth{
			URL:       strings.TrimRight(strings.TrimSpace(cfg.Cloud.URL), "/"),
			Token:     strings.TrimSpace(cfg.Cloud.Token),
			DeviceID:  strings.TrimSpace(cfg.Cloud.DeviceID),
			UserEmail: strings.TrimSpace(cfg.Cloud.UserEmail),
		}
	}
	var drivesOut []DriveMount
	if len(cfg.Drives) > 0 {
		drivesOut = make([]DriveMount, len(cfg.Drives))
		for i, m := range cfg.Drives {
			drivesOut[i] = DriveMount{
				ID:               strings.TrimSpace(m.ID),
				Slug:             strings.TrimSpace(m.Slug),
				Name:             strings.TrimSpace(m.Name),
				URL:              strings.TrimRight(strings.TrimSpace(m.URL), "/"),
				Token:            strings.TrimSpace(m.Token),
				Dir:              m.Dir,
				Role:             strings.TrimSpace(m.Role),
				Scope:            strings.TrimSpace(m.Scope),
				IsShared:         m.IsShared,
				OwnerEmail:       strings.TrimSpace(m.OwnerEmail),
				MaxSyncFileBytes: m.MaxSyncFileBytes,
				Paused:           m.Paused,
			}
		}
	}
	out := Config{
		URL:              strings.TrimRight(strings.TrimSpace(cfg.URL), "/"),
		Token:            strings.TrimSpace(cfg.Token),
		Dir:              cfg.Dir,
		RootDir:          cfg.RootDir,
		DefaultDrive:     strings.TrimSpace(cfg.DefaultDrive),
		HomeDrive:        strings.TrimSpace(cfg.HomeDrive),
		Device:           cfg.Device,
		MaxSyncFileBytes: cfg.MaxSyncFileBytes,
		Cloud:            cloudOut,
		Drives:           drivesOut,
	}
	data, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	tmp, err := os.CreateTemp(filepath.Dir(p), ".cfg-tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, p); err != nil {
		return err
	}
	cleanup = false
	return nil
}

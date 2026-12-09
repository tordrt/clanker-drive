package main

// Home-drive layout for cloud logins and the self-hosted -> Clanker Drive Cloud switch.
//
// Every new cloud login mounts the personal drive at the home folder (~/clanker-drive) and
// other drives under a sibling root (~/clanker-drives). When `login` finds a legacy
// single-drive (self-hosted) config, it also does a final sync with the old server, compares
// the folder with the cloud drive, asks only when they diverged, archives the old sync state,
// and leaves a CLANKER-DRIVE-MOVED.md note on the old server for devices that haven't switched.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"clanker-drive/internal/client"
	"clanker-drive/internal/config"
	"clanker-drive/internal/daemon"
	kbsync "clanker-drive/internal/sync"
)

const (
	movedNoteName     = "CLANKER-DRIVE-MOVED.md"
	billingBaseURL    = "https://app.clankerdrive.com/billing"
	cloudTokensURL    = "https://app.clankerdrive.com/tokens"
	legacyStateSubdir = "legacy"
	legacyInfoFile    = "legacy.json"
)

type homeChoice string

const (
	choiceMerge    homeChoice = "merge"
	choiceCloud    homeChoice = "cloud"
	choiceSeparate homeChoice = "separate"
	choiceCancel   homeChoice = "cancel"
)

func parseExistingFlag(v string) (homeChoice, error) {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "":
		return "", nil
	case "merge":
		return choiceMerge, nil
	case "cloud":
		return choiceCloud, nil
	case "separate":
		return choiceSeparate, nil
	}
	return "", fmt.Errorf("invalid --existing %q (want merge, cloud, or separate)", v)
}

// compareCase is the outcome of comparing the home folder with the cloud drive.
type compareCase string

const (
	caseLocalEmpty compareCase = "local_empty" // folder missing or empty: download, no prompt
	caseCloudEmpty compareCase = "cloud_empty" // first device: one upload confirmation
	caseSubset     compareCase = "subset"      // one side has extra files (or none): proceed with a summary
	caseDiverged   compareCase = "diverged"    // both sides have extras, or a path differs: prompt
)

func classifyComparison(r kbsync.CompareResult) compareCase {
	switch {
	case r.LocalEmpty():
		return caseLocalEmpty
	case r.RemoteEmpty():
		return caseCloudEmpty
	case len(r.Differ) > 0 || (len(r.LocalOnly) > 0 && len(r.RemoteOnly) > 0):
		return caseDiverged
	default:
		return caseSubset
	}
}

type promptKind string

const (
	promptNone          promptKind = ""
	promptConfirmUpload promptKind = "confirm_upload"
	promptChoose        promptKind = "choose"
)

type homeDecision struct {
	Choice homeChoice
	Prompt promptKind
	// NeedsInput is set when a prompt is required but the session is non-interactive.
	NeedsInput bool
}

// decideHomeSwitch picks what to do with an existing home folder. An explicit --existing
// always wins; otherwise only a first-device upload (confirm) and a diverged folder (choose)
// need the user. Non-interactive sessions never guess.
func decideHomeSwitch(c compareCase, existing homeChoice, yes, interactive bool) homeDecision {
	if existing != "" {
		return homeDecision{Choice: existing}
	}
	switch c {
	case caseLocalEmpty, caseSubset:
		return homeDecision{Choice: choiceMerge}
	case caseCloudEmpty:
		if yes {
			return homeDecision{Choice: choiceMerge}
		}
		if interactive {
			return homeDecision{Choice: choiceMerge, Prompt: promptConfirmUpload}
		}
		return homeDecision{Prompt: promptConfirmUpload, NeedsInput: true}
	default:
		if interactive {
			return homeDecision{Choice: choiceMerge, Prompt: promptChoose}
		}
		return homeDecision{Prompt: promptChoose, NeedsInput: true}
	}
}

type oversizeFile struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
}

// uploadPreflight checks the bytes a merge would upload against the plan.
type uploadPreflight struct {
	MaxFileBytes   int64          `json:"max_file_bytes,omitempty"`
	Oversize       []oversizeFile `json:"oversize,omitempty"`
	UploadBytes    int64          `json:"upload_bytes"`
	QuotaKnown     bool           `json:"quota_known"`
	AvailableBytes int64          `json:"available_bytes,omitempty"`
	Fits           bool           `json:"fits"`
}

// computePreflight splits the files a merge would upload into oversize (they stay local)
// and the rest, whose total must fit availableBytes (< 0 = quota unknown, check skipped).
func computePreflight(r kbsync.CompareResult, maxFileBytes, availableBytes int64) uploadPreflight {
	pf := uploadPreflight{MaxFileBytes: maxFileBytes, Fits: true}
	for p, size := range r.LocalSizes {
		if maxFileBytes > 0 && size > maxFileBytes {
			pf.Oversize = append(pf.Oversize, oversizeFile{Path: p, Size: size})
			continue
		}
		pf.UploadBytes += size
	}
	sort.Slice(pf.Oversize, func(i, j int) bool { return pf.Oversize[i].Path < pf.Oversize[j].Path })
	if availableBytes >= 0 {
		pf.QuotaKnown = true
		pf.AvailableBytes = availableBytes
		pf.Fits = pf.UploadBytes <= availableBytes
	}
	return pf
}

// billingMigrateURL links to the cloud's plan page with the bytes the switch needs, so it can
// suggest the cheapest plan with room for them on top of current usage.
func billingMigrateURL(needBytes int64) string {
	q := url.Values{}
	q.Set("reason", "migrate")
	if needBytes > 0 {
		q.Set("need_bytes", strconv.FormatInt(needBytes, 10))
	}
	return billingBaseURL + "?" + q.Encode()
}

// homeLayoutApplies reports whether this login should mount the personal drive at the home
// folder (~/clanker-drive) with other drives under a sibling root. Existing multi-drive
// configs, --reset-state on a legacy config, and env-var overrides keep the previous layout.
func homeLayoutApplies(cfg config.Config, rootDir, driveFlag string, resetState bool) bool {
	if cfg.IsMultiDrive() || cfg.EnvOverride() {
		return false
	}
	legacy := cfg.URL != ""
	if legacy && resetState {
		return false
	}
	if !legacy && strings.TrimSpace(driveFlag) != "" {
		return false
	}
	home := homeFolder(cfg)
	if rootDir != "" {
		h, r := config.CanonicalMountPath(home), config.CanonicalMountPath(rootDir)
		if config.SameOrNestedPath(h, r) || config.SameOrNestedPath(r, h) {
			return false
		}
	}
	return true
}

func homeFolder(cfg config.Config) string {
	if strings.TrimSpace(cfg.Dir) != "" {
		return config.ExpandHome(cfg.Dir)
	}
	return config.DefaultHomeDriveDir()
}

// tildePath shortens paths under $HOME to ~/... for display.
func tildePath(p string) string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return p
	}
	if p == home {
		return "~"
	}
	if rel, err := filepath.Rel(home, p); err == nil && !strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel) {
		return "~" + string(filepath.Separator) + rel
	}
	return p
}

// formatCount renders 1284 as "1,284".
func formatCount(n int) string {
	s := strconv.Itoa(n)
	if n < 0 || len(s) <= 3 {
		return s
	}
	var b strings.Builder
	pre := len(s) % 3
	if pre > 0 {
		b.WriteString(s[:pre])
	}
	for i := pre; i < len(s); i += 3 {
		if b.Len() > 0 {
			b.WriteByte(',')
		}
		b.WriteString(s[i : i+3])
	}
	return b.String()
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

// mergeOptionText describes what Merge does, naming only the groups that have files.
func mergeOptionText(r kbsync.CompareResult) string {
	var parts []string
	if n := len(r.LocalOnly); n > 0 {
		parts = append(parts, fmt.Sprintf("upload %s %s only here", formatCount(n), plural(n, "file", "files")))
	}
	if n := len(r.RemoteOnly); n > 0 {
		parts = append(parts, fmt.Sprintf("download %s %s only in the cloud", formatCount(n), plural(n, "file", "files")))
	}
	if n := len(r.Differ); n > 0 {
		parts = append(parts, fmt.Sprintf("keep both versions of %s differing %s\n     (yours saved as .conflict-* files)", formatCount(n), plural(n, "file", "files")))
	}
	if len(parts) == 0 {
		return "nothing to copy; both sides already match"
	}
	return strings.Join(parts, ", ")
}

func compareCountsLine(r kbsync.CompareResult) string {
	return fmt.Sprintf("%s identical · %s only here · %s only in cloud · %s differ",
		formatCount(len(r.Identical)), formatCount(len(r.LocalOnly)), formatCount(len(r.RemoteOnly)), formatCount(len(r.Differ)))
}

func listPreview(paths []string, max int) string {
	if len(paths) <= max {
		return strings.Join(paths, ", ")
	}
	return strings.Join(paths[:max], ", ") + fmt.Sprintf(", … (+%d)", len(paths)-max)
}

// asideDir returns <dir>.before-cloud-<date>, suffixed -2, -3, … if taken.
func asideDir(dir string, now time.Time) string {
	base := dir + ".before-cloud-" + now.Format("2006-01-02")
	cand := base
	for n := 2; ; n++ {
		if _, err := os.Lstat(cand); errors.Is(err, os.ErrNotExist) {
			return cand
		}
		cand = fmt.Sprintf("%s-%d", base, n)
	}
}

func dirHasEntries(dir string) bool {
	f, err := os.Open(dir)
	if err != nil {
		return false
	}
	defer f.Close()
	names, _ := f.Readdirnames(1)
	return len(names) > 0
}

func movedNoteContent(now time.Time, device, driveLabel string) string {
	return fmt.Sprintf(`# This drive moved to Clanker Drive Cloud

On %s, %s switched this drive to Clanker Drive Cloud
(cloud drive %q). Changes saved here are no longer seen by
devices that have switched.

To switch this device: run `+"`clanker-drive login`"+`.
Agents: tell the user this drive has moved, and avoid writing new work here.
`, now.Format("2006-01-02"), device, driveLabel)
}

// agentConfigsMentioning lists known agent/MCP config files under home that mention host.
// The files are only read, never modified.
func agentConfigsMentioning(home, rawURL string) []string {
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" || home == "" {
		return nil
	}
	needle := strings.ToLower(u.Host)
	candidates := []string{
		filepath.Join(home, ".claude.json"),
		filepath.Join(home, ".cursor", "mcp.json"),
		filepath.Join(home, ".codex", "config.toml"),
		filepath.Join(home, ".mcp.json"),
	}
	var out []string
	for _, p := range candidates {
		f, err := os.Open(p)
		if err != nil {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(f, 64<<20))
		_ = f.Close()
		if err == nil && strings.Contains(strings.ToLower(string(data)), needle) {
			out = append(out, p)
		}
	}
	return out
}

func isInteractiveStdin() bool {
	info, err := os.Stdin.Stat()
	if err != nil {
		return false
	}
	return info.Mode()&os.ModeCharDevice != 0
}

// ---------------------------------------------------------------------------
// Legacy (self-hosted) preparation: runs before the browser opens.
// ---------------------------------------------------------------------------

type legacyPrep struct {
	cfg            config.Config
	lock           *kbsync.FileLock
	stoppedService bool
	finalSyncErr   string
	finalSynced    bool
	noteExisted    bool // CLANKER-DRIVE-MOVED.md was already in the folder (another device switched first)
}

func (lp *legacyPrep) releaseLock() {
	if lp != nil && lp.lock != nil {
		_ = lp.lock.Close()
		lp.lock = nil
	}
}

// prepareLegacySwitch freezes the self-hosted daemon (stops the service and holds the
// legacy sync.lock so a foreground daemon can't run a pass) and does a last sync with the
// old server. Every later die()/exit restarts the service with the untouched config.
func prepareLegacySwitch(ctx context.Context, cfg config.Config, out io.Writer) *legacyPrep {
	lp := &legacyPrep{cfg: cfg}
	host := cfg.URL
	if u, err := url.Parse(cfg.URL); err == nil && u.Host != "" {
		host = u.Host
	}
	fmt.Fprintf(out, "Found a self-hosted drive (%s) synced at %s.\n", stripControlChars(host), tildePath(cfg.Dir))

	if stopped, err := daemon.StopService(cfg.StateDir); err != nil {
		fmt.Fprintf(out, "warning: could not stop the background daemon service: %v\n", err)
	} else if stopped {
		lp.stoppedService = true
		dieHooks = append(dieHooks, func() {
			if err := daemon.StartService(cfg.StateDir); err != nil {
				fmt.Fprintf(os.Stderr, "warning: could not restart the daemon service: %v\n", err)
			}
		})
	}

	lock, err := kbsync.AcquireLock(cfg.StateDir, true)
	if err != nil {
		fmt.Fprintln(out, "Waiting for the running sync daemon to finish its current pass…")
		lock, err = kbsync.AcquireLock(cfg.StateDir, false)
		if err != nil {
			die(fmt.Errorf("lock legacy sync state: %w", err))
		}
	}
	lp.lock = lock
	dieHooks = append(dieHooks, lp.releaseLock)

	fmt.Fprintf(out, "Syncing %s with %s one last time…", tildePath(cfg.Dir), stripControlChars(host))
	if cfg.Token == "" {
		lp.finalSyncErr = "no token configured"
	} else {
		api := client.New(cfg.URL, cfg.Token)
		hCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		h, hErr := api.Health(hCtx)
		cancel()
		if hErr != nil {
			lp.finalSyncErr = hErr.Error()
		} else if eng, eErr := kbsync.NewEngine(api, cfg.Dir, cfg.StateDir, cfg.Device); eErr != nil {
			lp.finalSyncErr = eErr.Error()
		} else {
			eng.MaxSyncFileBytes = cfg.EffectiveMaxSyncFileBytes()
			eng.ReadOnly = strings.EqualFold(h.Scope, "ro")
			if _, sErr := eng.SyncAll(ctx); sErr != nil {
				lp.finalSyncErr = sErr.Error()
			} else {
				lp.finalSynced = true
			}
		}
	}
	if lp.finalSynced {
		fmt.Fprintln(out, " done")
	} else {
		fmt.Fprintf(out, " skipped\nwarning: could not sync with the old server (%s); continuing with the local folder as is.\n", stripControlChars(lp.finalSyncErr))
	}

	if st, err := os.Lstat(filepath.Join(cfg.Dir, movedNoteName)); err == nil && st.Mode().IsRegular() {
		lp.noteExisted = true
	}
	return lp
}

// legacyArchive is what `login --rollback-legacy` restores.
type legacyArchive struct {
	URL              string `json:"url"`
	Token            string `json:"token"`
	Dir              string `json:"dir"`
	Device           string `json:"device,omitempty"`
	MaxSyncFileBytes *int64 `json:"max_sync_file_bytes,omitempty"`
	ArchivedAt       string `json:"archived_at"`
	CloudDriveID     string `json:"cloud_drive_id,omitempty"`
	Choice           string `json:"choice,omitempty"`
	MovedAsideDir    string `json:"moved_aside_dir,omitempty"`
	HadManifest      bool   `json:"had_manifest"`
}

// archiveLegacyState moves the legacy manifest and url/token into
// <stateDir>/legacy/<date>[-N]/ and returns that directory.
func archiveLegacyState(cfg config.Config, now time.Time, info legacyArchive) (string, error) {
	base := filepath.Join(cfg.StateDir, legacyStateSubdir, now.Format("2006-01-02"))
	dir := base
	for n := 2; ; n++ {
		if _, err := os.Lstat(dir); errors.Is(err, os.ErrNotExist) {
			break
		}
		dir = fmt.Sprintf("%s-%d", base, n)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	manifestPath := kbsync.ManifestPath(cfg.StateDir)
	if _, err := os.Stat(manifestPath); err == nil {
		info.HadManifest = true
	}
	info.URL = cfg.URL
	info.Token = cfg.Token
	info.Dir = cfg.Dir
	info.Device = cfg.Device
	info.MaxSyncFileBytes = cfg.MaxSyncFileBytes
	info.ArchivedAt = now.UTC().Format(time.RFC3339)
	data, err := json.MarshalIndent(info, "", "  ")
	if err != nil {
		return "", err
	}
	// legacy.json first, then the manifest: a failure leaves the live manifest where it was.
	if err := os.WriteFile(filepath.Join(dir, legacyInfoFile), append(data, '\n'), 0o600); err != nil {
		removeLegacyArchive(dir)
		return "", err
	}
	if info.HadManifest {
		if err := os.Rename(manifestPath, filepath.Join(dir, "manifest.json")); err != nil {
			removeLegacyArchive(dir)
			return "", fmt.Errorf("archive legacy manifest: %w", err)
		}
	}
	return dir, nil
}

// unarchiveLegacyState undoes archiveLegacyState: the manifest goes back and the archive
// directory is removed, so --rollback-legacy never picks a half-made archive.
func unarchiveLegacyState(cfg config.Config, dir string) {
	if dir == "" {
		return
	}
	if err := os.Rename(filepath.Join(dir, "manifest.json"), kbsync.ManifestPath(cfg.StateDir)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return // keep the archive (and its legacy.json) rather than lose the manifest
	}
	removeLegacyArchive(dir)
}

// removeLegacyArchive removes an archive directory made by this run (legacy.json only).
func removeLegacyArchive(dir string) {
	_ = os.Remove(filepath.Join(dir, legacyInfoFile))
	_ = os.Remove(dir)
}

// latestLegacyArchive returns the newest legacy/<date> directory that holds a legacy.json.
func latestLegacyArchive(stateDir string) (string, legacyArchive, error) {
	root := filepath.Join(stateDir, legacyStateSubdir)
	entries, err := os.ReadDir(root)
	if err != nil {
		return "", legacyArchive{}, fmt.Errorf("no archived self-hosted state found in %s", root)
	}
	type cand struct {
		dir string
		at  string
	}
	var cands []cand
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		dir := filepath.Join(root, e.Name())
		raw, err := os.ReadFile(filepath.Join(dir, legacyInfoFile))
		if err != nil {
			continue
		}
		var info legacyArchive
		if json.Unmarshal(raw, &info) != nil || info.URL == "" {
			continue
		}
		cands = append(cands, cand{dir: dir, at: info.ArchivedAt})
	}
	if len(cands) == 0 {
		return "", legacyArchive{}, fmt.Errorf("no archived self-hosted state found in %s", root)
	}
	sort.Slice(cands, func(i, j int) bool { return cands[i].at < cands[j].at })
	best := cands[len(cands)-1].dir
	raw, _ := os.ReadFile(filepath.Join(best, legacyInfoFile))
	var info legacyArchive
	_ = json.Unmarshal(raw, &info)
	return best, info, nil
}

// forgetMissingMovedNote removes the moved note's manifest entry when the note isn't on disk,
// so a sync treats it as remote-only (pulls it back) instead of as a local delete.
func forgetMissingMovedNote(stateDir, dir string) error {
	if _, err := os.Lstat(filepath.Join(dir, movedNoteName)); err == nil {
		return nil
	}
	m, err := kbsync.LoadManifest(stateDir)
	if err != nil {
		return err
	}
	if _, ok := m.Files[movedNoteName]; !ok {
		return nil
	}
	delete(m.Files, movedNoteName)
	return kbsync.SaveManifest(stateDir, m)
}

func copyFile(src, dst string, perm os.FileMode) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, data, perm)
}

// cmdRollbackLegacy restores the newest archived self-hosted config + manifest. The current
// (cloud) config is saved next to the archive first, so nothing is lost either way.
func cmdRollbackLegacy(cfg config.Config, jsonOut bool) {
	dir, info, err := latestLegacyArchive(cfg.StateDir)
	if err != nil {
		die(err)
	}
	stamp := time.Now().UTC().Format("20060102T150405Z")

	if raw, err := os.ReadFile(config.ConfigPath()); err == nil {
		if err := os.WriteFile(filepath.Join(dir, "cloud-config-"+stamp+".json"), raw, 0o600); err != nil {
			die(fmt.Errorf("save current config: %w", err))
		}
	}
	manifestPath := kbsync.ManifestPath(cfg.StateDir)
	if _, err := os.Stat(manifestPath); err == nil {
		if err := os.Rename(manifestPath, filepath.Join(dir, "manifest.replaced-"+stamp+".json")); err != nil {
			die(err)
		}
	}
	// After "Use cloud" the folder holds cloud downloads and the old files sit in MovedAsideDir.
	// The old manifest would read every missing file as a local delete and remove it from the
	// self-hosted server, so start from an empty manifest instead (hash adoption, no deletes).
	restoreManifest := info.HadManifest && info.MovedAsideDir == ""
	if restoreManifest {
		if err := copyFile(filepath.Join(dir, "manifest.json"), manifestPath, 0o600); err != nil {
			die(fmt.Errorf("restore legacy manifest: %w", err))
		}
		// A merge drops another device's CLANKER-DRIVE-MOVED.md from the folder; forget it in
		// the manifest too, or the next sync would delete it from the self-hosted server.
		if err := forgetMissingMovedNote(cfg.StateDir, info.Dir); err != nil {
			die(fmt.Errorf("restore legacy manifest: %w", err))
		}
	}
	next := config.Config{
		URL:              info.URL,
		Token:            info.Token,
		Dir:              info.Dir,
		Device:           info.Device,
		MaxSyncFileBytes: info.MaxSyncFileBytes,
		StateDir:         cfg.StateDir,
	}
	if next.Device == "" {
		next.Device = cfg.Device
	}
	if err := config.Save(next); err != nil {
		die(err)
	}
	if daemon.ServiceInstalled() {
		_ = daemon.RestartIfInstalled(next.StateDir)
	} else {
		_ = daemon.ReloadIfRunning(next.StateDir)
	}

	if jsonOut {
		printJSON(map[string]any{
			"rolled_back":       true,
			"url":               next.URL,
			"dir":               next.Dir,
			"archive_dir":       dir,
			"moved_aside_dir":   info.MovedAsideDir,
			"manifest_restored": restoreManifest,
			"config_path":       config.ConfigPath(),
		})
		return
	}
	fmt.Printf("Restored the self-hosted drive %s at %s.\n", stripControlChars(next.URL), tildePath(next.Dir))
	fmt.Printf("  Your cloud config was saved to %s.\n", filepath.Join(dir, "cloud-config-"+stamp+".json"))
	if info.MovedAsideDir != "" {
		fmt.Printf("  Your previous folder is still at %s; move it back yourself if you want it.\n", tildePath(info.MovedAsideDir))
		fmt.Println("  Sync state starts fresh, so nothing on the self-hosted drive is deleted for files missing here.")
	}
	fmt.Println("  Files downloaded from the cloud into this folder will upload to the self-hosted drive on the next sync.")
	fmt.Println("  Run `clanker-drive login` again when you're ready to switch.")
}

// ---------------------------------------------------------------------------
// Home-drive login (every new cloud login; plus the switch from a self-hosted config).
// ---------------------------------------------------------------------------

type homeLoginParams struct {
	cfg         config.Config
	tokenResp   client.DeviceTokenResponse
	apiURL      string
	rootDir     string
	deviceName  string
	existing    homeChoice
	yes         bool
	jsonOut     bool
	interactive bool
	legacy      *legacyPrep
	noDaemon    bool
	now         time.Time
}

type pickedDrive struct {
	ID, Slug, Name, URL, Role, Scope, OwnerEmail string
}

func (d pickedDrive) label() string {
	if d.Slug != "" {
		return d.Slug
	}
	if d.Name != "" {
		return d.Name
	}
	return d.ID
}

// pickHomeDrive returns the drive the device token was issued for, or else the owned drive
// slugged "personal", or else the first owned drive.
func pickHomeDrive(ctx context.Context, p homeLoginParams) (pickedDrive, bool) {
	tr := p.tokenResp
	if tr.DriveID != "" {
		driveURL := strings.TrimRight(strings.TrimSpace(tr.DriveURL), "/")
		if driveURL == "" {
			driveURL = p.apiURL + "/d/" + tr.DriveID
		}
		if err := validateCloudURL(p.apiURL, driveURL, "drive_url"); err != nil {
			die(err)
		}
		slug := tr.DriveSlug
		if slug == "" {
			slug = "personal"
		}
		return pickedDrive{ID: tr.DriveID, Slug: slug, Name: tr.DriveName, URL: driveURL, Role: "owner", Scope: "rw"}, true
	}
	listResp, err := client.New(p.apiURL, tr.AccessToken).ListDrives(ctx)
	if err != nil {
		return pickedDrive{}, false
	}
	var owned []client.RemoteDrive
	for _, d := range listResp.Drives {
		if d.IsShared {
			continue
		}
		if validateCloudURL(p.apiURL, strings.TrimRight(strings.TrimSpace(d.URL), "/"), "drive url") != nil {
			continue
		}
		owned = append(owned, d)
	}
	if len(owned) == 0 {
		return pickedDrive{}, false
	}
	best := owned[0]
	for _, d := range owned {
		if strings.EqualFold(d.Slug, "personal") {
			best = d
			break
		}
	}
	scope := best.Scope
	if scope == "" {
		scope = "rw"
	}
	return pickedDrive{
		ID: best.ID, Slug: best.Slug, Name: best.Name, URL: strings.TrimRight(strings.TrimSpace(best.URL), "/"),
		Role: best.Role, Scope: scope, OwnerEmail: best.OwnerEmail,
	}, true
}

func revokeDeviceToken(apiURL, token string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = client.New(apiURL, token).Logout(ctx)
}

func promptLine(r *bufio.Reader, w io.Writer, q string) string {
	fmt.Fprint(w, q)
	line, _ := r.ReadString('\n')
	return strings.TrimSpace(line)
}

// runHomeLogin finishes an account-scoped login with the home-drive layout and returns
// after printing the summary. It never writes config when the user cancels, a choice is
// needed but the session is non-interactive, or the upload can't fit the plan.
func runHomeLogin(ctx context.Context, p homeLoginParams) {
	cfg := p.cfg
	tr := p.tokenResp
	out := io.Writer(os.Stdout)
	if p.jsonOut {
		out = os.Stderr
	}
	home := homeFolder(cfg)
	legacy := p.legacy

	abort := func(code int, msg string, payload map[string]any) {
		revokeDeviceToken(p.apiURL, tr.AccessToken)
		if p.jsonOut {
			if payload == nil {
				payload = map[string]any{}
			}
			payload["logged_in"] = false
			payload["message"] = msg
			printJSON(payload)
		} else if msg != "" {
			fmt.Fprintln(os.Stderr, msg)
		}
		exitWith(code)
	}

	drive, ok := pickHomeDrive(ctx, p)
	if !ok {
		if legacy != nil {
			abort(1, "error: no drive you own was found in your Clanker Drive Cloud account; nothing was changed.", nil)
		}
		// No drive yet: save credentials without mounts, like a plain login.
		next := cfg
		next.URL, next.Token, next.Dir = "", "", ""
		next.RootDir = p.rootDir
		next.Device = p.deviceName
		next.Cloud = &config.CloudAuth{URL: p.apiURL, Token: tr.AccessToken, DeviceID: tr.DeviceID, UserEmail: tr.UserEmail}
		if err := config.Save(next); err != nil {
			die(err)
		}
		_ = daemon.ReloadIfRunning(next.StateDir)
		if p.jsonOut {
			printJSON(map[string]any{"logged_in": true, "token_scope": "account", "config_path": config.ConfigPath(),
				"api_url": p.apiURL, "root_dir": p.rootDir, "device": next.Device, "user_email": tr.UserEmail})
			return
		}
		fmt.Printf("Logged in as %s. No drives yet; create one in the web app, then run 'clanker-drive drives mount <slug>'.\n", stripControlChars(tr.UserEmail))
		return
	}

	driveAPI := client.New(drive.URL, tr.AccessToken)
	label := drive.label()

	// Compare the home folder with the cloud drive (only needed when the folder has files).
	var cmp kbsync.CompareResult
	cs := caseLocalEmpty
	if legacy != nil || dirHasEntries(home) {
		listing, err := driveAPI.ListFiles(ctx, "")
		if err != nil {
			revokeDeviceToken(p.apiURL, tr.AccessToken)
			die(fmt.Errorf("list cloud drive %q: %w", label, err))
		}
		var exclude map[string]bool
		if legacy != nil {
			exclude = map[string]bool{movedNoteName: true}
		}
		cmp, err = kbsync.CompareWithRemote(home, listing.Files, kbsync.CompareOptions{Exclude: exclude})
		if err != nil {
			revokeDeviceToken(p.apiURL, tr.AccessToken)
			die(fmt.Errorf("compare %s with the cloud drive: %w", home, err))
		}
		cs = classifyComparison(cmp)
	}

	// Pre-flight against the plan: per-file limit from /v1/health, remaining pooled quota from whoami (if exposed).
	var maxFileBytes int64
	available := int64(-1)
	if len(cmp.LocalSizes) > 0 {
		hCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		if h, err := driveAPI.Health(hCtx); err == nil {
			maxFileBytes = h.MaxFileBytes
		}
		if who, err := driveAPI.Whoami(hCtx); err == nil && who.Quota != nil {
			available = who.Quota.AvailableBytes
			if who.Quota.MaxFileBytes > 0 && (maxFileBytes <= 0 || who.Quota.MaxFileBytes < maxFileBytes) {
				maxFileBytes = who.Quota.MaxFileBytes
			}
		}
		cancel()
	}
	pf := computePreflight(cmp, maxFileBytes, available)

	choices := []string{string(choiceMerge), string(choiceCloud), string(choiceSeparate)}
	counts := map[string]int{
		"identical": len(cmp.Identical), "local_only": len(cmp.LocalOnly),
		"remote_only": len(cmp.RemoteOnly), "differ": len(cmp.Differ),
	}
	separateDir := config.DefaultMountDir(p.rootDir, drive.Slug, drive.ID, drive.OwnerEmail, false, []string{home})
	aside := asideDir(home, p.now)

	dec := decideHomeSwitch(cs, p.existing, p.yes, p.interactive)
	if dec.NeedsInput {
		hint := "re-run with --existing=merge|cloud|separate"
		if dec.Prompt == promptConfirmUpload {
			hint = "re-run with --yes to upload it (or --existing=separate to keep it apart)"
		}
		msg := fmt.Sprintf("%s differs from your cloud drive %q (%s); not changing anything without a choice: %s",
			tildePath(home), label, compareCountsLine(cmp), hint)
		if cs == caseCloudEmpty {
			msg = fmt.Sprintf("Your cloud drive %q is empty and %s has %s %s (%s); %s",
				label, tildePath(home), formatCount(cmp.LocalFiles), plural(cmp.LocalFiles, "file", "files"), humanBytes(cmp.LocalBytes), hint)
		}
		abort(1, msg, map[string]any{
			"error": "choice_required", "case": cs, "dir": home, "drive_slug": drive.Slug,
			"counts": counts, "differ": cmp.Differ, "upload_bytes": pf.UploadBytes, "choices": choices, "hint": hint,
		})
	}

	in := bufio.NewReader(os.Stdin)
	choice := dec.Choice
	switch dec.Prompt {
	case promptConfirmUpload:
		ans := promptLine(in, out, fmt.Sprintf("Your cloud drive %q is empty.\nUpload %s %s (%s) from %s? [Y/n] ",
			label, formatCount(cmp.LocalFiles), plural(cmp.LocalFiles, "file", "files"), humanBytes(pf.UploadBytes), tildePath(home)))
		if a := strings.ToLower(ans); a != "" && a != "y" && a != "yes" {
			choice = choiceCancel
		}
	case promptChoose:
		fmt.Fprintf(out, "%s differs from your cloud drive %q:\n  %s\n", tildePath(home), label, compareCountsLine(cmp))
		if len(cmp.Differ) > 0 {
			fmt.Fprintf(out, "  differ: %s\n", listPreview(cmp.Differ, 2))
		}
		if pf.QuotaKnown && !pf.Fits {
			fmt.Fprintf(out, "  note: merging uploads %s but only %s is free on your plan\n", humanBytes(pf.UploadBytes), humanBytes(pf.AvailableBytes))
		}
		fmt.Fprintf(out, "\n  1) Merge (recommended): %s\n", mergeOptionText(cmp))
		fmt.Fprintf(out, "  2) Use cloud: move this folder to %s,\n     then download the cloud drive\n", tildePath(aside))
		fmt.Fprintf(out, "  3) Keep separate: leave this folder untouched and mount the cloud drive at\n     %s\n", tildePath(separateDir))
		fmt.Fprintln(out, "  4) Cancel")
		for {
			ans := promptLine(in, out, "Choose [1-4] (default 1): ")
			switch ans {
			case "", "1":
				choice = choiceMerge
			case "2":
				choice = choiceCloud
			case "3":
				choice = choiceSeparate
			case "4":
				choice = choiceCancel
			default:
				fmt.Fprintln(out, "Please enter 1, 2, 3, or 4.")
				continue
			}
			break
		}
	}
	if choice == choiceCancel {
		abort(1, "Cancelled; nothing was changed.", map[string]any{"cancelled": true})
	}

	if choice == choiceMerge && !pf.Fits {
		billingURL := billingMigrateURL(pf.UploadBytes)
		abort(1, fmt.Sprintf("%s needs %s but only %s is free on your plan; nothing was changed.\nUpgrade or free space: %s",
			tildePath(home), humanBytes(pf.UploadBytes), humanBytes(pf.AvailableBytes), billingURL),
			map[string]any{"error": "quota_exceeded", "upload_bytes": pf.UploadBytes, "available_bytes": pf.AvailableBytes, "billing_url": billingURL})
	}

	switch cs {
	case caseSubset:
		if choice == choiceMerge {
			parts := []string{formatCount(len(cmp.Identical)) + " identical"}
			if n := len(cmp.LocalOnly); n > 0 {
				parts = append(parts, fmt.Sprintf("%s only here (uploading)", formatCount(n)))
			}
			if n := len(cmp.RemoteOnly); n > 0 {
				parts = append(parts, fmt.Sprintf("%s only in cloud (downloading)", formatCount(n)))
			}
			fmt.Fprintf(out, "%s and your cloud drive %q: %s.\n", tildePath(home), label, strings.Join(parts, " · "))
		}
	case caseLocalEmpty:
		if legacy != nil && choice == choiceMerge {
			fmt.Fprintf(out, "%s is empty; downloading your cloud drive %q.\n", tildePath(home), label)
		}
	}
	if choice == choiceMerge && len(pf.Oversize) > 0 {
		names := make([]string, 0, len(pf.Oversize))
		for _, o := range pf.Oversize {
			names = append(names, o.Path)
		}
		fmt.Fprintf(out, "  Skipping %d %s over your plan's %s limit (kept locally): %s\n",
			len(pf.Oversize), plural(len(pf.Oversize), "file", "files"), humanBytes(pf.MaxFileBytes), listPreview(names, 5))
	}

	// Apply the choice.
	mountDir := home
	movedAside := ""
	switch choice {
	case choiceCloud:
		if dirHasEntries(home) {
			if err := os.Rename(home, aside); err != nil {
				abort(1, fmt.Sprintf("error: move %s aside to %s: %v; nothing was changed.", home, aside, err), nil)
			}
			movedAside = aside
		}
	case choiceSeparate:
		mountDir = separateDir
	}
	switchedInPlace := choice == choiceMerge || choice == choiceCloud

	var archiveDir string
	if legacy != nil {
		var err error
		archiveDir, err = archiveLegacyState(cfg, p.now, legacyArchive{CloudDriveID: drive.ID, Choice: string(choice), MovedAsideDir: movedAside})
		if err != nil {
			if movedAside != "" {
				_ = os.Rename(movedAside, home)
			}
			abort(1, fmt.Sprintf("error: archive self-hosted sync state: %v; nothing was changed.", err), nil)
		}
	}

	next := cfg
	next.URL, next.Token, next.Dir = "", "", ""
	next.RootDir = p.rootDir
	next.Device = p.deviceName
	next.Cloud = &config.CloudAuth{URL: p.apiURL, Token: tr.AccessToken, DeviceID: tr.DeviceID, UserEmail: tr.UserEmail}
	mount := config.DriveMount{
		ID: drive.ID, Slug: drive.Slug, Name: drive.Name, URL: drive.URL, Dir: mountDir,
		Role: drive.Role, Scope: drive.Scope, OwnerEmail: drive.OwnerEmail,
	}
	next.Drives = []config.DriveMount{mount}
	next.DefaultDrive = drive.ID
	next.HomeDrive = ""
	if mountDir == home {
		next.HomeDrive = drive.ID
	}
	undo := func() {
		unarchiveLegacyState(cfg, archiveDir)
		if movedAside != "" {
			_ = os.Rename(movedAside, home)
		}
	}
	if err := config.ValidateMountDirs(next.Drives); err != nil {
		undo()
		die(err)
	}
	// Start the cloud mount from an empty manifest; hash adoption skips identical files.
	_ = os.Remove(kbsync.ManifestPath(next.DriveStateDir(mount)))
	if err := config.Save(next); err != nil {
		undo()
		die(err)
	}
	if legacy != nil && choice == choiceMerge && legacy.noteExisted {
		// Another device already switched; keep its note on the old server but out of the cloud.
		// Only now: the old daemon must never see it missing, or it deletes it from the old server.
		_ = os.Remove(filepath.Join(home, movedNoteName))
	}

	seededIgnore := false
	if !mount.IsReadOnly() {
		seededIgnore = seedDefaultIgnoreForMount(mount.URL, tr.AccessToken, mount.Dir)
	}

	// Bring the daemon up on the new config. The config is saved, so from here on a failure
	// must not restart the old setup.
	dieHooks = nil
	var daemonRes daemonSetupResult
	if legacy != nil && legacy.stoppedService {
		// We stopped the service before the switch; start it again on the new config.
		daemonRes = daemonSetupResult{Action: daemonRestarted, Installed: true, Running: true, Manager: daemon.ManagerName(), target: mountDir}
		if err := daemon.StartService(next.StateDir); err != nil {
			daemonRes.Running = false
			daemonRes.Error = err.Error()
		}
	} else {
		ops := realDaemonOps
		if legacy != nil {
			ops = restartDaemonOps // self-hosted -> cloud is more than a reload can be trusted with
		}
		daemonRes = setupDaemon(next, daemonSetupOptions{NoDaemon: p.noDaemon, JSON: p.jsonOut, Target: mountDir}, ops)
		if legacy != nil && daemonRes.Action == daemonAlreadyRunning {
			// Give a foreground daemon time to cancel its self-hosted worker before it can take the lock.
			time.Sleep(500 * time.Millisecond)
		}
	}
	if legacy != nil {
		legacy.releaseLock()
	}

	// Leave a note on the old server for devices that haven't switched (first switching device only).
	noteWritten := false
	noteErr := ""
	if legacy != nil && switchedInPlace && !legacy.noteExisted && cfg.Token != "" && !config.SameOrigin(cfg.URL, p.apiURL) {
		nCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		zero := int64(0)
		_, err := client.New(cfg.URL, cfg.Token).PutFile(nCtx, movedNoteName, movedNoteContent(p.now, p.deviceName, label), &zero, false)
		cancel()
		var apiErr *client.APIError
		switch {
		case err == nil:
			noteWritten = true
		case errors.As(err, &apiErr) && apiErr.Status == 409:
			// Another device wrote it meanwhile.
		default:
			noteErr = err.Error()
		}
	}

	var agentConfigs []string
	if legacy != nil {
		userHome, _ := os.UserHomeDir()
		agentConfigs = agentConfigsMentioning(userHome, cfg.URL)
	}

	if p.jsonOut {
		res := map[string]any{
			"logged_in": true, "token_scope": "account", "config_path": config.ConfigPath(),
			"api_url": p.apiURL, "root_dir": p.rootDir, "device": next.Device, "device_id": tr.DeviceID,
			"user_email": tr.UserEmail, "drive": mount.Redacted(), "drive_id": mount.ID, "drive_slug": mount.Slug,
			"dir": mount.Dir, "url": mount.URL, "home_drive": next.HomeDrive, "seeded_clankerignore": seededIgnore,
			"choice": choice, "case": cs, "counts": counts, "preflight": pf, "daemon": daemonRes,
		}
		if legacy != nil {
			res["migrated_from"] = cfg.URL
			res["final_sync"] = legacy.finalSynced
			if legacy.finalSyncErr != "" {
				res["final_sync_error"] = legacy.finalSyncErr
			}
			res["legacy_archive"] = archiveDir
			res["moved_note_written"] = noteWritten
			if noteErr != "" {
				res["moved_note_error"] = noteErr
			}
			res["agent_configs"] = agentConfigs
		}
		if movedAside != "" {
			res["moved_aside_dir"] = movedAside
		}
		printJSON(res)
		return
	}

	if legacy == nil {
		fmt.Printf("Logged in as %s (account-scoped device token)\n", stripControlChars(tr.UserEmail))
		fmt.Printf("  api:      %s\n  device:   %s\n", stripControlChars(p.apiURL), stripControlChars(next.Device))
		fmt.Printf("  mounted:  %s (%s) -> %s [%s]\n", stripControlChars(mount.DisplayName()), stripControlChars(mount.ID), mount.Dir, stripControlChars(mount.Scope))
		fmt.Printf("  other drives go in %s\n", tildePath(p.rootDir))
		if movedAside != "" {
			fmt.Printf("  your previous files: %s\n", tildePath(movedAside))
		}
		fmt.Println("  Tip: run 'clanker-drive drives ls' to see owned & shared drives, and 'clanker-drive drives mount <slug>' to sync more.")
		printDaemonSetup(os.Stdout, daemonRes)
		return
	}

	switch choice {
	case choiceSeparate:
		fmt.Printf("Your cloud drive %q is mounted at %s.\n", label, tildePath(mountDir))
		fmt.Printf("warning: %s is left as it was and no longer syncs anywhere.\n", tildePath(home))
	default:
		fmt.Printf("%s is now your cloud drive %q.\n", tildePath(home), label)
		if movedAside != "" {
			fmt.Printf("  Your previous files were moved to %s.\n", tildePath(movedAside))
		}
	}
	printDaemonSetup(os.Stdout, daemonRes)
	if noteWritten {
		fmt.Printf("  Left %s on the old drive so devices that haven't switched know.\n", movedNoteName)
	} else if noteErr != "" {
		fmt.Printf("  warning: could not leave %s on the old drive: %s\n", movedNoteName, stripControlChars(noteErr))
	}
	if len(agentConfigs) > 0 {
		fmt.Println("  These agent configs still point at the old server (not changed):")
		for _, p := range agentConfigs {
			fmt.Printf("    %s\n", tildePath(p))
		}
		fmt.Printf("  Create cloud tokens for them at %s.\n", cloudTokensURL)
	}
	fmt.Printf("Next: run `clanker-drive login` on your other devices. Old sync state saved in %s (undo with `clanker-drive login --rollback-legacy`).\n", tildePath(archiveDir))
}

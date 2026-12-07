package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"clanker-drive/internal/client"
	"clanker-drive/internal/config"
	"clanker-drive/internal/daemon"
	kbsync "clanker-drive/internal/sync"
)

func drivesUsage() {
	fmt.Fprint(os.Stderr, `Usage:
  clanker-drive drives [ls] [--json]
  clanker-drive drives mount <slug|id> [--dir PATH] [--ro] [--no-sync] [--json]
  clanker-drive drives mount --all [--ro] [--no-sync] [--json]
  clanker-drive drives mount <slug> --url URL --token TOKEN [--dir PATH] [--ro] [--no-sync] [--json]
  clanker-drive drives unmount <slug|id> [--purge-local] [--json]
  clanker-drive drives pause <slug|id> [--json]
  clanker-drive drives resume <slug|id> [--json]
`)
}

func cmdDrives(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	if len(args) > 0 && (args[0] == "-h" || args[0] == "--help" || args[0] == "help") {
		drivesUsage()
		return
	}
	sub := "ls"
	subArgs := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		switch args[0] {
		case "ls", "list":
			sub = "ls"
			subArgs = args[1:]
		case "mount", "add":
			sub = "mount"
			subArgs = args[1:]
		case "unmount", "rm", "remove":
			sub = "unmount"
			subArgs = args[1:]
		case "pause":
			sub = "pause"
			subArgs = args[1:]
		case "resume", "unpause":
			sub = "resume"
			subArgs = args[1:]
		default:
			fmt.Fprintf(os.Stderr, "unknown drives subcommand: %s (expected ls|mount|unmount|pause|resume)\n", args[0])
			drivesUsage()
			os.Exit(2)
		}
	}

	switch sub {
	case "ls":
		cmdDrivesList(ctx, cfg, subArgs, globalJSON)
	case "mount":
		cmdDrivesMount(ctx, cfg, subArgs, globalJSON)
	case "unmount":
		cmdDrivesUnmount(ctx, cfg, subArgs, globalJSON)
	case "pause":
		cmdDrivesSetPaused(cfg, subArgs, true, globalJSON)
	case "resume":
		cmdDrivesSetPaused(cfg, subArgs, false, globalJSON)
	}
}

type driveListEntry struct {
	ID         string `json:"id"`
	Slug       string `json:"slug"`
	Name       string `json:"name,omitempty"`
	URL        string `json:"url"`
	Role       string `json:"role,omitempty"`
	Scope      string `json:"scope,omitempty"`
	OwnerEmail string `json:"owner_email,omitempty"`
	IsShared   bool   `json:"is_shared"`
	Mounted    bool   `json:"mounted"`
	Dir        string `json:"dir,omitempty"`
	Paused     bool   `json:"paused,omitempty"`
}

func cmdDrivesList(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	_, _, subJSON := splitArgs(args, nil, nil, false)
	jsonOut := globalJSON || subJSON

	mountedByID := make(map[string]config.DriveMount)
	mountedList := cfg.EffectiveMounts()
	for _, m := range mountedList {
		if m.ID != "" {
			mountedByID[m.ID] = m
		}
	}

	var entries []driveListEntry
	seenIDs := make(map[string]bool)
	var cloudErr string

	if cfg.Cloud != nil && cfg.Cloud.URL != "" && cfg.Cloud.Token != "" {
		api := client.New(cfg.Cloud.URL, cfg.Cloud.Token)
		resp, err := api.ListDrives(ctx)
		if err != nil {
			cloudErr = err.Error()
		} else {
			for _, d := range resp.Drives {
				seenIDs[d.ID] = true
				entry := driveListEntry{
					ID:         d.ID,
					Slug:       d.Slug,
					Name:       d.Name,
					URL:        d.URL,
					Role:       d.Role,
					Scope:      d.Scope,
					OwnerEmail: d.OwnerEmail,
					IsShared:   d.IsShared,
				}
				if m, ok := mountedByID[d.ID]; ok {
					entry.Mounted = true
					entry.Dir = m.Dir
					entry.Paused = m.Paused
				}
				entries = append(entries, entry)
			}
		}
	}

	// Include any mounted drives not returned by cloud (e.g., self-hosted or offline).
	for _, m := range mountedList {
		if m.ID != "" && seenIDs[m.ID] {
			continue
		}
		entries = append(entries, driveListEntry{
			ID:         m.ID,
			Slug:       m.Slug,
			Name:       m.Name,
			URL:        m.URL,
			Role:       m.Role,
			Scope:      m.Scope,
			OwnerEmail: m.OwnerEmail,
			IsShared:   m.IsShared,
			Mounted:    true,
			Dir:        m.Dir,
			Paused:     m.Paused,
		})
	}

	if jsonOut {
		out := map[string]any{
			"root_dir": cfg.EffectiveRootDir(),
			"drives":   entries,
		}
		if cloudErr != "" {
			out["cloud_error"] = cloudErr
		}
		printJSON(out)
		return
	}

	if cloudErr != "" {
		fmt.Fprintf(os.Stderr, "warning: could not fetch remote drives: %s\n", cloudErr)
	}
	if len(entries) == 0 {
		fmt.Println("No drives found. Run 'clanker-drive login' or 'clanker-drive init'.")
		return
	}
	for _, d := range entries {
		kind := "owned"
		if d.IsShared {
			if d.OwnerEmail != "" {
				kind = "shared by " + stripControlChars(d.OwnerEmail)
			} else {
				kind = "shared"
			}
		}
		scope := stripControlChars(d.Scope)
		if scope == "" {
			scope = "rw"
		}
		role := stripControlChars(d.Role)
		if role == "" {
			role = scope
		}
		status := "not mounted"
		if d.Mounted {
			if d.Paused {
				status = "paused  " + stripControlChars(d.Dir)
			} else {
				status = "mounted " + stripControlChars(d.Dir)
			}
		}
		slugLabel := stripControlChars(d.Slug)
		if d.IsShared {
			slugLabel = "shared/" + slugLabel
		}
		fmt.Printf("%-24s  %-14s  [%-6s %-2s]  %-24s  %s\n", slugLabel, stripControlChars(d.ID), role, scope, kind, status)
	}
}

func matchRemoteDrive(drives []client.RemoteDrive, sel string) (client.RemoteDrive, error) {
	sel = strings.TrimSpace(sel)
	// 1. Exact ID match
	for _, d := range drives {
		if d.ID == sel {
			return d, nil
		}
	}
	// 2. "shared/<slug>" prefix disambiguation
	wantShared := false
	slugSel := sel
	if strings.HasPrefix(strings.ToLower(sel), "shared/") {
		wantShared = true
		slugSel = sel[len("shared/"):]
	}
	var matches []client.RemoteDrive
	for _, d := range drives {
		if wantShared && !d.IsShared {
			continue
		}
		if strings.EqualFold(d.Slug, slugSel) {
			matches = append(matches, d)
		}
	}
	if len(matches) == 1 {
		return matches[0], nil
	}
	if len(matches) > 1 {
		// If not explicitly "shared/" and exactly one owned drive matches, prefer the owned drive.
		if !wantShared {
			var owned []client.RemoteDrive
			for _, d := range matches {
				if !d.IsShared {
					owned = append(owned, d)
				}
			}
			if len(owned) == 1 {
				return owned[0], nil
			}
		}
		var choices []string
		for _, d := range matches {
			owner := d.OwnerEmail
			if owner == "" {
				owner = d.Role
			}
			choices = append(choices, fmt.Sprintf("%s (%s)", stripControlChars(d.ID), stripControlChars(owner)))
		}
		return client.RemoteDrive{}, fmt.Errorf("drive %q is ambiguous; pass drive ID: %s", stripControlChars(sel), strings.Join(choices, ", "))
	}
	// 3. Name match
	for _, d := range drives {
		if d.Name != "" && strings.EqualFold(d.Name, sel) {
			matches = append(matches, d)
		}
	}
	if len(matches) == 1 {
		return matches[0], nil
	}
	return client.RemoteDrive{}, fmt.Errorf("drive %q not found (run 'clanker-drive drives ls')", sel)
}

func cmdDrivesMount(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(
		args,
		map[string]bool{"dir": true, "url": true, "token": true},
		map[string]bool{"ro": true, "no-sync": true, "all": true},
		false,
	)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("drives mount", flag.ExitOnError)
	dirFlag := fs.String("dir", "", "Custom local directory for this drive")
	urlFlag := fs.String("url", "", "Manual drive URL (for self-hosted or agent-token drives)")
	tokenFlag := fs.String("token", "", "Manual drive bearer token (optional when logged into cloud)")
	roFlag := fs.Bool("ro", false, "Mount as read-only (pull-only)")
	noSync := fs.Bool("no-sync", false, "Skip initial one-shot sync after mounting")
	allFlag := fs.Bool("all", false, "Mount all available drives from Clanker Drive Cloud")
	_ = fs.Parse(flagArgs)

	if *allFlag {
		if *urlFlag != "" || *tokenFlag != "" || *dirFlag != "" || len(posArgs) > 0 {
			die(errors.New("--all cannot be combined with a drive selector, --url, --token, or --dir"))
		}
		cmdDrivesMountAll(ctx, cfg, *roFlag, *noSync, jsonOut)
		return
	}

	if len(posArgs) == 0 {
		drivesUsage()
		os.Exit(2)
	}
	selector := strings.TrimSpace(posArgs[0])
	if selector == "" || hasControlChars(selector) || hasControlChars(*dirFlag) || hasControlChars(*urlFlag) || hasControlChars(*tokenFlag) {
		die(errors.New("mount arguments must not be empty or contain control characters"))
	}

	next := cfg
	if next.RootDir == "" {
		next.RootDir = config.DefaultMultiDriveRootDir()
	}
	// If migrating a legacy v1 single-drive config to multi-drive, preserve the existing mount
	// (manifest.json is copied after validation + config.Save succeed).
	var migratedLegacyMount *config.DriveMount
	if len(next.Drives) == 0 && next.URL != "" && next.Token != "" {
		legacyMount := config.DriveMount{
			ID:               "default",
			Slug:             "default",
			URL:              next.URL,
			Token:            next.Token,
			Dir:              next.Dir,
			MaxSyncFileBytes: next.MaxSyncFileBytes,
		}
		next.Drives = append(next.Drives, legacyMount)
		next.URL = ""
		next.Token = ""
		next.Dir = ""
		if next.DefaultDrive == "" {
			next.DefaultDrive = "default"
		}
		migratedLegacyMount = &legacyMount
	}

	existingDirs := make([]string, 0, len(next.Drives))
	for _, m := range next.Drives {
		existingDirs = append(existingDirs, m.Dir)
	}

	if strings.TrimSpace(*dirFlag) == "" {
		canonRoot := config.CanonicalMountPath(next.EffectiveRootDir())
		for _, ex := range existingDirs {
			if config.SameOrNestedPath(config.CanonicalMountPath(ex), canonRoot) {
				die(fmt.Errorf("cannot auto-place mount under %s because an existing drive is mounted at %s; pass --dir <path> outside %s",
					next.EffectiveRootDir(), ex, ex))
			}
		}
	}

	var mount config.DriveMount
	if *urlFlag != "" {
		// Manual / self-hosted mount
		mountURL := strings.TrimRight(strings.TrimSpace(*urlFlag), "/")
		if err := client.ValidateBaseURL(mountURL); err != nil {
			die(err)
		}
		tok := strings.TrimSpace(*tokenFlag)
		canInheritCloud := tok == "" && next.Cloud != nil && next.Cloud.Token != "" && config.SameOrigin(mountURL, next.Cloud.URL)
		if tok == "" && !canInheritCloud {
			die(errors.New("--token is required when mounting with --url"))
		}
		slug := config.SanitizeSlug(selector)
		dir := strings.TrimSpace(*dirFlag)
		if dir == "" {
			dir = config.DefaultMountDir(next.EffectiveRootDir(), slug, slug, "", false, existingDirs)
		} else {
			dir = config.ExpandHome(dir)
		}
		scope := "rw"
		if *roFlag {
			scope = "ro"
		}
		mount = config.DriveMount{
			ID:    slug,
			Slug:  slug,
			URL:   mountURL,
			Token: tok, // empty when inheriting same-origin Cloud.Token
			Dir:   dir,
			Scope: scope,
		}
	} else {
		// Cloud mount via account-scoped device token
		if next.Cloud == nil || next.Cloud.URL == "" || next.Cloud.Token == "" {
			die(errors.New("not logged into Clanker Drive Cloud (run 'clanker-drive login', or pass --url and --token for self-hosted)"))
		}
		cloudAPI := client.New(next.Cloud.URL, next.Cloud.Token)
		listResp, err := cloudAPI.ListDrives(ctx)
		if err != nil {
			die(fmt.Errorf("list remote drives: %w", err))
		}
		remote, err := matchRemoteDrive(listResp.Drives, selector)
		if err != nil {
			die(err)
		}
		if err := validateCloudURL(next.Cloud.URL, remote.URL, "drive url"); err != nil {
			die(err)
		}
		scope := remote.Scope
		if scope == "" {
			if strings.EqualFold(remote.Role, "viewer") {
				scope = "ro"
			} else {
				scope = "rw"
			}
		}
		if *roFlag {
			scope = "ro"
		}
		dir := strings.TrimSpace(*dirFlag)
		if dir == "" {
			dir = config.DefaultMountDir(next.EffectiveRootDir(), remote.Slug, remote.ID, remote.OwnerEmail, remote.IsShared, existingDirs)
		} else {
			dir = config.ExpandHome(dir)
		}
		mount = config.DriveMount{
			ID:         remote.ID,
			Slug:       remote.Slug,
			Name:       remote.Name,
			URL:        strings.TrimRight(remote.URL, "/"),
			Token:      "", // inherits Cloud.Token
			Dir:        dir,
			Role:       remote.Role,
			Scope:      scope,
			IsShared:   remote.IsShared,
			OwnerEmail: remote.OwnerEmail,
		}
	}

	// Update existing mount by ID if already present, otherwise append.
	updatedExisting := false
	for i := range next.Drives {
		if next.Drives[i].ID == mount.ID {
			if *dirFlag == "" {
				mount.Dir = next.Drives[i].Dir
			}
			next.Drives[i] = mount
			updatedExisting = true
			break
		}
	}
	if !updatedExisting {
		next.Drives = append(next.Drives, mount)
	}
	if err := config.ValidateMountDirs(next.Drives); err != nil {
		die(err)
	}
	if next.DefaultDrive == "" && !mount.IsShared {
		next.DefaultDrive = mount.ID
	}
	if err := config.Save(next); err != nil {
		die(err)
	}
	// Best-effort copy of legacy manifest.json after config.Save succeeds so the migrated mount does not re-sync from seq 0.
	if migratedLegacyMount != nil {
		oldManifest := filepath.Join(cfg.StateDir, "manifest.json")
		newStateDir := next.DriveStateDir(*migratedLegacyMount)
		newManifest := filepath.Join(newStateDir, "manifest.json")
		if _, err := os.Stat(newManifest); os.IsNotExist(err) {
			if data, err := os.ReadFile(oldManifest); err == nil {
				if os.MkdirAll(newStateDir, 0o700) == nil {
					_ = os.WriteFile(newManifest, data, 0o600)
				}
			}
		}
	}

	effectiveTok := next.EffectiveToken(mount)
	if !mount.IsReadOnly() {
		seedDefaultIgnoreForMount(mount.URL, effectiveTok, mount.Dir)
	}

	var syncSum *kbsync.Summary
	if !*noSync {
		api := client.New(mount.URL, effectiveTok)
		eng, err := kbsync.NewEngine(api, mount.Dir, next.DriveStateDir(mount), next.Device)
		if err != nil {
			die(err)
		}
		eng.MaxSyncFileBytes = next.EffectiveMaxSyncFileBytesFor(mount)
		eng.ReadOnly = mount.IsReadOnly()
		sum, err := eng.SyncAllLocked(ctx)
		if err != nil {
			die(fmt.Errorf("initial sync of %s failed: %w", mount.DisplayName(), err))
		}
		syncSum = &sum
	}

	_ = daemon.ReloadIfRunning(next.StateDir)

	if jsonOut {
		out := map[string]any{
			"mounted": true,
			"drive":   mount.Redacted(),
		}
		if syncSum != nil {
			out["sync"] = syncSum
		}
		printJSON(out)
		return
	}

	fmt.Printf("Mounted %s (%s) -> %s [%s]\n",
		stripControlChars(mount.DisplayName()),
		stripControlChars(mount.ID),
		stripControlChars(mount.Dir),
		stripControlChars(mount.Scope),
	)
	if syncSum != nil {
		fmt.Printf("  synced (seq %d): pulled %d, pushed %d, deleted %d\n",
			syncSum.LastSeq, syncSum.Pulled, syncSum.Pushed, syncSum.Deleted)
	}
}

func cmdDrivesUnmount(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(args, nil, map[string]bool{"purge-local": true}, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("drives unmount", flag.ExitOnError)
	purgeLocal := fs.Bool("purge-local", false, "Also delete the local synced folder on disk")
	_ = fs.Parse(flagArgs)

	if len(posArgs) == 0 {
		drivesUsage()
		os.Exit(2)
	}
	if len(cfg.Drives) == 0 {
		die(errors.New("no multi-drive mounts configured (use 'clanker-drive logout' for legacy single-drive configs)"))
	}
	target, err := cfg.ResolveMount(posArgs[0], "")
	if err != nil {
		die(err)
	}

	// Validate --purge-local safety guard before mutating config.json so a refused purge never partially unmounts.
	var purgeTarget string
	if *purgeLocal && target.Dir != "" {
		cleanDir := config.CanonicalMountPath(target.Dir)
		home, _ := os.UserHomeDir()
		cleanHome := ""
		if home != "" {
			cleanHome = config.CanonicalMountPath(home)
		}
		cleanRoot := config.CanonicalMountPath(cfg.EffectiveRootDir())
		if cleanDir == "/" || cleanDir == "." || (cleanHome != "" && cleanDir == cleanHome) || cleanDir == cleanRoot {
			die(fmt.Errorf("refusing to purge protected directory %s", cleanDir))
		}
		purgeTarget = cleanDir
	}

	next := cfg
	filtered := make([]config.DriveMount, 0, len(cfg.Drives))
	for _, m := range cfg.Drives {
		if m.ID == target.ID && m.Dir == target.Dir {
			continue
		}
		filtered = append(filtered, m)
	}
	next.Drives = filtered
	if next.DefaultDrive == target.ID || strings.EqualFold(next.DefaultDrive, target.Slug) {
		next.DefaultDrive = ""
		if len(next.Drives) > 0 {
			next.DefaultDrive = next.Drives[0].ID
		}
	}
	if err := config.Save(next); err != nil {
		die(err)
	}

	daemonRunningBefore := false
	if st, ok := daemon.ReadStatus(next.StateDir); ok && st.PID > 0 && st.State != "stopped" && daemon.IsPIDAlive(st.PID) {
		daemonRunningBefore = true
	}
	_ = daemon.ReloadIfRunning(next.StateDir)
	driveKey := config.SanitizeDriveKey(target.ID, target.Slug)
	workerStopped := !daemonRunningBefore
	if daemonRunningBefore {
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			st, ok := daemon.ReadStatus(next.StateDir)
			if !ok || st.State == "stopped" || !daemon.IsPIDAlive(st.PID) {
				workerStopped = true
				break
			}
			if _, stillPresent := st.Drives[driveKey]; !stillPresent {
				workerStopped = true
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
	}

	stateDir := cfg.DriveStateDir(target)
	if workerStopped && stateDir != "" && stateDir != cfg.StateDir {
		_ = os.RemoveAll(stateDir)
	}
	purged := false
	if purgeTarget != "" {
		if !workerStopped {
			die(fmt.Errorf("daemon is still stopping worker for %s; refusing to delete local files while watcher may be active (retry or stop the daemon first)", stripControlChars(target.DisplayName())))
		}
		if err := os.RemoveAll(purgeTarget); err != nil {
			die(fmt.Errorf("remove local dir %s: %w", purgeTarget, err))
		}
		purged = true
	}

	if jsonOut {
		printJSON(map[string]any{
			"unmounted":    true,
			"drive_id":     target.ID,
			"slug":         target.Slug,
			"dir":          target.Dir,
			"purged_local": purged,
		})
		return
	}
	if purged {
		fmt.Printf("Unmounted %s (%s) and removed local directory %s\n",
			stripControlChars(target.DisplayName()), stripControlChars(target.ID), stripControlChars(target.Dir))
	} else {
		fmt.Printf("Unmounted %s (%s). Local files kept at %s\n",
			stripControlChars(target.DisplayName()), stripControlChars(target.ID), stripControlChars(target.Dir))
	}
}

func cmdDrivesMountAll(ctx context.Context, cfg config.Config, roFlag, noSync, jsonOut bool) {
	if cfg.Cloud == nil || cfg.Cloud.URL == "" || cfg.Cloud.Token == "" {
		die(errors.New("not logged into Clanker Drive Cloud (run 'clanker-drive login' first)"))
	}
	next := cfg
	if next.RootDir == "" {
		next.RootDir = config.DefaultMultiDriveRootDir()
	}
	next.Drives = append([]config.DriveMount(nil), cfg.Drives...)

	// If migrating a legacy v1 single-drive config to multi-drive, preserve the existing mount
	// (manifest.json is copied after validation + config.Save succeed).
	var migratedLegacyMount *config.DriveMount
	if len(next.Drives) == 0 && next.URL != "" && next.Token != "" {
		legacyMount := config.DriveMount{
			ID:               "default",
			Slug:             "default",
			URL:              next.URL,
			Token:            next.Token,
			Dir:              next.Dir,
			MaxSyncFileBytes: next.MaxSyncFileBytes,
		}
		next.Drives = append(next.Drives, legacyMount)
		next.URL = ""
		next.Token = ""
		next.Dir = ""
		if next.DefaultDrive == "" {
			next.DefaultDrive = "default"
		}
		migratedLegacyMount = &legacyMount
	}

	existingByID := make(map[string]bool, len(next.Drives))
	existingDirs := make([]string, 0, len(next.Drives))
	for _, m := range next.Drives {
		existingByID[m.ID] = true
		existingDirs = append(existingDirs, m.Dir)
	}

	canonRoot := config.CanonicalMountPath(next.EffectiveRootDir())
	for _, ex := range existingDirs {
		if config.SameOrNestedPath(config.CanonicalMountPath(ex), canonRoot) {
			die(fmt.Errorf("cannot auto-place mounts under %s because an existing drive is mounted at %s",
				next.EffectiveRootDir(), ex))
		}
	}

	cloudAPI := client.New(next.Cloud.URL, next.Cloud.Token)
	listResp, err := cloudAPI.ListDrives(ctx)
	if err != nil {
		die(fmt.Errorf("list remote drives: %s", stripControlChars(err.Error())))
	}

	type rejectedDrive struct {
		ID    string `json:"id"`
		Slug  string `json:"slug,omitempty"`
		Error string `json:"error"`
	}
	var added []config.DriveMount
	skipped := []string{}
	var rejected []rejectedDrive
	for _, remote := range listResp.Drives {
		if existingByID[remote.ID] {
			skipped = append(skipped, remote.ID)
			continue
		}
		if err := validateCloudURL(next.Cloud.URL, remote.URL, "drive url"); err != nil {
			rejected = append(rejected, rejectedDrive{
				ID:    remote.ID,
				Slug:  remote.Slug,
				Error: err.Error(),
			})
			continue
		}
		scope := remote.Scope
		if scope == "" {
			if strings.EqualFold(remote.Role, "viewer") {
				scope = "ro"
			} else {
				scope = "rw"
			}
		}
		if roFlag {
			scope = "ro"
		}
		dir := config.DefaultMountDir(next.EffectiveRootDir(), remote.Slug, remote.ID, remote.OwnerEmail, remote.IsShared, existingDirs)
		m := config.DriveMount{
			ID:         remote.ID,
			Slug:       remote.Slug,
			Name:       remote.Name,
			URL:        strings.TrimRight(strings.TrimSpace(remote.URL), "/"),
			Dir:        dir,
			Role:       remote.Role,
			Scope:      scope,
			IsShared:   remote.IsShared,
			OwnerEmail: remote.OwnerEmail,
		}
		next.Drives = append(next.Drives, m)
		existingDirs = append(existingDirs, dir)
		existingByID[m.ID] = true
		added = append(added, m)
		if next.DefaultDrive == "" && !m.IsShared {
			next.DefaultDrive = m.ID
		}
	}

	if len(added) > 0 {
		if err := config.ValidateMountDirs(next.Drives); err != nil {
			die(errors.New(stripControlChars(err.Error())))
		}
		if err := config.Save(next); err != nil {
			die(err)
		}
		// Best-effort copy of legacy manifest.json after config.Save succeeds so the migrated mount does not re-sync from seq 0.
		if migratedLegacyMount != nil {
			oldManifest := filepath.Join(cfg.StateDir, "manifest.json")
			newStateDir := next.DriveStateDir(*migratedLegacyMount)
			newManifest := filepath.Join(newStateDir, "manifest.json")
			if _, err := os.Stat(newManifest); os.IsNotExist(err) {
				if data, err := os.ReadFile(oldManifest); err == nil {
					if os.MkdirAll(newStateDir, 0o700) == nil {
						_ = os.WriteFile(newManifest, data, 0o600)
					}
				}
			}
		}
	}

	type mountSyncResult struct {
		Drive   config.DriveMount `json:"drive"`
		Summary *kbsync.Summary   `json:"sync,omitempty"`
		Error   string            `json:"error,omitempty"`
	}
	results := make([]mountSyncResult, 0, len(added))
	hadSyncErr := false
	for _, m := range added {
		tok := next.EffectiveToken(m)
		if !m.IsReadOnly() && ctx.Err() == nil {
			seedDefaultIgnoreForMount(m.URL, tok, m.Dir)
		}
		res := mountSyncResult{Drive: m.Redacted()}
		if !noSync {
			api := client.New(m.URL, tok)
			eng, err := kbsync.NewEngine(api, m.Dir, next.DriveStateDir(m), next.Device)
			if err != nil {
				res.Error = err.Error()
				hadSyncErr = true
			} else {
				eng.MaxSyncFileBytes = next.EffectiveMaxSyncFileBytesFor(m)
				eng.ReadOnly = m.IsReadOnly()
				sum, err := eng.SyncAllLocked(ctx)
				if err != nil {
					res.Error = err.Error()
					hadSyncErr = true
				} else {
					res.Summary = &sum
				}
			}
		}
		results = append(results, res)
	}

	if len(added) > 0 {
		_ = daemon.ReloadIfRunning(next.StateDir)
	}

	hadErr := hadSyncErr || len(rejected) > 0
	if jsonOut {
		out := map[string]any{
			"mounted":         results,
			"already_mounted": skipped,
		}
		if len(rejected) > 0 {
			out["rejected"] = rejected
		}
		printJSON(out)
		if hadErr {
			os.Exit(1)
		}
		return
	}

	if len(added) == 0 && len(rejected) == 0 {
		if len(listResp.Drives) == 0 {
			fmt.Println("No drives available on your account.")
		} else {
			fmt.Printf("All %d available drive(s) are already mounted.\n", len(skipped))
		}
		return
	}
	for _, r := range results {
		fmt.Printf("Mounted %s (%s) -> %s [%s]\n",
			stripControlChars(r.Drive.DisplayName()),
			stripControlChars(r.Drive.ID),
			stripControlChars(r.Drive.Dir),
			stripControlChars(r.Drive.Scope),
		)
		if r.Error != "" {
			fmt.Fprintf(os.Stderr, "  sync error: %s\n", stripControlChars(r.Error))
		} else if r.Summary != nil {
			fmt.Printf("  synced (seq %d): pulled %d, pushed %d, deleted %d\n",
				r.Summary.LastSeq, r.Summary.Pulled, r.Summary.Pushed, r.Summary.Deleted)
		}
	}
	for _, rej := range rejected {
		label := rej.Slug
		if label == "" {
			label = rej.ID
		}
		fmt.Fprintf(os.Stderr, "Skipped %s (%s): %s\n",
			stripControlChars(label), stripControlChars(rej.ID), stripControlChars(rej.Error))
	}
	if len(skipped) > 0 {
		fmt.Printf("(%d drive(s) were already mounted)\n", len(skipped))
	}
	if hadErr {
		os.Exit(1)
	}
}

func cmdDrivesSetPaused(cfg config.Config, args []string, paused bool, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(args, nil, nil, false)
	jsonOut := globalJSON || subJSON
	name := "drives pause"
	if !paused {
		name = "drives resume"
	}
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	if err := fs.Parse(flagArgs); err != nil {
		os.Exit(2)
	}
	if len(posArgs) != 1 {
		drivesUsage()
		os.Exit(2)
	}
	if len(cfg.Drives) == 0 {
		die(errors.New("no multi-drive mounts configured"))
	}
	target, err := cfg.ResolveMount(posArgs[0], "")
	if err != nil {
		die(err)
	}
	next := cfg
	next.Drives = append([]config.DriveMount(nil), cfg.Drives...)
	matched := false
	for i := range next.Drives {
		if next.Drives[i].ID == target.ID && next.Drives[i].Dir == target.Dir {
			next.Drives[i].Paused = paused
			target = next.Drives[i]
			matched = true
			break
		}
	}
	if !matched {
		die(fmt.Errorf("drive %q is not a configured mount in config.json (unset CLANKER_DRIVE_URL/CLANKER_DRIVE_TOKEN to manage mounted drives)", posArgs[0]))
	}
	if err := config.Save(next); err != nil {
		die(err)
	}
	_ = daemon.ReloadIfRunning(next.StateDir)

	if jsonOut {
		printJSON(map[string]any{
			"drive":  target.Redacted(),
			"paused": paused,
		})
		return
	}
	if paused {
		fmt.Printf("Paused %s (%s). Local files remain at %s\n",
			stripControlChars(target.DisplayName()), stripControlChars(target.ID), stripControlChars(target.Dir))
	} else {
		fmt.Printf("Resumed %s (%s) -> %s\n",
			stripControlChars(target.DisplayName()), stripControlChars(target.ID), stripControlChars(target.Dir))
	}
}

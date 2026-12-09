package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"clanker-drive/internal/client"
	"clanker-drive/internal/config"
	"clanker-drive/internal/daemon"
	kbsync "clanker-drive/internal/sync"
)

const defaultCloudURL = "https://api.clankerdrive.com"

func stripControlChars(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	runes := []rune(s)
	for i := 0; i < len(runes); i++ {
		r := runes[i]
		// Strip ANSI CSI (\x1b[...<0x40-0x7e>) and OSC (\x1b]...BEL/ST) sequences.
		if r == 0x1b && i+1 < len(runes) {
			next := runes[i+1]
			if next == '[' {
				i += 2
				for i < len(runes) && !(runes[i] >= 0x40 && runes[i] <= 0x7e) {
					i++
				}
				continue
			}
			if next == ']' {
				i += 2
				for i < len(runes) {
					if runes[i] == 0x07 {
						break
					}
					if runes[i] == 0x1b && i+1 < len(runes) && runes[i+1] == '\\' {
						i++
						break
					}
					i++
				}
				continue
			}
		}
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func validateCloudURL(baseURL, candidate, label string) error {
	if err := client.ValidateBaseURL(candidate); err != nil {
		return fmt.Errorf("invalid %s returned by server: %w", label, err)
	}
	if strings.HasPrefix(strings.ToLower(baseURL), "https://") && !strings.HasPrefix(strings.ToLower(candidate), "https://") {
		return fmt.Errorf("refusing to downgrade https connection to non-https %s", label)
	}
	if !config.SameOrigin(baseURL, candidate) {
		return fmt.Errorf("refusing cross-origin %s %q (expected origin of %q)", label, stripControlChars(candidate), stripControlChars(baseURL))
	}
	return nil
}

func validateVerifyURL(rawURL string) error {
	if rawURL == "" || strings.HasPrefix(rawURL, "-") || hasControlChars(rawURL) {
		return errors.New("server returned an invalid verification URL")
	}
	if err := client.ValidateBaseURL(rawURL); err != nil {
		return fmt.Errorf("server returned an unsafe verification URL: %w", err)
	}
	return nil
}

func openBrowser(rawURL string) error {
	if err := validateVerifyURL(rawURL); err != nil {
		return err
	}
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", "--", rawURL).Start()
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", rawURL).Start()
	default:
		return exec.Command("xdg-open", rawURL).Start()
	}
}

func cmdLogin(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	flagArgs, _, subJSON := splitArgs(
		args,
		map[string]bool{"url": true, "dir": true, "root-dir": true, "device": true, "drive": true, "existing": true},
		map[string]bool{"no-browser": true, "reset-state": true, "no-daemon": true, "yes": true, "y": true, "rollback-legacy": true},
		false,
	)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("login", flag.ExitOnError)
	urlFlag := fs.String("url", defaultCloudURL, "clanker-drive cloud API URL")
	dirFlag := fs.String("dir", cfg.Dir, "Local sync directory (legacy single-drive mode)")
	rootDirFlag := fs.String("root-dir", "", "Root directory for drives other than the home drive (default: ~/clanker-drives)")
	deviceFlag := fs.String("device", cfg.Device, "Device name")
	driveFlag := fs.String("drive", "", "Optional target drive slug")
	noBrowser := fs.Bool("no-browser", false, "Do not attempt to open a browser automatically")
	resetState := fs.Bool("reset-state", false, "Allow switching to a different drive by clearing local sync manifest")
	noDaemon := fs.Bool("no-daemon", false, "Do not install the background sync service")
	existingFlag := fs.String("existing", "", "What to do when the home folder differs from the cloud drive: merge, cloud, or separate")
	yesFlag := fs.Bool("yes", false, "Confirm uploading the home folder to an empty cloud drive")
	fs.BoolVar(yesFlag, "y", false, "Shorthand for --yes")
	rollbackLegacy := fs.Bool("rollback-legacy", false, "Restore the archived self-hosted config and sync state")
	_ = fs.Parse(flagArgs)

	if *rollbackLegacy {
		cmdRollbackLegacy(cfg, jsonOut)
		return
	}
	existing, err := parseExistingFlag(*existingFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(2)
	}

	baseURL := strings.TrimRight(strings.TrimSpace(*urlFlag), "/")
	if baseURL == "" {
		baseURL = defaultCloudURL
	}
	if hasControlChars(baseURL) || hasControlChars(*dirFlag) || hasControlChars(*rootDirFlag) || hasControlChars(*deviceFlag) {
		die(errors.New("url, dir, root-dir, and device must not contain control characters"))
	}
	if err := client.ValidateBaseURL(baseURL); err != nil {
		die(err)
	}

	// Home-drive layout (personal drive at ~/clanker-drive, others under ~/clanker-drives) for
	// every new cloud login; existing multi-drive configs keep their layout.
	if cfg.URL == "" && !cfg.IsMultiDrive() && strings.TrimSpace(*dirFlag) != "" {
		cfg.Dir = config.ExpandHome(strings.TrimSpace(*dirFlag)) // --dir picks the home folder on a fresh login
	}
	homeRootDir := config.ExpandHome(strings.TrimSpace(*rootDirFlag))
	if homeRootDir == "" {
		homeRootDir = cfg.RootDir
	}
	if homeRootDir == "" {
		homeRootDir = config.DefaultCloudRootDir()
	}
	homeLayout := homeLayoutApplies(cfg, homeRootDir, *driveFlag, *resetState)
	// A legacy config on the cloud's own origin (old drive-scoped cloud login) is not a self-hosted
	// server: no final sync or moved note there; the --reset-state guard below still applies.
	legacySwitch := homeLayout && cfg.URL != "" && strings.TrimRight(cfg.URL, "/") != baseURL && !config.SameOrigin(cfg.URL, baseURL)

	// Pre-flight drive-switch guard before starting browser OAuth when the target server URL already differs (legacy single-drive mode).
	manifestPath := filepath.Join(cfg.StateDir, "manifest.json")
	var legacy *legacyPrep
	if legacySwitch {
		progress := io.Writer(os.Stdout)
		if jsonOut {
			progress = os.Stderr
		}
		legacy = prepareLegacySwitch(ctx, cfg, progress)
	} else if !cfg.IsMultiDrive() && cfg.URL != "" && strings.TrimRight(cfg.URL, "/") != baseURL {
		if _, statErr := os.Stat(manifestPath); statErr == nil && !*resetState {
			die(fmt.Errorf("existing sync state at %s belongs to a different drive (%s); re-run with --reset-state to clear local sync state", manifestPath, cfg.URL))
		}
	}

	deviceName := config.SanitizeDevice(*deviceFlag)
	authResp, err := client.StartDeviceAuth(ctx, baseURL, client.DeviceAuthRequest{
		DeviceName:     deviceName,
		DeviceOS:       runtime.GOOS,
		DeviceArch:     runtime.GOARCH,
		CLIVersion:     version,
		RequestedDrive: strings.TrimSpace(*driveFlag),
	})
	if err != nil {
		die(fmt.Errorf("start device login: %w", err))
	}

	verifyURL := strings.TrimSpace(authResp.VerificationURIComplete)
	if verifyURL == "" {
		verifyURL = strings.TrimSpace(authResp.VerificationURI)
	}
	if err := validateVerifyURL(verifyURL); err != nil {
		die(err)
	}
	safeUserCode := stripControlChars(authResp.UserCode)

	// Always emit the verification prompt to stderr (even under --json) so headless callers see the URL/code.
	fmt.Fprintf(os.Stderr, "\nOpen this URL in your browser to authorize '%s':\n  %s\n\nVerification code: %s\n\nWaiting for approval...\n",
		deviceName, verifyURL, safeUserCode)
	if !*noBrowser {
		_ = openBrowser(verifyURL)
	}

	interval := time.Duration(authResp.Interval) * time.Second
	if interval < 2*time.Second {
		interval = 5 * time.Second
	}
	expiresIn := time.Duration(authResp.ExpiresIn) * time.Second
	if expiresIn <= 0 {
		expiresIn = 10 * time.Minute
	}
	deadline := time.Now().Add(expiresIn)

	var tokenResp client.DeviceTokenResponse
	for {
		if time.Now().After(deadline) {
			die(errors.New("device login expired; run 'clanker-drive login' again"))
		}
		select {
		case <-ctx.Done():
			die(ctx.Err())
		case <-time.After(interval):
		}

		res, oauthErr, err := client.PollDeviceToken(ctx, baseURL, authResp.DeviceCode)
		if err != nil {
			var apiErr *client.APIError
			if errors.As(err, &apiErr) && apiErr.Status >= 400 && apiErr.Status < 500 {
				die(fmt.Errorf("poll device login: %w", err))
			}
			// Transient network or 5xx error: retry until deadline.
			continue
		}
		switch oauthErr {
		case "":
			tokenResp = res
		case "authorization_pending":
			continue
		case "slow_down":
			interval += 5 * time.Second
			continue
		case "access_denied":
			die(errors.New("device authorization was denied"))
		case "expired_token":
			die(errors.New("device login expired; run 'clanker-drive login' again"))
		default:
			die(fmt.Errorf("device login failed: %s", stripControlChars(oauthErr)))
		}
		break
	}

	if strings.TrimSpace(tokenResp.AccessToken) == "" || hasControlChars(tokenResp.AccessToken) {
		die(errors.New("server returned an empty or invalid access token"))
	}

	// Account-scoped device token flow (multi-drive SaaS).
	if strings.EqualFold(strings.TrimSpace(tokenResp.TokenScope), "account") {
		apiURL := strings.TrimRight(strings.TrimSpace(tokenResp.APIURL), "/")
		if apiURL == "" {
			apiURL = baseURL
		}
		if err := validateCloudURL(baseURL, apiURL, "api_url"); err != nil {
			die(err)
		}

		if homeLayout {
			runHomeLogin(ctx, homeLoginParams{
				cfg:         cfg,
				tokenResp:   tokenResp,
				apiURL:      apiURL,
				rootDir:     homeRootDir,
				deviceName:  deviceName,
				existing:    existing,
				yes:         *yesFlag,
				jsonOut:     jsonOut,
				interactive: !jsonOut && isInteractiveStdin(),
				legacy:      legacy,
				noDaemon:    *noDaemon,
				now:         time.Now(),
			})
			return
		}

		rootDir := strings.TrimSpace(*rootDirFlag)
		if rootDir != "" {
			rootDir = config.ExpandHome(rootDir)
		} else if cfg.RootDir != "" {
			rootDir = cfg.RootDir
		} else {
			rootDir = config.DefaultMultiDriveRootDir()
		}

		next := cfg
		next.URL = ""
		next.Token = ""
		next.Dir = ""
		next.RootDir = rootDir
		next.Device = deviceName
		next.StateDir = cfg.StateDir
		if *resetState {
			_ = os.Remove(filepath.Join(next.StateDir, "manifest.json"))
		}

		// If switching cloud accounts or cloud origins, drop previous cloud-inherited mounts
		// so the new account does not inherit stale drives that fail with access_revoked.
		accountChanged := cfg.Cloud != nil && (
			(cfg.Cloud.UserEmail != "" && tokenResp.UserEmail != "" && !strings.EqualFold(cfg.Cloud.UserEmail, tokenResp.UserEmail)) ||
				(cfg.Cloud.URL != "" && !config.SameOrigin(cfg.Cloud.URL, apiURL)))
		if accountChanged {
			var kept []config.DriveMount
			keptIDs := make(map[string]bool)
			for _, m := range cfg.Drives {
				if m.Token != "" && !config.SameOrigin(m.URL, cfg.Cloud.URL) {
					kept = append(kept, m)
					keptIDs[m.ID] = true
				}
			}
			next.Drives = kept
			if !keptIDs[next.DefaultDrive] {
				next.DefaultDrive = ""
			}
		} else {
			next.Drives = append([]config.DriveMount(nil), cfg.Drives...)
		}

		next.Cloud = &config.CloudAuth{
			URL:       apiURL,
			Token:     tokenResp.AccessToken,
			DeviceID:  tokenResp.DeviceID,
			UserEmail: tokenResp.UserEmail,
		}

		var mountedDrive *config.DriveMount
		existingDirs := make([]string, 0, len(next.Drives))
		for _, m := range next.Drives {
			existingDirs = append(existingDirs, m.Dir)
		}

		// Auto-mount initial drive returned in tokenResp (if not already mounted).
		if tokenResp.DriveID != "" {
			driveURL := strings.TrimRight(strings.TrimSpace(tokenResp.DriveURL), "/")
			if driveURL == "" {
				driveURL = apiURL + "/d/" + tokenResp.DriveID
			}
			if err := validateCloudURL(apiURL, driveURL, "drive_url"); err != nil {
				die(err)
			}
			slug := tokenResp.DriveSlug
			if slug == "" {
				slug = "personal"
			}
			alreadyMounted := false
			for i := range next.Drives {
				if next.Drives[i].ID == tokenResp.DriveID {
					next.Drives[i].URL = driveURL
					next.Drives[i].Slug = slug
					if tokenResp.DriveName != "" {
						next.Drives[i].Name = tokenResp.DriveName
					}
					mountedDrive = &next.Drives[i]
					alreadyMounted = true
					break
				}
			}
			if !alreadyMounted {
				dir := config.DefaultMountDir(rootDir, slug, tokenResp.DriveID, tokenResp.UserEmail, false, existingDirs)
				m := config.DriveMount{
					ID:    tokenResp.DriveID,
					Slug:  slug,
					Name:  tokenResp.DriveName,
					URL:   driveURL,
					Dir:   dir,
					Role:  "owner",
					Scope: "rw",
				}
				next.Drives = append(next.Drives, m)
				mountedDrive = &next.Drives[len(next.Drives)-1]
			}
			if next.DefaultDrive == "" {
				next.DefaultDrive = tokenResp.DriveID
			}
		} else if len(next.Drives) == 0 {
			// Discover drives via GET /v1/drives and mount the first owned drive if available.
			if listResp, lErr := client.New(apiURL, tokenResp.AccessToken).ListDrives(ctx); lErr == nil {
				for _, d := range listResp.Drives {
					if !d.IsShared {
						driveURL := strings.TrimRight(strings.TrimSpace(d.URL), "/")
						if err := validateCloudURL(apiURL, driveURL, "drive url"); err != nil {
							continue
						}
						dir := config.DefaultMountDir(rootDir, d.Slug, d.ID, d.OwnerEmail, false, existingDirs)
						scope := d.Scope
						if scope == "" {
							scope = "rw"
						}
						m := config.DriveMount{
							ID:         d.ID,
							Slug:       d.Slug,
							Name:       d.Name,
							URL:        driveURL,
							Dir:        dir,
							Role:       d.Role,
							Scope:      scope,
							IsShared:   false,
							OwnerEmail: d.OwnerEmail,
						}
						next.Drives = append(next.Drives, m)
						mountedDrive = &next.Drives[len(next.Drives)-1]
						next.DefaultDrive = d.ID
						break
					}
				}
			}
		}

		if err := config.ValidateMountDirs(next.Drives); err != nil {
			die(err)
		}
		if err := config.Save(next); err != nil {
			die(err)
		}

		seededIgnore := false
		if mountedDrive != nil && !mountedDrive.IsReadOnly() {
			seededIgnore = seedDefaultIgnoreForMount(mountedDrive.URL, next.EffectiveToken(*mountedDrive), mountedDrive.Dir)
		}
		daemonTarget := rootDir
		if mountedDrive != nil && len(next.Drives) == 1 {
			daemonTarget = mountedDrive.Dir
		}
		daemonRes := setupDaemon(next, daemonSetupOptions{NoDaemon: *noDaemon, JSON: jsonOut, Target: daemonTarget}, realDaemonOps)

		if jsonOut {
			out := map[string]any{
				"logged_in":            true,
				"token_scope":          "account",
				"config_path":          config.ConfigPath(),
				"api_url":              apiURL,
				"root_dir":             rootDir,
				"device":               next.Device,
				"device_id":            tokenResp.DeviceID,
				"user_email":           tokenResp.UserEmail,
				"seeded_clankerignore": seededIgnore,
				"daemon":               daemonRes,
			}
			if mountedDrive != nil {
				out["drive"] = mountedDrive.Redacted()
				out["drive_id"] = mountedDrive.ID
				out["drive_slug"] = mountedDrive.Slug
				out["dir"] = mountedDrive.Dir
				out["url"] = mountedDrive.URL
			}
			printJSON(out)
			return
		}

		fmt.Printf("Logged in as %s (account-scoped device token)\n", stripControlChars(tokenResp.UserEmail))
		fmt.Printf("  api:      %s\n  root_dir: %s\n  device:   %s\n", stripControlChars(apiURL), rootDir, stripControlChars(next.Device))
		if mountedDrive != nil {
			fmt.Printf("  mounted:  %s (%s) -> %s [%s]\n",
				stripControlChars(mountedDrive.DisplayName()),
				stripControlChars(mountedDrive.ID),
				mountedDrive.Dir,
				stripControlChars(mountedDrive.Scope),
			)
		}
		fmt.Println("  Tip: run 'clanker-drive drives ls' to see owned & shared drives, and 'clanker-drive drives mount <slug>' to sync more.")
		printDaemonSetup(os.Stdout, daemonRes)
		return
	}

	// A drive-scoped token keeps the classic single-drive flow below; undo the legacy freeze
	// (restart the stopped service, release the lock) so it behaves exactly as before.
	if legacy != nil {
		runDieHooks()
	}

	driveURL := strings.TrimRight(strings.TrimSpace(tokenResp.DriveURL), "/")
	if driveURL == "" {
		driveURL = baseURL
	}
	if err := client.ValidateBaseURL(driveURL); err != nil {
		die(fmt.Errorf("invalid drive_url returned by server: %w", err))
	}
	if strings.HasPrefix(strings.ToLower(baseURL), "https://") && !strings.HasPrefix(strings.ToLower(driveURL), "https://") {
		die(errors.New("refusing to downgrade https login to non-https drive_url"))
	}

	targetDir := config.ExpandHome(*dirFlag)
	// Post-OAuth drive-switch safety guard: prevent mixing an old drive's manifest/LastSeq with a different drive.
	if cfg.URL != "" && strings.TrimRight(cfg.URL, "/") != driveURL {
		if _, statErr := os.Stat(manifestPath); statErr == nil {
			if !*resetState {
				die(fmt.Errorf("existing sync state at %s belongs to a different drive (%s); re-run with --reset-state to clear local sync state", manifestPath, cfg.URL))
			}
			if rmErr := os.Remove(manifestPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				die(fmt.Errorf("clear previous sync state %s: %w", manifestPath, rmErr))
			}
		}
	}

	next := config.Config{
		URL:              driveURL,
		Token:            tokenResp.AccessToken,
		Dir:              targetDir,
		Device:           deviceName,
		StateDir:         cfg.StateDir,
		MaxSyncFileBytes: cfg.MaxSyncFileBytes,
	}
	if err := config.Save(next); err != nil {
		die(err)
	}
	seededIgnore := seedDefaultIgnoreIfFresh(next)

	daemonRes := setupDaemon(next, daemonSetupOptions{NoDaemon: *noDaemon, JSON: jsonOut, Target: next.Dir}, restartDaemonOps)

	if jsonOut {
		printJSON(map[string]any{
			"logged_in":            true,
			"config_path":          config.ConfigPath(),
			"url":                  next.URL,
			"dir":                  next.Dir,
			"device":               next.Device,
			"drive_id":             tokenResp.DriveID,
			"drive_name":           tokenResp.DriveName,
			"drive_slug":           tokenResp.DriveSlug,
			"device_id":            tokenResp.DeviceID,
			"user_email":           tokenResp.UserEmail,
			"seeded_clankerignore": seededIgnore,
			"daemon":               daemonRes,
		})
		return
	}

	if tokenResp.UserEmail != "" {
		fmt.Printf("Logged in as %s\n", stripControlChars(tokenResp.UserEmail))
	} else {
		// Self-hosted drives have no email accounts.
		fmt.Printf("Logged in to %s\n", next.URL)
	}
	if tokenResp.DriveName != "" {
		fmt.Printf("  drive:  %s (%s)\n", stripControlChars(tokenResp.DriveName), stripControlChars(tokenResp.DriveID))
	}
	fmt.Printf("  url:    %s\n  dir:    %s\n  device: %s\n", next.URL, next.Dir, next.Device)
	if seededIgnore {
		fmt.Printf("  ignore: %s (seeded defaults)\n", filepath.Join(next.Dir, kbsync.IgnoreFileName))
	}
	printDaemonSetup(os.Stdout, daemonRes)
}

func cmdLogout(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	_, _, subJSON := splitArgs(args, nil, nil, false)
	jsonOut := globalJSON || subJSON

	serverRevoked := false
	if cfg.Cloud != nil && cfg.Cloud.URL != "" && cfg.Cloud.Token != "" {
		api := client.New(cfg.Cloud.URL, cfg.Cloud.Token)
		if err := api.Logout(ctx); err == nil {
			serverRevoked = true
		}
	}
	if cfg.URL != "" && cfg.Token != "" {
		api := client.New(cfg.URL, cfg.Token)
		if err := api.Logout(ctx); err == nil {
			serverRevoked = true
		}
	}

	next := cfg
	clearedCloudToken := ""
	if next.Cloud != nil {
		clearedCloudToken = next.Cloud.Token
		cp := *next.Cloud
		cp.Token = ""
		next.Cloud = &cp
	}
	clearedLegacyToken := next.Token
	next.Token = ""
	if len(next.Drives) > 0 && (clearedCloudToken != "" || clearedLegacyToken != "") {
		next.Drives = append([]config.DriveMount(nil), next.Drives...)
		for i := range next.Drives {
			if (clearedCloudToken != "" && next.Drives[i].Token == clearedCloudToken) ||
				(clearedLegacyToken != "" && next.Drives[i].Token == clearedLegacyToken) {
				next.Drives[i].Token = ""
			}
		}
	}
	if err := config.Save(next); err != nil {
		die(err)
	}
	_ = daemon.ReloadIfRunning(next.StateDir)

	if jsonOut {
		printJSON(map[string]any{
			"logged_out":     true,
			"server_revoked": serverRevoked,
			"config_path":    config.ConfigPath(),
		})
		return
	}
	if serverRevoked {
		fmt.Println("Logged out and revoked device token on server.")
	} else {
		fmt.Println("Logged out locally (cleared token from config).")
	}
}

func cmdWhoami(ctx context.Context, cfg config.Config, api *client.Client, args []string, globalJSON bool) {
	_, _, subJSON := splitArgs(args, nil, nil, false)
	jsonOut := globalJSON || subJSON

	info, err := api.Whoami(ctx)
	if err != nil {
		var apiErr *client.APIError
		if errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound {
			// Self-hosted servers don't implement /v1/whoami; gracefully fall back to /v1/health.
			health, hErr := api.Health(ctx)
			if hErr != nil {
				die(hErr)
			}
			if jsonOut {
				printJSON(map[string]any{
					"mode":       "self-hosted",
					"url":        cfg.URL,
					"device":     cfg.Device,
					"live_files": health.LiveFiles,
					"latest_seq": health.LatestSeq,
				})
				return
			}
			fmt.Printf("Self-hosted drive: %s\n  device:     %s\n  live_files: %d (seq %d)\n",
				cfg.URL, cfg.Device, health.LiveFiles, health.LatestSeq)
			return
		}
		die(err)
	}

	if jsonOut {
		printJSON(info)
		return
	}
	fmt.Printf("User:   %s (%s plan)\n", info.Email, info.Plan)
	fmt.Printf("Drive:  %s (%s)\n", info.DriveName, info.DriveID)
	fmt.Printf("Token:  %s [%s, %s]\n", info.TokenName, info.TokenKind, info.Scope)
	if len(info.PathPrefixes) > 0 {
		fmt.Printf("Scope:  %s\n", strings.Join(info.PathPrefixes, ", "))
	}
	if info.ExpiresAt != "" {
		fmt.Printf("Expiry: %s\n", info.ExpiresAt)
	}
}

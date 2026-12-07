package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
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
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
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
		map[string]bool{"url": true, "dir": true, "device": true, "drive": true},
		map[string]bool{"no-browser": true, "reset-state": true},
		false,
	)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("login", flag.ExitOnError)
	urlFlag := fs.String("url", defaultCloudURL, "clanker-drive cloud API URL")
	dirFlag := fs.String("dir", cfg.Dir, "Local sync directory")
	deviceFlag := fs.String("device", cfg.Device, "Device name")
	driveFlag := fs.String("drive", "", "Optional target drive slug")
	noBrowser := fs.Bool("no-browser", false, "Do not attempt to open a browser automatically")
	resetState := fs.Bool("reset-state", false, "Allow switching to a different drive by clearing local sync manifest")
	_ = fs.Parse(flagArgs)

	baseURL := strings.TrimRight(strings.TrimSpace(*urlFlag), "/")
	if baseURL == "" {
		baseURL = defaultCloudURL
	}
	if hasControlChars(baseURL) || hasControlChars(*dirFlag) || hasControlChars(*deviceFlag) {
		die(errors.New("url, dir, and device must not contain control characters"))
	}
	if err := client.ValidateBaseURL(baseURL); err != nil {
		die(err)
	}

	// Pre-flight drive-switch guard before starting browser OAuth when the target server URL already differs.
	manifestPath := filepath.Join(cfg.StateDir, "manifest.json")
	if cfg.URL != "" && strings.TrimRight(cfg.URL, "/") != baseURL {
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

	if daemon.ServiceInstalled() {
		_ = daemon.RestartIfInstalled(next.StateDir)
	}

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
		})
		return
	}

	fmt.Printf("Logged in as %s\n", stripControlChars(tokenResp.UserEmail))
	if tokenResp.DriveName != "" {
		fmt.Printf("  drive:  %s (%s)\n", stripControlChars(tokenResp.DriveName), stripControlChars(tokenResp.DriveID))
	}
	fmt.Printf("  url:    %s\n  dir:    %s\n  device: %s\n", next.URL, next.Dir, next.Device)
	if seededIgnore {
		fmt.Printf("  ignore: %s (seeded defaults)\n", filepath.Join(next.Dir, kbsync.IgnoreFileName))
	}
}

func cmdLogout(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	_, _, subJSON := splitArgs(args, nil, nil, false)
	jsonOut := globalJSON || subJSON

	serverRevoked := false
	if cfg.URL != "" && cfg.Token != "" {
		api := client.New(cfg.URL, cfg.Token)
		if err := api.Logout(ctx); err == nil {
			serverRevoked = true
		}
	}

	next := cfg
	next.Token = ""
	if err := config.Save(next); err != nil {
		die(err)
	}
	if daemon.ServiceInstalled() {
		_ = daemon.RestartIfInstalled(next.StateDir)
	}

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

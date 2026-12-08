package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"clanker-drive/internal/config"
	"clanker-drive/internal/daemon"
)

func TestDecideDaemonSetup(t *testing.T) {
	interactive := daemonSetupInput{Interactive: true, HasMounts: true}
	with := func(f func(*daemonSetupInput)) daemonSetupInput {
		in := interactive
		f(&in)
		return in
	}
	cases := []struct {
		name string
		in   daemonSetupInput
		want daemonSetupAction
	}{
		{"interactive fresh install", interactive, daemonInstalled},
		{"--no-daemon opts out", with(func(in *daemonSetupInput) { in.NoDaemon = true }), daemonSkippedFlag},
		{"no TTY", with(func(in *daemonSetupInput) { in.Interactive = false }), daemonSkippedInteractive},
		{"--json", with(func(in *daemonSetupInput) { in.JSON = true }), daemonSkippedInteractive},
		{"CI", with(func(in *daemonSetupInput) { in.CI = true }), daemonSkippedInteractive},
		{"custom config/state paths", with(func(in *daemonSetupInput) { in.CustomPaths = true }), daemonSkippedCustomPaths},
		{"nothing mounted", with(func(in *daemonSetupInput) { in.HasMounts = false }), daemonSkippedNoDrives},
		{"already installed restarts", with(func(in *daemonSetupInput) { in.ServiceInstalled = true }), daemonRestarted},
		{"already installed restarts even with --no-daemon and --json",
			with(func(in *daemonSetupInput) {
				in.ServiceInstalled = true
				in.NoDaemon = true
				in.JSON = true
				in.Interactive = false
			}),
			daemonRestarted},
		{"foreground daemon running is reloaded, not duplicated",
			with(func(in *daemonSetupInput) { in.DaemonRunning = true }), daemonAlreadyRunning},
		{"foreground daemon running non-interactive",
			with(func(in *daemonSetupInput) { in.DaemonRunning = true; in.Interactive = false }), daemonAlreadyRunning},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := decideDaemonSetup(tc.in); got != tc.want {
				t.Fatalf("decideDaemonSetup(%+v) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

type fakeDaemonOps struct {
	installs, refreshes int
	installErr          error
}

func (f *fakeDaemonOps) ops() daemonOps {
	return daemonOps{
		install: func(config.Config) (daemon.InstallResult, error) {
			f.installs++
			if f.installErr != nil {
				return daemon.InstallResult{}, f.installErr
			}
			return daemon.InstallResult{Manager: "launchd"}, nil
		},
		refresh: func(string) error { f.refreshes++; return nil },
	}
}

func TestRunDaemonSetup(t *testing.T) {
	cfg := config.Config{StateDir: t.TempDir()}

	t.Run("install", func(t *testing.T) {
		f := &fakeDaemonOps{}
		res := runDaemonSetup(cfg, daemonInstalled, f.ops())
		if f.installs != 1 || f.refreshes != 0 {
			t.Fatalf("installs=%d refreshes=%d", f.installs, f.refreshes)
		}
		if res.Action != daemonInstalled || !res.Installed || !res.Running || res.Manager != "launchd" || res.Hint != "" {
			t.Fatalf("unexpected result %+v", res)
		}
	})

	t.Run("install failure does not fail login", func(t *testing.T) {
		f := &fakeDaemonOps{installErr: errors.New("systemd --user unavailable: Failed to connect to bus")}
		res := runDaemonSetup(cfg, daemonInstalled, f.ops())
		if res.Action != daemonInstallFailed || res.Installed || res.Running || res.Hint != "clanker-drive daemon" || res.Error == "" {
			t.Fatalf("unexpected result %+v", res)
		}
		var buf bytes.Buffer
		printDaemonSetup(&buf, res)
		if !strings.Contains(buf.String(), "clanker-drive daemon'") || !strings.Contains(buf.String(), "Failed to connect to bus") {
			t.Fatalf("missing fallback guidance: %q", buf.String())
		}
	})

	t.Run("restart existing service", func(t *testing.T) {
		f := &fakeDaemonOps{}
		res := runDaemonSetup(cfg, daemonRestarted, f.ops())
		if f.installs != 0 || f.refreshes != 1 || !res.Installed || res.Hint != "" {
			t.Fatalf("installs=%d refreshes=%d res=%+v", f.installs, f.refreshes, res)
		}
	})

	for _, action := range []daemonSetupAction{daemonSkippedFlag, daemonSkippedInteractive, daemonSkippedCustomPaths} {
		t.Run(string(action), func(t *testing.T) {
			f := &fakeDaemonOps{}
			res := runDaemonSetup(cfg, action, f.ops())
			if f.installs != 0 || f.refreshes != 0 {
				t.Fatalf("skip must not touch the service: installs=%d refreshes=%d", f.installs, f.refreshes)
			}
			if res.Hint != daemonInstallCmd || res.Installed || res.Running {
				t.Fatalf("unexpected result %+v", res)
			}
			var buf bytes.Buffer
			printDaemonSetup(&buf, res)
			if !strings.Contains(buf.String(), "'"+daemonInstallCmd+"'") {
				t.Fatalf("missing install hint: %q", buf.String())
			}
		})
	}

	t.Run("no drives is silent", func(t *testing.T) {
		f := &fakeDaemonOps{}
		res := runDaemonSetup(cfg, daemonSkippedNoDrives, f.ops())
		var buf bytes.Buffer
		printDaemonSetup(&buf, res)
		if f.installs != 0 || buf.Len() != 0 || res.Hint != "" {
			t.Fatalf("installs=%d out=%q res=%+v", f.installs, buf.String(), res)
		}
	})
}

func TestPrintDaemonSetupInstalledOneLine(t *testing.T) {
	t.Setenv("SSH_CONNECTION", "")
	var buf bytes.Buffer
	printDaemonSetup(&buf, daemonSetupResult{Action: daemonInstalled, Manager: "launchd", target: "/tmp/cd/personal"})
	if got := buf.String(); got != "Background sync running (launchd) → /tmp/cd/personal\n" {
		t.Fatalf("got %q", got)
	}
}

func TestIsCI(t *testing.T) {
	for v, want := range map[string]bool{"": false, "0": false, "false": false, "FALSE": false, "true": true, "1": true, "woodpecker": true} {
		if got := isCI(func(string) string { return v }); got != want {
			t.Errorf("isCI(CI=%q) = %v, want %v", v, got, want)
		}
	}
}

func TestDaemonStatusLine(t *testing.T) {
	st := daemon.Status{State: "watching", PID: 42}
	if got := daemonStatusLine(true, st, false, true); got != "daemon: running (watching, pid 42)" {
		t.Errorf("running: %q", got)
	}
	if got := daemonStatusLine(false, st, false, true); got != "daemon: not installed → run 'clanker-drive daemon install'" {
		t.Errorf("not installed: %q", got)
	}
	if got := daemonStatusLine(false, st, true, true); got != "daemon: stopped (service installed: true)" {
		t.Errorf("installed but stopped: %q", got)
	}
	if got := daemonStatusLine(false, st, false, false); got != "daemon: stopped (service installed: false)" {
		t.Errorf("no mounts: %q", got)
	}
}

func TestHasCustomServicePaths(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home dir")
	}
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	cases := []struct {
		name string
		goos string
		vars map[string]string
		want bool
	}{
		{"defaults", "linux", nil, false},
		{"CLANKER_DRIVE_CONFIG", "linux", map[string]string{"CLANKER_DRIVE_CONFIG": "/x/config.json"}, true},
		{"CLANKER_DRIVE_STATE_DIR on windows", "windows", map[string]string{"CLANKER_DRIVE_STATE_DIR": `C:\x`}, true},
		{"XDG_CONFIG_HOME at default", "linux", map[string]string{"XDG_CONFIG_HOME": filepath.Join(home, ".config")}, false},
		{"XDG_CONFIG_HOME custom", "darwin", map[string]string{"XDG_CONFIG_HOME": "/srv/dotfiles"}, true},
		{"XDG_STATE_HOME at default with ~", "linux", map[string]string{"XDG_STATE_HOME": "~/.local/state"}, false},
		{"XDG_STATE_HOME custom", "linux", map[string]string{"XDG_STATE_HOME": "/tmp/state"}, true},
		{"XDG ignored on windows", "windows", map[string]string{"XDG_CONFIG_HOME": "/srv/dotfiles"}, false},
	}
	for _, tc := range cases {
		if got := hasCustomServicePaths(tc.goos, env(tc.vars)); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestRunDaemonSetupAlreadyRunningRefreshFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("windows never signals a foreground daemon")
	}
	ops := daemonOps{refresh: func(string) error { return errors.New("no such process") }}
	res := runDaemonSetup(config.Config{StateDir: t.TempDir()}, daemonAlreadyRunning, ops)
	var buf bytes.Buffer
	printDaemonSetup(&buf, res)
	if res.Error == "" || !strings.Contains(buf.String(), "restart it") {
		t.Fatalf("expected restart note, got res=%+v out=%q", res, buf.String())
	}
}

func TestDecideLinger(t *testing.T) {
	cases := []struct {
		name string
		in   lingerInput
		want lingerDecision
	}{
		{"not linux", lingerInput{Known: true, Headless: true}, lingerNotApplicable},
		{"state unknown", lingerInput{Linux: true, Headless: true}, lingerNotApplicable},
		{"already on", lingerInput{Linux: true, Known: true, Enabled: true, Headless: true}, lingerAlreadyOn},
		{"already on desktop", lingerInput{Linux: true, Known: true, Enabled: true}, lingerAlreadyOn},
		{"desktop left alone", lingerInput{Linux: true, Known: true}, lingerLeaveOff},
		{"headless enables", lingerInput{Linux: true, Known: true, Headless: true}, lingerTryEnable},
	}
	for _, tc := range cases {
		if got := decideLinger(tc.in); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestIsHeadlessSession(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	cases := []struct {
		name string
		vars map[string]string
		want bool
	}{
		{"local desktop", map[string]string{"XDG_SESSION_TYPE": "wayland", "WAYLAND_DISPLAY": "wayland-0"}, false},
		{"desktop terminal with only DISPLAY", map[string]string{"DISPLAY": ":0"}, false},
		{"desktop terminal with only WAYLAND_DISPLAY", map[string]string{"WAYLAND_DISPLAY": "wayland-0"}, false},
		{"local console", map[string]string{"XDG_SESSION_TYPE": "tty"}, true},
		{"sudo -iu / runner with no session vars", nil, true},
		{"ssh", map[string]string{"SSH_CONNECTION": "1.2.3.4 5 6.7.8.9 22", "XDG_SESSION_TYPE": "tty"}, true},
		{"ssh without session type", map[string]string{"SSH_TTY": "/dev/pts/0"}, true},
		{"ssh with X forwarding", map[string]string{"SSH_CONNECTION": "x", "DISPLAY": "localhost:10.0", "XDG_SESSION_TYPE": "tty"}, true},
		{"desktop terminal that inherited SSH vars", map[string]string{"SSH_CONNECTION": "x", "XDG_SESSION_TYPE": "x11"}, false},
	}
	for _, tc := range cases {
		if got := isHeadlessSession(env(tc.vars)); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestInstallReportsLinger(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	headless := lingerInput{Linux: true, Known: true, Headless: true}
	cases := []struct {
		name      string
		in        lingerInput
		enableErr error
		wantState string
		wantCalls int
		wantLine  string
		wantNote  bool
	}{
		{"headless enables", headless, nil, lingerStateEnabled, 1, "Background sync running (systemd, starts at boot) → /srv/cd\n", false},
		{"headless refused", headless, errors.New("Access denied"), lingerStateEnableFailed, 1, "Background sync running (systemd) → /srv/cd\n", true},
		{"already on", lingerInput{Linux: true, Known: true, Enabled: true, Headless: true}, nil, lingerStateOn, 0, "Background sync running (systemd, starts at boot) → /srv/cd\n", false},
		{"desktop untouched", lingerInput{Linux: true, Known: true}, nil, lingerStateOff, 0, "Background sync running (systemd) → /srv/cd\n", false},
		{"not linux", lingerInput{}, nil, "", 0, "Background sync running (systemd) → /srv/cd\n", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			ops := daemonOps{
				install: func(config.Config) (daemon.InstallResult, error) {
					return daemon.InstallResult{Manager: "systemd"}, nil
				},
				linger:       func() lingerInput { return tc.in },
				enableLinger: func() error { calls++; return tc.enableErr },
			}
			res := runDaemonSetup(config.Config{StateDir: t.TempDir()}, daemonInstalled, ops)
			res.target = "/srv/cd"
			if res.Linger != tc.wantState || calls != tc.wantCalls {
				t.Fatalf("linger=%q calls=%d, want %q/%d", res.Linger, calls, tc.wantState, tc.wantCalls)
			}
			var buf bytes.Buffer
			printDaemonSetup(&buf, res)
			out := buf.String()
			if !strings.HasPrefix(out, tc.wantLine) {
				t.Fatalf("got %q, want prefix %q", out, tc.wantLine)
			}
			hasNote := strings.Contains(out, "loginctl enable-linger $USER")
			if hasNote != tc.wantNote {
				t.Fatalf("note=%v, want %v: %q", hasNote, tc.wantNote, out)
			}
			if tc.wantNote && !strings.Contains(out, "Access denied") {
				t.Fatalf("note should carry the loginctl error: %q", out)
			}
		})
	}
}

func TestLingerNotTouchedWithoutFreshInstall(t *testing.T) {
	for _, action := range []daemonSetupAction{daemonRestarted, daemonSkippedInteractive, daemonSkippedFlag} {
		calls := 0
		ops := daemonOps{
			refresh:      func(string) error { return nil },
			linger:       func() lingerInput { return lingerInput{Linux: true, Known: true, Headless: true} },
			enableLinger: func() error { calls++; return nil },
		}
		if res := runDaemonSetup(config.Config{StateDir: t.TempDir()}, action, ops); calls != 0 || res.Linger != "" {
			t.Errorf("%s: enableLinger calls=%d linger=%q", action, calls, res.Linger)
		}
	}
}

func TestLingerStatusHintAndJSON(t *testing.T) {
	off := lingerInput{Linux: true, Known: true, Headless: true}
	if h := lingerStatusHint(off, true); !strings.Contains(h, "linger: off") || !strings.Contains(h, "loginctl enable-linger $USER") {
		t.Errorf("headless, off, installed: %q", h)
	}
	if h := lingerStatusHint(off, false); h != "" {
		t.Errorf("no service: %q", h)
	}
	if h := lingerStatusHint(lingerInput{Linux: true, Known: true}, true); h != "" {
		t.Errorf("desktop: %q", h)
	}
	if h := lingerStatusHint(lingerInput{Linux: true, Known: true, Enabled: true, Headless: true}, true); h != "" {
		t.Errorf("already on: %q", h)
	}
	if v := lingerJSON(lingerInput{}); v != nil {
		t.Errorf("non-linux json: %v", *v)
	}
	if v := lingerJSON(lingerInput{Linux: true, Known: true, Enabled: true}); v == nil || !*v {
		t.Errorf("linux json: %v", v)
	}
}

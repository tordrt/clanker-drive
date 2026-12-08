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

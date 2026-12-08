package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"clanker-drive/internal/config"
	"clanker-drive/internal/daemon"
)

const daemonInstallCmd = "clanker-drive daemon install"

// daemonSetupAction is what login/init did (or chose not to do) about background sync.
// The values are part of the --json output ("daemon": {"action": ...}).
type daemonSetupAction string

const (
	daemonInstalled          daemonSetupAction = "installed"               // service installed and started now
	daemonRestarted          daemonSetupAction = "restarted"               // service already installed; restarted/reloaded with new config
	daemonAlreadyRunning     daemonSetupAction = "already_running"         // foreground daemon running; reloaded
	daemonSkippedFlag        daemonSetupAction = "skipped_no_daemon_flag"  // --no-daemon
	daemonSkippedInteractive daemonSetupAction = "skipped_non_interactive" // no TTY, --json, or CI
	daemonSkippedCustomPaths daemonSetupAction = "skipped_custom_paths"    // CLANKER_DRIVE_CONFIG / _STATE_DIR set; service would not see them
	daemonSkippedNoDrives    daemonSetupAction = "skipped_no_drives"       // nothing mounted to sync
	daemonInstallFailed      daemonSetupAction = "install_failed"          // platform/service manager unavailable
)

// daemonSetupInput is everything decideDaemonSetup looks at, gathered by the caller
// so the decision can be tested without touching launchd/systemd.
type daemonSetupInput struct {
	NoDaemon         bool // --no-daemon
	JSON             bool // --json output requested
	Interactive      bool // stdout is a terminal
	CI               bool // CI env var set
	CustomPaths      bool // CLANKER_DRIVE_CONFIG or CLANKER_DRIVE_STATE_DIR set
	ServiceInstalled bool
	DaemonRunning    bool
	HasMounts        bool
}

// decideDaemonSetup picks what login/init should do about background sync.
// An existing service or running daemon is always refreshed so it picks up the new
// config (today's behavior, even with --no-daemon, which only opts out of installing).
// Otherwise the service is installed only for a person at a terminal.
func decideDaemonSetup(in daemonSetupInput) daemonSetupAction {
	switch {
	case in.ServiceInstalled:
		return daemonRestarted
	case in.DaemonRunning:
		return daemonAlreadyRunning
	case !in.HasMounts:
		return daemonSkippedNoDrives
	case in.NoDaemon:
		return daemonSkippedFlag
	case in.JSON || !in.Interactive || in.CI:
		return daemonSkippedInteractive
	case in.CustomPaths:
		return daemonSkippedCustomPaths
	default:
		return daemonInstalled
	}
}

// isCI reports whether a CI env var is set to something truthy.
func isCI(getenv func(string) string) bool {
	v := strings.TrimSpace(strings.ToLower(getenv("CI")))
	return v != "" && v != "0" && v != "false" && v != "no"
}

// hasCustomServicePaths reports whether this shell resolves the config or state dir
// through env vars that a launchd/systemd/Task Scheduler service would not inherit,
// so an installed service would sync a different (or missing) config.
func hasCustomServicePaths(goos string, getenv func(string) string) bool {
	if getenv("CLANKER_DRIVE_CONFIG") != "" || getenv("CLANKER_DRIVE_STATE_DIR") != "" {
		return true
	}
	if goos == "windows" {
		return false // APPDATA/LOCALAPPDATA are per-user and seen by the scheduled task too
	}
	home, _ := os.UserHomeDir()
	differs := func(env, def string) bool {
		v := getenv(env)
		if v == "" {
			return false
		}
		return home == "" || filepath.Clean(config.ExpandHome(v)) != filepath.Join(home, def)
	}
	return differs("XDG_CONFIG_HOME", ".config") || differs("XDG_STATE_HOME", filepath.Join(".local", "state"))
}

// lingerDecision is what to do about systemd lingering, which decides whether a
// systemd --user service keeps running after logout and starts at boot.
type lingerDecision int

const (
	lingerNotApplicable lingerDecision = iota // not Linux, or lingering state unknown
	lingerAlreadyOn
	lingerLeaveOff // desktop session: the service runs while the user is logged in, which is enough
	lingerTryEnable
)

type lingerInput struct {
	Linux    bool
	Known    bool // lingering state could be read
	Enabled  bool
	Headless bool // SSH session without a graphical desktop
}

// decideLinger enables lingering only on headless Linux sessions, where without it
// the freshly installed service stops at logout and does not come back after a reboot.
func decideLinger(in lingerInput) lingerDecision {
	switch {
	case !in.Linux || !in.Known:
		return lingerNotApplicable
	case in.Enabled:
		return lingerAlreadyOn
	case in.Headless:
		return lingerTryEnable
	default:
		return lingerLeaveOff
	}
}

// isHeadlessSession reports a session with no graphical desktop: any SSH session
// (X11 forwarding included; pam_systemd reports those as "tty"), or one without
// DISPLAY/WAYLAND_DISPLAY and a non-graphical session type, such as a console,
// 'sudo -iu', or a runner started outside SSH. Desktop terminals always carry
// DISPLAY or WAYLAND_DISPLAY, so they are never treated as headless.
func isHeadlessSession(getenv func(string) string) bool {
	if getenv("SSH_CONNECTION") != "" || getenv("SSH_TTY") != "" {
		switch strings.ToLower(getenv("XDG_SESSION_TYPE")) {
		case "x11", "wayland", "mir":
			return false
		}
		return true
	}
	switch strings.ToLower(getenv("XDG_SESSION_TYPE")) {
	case "x11", "wayland", "mir":
		return false
	}
	return getenv("DISPLAY") == "" && getenv("WAYLAND_DISPLAY") == ""
}

func currentLingerInput() lingerInput {
	enabled, known := daemon.LingerStatus()
	return lingerInput{
		Linux:    runtime.GOOS == "linux",
		Known:    known,
		Enabled:  enabled,
		Headless: isHeadlessSession(os.Getenv),
	}
}

// Linger states reported as "linger" in --json output.
const (
	lingerStateOn           = "on"            // was already enabled
	lingerStateEnabled      = "enabled"       // enabled just now
	lingerStateOff          = "off"           // desktop session; left alone
	lingerStateEnableFailed = "enable_failed" // headless, but loginctl refused (e.g. needs admin)
)

// ensureLinger applies decideLinger after a service install and returns the
// resulting state ("" when not applicable) plus why enabling failed.
func ensureLinger(in lingerInput, enable func() error) (string, error) {
	switch decideLinger(in) {
	case lingerAlreadyOn:
		return lingerStateOn, nil
	case lingerLeaveOff:
		return lingerStateOff, nil
	case lingerTryEnable:
		if err := enable(); err != nil {
			return lingerStateEnableFailed, err
		}
		return lingerStateEnabled, nil
	default:
		return "", nil
	}
}

// printLingerNote explains a failed enable, with the command to run instead.
func printLingerNote(w io.Writer, state string, err error) {
	if state != lingerStateEnableFailed {
		return
	}
	reason := ""
	if err != nil {
		reason = " (" + stripControlChars(firstLine(err.Error())) + ")"
	}
	fmt.Fprintf(w, "  Note: sync stops when you log out%s. Run '%s' (may need sudo) to keep it running and start it at boot.\n", reason, daemon.LingerEnableCmd)
}

// lingerStatusHint is the extra 'status' line for a headless Linux box whose
// installed service will stop at logout; "" when there is nothing to say.
func lingerStatusHint(in lingerInput, serviceInstalled bool) string {
	if !serviceInstalled || decideLinger(in) != lingerTryEnable {
		return ""
	}
	return fmt.Sprintf("  linger: off → sync stops when you log out; run '%s' to keep it running and start at boot", daemon.LingerEnableCmd)
}

// lingerJSON is the "linger" value in status --json: true/false on Linux, null elsewhere.
func lingerJSON(in lingerInput) *bool {
	if !in.Linux || !in.Known {
		return nil
	}
	v := in.Enabled
	return &v
}

// daemonOps is the side-effecting half of setupDaemon, swapped out in tests.
type daemonOps struct {
	install      func(config.Config) (daemon.InstallResult, error)
	refresh      func(stateDir string) error // restart/reload an installed service or running daemon
	linger       func() lingerInput
	enableLinger func() error
}

var realDaemonOps = daemonOps{
	install:      daemon.Install,
	refresh:      daemon.ReloadIfRunning,
	linger:       currentLingerInput,
	enableLinger: daemon.EnableLinger,
}

// restartDaemonOps fully restarts an installed service instead of SIGHUP-reloading
// it, for config changes a reload may not pick up (legacy single-drive login can
// swap drives or clear the manifest with --reset-state).
var restartDaemonOps = daemonOps{
	install: daemon.Install,
	refresh: func(stateDir string) error {
		if daemon.ServiceInstalled() {
			return daemon.RestartIfInstalled(stateDir)
		}
		return daemon.ReloadIfRunning(stateDir)
	},
	linger:       currentLingerInput,
	enableLinger: daemon.EnableLinger,
}

// daemonSetupResult is reported as "daemon" in login/init --json output.
type daemonSetupResult struct {
	Action    daemonSetupAction `json:"action"`
	Installed bool              `json:"installed"`
	Running   bool              `json:"running"`
	Manager   string            `json:"manager,omitempty"`
	PID       int               `json:"pid,omitempty"`
	Hint      string            `json:"hint,omitempty"`   // command to run when not set up automatically
	Linger    string            `json:"linger,omitempty"` // Linux only: on | enabled | off | enable_failed
	Error     string            `json:"error,omitempty"`
	target    string
	lingerErr error
}

type daemonSetupOptions struct {
	NoDaemon bool
	JSON     bool
	Target   string // directory shown in the confirmation line
}

// setupDaemon runs after a successful login/init: it refreshes an existing daemon,
// or installs and starts the service when a person is at the terminal.
// It never fails the login; problems are reported in the result.
func setupDaemon(cfg config.Config, opts daemonSetupOptions, ops daemonOps) daemonSetupResult {
	st, hasStatus := daemon.ReadStatus(cfg.StateDir)
	running := hasStatus && st.PID > 0 && st.State != "stopped" && daemon.IsPIDAlive(st.PID)
	in := daemonSetupInput{
		NoDaemon:         opts.NoDaemon,
		JSON:             opts.JSON,
		Interactive:      isStdoutTTY(),
		CI:               isCI(os.Getenv),
		CustomPaths:      hasCustomServicePaths(runtime.GOOS, os.Getenv),
		ServiceInstalled: daemon.ServiceInstalled(),
		DaemonRunning:    running,
		HasMounts:        len(cfg.EffectiveMounts()) > 0,
	}
	res := runDaemonSetup(cfg, decideDaemonSetup(in), ops)
	res.target = opts.Target
	if res.Action == daemonAlreadyRunning {
		res.PID = st.PID
	}
	return res
}

func runDaemonSetup(cfg config.Config, action daemonSetupAction, ops daemonOps) daemonSetupResult {
	res := daemonSetupResult{Action: action, Manager: daemon.ManagerName()}
	switch action {
	case daemonRestarted:
		res.Installed = true
		res.Running = true
		if err := ops.refresh(cfg.StateDir); err != nil {
			res.Running = false
			res.Error = err.Error()
		}
	case daemonAlreadyRunning:
		res.Manager = ""
		res.Running = true
		if runtime.GOOS == "windows" {
			// No SIGHUP on Windows: a foreground daemon keeps its old config until restarted.
			res.Error = "restart the running daemon to pick up the new config"
		} else if err := ops.refresh(cfg.StateDir); err != nil {
			res.Error = "could not signal the running daemon (" + err.Error() + "); restart it to pick up the new config"
		}
	case daemonInstalled:
		ir, err := ops.install(cfg)
		if err != nil {
			res.Action = daemonInstallFailed
			res.Error = err.Error()
			res.Hint = "clanker-drive daemon"
			break
		}
		res.Installed = true
		res.Running = true
		if ir.Manager != "" {
			res.Manager = ir.Manager
		}
		if ops.linger != nil && ops.enableLinger != nil {
			res.Linger, res.lingerErr = ensureLinger(ops.linger(), ops.enableLinger)
		}
	case daemonSkippedNoDrives:
		res.Manager = ""
	default:
		res.Hint = daemonInstallCmd
	}
	return res
}

// printDaemonSetup prints the one-line human summary of setupDaemon.
func printDaemonSetup(w io.Writer, res daemonSetupResult) {
	target := tildify(res.target)
	arrow := ""
	if target != "" {
		arrow = " → " + target
	}
	switch res.Action {
	case daemonInstalled:
		manager := res.Manager
		if res.Linger == lingerStateOn || res.Linger == lingerStateEnabled {
			manager += ", starts at boot"
		}
		fmt.Fprintf(w, "Background sync running (%s)%s\n", manager, arrow)
		printLingerNote(w, res.Linger, res.lingerErr)
	case daemonRestarted:
		if res.Error != "" {
			fmt.Fprintf(w, "Background sync: could not restart %s service (%s); check 'clanker-drive daemon status'\n", res.Manager, stripControlChars(res.Error))
		} else {
			fmt.Fprintf(w, "Background sync restarted (%s)%s\n", res.Manager, arrow)
		}
	case daemonAlreadyRunning:
		fmt.Fprintf(w, "Background sync running (daemon pid %d)%s\n", res.PID, arrow)
		if res.Error != "" {
			fmt.Fprintf(w, "  Note: %s.\n", stripControlChars(res.Error))
		}
	case daemonSkippedFlag, daemonSkippedInteractive, daemonSkippedCustomPaths:
		fmt.Fprintf(w, "Background sync: not installed → run '%s' to keep your drives live-synced\n", daemonInstallCmd)
	case daemonInstallFailed:
		fmt.Fprintf(w, "Background sync: could not install a service (%s)\n", stripControlChars(firstLine(res.Error)))
		fmt.Fprintln(w, "  Run 'clanker-drive daemon' to sync in the foreground, or 'clanker-drive sync' for a one-shot sync.")
	}
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}

// tildify shortens a path under the home directory to ~/...
func tildify(p string) string {
	if p == "" {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return p
	}
	if p == home {
		return "~"
	}
	if rel, err := filepath.Rel(home, p); err == nil && rel != "." && !strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel) {
		return "~" + string(filepath.Separator) + rel
	}
	return p
}

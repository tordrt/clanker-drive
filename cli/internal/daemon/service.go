package daemon

import (
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"clanker-drive/internal/config"
)

const (
	launchdLabel    = "com.clankerdrive.daemon"
	systemdUnit     = "clanker-drive-daemon.service"
	windowsTaskName = "clanker-drive-daemon"
)

func launchdPlistPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "LaunchAgents", launchdLabel+".plist")
}

func systemdUnitPath() string {
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(config.ExpandHome(xdg), "systemd", "user", systemdUnit)
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", "systemd", "user", systemdUnit)
}

func validateServicePath(label, p string) error {
	if p == "" {
		return fmt.Errorf("%s path is empty", label)
	}
	for i := 0; i < len(p); i++ {
		if p[i] < 0x20 || p[i] == 0x7f {
			return fmt.Errorf("%s path contains invalid control character", label)
		}
	}
	return nil
}

// quoteSystemdArg quotes a single ExecStart argument per systemd.syntax(7) and
// escapes '%' specifiers and '$' env vars so paths with spaces, quotes, '%', or '$' are safe.
func quoteSystemdArg(s string) string {
	s = strings.ReplaceAll(s, "%", "%%")
	s = strings.ReplaceAll(s, "$", "$$")
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return `"` + s + `"`
}

func ServiceInstalled() bool {
	switch runtime.GOOS {
	case "darwin":
		_, err := os.Stat(launchdPlistPath())
		return err == nil
	case "linux":
		_, err := os.Stat(systemdUnitPath())
		return err == nil
	case "windows":
		return exec.Command("schtasks", "/Query", "/TN", windowsTaskName).Run() == nil
	default:
		return false
	}
}

// InstallResult describes a service that Install registered and started.
type InstallResult struct {
	Manager string // "launchd", "systemd", or "Scheduled Task"
	Path    string // plist/unit path, or the scheduled task name on Windows
	LogFile string
}

// ManagerName returns the service manager used on this platform, or "" if unsupported.
func ManagerName() string {
	switch runtime.GOOS {
	case "darwin":
		return "launchd"
	case "linux":
		return "systemd"
	case "windows":
		return "Scheduled Task"
	default:
		return ""
	}
}

// InstallService installs and starts the background service, printing what it did.
func InstallService(cfg config.Config) error {
	res, err := Install(cfg)
	if err != nil {
		return err
	}
	switch runtime.GOOS {
	case "darwin":
		fmt.Printf("Installed and started launchd agent (%s)\nLogs: %s\n", res.Path, res.LogFile)
	case "linux":
		fmt.Printf("Installed and started systemd user service (%s)\nLogs: %s\n", res.Path, res.LogFile)
	case "windows":
		fmt.Printf("Installed and started Windows scheduled task (%s)\nLogs: %s\n", res.Path, res.LogFile)
	}
	return nil
}

// Install registers and starts the background service without printing anything.
// It checks that the service manager is reachable before writing any files, and
// if starting a freshly installed service fails it removes the plist/unit/task
// again, so a failed first install never leaves ServiceInstalled() reporting true.
func Install(cfg config.Config) (InstallResult, error) {
	var res InstallResult
	// Roll back on failure only for a fresh install: never delete a service that
	// already existed before this (re-)install attempt.
	rollback := !ServiceInstalled()
	exe, err := os.Executable()
	if err != nil {
		return res, err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return res, err
	}
	logFile := LogPath(cfg.StateDir)
	if err := validateServicePath("executable", exe); err != nil {
		return res, err
	}
	if err := validateServicePath("log", logFile); err != nil {
		return res, err
	}
	res.Manager = ManagerName()
	res.LogFile = logFile

	switch runtime.GOOS {
	case "darwin":
		if _, err := exec.LookPath("launchctl"); err != nil {
			return res, fmt.Errorf("launchctl not found: %w", err)
		}
		plistPath := launchdPlistPath()
		res.Path = plistPath
		if err := os.MkdirAll(filepath.Dir(plistPath), 0o755); err != nil {
			return res, err
		}
		// Pass --log-file so kb daemon owns and rotates daemon.log cleanly.
		plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>%s</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>daemon</string>
    <string>--log-file</string>
    <string>%s</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>SoftResourceLimits</key>
  <dict>
    <key>NumberOfFiles</key>
    <integer>65536</integer>
  </dict>
</dict>
</plist>
`, launchdLabel, xmlEscape(exe), xmlEscape(logFile))

		if err := os.WriteFile(plistPath, []byte(plist), 0o644); err != nil {
			return res, err
		}
		uid := strconv.Itoa(os.Getuid())
		_ = exec.Command("launchctl", "bootout", "gui/"+uid+"/"+launchdLabel).Run()
		if out, err := exec.Command("launchctl", "bootstrap", "gui/"+uid, plistPath).CombinedOutput(); err != nil {
			// Fallback to legacy load if gui domain unavailable (e.g. SSH session).
			_ = exec.Command("launchctl", "unload", plistPath).Run()
			if out2, err2 := exec.Command("launchctl", "load", "-w", plistPath).CombinedOutput(); err2 != nil {
				if rollback {
					_ = os.Remove(plistPath)
				}
				return res, fmt.Errorf("launchctl failed: %s / %s", strings.TrimSpace(string(out)), strings.TrimSpace(string(out2)))
			}
		}
		return res, nil

	case "linux":
		if _, err := exec.LookPath("systemctl"); err != nil {
			return res, fmt.Errorf("systemctl not found (systemd --user unavailable): %w", err)
		}
		// Fails fast without a user session bus (containers, some SSH/sudo sessions).
		if out, err := exec.Command("systemctl", "--user", "show-environment").CombinedOutput(); err != nil {
			return res, fmt.Errorf("systemd --user unavailable: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		unitPath := systemdUnitPath()
		res.Path = unitPath
		if err := os.MkdirAll(filepath.Dir(unitPath), 0o755); err != nil {
			return res, err
		}
		// Pass --log-file so clanker-drive daemon owns and rotates daemon.log cleanly.
		unit := fmt.Sprintf(`[Unit]
Description=clanker-drive live sync daemon
After=network-online.target

[Service]
ExecStart=%s daemon --log-file %s
Restart=on-failure
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=default.target
`, quoteSystemdArg(exe), quoteSystemdArg(logFile))

		if err := os.WriteFile(unitPath, []byte(unit), 0o644); err != nil {
			return res, err
		}
		if out, err := exec.Command("systemctl", "--user", "daemon-reload").CombinedOutput(); err != nil {
			if rollback {
				_ = os.Remove(unitPath)
			}
			return res, fmt.Errorf("systemctl daemon-reload: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		if out, err := exec.Command("systemctl", "--user", "enable", "--now", systemdUnit).CombinedOutput(); err != nil {
			if rollback {
				_ = exec.Command("systemctl", "--user", "disable", systemdUnit).Run()
				_ = os.Remove(unitPath)
				_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
			}
			return res, fmt.Errorf("systemctl enable --now: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		return res, nil

	case "windows":
		res.Path = windowsTaskName
		if strings.Contains(logFile, `"`) {
			return res, fmt.Errorf("log path must not contain double quotes on Windows: %q", logFile)
		}
		userID := ""
		if u, uErr := user.Current(); uErr == nil {
			if u.Uid != "" {
				userID = u.Uid
			} else {
				userID = u.Username
			}
		}
		if userID == "" {
			userID = os.Getenv("USERNAME")
		}
		if err := validateServicePath("user", userID); err != nil {
			return res, fmt.Errorf("resolve current Windows user: %w", err)
		}
		// Register via Task Scheduler XML so Windows does not kill the daemon after 72h
		// or on battery power, runs with LeastPrivilege for the current user without
		// admin elevation, restarts on failure (max unsignedByte = 255), and avoids /TR limits.
		taskXML := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>%s</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>%s</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>255</Count>
    </RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>%s</Command>
      <Arguments>daemon --log-file &quot;%s&quot;</Arguments>
    </Exec>
  </Actions>
</Task>
`, xmlEscape(userID), xmlEscape(userID), xmlEscape(exe), xmlEscape(logFile))

		tmpXML, err := os.CreateTemp(cfg.StateDir, ".task-*.xml")
		if err != nil {
			return res, err
		}
		xmlPath := tmpXML.Name()
		defer os.Remove(xmlPath)
		if _, err := tmpXML.WriteString(taskXML); err != nil {
			_ = tmpXML.Close()
			return res, err
		}
		if err := tmpXML.Close(); err != nil {
			return res, err
		}
		if out, err := exec.Command("schtasks", "/Create", "/F", "/TN", windowsTaskName, "/XML", xmlPath).CombinedOutput(); err != nil {
			return res, fmt.Errorf("schtasks /Create failed: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		if out, err := exec.Command("schtasks", "/Run", "/TN", windowsTaskName).CombinedOutput(); err != nil {
			if rollback {
				_ = exec.Command("schtasks", "/Delete", "/F", "/TN", windowsTaskName).Run()
			}
			return res, fmt.Errorf("schtasks /Run failed: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		return res, nil

	default:
		return res, fmt.Errorf("daemon install is supported on macOS, Linux, and Windows (got %s)", runtime.GOOS)
	}
}

func UninstallService() error {
	switch runtime.GOOS {
	case "darwin":
		plistPath := launchdPlistPath()
		uid := strconv.Itoa(os.Getuid())
		_ = exec.Command("launchctl", "bootout", "gui/"+uid+"/"+launchdLabel).Run()
		_ = exec.Command("launchctl", "unload", plistPath).Run()
		if err := os.Remove(plistPath); err != nil && !os.IsNotExist(err) {
			return err
		}
		fmt.Printf("Removed launchd agent (%s)\n", plistPath)
		return nil

	case "linux":
		unitPath := systemdUnitPath()
		_ = exec.Command("systemctl", "--user", "disable", "--now", systemdUnit).Run()
		if err := os.Remove(unitPath); err != nil && !os.IsNotExist(err) {
			return err
		}
		_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
		fmt.Printf("Removed systemd user service (%s)\n", unitPath)
		return nil

	case "windows":
		_ = exec.Command("schtasks", "/End", "/TN", windowsTaskName).Run()
		if out, err := exec.Command("schtasks", "/Delete", "/F", "/TN", windowsTaskName).CombinedOutput(); err != nil {
			return fmt.Errorf("schtasks /Delete failed: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		fmt.Printf("Removed Windows scheduled task (%s)\n", windowsTaskName)
		return nil

	default:
		return fmt.Errorf("daemon uninstall is supported on macOS, Linux, and Windows (got %s)", runtime.GOOS)
	}
}

func waitDaemonExit(stateDir string, timeout time.Duration) {
	if stateDir == "" {
		return
	}
	st, ok := ReadStatus(stateDir)
	if !ok || st.PID <= 0 {
		return
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if !IsPIDAlive(st.PID) {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func StopIfInstalled(stateDir string) error {
	if !ServiceInstalled() {
		return nil
	}
	switch runtime.GOOS {
	case "windows":
		err := exec.Command("schtasks", "/End", "/TN", windowsTaskName).Run()
		waitDaemonExit(stateDir, 5*time.Second)
		return err
	default:
		return nil
	}
}

// StopService stops the installed background service, if any, and reports whether it was
// stopped. Unlike StopIfInstalled it also stops launchd/systemd services, so a caller can
// change the config or move the synced folder without the daemon racing it. Callers must
// bring it back with StartService.
func StopService(stateDir string) (bool, error) {
	if !ServiceInstalled() {
		return false, nil
	}
	var err error
	switch runtime.GOOS {
	case "darwin":
		uid := strconv.Itoa(os.Getuid())
		err = exec.Command("launchctl", "bootout", "gui/"+uid+"/"+launchdLabel).Run()
	case "linux":
		err = exec.Command("systemctl", "--user", "stop", systemdUnit).Run()
	case "windows":
		err = exec.Command("schtasks", "/End", "/TN", windowsTaskName).Run()
	default:
		return false, nil
	}
	if err != nil {
		return false, err
	}
	waitDaemonExit(stateDir, 10*time.Second)
	return true, nil
}

// StartService starts the installed background service again after StopService.
func StartService(stateDir string) error {
	if !ServiceInstalled() {
		return nil
	}
	switch runtime.GOOS {
	case "darwin":
		uid := strconv.Itoa(os.Getuid())
		if err := exec.Command("launchctl", "bootstrap", "gui/"+uid, launchdPlistPath()).Run(); err != nil {
			// Already loaded: fall back to a restart.
			return exec.Command("launchctl", "kickstart", "-k", "gui/"+uid+"/"+launchdLabel).Run()
		}
		return nil
	case "linux":
		return exec.Command("systemctl", "--user", "start", systemdUnit).Run()
	case "windows":
		return exec.Command("schtasks", "/Run", "/TN", windowsTaskName).Run()
	default:
		return nil
	}
}

func RestartIfInstalled(stateDir string) error {
	if !ServiceInstalled() {
		return nil
	}
	switch runtime.GOOS {
	case "darwin":
		uid := strconv.Itoa(os.Getuid())
		return exec.Command("launchctl", "kickstart", "-k", "gui/"+uid+"/"+launchdLabel).Run()
	case "linux":
		return exec.Command("systemctl", "--user", "restart", systemdUnit).Run()
	case "windows":
		_ = exec.Command("schtasks", "/End", "/TN", windowsTaskName).Run()
		waitDaemonExit(stateDir, 5*time.Second)
		return exec.Command("schtasks", "/Run", "/TN", windowsTaskName).Run()
	default:
		return nil
	}
}

func xmlEscape(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;")
	return r.Replace(s)
}

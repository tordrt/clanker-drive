package config

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

type Config struct {
	URL      string `json:"url"`
	Token    string `json:"token"`
	Dir      string `json:"dir"`
	Device   string `json:"device,omitempty"`
	StateDir string `json:"-"`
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

func SkillPath() string {
	if d := os.Getenv("CLANKER_DRIVE_SKILL_DIR"); d != "" {
		return filepath.Join(ExpandHome(d), "SKILL.md")
	}
	return filepath.Join(homeDir(), ".agents", "skills", "clanker-drive", "SKILL.md")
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

	if v := os.Getenv("CLANKER_DRIVE_URL"); v != "" {
		cfg.URL = v
	}
	if v := os.Getenv("CLANKER_DRIVE_TOKEN"); v != "" {
		cfg.Token = v
	}
	if v := os.Getenv("CLANKER_DRIVE_DIR"); v != "" {
		cfg.Dir = v
	}
	if v := os.Getenv("CLANKER_DRIVE_DEVICE"); v != "" {
		cfg.Device = v
	}

	cfg.URL = strings.TrimRight(strings.TrimSpace(cfg.URL), "/")
	cfg.Token = strings.TrimSpace(cfg.Token)
	if cfg.Dir == "" {
		cfg.Dir = DefaultSyncDir()
	}
	cfg.Dir = ExpandHome(cfg.Dir)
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
	out := Config{
		URL:    strings.TrimRight(strings.TrimSpace(cfg.URL), "/"),
		Token:  strings.TrimSpace(cfg.Token),
		Dir:    cfg.Dir,
		Device: cfg.Device,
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

package main

import (
	"fmt"
	"os"
	"strings"

	"clanker-drive/internal/config"
)

// resolveWhere picks the mount `where` reports: an explicit --drive, else the home drive,
// else the usual cwd / default-drive resolution.
func resolveWhere(cfg config.Config, selector, cwd string) (config.DriveMount, error) {
	if strings.TrimSpace(selector) == "" && strings.TrimSpace(os.Getenv("CLANKER_DRIVE_DRIVE")) == "" {
		if m, ok := cfg.HomeMount(); ok {
			return m, nil
		}
	}
	return cfg.ResolveMount(selector, cwd)
}

func cmdWhere(cfg config.Config, selector string, args []string, globalJSON bool) {
	_, _, subJSON := splitArgs(args, nil, nil, false)
	jsonOut := globalJSON || subJSON
	cwd, _ := os.Getwd()
	m, err := resolveWhere(cfg, selector, cwd)
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(map[string]any{
			"dir":       m.Dir,
			"drive_id":  m.ID,
			"slug":      m.Slug,
			"name":      m.Name,
			"is_shared": m.IsShared,
			"home":      cfg.HomeDrive != "" && m.ID == cfg.HomeDrive,
		})
		return
	}
	fmt.Println(m.Dir)
}

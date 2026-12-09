package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"

	"clanker-drive/internal/client"
	"clanker-drive/internal/config"
	"clanker-drive/internal/daemon"
	kbsync "clanker-drive/internal/sync"
	"golang.org/x/text/unicode/norm"
)

func conflictsUsage() {
	fmt.Fprint(os.Stderr, `usage:
  clanker-drive conflicts [ls|list] [prefix] [--local | --remote | --all] [--json]
  clanker-drive conflicts diff <path> [--local | --remote] [--canonical PATH] [--context N] [--json]
  clanker-drive conflicts resolve <conflict-path> --keep canonical|conflict|delete [--canonical PATH] [--local | --remote] [--force] [--dry-run] [--sync] [--json]

Modes:
  Default auto-detects local sync dir if present, otherwise queries the remote server.
  --local   Inspect or resolve in the local sync directory (offline-capable)
  --remote  Inspect or resolve directly on the remote server (works without local sync dir)
  --all     (list only) Merge local and remote conflict views
`)
}

func localDirExists(dir string) bool {
	if dir == "" {
		return false
	}
	info, err := os.Stat(dir)
	return err == nil && info.IsDir()
}

func resolveConflictSource(cfg config.Config, localFlag, remoteFlag, allFlag bool) (string, error) {
	count := 0
	if localFlag {
		count++
	}
	if remoteFlag {
		count++
	}
	if allFlag {
		count++
	}
	if count > 1 {
		return "", errors.New("specify at most one of --local, --remote, or --all")
	}
	if localFlag {
		if !localDirExists(cfg.Dir) {
			return "", fmt.Errorf("local sync directory %s does not exist", cfg.Dir)
		}
		return "local", nil
	}
	if remoteFlag {
		return "remote", nil
	}
	if allFlag {
		return "all", nil
	}
	if localDirExists(cfg.Dir) {
		return "local", nil
	}
	return "remote", nil
}

func cmdConflicts(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	if len(args) > 0 && (args[0] == "-h" || args[0] == "--help" || args[0] == "help") {
		conflictsUsage()
		return
	}

	sub := "list"
	subArgs := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		switch args[0] {
		case "ls", "list":
			sub = "list"
			subArgs = args[1:]
		case "diff", "show":
			sub = "diff"
			subArgs = args[1:]
		case "resolve":
			sub = "resolve"
			subArgs = args[1:]
		}
	}

	switch sub {
	case "list":
		cmdConflictsList(ctx, cfg, subArgs, globalJSON)
	case "diff":
		cmdConflictsDiff(ctx, cfg, subArgs, globalJSON)
	case "resolve":
		cmdConflictsResolve(ctx, cfg, subArgs, globalJSON)
	default:
		conflictsUsage()
		os.Exit(2)
	}
}

func cmdConflictsList(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(
		args,
		nil,
		map[string]bool{"local": true, "remote": true, "all": true},
		false,
	)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("conflicts list", flag.ExitOnError)
	localFlag := fs.Bool("local", false, "Scan local sync directory only")
	remoteFlag := fs.Bool("remote", false, "Query remote server only")
	allFlag := fs.Bool("all", false, "Merge local and remote conflict lists")
	_ = fs.Parse(flagArgs)

	prefix := ""
	if len(posArgs) > 0 {
		prefix = posArgs[0]
	}

	source, err := resolveConflictSource(cfg, *localFlag, *remoteFlag, *allFlag)
	if err != nil {
		die(err)
	}

	var entries []kbsync.ConflictEntry
	var api *client.Client

	switch source {
	case "local":
		eng, err := kbsync.NewEngine(nil, cfg.Dir, cfg.StateDir, cfg.Device)
		if err != nil {
			die(err)
		}
		entries, err = eng.InspectLocalConflicts(prefix)
		if err != nil {
			die(err)
		}
	case "remote":
		api = requireAuth(cfg)
		entries, err = kbsync.InspectRemoteConflicts(ctx, api, prefix)
		if err != nil {
			die(err)
		}
		maybeHintUpgrade(api)
	case "all":
		var localEntries []kbsync.ConflictEntry
		if localDirExists(cfg.Dir) {
			eng, err := kbsync.NewEngine(nil, cfg.Dir, cfg.StateDir, cfg.Device)
			if err != nil {
				die(err)
			}
			localEntries, err = eng.InspectLocalConflicts(prefix)
			if err != nil {
				die(err)
			}
		}
		api = requireAuth(cfg)
		remoteEntries, err := kbsync.InspectRemoteConflicts(ctx, api, prefix)
		if err != nil {
			die(err)
		}
		entries = kbsync.MergeConflictEntries(localEntries, remoteEntries)
		maybeHintUpgrade(api)
	}

	if entries == nil {
		entries = []kbsync.ConflictEntry{}
	}

	if jsonOut {
		printJSON(map[string]any{
			"source":    source,
			"count":     len(entries),
			"conflicts": entries,
		})
		return
	}

	if len(entries) == 0 {
		fmt.Printf("No active conflicts (%s).\n", source)
		return
	}

	fmt.Printf("Active conflicts (%d, source: %s):\n", len(entries), source)
	for _, e := range entries {
		canonStatus := e.CanonicalPath
		if canonStatus == "" {
			canonStatus = "(unknown canonical)"
		} else if !e.CanonicalExists {
			canonStatus += " [missing]"
		} else if e.CanonicalConfidence == kbsync.ConfidenceUncertain {
			canonStatus += " [uncertain]"
		}

		kind := "text"
		if e.IsBinary {
			kind = "binary"
		}
		var tags []string
		if source == "all" {
			tags = append(tags, e.Location)
		}
		tags = append(tags, kind)
		if e.Identical {
			tags = append(tags, "identical")
		}
		if e.Device != "" {
			tags = append(tags, "device:"+e.Device)
		}
		if e.Timestamp != "" {
			tags = append(tags, e.Timestamp)
		}

		fmt.Printf("  %s\n", e.ConflictPath)
		fmt.Printf("    canonical: %s | size: %s | %s\n",
			canonStatus, humanBytes(e.Conflict.Size), strings.Join(tags, ", "))
	}
	fmt.Println("\nInspect with: clanker-drive conflicts diff <path>")
	fmt.Println("Resolve with: clanker-drive conflicts resolve <conflict-path> --keep canonical|conflict|delete")
}

func shortHash(h string) string {
	if len(h) > 12 {
		return h[:12]
	}
	return h
}

func resolveDiffTarget(entries []kbsync.ConflictEntry, target string, hasCanonicalOverride bool) (string, error) {
	normTarget := norm.NFC.String(strings.TrimPrefix(strings.ReplaceAll(target, "\\", "/"), "./"))
	if kbsync.IsConflictPath(normTarget) {
		return normTarget, nil
	}
	var matches []string
	for _, e := range entries {
		if e.ConflictPath == normTarget || e.CanonicalPath == normTarget {
			matches = append(matches, e.ConflictPath)
		}
	}
	if len(matches) == 1 {
		return matches[0], nil
	}
	if len(matches) > 1 {
		return "", fmt.Errorf("multiple conflicts match %q; specify one of:\n  %s", normTarget, strings.Join(matches, "\n  "))
	}
	if hasCanonicalOverride {
		return normTarget, nil
	}
	return "", fmt.Errorf("no active conflicts found for %q", normTarget)
}

func cmdConflictsDiff(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(
		args,
		map[string]bool{"canonical": true, "context": true, "U": true},
		map[string]bool{"local": true, "remote": true},
		false,
	)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("conflicts diff", flag.ExitOnError)
	localFlag := fs.Bool("local", false, "Diff files in local sync directory")
	remoteFlag := fs.Bool("remote", false, "Diff files directly on remote server")
	canonicalFlag := fs.String("canonical", "", "Explicit canonical path override")
	contextFlag := fs.Int("context", 3, "Number of unified diff context lines")
	contextShort := fs.Int("U", -1, "Number of unified diff context lines")
	_ = fs.Parse(flagArgs)

	ctxLines := *contextFlag
	if *contextShort >= 0 {
		ctxLines = *contextShort
	}

	var target string
	if len(posArgs) > 0 {
		target = posArgs[0]
	} else if fs.NArg() > 0 {
		target = fs.Arg(0)
	}
	if target == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive conflicts diff <conflict-or-canonical-path> [--local | --remote] [--canonical PATH] [--context N]")
		os.Exit(2)
	}

	source, err := resolveConflictSource(cfg, *localFlag, *remoteFlag, false)
	if err != nil {
		die(err)
	}

	var res kbsync.ConflictDiffResult
	switch source {
	case "local":
		eng, err := kbsync.NewEngine(nil, cfg.Dir, cfg.StateDir, cfg.Device)
		if err != nil {
			die(err)
		}
		if !kbsync.IsConflictPath(target) {
			entries, listErr := eng.InspectLocalConflicts("")
			if listErr != nil {
				die(listErr)
			}
			resolved, rErr := resolveDiffTarget(entries, target, *canonicalFlag != "")
			if rErr != nil {
				die(rErr)
			}
			target = resolved
		}
		res, err = eng.DiffLocalConflict(target, *canonicalFlag, ctxLines)
		if err != nil {
			die(err)
		}
	case "remote":
		api := requireAuth(cfg)
		if !kbsync.IsConflictPath(target) {
			entries, listErr := kbsync.InspectRemoteConflicts(ctx, api, "")
			if listErr != nil {
				die(listErr)
			}
			resolved, rErr := resolveDiffTarget(entries, target, *canonicalFlag != "")
			if rErr != nil {
				die(rErr)
			}
			target = resolved
		}
		res, err = kbsync.DiffRemoteConflict(ctx, api, target, *canonicalFlag, ctxLines)
		if err != nil {
			die(err)
		}
		maybeHintUpgrade(api)
	}

	if jsonOut {
		printJSON(res)
		return
	}

	e := res.Entry
	fmt.Printf("Conflict:  %s (%s, sha256:%s", e.ConflictPath, humanBytes(e.Conflict.Size), shortHash(e.Conflict.Hash))
	if e.Device != "" {
		fmt.Printf(", device:%s", e.Device)
	}
	if e.Timestamp != "" {
		fmt.Printf(", %s", e.Timestamp)
	}
	fmt.Println(")")

	if e.CanonicalExists {
		fmt.Printf("Canonical: %s (%s, sha256:%s", e.CanonicalPath, humanBytes(e.Canonical.Size), shortHash(e.Canonical.Hash))
		if e.Canonical.UpdatedAt != "" {
			fmt.Printf(", %s", e.Canonical.UpdatedAt)
		}
		fmt.Println(")")
	} else {
		fmt.Printf("Canonical: %s (missing)\n", e.CanonicalPath)
	}

	if res.Identical {
		fmt.Println("Result:    identical (no differences)")
		return
	}
	if res.IsBinary || res.TooLarge {
		if e.Conflict.ContentType != "" {
			fmt.Printf("Type:      conflict=%s", e.Conflict.ContentType)
			if e.CanonicalExists && e.Canonical.ContentType != "" {
				fmt.Printf(" | canonical=%s", e.Canonical.ContentType)
			}
			fmt.Println()
		}
		if res.Note != "" {
			fmt.Printf("Note:      %s\n", res.Note)
		}
		return
	}
	if res.Note != "" {
		fmt.Printf("Note:      %s\n", res.Note)
	}
	if res.Diff != "" {
		fmt.Println()
		fmt.Print(res.Diff)
	}
}

func cmdConflictsResolve(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(
		args,
		map[string]bool{"keep": true, "canonical": true},
		map[string]bool{"local": true, "remote": true, "force": true, "dry-run": true, "sync": true},
		false,
	)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("conflicts resolve", flag.ExitOnError)
	keepFlag := fs.String("keep", "", "Resolution strategy: canonical | conflict | delete")
	canonicalFlag := fs.String("canonical", "", "Explicit canonical path override")
	localFlag := fs.Bool("local", false, "Resolve in local sync directory")
	remoteFlag := fs.Bool("remote", false, "Resolve directly on remote server")
	forceFlag := fs.Bool("force", false, "Bypass missing-canonical or optimistic-lock checks")
	dryRunFlag := fs.Bool("dry-run", false, "Show what would happen without making changes")
	syncFlag := fs.Bool("sync", false, "Run a one-shot sync immediately after local resolution")
	_ = fs.Parse(flagArgs)

	var conflictPath string
	if len(posArgs) > 0 {
		conflictPath = posArgs[0]
	} else if fs.NArg() > 0 {
		conflictPath = fs.Arg(0)
	}
	if conflictPath == "" || *keepFlag == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive conflicts resolve <conflict-path> --keep canonical|conflict|delete [--canonical PATH] [--local | --remote] [--force] [--dry-run] [--sync]")
		os.Exit(2)
	}

	strategy, err := kbsync.ParseResolveStrategy(*keepFlag)
	if err != nil {
		die(err)
	}

	source, err := resolveConflictSource(cfg, *localFlag, *remoteFlag, false)
	if err != nil {
		die(err)
	}

	opts := kbsync.ResolveOptions{
		Strategy:      strategy,
		CanonicalPath: *canonicalFlag,
		Force:         *forceFlag,
		DryRun:        *dryRunFlag,
	}

	var res kbsync.ResolveResult
	switch source {
	case "local":
		eng, err := kbsync.NewEngine(nil, cfg.Dir, cfg.StateDir, cfg.Device)
		if err != nil {
			die(err)
		}
		eng.AfterLock = legacySwitchGuard(cfg)
		res, err = eng.ResolveLocalConflictLocked(conflictPath, opts)
		if err != nil {
			die(err)
		}
		if *syncFlag && !*dryRunFlag {
			m, api := requireDrive(cfg, "")
			syncEng, err := kbsync.NewEngine(api, cfg.Dir, cfg.StateDir, cfg.Device)
			if err != nil {
				die(err)
			}
			syncEng.ReadOnly = m.IsReadOnly()
			syncEng.AfterLock = legacySwitchGuard(cfg)
			if _, err := syncEng.SyncAllLocked(ctx); err != nil {
				die(err)
			}
		}
	case "remote":
		_, api := requireWritableDrive(cfg, "")
		res, err = kbsync.ResolveRemoteConflict(ctx, api, conflictPath, opts)
		if err != nil {
			die(err)
		}
		maybeHintUpgrade(api)
	}

	if jsonOut {
		printJSON(res)
		return
	}

	if res.DryRun {
		fmt.Printf("[dry-run] (%s) would %s\n", res.Mode, res.Action)
		return
	}
	fmt.Printf("Resolved (%s): %s\n", res.Mode, res.Action)
	if res.Mode == "local" && !*syncFlag {
		st, ok := daemon.ReadStatus(cfg.StateDir)
		running := ok && st.State != "stopped" && daemon.IsPIDAlive(st.PID)
		if !running {
			fmt.Fprintln(os.Stderr, "note: daemon is not running; run 'clanker-drive sync' to push this resolution")
		}
	}
}

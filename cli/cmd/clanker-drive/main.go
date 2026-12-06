package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"clanker-drive/internal/client"
	"clanker-drive/internal/config"
	"clanker-drive/internal/daemon"
	kbsync "clanker-drive/internal/sync"
)

// Overridden at build time via -ldflags "-X main.version=<N>"
var version = "0"

func localVersionInt() int64 {
	n, err := strconv.ParseInt(version, 10, 64)
	if err != nil {
		return 0
	}
	return n
}

func usage() {
	fmt.Fprint(os.Stderr, `clanker-drive — live-synced Markdown drive for AI agents

Sync & daemon:
  clanker-drive init [--url URL] [--token TOKEN] [--dir ~/clanker-drive] [--device NAME]
  clanker-drive sync                                 One-shot two-way sync of ~/clanker-drive
  clanker-drive daemon                               Run foreground live sync daemon
  clanker-drive daemon install|uninstall|status|logs Manage background daemon service
  clanker-drive status                               Daemon state, conflicts, skipped files, server health

Files (stateless CLI — works without daemon):
  clanker-drive ls [prefix]                          List live files
  clanker-drive read <path>                          Print file content
  clanker-drive write <path> [--file F] [--force]    Write from stdin or file
  clanker-drive patch <path> --old A --new B         Targeted string replace
  clanker-drive rm <path> [--force]                  Delete file (recoverable via history)
  clanker-drive mv <from> <to>                       Rename / move file
  clanker-drive search <query> [--prefix P] [--limit N]
  clanker-drive history <path> [--seq N]             List versions or read snapshot at seq
  clanker-drive restore <path> --seq N               Restore a historical version (or undelete)

Meta:
  clanker-drive upgrade [--force]                    Download latest clanker-drive binary + SKILL.md
  clanker-drive version                              Show version

Add --json to any command for JSON output.
`)
}

// splitArgs separates recognized flags (including --json) from positional arguments.
// It supports both -flag and --flag, --flag=value, respects -- as end-of-flags, and
// treats unrecognized hyphen-prefixed tokens (e.g. `kb search "- [ ]"`) as positional
// when allowUnknownHyphenPos is true.
func splitArgs(args []string, valueFlags map[string]bool, boolFlags map[string]bool, allowUnknownHyphenPos bool) (flagArgs []string, posArgs []string, jsonOut bool) {
	afterDashDash := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if afterDashDash {
			posArgs = append(posArgs, a)
			continue
		}
		if a == "--" {
			afterDashDash = true
			continue
		}
		if a == "--json" || a == "-json" {
			jsonOut = true
			continue
		}
		if strings.HasPrefix(a, "-") && a != "-" {
			name := strings.TrimLeft(a, "-")
			eqIdx := strings.IndexByte(name, '=')
			if eqIdx >= 0 {
				key := name[:eqIdx]
				if valueFlags[key] || boolFlags[key] {
					flagArgs = append(flagArgs, a)
					continue
				}
			} else {
				if valueFlags[name] {
					flagArgs = append(flagArgs, a)
					if i+1 < len(args) {
						i++
						flagArgs = append(flagArgs, args[i])
					}
					continue
				}
				if boolFlags[name] {
					flagArgs = append(flagArgs, a)
					continue
				}
			}
			if allowUnknownHyphenPos {
				posArgs = append(posArgs, a)
			} else {
				flagArgs = append(flagArgs, a)
			}
			continue
		}
		posArgs = append(posArgs, a)
	}
	return flagArgs, posArgs, jsonOut
}

func isValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func hasControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func printJSON(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}

func die(err error) {
	var apiErr *client.APIError
	if errors.As(err, &apiErr) && apiErr.Status == 409 {
		fmt.Fprintf(os.Stderr, "conflict: %s\n", apiErr.Message)
		os.Exit(3)
	}
	fmt.Fprintf(os.Stderr, "error: %v\n", err)
	os.Exit(1)
}

func requireAuth(cfg config.Config) *client.Client {
	if cfg.URL == "" || cfg.Token == "" {
		fmt.Fprintln(os.Stderr, "error: CLANKER_DRIVE_URL and CLANKER_DRIVE_TOKEN not configured (run 'clanker-drive init' or set env vars)")
		os.Exit(1)
	}
	return client.New(cfg.URL, cfg.Token)
}

func maybeHintUpgrade(api *client.Client) {
	if os.Getenv("CLANKER_DRIVE_NO_UPGRADE_HINT") == "1" {
		return
	}
	loc := localVersionInt()
	srv := api.ServerVersion()
	if loc > 0 && srv > loc {
		fmt.Fprintf(os.Stderr, "note: clanker-drive v%d is available (running v%d); run 'clanker-drive upgrade'\n", srv, loc)
	}
}

func main() {
	// Clean up any leftover Windows self-upgrade .old binary from a previous run.
	if runtime.GOOS == "windows" {
		if exe, err := os.Executable(); err == nil {
			_ = os.Remove(exe + ".old")
		}
	}

	// Strip leading --json before the subcommand; subcommands parse trailing --json safely.
	rawArgs := os.Args[1:]
	globalJSON := false
	for len(rawArgs) > 0 && (rawArgs[0] == "--json" || rawArgs[0] == "-json") {
		globalJSON = true
		rawArgs = rawArgs[1:]
	}
	if len(rawArgs) == 0 || rawArgs[0] == "-h" || rawArgs[0] == "--help" || rawArgs[0] == "help" {
		usage()
		if len(rawArgs) == 0 {
			os.Exit(2)
		}
		return
	}

	cmd := rawArgs[0]
	rest := rawArgs[1:]

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if cmd == "version" {
		_, _, subJSON := splitArgs(rest, nil, nil, false)
		jsonOut := globalJSON || subJSON
		if jsonOut {
			printJSON(map[string]any{
				"version": version,
				"os":      runtime.GOOS,
				"arch":    runtime.GOARCH,
			})
		} else {
			fmt.Printf("clanker-drive v%s (%s/%s)\n", version, runtime.GOOS, runtime.GOARCH)
		}
		return
	}

	cfg, err := config.Load()
	if err != nil {
		die(err)
	}

	switch cmd {
	case "init":
		cmdInit(cfg, rest, globalJSON)
	case "sync":
		_, _, subJSON := splitArgs(rest, nil, nil, false)
		api := requireAuth(cfg)
		cmdSync(ctx, cfg, api, globalJSON || subJSON)
		maybeHintUpgrade(api)
	case "daemon":
		cmdDaemon(ctx, cfg, rest, globalJSON)
	case "status":
		_, _, subJSON := splitArgs(rest, nil, nil, false)
		cmdStatus(ctx, cfg, globalJSON || subJSON)
	case "ls", "tree":
		api := requireAuth(cfg)
		cmdLS(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "read", "cat":
		api := requireAuth(cfg)
		cmdRead(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "write", "put":
		api := requireAuth(cfg)
		cmdWrite(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "patch":
		api := requireAuth(cfg)
		cmdPatch(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "rm", "delete":
		api := requireAuth(cfg)
		cmdRM(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "mv", "move":
		api := requireAuth(cfg)
		cmdMV(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "search":
		api := requireAuth(cfg)
		cmdSearch(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "history":
		api := requireAuth(cfg)
		cmdHistory(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "restore":
		api := requireAuth(cfg)
		cmdRestore(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "upgrade":
		api := requireAuth(cfg)
		cmdUpgrade(ctx, cfg, api, rest, globalJSON)
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n\n", cmd)
		usage()
		os.Exit(2)
	}
}

func cmdInit(cfg config.Config, args []string, globalJSON bool) {
	flagArgs, _, subJSON := splitArgs(args, map[string]bool{"url": true, "token": true, "dir": true, "device": true}, nil, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("init", flag.ExitOnError)
	urlFlag := fs.String("url", cfg.URL, "clanker-drive Worker URL")
	tokenFlag := fs.String("token", cfg.Token, "Bearer token (or set CLANKER_DRIVE_TOKEN)")
	dirFlag := fs.String("dir", cfg.Dir, "Local sync directory")
	deviceFlag := fs.String("device", cfg.Device, "Device name for conflict files")
	_ = fs.Parse(flagArgs)

	if *urlFlag == "" || *tokenFlag == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive init --url https://... --token <token> [--dir ~/clanker-drive] [--device name]")
		os.Exit(2)
	}
	if hasControlChars(*urlFlag) || hasControlChars(*tokenFlag) || hasControlChars(*dirFlag) {
		die(errors.New("url, token, and dir must not contain control characters"))
	}
	if err := client.ValidateBaseURL(*urlFlag); err != nil {
		die(err)
	}
	next := config.Config{
		URL:    strings.TrimRight(*urlFlag, "/"),
		Token:  *tokenFlag,
		Dir:    config.ExpandHome(*dirFlag),
		Device: config.SanitizeDevice(*deviceFlag),
	}
	if err := config.Save(next); err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(map[string]any{
			"config_path": config.ConfigPath(),
			"url":         next.URL,
			"dir":         next.Dir,
			"device":      next.Device,
		})
	} else {
		fmt.Printf("Saved config to %s\n  url:    %s\n  dir:    %s\n  device: %s\n",
			config.ConfigPath(), next.URL, next.Dir, next.Device)
	}
}

func cmdSync(ctx context.Context, cfg config.Config, api *client.Client, jsonOut bool) {
	engine, err := kbsync.NewEngine(api, cfg.Dir, cfg.StateDir, cfg.Device)
	if err != nil {
		die(err)
	}
	sum, err := engine.SyncAllLocked(ctx)
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(sum)
		return
	}
	fmt.Printf("Synced %s (seq %d): pulled %d, pushed %d, deleted %d",
		cfg.Dir, sum.LastSeq, sum.Pulled, sum.Pushed, sum.Deleted)
	if len(sum.Conflicts) > 0 {
		fmt.Printf(", conflicts %d", len(sum.Conflicts))
	}
	fmt.Println()
	for _, c := range sum.Conflicts {
		fmt.Fprintf(os.Stderr, "conflict created: %s\n", c)
	}
	for p, reason := range sum.Skipped {
		fmt.Fprintf(os.Stderr, "skipped %s: %s\n", p, reason)
	}
}

func cmdDaemon(ctx context.Context, cfg config.Config, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(args, map[string]bool{"log-file": true}, nil, false)
	jsonOut := globalJSON || subJSON
	if len(posArgs) == 0 {
		fs := flag.NewFlagSet("daemon", flag.ExitOnError)
		logFile := fs.String("log-file", "", "Optional log file path")
		_ = fs.Parse(flagArgs)
		if err := daemon.Run(ctx, cfg, daemon.Options{LogFile: *logFile}); err != nil {
			die(err)
		}
		return
	}
	switch posArgs[0] {
	case "install":
		if cfg.URL == "" || cfg.Token == "" {
			fmt.Fprintln(os.Stderr, "error: configure CLANKER_DRIVE_URL and CLANKER_DRIVE_TOKEN first (run 'clanker-drive init')")
			os.Exit(1)
		}
		if err := daemon.InstallService(cfg); err != nil {
			die(err)
		}
	case "uninstall":
		if err := daemon.UninstallService(); err != nil {
			die(err)
		}
	case "status":
		st, ok := daemon.ReadStatus(cfg.StateDir)
		running := ok && st.State != "stopped" && daemon.IsPIDAlive(st.PID)
		if jsonOut {
			printJSON(map[string]any{
				"installed": daemon.ServiceInstalled(),
				"running":   running,
				"status":    st,
			})
			return
		}
		fmt.Printf("Service installed: %v\n", daemon.ServiceInstalled())
		if !ok {
			fmt.Println("Daemon status:     never started")
			return
		}
		stateStr := st.State
		if !running && stateStr != "stopped" {
			stateStr = "not running (stale pid)"
		}
		fmt.Printf("Daemon status:     %s (pid %d)\n", stateStr, st.PID)
		fmt.Printf("Sync dir:          %s (seq %d)\n", st.Dir, st.LastSeq)
		if st.LastSyncAt != "" {
			fmt.Printf("Last sync:         %s\n", st.LastSyncAt)
		}
		if st.LastError != "" {
			fmt.Printf("Last error:        %s\n", st.LastError)
		}
		if len(st.Conflicts) > 0 {
			fmt.Printf("Conflicts (%d):\n", len(st.Conflicts))
			for _, c := range st.Conflicts {
				fmt.Printf("  - %s\n", c)
			}
		}
		if len(st.SkippedFiles) > 0 {
			fmt.Printf("Skipped (%d):\n", len(st.SkippedFiles))
			for p, r := range st.SkippedFiles {
				fmt.Printf("  - %s (%s)\n", p, r)
			}
		}
	case "logs":
		logPath := daemon.LogPath(cfg.StateDir)
		tail, err := daemon.ReadTailLines(logPath, 80, 256*1024)
		if err != nil {
			die(fmt.Errorf("read %s: %w", logPath, err))
		}
		if tail != "" {
			fmt.Println(tail)
		}
	default:
		fmt.Fprintf(os.Stderr, "unknown daemon subcommand: %s (expected install|uninstall|status|logs)\n", posArgs[0])
		os.Exit(2)
	}
}

func cmdStatus(ctx context.Context, cfg config.Config, jsonOut bool) {
	st, hasStatus := daemon.ReadStatus(cfg.StateDir)
	running := hasStatus && st.State != "stopped" && daemon.IsPIDAlive(st.PID)
	m, _ := kbsync.LoadManifest(cfg.StateDir)

	var conflicts []string
	if _, err := os.Stat(cfg.Dir); err == nil {
		if eng, err := kbsync.NewEngine(nil, cfg.Dir, cfg.StateDir, cfg.Device); err == nil {
			conflicts = eng.ListConflicts()
		}
	}

	var serverHealth *client.HealthResponse
	var serverErr string
	if cfg.URL != "" && cfg.Token != "" {
		api := client.New(cfg.URL, cfg.Token)
		hCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		h, err := api.Health(hCtx)
		cancel()
		if err != nil {
			serverErr = err.Error()
		} else {
			serverHealth = &h
		}
	}

	if jsonOut {
		printJSON(map[string]any{
			"version":           version,
			"dir":               cfg.Dir,
			"url":               cfg.URL,
			"local_seq":         m.LastSeq,
			"tracked_files":     len(m.Files),
			"daemon_installed":  daemon.ServiceInstalled(),
			"daemon_running":    running,
			"daemon_status":     st,
			"conflicts":         conflicts,
			"server_health":     serverHealth,
			"server_error":      serverErr,
		})
		return
	}

	fmt.Printf("clanker-drive v%s | dir: %s | local seq: %d (%d tracked files)\n",
		version, cfg.Dir, m.LastSeq, len(m.Files))
	if running {
		fmt.Printf("daemon: running (%s, pid %d)\n", st.State, st.PID)
	} else {
		fmt.Printf("daemon: stopped (service installed: %v)\n", daemon.ServiceInstalled())
	}
	if serverHealth != nil {
		fmt.Printf("server: ok | %d live files, seq %d, %d bytes, %d versions, %d ws clients\n",
			serverHealth.LiveFiles, serverHealth.LatestSeq, serverHealth.TotalBytes,
			serverHealth.VersionsCount, serverHealth.ConnectedClients)
	} else if serverErr != "" {
		fmt.Printf("server: unreachable (%s)\n", serverErr)
	}
	if len(conflicts) > 0 {
		fmt.Printf("conflicts (%d):\n", len(conflicts))
		for _, c := range conflicts {
			fmt.Printf("  %s\n", c)
		}
	}
	if hasStatus && len(st.SkippedFiles) > 0 {
		fmt.Printf("skipped (%d):\n", len(st.SkippedFiles))
		for p, reason := range st.SkippedFiles {
			fmt.Printf("  %s: %s\n", p, reason)
		}
	}
}

func cmdLS(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	_, posArgs, subJSON := splitArgs(args, nil, nil, false)
	jsonOut := globalJSON || subJSON
	prefix := ""
	if len(posArgs) > 0 {
		prefix = posArgs[0]
	}
	resp, err := api.ListFiles(ctx, prefix)
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(resp)
		return
	}
	for _, f := range resp.Files {
		fmt.Println(f.Path)
	}
}

func cmdRead(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	_, posArgs, subJSON := splitArgs(args, nil, nil, false)
	jsonOut := globalJSON || subJSON
	if len(posArgs) < 1 {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive read <path>")
		os.Exit(2)
	}
	rec, err := api.GetFile(ctx, posArgs[0])
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(rec)
		return
	}
	fmt.Print(rec.Content)
	if len(rec.Content) > 0 && !strings.HasSuffix(rec.Content, "\n") {
		fmt.Println()
	}
}

func readLimitedFileOrStdin(filePath string, maxBytes int64) ([]byte, error) {
	var r io.Reader = os.Stdin
	if filePath != "" {
		f, err := os.Open(filePath)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		r = f
	}
	raw, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxBytes {
		return nil, fmt.Errorf("input exceeds maximum file size (%d bytes)", maxBytes)
	}
	return raw, nil
}

func cmdWrite(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(
		args,
		map[string]bool{"file": true, "base-seq": true},
		map[string]bool{"force": true},
		false,
	)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("write", flag.ExitOnError)
	fileFlag := fs.String("file", "", "Read content from local file instead of stdin")
	forceFlag := fs.Bool("force", false, "Overwrite without version check")
	baseSeqFlag := fs.Int64("base-seq", -1, "Expected base seq for optimistic locking")
	_ = fs.Parse(flagArgs)

	var path string
	if len(posArgs) > 0 {
		path = posArgs[0]
	} else if fs.NArg() > 0 {
		path = fs.Arg(0)
	}
	if path == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive write <path> [--file F] [--force] [--base-seq N]")
		os.Exit(2)
	}

	raw, err := readLimitedFileOrStdin(*fileFlag, kbsync.MaxFileBytes)
	if err != nil {
		die(err)
	}

	var baseSeq *int64
	if *baseSeqFlag >= 0 {
		v := *baseSeqFlag
		baseSeq = &v
	}
	rec, err := api.PutFile(ctx, path, string(raw), baseSeq, *forceFlag)
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(rec)
		return
	}
	fmt.Printf("Wrote %s (seq %d, %d bytes)\n", rec.Path, rec.Seq, rec.Size)
}

func cmdPatch(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(
		args,
		map[string]bool{"old": true, "new": true, "base-seq": true},
		nil,
		false,
	)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("patch", flag.ExitOnError)
	oldStr := fs.String("old", "", "Exact text to replace")
	newStr := fs.String("new", "", "Replacement text")
	baseSeqFlag := fs.Int64("base-seq", -1, "Expected base seq")
	_ = fs.Parse(flagArgs)

	var path string
	if len(posArgs) > 0 {
		path = posArgs[0]
	} else if fs.NArg() > 0 {
		path = fs.Arg(0)
	}
	if path == "" || *oldStr == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive patch <path> --old \"...\" --new \"...\"")
		os.Exit(2)
	}
	var baseSeq *int64
	if *baseSeqFlag >= 0 {
		v := *baseSeqFlag
		baseSeq = &v
	}
	rec, err := api.PatchFile(ctx, path, *oldStr, *newStr, baseSeq)
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(rec)
		return
	}
	fmt.Printf("Patched %s (seq %d)\n", rec.Path, rec.Seq)
}

func cmdRM(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(args, nil, map[string]bool{"force": true, "f": true}, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("rm", flag.ExitOnError)
	force := fs.Bool("force", false, "Force delete")
	forceShort := fs.Bool("f", false, "Force delete")
	_ = fs.Parse(flagArgs)

	var path string
	if len(posArgs) > 0 {
		path = posArgs[0]
	} else if fs.NArg() > 0 {
		path = fs.Arg(0)
	}
	if path == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive rm <path> [--force]")
		os.Exit(2)
	}
	resp, err := api.DeleteFile(ctx, path, nil, *force || *forceShort)
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(resp)
		return
	}
	fmt.Printf("Deleted %s (seq %d)\n", resp.Path, resp.Seq)
}

func cmdMV(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	_, posArgs, subJSON := splitArgs(args, nil, nil, false)
	jsonOut := globalJSON || subJSON
	if len(posArgs) < 2 {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive mv <from> <to>")
		os.Exit(2)
	}
	resp, err := api.MoveFile(ctx, posArgs[0], posArgs[1])
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(resp)
		return
	}
	fmt.Printf("Moved %s -> %s (seq %d)\n", resp.From, resp.To, resp.File.Seq)
}

func cmdSearch(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	// Allow leading-hyphen query terms (e.g. `kb search "- [ ]"`) without breaking flag parsing.
	flagArgs, queryParts, subJSON := splitArgs(
		args,
		map[string]bool{"prefix": true, "limit": true},
		nil,
		true,
	)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("search", flag.ExitOnError)
	prefix := fs.String("prefix", "", "Optional path prefix filter")
	limit := fs.Int("limit", 20, "Maximum results")
	_ = fs.Parse(flagArgs)

	query := strings.TrimSpace(strings.Join(queryParts, " "))
	if query == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive search <query> [--prefix P] [--limit N]")
		os.Exit(2)
	}
	resp, err := api.Search(ctx, query, *prefix, *limit)
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(resp)
		return
	}
	if len(resp.Hits) == 0 {
		fmt.Println("(no matches)")
		return
	}
	for _, h := range resp.Hits {
		fmt.Printf("%s\n  %s\n", h.Path, h.Snippet)
	}
}

func cmdHistory(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(args, map[string]bool{"seq": true}, nil, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("history", flag.ExitOnError)
	seqFlag := fs.Int64("seq", -1, "Read specific version seq")
	_ = fs.Parse(flagArgs)

	var path string
	if len(posArgs) > 0 {
		path = posArgs[0]
	} else if fs.NArg() > 0 {
		path = fs.Arg(0)
	}
	if path == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive history <path> [--seq N]")
		os.Exit(2)
	}
	var seq *int64
	if *seqFlag >= 0 {
		v := *seqFlag
		seq = &v
	}
	resp, err := api.History(ctx, path, seq)
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(resp)
		return
	}
	if resp.Version != nil {
		fmt.Print(resp.Version.Content)
		if len(resp.Version.Content) > 0 && !strings.HasSuffix(resp.Version.Content, "\n") {
			fmt.Println()
		}
		return
	}
	for _, v := range resp.Versions {
		tag := "write"
		if v.Deleted {
			tag = "delete"
		}
		fmt.Printf("seq %-6d %-6s %6dB  %s  (%s)\n", v.Seq, tag, v.Size, v.UpdatedAt, v.UpdatedBy)
	}
}

func cmdRestore(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(args, map[string]bool{"seq": true}, nil, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("restore", flag.ExitOnError)
	seqFlag := fs.Int64("seq", -1, "Version seq to restore")
	_ = fs.Parse(flagArgs)

	var path string
	if len(posArgs) > 0 {
		path = posArgs[0]
	} else if fs.NArg() > 0 {
		path = fs.Arg(0)
	}
	if path == "" || *seqFlag <= 0 {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive restore <path> --seq N")
		os.Exit(2)
	}
	seq := *seqFlag
	hist, err := api.History(ctx, path, &seq)
	if err != nil {
		die(err)
	}
	if hist.Version == nil {
		die(errors.New("version snapshot missing"))
	}
	if hist.Version.Deleted {
		die(fmt.Errorf("seq %d is a delete tombstone; pick an earlier non-deleted seq", seq))
	}
	rec, err := api.PutFile(ctx, path, hist.Version.Content, nil, true)
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(rec)
		return
	}
	fmt.Printf("Restored %s from seq %d -> new seq %d\n", rec.Path, seq, rec.Seq)
}

func cmdUpgrade(ctx context.Context, cfg config.Config, api *client.Client, args []string, globalJSON bool) {
	flagArgs, _, subJSON := splitArgs(args, nil, map[string]bool{"force": true, "f": true}, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("upgrade", flag.ExitOnError)
	forceFlag := fs.Bool("force", false, "Force upgrade even if same or lower version")
	forceShort := fs.Bool("f", false, "Force upgrade")
	_ = fs.Parse(flagArgs)
	force := *forceFlag || *forceShort

	locVer := localVersionInt()
	if !force {
		if _, err := api.Health(ctx); err != nil {
			die(err)
		}
		srv := api.ServerVersion()
		if srv <= 0 {
			die(errors.New("server did not report X-Clanker-Drive-Version; pass --force to override"))
		}
		if srv <= locVer {
			if jsonOut {
				printJSON(map[string]any{"upgraded": false, "version": version})
			} else {
				fmt.Printf("Already up to date (v%s)\n", version)
			}
			return
		}
	}

	target := runtime.GOOS + "-" + runtime.GOARCH
	binBytes, expectedSHA, srvVer, err := api.DownloadBinary(ctx, target)
	if err != nil {
		die(err)
	}
	if !force && srvVer <= locVer {
		die(fmt.Errorf("refusing downgrade/no-op from v%d to v%d (pass --force to override)", locVer, srvVer))
	}
	if !isValidSHA256Hex(expectedSHA) {
		die(errors.New("server did not return a valid X-Clanker-Drive-SHA256 header; aborting upgrade"))
	}
	actualSHA := kbsync.SHA256Hex(binBytes)
	if !strings.EqualFold(actualSHA, expectedSHA) {
		die(fmt.Errorf("sha256 mismatch: expected %s, got %s", expectedSHA, actualSHA))
	}

	exe, err := os.Executable()
	if err != nil {
		die(err)
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}

	tmp, err := os.CreateTemp(filepath.Dir(exe), ".clanker-drive-upgrade-*")
	if err != nil {
		die(err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(binBytes); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		die(err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		die(err)
	}
	if err := tmp.Chmod(0o755); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		die(err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		die(err)
	}
	if runtime.GOOS == "windows" {
		_ = daemon.StopIfInstalled(cfg.StateDir)
		oldPath := exe + ".old"
		_ = os.Remove(oldPath)
		if err := os.Rename(exe, oldPath); err != nil {
			_ = os.Remove(tmpName)
			die(fmt.Errorf("move current binary aside: %w", err))
		}
		if err := os.Rename(tmpName, exe); err != nil {
			_ = os.Rename(oldPath, exe)
			_ = os.Remove(tmpName)
			die(err)
		}
		_ = os.Remove(oldPath) // best-effort; cleaned up on next startup if locked
	} else {
		if err := os.Rename(tmpName, exe); err != nil {
			_ = os.Remove(tmpName)
			die(err)
		}
	}

	// Update SKILL.md alongside binary upgrade.
	skillUpdated := false
	if skillBytes, err := api.DownloadSkill(ctx); err == nil {
		skillPath := config.SkillPath()
		if err := os.MkdirAll(filepath.Dir(skillPath), 0o755); err == nil {
			if stmp, err := os.CreateTemp(filepath.Dir(skillPath), ".skill-tmp-*"); err == nil {
				_, wErr := stmp.Write(skillBytes)
				_ = stmp.Chmod(0o644)
				_ = stmp.Close()
				if wErr == nil && os.Rename(stmp.Name(), skillPath) == nil {
					skillUpdated = true
				} else {
					_ = os.Remove(stmp.Name())
				}
			}
		}
	}

	restarted := false
	if daemon.ServiceInstalled() {
		if err := daemon.RestartIfInstalled(cfg.StateDir); err == nil {
			restarted = true
		}
	}

	if jsonOut {
		printJSON(map[string]any{
			"upgraded":         true,
			"target":           target,
			"from_version":     version,
			"to_version":       srvVer,
			"binary_path":      exe,
			"skill_updated":    skillUpdated,
			"daemon_restarted": restarted,
		})
		return
	}
	fmt.Printf("Upgraded clanker-drive (%s) to v%d at %s\n", target, srvVer, exe)
	if restarted {
		fmt.Println("Restarted background clanker-drive daemon service.")
	}
}

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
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
	"unicode/utf8"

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

func writeUsage(w io.Writer) {
	fmt.Fprint(w, `clanker-drive — live-synced drive for AI agents (text + arbitrary files)

Sync & daemon:
  clanker-drive login [--url URL] [--root-dir ~/clanker-drives] [--device NAME] [--existing merge|cloud|separate] [--yes] [--no-daemon]
  clanker-drive login --rollback-legacy             Undo a switch from a self-hosted drive to the cloud
  clanker-drive logout                               Revoke token and clear local credentials
  clanker-drive whoami [--drive SLUG]                Show authenticated user, drive, and token scope
  clanker-drive drives [ls|mount|unmount|pause|resume] List, mount, unmount, or pause drives
  clanker-drive where [--drive SLUG]                 Print a mounted drive's local folder (default: home drive)
  clanker-drive init [--url URL] [--token TOKEN] [--dir ~/clanker-drive] [--device NAME] [--no-daemon]
  clanker-drive sync [--drive SLUG]                  One-shot sync (all mounted drives, or one drive)
  clanker-drive daemon [--log-file FILE]             Run foreground live sync daemon
  clanker-drive daemon install|uninstall|status|logs Manage background daemon service
  clanker-drive status [--drive SLUG]                Daemon state, conflicts, skipped files, server health
  clanker-drive conflicts [ls|diff|resolve]          List, diff, and resolve .conflict-* files

Files (stateless CLI — works without daemon):
  clanker-drive ls [prefix] [-l|--long]              List live files (alias: tree)
  clanker-drive read <path> [-o|--out F]             Print text or download file (alias: cat)
  clanker-drive write <path> [--file F] [--force] [--base-seq N] [--content-type MIME]
                                                     Write from stdin or local file (alias: put)
  clanker-drive patch <path> --old A --new B [--base-seq N]
                                                     Targeted unique string replace (inline text)
  clanker-drive rm <path> [--force|-f]               Delete file, recoverable via history (alias: delete)
  clanker-drive mv <from> <to>                       Atomic rename / move (alias: move)
  clanker-drive search <query> [--prefix P] [--limit N]
                                                     Full-text search (inline) + path search (binaries)
  clanker-drive history <path> [--seq N] [-o|--out F] List versions or read snapshot at seq
  clanker-drive restore <path> --seq N               Restore a historical version (or undelete)
  clanker-drive export <dir> [--verify]              Export the drive with its full history (resumable)

Meta:
  clanker-drive upgrade [--force|-f]                 Download latest clanker-drive binary + skill files
  clanker-drive version                              Show version
  clanker-drive help [command]                       Show help for a command (or: <command> --help)

Global options & conventions:
  --json                 Machine-readable JSON output (accepted before or after subcommand)
  --drive <slug|id>      Select drive in multi-drive mode (or auto-detect from cwd / CLANKER_DRIVE_DRIVE)
  Exit codes             0 ok, 1 error, 2 usage, 3 conflict (409)
  Env vars               CLANKER_DRIVE_URL, CLANKER_DRIVE_TOKEN, CLANKER_DRIVE_DIR,
                         CLANKER_DRIVE_ROOT_DIR, CLANKER_DRIVE_DRIVE,
                         CLANKER_DRIVE_DEVICE, CLANKER_DRIVE_CONFIG,
                         CLANKER_DRIVE_SKILL_DIR, CLANKER_DRIVE_STATE_DIR
`)
}

func usage() {
	writeUsage(os.Stderr)
}

var commandValueFlags = map[string]map[string]bool{
	"init":      {"url": true, "token": true, "dir": true, "device": true},
	"login":     {"url": true, "dir": true, "root-dir": true, "device": true, "drive": true, "existing": true},
	"drives":    {"dir": true, "url": true, "token": true},
	"daemon":    {"log-file": true},
	"conflicts": {"keep": true, "canonical": true, "drive": true},
	"read":      {"o": true, "out": true, "drive": true},
	"cat":       {"o": true, "out": true, "drive": true},
	"write":     {"file": true, "base-seq": true, "content-type": true, "drive": true},
	"put":       {"file": true, "base-seq": true, "content-type": true, "drive": true},
	"patch":     {"old": true, "new": true, "base-seq": true, "drive": true},
	"search":    {"prefix": true, "limit": true, "drive": true},
	"history":   {"seq": true, "o": true, "out": true, "drive": true},
	"restore":   {"seq": true, "drive": true},
	"export":    {"drive": true},
	"sync":      {"drive": true},
	"status":    {"drive": true},
	"whoami":    {"drive": true},
	"where":     {"drive": true},
	"ls":        {"drive": true},
	"tree":      {"drive": true},
	"rm":        {"drive": true},
	"delete":    {"drive": true},
	"mv":        {"drive": true},
	"move":      {"drive": true},
}

func wantsHelp(cmd string, args []string) bool {
	valFlags := commandValueFlags[cmd]
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			return false
		}
		if a == "-h" || a == "--help" || a == "-help" {
			return true
		}
		if strings.HasPrefix(a, "-") && len(a) > 1 && !strings.Contains(a, "=") {
			name := strings.TrimLeft(a, "-")
			if valFlags[name] && i+1 < len(args) {
				i++
			}
		}
	}
	return false
}

func commandHelp(cmd string) (string, bool) {
	switch cmd {
	case "login":
		return `Usage: clanker-drive login [--url URL] [--root-dir ~/clanker-drives] [--device NAME] [--drive SLUG]
                           [--existing merge|cloud|separate] [--yes] [--no-browser] [--reset-state] [--no-daemon] [--json]
       clanker-drive login --rollback-legacy [--json]

Sign in to Clanker Drive Cloud (or a compatible OAuth Device Flow server) using
an account-scoped device token, auto-mount your default drive, and start the
background sync service (launchd / systemd --user / Scheduled Task).

New logins mount your personal drive at ~/clanker-drive (the home drive) and
other drives under ~/clanker-drives/<slug>/ (shared: ~/clanker-drives/shared/<slug>/).
Existing multi-drive configs keep their layout.

Moving from a self-hosted drive: on a device set up with 'clanker-drive init',
login syncs with the old server one last time, compares ~/clanker-drive with
your cloud drive, and makes that folder the cloud drive. It asks only when both
sides have changes; nothing is deleted. The old sync state is archived in
~/.local/state/clanker-drive/legacy/<date>/ (undo with --rollback-legacy).

Flags:
  --url URL          API base URL (default: https://api.clankerdrive.com)
  --root-dir PATH    Root for drives other than the home drive (default: ~/clanker-drives)
  --dir PATH         Home folder for the personal drive on a first login (default: ~/clanker-drive)
  --device NAME      Device name for conflict files
  --drive SLUG       Drive slug to bind
  --existing CHOICE  When the home folder and the cloud drive both have changes:
                     merge (upload + download, keep both versions of differing files),
                     cloud (move the folder to <dir>.before-cloud-<date>, then download), or
                     separate (leave the folder; mount the cloud drive under --root-dir)
  --yes, -y          Confirm uploading the home folder to an empty cloud drive
  --rollback-legacy  Restore the archived self-hosted config and sync state
  --no-browser       Do not automatically open the verification URL
  --reset-state      Clear existing local manifest state before switching drives
                     (skips the comparison and the home-drive layout)
  --json             Output JSON (never prompts; exits 1 with counts when a choice is needed)
`, true
	case "where":
		return `Usage: clanker-drive where [--drive <slug|id>] [--json]

Print the local folder a drive is synced to. Without --drive, prints the home
drive (or the drive selected by the current directory / default drive).

Flags:
  --drive SLUG|ID  Target a specific mounted drive
  --json           Output JSON
`, true
	case "logout":
		return `Usage: clanker-drive logout [--json]

Revoke the local device token on the server and clear stored credentials.

Flags:
  --json           Output JSON
`, true
	case "whoami":
		return `Usage: clanker-drive whoami [--drive <slug|id>] [--json]

Show the active drive URL, token scope, device name, and server health.

Flags:
  --drive SLUG|ID  Target a specific mounted drive
  --json           Output JSON
`, true
	case "drives":
		return `Usage:
  clanker-drive drives [ls] [--json]
  clanker-drive drives mount <slug|id> [--dir PATH] [--ro] [--no-sync] [--json]
  clanker-drive drives mount --all [--ro] [--no-sync] [--json]
  clanker-drive drives mount <slug> --url URL --token TOKEN [--dir PATH] [--ro] [--no-sync] [--json]
  clanker-drive drives unmount <slug|id> [--purge-local] [--json]
  clanker-drive drives pause <slug|id> [--json]
  clanker-drive drives resume <slug|id> [--json]

List, mount, unmount, pause, or resume owned and shared drives for multi-drive sync.
Owned drives mount under <root_dir>/<slug>/ and shared drives under
<root_dir>/shared/<slug>/ (auto-disambiguated on slug collisions). root_dir is
~/clanker-drives for new logins (~/clanker-drive for older configs); your
personal drive stays at ~/clanker-drive. Run 'clanker-drive where --drive <slug>'
to print a drive's folder.

Flags:
  --all            Mount all available drives from Clanker Drive Cloud
  --dir PATH       Override local mount directory
  --url URL        Manual drive URL (for self-hosted or agent-token drives)
  --token TOKEN    Manual drive bearer token
  --ro             Mount read-only (pull-only)
  --no-sync        Skip initial sync after mounting
  --purge-local    Also delete local synced files when unmounting
  --json           Output JSON
`, true
	case "init":
		return `Usage: clanker-drive init --url URL --token TOKEN [--dir ~/clanker-drive] [--device NAME] [--no-daemon] [--json]

Write client configuration to ~/.config/clanker-drive/config.json (mode 0600), seed
default .clankerignore on brand-new empty drives, and start the background sync
service in an interactive terminal (same rules as login).

Flags:
  --url URL        clanker-drive Worker URL (or CLANKER_DRIVE_URL)
  --token TOKEN    Bearer token (or CLANKER_DRIVE_TOKEN)
  --dir PATH       Local sync directory (default: ~/clanker-drive)
  --device NAME    Device label used in .conflict-* filenames (default: hostname)
  --no-daemon      Do not install the background sync service
  --json           Output JSON
`, true
	case "sync":
		return `Usage: clanker-drive sync [--json]

Run a one-shot two-way sync between the local sync directory (~/clanker-drive) and the server.
Conflicts are preserved losslessly as <name>.conflict-<device>-<timestamp>-<hash><ext>.

Flags:
  --json           Output JSON summary (pulled, pushed, deleted, conflicts, skipped)
`, true
	case "daemon":
		return `Usage:
  clanker-drive daemon [--log-file FILE]
  clanker-drive daemon install|uninstall|status|logs [--json]

Run the live-sync daemon in the foreground, or manage the background service
(launchd on macOS, systemd --user on Linux, Scheduled Task on Windows).

Flags:
  --log-file FILE  Write daemon logs to FILE (foreground mode)
  --json           Output JSON (with 'daemon status')
`, true
	case "status":
		return `Usage: clanker-drive status [--json]

Show local sync directory, local seq, tracked file count, daemon status, active
.conflict-* files, skipped files, and server health/blob capabilities.

Flags:
  --json           Output JSON
`, true
	case "conflicts":
		return `Usage:
  clanker-drive conflicts [ls] [--local|--remote|--all] [--json]
  clanker-drive conflicts diff <path> [--local|--remote] [--json]
  clanker-drive conflicts resolve <conflict-path> --keep canonical|conflict|delete [--local|--remote] [--dry-run] [--force] [--sync] [--json]

List, inspect/diff, and resolve .conflict-* files created by concurrent edits.
Auto-detects local ~/clanker-drive when present, or falls back to remote server.

Flags:
  --local / --remote / --all   Select conflict source
  --keep MODE                  Resolution mode: canonical, conflict, or delete
  --dry-run                    Preview resolution without modifying files
  --force                      Overwrite without extra confirmation/checks
  --sync                       Trigger sync after local resolution
  --json                       Output JSON
`, true
	case "ls", "tree":
		return `Usage: clanker-drive ls [prefix] [-l|--long] [--json]
Aliases: tree

List live files in the drive, optionally filtered by path prefix.

Flags:
  -l, --long       Include seq, storage (inline/r2), size, content-type, updated_at, and updated_by
  --json           Output JSON

Examples:
  clanker-drive ls
  clanker-drive ls notes/ -l
`, true
	case "read", "cat":
		return `Usage: clanker-drive read <path> [-o|--out FILE] [--json]
Aliases: cat

Print a file to stdout or download it atomically to a local file. Refuses to print
binary files directly to a TTY; pass -o/--out or redirect stdout.

Flags:
  -o, --out FILE   Write file bytes to FILE instead of stdout
  --json           Output JSON metadata (and inline content)

Examples:
  clanker-drive read notes/todo.md
  clanker-drive read media/diagram.png -o ./diagram.png
`, true
	case "write", "put":
		return `Usage: clanker-drive write <path> [--file FILE] [--force] [--base-seq N] [--content-type MIME] [--json]
Aliases: put

Create or update a file from stdin or a local file. Automatically streams binary or
large files to R2 when configured (up to 95 MiB by default).

Flags:
  --file FILE            Read content from local FILE instead of stdin
  --base-seq N           Expected current seq for optimistic locking (returns exit code 3 on 409)
  --force                Overwrite without version check
  --content-type MIME    Override detected MIME Content-Type
  --json                 Output JSON

Examples:
  printf '# Notes\n' | clanker-drive write notes/new.md
  clanker-drive write assets/report.pdf --file ./report.pdf
`, true
	case "patch":
		return `Usage: clanker-drive patch <path> --old TEXT --new TEXT [--base-seq N] [--json]

Perform a targeted string replacement on an inline text/Markdown file. Fails without
modifying the file if --old matches zero or multiple times.

Flags:
  --old TEXT       Exact text to replace (must be unique in the file)
  --new TEXT       Replacement text
  --base-seq N     Expected current seq for optimistic locking (returns exit code 3 on 409)
  --json           Output JSON

Example:
  clanker-drive patch notes/todo.md --old "- [ ] Ship" --new "- [x] Ship"
`, true
	case "rm", "delete":
		return `Usage: clanker-drive rm <path> [--force|-f] [--json]
Aliases: delete

Soft-delete a file (writes a tombstone; recoverable via 'history' and 'restore').

Flags:
  -f, --force      Force delete
  --json           Output JSON
`, true
	case "mv", "move":
		return `Usage: clanker-drive mv <from> <to> [--json]
Aliases: move

Atomically rename or move a file (supports case-only renames like Foo.md -> foo.md).

Flags:
  --json           Output JSON
`, true
	case "search":
		return `Usage: clanker-drive search <query> [--prefix P] [--limit N] [--json]

Search inline text/Markdown notes with full-text search (FTS5 + substring fallback)
and match binary/R2 files by path. Leading-hyphen queries (e.g. "- [ ]") are supported.

Flags:
  --prefix P       Restrict results to paths starting with P
  --limit N        Maximum results (default: 20)
  --json           Output JSON

Example:
  clanker-drive search "deployment" --prefix runbooks/
`, true
	case "history":
		return `Usage: clanker-drive history <path> [--seq N] [-o|--out FILE] [--json]

List version history for a path, or read/download a specific historical snapshot.

Flags:
  --seq N          Read snapshot at sequence number N
  -o, --out FILE   Save snapshot bytes to FILE (requires --seq)
  --json           Output JSON

Examples:
  clanker-drive history notes/todo.md
  clanker-drive history notes/todo.md --seq 42
`, true
	case "restore":
		return `Usage: clanker-drive restore <path> --seq N [--json]

Restore a file to a previous version (or undelete a deleted file) from version history.

Flags:
  --seq N          Historical version seq to restore (required)
  --json           Output JSON

Example:
  clanker-drive restore notes/todo.md --seq 42
`, true
	case "export":
		return exportHelp, true
	case "upgrade":
		return `Usage: clanker-drive upgrade [--force|-f] [--json]

Download the latest clanker-drive binary (verified via SHA-256) and skill files from
the server, atomically replace the binary, and restart the background daemon if installed.

Flags:
  -f, --force      Upgrade even if server version is equal to or lower than local version
  --json           Output JSON
`, true
	case "version":
		return `Usage: clanker-drive version [--json]

Print the local clanker-drive version, OS, and architecture.

Flags:
  --json           Output JSON
`, true
	default:
		return "", false
	}
}

func humanBytes(n int64) string {
	switch {
	case n >= 1024*1024*1024:
		return fmt.Sprintf("%.1f GiB", float64(n)/(1024*1024*1024))
	case n >= 1024*1024:
		return fmt.Sprintf("%.1f MiB", float64(n)/(1024*1024))
	case n >= 1024:
		return fmt.Sprintf("%.1f KiB", float64(n)/1024)
	default:
		return fmt.Sprintf("%d B", n)
	}
}

func isStdoutTTY() bool {
	info, err := os.Stdout.Stat()
	if err != nil {
		return false
	}
	return info.Mode()&os.ModeCharDevice != 0
}

func isLikelyTextContentType(ct string) bool {
	base := strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0]))
	if base == "" || strings.HasPrefix(base, "text/") {
		return true
	}
	return base == "application/json" ||
		base == "application/xml" ||
		base == "application/javascript" ||
		strings.HasSuffix(base, "+json") ||
		strings.HasSuffix(base, "+xml")
}

func writeStreamToFileAtomic(outPath string, fn func(w io.Writer) error) error {
	dir := filepath.Dir(outPath)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	tmp, err := os.CreateTemp(dir, ".cd-out-*")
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
	if err := fn(tmp); err != nil {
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
	if err := os.Rename(tmpName, outPath); err != nil {
		return err
	}
	cleanup = false
	return nil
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

// dieHooks run (in reverse order) before die/exitWith terminate the process, e.g. to restart a
// daemon service that login stopped while switching drives.
var dieHooks []func()

func runDieHooks() {
	hooks := dieHooks
	dieHooks = nil
	for i := len(hooks) - 1; i >= 0; i-- {
		hooks[i]()
	}
}

func exitWith(code int) {
	runDieHooks()
	os.Exit(code)
}

func die(err error) {
	runDieHooks()
	var apiErr *client.APIError
	if errors.As(err, &apiErr) && apiErr.Status == 409 {
		fmt.Fprintf(os.Stderr, "conflict: %s\n", apiErr.Message)
		os.Exit(3)
	}
	fmt.Fprintf(os.Stderr, "error: %v\n", err)
	os.Exit(1)
}

func requireAuth(cfg config.Config) *client.Client {
	_, api := requireDrive(cfg, "")
	return api
}

func requireDrive(cfg config.Config, driveSelector string) (config.DriveMount, *client.Client) {
	cwd, _ := os.Getwd()
	m, err := cfg.ResolveMount(driveSelector, cwd)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
	if m.URL == "" || m.Token == "" {
		fmt.Fprintln(os.Stderr, "error: drive URL and token not configured (run 'clanker-drive login' or 'clanker-drive init')")
		os.Exit(1)
	}
	return m, client.New(m.URL, m.Token)
}

func requireWritableDrive(cfg config.Config, driveSelector string) (config.DriveMount, *client.Client) {
	m, api := requireDrive(cfg, driveSelector)
	if m.IsReadOnly() {
		fmt.Fprintf(os.Stderr, "error: drive %q is read-only (viewer); write operations are not allowed\n", m.DisplayName())
		os.Exit(1)
	}
	return m, api
}

var driveFlagValueSkip = map[string]map[string]bool{
	"patch":     {"old": true, "new": true, "expected-sha": true, "expected-etag": true},
	"write":     {"file": true, "expected-sha": true, "expected-etag": true},
	"put":       {"file": true, "expected-sha": true, "expected-etag": true},
	"read":      {"out": true, "max-bytes": true},
	"cat":       {"out": true, "max-bytes": true},
	"search":    {"limit": true, "prefix": true},
	"history":   {"limit": true},
	"restore":   {"seq": true},
	"conflicts": {"source": true, "prefix": true, "strategy": true, "canonical": true},
	"init":      {"url": true, "token": true, "dir": true, "device": true},
	"upgrade":   {"version": true, "url": true},
}

// extractDriveFlag strips --drive <val> / --drive=<val> from args (stopping at --),
// skipping values of known value-taking flags for cmd.
func extractDriveFlag(cmd string, args []string) (drive string, remaining []string) {
	valueFlags := driveFlagValueSkip[cmd]
	afterDashDash := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if afterDashDash {
			remaining = append(remaining, a)
			continue
		}
		if a == "--" {
			afterDashDash = true
			remaining = append(remaining, a)
			continue
		}
		if a == "--drive" || a == "-drive" {
			if i+1 < len(args) {
				i++
				drive = args[i]
				continue
			}
		}
		if strings.HasPrefix(a, "--drive=") {
			drive = a[len("--drive="):]
			continue
		}
		if strings.HasPrefix(a, "-drive=") {
			drive = a[len("-drive="):]
			continue
		}
		remaining = append(remaining, a)
		if len(valueFlags) > 0 && strings.HasPrefix(a, "-") && !strings.Contains(a, "=") {
			name := strings.TrimLeft(a, "-")
			if valueFlags[name] && i+1 < len(args) {
				i++
				remaining = append(remaining, args[i])
			}
		}
	}
	return drive, remaining
}

func scopedDriveConfig(cfg config.Config, m config.DriveMount) config.Config {
	cp := cfg
	tok := cfg.EffectiveToken(m)
	m.Token = tok
	cp.URL = m.URL
	cp.Token = tok
	cp.Dir = m.Dir
	cp.StateDir = cfg.DriveStateDir(m)
	cp.Drives = []config.DriveMount{m}
	cp.DefaultDrive = m.ID
	cp.Cloud = nil
	return cp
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

	// Strip leading --json and --drive before the subcommand; subcommands parse trailing flags safely.
	rawArgs := os.Args[1:]
	globalJSON := false
	globalDrive := ""
	for len(rawArgs) > 0 {
		if rawArgs[0] == "--json" || rawArgs[0] == "-json" {
			globalJSON = true
			rawArgs = rawArgs[1:]
			continue
		}
		if (rawArgs[0] == "--drive" || rawArgs[0] == "-drive") && len(rawArgs) > 1 {
			globalDrive = rawArgs[1]
			rawArgs = rawArgs[2:]
			continue
		}
		if strings.HasPrefix(rawArgs[0], "--drive=") {
			globalDrive = rawArgs[0][len("--drive="):]
			rawArgs = rawArgs[1:]
			continue
		}
		if strings.HasPrefix(rawArgs[0], "-drive=") {
			globalDrive = rawArgs[0][len("-drive="):]
			rawArgs = rawArgs[1:]
			continue
		}
		break
	}
	if len(rawArgs) == 0 {
		usage()
		os.Exit(2)
	}
	if rawArgs[0] == "-h" || rawArgs[0] == "--help" || rawArgs[0] == "-help" {
		writeUsage(os.Stdout)
		return
	}
	if rawArgs[0] == "help" {
		if len(rawArgs) == 1 || rawArgs[1] == "-h" || rawArgs[1] == "--help" || rawArgs[1] == "-help" || rawArgs[1] == "help" {
			writeUsage(os.Stdout)
			return
		}
		if text, ok := commandHelp(rawArgs[1]); ok {
			fmt.Print(text)
			return
		}
		fmt.Fprintf(os.Stderr, "unknown command: %s\n\n", rawArgs[1])
		usage()
		os.Exit(2)
	}

	cmd := rawArgs[0]
	rest := rawArgs[1:]

	if wantsHelp(cmd, rest) {
		if text, ok := commandHelp(cmd); ok {
			fmt.Print(text)
			return
		}
		fmt.Fprintf(os.Stderr, "unknown command: %s\n\n", cmd)
		usage()
		os.Exit(2)
	}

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

	if cmd != "login" && cmd != "drives" {
		var subDrive string
		subDrive, rest = extractDriveFlag(cmd, rest)
		if subDrive != "" {
			globalDrive = subDrive
		}
	}

	switch cmd {
	case "login":
		if globalDrive != "" {
			rest = append([]string{"--drive", globalDrive}, rest...)
		}
		cmdLogin(ctx, cfg, rest, globalJSON)
	case "logout":
		cmdLogout(ctx, cfg, rest, globalJSON)
	case "drives":
		cmdDrives(ctx, cfg, rest, globalJSON)
	case "whoami":
		m, api := requireDrive(cfg, globalDrive)
		cmdWhoami(ctx, scopedDriveConfig(cfg, m), api, rest, globalJSON)
	case "where":
		cmdWhere(cfg, globalDrive, rest, globalJSON)
	case "init":
		cmdInit(cfg, rest, globalJSON)
	case "sync":
		_, _, subJSON := splitArgs(rest, nil, nil, false)
		cmdSyncMulti(ctx, cfg, globalDrive, globalJSON || subJSON)
	case "daemon":
		cmdDaemon(ctx, cfg, rest, globalJSON)
	case "status":
		_, _, subJSON := splitArgs(rest, nil, nil, false)
		cmdStatusMulti(ctx, cfg, globalDrive, globalJSON || subJSON)
	case "conflicts":
		m, _ := requireDrive(cfg, globalDrive)
		cmdConflicts(ctx, scopedDriveConfig(cfg, m), rest, globalJSON)
	case "ls", "tree":
		_, api := requireDrive(cfg, globalDrive)
		cmdLS(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "read", "cat":
		_, api := requireDrive(cfg, globalDrive)
		cmdRead(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "write", "put":
		m, api := requireWritableDrive(cfg, globalDrive)
		cmdWrite(ctx, scopedDriveConfig(cfg, m), api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "patch":
		_, api := requireWritableDrive(cfg, globalDrive)
		cmdPatch(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "rm", "delete":
		_, api := requireWritableDrive(cfg, globalDrive)
		cmdRM(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "mv", "move":
		_, api := requireWritableDrive(cfg, globalDrive)
		cmdMV(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "search":
		_, api := requireDrive(cfg, globalDrive)
		cmdSearch(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "history":
		_, api := requireDrive(cfg, globalDrive)
		cmdHistory(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "restore":
		_, api := requireWritableDrive(cfg, globalDrive)
		cmdRestore(ctx, api, rest, globalJSON)
		maybeHintUpgrade(api)
	case "export":
		m, api := requireDrive(cfg, globalDrive)
		cmdExport(ctx, m, api, rest, globalJSON)
	case "upgrade":
		_, api := requireDrive(cfg, globalDrive)
		cmdUpgrade(ctx, cfg, api, rest, globalJSON)
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n\n", cmd)
		usage()
		os.Exit(2)
	}
}

func cmdInit(cfg config.Config, args []string, globalJSON bool) {
	flagArgs, _, subJSON := splitArgs(args, map[string]bool{"url": true, "token": true, "dir": true, "device": true}, map[string]bool{"no-daemon": true}, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("init", flag.ExitOnError)
	urlFlag := fs.String("url", cfg.URL, "clanker-drive Worker URL")
	tokenFlag := fs.String("token", cfg.Token, "Bearer token (or set CLANKER_DRIVE_TOKEN)")
	dirFlag := fs.String("dir", cfg.Dir, "Local sync directory")
	deviceFlag := fs.String("device", cfg.Device, "Device name for conflict files")
	noDaemon := fs.Bool("no-daemon", false, "Do not install the background sync service")
	_ = fs.Parse(flagArgs)

	if *urlFlag == "" || *tokenFlag == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive init --url https://... --token <token> [--dir ~/clanker-drive] [--device name] [--no-daemon]")
		os.Exit(2)
	}
	if hasControlChars(*urlFlag) || hasControlChars(*tokenFlag) || hasControlChars(*dirFlag) {
		die(errors.New("url, token, and dir must not contain control characters"))
	}
	if err := client.ValidateBaseURL(*urlFlag); err != nil {
		die(err)
	}
	next := config.Config{
		URL:              strings.TrimRight(*urlFlag, "/"),
		Token:            *tokenFlag,
		Dir:              config.ExpandHome(*dirFlag),
		Device:           config.SanitizeDevice(*deviceFlag),
		MaxSyncFileBytes: cfg.MaxSyncFileBytes,
	}
	if err := config.Save(next); err != nil {
		die(err)
	}

	// On a brand-new empty drive (latest_seq == 0), seed the root `.clankerignore`
	// with the default rules if it doesn't exist locally yet. Existing drives pull
	// their `.clankerignore` from the server on first sync to avoid conflicts.
	seededIgnore := seedDefaultIgnoreIfFresh(next)

	daemonCfg := next
	daemonCfg.StateDir = cfg.StateDir
	daemonRes := setupDaemon(daemonCfg, daemonSetupOptions{NoDaemon: *noDaemon, JSON: jsonOut, Target: next.Dir}, realDaemonOps)

	if jsonOut {
		printJSON(map[string]any{
			"config_path":          config.ConfigPath(),
			"url":                  next.URL,
			"dir":                  next.Dir,
			"device":               next.Device,
			"seeded_clankerignore": seededIgnore,
			"daemon":               daemonRes,
		})
	} else {
		fmt.Printf("Saved config to %s\n  url:    %s\n  dir:    %s\n  device: %s\n",
			config.ConfigPath(), next.URL, next.Dir, next.Device)
		if seededIgnore {
			fmt.Printf("  ignore: %s (seeded defaults)\n", filepath.Join(next.Dir, kbsync.IgnoreFileName))
		}
		printDaemonSetup(os.Stdout, daemonRes)
	}
}

func seedDefaultIgnoreIfFresh(cfg config.Config) bool {
	return seedDefaultIgnoreForMount(cfg.URL, cfg.Token, cfg.Dir)
}

func seedDefaultIgnoreForMount(url, token, dir string) bool {
	if dir == "" || url == "" || token == "" {
		return false
	}
	ignorePath := filepath.Join(dir, kbsync.IgnoreFileName)
	if _, err := os.Lstat(ignorePath); err == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	h, err := client.New(url, token).Health(ctx)
	if err != nil || h.LatestSeq != 0 || strings.EqualFold(h.Scope, "ro") {
		return false
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return false
	}
	defer root.Close()
	if _, err := root.Lstat(kbsync.IgnoreFileName); err == nil {
		return false
	}
	tmpName := fmt.Sprintf(".cd-tmp-init-%d", time.Now().UnixNano())
	f, err := root.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return false
	}
	_, writeErr := f.WriteString(kbsync.DefaultClankerIgnore)
	syncErr := f.Sync()
	closeErr := f.Close()
	if writeErr != nil || syncErr != nil || closeErr != nil {
		_ = root.Remove(tmpName)
		return false
	}
	if err := root.Rename(tmpName, kbsync.IgnoreFileName); err != nil {
		_ = root.Remove(tmpName)
		return false
	}
	return true
}

func syncSingleMount(ctx context.Context, cfg config.Config, m config.DriveMount) (kbsync.Summary, *client.Client, error) {
	api := client.New(m.URL, m.Token)
	engine, err := kbsync.NewEngine(api, m.Dir, cfg.DriveStateDir(m), cfg.Device)
	if err != nil {
		return kbsync.Summary{}, api, err
	}
	engine.MaxSyncFileBytes = cfg.EffectiveMaxSyncFileBytesFor(m)
	engine.ReadOnly = m.IsReadOnly()
	if !engine.ReadOnly {
		hCtx, hCancel := context.WithTimeout(ctx, 5*time.Second)
		if h, hErr := api.Health(hCtx); hErr == nil && strings.EqualFold(h.Scope, "ro") {
			engine.ReadOnly = true
		}
		hCancel()
	}
	engine.AfterLock = legacySwitchGuard(cfg)
	sum, err := engine.SyncAllLocked(ctx)
	return sum, api, err
}

// legacySwitchGuard stops a command that loaded a self-hosted config and then waited for
// sync.lock while `login` switched this device to the cloud: once it gets the lock the old
// manifest is archived, and a pass would pull the old server into the switched folder.
func legacySwitchGuard(cfg config.Config) func() error {
	if cfg.IsMultiDrive() || cfg.URL == "" {
		return nil
	}
	return func() error {
		cur, err := config.Load()
		if err != nil {
			return fmt.Errorf("re-check config after waiting for the sync lock: %w", err)
		}
		if cur.IsMultiDrive() || strings.TrimRight(cur.URL, "/") != strings.TrimRight(cfg.URL, "/") {
			return errors.New("this device was switched to another drive while the command waited for the sync lock; run it again")
		}
		return nil
	}
}

func cmdSyncMulti(ctx context.Context, cfg config.Config, driveSelector string, jsonOut bool) {
	if driveSelector != "" || !cfg.IsMultiDrive() {
		m, _ := requireDrive(cfg, driveSelector)
		sum, api, err := syncSingleMount(ctx, cfg, m)
		if err != nil {
			die(err)
		}
		maybeHintUpgrade(api)
		if jsonOut {
			printJSON(sum)
			return
		}
		printSyncSummary(m.Dir, sum)
		return
	}

	mounts := cfg.EffectiveMounts()
	if len(mounts) == 0 {
		die(errors.New("no drives mounted (run 'clanker-drive drives ls' and 'clanker-drive drives mount <slug>')"))
	}
	type driveSyncOut struct {
		ID      string         `json:"id"`
		Slug    string         `json:"slug"`
		Dir     string         `json:"dir"`
		Scope   string         `json:"scope,omitempty"`
		Summary kbsync.Summary `json:"summary"`
		Error   string         `json:"error,omitempty"`
	}
	var results []driveSyncOut
	var firstAPI *client.Client
	hadErr := false
	for _, m := range mounts {
		if m.Paused {
			continue
		}
		sum, api, err := syncSingleMount(ctx, cfg, m)
		if firstAPI == nil {
			firstAPI = api
		}
		res := driveSyncOut{
			ID:      m.ID,
			Slug:    m.Slug,
			Dir:     m.Dir,
			Scope:   m.Scope,
			Summary: sum,
		}
		if err != nil {
			res.Error = err.Error()
			hadErr = true
			if !jsonOut {
				fmt.Fprintf(os.Stderr, "error syncing %s (%s): %s\n",
					stripControlChars(m.DisplayName()), stripControlChars(m.Dir), stripControlChars(err.Error()))
			}
		} else if !jsonOut {
			printSyncSummary(m.Dir, sum)
		}
		results = append(results, res)
	}
	if firstAPI != nil {
		maybeHintUpgrade(firstAPI)
	}
	if jsonOut {
		printJSON(map[string]any{"drives": results})
	}
	if hadErr {
		os.Exit(1)
	}
}

func printSyncSummary(dir string, sum kbsync.Summary) {
	fmt.Printf("Synced %s (seq %d): pulled %d, pushed %d, deleted %d",
		dir, sum.LastSeq, sum.Pulled, sum.Pushed, sum.Deleted)
	if sum.Merged > 0 {
		fmt.Printf(", merged %d", sum.Merged)
	}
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
		if len(cfg.EffectiveMounts()) == 0 {
			fmt.Fprintln(os.Stderr, "error: no drives configured (run 'clanker-drive login' or 'clanker-drive init' first)")
			os.Exit(1)
		}
		if err := daemon.InstallService(cfg); err != nil {
			die(err)
		}
		switch state, err := ensureLinger(currentLingerInput(), daemon.EnableLinger); state {
		case lingerStateEnabled:
			fmt.Println("Enabled lingering: sync keeps running after you log out and starts at boot.")
		case lingerStateEnableFailed:
			printLingerNote(os.Stdout, state, err)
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
				"linger":    lingerJSON(currentLingerInput()),
				"status":    st,
			})
			return
		}
		fmt.Printf("Service installed: %v\n", daemon.ServiceInstalled())
		if h := lingerStatusHint(currentLingerInput(), daemon.ServiceInstalled()); h != "" {
			fmt.Println(strings.TrimSpace(h))
		}
		if !ok {
			fmt.Println("Daemon status:     never started")
			return
		}
		stateStr := st.State
		if !running && stateStr != "stopped" {
			stateStr = "not running (stale pid)"
		}
		fmt.Printf("Daemon status:     %s (pid %d)\n", stateStr, st.PID)
		if len(st.Drives) > 0 {
			fmt.Printf("Mounted drives (%d):\n", len(st.Drives))
			for _, ds := range st.Drives {
				scope := ds.Scope
				if scope == "" {
					scope = "rw"
				}
				fmt.Printf("  - %s [%s] %s | %s (seq %d)",
					stripControlChars(ds.Slug), stripControlChars(scope), stripControlChars(ds.State), stripControlChars(ds.Dir), ds.LastSeq)
				if ds.LastError != "" {
					fmt.Printf(" | err: %s", stripControlChars(ds.LastError))
				}
				fmt.Println()
			}
		} else {
			fmt.Printf("Sync dir:          %s (seq %d)\n", st.Dir, st.LastSeq)
		}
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

// planLimitSkipCounts counts skipped files the server refused for plan limits.
func planLimitSkipCounts(skipped map[string]string) (storageFull, tooLarge int) {
	for _, reason := range skipped {
		switch {
		case kbsync.IsStorageFullSkip(reason):
			storageFull++
		case kbsync.IsPlanFileLimitSkip(reason):
			tooLarge++
		}
	}
	return storageFull, tooLarge
}

// planLimitSkipLines renders the status summary for plan-limit skips.
func planLimitSkipLines(skipped map[string]string) []string {
	full, tooLarge := planLimitSkipCounts(skipped)
	var lines []string
	if full > 0 {
		lines = append(lines, fmt.Sprintf("%d %s not uploaded: storage full (upgrade or free space)", full, plural(full, "file", "files")))
	}
	if tooLarge > 0 {
		lines = append(lines, fmt.Sprintf("%d %s not uploaded: larger than your plan's file size limit", tooLarge, plural(tooLarge, "file", "files")))
	}
	return lines
}

func cmdStatusMulti(ctx context.Context, cfg config.Config, driveSelector string, jsonOut bool) {
	if driveSelector != "" {
		m, _ := requireDrive(cfg, driveSelector)
		cmdStatusSingle(ctx, scopedDriveConfig(cfg, m), cfg.StateDir, jsonOut)
		return
	}
	if !cfg.IsMultiDrive() {
		cmdStatusSingle(ctx, cfg, cfg.StateDir, jsonOut)
		return
	}

	st, hasStatus := daemon.ReadStatus(cfg.StateDir)
	running := hasStatus && st.State != "stopped" && daemon.IsPIDAlive(st.PID)
	mounts := cfg.EffectiveMounts()

	type mountStatus struct {
		ID                 string              `json:"id"`
		Slug               string              `json:"slug"`
		Name               string              `json:"name,omitempty"`
		Role               string              `json:"role,omitempty"`
		Scope              string              `json:"scope,omitempty"`
		IsShared           bool                `json:"is_shared,omitempty"`
		Paused             bool                `json:"paused,omitempty"`
		Dir                string              `json:"dir"`
		URL                string              `json:"url"`
		LocalSeq           int64               `json:"local_seq"`
		TrackedFiles       int                 `json:"tracked_files"`
		UnpushedLocalEdits int                 `json:"unpushed_local_edits,omitempty"`
		Conflicts          []string            `json:"conflicts,omitempty"`
		DaemonDrive        *daemon.DriveStatus `json:"daemon_drive,omitempty"`
	}
	var outMounts []mountStatus
	for _, m := range mounts {
		dStateDir := cfg.DriveStateDir(m)
		man, _ := kbsync.LoadManifest(dStateDir)
		var conflicts []string
		unpushedRO := 0
		isRO := m.IsReadOnly()
		var daemonDrive *daemon.DriveStatus
		if hasStatus {
			if ds, ok := st.Drives[config.SanitizeDriveKey(m.ID, m.Slug)]; ok {
				cp := ds
				daemonDrive = &cp
				if strings.EqualFold(ds.Scope, "ro") {
					isRO = true
				}
			}
		}
		if _, err := os.Stat(m.Dir); err == nil {
			if eng, err := kbsync.NewEngine(nil, m.Dir, dStateDir, cfg.Device); err == nil {
				conflicts = eng.ListConflicts()
				if isRO {
					unpushedRO = eng.CountUnpushedLocalEdits()
				}
			}
		}
		ms := mountStatus{
			ID:                 m.ID,
			Slug:               m.Slug,
			Name:               m.Name,
			Role:               m.Role,
			Scope:              m.Scope,
			IsShared:           m.IsShared,
			Paused:             m.Paused,
			Dir:                m.Dir,
			URL:                m.URL,
			LocalSeq:           man.LastSeq,
			TrackedFiles:       len(man.Files),
			UnpushedLocalEdits: unpushedRO,
			Conflicts:          conflicts,
			DaemonDrive:        daemonDrive,
		}
		outMounts = append(outMounts, ms)
	}

	if jsonOut {
		printJSON(map[string]any{
			"version":          version,
			"root_dir":         cfg.EffectiveRootDir(),
			"daemon_installed": daemon.ServiceInstalled(),
			"daemon_linger":    lingerJSON(currentLingerInput()),
			"daemon_running":   running,
			"daemon_status":    st,
			"drives":           outMounts,
		})
		return
	}

	fmt.Printf("clanker-drive v%s | root: %s | %d mounted drive(s)\n", version, cfg.EffectiveRootDir(), len(outMounts))
	fmt.Println(daemonStatusLine(running, st, daemon.ServiceInstalled(), len(cfg.EffectiveMounts()) > 0))
	if h := lingerStatusHint(currentLingerInput(), daemon.ServiceInstalled()); h != "" {
		fmt.Println(h)
	}
	for _, ms := range outMounts {
		scope := ms.Scope
		if scope == "" {
			scope = "rw"
		}
		label := ms.Slug
		if ms.IsShared {
			label = "shared/" + label
		}
		dState := "idle"
		if ms.Paused {
			dState = "paused"
		} else if ms.DaemonDrive != nil {
			dState = ms.DaemonDrive.State
		}
		fmt.Printf("  %-22s [%s] %-12s seq %-6d (%d files)  %s\n",
			stripControlChars(label), stripControlChars(scope), stripControlChars(dState), ms.LocalSeq, ms.TrackedFiles, stripControlChars(ms.Dir))
		if ms.UnpushedLocalEdits > 0 {
			fmt.Printf("    read-only: %d local edit(s) not pushed to server\n", ms.UnpushedLocalEdits)
		}
		if ms.DaemonDrive != nil && ms.DaemonDrive.LastError != "" {
			fmt.Printf("    error: %s\n", stripControlChars(ms.DaemonDrive.LastError))
		}
		if ms.DaemonDrive != nil {
			for _, line := range planLimitSkipLines(ms.DaemonDrive.SkippedFiles) {
				fmt.Printf("    %s\n", line)
			}
		}
		for _, c := range ms.Conflicts {
			fmt.Printf("    conflict: %s\n", stripControlChars(c))
		}
	}
}

// daemonStatusLine renders the "daemon:" line of 'clanker-drive status', pointing at
// 'daemon install' when drives are mounted but nothing would ever sync them in the background.
func daemonStatusLine(running bool, st daemon.Status, installed, hasMounts bool) string {
	switch {
	case running:
		return fmt.Sprintf("daemon: running (%s, pid %d)", st.State, st.PID)
	case !installed && hasMounts:
		return fmt.Sprintf("daemon: not installed → run '%s'", daemonInstallCmd)
	default:
		return fmt.Sprintf("daemon: stopped (service installed: %v)", installed)
	}
}

func cmdStatusSingle(ctx context.Context, cfg config.Config, daemonStateDir string, jsonOut bool) {
	st, hasStatus := daemon.ReadStatus(daemonStateDir)
	running := hasStatus && st.State != "stopped" && daemon.IsPIDAlive(st.PID)
	m, _ := kbsync.LoadManifest(cfg.StateDir)

	var conflicts []string
	var statusEng *kbsync.Engine
	if _, err := os.Stat(cfg.Dir); err == nil {
		if eng, err := kbsync.NewEngine(nil, cfg.Dir, cfg.StateDir, cfg.Device); err == nil {
			statusEng = eng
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

	paused := len(cfg.Drives) == 1 && cfg.Drives[0].Paused
	movedToCloud := false
	if !cfg.IsMultiDrive() && cfg.Dir != "" {
		if info, err := os.Lstat(filepath.Join(cfg.Dir, movedNoteName)); err == nil && info.Mode().IsRegular() {
			movedToCloud = true
		}
	}
	unpushedRO := 0
	isRO := (serverHealth != nil && strings.EqualFold(serverHealth.Scope, "ro")) ||
		(len(cfg.Drives) == 1 && cfg.Drives[0].IsReadOnly())
	if isRO && statusEng != nil {
		unpushedRO = statusEng.CountUnpushedLocalEdits()
	}

	if jsonOut {
		out := map[string]any{
			"version":          version,
			"dir":              cfg.Dir,
			"url":              cfg.URL,
			"local_seq":        m.LastSeq,
			"tracked_files":    len(m.Files),
			"daemon_installed": daemon.ServiceInstalled(),
			"daemon_linger":    lingerJSON(currentLingerInput()),
			"daemon_running":   running,
			"daemon_status":    st,
			"conflicts":        conflicts,
			"server_health":    serverHealth,
			"server_error":     serverErr,
		}
		if paused {
			out["paused"] = true
		}
		if unpushedRO > 0 {
			out["unpushed_local_edits"] = unpushedRO
		}
		if movedToCloud {
			out["moved_to_cloud"] = true
		}
		if full, tooLarge := planLimitSkipCounts(st.SkippedFiles); full+tooLarge > 0 {
			out["not_uploaded_storage_full"] = full
			out["not_uploaded_file_too_large"] = tooLarge
		}
		printJSON(out)
		return
	}

	if movedToCloud {
		fmt.Println("This drive moved to Clanker Drive Cloud. Run `clanker-drive login` to switch this device.")
	}
	fmt.Printf("clanker-drive v%s | dir: %s | local seq: %d (%d tracked files)\n",
		version, cfg.Dir, m.LastSeq, len(m.Files))
	if paused {
		fmt.Printf("drive: paused (run 'clanker-drive drives resume %s' to resume syncing)\n",
			stripControlChars(cfg.Drives[0].DisplayName()))
	}
	fmt.Println(daemonStatusLine(running, st, daemon.ServiceInstalled(), len(cfg.EffectiveMounts()) > 0))
	if h := lingerStatusHint(currentLingerInput(), daemon.ServiceInstalled()); h != "" {
		fmt.Println(h)
	}
	if unpushedRO > 0 {
		fmt.Printf("read-only: %d local edit(s) not pushed to server\n", unpushedRO)
	}
	if serverHealth != nil {
		blobInfo := "blobs: disabled (UTF-8 <= 2 MiB)"
		if serverHealth.BlobStorage {
			if serverHealth.DirectUpload {
				blobInfo = fmt.Sprintf("blobs: direct R2 (max %s)", humanBytes(serverHealth.MaxFileBytes))
			} else {
				blobInfo = fmt.Sprintf("blobs: enabled (max %s)", humanBytes(serverHealth.MaxFileBytes))
			}
		}
		fmt.Printf("server: ok | %d live files (%d inline, %d r2), seq %d, %s, %d versions, %d ws clients | %s | DO SQLite: %s\n",
			serverHealth.LiveFiles, serverHealth.InlineFiles, serverHealth.R2Files,
			serverHealth.LatestSeq, humanBytes(serverHealth.TotalBytes),
			serverHealth.VersionsCount, serverHealth.ConnectedClients,
			blobInfo, humanBytes(serverHealth.DBSizeBytes))
	} else if serverErr != "" {
		fmt.Printf("server: unreachable (%s)\n", serverErr)
	}
	if len(conflicts) > 0 {
		fmt.Printf("conflicts (%d):\n", len(conflicts))
		for _, c := range conflicts {
			fmt.Printf("  %s\n", c)
		}
		fmt.Println("  (run 'clanker-drive conflicts' to inspect or resolve)")
	}
	if hasStatus {
		for _, line := range planLimitSkipLines(st.SkippedFiles) {
			fmt.Println(line)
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
	flagArgs, posArgs, subJSON := splitArgs(args, nil, map[string]bool{"l": true, "long": true}, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("ls", flag.ExitOnError)
	longShort := fs.Bool("l", false, "Long listing with size and type")
	longFlag := fs.Bool("long", false, "Long listing with size and type")
	_ = fs.Parse(flagArgs)
	longMode := *longShort || *longFlag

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
		if longMode {
			ct := f.ContentType
			if ct == "" {
				ct = "text/plain"
			}
			ctShort := strings.Split(ct, ";")[0]
			storage := f.Storage
			if storage == "" {
				storage = "inline"
			}
			actor := stripControlChars(f.UpdatedBy)
			if actor != "" {
				fmt.Printf("seq %-6d %-6s %9s  %-24s  %s  (%s)  %s\n",
					f.Seq, storage, humanBytes(f.Size), ctShort, f.UpdatedAt, actor, f.Path)
			} else {
				fmt.Printf("seq %-6d %-6s %9s  %-24s  %s  %s\n",
					f.Seq, storage, humanBytes(f.Size), ctShort, f.UpdatedAt, f.Path)
			}
		} else {
			fmt.Println(f.Path)
		}
	}
}

func cmdRead(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(args, map[string]bool{"o": true, "out": true}, nil, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("read", flag.ExitOnError)
	outShort := fs.String("o", "", "Write file bytes to local path")
	outFlag := fs.String("out", "", "Write file bytes to local path")
	_ = fs.Parse(flagArgs)
	outPath := *outFlag
	if outPath == "" {
		outPath = *outShort
	}

	var path string
	if len(posArgs) > 0 {
		path = posArgs[0]
	} else if fs.NArg() > 0 {
		path = fs.Arg(0)
	}
	if path == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive read <path> [-o|--out FILE]")
		os.Exit(2)
	}
	rec, err := api.GetFile(ctx, path)
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(rec)
		return
	}
	if outPath != "" {
		if err := writeRecordToFile(ctx, api, rec, nil, outPath); err != nil {
			die(err)
		}
		fmt.Fprintf(os.Stderr, "Wrote %s (%s) to %s\n", rec.Path, humanBytes(rec.Size), outPath)
		return
	}
	if !rec.IsR2() {
		fmt.Print(rec.Content)
		if len(rec.Content) > 0 && !strings.HasSuffix(rec.Content, "\n") && isStdoutTTY() {
			fmt.Println()
		}
		return
	}
	if !isLikelyTextContentType(rec.ContentType) && isStdoutTTY() {
		die(fmt.Errorf("binary file (%s, %s); pass --out <file> or redirect stdout", rec.ContentType, humanBytes(rec.Size)))
	}
	caps, _ := api.Capabilities(ctx)
	maxDown := max(caps.MaxFileBytes, rec.Size)
	n, actualHash, err := api.DownloadBlob(ctx, rec.Hash, os.Stdout, maxDown)
	if err != nil {
		die(err)
	}
	if !strings.EqualFold(rec.Hash, actualHash) {
		die(fmt.Errorf("sha256 mismatch while reading %q (got %s, expected %s)", rec.Path, actualHash, rec.Hash))
	}
	if n > 0 && isLikelyTextContentType(rec.ContentType) && isStdoutTTY() {
		fmt.Println()
	}
}

func writeRecordToFile(ctx context.Context, api *client.Client, rec client.FileRecord, _ *int64, outPath string) error {
	if !rec.IsR2() {
		if rec.Hash != "" {
			sum := sha256.Sum256([]byte(rec.Content))
			actual := hex.EncodeToString(sum[:])
			if !strings.EqualFold(rec.Hash, actual) {
				return fmt.Errorf("sha256 mismatch for inline file %q (expected %s, got %s)", rec.Path, rec.Hash, actual)
			}
		}
		return writeStreamToFileAtomic(outPath, func(w io.Writer) error {
			_, err := w.Write([]byte(rec.Content))
			return err
		})
	}
	caps, _ := api.Capabilities(ctx)
	maxDown := max(caps.MaxFileBytes, rec.Size)
	if caps.DirectUpload && rec.Size > caps.DirectUploadThresholdBytes {
		hashLower := strings.ToLower(rec.Hash)
		if len(hashLower) != 64 {
			return fmt.Errorf("invalid blob sha256 hash %q", rec.Hash)
		}
		for i := 0; i < len(hashLower); i++ {
			c := hashLower[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				return fmt.Errorf("invalid blob sha256 hash %q", rec.Hash)
			}
		}
		dir := filepath.Dir(outPath)
		if dir != "" && dir != "." {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				return err
			}
		}
		nameTag := kbsync.SHA256Hex([]byte(filepath.Base(outPath)))[:8]
		stagePath := filepath.Join(dir, ".cd-tmp-dl-"+hashLower[:16]+"-"+nameTag+".part")
		if existingInfo, lErr := os.Lstat(stagePath); lErr == nil {
			if existingInfo.Mode()&os.ModeSymlink != 0 || !existingInfo.Mode().IsRegular() {
				return fmt.Errorf("refusing to write resumable staging file through symlink/non-regular %q", stagePath)
			}
		} else if !errors.Is(lErr, os.ErrNotExist) {
			return lErr
		}
		f, err := os.OpenFile(stagePath, os.O_CREATE|os.O_RDWR, 0o600)
		if err != nil {
			return err
		}
		lstatInfo, lErr := os.Lstat(stagePath)
		fstatInfo, fErr := f.Stat()
		if lErr != nil || fErr != nil || lstatInfo.Mode()&os.ModeSymlink != 0 || !fstatInfo.Mode().IsRegular() || !os.SameFile(lstatInfo, fstatInfo) {
			_ = f.Close()
			return fmt.Errorf("refusing to write resumable staging file through changed/symlink %q", stagePath)
		}
		n, actualHash, dlErr := api.DownloadBlobResumable(ctx, hashLower, rec.Size, f, true, maxDown)
		if dlErr != nil {
			_ = f.Close()
			var apiErr *client.APIError
			if errors.As(dlErr, &apiErr) && (apiErr.Status == 404 || apiErr.Status == 410) {
				_ = os.Remove(stagePath)
			}
			return dlErr
		}
		if !strings.EqualFold(hashLower, actualHash) {
			_ = f.Close()
			return fmt.Errorf("sha256 mismatch (expected %s, got %s)", rec.Hash, actualHash)
		}
		if rec.Size >= 0 && n != rec.Size {
			_ = f.Close()
			return fmt.Errorf("size mismatch (expected %d, got %d)", rec.Size, n)
		}
		if err := f.Sync(); err != nil {
			_ = f.Close()
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
		return os.Rename(stagePath, outPath)
	}
	return writeStreamToFileAtomic(outPath, func(w io.Writer) error {
		n, actualHash, err := api.DownloadBlob(ctx, rec.Hash, w, maxDown)
		if err != nil {
			return err
		}
		if !strings.EqualFold(rec.Hash, actualHash) {
			return fmt.Errorf("sha256 mismatch (expected %s, got %s)", rec.Hash, actualHash)
		}
		if rec.Size >= 0 && n != rec.Size {
			return fmt.Errorf("size mismatch (expected %d, got %d)", rec.Size, n)
		}
		return nil
	})
}

type writeInput struct {
	inlineBytes []byte // non-nil only if <= InlineMaxBytes && valid UTF-8
	spoolPath   string // temp file to remove if created
	filePath    string // regular file path to stream from (either --file or spoolPath)
	size        int64
	hash        string
	isUTF8      bool
	contentType string
}

func (w *writeInput) cleanup() {
	if w.spoolPath != "" {
		_ = os.Remove(w.spoolPath)
		w.spoolPath = ""
	}
}

func prepareWriteInput(remotePath, localFile, explicitCT, spoolDir string, maxFileBytes, inlineMaxBytes int64) (*writeInput, error) {
	if maxFileBytes <= 0 {
		maxFileBytes = kbsync.MaxFileBytes
	}
	if inlineMaxBytes <= 0 {
		inlineMaxBytes = kbsync.InlineMaxBytes
	}
	// If localFile is a regular file, hash it directly from disk in O(1) RAM.
	if localFile != "" {
		info, err := os.Stat(localFile)
		if err != nil {
			return nil, err
		}
		if info.Mode().IsRegular() {
			if info.Size() > maxFileBytes {
				return nil, fmt.Errorf("input exceeds maximum file size (%d bytes)", maxFileBytes)
			}
			f, err := os.Open(localFile)
			if err != nil {
				return nil, err
			}
			defer f.Close()
			h := sha256.New()
			chunk := make([]byte, 32*1024)
			inlineBuf := []byte{}
			keepInline := true
			sniff := make([]byte, 0, 512)
			var total int64
			for {
				n, rErr := f.Read(chunk)
				if n > 0 {
					part := chunk[:n]
					total += int64(n)
					if total > maxFileBytes {
						return nil, fmt.Errorf("input exceeds maximum file size (%d bytes)", maxFileBytes)
					}
					_, _ = h.Write(part)
					if len(sniff) < 512 {
						need := min(512-len(sniff), len(part))
						sniff = append(sniff, part[:need]...)
					}
					if keepInline {
						if total <= inlineMaxBytes {
							inlineBuf = append(inlineBuf, part...)
						} else {
							inlineBuf = nil
							keepInline = false
						}
					}
				}
				if rErr == io.EOF {
					break
				}
				if rErr != nil {
					return nil, rErr
				}
			}
			isUTF8 := keepInline && utf8.Valid(inlineBuf)
			if !isUTF8 {
				inlineBuf = nil
			}
			ct := explicitCT
			if ct == "" {
				ct = kbsync.DetectContentType(remotePath, sniff, isUTF8)
			}
			return &writeInput{
				inlineBytes: inlineBuf,
				filePath:    localFile,
				size:        total,
				hash:        hex.EncodeToString(h.Sum(nil)),
				isUTF8:      isUTF8,
				contentType: ct,
			}, nil
		}
	}

	// Reading from stdin or non-regular file (FIFO / process substitution):
	// buffer up to inlineMaxBytes+1; if small UTF-8, keep in RAM; otherwise spool to persistent disk.
	var r io.Reader = os.Stdin
	if localFile != "" {
		f, err := os.Open(localFile)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		r = f
	}
	head, err := io.ReadAll(io.LimitReader(r, inlineMaxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(head)) <= inlineMaxBytes && utf8.Valid(head) {
		ct := explicitCT
		if ct == "" {
			sniff := head
			if len(sniff) > 512 {
				sniff = sniff[:512]
			}
			ct = kbsync.DetectContentType(remotePath, sniff, true)
		}
		return &writeInput{
			inlineBytes: head,
			size:        int64(len(head)),
			hash:        kbsync.SHA256Hex(head),
			isUTF8:      true,
			contentType: ct,
		}, nil
	}

	// Spool to persistent disk (<StateDir>/tmp when available) capped at maxFileBytes+1.
	if spoolDir != "" {
		_ = os.MkdirAll(spoolDir, 0o700)
	}
	tmp, err := os.CreateTemp(spoolDir, "clanker-drive-stdin-*")
	if err != nil {
		return nil, err
	}
	spoolPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = tmp.Close()
			_ = os.Remove(spoolPath)
		}
	}()
	h := sha256.New()
	if _, err := tmp.Write(head); err != nil {
		return nil, err
	}
	_, _ = h.Write(head)
	total := int64(len(head))
	remLimit := maxFileBytes - total + 1
	if remLimit > 0 {
		buf := make([]byte, 32*1024)
		n, copyErr := io.CopyBuffer(io.MultiWriter(tmp, h), io.LimitReader(r, remLimit), buf)
		if copyErr != nil {
			return nil, copyErr
		}
		total += n
	}
	if total > maxFileBytes {
		return nil, fmt.Errorf("input exceeds maximum file size (%d bytes)", maxFileBytes)
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	cleanupTmp = false
	sniff := head
	if len(sniff) > 512 {
		sniff = sniff[:512]
	}
	ct := explicitCT
	if ct == "" {
		ct = kbsync.DetectContentType(remotePath, sniff, false)
	}
	return &writeInput{
		spoolPath:   spoolPath,
		filePath:    spoolPath,
		size:        total,
		hash:        hex.EncodeToString(h.Sum(nil)),
		isUTF8:      false,
		contentType: ct,
	}, nil
}

func cmdWrite(ctx context.Context, cfg config.Config, api *client.Client, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(
		args,
		map[string]bool{"file": true, "base-seq": true, "content-type": true},
		map[string]bool{"force": true},
		false,
	)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("write", flag.ExitOnError)
	fileFlag := fs.String("file", "", "Read content from local file instead of stdin")
	forceFlag := fs.Bool("force", false, "Overwrite without version check")
	baseSeqFlag := fs.Int64("base-seq", -1, "Expected base seq for optimistic locking")
	ctFlag := fs.String("content-type", "", "Optional MIME Content-Type override")
	_ = fs.Parse(flagArgs)

	var path string
	if len(posArgs) > 0 {
		path = posArgs[0]
	} else if fs.NArg() > 0 {
		path = fs.Arg(0)
	}
	if path == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive write <path> [--file F] [--force] [--base-seq N] [--content-type MIME]")
		os.Exit(2)
	}

	caps, _ := api.Capabilities(ctx)
	spoolDir := ""
	if cfg.StateDir != "" {
		spoolDir = filepath.Join(cfg.StateDir, "tmp")
	}
	in, err := prepareWriteInput(path, *fileFlag, *ctFlag, spoolDir, caps.MaxFileBytes, caps.InlineMaxBytes)
	if err != nil {
		die(err)
	}
	fail := func(e error) {
		in.cleanup()
		die(e)
	}

	var baseSeq *int64
	if *baseSeqFlag >= 0 {
		v := *baseSeqFlag
		baseSeq = &v
	}

	var rec client.FileRecord
	if in.isUTF8 && in.inlineBytes != nil {
		rec, err = api.PutFileWithType(ctx, path, string(in.inlineBytes), in.contentType, baseSeq, *forceFlag)
	} else if caps.DirectUpload && in.size > caps.DirectUploadThresholdBytes {
		f, openErr := os.Open(in.filePath)
		if openErr != nil {
			fail(openErr)
		}
		rec, err = api.UploadFileDirect(ctx, client.DirectUploadOptions{
			Path:        path,
			File:        f,
			Size:        in.size,
			Hash:        in.hash,
			ContentType: in.contentType,
			BaseSeq:     baseSeq,
			Force:       *forceFlag,
			StateDir:    cfg.StateDir,
		})
		_ = f.Close()
	} else {
		// Try 0-byte dedup commit first before streaming bytes through Worker.
		rec, err = api.CommitBlob(ctx, path, in.hash, in.size, in.contentType, baseSeq, *forceFlag)
		var apiErr *client.APIError
		if err != nil && errors.As(err, &apiErr) && apiErr.Status == 404 && apiErr.Code == "blob_missing" {
			f, openErr := os.Open(in.filePath)
			if openErr != nil {
				fail(openErr)
			}
			rec, err = api.PutFileRaw(ctx, path, io.LimitReader(f, in.size), in.size, in.hash, in.contentType, baseSeq, *forceFlag)
			_ = f.Close()
		}

		// Graceful zero-R2 fallback for 256 KiB..2 MiB valid UTF-8 text.
		if err != nil && errors.As(err, &apiErr) && apiErr.Status == 501 && apiErr.Code == "blob_storage_not_configured" && in.size <= kbsync.LegacyInlineMaxBytes {
			if raw, rErr := os.ReadFile(in.filePath); rErr == nil && utf8.Valid(raw) {
				rec, err = api.PutFileWithType(ctx, path, string(raw), in.contentType, baseSeq, *forceFlag)
			}
		}
	}
	in.cleanup()
	if err != nil {
		die(err)
	}
	if jsonOut {
		printJSON(rec)
		return
	}
	fmt.Printf("Wrote %s (seq %d, %s)\n", rec.Path, rec.Seq, humanBytes(rec.Size))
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
		snippet := h.Snippet
		if snippet == "" && h.Storage == "r2" {
			ct := strings.Split(h.ContentType, ";")[0]
			if ct == "" {
				ct = "application/octet-stream"
			}
			snippet = fmt.Sprintf("[%s, %s]", ct, humanBytes(h.Size))
		}
		fmt.Printf("%s\n  %s\n", h.Path, snippet)
	}
}

func cmdHistory(ctx context.Context, api *client.Client, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(args, map[string]bool{"seq": true, "o": true, "out": true}, nil, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("history", flag.ExitOnError)
	seqFlag := fs.Int64("seq", -1, "Read specific version seq")
	outShort := fs.String("o", "", "Write snapshot bytes to local file")
	outFlag := fs.String("out", "", "Write snapshot bytes to local file")
	_ = fs.Parse(flagArgs)
	outPath := *outFlag
	if outPath == "" {
		outPath = *outShort
	}

	var path string
	if len(posArgs) > 0 {
		path = posArgs[0]
	} else if fs.NArg() > 0 {
		path = fs.Arg(0)
	}
	if path == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive history <path> [--seq N] [-o|--out FILE]")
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
		if resp.Version.Deleted {
			die(fmt.Errorf("seq %d is a delete tombstone", resp.Version.Seq))
		}
		if outPath != "" {
			if err := writeRecordToFile(ctx, api, *resp.Version, seq, outPath); err != nil {
				die(err)
			}
			fmt.Fprintf(os.Stderr, "Wrote %s@seq=%d (%s) to %s\n", resp.Version.Path, resp.Version.Seq, humanBytes(resp.Version.Size), outPath)
			return
		}
		if !resp.Version.IsR2() {
			fmt.Print(resp.Version.Content)
			if len(resp.Version.Content) > 0 && !strings.HasSuffix(resp.Version.Content, "\n") && isStdoutTTY() {
				fmt.Println()
			}
			return
		}
		if !isLikelyTextContentType(resp.Version.ContentType) && isStdoutTTY() {
			die(fmt.Errorf("binary snapshot (%s, %s); pass --out <file> or redirect stdout", resp.Version.ContentType, humanBytes(resp.Version.Size)))
		}
		caps, _ := api.Capabilities(ctx)
		maxDown := max(caps.MaxFileBytes, resp.Version.Size)
		n, actualHash, err := api.DownloadBlob(ctx, resp.Version.Hash, os.Stdout, maxDown)
		if err != nil {
			die(err)
		}
		if !strings.EqualFold(resp.Version.Hash, actualHash) {
			die(fmt.Errorf("sha256 mismatch while reading history snapshot (expected %s, got %s)", resp.Version.Hash, actualHash))
		}
		if n > 0 && isLikelyTextContentType(resp.Version.ContentType) && isStdoutTTY() {
			fmt.Println()
		}
		return
	}
	for _, v := range resp.Versions {
		tag := "write"
		if v.Deleted {
			tag = "delete"
		}
		ctShort := strings.Split(v.ContentType, ";")[0]
		if ctShort == "" {
			ctShort = "text/plain"
		}
		fmt.Printf("seq %-6d %-6s %9s  %-22s  %s  (%s)\n", v.Seq, tag, humanBytes(v.Size), ctShort, v.UpdatedAt, stripControlChars(v.UpdatedBy))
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
	rec, err := api.RestoreFile(ctx, path, seq)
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

	// Update skill files alongside binary upgrade.
	skillUpdated := updateSkillFiles(ctx, api, config.SkillDirs())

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

const (
	maxSkillFiles      = 64
	maxTotalSkillBytes = 4 * 1024 * 1024
)

func isSafeSkillRelPath(rel string) bool {
	if rel == "" || len(rel) > kbsync.MaxPathBytes || strings.HasPrefix(rel, "/") || strings.Contains(rel, `\`) || hasControlChars(rel) {
		return false
	}
	if !filepath.IsLocal(filepath.FromSlash(rel)) {
		return false
	}
	for _, part := range strings.Split(rel, "/") {
		if part == "" || part == "." || part == ".." || strings.HasPrefix(part, ".") || len(part) > kbsync.MaxBasenameBytes {
			return false
		}
		if kbsync.IsInvalidCrossOSSegment(part) {
			return false
		}
	}
	return true
}

func writeSkillFileAtomic(skillDir, rel string, data []byte) bool {
	if !isSafeSkillRelPath(rel) {
		return false
	}
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		return false
	}
	root, err := os.OpenRoot(skillDir)
	if err != nil {
		return false
	}
	defer root.Close()

	osRel := filepath.FromSlash(rel)
	parent := filepath.Dir(osRel)
	if parent != "." {
		if err := root.MkdirAll(parent, 0o755); err != nil {
			return false
		}
	}

	tmpName := fmt.Sprintf(".skill-tmp-%d-%d", os.Getpid(), time.Now().UnixNano())
	tmpRel := tmpName
	if parent != "." {
		tmpRel = filepath.Join(parent, tmpName)
	}
	stmp, err := root.OpenFile(tmpRel, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return false
	}
	_, wErr := stmp.Write(data)
	sErr := stmp.Sync()
	_ = stmp.Chmod(0o644)
	cErr := stmp.Close()
	if wErr == nil && sErr == nil && cErr == nil && root.Rename(tmpRel, osRel) == nil {
		return true
	}
	_ = root.Remove(tmpRel)
	return false
}

// writeSkillFileToAll writes one skill file into every skill dir. The first
// dir is required and decides the result; the rest are best-effort copies, and
// one that fails is dropped from *skillDirs so later files skip it too.
func writeSkillFileToAll(skillDirs *[]string, rel string, data []byte) bool {
	dirs := *skillDirs
	if len(dirs) == 0 || !writeSkillFileAtomic(dirs[0], rel, data) {
		return false
	}
	kept := dirs[:1]
	for _, dir := range dirs[1:] {
		if writeSkillFileAtomic(dir, rel, data) {
			kept = append(kept, dir)
		}
	}
	*skillDirs = kept
	return true
}

func updateSkillFiles(ctx context.Context, api *client.Client, skillDirs []string) bool {
	sCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	files, err := api.ListSkillFiles(sCtx)
	if err != nil || len(files) == 0 {
		// Fall back to legacy single-file /skill endpoint for older servers.
		skillBytes, dlErr := api.DownloadSkill(sCtx)
		if dlErr != nil {
			return false
		}
		return writeSkillFileToAll(&skillDirs, "SKILL.md", skillBytes)
	}

	seen := make(map[string]bool, len(files))
	unique := make([]string, 0, len(files))
	for _, rel := range files {
		if !isSafeSkillRelPath(rel) {
			return false
		}
		if seen[rel] {
			continue
		}
		seen[rel] = true
		unique = append(unique, rel)
		if len(unique) > maxSkillFiles {
			return false
		}
	}
	if len(unique) == 0 {
		return false
	}

	var totalBytes int64
	updated := 0
	for _, rel := range unique {
		data, dlErr := api.DownloadSkillFile(sCtx, rel)
		if dlErr != nil {
			return false
		}
		totalBytes += int64(len(data))
		if totalBytes > maxTotalSkillBytes {
			return false
		}
		if !writeSkillFileToAll(&skillDirs, rel, data) {
			return false
		}
		updated++
	}
	return updated == len(unique)
}

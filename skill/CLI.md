# Clanker Drive CLI

Use the `clanker-drive` CLI when `~/clanker-drive` is not present locally (stateless/remote machines, containers, CI), or for multi-drive management, version history, restores, sync status, and daemon management.

The CLI is self-documenting — run `clanker-drive --help` or `clanker-drive <cmd> --help` for full flags, env vars, and examples.

## Quick Commands

```sh
clanker-drive drives [ls|mount|unmount|pause|resume] # manage mounts (--all, or --url/--token)
clanker-drive where [--drive <slug>]                # print a drive's local folder (default: home drive)
clanker-drive ls [prefix] [-l]                      # list files
clanker-drive search "<query>" [--prefix P]         # full-text (text) + path (binaries)
clanker-drive read <path> [-o FILE]                 # print text or download binary
clanker-drive write <path> [--file F] [--force]     # write from stdin or local file
clanker-drive patch <path> --old A --new B          # targeted unique string replace (inline text)
clanker-drive mv <from> <to>                        # atomic rename / move
clanker-drive rm <path>                             # soft-delete (recoverable via history)
clanker-drive history <path> [--seq N] [-o FILE]    # list versions or inspect snapshot
clanker-drive restore <path> --seq N                # restore version or undelete
clanker-drive export <dir> [--verify]               # export the drive with its full history (resumable)
clanker-drive conflicts [ls|diff|resolve]           # list, diff, and resolve .conflict-* files
clanker-drive status                                # sync/daemon state, conflicts, server health
clanker-drive daemon install                        # background live sync (launchd/systemd/Scheduled Task)
```

## Key Pointers

- **JSON output:** Pass `--json` before or after any subcommand.
- **Exit codes:** `0` ok, `1` error, `2` usage, `3` conflict (`409`, e.g. stale `--base-seq` or case collision).
- **Binary files:** Use `read -o <file>` to download and `write --file <file>` to upload.
- **Safe edits:** `patch` requires `--old` to match uniquely; `write`/`patch` accept `--base-seq N` for optimistic locking.
- **Multi-drive & read-only:** Pass `--drive <slug|id>` (e.g. `--drive shared/team`) or run inside a mounted drive's folder to auto-select it. Don't hard-code folder layouts; `clanker-drive where --drive <slug>` prints where a drive is synced. Read-only (`ro`) mounts pull cleanly and reject CLI write commands.
- **Setup:** `clanker-drive login` installs the background sync service only in an interactive terminal; from an agent (no TTY / `--json`) it prints `clanker-drive daemon install` and reports `daemon.action`/`daemon.hint` in JSON instead. `--no-daemon` opts out. For a self-hosted drive, `clanker-drive login --url <drive URL>` signs in the same way: the user approves the code in the drive's web app.
- **Storage full:** `status` reports "N files not uploaded: storage full"; the rest of the drive keeps syncing. Tell the user to upgrade or free space.
- **Moving from self-hosted:** `clanker-drive login` on each device switches `~/clanker-drive` to the cloud in place. Without a TTY or with `--json` it never guesses: it exits `1` with counts when the folder and cloud drive both changed; re-run with `--existing=merge|cloud|separate` (or `--yes` for a first upload to an empty cloud drive). Ask the user which to pick.
- **Auth & config:** Uses `~/.config/clanker-drive/config.json`, overridden by `CLANKER_DRIVE_URL` and `CLANKER_DRIVE_TOKEN`.

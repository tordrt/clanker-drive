# Clanker Drive CLI

Use the `clanker-drive` CLI when `~/clanker-drive` is not present locally (stateless/remote machines, containers, CI), or for version history, restores, sync status, and daemon management.

The CLI is self-documenting — run `clanker-drive --help` or `clanker-drive <cmd> --help` for full flags, env vars, and examples.

## Quick Commands

```sh
clanker-drive ls [prefix] [-l]                      # list files
clanker-drive search "<query>" [--prefix P]         # full-text (text) + path (binaries)
clanker-drive read <path> [-o FILE]                 # print text or download binary
clanker-drive write <path> [--file F] [--force]     # write from stdin or local file
clanker-drive patch <path> --old A --new B          # targeted unique string replace (inline text)
clanker-drive mv <from> <to>                        # atomic rename / move
clanker-drive rm <path>                             # soft-delete (recoverable via history)
clanker-drive history <path> [--seq N] [-o FILE]    # list versions or inspect snapshot
clanker-drive restore <path> --seq N                # restore version or undelete
clanker-drive conflicts [ls|diff|resolve]           # list, diff, and resolve .conflict-* files
clanker-drive status                                # sync/daemon state, conflicts, server health
```

## Key Pointers

- **JSON output:** Pass `--json` before or after any subcommand.
- **Exit codes:** `0` ok, `1` error, `2` usage, `3` conflict (`409`, e.g. stale `--base-seq` or case collision).
- **Binary files:** Use `read -o <file>` to download and `write --file <file>` to upload.
- **Safe edits:** `patch` requires `--old` to match uniquely; `write`/`patch` accept `--base-seq N` for optimistic locking.
- **Auth & config:** Uses `~/.config/clanker-drive/config.json`, overridden by `CLANKER_DRIVE_URL` and `CLANKER_DRIVE_TOKEN`.

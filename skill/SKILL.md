---
name: clanker-drive
description: Shared cross-device, cross-project drive and knowledge base at ~/clanker-drive (synced normal local folder — use regular file tools directly for routine reads and writes) for notes, data, decisions, research, runbooks, references, tasks, and files of any type that don't belong in a git repo. Load this skill when setting up a new folder or recurring/scheduled agent workflow, reorganizing growing notes, deciding where a note belongs or how to name/structure it (drive hygiene), sharing knowledge across multiple agents, or when you need the stateless `clanker-drive` CLI (if ~/clanker-drive does not exist), multi-drive commands, version history, or conflict resolution.
---

# Clanker Drive

A shared knowledge base and file drive synced across your devices for notes, data, context, references, and files of any type (Markdown, datasets, images, PDFs, binaries, etc.) that don't belong in a git repo.

- **`~/clanker-drive` is your home drive** (or `$CLANKER_DRIVE_DIR`): a normal synced folder, so use regular file tools directly inside it. Other mounted drives live in their own folders; run `clanker-drive drives ls` (or `clanker-drive where --drive <slug>`) to find them. Real-time sync comes from the background daemon: if `clanker-drive status` shows `daemon: not installed`, run `clanker-drive daemon install` (unless the user opted out with `--no-daemon`); until then, run `clanker-drive sync` after editing so other devices see your changes.
- **If `~/clanker-drive/CLANKER-DRIVE-MOVED.md` exists**, this drive moved to Clanker Drive Cloud: tell the user to run `clanker-drive login`, and avoid writing new work there.
- **If `~/clanker-drive` does not exist** (stateless/remote machine) or when managing multiple drives: use the `clanker-drive` CLI (`drives ls`, `ls`, `search`, `read`, `write`, `patch`, `rm`, `mv`, `history`, `restore`, `conflicts`; pass `--drive <slug|id>` when multiple drives are mounted, plus `--json` or `--help`) — see [CLI.md](CLI.md) for full flags and binary/history usage.
- For organization patterns (ad-hoc notes, recurring/scheduled agent state, multi-agent sharing) and keeping the drive clean and conflict-free, see [HYGIENE.md](HYGIENE.md).

---
name: clanker-drive
description: Shared cross-device, cross-project drive and knowledge base at ~/clanker-drive (synced normal local folder — use regular file tools directly) for notes, data, decisions, research, runbooks, references, tasks, and files of any type that don't belong in a git repo. Only load this skill if ~/clanker-drive does not exist (stateless `clanker-drive` CLI) or when you need CLI, version history, or organization/hygiene pointers.
---

# Clanker Drive

A shared knowledge base and file drive synced across your devices for notes, data, context, references, and files of any type (Markdown, datasets, images, PDFs, binaries, etc.) that don't belong in a git repo.

- **If `~/clanker-drive` exists** (or `$CLANKER_DRIVE_DIR` / `$CLANKER_DRIVE_ROOT_DIR`): it's a normal local folder synced in real time across devices (in multi-drive setups, owned drives live under `~/clanker-drive/<slug>/` and shared drives under `~/clanker-drive/shared/<slug>/`). Use your regular file tools directly inside it.
- **If `~/clanker-drive` does not exist** (stateless/remote machine) or when managing multiple drives: use the `clanker-drive` CLI (`drives ls`, `ls`, `search`, `read`, `write`, `patch`, `rm`, `mv`, `history`, `restore`, `conflicts`; pass `--drive <slug|id>` when multiple drives are mounted, plus `--json` or `--help`) — see [CLI.md](CLI.md) for full flags and binary/history usage.
- For tips on keeping the knowledge base clean, useful, and conflict-free, see [HYGIENE.md](HYGIENE.md).

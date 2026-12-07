---
name: clanker-drive
description: Read and update the shared cross-project clanker-drive (~/clanker-drive or `clanker-drive` CLI). Use when asked to check, save to, or update the drive / knowledge base, or when looking up or recording durable project context, notes, tasks, or references across devices.
---

# Shared Clanker Drive (`clanker-drive`)

- **If `~/clanker-drive` exists on this machine:** it is live-synced across all devices by `clanker-drive daemon`. Use your normal file tools (`rg`, `glob`, `read_file`, `edit_file`, `write_file`) directly inside `~/clanker-drive`.
- **If `~/clanker-drive` does not exist (stateless/remote machine):** use the `clanker-drive` CLI (`clanker-drive ls [-l]`, `clanker-drive search "<q>"`, `clanker-drive read <path> [--out F]`, `clanker-drive write <path> [--file F]`, `clanker-drive patch <path> --old "..." --new "..."`, `clanker-drive rm <path>`, `clanker-drive mv <from> <to>`, `clanker-drive history <path> [--seq N] [--out F]`, `clanker-drive restore <path> --seq N`, `clanker-drive conflicts [ls|diff|resolve]`). Add `--json` for machine-readable output.
- Supports Markdown/text notes (inline in DO SQLite, full-text searchable) as well as arbitrary files (images, PDFs, binaries, archives, and multi-GiB files — up to 95 MiB via zero-config R2 Worker streaming, or up to 50 GiB+ via direct presigned/multipart R2 when S3 credentials are configured; use `read --out` / `write --file` for binary/large files). Prefer updating existing notes over duplicating them.

## Sync Conflicts (`.conflict-*` files)

- **Notice:** Run `clanker-drive conflicts [--json]` (auto-detects local `~/clanker-drive` or remote server; pass `--all` to check both) or watch for `*.conflict-*` files in `~/clanker-drive` and `clanker-drive status`.
- **Inspect first:** Run `clanker-drive conflicts diff <path>` (accepts either the `.conflict-*` path or the canonical path) before editing or deleting.
  - If reported `identical`, clean up immediately with `clanker-drive conflicts resolve <conflict-path> --keep canonical`.
- **Reconcile without losing user data:**
  - **Text/Markdown:** Read both versions, merge all substantive edits from both devices into the canonical file, then remove the conflict copy (`clanker-drive conflicts resolve <conflict-path> --keep canonical`, or delete the `.conflict-*` file in `~/clanker-drive`).
  - **Binary or ambiguous conflicts:** Never overwrite or discard blindly. Show the user the conflict metadata (`device`, `timestamp`, `size`, `sha256`) and ask which version to keep, then run `clanker-drive conflicts resolve <conflict-path> --keep canonical|conflict`.
  - **Orphaned conflicts (canonical missing):** Inspect the conflict copy before choosing `--keep conflict` (restore it as canonical) or `--keep delete` (discard it).
- **Safety net:** Every resolved or deleted version remains recoverable via `clanker-drive history <path>` and `clanker-drive restore <path> --seq N`.

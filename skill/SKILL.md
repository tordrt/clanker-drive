---
name: clanker-drive
description: Read and update the shared cross-project clanker-drive (~/clanker-drive or `clanker-drive` CLI). Use when asked to check, save to, or update the drive / knowledge base, or when looking up or recording durable project context, notes, tasks, or references across devices.
---

# Shared Clanker Drive (`clanker-drive`)

- **If `~/clanker-drive` exists on this machine:** it is live-synced across all devices by `clanker-drive daemon`. Use your normal file tools (`rg`, `glob`, `read_file`, `edit_file`, `write_file`) directly inside `~/clanker-drive`.
- **If `~/clanker-drive` does not exist (stateless/remote machine):** use the `clanker-drive` CLI (`clanker-drive ls`, `clanker-drive search "<q>"`, `clanker-drive read <path>`, `clanker-drive write <path>`, `clanker-drive patch <path> --old "..." --new "..."`, `clanker-drive rm <path>`, `clanker-drive mv <from> <to>`, `clanker-drive history <path>`). Add `--json` for machine-readable output.
- Keep notes clear, current, and reasonably organized in Markdown. Prefer updating existing notes over duplicating them, and if you spot a `.conflict-*` file in `~/clanker-drive`, merge the divergent edits and remove the conflict file.

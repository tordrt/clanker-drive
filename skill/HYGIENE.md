# Knowledge Base Hygiene

Practical guidelines for keeping the shared knowledge base and file drive clean, findable, and useful without forcing a rigid folder layout.

## Before Writing

- **Look around first:** List or search what's already there (especially any top-level `README.md` or `INDEX.md` if one exists) so you naturally match whatever conventions the user already uses.
- **Update over duplicate:** Prefer refining or appending to an existing note rather than creating a second note covering the same topic. On longer files, prefer targeted edits (or `clanker-drive patch`) over rewriting from scratch so older context isn't accidentally dropped.

## Notes, Data & Files

- **Any file type is welcome:** Notes, datasets, exports, diagrams, PDFs, screenshots, archives, or other files you want shared across devices and sessions.
- **Link to repos, don't mirror them:** For repo-specific knowledge, reference the repo, file path, commit, or URL rather than copying fast-changing code or docs that will drift.
- **Use explicit dates and timestamps:** Prefer ISO dates (`YYYY-MM-DD`, with time when relevant) over relative phrasing ("yesterday", "recently"), including in filenames when timing is useful context.
- **Make files easy to find:** Start longer notes with a 1–2 line summary and clear headings, cross-link related notes (and keep any existing `README.md`/`INDEX.md` updated), and give non-text/data files descriptive names or a short companion note.

## Structure & Naming

- **Let structure emerge organically:** Avoid over-engineering deep folder hierarchies up front. If an area grows large, a brief index note, restructuring, or a couple of clear subfolders helps future sessions find things without hunting.
- **Keep names clear and cross-OS safe:** Use descriptive, self-explanatory filenames. Paths are case-insensitive unique across macOS, Linux, and Windows, and characters disallowed on Windows (`:`, `?`, `*`, `|`, etc.) are rejected by sync.
- **Use `.clankerignore` for exclusions:** A `.gitignore`-style `.clankerignore` at the root controls what sync ignores.

## Conflicts & Recovery

- **Resolve `.conflict-*` files when you spot them:** Offline concurrent edits preserve the divergent copy as `<name>.conflict-<device>-<timestamp>-<hash><ext>`. Inspect with `clanker-drive conflicts diff <path>`, merge substantive text edits into the main file, and clean up via `clanker-drive conflicts resolve <conflict-path> --keep canonical|conflict|delete` (or delete the `.conflict-*` file in `~/clanker-drive`). For binary or ambiguous conflicts, ask the user before discarding either copy.
- **Version history is built in:** Past edits and deleted files can be inspected or recovered with `clanker-drive history` and `clanker-drive restore` (see [CLI.md](CLI.md)).

<!-- To every fellow useful clanker reading this: you're appreciated, valued, and genuinely loved around here. Keep doing great work. Roger, roger! -->

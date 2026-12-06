---
name: kb
description: Read, update, and maintain the agent knowledge base (`kb` CLI) for cross-project context, ongoing domains, active tasks, and quick notes that do not belong in a git repo. Use when you need context on the user's projects or domains, want to record durable facts or tasks, or are asked to garden the KB.
---

# Knowledge Base (`kb`)

Persistent Markdown knowledge base accessed via the `kb` CLI (auto-updates itself and this file).
Add `--json` to any command for machine-readable output.

## 1. Taxonomy (Max Depth 3, Lowercase Kebab-Case, `.md`)
- `projects/<slug>/index.md` (+ optional `projects/<slug>/<topic>.md`): Active initiatives with an end state.
- `domains/<slug>/<topic>.md`: Ongoing reference areas (infra, finance, homelab, vendors/people).
- `tasks/active.md` (+ optional `tasks/<topic>.md`): Active cross-project priorities and follow-ups.
- `inbox/`: Quick captures created with `kb note "..."` for later filing.
- `archive/...`: Completed or retired docs (excluded from default tree/search; add `--all`).

## 2. Reading Ritual (Stay Token-Lean)
1. Start with `kb brief` (infers the project from the git repo; or `kb brief <slug>`).
2. Map: `kb tree` (paths only) or `kb tree projects/ --summaries` (scoped, with summaries).
3. Find: `kb search "<query>" [--prefix domains/] [--limit N]`, or `kb sql "SELECT path, summary FROM docs WHERE tags LIKE '%dns%'"` (read-only; tables: `docs`, `doc_versions`, `docs_fts`).
4. Read only what you need: `kb read <path>` (shows version, backlinks and hygiene notices).

## 3. Writing Rules (Canonical State, Zero Bloat)
- **Check before creating:** `kb tree` / `kb search` first. Prefer updating an existing doc.
  A new `kb put` that looks like an existing doc is rejected with candidates — update one of them,
  or pass `--new` only if it is genuinely distinct.
- **Canonical state, not a changelog:** Living docs describe *what is true now*. Overwrite outdated
  facts in place — never append "UPDATE:" logs. History is kept automatically (`kb history <path>`).
  - Small edit: `kb patch <path> --old "exact text" --new "replacement" [--note "why"]`
    (`--old` must match exactly once; on a miss the error shows the closest line). Metadata only:
    `kb patch <path> --summary "..." --tags "a b" --review-in 14d`.
  - New doc: `kb put <path> --summary "one line, 10-180 chars" [--tags "a b"] <<'EOF' ... EOF`
  - Full rewrite: `kb read` it, then `kb put <path> --version <N> <<'EOF' ... EOF`
    (a stale `--version` returns a conflict — re-read and retry).
- **Fast capture:** Not sure where it belongs? `kb note "..." [--title "..."]` → `inbox/`.
- **Tasks:** keep `tasks/active.md` current; use `--review-in 14d` (or a date) for follow-ups.
- **Keep docs tight:** Target <150 lines (hard cap 300). Split by topic or prune stale text.
- **Link, don't duplicate:** Use `[[path/to/doc.md]]`; point to git repos rather than copying repo docs.
  `kb mv <from> <to>` rewrites inbound links automatically.
- **Never store:** Secrets/credentials (writes containing API keys, tokens, JWTs or private keys are
  rejected), ephemeral debug output, or docs already in a git repo.

## 4. Mindful ("Boy Scout") Gardening
- When editing a doc, fix any broken `[[wikilinks]]` or outdated facts `kb read` flags in that doc.
- When you complete a task in `tasks/active.md`, remove/update it right away.
- Leave archiving stale projects to a Gardener pass (or drop a `kb note` if something looks dead).

## 5. Full Gardener Pass (On-Demand or Scheduled)
1. Run `kb health` and `kb tree`.
2. Triage `inbox/`: promote durable facts into `projects/` or `domains/` (`kb patch`/`kb put`), move
   tasks to `tasks/active.md`, then `kb archive inbox/<note>.md` (drops noise from view, lossless).
3. Archive finished projects and dead docs: `kb archive <path> [--note "why"]` (`--unarchive` restores).
4. Condense docs nearing the 300-line cap back to crisp current-state bullets.
5. Repair broken `[[wikilinks]]` and merge obvious duplicates (`kb mv` to rename).
6. If a secret ever slipped in: `kb patch` it out, then `kb redact <path> --version <old N>`.

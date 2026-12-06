# Agent Knowledge Base (`kb`)

A lean, agent-only personal knowledge base: a **Cloudflare Worker** in front of a **single SQLite-backed
Durable Object** (3 tables), plus a Worker-hosted, self-updating, zero-dependency **Python CLI** and a bundled
**`SKILL.md`**. There is no web UI.

```
agent ──kb CLI──HTTPS + Bearer──▶ Worker (auth, /install /cli /skill, cron) ──RPC──▶ KnowledgeBaseDO "main"
                                                                                    (docs · docs_fts · doc_versions)
```

## Layout

```text
├── package.json / tsconfig.json / wrangler.toml / .dev.vars.example
├── kb-version.json            # monotonic build version state (commit this)
├── scripts/build-bundle.mjs   # generates worker/src/bundle.ts (embeds cli/kb + skill/SKILL.md + KB_VERSION)
├── worker/src/
│   ├── index.ts               # Worker: auth, routing, distribution endpoints, R2 backup cron
│   ├── kb-do.ts               # KnowledgeBaseDO: migrations, transactionSync writes, FTS5, health
│   ├── guardrails.ts          # path/size/dup/secret checks, FTS5 quoting, nearest match, SQL guard, frontmatter
│   ├── auth.ts                # KB_TOKENS parsing + constant-time bearer auth
│   ├── env.d.ts               # binding types
│   └── bundle.ts              # GENERATED
├── cli/kb                     # single-file Python 3 stdlib CLI
├── skill/SKILL.md             # agent skill, served at /skill and auto-installed
└── tests/                     # unit (node:test) + integration (real wrangler dev / workerd) + CLI smoke
```

## Quick start (local)

```sh
npm install                     # wrangler, typescript, workers-types
cp .dev.vars.example .dev.vars  # edit tokens
npm run dev                     # build bundle + wrangler dev on http://localhost:8787

export KB_URL=http://localhost:8787 KB_TOKEN=dev-rw-token-change-me-0000
curl -fsSL -H "Authorization: Bearer $KB_TOKEN" "$KB_URL/install" | sh
kb brief
```

## Tests

```sh
npm run build:bundle   # regenerate worker/src/bundle.ts (bumps KB_VERSION only if cli/skill changed)
npm run typecheck      # tsc --noEmit
npm test               # bundle + py_compile + unit + integration + CLI smoke tests
```

Integration tests boot the real Worker + SQLite Durable Object with `wrangler dev` (workerd) on a random port
with an isolated `--persist-to` directory, so FTS5, `transactionSync` rollback, and RPC run exactly as on
Cloudflare. CLI tests run `python3 cli/kb` and the `/install` script against that server.

## Deploy to Cloudflare

Prerequisites: a Cloudflare account (Workers Free plan is enough — SQLite Durable Objects are included).

```sh
npm install
npx wrangler login                       # or export CLOUDFLARE_API_TOKEN=...

# 1. Tokens (Worker secret; never committed). Generate strong random tokens:
python3 -c 'import secrets; print(secrets.token_urlsafe(32))'
npx wrangler secret put KB_TOKENS
#   paste e.g.: {"<token1>":{"label":"laptop","scope":"rw"},"<token2>":{"label":"ci-reader","scope":"ro"}}
#   (an array form [{"token":"…","label":"…","scope":"rw"}] is also accepted; tokens must be ≥16 chars)

# 2. Optional: pin the DO near you (set before the first request ever creates it):
#    edit wrangler.toml [vars] KB_LOCATION_HINT = "weur"   # wnam|enam|sam|weur|eeur|apac|oc|afr|me

# 3. Optional: nightly R2 backups
npx wrangler r2 bucket create kb-backups
#    then uncomment the [[r2_buckets]] block (binding = "BACKUP_BUCKET") in wrangler.toml

# 4. Deploy (regenerates the bundle first)
npm run deploy                           # = npm run build:bundle && wrangler deploy

# 5. Install on each agent machine
export KB_URL=https://kb.<your-subdomain>.workers.dev KB_TOKEN=<token>
curl -fsSL -H "Authorization: Bearer $KB_TOKEN" "$KB_URL/install" | sh
kb version && kb health
```

The installer writes `~/.local/bin/kb`, `~/.agents/skills/kb/SKILL.md` and `~/.config/kb/config.json`
(mode 0600), each via temp-file + `mv`. Overrides: `KB_BIN_DIR`, `KB_SKILL_DIR`, `XDG_CONFIG_HOME`. If your
agent harness reads skills elsewhere (e.g. `~/.claude/skills/kb/`), symlink that directory to
`~/.agents/skills/kb`.

**Rolling out a new CLI/skill:** edit `cli/kb` or `skill/SKILL.md`, run `npm run deploy`, commit
`kb-version.json`. The build bumps `KB_VERSION`; every client sees the higher `X-KB-Version` on its next call
and atomically swaps in the new CLI + SKILL.md (disable per-machine with `KB_NO_AUTO_UPDATE=1`).

**Rotating a token:** `wrangler secret put KB_TOKENS` with the new map — takes effect immediately.

**Backups/restore:** besides R2 NDJSON (`backups/YYYY-MM-DD.ndjson`, `backups/latest.ndjson`, triggered by
the `17 3 * * *` cron or `POST /v1/backup`), Durable Object SQLite has 30-day point-in-time recovery.
`kb export <dir>` / `kb import <dir> [--overwrite]` round-trip Markdown files with YAML frontmatter.

## Data model

| Table | Notes |
|---|---|
| `docs` | `path` PK, `summary`, `body`, `tags` (space-separated), `status`, `version`, `line_count`, `created_at`, `updated_at`, `review_at`, `archived` (`archived = path LIKE 'archive/%'`) |
| `docs_fts` | standalone FTS5 (`porter unicode61`) over path/summary/tags/body, rewritten in the same `transactionSync` as every write |
| `doc_versions` | append-only log: **every** write (create, put, patch, move, archive, link rewrite, import) appends the new state with `changed_by` = token label, so all previous states are preserved; history follows a doc across moves |

Schema is migrated in the DO constructor under `blockConcurrencyWhile`. Cloudflare's DO SQLite rejects
`PRAGMA user_version` (`SQLITE_AUTH`), so the schema version is read as `max(PRAGMA user_version, storage.kv)`
and written to both — the KV value lives in Cloudflare's hidden `_cf_KV` table, not one of ours.

Wikilinks (`[[path/to/doc.md]]`, also `[[path|alias]]`, `[[path#heading]]`, or without `.md`) are parsed on the
fly — there is no links table.

## API

All routes require `Authorization: Bearer <token>`; every response carries `X-KB-Version: <int>`.
Errors are `{"error": {"code", "message", "details?"}}`.

| Route | Scope | Notes |
|---|---|---|
| `GET /install`, `/cli`, `/skill` | ro | installer script, CLI source, SKILL.md |
| `GET /v1/tree?prefix=&summaries=0&all=0` | ro | `{count, paths}` or `{count, docs:[{path,summary}]}` |
| `GET /v1/brief?project=` | ro | project index + docs + related hits, `tasks/active.md`, inbox count, root counts |
| `GET /v1/doc?path=` | ro | doc + `links`, `backlinks`, `notices` (`broken_link`, `stale`, `review_due`, `near_cap`, `inbox`) |
| `GET /v1/search?q=&prefix=&all=0&limit=10&raw=0` | ro | auto-quoted FTS5 + bm25; `LIKE` fallback (`mode: "like"`) |
| `POST /v1/sql {query}` | ro | single read-only statement; runs in `transactionSync`, rolled back if `rowsWritten > 0`; ≤200 rows |
| `GET /v1/history?path=&version=` | ro | version list or snapshot |
| `GET /v1/health` | ro | inbox, stale (>60d / past `review_at`), near cap (>220 lines), broken links, orphans |
| `GET /v1/export?format=json\|ndjson&history=0` | ro | docs incl. rendered `markdown` |
| `PUT /v1/doc {path, body, summary, tags?, review_at?, status?, expected_version?, force_new?, change_note?}` | rw | create (201) / replace; 409 `version_required` / `version_conflict` / `near_duplicate` |
| `PATCH /v1/doc {path, old_str?, new_str?, summary?, tags?, review_at?, status?, expected_version?, change_note?}` | rw | unique str_replace; 400 `no_match` (with nearest line) / `ambiguous_match`; no append |
| `POST /v1/note {text, title?, tags?}` | rw | → `inbox/YYYY-MM-DD-<slug>.md` |
| `POST /v1/move {from, to, change_note?}` | rw | rewrites inbound wikilinks in the same transaction |
| `POST /v1/archive {path, unarchive?, change_note?}` | rw | `archive/<path>` and back; links rewritten too |
| `POST /v1/import {docs, overwrite?}` | rw | records from export (structured or `{markdown}`); all-or-nothing validation |
| `POST /v1/redact {path, version \| versions[], purge?}` | rw | blank (`[REDACTED]`) or delete historical versions; refuses the live version |
| `POST /v1/backup` | rw | run the R2 backup now (no-op if unbound) |

Guardrails: taxonomy (`projects/<slug>/<file>.md`, `domains/<slug>/<topic>.md`, `tasks/<topic>.md`,
`inbox/<slug>.md`, `archive/<original>`), lowercase kebab-case, depth ≤ 3; summary 10–180 chars (lenient for
`inbox/`); 300-line hard cap (413); secret rejection (AWS, OpenAI/Anthropic `sk-`, GitHub `ghp_`/`github_pat_`,
Slack, PEM private keys, JWTs → 422).

## CLI

`kb` reads `KB_URL`/`KB_TOKEN` from the environment, else `~/.config/kb/config.json`. The token is never a flag.
Add `--json` to any command. Exit codes: `0` ok, `1` error, `2` usage, `3` conflict (409).

```
kb brief [project] [--no-detect]          kb put <path> --summary ".." [--tags ".."] [--review-in 14d]
kb tree [prefix] [--summaries] [--all]           [--version N] [--new] [--note ".."] [--status draft] [--file F]
kb read <path>                            kb patch <path> [--old ".." --new ".."] [--summary ..] [--tags ..]
kb search <q> [--prefix P] [--all]               [--review-in ..] [--version N] [--note ..]
          [--raw] [--limit N]             kb note "<text>"|- [--title ".."] [--tags ".."]
kb sql "SELECT ..."                       kb mv <from> <to> [--note ..]
kb history <path> [--version N]           kb archive <path> [--unarchive] [--note ..]
kb health                                 kb redact <path> --version N [--version M] [--purge]
kb export <dir> / kb import <dir> [--overwrite]
kb upgrade [--force] / kb version
```

`--review-in` accepts `14d`, `2w`, `3m`, `1y`, `YYYY-MM-DD`, or `none` (clears). For `--old` values starting
with `-` and no space, use `--old=-value`.

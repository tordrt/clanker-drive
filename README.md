# `clanker-drive`

A self-contained, live-synced Markdown drive for AI agents: a **single Cloudflare SQLite Durable Object** acting as the always-on sync hub, paired with a **single static Go binary (`clanker-drive`)** that keeps a plain local folder (`~/clanker-drive`) synced in real time across all your machines—plus a **stateless CLI** and a built-in **Streamable HTTP MCP server (`/mcp`)** over the exact same backend for ephemeral/remote boxes and agents without CLI access.

Built with **hybrid storage**: small UTF-8 text and Markdown notes (`<= 256 KiB`) stay inline in the SQLite Durable Object for 1-RTT sync, `PATCH`, and FTS5 full-text search; arbitrary binary files (photos, screenshots, PDFs, archives) and large files (up to **95 MiB**) stream directly to content-addressed **Cloudflare R2** (`DRIVE_BUCKET`, optional—falls back gracefully to UTF-8 `<= 2 MiB` on Free-plan deployments without R2).

```text
Persistent machines (macOS, Linux, Windows):
  agents / editors ──native file tools──▶ ~/clanker-drive/ (real files)
                                              ▲
                                              │ fsnotify + atomic rename (os.Root)
                                              ▼
                                      clanker-drive daemon (Go)
                                              │
                         Notify-only WS (Hibernation) + HTTP/2 sync
                                              ▼
Ephemeral / CLI boxes:                Cloudflare Worker
  agent / user ──CLI──HTTPS──▶ (auth, /install, /bin/*, /skill) ──▶ Workers Static Assets (dist/bin: Go binaries)
  browser ──────────HTTPS──▶ (/ui: public static app, CSP) ──────▶ Workers Static Assets (dist/ui: web UI)
                                              │
                                   stub.fetch (/v1/ws) / RPC (REST)
                                              ▼
                                      ClankerDriveDO ("main")
                             (meta · files · file_versions · files_fts)
```

## Layout

```text
├── package.json / tsconfig.json / wrangler.toml / .dev.vars.example
├── version.json                 # Monotonic release version (commit this)
├── scripts/build-release.mjs    # Cross-compiles Go binaries into dist/bin/, builds the web UI into dist/ui/, generates worker/src/bundle.ts
├── worker/src/
│   ├── index.ts                 # Worker: auth, routing, /mcp, /install, /install.ps1, /bin/* (ASSETS), /skill, /v1/ws, cron
│   ├── ui.ts                    # Public /ui static serving (SPA fallback, strict CSP)
│   ├── mcp.ts                   # Stateless Streamable HTTP MCP (JSON-RPC 2.0) server & tool dispatch
│   ├── shell.ts                 # Read-only shell emulator behind the drive_sh MCP tool (runs inside the DO)
│   ├── drive-do.ts              # ClankerDriveDO: SQLite schema, CRUD, FTS5, WS Hibernation notify, retention
│   ├── paths.ts                 # NFC normalization, cross-OS path safety, FTS5 query quoting
│   ├── auth.ts                  # Constant-time bearer auth + tokenHash revocation check
│   ├── auth/                    # Web sign-in: passkeys (WebAuthn), sessions, device approval, CLI device flow
│   ├── env.d.ts                 # Cloudflare bindings
│   └── bundle.ts                # GENERATED
├── cli/                         # Static Go binary (CGO_ENABLED=0): coder/websocket + fsnotify + x/text + x/sys
│   ├── cmd/clanker-drive/
│   └── internal/{client,config,daemon,sync,watch}/
├── web/                         # Web UI (Vite + React): shared pages + DriveApi adapter (src/index.ts), self-hosted app (src/app/)
├── skill/                       # Agent skill (SKILL.md, CLI.md, HYGIENE.md), served at /skill* and installed automatically
└── tests/                       # Worker unit tests + real wrangler dev 2-daemon live sync E2E tests
```

## Quick start (local)

Prerequisites: **Node.js 20+** and **Go 1.24+**.

```sh
npm install
cp .dev.vars.example .dev.vars   # edit tokens if desired
npm run dev                      # builds host Go binary + boots wrangler dev on http://127.0.0.1:8787

export CLANKER_DRIVE_URL=http://127.0.0.1:8787
export CLANKER_DRIVE_TOKEN=dev-rw-token-change-me-0000
curl -fsSL -H "Authorization: Bearer $CLANKER_DRIVE_TOKEN" "$CLANKER_DRIVE_URL/install" | sh
clanker-drive sync
clanker-drive daemon             # or `clanker-drive daemon install` for background service
```

Open http://127.0.0.1:8787/ui, paste the admin token once to set up, and add a passkey (see [Signing in](#signing-in)). For hot reload while working on the UI, run `npm run dev:ui` alongside `npm run dev` (Vite on :5173, proxying `/v1`, `/auth` and `/oauth` to the Worker; open http://localhost:5173/ui, since passkeys need a domain name rather than `127.0.0.1`).

## Web UI

The Worker serves a small web app at **`/ui`**: browse folders, full-text search, view files (text is always rendered as text, never HTML; images load through an authenticated `fetch` + `blob:` URL), open a file's version history with a line diff against the current or previous version, restore a version, and an **Activity** view of the latest change to each file (path, token label, time).

- **Sign-in:** passkeys and an HttpOnly session cookie; no token is kept in the browser. See [Signing in](#signing-in).
- **Public, but data needs a session:** `/ui` and `/ui/*` are static files served without auth (any deep link returns `index.html`); every drive request goes to the authenticated `/v1/*` API. `/bin/*` stays behind bearer auth.
- **CSP:** `/ui` responses carry `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'` (no inline scripts), so the app only talks to the Worker that serves it.
- **Build:** `npm run build` / `npm run build:host` also build the UI into `dist/ui/` (`npm run build:ui` builds only the UI). `dist/` is the Static Assets root (`dist/bin/` + `dist/ui/`); `run_worker_first = true` keeps every asset behind the Worker's routing.
- **Embedding `createDriveHandler`:** the UI is served only when your hooks set `serveUi: true` (`createSelfHostedHooks()` does). With `handleDistribution`, binaries are read from your assets binding at `/bin/<file>`, falling back to `/<file>` for assets laid out the old way.
- **Reuse:** `web/src/index.ts` exports the pages (`BrowserPage`, `FilePage`, `ActivityPage`), `DriveUiProvider`, the `DriveApi` adapter interface and the core implementation `createHttpDriveApi`, so another host can mount the same pages over its own backend. See [npm packages](#npm-packages).

## npm packages

Hosts that embed clanker-drive (such as Clanker Drive Cloud) install it from npm. Both packages are released together at the same version.

- **`clanker-drive`**: `clanker-drive/worker` (`createDriveHandler`, `ClankerDriveDO`, `runDriveMaintenance`, `sha256Hex`, …), `clanker-drive/paths`, and `clanker-drive/auth`, the sign-in pieces a host shares with the self-hosted drive: the WebAuthn verifier, `clientIp` / `clientKey` / `isIpv6Key` / `ipDisplayPrefix`, and `LoginChallenges` (stateless HMAC passkey challenges over a `LoginChallengeKeyStore` you implement on your own storage). WebCrypto only.
- **`@clanker-drive/web`**: the shared pages as built ES modules with type declarations. `react`, `react-dom`, `react-router-dom`, `@tanstack/react-query` and `lucide-react` are peer dependencies. Style it with Tailwind 4:

  ```css
  @import "tailwindcss";
  @import "@clanker-drive/web/theme.css";
  @source "../node_modules/@clanker-drive/web/dist";
  ```

`npm run check:packages` packs both, installs them into a throwaway host app and checks that it typechecks and builds.

## Signing in

The web app and `clanker-drive login` sign in without anyone pasting or carrying bearer tokens around. There are no passwords or one-time codes: you sign in with a **passkey**, or by **approving the new device from one that's already signed in**. The admin token in `CLANKER_DRIVE_TOKENS` is the break-glass key.

**First setup.** Open `https://<your-drive>/ui`. With no passkeys registered yet it asks for your name and a read-write token from `CLANKER_DRIVE_TOKENS` (paste it once; it's checked and dropped, never stored in the browser), then offers to add a passkey (Touch ID, Face ID, Windows Hello, a security key or a password manager). From then on, **Sign in with a passkey**.

**Another browser.** On the new browser choose **Sign in from another device**. It shows a short code and a URL (`/ui/device`); open that on a signed-in device, check what's asking (browser or CLI, device name, OS, IP and country next to your own) and approve or deny. Codes expire after 10 minutes, work once, and starts, polls and approvals are rate limited.

**The CLI.** `clanker-drive login --url https://<your-drive>` opens the same approval page (the RFC 8628 device flow at `/oauth/device/code` and `/oauth/device/token`, the same API the cloud uses) and saves a per-device token. Each CLI device shows up under **Settings → CLI devices**; revoking one cuts it off immediately, including its live-sync WebSocket. `clanker-drive logout` revokes its own token.

**Settings** (`/ui/settings`) lists and removes passkeys, adds another, lists signed-in browsers and CLI devices so you can sign them out, and signs this browser out.

**Recovery.** Lost every device? On the sign-in screen choose **Use the admin token** and paste a read-write token from `CLANKER_DRIVE_TOKENS`, then add a new passkey and remove the lost ones in Settings. **Every** read-write token in `CLANKER_DRIVE_TOKENS` works here, so treat `rw` env tokens as admin keys: give agents and scripts `ro` tokens or a `clanker-drive login` device token instead. Rotating the secret (`wrangler secret put CLANKER_DRIVE_TOKENS`) changes the break-glass key but doesn't sign out passkey sessions or CLI devices; after a leaked token, also check Settings and remove anything you don't recognize.

**Env tokens still work.** Every `CLANKER_DRIVE_TOKENS` token keeps working as `Authorization: Bearer` for the CLI, daemon, MCP and scripts, exactly as before.

How it's protected:

- **Storage:** people, passkeys, sessions, pending approvals and CLI device tokens live in the main Durable Object's SQLite (created on first sign-in; no extra bindings). Session cookies, device codes and CLI tokens are stored only as SHA-256 hashes.
- **Cookie:** `__Host-cd_session` (`HttpOnly; Secure; SameSite=Lax; Path=/`, 30 days; `cd_session` without `Secure` on `http://localhost`). It's accepted only on `/v1/*`, never on `/v1/ws`, `/mcp`, `/bin`, `/install` or `/skill`, which stay bearer-only, so another site can't drive the WebSocket or MCP with it. An `Authorization` header always wins over the cookie.
- **CSRF:** cookie requests are refused when `Sec-Fetch-Site` says another site, and every write must carry an `Origin` equal to the drive's origin.
- **Passkeys:** the RP ID and origin come from the request host; challenges are single use and expire after 5 minutes; user verification is required; a signature counter that goes backwards is refused.
- **Custom domains:** behind a proxy or on a custom domain, set `CLANKER_DRIVE_ORIGIN` (e.g. `https://drive.example.com`) and optionally `CLANKER_DRIVE_RP_ID` (e.g. `example.com`, which must be the host or a parent domain) in `wrangler.toml`. Passkeys are bound to the RP ID, so pick it before registering any; requests to `localhost` ignore both.

### Single sign-on with Cloudflare Access

To put the drive behind your company's identity provider, add a [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-public-app/) self-hosted application for your drive's hostname, protecting **only** the paths people open in a browser: `/ui` and `/auth`. Access then checks the person's IdP sign-in before the app loads, and passkeys or device approval still sign them in to the drive. Leave `/v1`, `/mcp`, `/oauth/device`, `/install`, `/skill` and `/bin` out of the application (or add a Bypass policy for them), because the CLI, daemon and agents authenticate with bearer tokens and can't complete an Access login. For machine access through Access, use [service tokens](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/) instead.

## Tests

```sh
npm run build:host   # build host Go binary + regenerate worker/src/bundle.ts
npm run build        # cross-compile all 6 targets (darwin/linux/windows × arm64/amd64) + build the web UI
npm run typecheck    # tsc --noEmit (Worker + web UI)
npm test             # host build + typecheck + Go unit tests + Worker unit tests + 2-daemon wrangler dev E2E
npm run check:packages  # pack the npm packages and build a host app against them (needs network)
```

GitHub Actions runs `npm test` and `npm run check:packages` on every push to `main` and every pull request (`.github/workflows/ci.yml`).

The integration test boots real `wrangler dev` (`workerd`) with Workers Static Assets and spawns **two live `clanker-drive daemon` processes** on separate folders, verifying live WS-notified sync, CLI→daemon sync, offline `.conflict-*` files, offline delete tombstones, concurrent `clanker-drive sync`, cross-OS path invariants, and steady-state echo-loop suppression.

## Deploy to Cloudflare

Workers **Free plan** is enough (SQLite Durable Objects and Workers Static Assets up to 25 MiB/file are both included—no R2 or credit card required).

```sh
npm install
npx wrangler login                       # or export CLOUDFLARE_API_TOKEN=...

# 1. Configure bearer tokens (Worker secret; never committed). Tokens must be ≥16 chars:
python3 -c 'import secrets; print(secrets.token_urlsafe(32))'
npx wrangler secret put CLANKER_DRIVE_TOKENS
#    paste e.g.: {"<token1>":{"label":"laptop","scope":"rw"},"<token2>":{"label":"ci-reader","scope":"ro"}}

# 2. Optional: pin the Durable Object near you (set before the first request creates it):
#    edit wrangler.toml [vars] CLANKER_DRIVE_LOCATION_HINT = "weur"  # wnam|enam|sam|weur|eeur|apac|oc|afr|me

# 3. Optional: R2 blob storage for arbitrary binaries & large files (up to 95 MiB zero-config, or 50 GiB+ direct R2)
#    npx wrangler r2 bucket create clanker-drive-blobs
#    uncomment [[r2_buckets]] (binding = "DRIVE_BUCKET") in wrangler.toml
#    For direct presigned/multipart transfers (> 95 MiB, up to 50 GiB+ default):
#      set CLANKER_DRIVE_R2_ACCOUNT_ID and CLANKER_DRIVE_R2_BUCKET_NAME in wrangler.toml
#      npx wrangler secret put CLANKER_DRIVE_R2_ACCESS_KEY_ID
#      npx wrangler secret put CLANKER_DRIVE_R2_SECRET_ACCESS_KEY
#      (Recommended: add a 2-day AbortIncompleteMultipartUpload lifecycle rule on clanker-drive-blobs)

# 4. Optional: nightly R2 NDJSON backups (inline text + R2 blob_key metadata pointers)
#    npx wrangler r2 bucket create clanker-drive-backups
#    uncomment [[r2_buckets]] (binding = "BACKUP_BUCKET") in wrangler.toml

# 4. Cross-compile all 6 Go binaries (macOS, Linux, Windows) and deploy atomically
npm run deploy                           # = npm run build && wrangler deploy

# 5. Open https://clanker-drive.<your-subdomain>.workers.dev/ui, paste a token from step 1 once, and add a passkey
#    (see "Signing in"). Then on each machine, either install with a token:
#    macOS / Linux:
export CLANKER_DRIVE_URL=https://clanker-drive.<your-subdomain>.workers.dev
export CLANKER_DRIVE_TOKEN=<token>
curl -fsSL -H "Authorization: Bearer $CLANKER_DRIVE_TOKEN" "$CLANKER_DRIVE_URL/install" | sh
clanker-drive daemon install             # sets up launchd (macOS) or systemd --user (Linux)
clanker-drive status

#    Windows (PowerShell):
$env:CLANKER_DRIVE_URL="https://clanker-drive.<your-subdomain>.workers.dev"
$env:CLANKER_DRIVE_TOKEN="<token>"
irm -Headers @{Authorization="Bearer $env:CLANKER_DRIVE_TOKEN"} "$env:CLANKER_DRIVE_URL/install.ps1" | iex
clanker-drive daemon install             # sets up per-user Scheduled Task (ONLOGON)
clanker-drive status
```

Or install the binary once and run `clanker-drive login --url https://clanker-drive.<your-subdomain>.workers.dev`: it prints a code, opens the approval page in your browser, and saves a per-device token you can revoke from Settings.

The installer detects your OS/arch, downloads `/bin/<os>-<arch>` (verified via `X-Clanker-Drive-SHA256`), and installs `clanker-drive` (`~/.local/bin/clanker-drive` or `%LOCALAPPDATA%\clanker-drive\bin\clanker-drive.exe`), skill files (`~/.agents/skills/clanker-drive/{SKILL.md,CLI.md,HYGIENE.md}`, plus a best-effort copy in `~/.claude/skills/clanker-drive/` (or `$CLAUDE_CONFIG_DIR/skills/clanker-drive/`) for Claude Code when that dir exists, unless `CLANKER_DRIVE_SKILL_DIR` is set; `clanker-drive upgrade` refreshes both), and `config.json` (`~/.config/clanker-drive/config.json` mode `0600` or `%APPDATA%\clanker-drive\config.json`). Overrides: `CLANKER_DRIVE_BIN_DIR`, `CLANKER_DRIVE_SKILL_DIR`, `CLANKER_DRIVE_DIR`, `XDG_CONFIG_HOME`.

**Background sync:** in an interactive terminal, `clanker-drive login` and `clanker-drive init` install and start the background service (launchd on macOS, systemd `--user` on Linux, a per-user Scheduled Task on Windows) and confirm it in one line. Pass `--no-daemon` to opt out. With `--json`, without a TTY, or when `CI` is set they only print `clanker-drive daemon install` (and report `"daemon": {"action": ..., "hint": ...}` in JSON). If no service manager is available, login still succeeds and suggests `clanker-drive daemon` (foreground). An already-installed service is restarted with the new config. The service starts when you log in (launchd agent, systemd user unit, logon-triggered task). On Linux without a graphical session (SSH, a console, a runner started outside SSH), the automatic install and `daemon install` also run `loginctl enable-linger` so sync keeps running after you log out and starts at boot; if that needs admin rights they print the command instead, and `status` shows `linger: off` until it's done. Desktop sessions are left alone. macOS has no per-user equivalent: on a headless Mac sync starts at the next GUI login (or with auto-login). The daemon is optional: every file command talks to the server directly, and `clanker-drive status` shows `daemon: not installed → run 'clanker-drive daemon install'` when drives are mounted but nothing syncs them in the background.

**Rolling out updates:** edit Go code or files in `skill/`, run `npm run deploy`, commit `version.json`. Existing clients see the higher `X-Clanker-Drive-Version` and print an upgrade hint; run `clanker-drive upgrade` to atomically swap the binary, update the skill files, and restart the background daemon.

**Rotating tokens:** `wrangler secret put CLANKER_DRIVE_TOKENS` takes effect immediately—including closing any hibernated WebSockets authenticated with a revoked token.

## Sync behavior & guarantees

- **Pure folder:** `~/clanker-drive` (your home drive) contains only your files. With Clanker Drive Cloud, other drives sync to `~/clanker-drives/<slug>` and shared ones to `~/clanker-drives/shared/<slug>` (configs created before this layout keep `~/clanker-drive/<slug>`); `clanker-drive where --drive <slug>` prints any drive's folder. Sync state (`manifest.json`, `status.json`, `sync.lock`, `daemon.lock`, `daemon.log`) lives in `~/.local/state/clanker-drive/` (`%LOCALAPPDATA%\clanker-drive\state` on Windows), with per-drive manifests isolated under `drives/<drive_id>/` in multi-drive mode.
- **Multi-drive & read-only sync:** A single `clanker-drive daemon` can supervise multiple drives (multiple self-hosted Workers and/or hosted personal + shared drives) and reloads mounts live on `SIGHUP`. Drives with a `scope: "ro"` token or `--ro` mount run pull-only (no `fsnotify` watcher, no 403 push retries) and preserve local edits as `.conflict-*` files.
- **Root-confined I/O:** All local sync reads, writes, renames, and deletes run through Go's `*os.Root` (`os.OpenRoot`) with symlink and path-traversal protection.
- **Notify-only WebSocket + HTTP/2 sync:** WebSocket Hibernation carries only tiny ~100-byte `{type: "change", seq, ...}` hints (keeping idle DO cost ~$0); actual pulls use byte-paginated `GET /v1/changes?since=` and pushes use HTTP `PUT`/`DELETE`/`POST` over HTTP/2.
- **Lossless conflicts:** If two machines edit the same file while offline, the local copy is saved to `<stem>.conflict-<device>-<YYYYMMDD-HHMMSS>-<hash6><ext>` (synced to all devices) and the canonical remote version is applied. All historical versions are also kept in `file_versions` (30-day + min 50 versions/path retention).
- **Cross-OS safety:** UTF-8 NFC path normalization, case-insensitive live path uniqueness (supporting case-only `clanker-drive mv`), file-vs-directory prefix exclusion, and Windows reserved-name/character checks prevent macOS APFS ↔ Linux ext4 ↔ Windows NTFS collisions.
- **Ignored & skipped (`.clankerignore` & per-device cap):** Ignore rules live in a synced, `.gitignore`-style `.clankerignore` at the drive root (seeded on `clanker-drive init` for fresh drives with `.obsidian/`, `.DS_Store`, `Thumbs.db`, `.Spotlight-V100`, `.Trashes`, `.#*`, `*.swp`, `*.swo`, `*.tmp`, `*~`). Edit or empty `.clankerignore` to override defaults (`.git/` and internal `.cd-tmp-*` temp files are always hard-ignored for safety). By default, daemon auto-sync caps per-device downloads/uploads at `256 MiB` (`max_sync_file_bytes` in `config.json` or `CLANKER_DRIVE_MAX_SYNC_FILE_BYTES`, set `0` for unlimited) while stateless `clanker-drive read --out` / `write --file` supports the server's full `max_file_bytes` (up to 50 GiB+ with direct R2). Symlinks and oversized files are skipped cleanly and surfaced in `clanker-drive status`.

- **Plan limits:** If the server refuses a file because storage is full (`402 quota_exceeded`) or the file is over the plan's limit (`413 file_too_large`), only that file is skipped and retried on later passes; everything else keeps syncing. `clanker-drive status` shows "N files not uploaded: storage full (upgrade or free space)".

## Moving to Clanker Drive Cloud

Run `clanker-drive login` on each device that was set up with `clanker-drive init`, ideally on the same day. It:

1. syncs `~/clanker-drive` with your self-hosted server one last time;
2. signs in to the cloud in your browser;
3. compares the folder with your cloud drive "personal" (path and size first, hashes only where needed) and asks only when both sides changed:
   - folder empty → downloads; cloud drive empty → one "Upload N files? [Y/n]"; one side is a subset → proceeds;
   - otherwise: **Merge** (recommended; differing files are kept as `.conflict-*` copies), **Use cloud** (moves the folder to `~/clanker-drive.before-cloud-<date>`, then downloads), **Keep separate** (mounts the cloud drive at `~/clanker-drives/personal`), or **Cancel**. There's no "overwrite the cloud" option;
4. stops before changing anything if the upload can't fit your plan, and lists files over the plan's per-file limit (they stay local);
5. makes `~/clanker-drive` your cloud drive, archives the old sync state and token in `~/.local/state/clanker-drive/legacy/<date>/` (undo with `clanker-drive login --rollback-legacy`), and restarts the daemon.

The first device to switch leaves `CLANKER-DRIVE-MOVED.md` on the self-hosted drive so people and agents on devices that haven't switched see it; later devices remove it locally so it never reaches the cloud. `login` also lists agent configs (`~/.claude.json`, `~/.cursor/mcp.json`, `~/.codex/config.toml`, `~/.mcp.json`) that still point at the old server, without changing them; create cloud tokens for those at https://app.clankerdrive.com/tokens.

Scripts and agents can't answer prompts: with `--json` or without a TTY, `login` exits `1` with the counts and choices; re-run with `--existing=merge|cloud|separate`, or `--yes` to confirm the first upload. Version history stays on the self-hosted Worker; keep it running for a few weeks if you need it, then `npx wrangler delete` it and its R2 buckets.

## CLI

Add `--json` to any command, and `--drive <slug|id>` when targeting a specific mounted drive (or run inside its local folder to auto-detect). Exit codes: `0` ok, `1` error, `2` usage, `3` conflict (`409`).

```text
Auth, drives & daemon:
  clanker-drive init [--url URL] [--token TOKEN] [--dir ~/clanker-drive] [--device NAME] [--no-daemon]
  clanker-drive login [--url URL] [--root-dir ~/clanker-drives] [--device NAME] [--no-daemon]
                      [--existing merge|cloud|separate] [--yes]
  clanker-drive login --rollback-legacy              Undo a self-hosted -> cloud switch
  clanker-drive logout | whoami
  clanker-drive where [--drive <slug|id>]            Print a drive's local folder (default: home drive)
  clanker-drive drives [ls]                          List available & mounted drives
  clanker-drive drives mount <slug|id> [--dir PATH] [--ro] [--no-sync]
  clanker-drive drives mount --all [--ro] [--no-sync]
  clanker-drive drives mount <slug> --url URL --token TOKEN [--dir PATH] [--ro]
  clanker-drive drives unmount <slug|id> [--purge-local]
  clanker-drive drives pause|resume <slug|id>        Temporarily pause or resume syncing a drive
  clanker-drive sync [--drive <slug|id>]             One-shot sync (all mounts or one drive)
  clanker-drive daemon                               Run foreground live sync daemon
  clanker-drive daemon install|uninstall|status|logs Manage launchd / systemd --user / Task Scheduler service
  clanker-drive status [--drive <slug|id>]           Daemon state, conflicts, skipped files, server health

Files (stateless — works without daemon):
  clanker-drive ls [prefix]                          List live files
  clanker-drive read <path>                          Print file content
  clanker-drive write <path> [--file F] [--force]    Write from stdin or file
  clanker-drive patch <path> --old A --new B         Unique string replace
  clanker-drive rm <path> [--force]                  Delete file (recoverable via history)
  clanker-drive mv <from> <to>                       Atomic rename / move (supports case-only rename)
  clanker-drive search <query> [--prefix P] [--limit N]
  clanker-drive history <path> [--seq N]             List versions or read historical snapshot
  clanker-drive restore <path> --seq N               Restore a previous version (or undelete)
  clanker-drive export <dir> [--verify]              Export the drive with its full history (resumable)

Meta:
  clanker-drive upgrade [--force]                    Download latest binary + skill files (restarts daemon)
  clanker-drive version
```

## Export

`clanker-drive export <dir>` copies the drive with its full retained history into a local directory: every version of every path (deletes, renames and restores included) in original order with original times and authors, plus each file's bytes stored once per SHA-256. It works the same against a self-hosted drive and Clanker Drive Cloud, so you can move either way with your history. A read-only token is enough; a path-scoped token exports only its paths.

Every blob's hash is verified on download. An interrupted export continues where it stopped when you rerun it, and rerunning a finished export adds only what changed since. `--verify` re-hashes everything on disk and fetches again what is missing or damaged. The format is documented in [docs/export-format.md](docs/export-format.md).

## MCP (Model Context Protocol)

For agents without shell/CLI access (or clients that prefer MCP), the Worker exposes a stateless **Streamable HTTP MCP** endpoint at `POST /mcp` behind the same `Authorization: Bearer <token>` auth:

```json
{
  "mcpServers": {
    "clanker-drive": {
      "url": "https://clanker-drive.<your-subdomain>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

Seven tools, two of them read-only:

| Tool | Scope | What it does |
|---|---|---|
| `drive_sh` | ro | Read-only shell over the drive: `ls`, `tree`, `cat`, `head`, `tail`, `grep` (recursive into folders), `rg`, `find`, `wc`, `sort`, `uniq`, `cut`, `tr`, `sed` (no `-i`), `xargs`, `echo`, `printf`, plus `search QUERY` (ranked FTS5 with snippets), `stat PATH` (seq, size, author), `history PATH` (versions) and `df` (usage and limits). Pipes, `&&`, `\|\|`, `;`, quotes, globs (`*`, `**`, `?`, `{a,b}`), `2>/dev/null`, `2>&1`, `< file` and `cd DIR &&` work. |
| `drive_read` | ro | Line-numbered read: the whole file when it fits in about 100,000 characters (the size MCP clients accept from one call), otherwise as many lines as fit plus the `offset` to continue from; `offset` / `limit` narrow it; `version` reads an earlier version from `history`. The header carries the file's `seq`. |
| `drive_write` | rw | Create a file or replace its whole content. |
| `drive_edit` | rw | Exact string replacement: a list of `{old_str, new_str, replace_all?}` edits applied in order, all-or-nothing. |
| `drive_move` | rw | Atomic rename or move (case-only renames included). |
| `drive_delete` | rw | Delete a file; earlier versions stay recoverable. |
| `drive_restore` | rw | Restore or undelete a version listed by `history`. |

- `ro` tokens see only `drive_sh` and `drive_read` in `tools/list`.
- Pass the `seq` from `drive_read` (or `stat`) as `base_seq` to `drive_write` / `drive_edit` / `drive_delete` / `drive_move` so a concurrent change from another agent or machine fails with a conflict instead of being overwritten.
- `drive_sh` runs inside the Durable Object against SQLite (and R2 for text up to 2 MiB). Nothing it runs can change the drive: redirection to files, `rm`/`mv`/`tee`, `sed -i`, `find -delete`, variables, `$(...)`, subshells and background jobs are rejected with a pointer to the right write tool. Each call has limits: about 60,000 characters of output, 16 MiB of file reads, 10 seconds and 2,000 command invocations.

## API

All routes except the static web UI (`GET /ui`, `/ui/*`) and the sign-in routes require `Authorization: Bearer <token>` (an env token or a CLI device token); `/v1/*` (except `/v1/ws`) also accepts the web app's same-origin session cookie. Authenticated responses carry `X-Clanker-Drive-Version: <int>`.

| Route | Scope | Notes |
|---|---|---|
| `GET /ui`, `/ui/*` | public | Static web UI (SPA fallback to `index.html`, strict CSP); its data calls use `/v1/*` with the session cookie |
| `/auth/*` | session | Web sign-in: `GET /auth/state`, `POST /auth/token` (admin token → session), passkey `login/options|verify`, `/auth/passkeys`, `/auth/sessions`, `/auth/devices`, `/auth/device/start|poll|lookup|approve|deny`, `POST /auth/logout`. Same-origin only, `no-store` |
| `POST /oauth/device/code`, `/oauth/device/token` | public | RFC 8628 device flow for `clanker-drive login`; returns a revocable `cdd_` device token |
| `POST /v1/auth/logout` | device token | Revokes the calling CLI device token |
| `POST /mcp` | ro/rw | Stateless Streamable HTTP MCP (JSON-RPC 2.0) endpoint (`ro` exposes read tools only) |
| `GET /install`, `/install.ps1`, `/skill`, `/skill/manifest.json`, `/skill/:file`, `/bin/:target` | ro | Unix/Windows installers, skill files (`SKILL.md`, `CLI.md`, `HYGIENE.md`), static Go binaries (`X-Clanker-Drive-SHA256`) |
| `GET /v1/ws` | ro/rw | Notify-only WebSocket Hibernation channel |
| `GET /v1/changes?since=&limit=&max_bytes=` | ro | Byte-paginated incremental change feed (includes tombstones) |
| `GET /v1/activity?before=&limit=` | ro | Each path's latest change, newest first (metadata only); `next` pages back via `before` |
| `GET /v1/files?prefix=` | ro | List live files |
| `GET /v1/file?path=[&raw=1]` | ro | Read file metadata/content (`raw=1` streams raw bytes) |
| `GET /v1/blob/:hash` | ro | Zero-copy stream of content-addressed R2 blob |
| `POST /v1/blob/:hash/presign-get` | ro | Short-lived SigV4 presigned R2 GET URL (supports HTTP `Range` resume) |
| `PUT /v1/file` | rw | Create/replace UTF-8 text `{path, content, base_seq?, force?}` |
| `PUT /v1/file/raw?path=` | rw | Streaming upload to R2 (`Content-Length` + `X-Clanker-Drive-SHA256`, `<= 95 MiB`) |
| `POST /v1/file/commit` | rw | 0-byte dedup commit when R2 blob already exists |
| `POST /v1/uploads/init`, `/:id/parts`, `/:id/complete`, `/:id/abort` | rw | Direct-to-R2 Single Presigned PUT & parallel resumable Multipart uploads (`> 95 MiB`, up to 50 GiB+) |
| `PATCH /v1/file` | rw | Unique string replace `{path, old_str, new_str, base_seq?}`, or several at once with `edits: [{old_str, new_str, replace_all?}]` applied all-or-nothing (inline text) |
| `POST /v1/restore` | rw | Server-side restore `{path, seq}` (inline or R2) |
| `DELETE /v1/file?path=&base_seq=&force=` | rw | Soft-delete (tombstone) |
| `POST /v1/move` | rw | Atomic rename `{from, to, base_seq?}` (metadata-only for R2) |
| `GET /v1/search?q=&prefix=&limit=` | ro | Auto-quoted FTS5 + substring fallback (full text for inline, path for R2) |
| `GET /v1/history?path=&seq=[&raw=1]` | ro | Version list or snapshot (`raw=1` streams raw bytes) |
| `GET /v1/export/versions?after=&limit=&max_bytes=` | ro | Every retained version (tombstones included) in seq order, paged, inline text included; see [docs/export-format.md](docs/export-format.md) |
| `GET /v1/health` | ro | File/version stats, DO SQLite size, R2 capabilities, token `scope`, connected WS clients |
| `POST /v1/backup[?gc_grace_ms=]` | rw | Run version retention prune, DO pressure version offload, safe R2 blob GC, and optional R2 NDJSON backup (note: NDJSON stores `blob_key` pointers for R2 files, not binary payloads) |

## License

`clanker-drive` is licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE).


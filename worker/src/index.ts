// Edge Worker: KB_TOKENS auth, distribution endpoints (/install, /cli, /skill),
// /v1/* routing to the singleton KnowledgeBaseDO, and the nightly R2 backup cron.
import { authenticate, parseTokens, type Principal, type Scope } from "./auth.ts";
import { CLI_SOURCE, KB_VERSION, SKILL_SOURCE } from "./bundle.ts";
import type { DoResult } from "./kb-do.ts";

export { KnowledgeBaseDO } from "./kb-do.ts";

const DO_NAME = "main";
const MAX_BODY_BYTES = 8 * 1024 * 1024;

type Route = { op: string; scope: Scope };
const ROUTES: Record<string, Route> = {
  "GET /v1/tree": { op: "tree", scope: "ro" },
  "GET /v1/brief": { op: "brief", scope: "ro" },
  "GET /v1/doc": { op: "read", scope: "ro" },
  "GET /v1/search": { op: "search", scope: "ro" },
  "POST /v1/sql": { op: "sql", scope: "ro" },
  "GET /v1/history": { op: "history", scope: "ro" },
  "GET /v1/health": { op: "health", scope: "ro" },
  "GET /v1/export": { op: "export", scope: "ro" },
  "PUT /v1/doc": { op: "put", scope: "rw" },
  "PATCH /v1/doc": { op: "patch", scope: "rw" },
  "POST /v1/note": { op: "note", scope: "rw" },
  "POST /v1/move": { op: "move", scope: "rw" },
  "POST /v1/archive": { op: "archive", scope: "rw" },
  "POST /v1/import": { op: "import", scope: "rw" },
  "POST /v1/redact": { op: "redact", scope: "rw" },
  "POST /v1/backup": { op: "backup", scope: "rw" },
};
const KNOWN_PATHS = new Set(Object.keys(ROUTES).map((k) => k.split(" ")[1]));

const baseHeaders = (extra: Record<string, string> = {}) => ({
  "X-KB-Version": String(KB_VERSION),
  "Cache-Control": "no-store",
  ...extra,
});

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: baseHeaders({ "Content-Type": "application/json; charset=utf-8" }),
  });
}

export function errorResponse(status: number, code: string, message: string, details?: unknown): Response {
  return json({ error: { code, message, ...(details ? { details } : {}) } }, status);
}

function text(body: string, contentType: string): Response {
  return new Response(body, { headers: baseHeaders({ "Content-Type": contentType }) });
}

function kbStub(env: Env) {
  const id = env.KB.idFromName(DO_NAME);
  const hint = env.KB_LOCATION_HINT?.trim();
  return hint ? env.KB.get(id, { locationHint: hint as DurableObjectLocationHint }) : env.KB.get(id);
}

async function callDo(env: Env, op: string, params: Record<string, unknown>, who: Principal): Promise<DoResult> {
  return (await kbStub(env).call(op, params, who)) as DoResult;
}

async function readParams(req: Request, url: URL): Promise<Record<string, unknown>> {
  const params: Record<string, unknown> = Object.fromEntries(url.searchParams);
  if (req.method === "GET" || req.method === "HEAD") return params;
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_BODY_BYTES) throw new HttpError(413, "too_large", "request body too large");
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) throw new HttpError(413, "too_large", "request body too large");
  if (!raw.trim()) return params;
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "invalid_json", "request body must be JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "invalid_json", "request body must be a JSON object");
  return { ...params, ...(body as Record<string, unknown>) };
}

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

export async function runBackup(env: Env, who: Principal): Promise<Record<string, unknown>> {
  if (!env.BACKUP_BUCKET) return { skipped: true, reason: "BACKUP_BUCKET is not bound" };
  const res = await callDo(env, "export", {}, who);
  if (!res.ok) throw new Error(`export failed: ${res.message}`);
  const data = res.data as { docs: unknown[]; exported_at: string };
  const ndjson = data.docs.map((d) => JSON.stringify(d)).join("\n") + (data.docs.length ? "\n" : "");
  const day = data.exported_at.slice(0, 10);
  const keys = [`backups/${day}.ndjson`, "backups/latest.ndjson"];
  const meta = { httpMetadata: { contentType: "application/x-ndjson" }, customMetadata: { exported_at: data.exported_at, count: String(data.docs.length) } };
  for (const key of keys) await env.BACKUP_BUCKET.put(key, ndjson, meta);
  return { skipped: false, keys, count: data.docs.length, bytes: ndjson.length };
}

// ---------------------------------------------------------------------------
// Installer
// ---------------------------------------------------------------------------

export function installScript(origin: string): string {
  return `#!/bin/sh
# kb installer (v${KB_VERSION}). Usage:
#   export KB_URL=${origin} KB_TOKEN=...   # token comes from env; never pass it as an argument
#   curl -fsSL -H "Authorization: Bearer $KB_TOKEN" "$KB_URL/install" | sh
set -eu
KB_URL="\${KB_URL:-${origin}}"
KB_URL="\${KB_URL%/}"
if [ -z "\${KB_TOKEN:-}" ]; then echo "kb install: set KB_TOKEN in the environment first" >&2; exit 1; fi
command -v curl >/dev/null 2>&1 || { echo "kb install: curl is required" >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || echo "kb install: warning: python3 not found; the kb CLI needs Python 3.8+" >&2

BIN_DIR="\${KB_BIN_DIR:-$HOME/.local/bin}"
SKILL_DIR="\${KB_SKILL_DIR:-$HOME/.agents/skills/kb}"
CONF_DIR="\${XDG_CONFIG_HOME:-$HOME/.config}/kb"
mkdir -p "$BIN_DIR" "$SKILL_DIR" "$CONF_DIR"

# Fetch with the token passed to curl on stdin (-K -) so it never shows up in argv / ps.
fetch() {
  printf 'header = "Authorization: Bearer %s"\\n' "$KB_TOKEN" | curl -fsSL -K - "$KB_URL$1" -o "$2"
}

tmp="$(mktemp "$BIN_DIR/.kb.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
fetch /cli "$tmp"
chmod 755 "$tmp"
mv -f "$tmp" "$BIN_DIR/kb"

tmp="$(mktemp "$SKILL_DIR/.SKILL.md.XXXXXX")"
fetch /skill "$tmp"
chmod 644 "$tmp"
mv -f "$tmp" "$SKILL_DIR/SKILL.md"

json_escape() { printf '%s' "$1" | sed -e 's/\\\\/\\\\\\\\/g' -e 's/"/\\\\"/g'; }
old_umask="$(umask)"
umask 077
tmp="$(mktemp "$CONF_DIR/.config.json.XXXXXX")"
printf '{\\n  "url": "%s",\\n  "token": "%s"\\n}\\n' "$(json_escape "$KB_URL")" "$(json_escape "$KB_TOKEN")" > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$CONF_DIR/config.json"
umask "$old_umask"
trap - EXIT

echo "kb v${KB_VERSION} installed:"
echo "  cli:    $BIN_DIR/kb"
echo "  skill:  $SKILL_DIR/SKILL.md"
echo "  config: $CONF_DIR/config.json (0600)"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "  note: add $BIN_DIR to your PATH" ;; esac
`;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const principal = await authenticate(req.headers.get("Authorization"), parseTokens(env.KB_TOKENS));
  if (!principal) return errorResponse(401, "unauthorized", "missing or invalid bearer token");

  const method = req.method === "HEAD" ? "GET" : req.method;
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (method === "GET") {
    if (path === "/install") return text(installScript(url.origin), "text/x-shellscript; charset=utf-8");
    if (path === "/cli") return text(CLI_SOURCE, "text/x-python; charset=utf-8");
    if (path === "/skill") return text(SKILL_SOURCE, "text/markdown; charset=utf-8");
    if (path === "/" || path === "/v1") return json({ name: "kb", version: KB_VERSION, label: principal.label, scope: principal.scope });
  }

  const route = ROUTES[`${method} ${path}`];
  if (!route) {
    if (KNOWN_PATHS.has(path)) return errorResponse(405, "method_not_allowed", `${req.method} not allowed on ${path}`);
    return errorResponse(404, "not_found", `no route for ${req.method} ${path}`);
  }
  if (route.scope === "rw" && principal.scope !== "rw") return errorResponse(403, "forbidden", "this token is read-only");

  let params: Record<string, unknown>;
  try {
    params = await readParams(req, url);
  } catch (e) {
    if (e instanceof HttpError) return errorResponse(e.status, e.code, e.message);
    throw e;
  }

  if (route.op === "backup") return json(await runBackup(env, principal));

  const res = await callDo(env, route.op, params, principal);
  if (!res.ok) return errorResponse(res.status, res.code, res.message, res.details);

  if (route.op === "export" && params.format === "ndjson") {
    const docs = (res.data as { docs: unknown[] }).docs;
    return new Response(docs.map((d) => JSON.stringify(d)).join("\n") + (docs.length ? "\n" : ""), {
      headers: baseHeaders({ "Content-Type": "application/x-ndjson; charset=utf-8" }),
    });
  }
  return json(res.data, route.op === "put" && (res.data as { created?: boolean })?.created ? 201 : 200);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await handle(req, env);
    } catch (e) {
      console.error("kb worker error", e);
      return errorResponse(500, "internal", (e as Error)?.message ?? "internal error");
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runBackup(env, { label: "cron-backup", scope: "ro" }).then(
        (r) => console.log("kb backup", JSON.stringify(r)),
        (e) => console.error("kb backup failed", e),
      ),
    );
  },
} satisfies ExportedHandler<Env>;

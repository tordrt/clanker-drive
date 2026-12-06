import type { Env } from "./env.d.ts";
import { authenticate, parseTokens, type Principal } from "./auth.ts";
import { ClankerDriveDO, type DoResult } from "./drive-do.ts";
import { BINARY_SHA256, DRIVE_VERSION, SKILL_MD } from "./bundle.ts";

export { ClankerDriveDO };

const VALID_TARGETS = new Set([
  "darwin-arm64",
  "darwin-amd64",
  "linux-arm64",
  "linux-amd64",
  "windows-amd64",
  "windows-arm64",
]);

const VALID_LOCATION_HINTS = new Set(["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"]);

function getStub(env: Env): DurableObjectStub<ClankerDriveDO> {
  const id = env.DRIVE.idFromName("main");
  const hint = env.CLANKER_DRIVE_LOCATION_HINT?.trim();
  if (hint && VALID_LOCATION_HINTS.has(hint)) {
    return env.DRIVE.get(id, { locationHint: hint as DurableObjectLocationHint });
  }
  return env.DRIVE.get(id);
}

const MAX_FILE_JSON_BYTES = 3 * 1024 * 1024; // 3 MiB JSON envelope for <=2 MiB content
const MAX_SMALL_JSON_BYTES = 64 * 1024; // 64 KiB for small control payloads (move, etc.)

function baseHeaders(extra?: Record<string, string>, includeVersion = true): Headers {
  const h = new Headers(extra);
  if (includeVersion) {
    h.set("X-Clanker-Drive-Version", String(DRIVE_VERSION));
  }
  h.set("Cache-Control", "no-store");
  h.set("X-Content-Type-Options", "nosniff");
  return h;
}

function jsonResp(data: unknown, status = 200, includeVersion = true): Response {
  const h = baseHeaders({ "Content-Type": "application/json; charset=utf-8" }, includeVersion);
  return new Response(JSON.stringify(data), { status, headers: h });
}

function errResp(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  includeVersion = true,
): Response {
  return jsonResp({ error: { code, message, ...(details ? { details } : {}) } }, status, includeVersion);
}

function fromDo<T>(res: DoResult<T>, okStatus = 200): Response {
  if (!res.ok) return errResp(res.status, res.code, res.message, res.details);
  return jsonResp(res.data, okStatus);
}

async function readJsonBody(request: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
  const cl = request.headers.get("Content-Length");
  if (cl !== null) {
    const parsedLen = Number(cl);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return errResp(413, "payload_too_large", `request body exceeds ${maxBytes} bytes`);
    }
  }
  if (!request.body) {
    return errResp(400, "invalid_json", "empty request body");
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return errResp(413, "payload_too_large", `request body exceeds ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
  } catch {
    return errResp(400, "invalid_json", "failed to read request body");
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(combined);
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errResp(400, "invalid_json", "request body must be a JSON object");
    }
    return body as Record<string, unknown>;
  } catch {
    return errResp(400, "invalid_json", "failed to parse JSON body");
  }
}

function parseNonNegSafeInt(val: unknown): { ok: true; value?: number } | { ok: false } {
  if (val === undefined || val === null || val === "") return { ok: true, value: undefined };
  if (typeof val !== "number" && typeof val !== "string") return { ok: false };
  if (typeof val === "string" && !/^\d+$/.test(val.trim())) return { ok: false };
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isSafeInteger(n) || n < 0) return { ok: false };
  return { ok: true, value: n };
}

function installerScript(): string {
  return `#!/bin/sh
set -eu

if [ -z "\${CLANKER_DRIVE_URL:-}" ] || [ -z "\${CLANKER_DRIVE_TOKEN:-}" ]; then
  echo "error: set CLANKER_DRIVE_URL and CLANKER_DRIVE_TOKEN before running the installer" >&2
  exit 1
fi

CLANKER_DRIVE_URL="\${CLANKER_DRIVE_URL%/}"
case "$CLANKER_DRIVE_URL" in
  https://*|http://127.0.0.1|http://127.0.0.1:*|http://127.0.0.1/*|http://localhost|http://localhost:*|http://localhost/*|http://\\[::1\\]|http://\\[::1\\]:*|http://\\[::1\\]/*) ;;
  *)
    if [ "\${CLANKER_DRIVE_ALLOW_INSECURE_HTTP:-}" != "1" ]; then
      echo "error: CLANKER_DRIVE_URL must use https:// (or loopback http:// for local dev)" >&2
      exit 1
    fi
    ;;
esac

NL='
'
CR="$(printf '\\r')"
case "$CLANKER_DRIVE_URL$CLANKER_DRIVE_TOKEN" in
  *"$NL"*|*"$CR"*)
    echo "error: CLANKER_DRIVE_URL and CLANKER_DRIVE_TOKEN must not contain newlines" >&2
    exit 1
    ;;
esac

BIN_DIR="\${CLANKER_DRIVE_BIN_DIR:-\$HOME/.local/bin}"
SKILL_DIR="\${CLANKER_DRIVE_SKILL_DIR:-\$HOME/.agents/skills/clanker-drive}"
CFG_DIR="\${XDG_CONFIG_HOME:-\$HOME/.config}/clanker-drive"
SYNC_DIR="\${CLANKER_DRIVE_DIR:-\$HOME/clanker-drive}"

OS_RAW="$(uname -s)"
case "$OS_RAW" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *) echo "error: unsupported OS: $OS_RAW" >&2; exit 1 ;;
esac

ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="amd64" ;;
  *) echo "error: unsupported architecture: $ARCH_RAW" >&2; exit 1 ;;
esac

TARGET="\${OS}-\${ARCH}"
mkdir -p "$BIN_DIR" "$SKILL_DIR"
(umask 077 && mkdir -p "$CFG_DIR")
chmod 0700 "$CFG_DIR"

TMP_BIN="$(mktemp "$BIN_DIR/.clanker-drive-install.XXXXXX")"
TMP_HDR="$(mktemp)"
TMP_CURL_CFG="$(mktemp)"
TMP_SKILL="$(mktemp "$SKILL_DIR/.skill-install.XXXXXX")"
trap 'rm -f "$TMP_BIN" "$TMP_HDR" "$TMP_CURL_CFG" "$TMP_SKILL"' EXIT

chmod 0600 "$TMP_CURL_CFG"
ESCAPED_TOKEN="$(printf '%s' "$CLANKER_DRIVE_TOKEN" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')"
printf 'header = "Authorization: Bearer %s"\\n' "$ESCAPED_TOKEN" > "$TMP_CURL_CFG"

curl -fsS -K "$TMP_CURL_CFG" -D "$TMP_HDR" -o "$TMP_BIN" -- "$CLANKER_DRIVE_URL/bin/$TARGET"
EXPECTED_SHA="$(awk 'tolower($1)=="x-clanker-drive-sha256:" {gsub("\\r",""); print tolower($2)}' "$TMP_HDR" | tail -n 1)"

case "$EXPECTED_SHA" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
  *)
    echo "error: missing or invalid X-Clanker-Drive-SHA256 header from server" >&2
    exit 1
    ;;
esac

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "$TMP_BIN" | awk '{print tolower($1)}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA="$(shasum -a 256 "$TMP_BIN" | awk '{print tolower($1)}')"
elif command -v openssl >/dev/null 2>&1; then
  ACTUAL_SHA="$(openssl dgst -sha256 "$TMP_BIN" | awk '{print tolower($NF)}')"
else
  echo "error: sha256sum, shasum, or openssl is required to verify the clanker-drive binary" >&2
  exit 1
fi

if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "error: sha256 mismatch (expected $EXPECTED_SHA, got $ACTUAL_SHA)" >&2
  exit 1
fi

chmod 0755 "$TMP_BIN"
mv "$TMP_BIN" "$BIN_DIR/clanker-drive"

curl -fsS -K "$TMP_CURL_CFG" -o "$TMP_SKILL" -- "$CLANKER_DRIVE_URL/skill"
chmod 0644 "$TMP_SKILL"
mv "$TMP_SKILL" "$SKILL_DIR/SKILL.md"

CLANKER_DRIVE_URL="$CLANKER_DRIVE_URL" CLANKER_DRIVE_TOKEN="$CLANKER_DRIVE_TOKEN" CLANKER_DRIVE_DIR="$SYNC_DIR" CLANKER_DRIVE_CONFIG="$CFG_DIR/config.json" "$BIN_DIR/clanker-drive" init >/dev/null

echo "Installed clanker-drive ($TARGET) to $BIN_DIR/clanker-drive"
echo "Installed skill to $SKILL_DIR/SKILL.md"
echo "Wrote config to $CFG_DIR/config.json (sync dir: $SYNC_DIR)"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "Note: add $BIN_DIR to your PATH" ;;
esac
echo "Next: run 'clanker-drive sync' or 'clanker-drive daemon install' to keep $SYNC_DIR live-synced."
`;
}

function windowsInstallerScript(): string {
  return `$ErrorActionPreference = 'Stop'

if (-not $env:CLANKER_DRIVE_URL -or -not $env:CLANKER_DRIVE_TOKEN) {
  Write-Error 'Set $env:CLANKER_DRIVE_URL and $env:CLANKER_DRIVE_TOKEN before running the installer.'
  exit 1
}

$driveUrl = $env:CLANKER_DRIVE_URL.TrimEnd('/')
if ($driveUrl -notmatch '^(https://|http://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:\\d+)?(/|$))') {
  if ($env:CLANKER_DRIVE_ALLOW_INSECURE_HTTP -ne '1') {
    Write-Error 'CLANKER_DRIVE_URL must use https:// (or loopback http:// for local dev).'
    exit 1
  }
}

$binDir = if ($env:CLANKER_DRIVE_BIN_DIR) { $env:CLANKER_DRIVE_BIN_DIR } else { Join-Path $env:LOCALAPPDATA "clanker-drive\\bin" }
$skillDir = if ($env:CLANKER_DRIVE_SKILL_DIR) { $env:CLANKER_DRIVE_SKILL_DIR } else { Join-Path $env:USERPROFILE ".agents\\skills\\clanker-drive" }
$cfgDir = Join-Path $env:APPDATA "clanker-drive"
$syncDir = if ($env:CLANKER_DRIVE_DIR) { $env:CLANKER_DRIVE_DIR } else { Join-Path $env:USERPROFILE "clanker-drive" }

$archRaw = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
switch ($archRaw) {
  "x64"   { $arch = "amd64" }
  "arm64" { $arch = "arm64" }
  default { Write-Error "Unsupported architecture: $archRaw"; exit 1 }
}

$target = "windows-$arch"
New-Item -ItemType Directory -Force -Path $binDir, $skillDir, $cfgDir | Out-Null

$headers = @{ Authorization = "Bearer $($env:CLANKER_DRIVE_TOKEN)" }
$tmpBin = Join-Path $binDir (".clanker-drive-install-" + [System.IO.Path]::GetRandomFileName() + ".exe")
$tmpSkill = Join-Path $skillDir (".skill-install-" + [System.IO.Path]::GetRandomFileName())
$tmpCfg = Join-Path $cfgDir (".cfg-install-" + [System.IO.Path]::GetRandomFileName())
$dstBin = Join-Path $binDir "clanker-drive.exe"

try {
  $resp = Invoke-WebRequest -Uri "$driveUrl/bin/$target" -Headers $headers -MaximumRedirection 0 -OutFile $tmpBin -PassThru -UseBasicParsing
  $expectedSha = $resp.Headers["X-Clanker-Drive-SHA256"]
  if ($expectedSha -is [array]) { $expectedSha = $expectedSha[0] }
  if (-not $expectedSha -or $expectedSha -notmatch '^[0-9a-fA-F]{64}$') {
    Write-Error "Missing or invalid X-Clanker-Drive-SHA256 header from server."
    exit 1
  }
  $actualSha = (Get-FileHash -Path $tmpBin -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualSha -ne $expectedSha.ToLowerInvariant()) {
    Write-Error "SHA-256 mismatch (expected $expectedSha, got $actualSha)"
    exit 1
  }

  if (Test-Path $dstBin) {
    Move-Item -Force $dstBin "$dstBin.old" -ErrorAction SilentlyContinue
  }
  Move-Item -Force $tmpBin $dstBin
  Remove-Item -Force -ErrorAction SilentlyContinue "$dstBin.old"

  Invoke-WebRequest -Uri "$driveUrl/skill" -Headers $headers -MaximumRedirection 0 -OutFile $tmpSkill -UseBasicParsing
  Move-Item -Force $tmpSkill (Join-Path $skillDir "SKILL.md")

  $cfgObj = [ordered]@{
    url   = $driveUrl
    token = $env:CLANKER_DRIVE_TOKEN
    dir   = $syncDir
  }
  $cfgJson = ($cfgObj | ConvertTo-Json) + "\`n"
  [System.IO.File]::WriteAllText($tmpCfg, $cfgJson, (New-Object System.Text.UTF8Encoding $false))
  Move-Item -Force $tmpCfg (Join-Path $cfgDir "config.json")
} finally {
  Remove-Item -Force -ErrorAction SilentlyContinue $tmpBin, $tmpSkill, $tmpCfg
}

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not ($userPath -split ';' | Where-Object { $_ -eq $binDir })) {
  $newPath = if ($userPath) { "$userPath;$binDir" } else { $binDir }
  [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
  $env:Path = "$env:Path;$binDir"
  Write-Host "Added $binDir to user PATH (open a new terminal to pick it up everywhere)."
}

Write-Host "Installed clanker-drive ($target) to $dstBin"
Write-Host "Installed skill to $(Join-Path $skillDir 'SKILL.md')"
Write-Host "Wrote config to $(Join-Path $cfgDir 'config.json') (sync dir: $syncDir)"
Write-Host "Next: run 'clanker-drive sync' or 'clanker-drive daemon install' to keep $syncDir live-synced."
`;
}

async function runMaintenanceAndBackup(env: Env): Promise<{
  pruned_versions: number;
  backed_up: boolean;
  count?: number;
  latest_seq?: number;
  key?: string;
}> {
  const stub = getStub(env);
  const { pruned } = await stub.pruneVersions();
  if (!env.BACKUP_BUCKET) {
    return { pruned_versions: pruned, backed_up: false };
  }
  const dateKey = `backups/${new Date().toISOString().slice(0, 10)}.ndjson`;
  const latestKey = "backups/latest.ndjson";
  const opts = { httpMetadata: { contentType: "application/x-ndjson; charset=utf-8" } };

  const first = await stub.exportNdjsonChunk({ maxBytes: 8 * 1024 * 1024 });
  if (!first.has_more) {
    await env.BACKUP_BUCKET.put(dateKey, first.ndjson, opts);
    await env.BACKUP_BUCKET.put(latestKey, first.ndjson, opts);
    return {
      pruned_versions: pruned,
      backed_up: true,
      count: first.count,
      latest_seq: first.latest_seq,
      key: dateKey,
    };
  }

  // Multi-chunk streaming upload via R2 multipart uploads.
  // R2 requires every non-trailing part to have the EXACT same byte size (>= 5 MiB).
  const PART_SIZE = 5 * 1024 * 1024;
  const enc = new TextEncoder();
  const upDate = await env.BACKUP_BUCKET.createMultipartUpload(dateKey, opts);
  const upLatest = await env.BACKUP_BUCKET.createMultipartUpload(latestKey, opts);
  const partsDate: R2UploadedPart[] = [];
  const partsLatest: R2UploadedPart[] = [];
  let totalCount = 0;
  let latestSeq = first.latest_seq;
  let partNum = 1;
  let chunk = first;
  let pending: Uint8Array = new Uint8Array(0);

  const appendBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => {
    if (a.byteLength === 0) return b;
    if (b.byteLength === 0) return a;
    const out = new Uint8Array(a.byteLength + b.byteLength);
    out.set(a, 0);
    out.set(b, a.byteLength);
    return out;
  };

  try {
    while (true) {
      totalCount += chunk.count;
      latestSeq = chunk.latest_seq;
      if (chunk.ndjson.length > 0) {
        pending = appendBytes(pending, enc.encode(chunk.ndjson));
      }
      while (pending.byteLength >= PART_SIZE) {
        const slice = pending.slice(0, PART_SIZE);
        pending = pending.slice(PART_SIZE);
        const [p1, p2] = await Promise.all([
          upDate.uploadPart(partNum, slice),
          upLatest.uploadPart(partNum, slice),
        ]);
        partsDate.push(p1);
        partsLatest.push(p2);
        partNum++;
      }
      if (!chunk.has_more) break;
      chunk = await stub.exportNdjsonChunk({ afterPath: chunk.last_path, maxBytes: 4 * 1024 * 1024 });
    }
    if (pending.byteLength > 0) {
      const [p1, p2] = await Promise.all([
        upDate.uploadPart(partNum, pending),
        upLatest.uploadPart(partNum, pending),
      ]);
      partsDate.push(p1);
      partsLatest.push(p2);
    }
    await Promise.all([upDate.complete(partsDate), upLatest.complete(partsLatest)]);
  } catch (err) {
    await Promise.allSettled([upDate.abort(), upLatest.abort()]);
    throw err;
  }

  return {
    pruned_versions: pruned,
    backed_up: true,
    count: totalCount,
    latest_seq: latestSeq,
    key: dateKey,
  };
}

function requireWrite(p: Principal): Response | null {
  if (p.scope !== "rw") {
    return errResp(403, "forbidden", "write scope ('rw') required");
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    const tokens = parseTokens(env.CLANKER_DRIVE_TOKENS);
    const principal = await authenticate(request.headers.get("Authorization"), tokens);
    if (!principal) {
      return errResp(401, "unauthorized", "missing or invalid bearer token", undefined, false);
    }

    // Distribution endpoints (ro/rw)
    if (method === "GET" && pathname === "/install") {
      return new Response(installerScript(), {
        status: 200,
        headers: baseHeaders({ "Content-Type": "text/x-shellscript; charset=utf-8" }),
      });
    }

    if (method === "GET" && pathname === "/install.ps1") {
      return new Response(windowsInstallerScript(), {
        status: 200,
        headers: baseHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
      });
    }

    if (method === "GET" && pathname === "/skill") {
      return new Response(SKILL_MD, {
        status: 200,
        headers: baseHeaders({ "Content-Type": "text/markdown; charset=utf-8" }),
      });
    }

    if (method === "GET" && pathname.startsWith("/bin/")) {
      const target = pathname.slice("/bin/".length);
      if (!VALID_TARGETS.has(target)) {
        return errResp(404, "unknown_target", `unknown binary target '${target}'`);
      }
      if (!env.ASSETS) {
        return errResp(503, "assets_unavailable", "binary assets binding is not configured");
      }
      const ext = target.startsWith("windows-") ? ".exe" : "";
      const filename = `clanker-drive-${target}${ext}`;
      const assetUrl = new URL(`/${filename}`, request.url);
      const assetResp = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: "GET" }));
      if (!assetResp.ok) {
        return errResp(404, "binary_not_found", `binary for target '${target}' not found in assets`);
      }
      const headers = baseHeaders({
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${filename}"`,
      });
      const sha = BINARY_SHA256[target];
      if (sha) headers.set("X-Clanker-Drive-SHA256", sha);
      const len = assetResp.headers.get("Content-Length");
      if (len) headers.set("Content-Length", len);
      return new Response(assetResp.body, { status: 200, headers });
    }

    const stub = getStub(env);

    // Notify-only WebSocket Hibernation channel (must use stub.fetch, not RPC)
    if (method === "GET" && pathname === "/v1/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return errResp(426, "upgrade_required", "expected Upgrade: websocket header");
      }
      const fwdHeaders = new Headers(request.headers);
      fwdHeaders.delete("X-CD-Label");
      fwdHeaders.delete("X-CD-Scope");
      fwdHeaders.delete("X-CD-Token-Hash");
      fwdHeaders.set("X-CD-Label", principal.label);
      fwdHeaders.set("X-CD-Scope", principal.scope);
      fwdHeaders.set("X-CD-Token-Hash", principal.tokenHash);
      const wsReq = new Request(new URL("/v1/ws", request.url).toString(), {
        method: "GET",
        headers: fwdHeaders,
      });
      return stub.fetch(wsReq);
    }

    // Read endpoints
    if (method === "GET" && pathname === "/v1/health") {
      return fromDo(await stub.health());
    }

    if (method === "GET" && pathname === "/v1/changes") {
      const since = parseNonNegSafeInt(url.searchParams.get("since"));
      const limit = parseNonNegSafeInt(url.searchParams.get("limit"));
      const maxBytes = parseNonNegSafeInt(url.searchParams.get("max_bytes"));
      if (!since.ok || !limit.ok || !maxBytes.ok) {
        return errResp(400, "invalid_param", "since, limit, and max_bytes must be non-negative integers");
      }
      return fromDo(await stub.getChanges({ since: since.value ?? 0, limit: limit.value, maxBytes: maxBytes.value }));
    }

    if (method === "GET" && pathname === "/v1/files") {
      const prefix = url.searchParams.get("prefix") ?? undefined;
      return fromDo(await stub.listFiles({ prefix }));
    }

    if (method === "GET" && pathname === "/v1/file") {
      const path = url.searchParams.get("path") ?? "";
      return fromDo(await stub.getFile({ path }));
    }

    if (method === "GET" && pathname === "/v1/search") {
      const q = url.searchParams.get("q") ?? "";
      const prefix = url.searchParams.get("prefix") ?? undefined;
      const limit = parseNonNegSafeInt(url.searchParams.get("limit"));
      if (!limit.ok) {
        return errResp(400, "invalid_param", "limit must be a non-negative integer");
      }
      return fromDo(await stub.search({ q, prefix, limit: limit.value }));
    }

    if (method === "GET" && pathname === "/v1/history") {
      const path = url.searchParams.get("path") ?? "";
      const seq = parseNonNegSafeInt(url.searchParams.get("seq"));
      if (!seq.ok) {
        return errResp(400, "invalid_param", "seq must be a non-negative integer");
      }
      return fromDo(await stub.history({ path, seq: seq.value }));
    }

    // Write endpoints
    if (method === "PUT" && pathname === "/v1/file") {
      const denied = requireWrite(principal);
      if (denied) return denied;
      const body = await readJsonBody(request, MAX_FILE_JSON_BYTES);
      if (body instanceof Response) return body;
      const baseSeq = parseNonNegSafeInt(body.base_seq);
      if (!baseSeq.ok) {
        return errResp(400, "invalid_base_seq", "base_seq must be a non-negative integer");
      }
      return fromDo(
        await stub.putFile({
          path: body.path as string,
          content: body.content as string,
          baseSeq: baseSeq.value,
          force: body.force === true,
          actor: principal.label,
        }),
      );
    }

    if (method === "PATCH" && pathname === "/v1/file") {
      const denied = requireWrite(principal);
      if (denied) return denied;
      const body = await readJsonBody(request, MAX_FILE_JSON_BYTES);
      if (body instanceof Response) return body;
      const baseSeq = parseNonNegSafeInt(body.base_seq);
      if (!baseSeq.ok) {
        return errResp(400, "invalid_base_seq", "base_seq must be a non-negative integer");
      }
      return fromDo(
        await stub.patchFile({
          path: body.path as string,
          oldStr: body.old_str as string,
          newStr: body.new_str as string,
          baseSeq: baseSeq.value,
          actor: principal.label,
        }),
      );
    }

    if (method === "DELETE" && pathname === "/v1/file") {
      const denied = requireWrite(principal);
      if (denied) return denied;
      const path = url.searchParams.get("path") ?? "";
      const rawBase = url.searchParams.get("base_seq");
      const baseSeq = parseNonNegSafeInt(rawBase);
      if (!baseSeq.ok) {
        return errResp(400, "invalid_base_seq", "base_seq must be a non-negative integer");
      }
      const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
      return fromDo(await stub.deleteFile({ path, baseSeq: baseSeq.value, force, actor: principal.label }));
    }

    if (method === "POST" && pathname === "/v1/move") {
      const denied = requireWrite(principal);
      if (denied) return denied;
      const body = await readJsonBody(request, MAX_SMALL_JSON_BYTES);
      if (body instanceof Response) return body;
      const baseSeq = parseNonNegSafeInt(body.base_seq);
      if (!baseSeq.ok) {
        return errResp(400, "invalid_base_seq", "base_seq must be a non-negative integer");
      }
      return fromDo(
        await stub.moveFile({
          from: body.from as string,
          to: body.to as string,
          baseSeq: baseSeq.value,
          actor: principal.label,
        }),
      );
    }

    if (method === "POST" && pathname === "/v1/backup") {
      const denied = requireWrite(principal);
      if (denied) return denied;
      const res = await runMaintenanceAndBackup(env);
      return jsonResp(res, 200);
    }

    return errResp(404, "not_found", `no route for ${method} ${pathname}`);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runMaintenanceAndBackup(env));
  },
};

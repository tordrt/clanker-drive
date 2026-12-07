import type { Env } from "./env.d.ts";
import { authenticate, parseTokens, type Principal } from "./auth.ts";
import { ClankerDriveDO, type DoResult, type FileRecord, type UploadSession } from "./drive-do.ts";
import { BINARY_SHA256, DRIVE_VERSION, SKILL_FILES, SKILL_MD } from "./bundle.ts";
import { handleMcpPayload, SUPPORTED_PROTOCOL_VERSIONS, type McpBackend } from "./mcp.ts";
import {
  DEFAULT_BINARY_CONTENT_TYPE,
  DEFAULT_DIRECT_MAX_FILE_BYTES,
  DEFAULT_MULTIPART_PART_SIZE_BYTES,
  DEFAULT_MULTIPART_THRESHOLD_BYTES,
  DEFAULT_PRESSURE_BYTES,
  DEFAULT_TEXT_CONTENT_TYPE,
  DEFAULT_WORKER_MAX_FILE_BYTES,
  DriveError,
  EMPTY_SHA256,
  HARD_MAX_DIRECT_FILE_BYTES,
  MAX_MULTIPART_PART_SIZE_BYTES,
  MIN_MULTIPART_PART_SIZE_BYTES,
  computeMultipartPlan,
  isValidSha256Base64,
  isValidSha256Hex,
  multipartPartLength,
  parseEnvBytes,
  sanitizeContentType,
  sha256HexToBase64,
} from "./paths.ts";
import {
  type CompletedPartInput,
  type R2S3Config,
  presignGetObject,
  presignPutObject,
  presignUploadPart,
  resolveR2S3Config,
  s3AbortMultipartUpload,
  s3CompleteMultipartUpload,
  s3CreateMultipartUpload,
  s3HeadObject,
} from "./r2-s3.ts";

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
const MAX_UPLOAD_CONTROL_JSON_BYTES = 4 * 1024 * 1024; // 4 MiB for multipart /parts and /complete (up to 10,000 parts)
const DEFAULT_GC_GRACE_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_GC_LIST_PAGES = 20; // up to 10,000 blobs per nightly run
const SINGLE_UPLOAD_TTL_MS = 30 * 60 * 1000; // 30 min
const MULTIPART_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000; // 2 h initial (extended on /parts up to 24 h)
const PRESIGN_PUT_EXPIRES_S = 30 * 60; // 30 min
const PRESIGN_GET_EXPIRES_S = 15 * 60; // 15 min
const MAX_INITIAL_PRESIGNED_PARTS = 64;
const MAX_PARTS_PER_SIGN_REQ = 128;

function directMaxFileBytes(env: Env): number {
  return parseEnvBytes(
    env.CLANKER_DRIVE_MAX_FILE_BYTES,
    DEFAULT_DIRECT_MAX_FILE_BYTES,
    1024,
    HARD_MAX_DIRECT_FILE_BYTES,
  );
}

function workerMaxFileBytes(env: Env): number {
  if (resolveR2S3Config(env)) {
    return Math.min(DEFAULT_WORKER_MAX_FILE_BYTES, directMaxFileBytes(env));
  }
  return parseEnvBytes(env.CLANKER_DRIVE_MAX_FILE_BYTES, DEFAULT_WORKER_MAX_FILE_BYTES, 1024, 500 * 1024 * 1024);
}

function multipartThresholdBytes(env: Env): number {
  return parseEnvBytes(
    env.CLANKER_DRIVE_MULTIPART_THRESHOLD_BYTES,
    DEFAULT_MULTIPART_THRESHOLD_BYTES,
    1024,
    MAX_MULTIPART_PART_SIZE_BYTES,
  );
}

function multipartPartSizeBytes(env: Env, s3: R2S3Config): number {
  const minPart = s3.customEndpoint ? 1024 : MIN_MULTIPART_PART_SIZE_BYTES;
  return parseEnvBytes(
    env.CLANKER_DRIVE_MULTIPART_PART_SIZE_BYTES,
    DEFAULT_MULTIPART_PART_SIZE_BYTES,
    minPart,
    MAX_MULTIPART_PART_SIZE_BYTES,
  );
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

async function headBlob(
  env: Env,
  s3: R2S3Config | null,
  blobKey: string,
): Promise<{ exists: boolean; size?: number; checksumSha256?: string }> {
  if (s3?.customEndpoint) {
    const s3Res = await s3HeadObject(s3, blobKey);
    if (s3Res.exists) return s3Res;
    if (env.DRIVE_BUCKET) {
      const r2Head = await env.DRIVE_BUCKET.head(blobKey);
      if (r2Head) {
        return {
          exists: true,
          size: r2Head.size,
          checksumSha256: r2Head.checksums?.sha256 ? arrayBufferToBase64(r2Head.checksums.sha256) : undefined,
        };
      }
    }
    return { exists: false };
  }
  if (env.DRIVE_BUCKET) {
    const r2Head = await env.DRIVE_BUCKET.head(blobKey);
    if (r2Head) {
      return {
        exists: true,
        size: r2Head.size,
        checksumSha256: r2Head.checksums?.sha256 ? arrayBufferToBase64(r2Head.checksums.sha256) : undefined,
      };
    }
  }
  if (s3) {
    return s3HeadObject(s3, blobKey);
  }
  return { exists: false };
}

function workerSoftOffloadBytes(env: Env): number {
  const pressure = parseEnvBytes(env.CLANKER_DRIVE_PRESSURE_BYTES, DEFAULT_PRESSURE_BYTES, 64 * 1024 * 1024);
  return Math.floor(pressure * 0.87); // ~6.5 GB for 7.5 GB default
}

async function cancelBodyQuietly(request: Request): Promise<void> {
  try {
    if (request.body) await request.body.cancel();
  } catch {
    // ignore
  }
}

async function resolveSpillToR2(
  env: Env,
  stub: DurableObjectStub<ClankerDriveDO>,
  res: DoResult<FileRecord & { unchanged?: boolean }>,
  actor: string,
): Promise<DoResult<FileRecord & { unchanged?: boolean }>> {
  if (res.ok || res.code !== "spill_to_r2" || !env.DRIVE_BUCKET || !res.details) {
    return res;
  }
  const d = res.details as {
    path: string;
    hash: string;
    size: number;
    content: string;
    content_type: string;
    base_seq?: number;
    force?: boolean;
  };
  const blobKey = `blobs/${d.hash}`;
  const bytes = new TextEncoder().encode(d.content);
  const pre = (await stub.preflightBlobPut({
    path: d.path,
    hash: d.hash,
    size: d.size,
    baseSeq: d.base_seq,
    force: d.force,
  })) as DoResult<
    | { status: "unchanged"; file: FileRecord }
    | { status: "upload"; path: string; blob_key: string; blob_referenced: boolean; lease_id?: string }
  >;
  if (!pre.ok) return pre;
  if (pre.data.status === "unchanged") {
    return { ok: true, data: { ...pre.data.file, unchanged: true } };
  }
  const leaseId = pre.data.lease_id;
  let commitCalled = false;
  try {
    let dedupSkippedPut = false;
    if (pre.data.blob_referenced) {
      const head = await env.DRIVE_BUCKET.head(blobKey);
      if (head && head.size === d.size) {
        dedupSkippedPut = true;
      }
    }
    if (!dedupSkippedPut) {
      await env.DRIVE_BUCKET.put(blobKey, bytes, {
        sha256: d.hash,
        httpMetadata: { contentType: d.content_type },
      });
    }
    commitCalled = true;
    return await stub.commitBlobFile({
      path: d.path,
      hash: d.hash,
      size: d.size,
      contentType: d.content_type,
      blobKey,
      baseSeq: d.base_seq,
      force: d.force,
      dedupSkippedPut,
      leaseId,
      actor,
    });
  } finally {
    if (leaseId && !commitCalled) {
      await stub.releaseBlobLease(blobKey, leaseId).catch(() => {});
    }
  }
}

async function handleSpillToR2(
  env: Env,
  stub: DurableObjectStub<ClankerDriveDO>,
  res: DoResult<FileRecord & { unchanged?: boolean }>,
  actor: string,
): Promise<Response> {
  return fromDo(await resolveSpillToR2(env, stub, res, actor));
}

async function performRestore(
  env: Env,
  stub: DurableObjectStub<ClankerDriveDO>,
  path: string,
  seq: number,
  actor: string,
): Promise<DoResult<FileRecord>> {
  const hist = (await stub.history({ path, seq })) as DoResult<{ path: string; version?: FileRecord }>;
  if (!hist.ok) return hist;
  const ver = hist.data.version;
  if (!ver) return { ok: false, status: 404, code: "not_found", message: `version seq=${seq} not found` };
  if (ver.deleted) {
    return {
      ok: false,
      status: 400,
      code: "version_deleted",
      message: `seq ${seq} is a delete tombstone; pick an earlier non-deleted seq`,
    };
  }
  if (ver.storage === "r2") {
    if (!env.DRIVE_BUCKET || !ver.blob_key) {
      return {
        ok: false,
        status: 503,
        code: "blob_storage_not_configured",
        message: "R2 blob storage (DRIVE_BUCKET) is not configured",
      };
    }
    const head = await headBlob(env, resolveR2S3Config(env), ver.blob_key);
    if (!head.exists) {
      return {
        ok: false,
        status: 410,
        code: "blob_gone",
        message: `historical blob '${ver.blob_key}' is no longer present in R2`,
      };
    }
  }
  return stub.restoreFile({ path, seq, actor });
}

function createMcpBackend(env: Env, stub: DurableObjectStub<ClankerDriveDO>): McpBackend {
  return {
    listFiles: (opts) => stub.listFiles(opts),
    search: (opts) => stub.search(opts),
    getFile: (opts) => stub.getFile(opts),
    readR2Text: async (blobKey, maxBytes) => {
      if (!env.DRIVE_BUCKET) return null;
      const obj = await env.DRIVE_BUCKET.get(blobKey);
      if (!obj) return null;
      if (obj.size > maxBytes) {
        await obj.body?.cancel().catch(() => {});
        return null;
      }
      try {
        const buf = await obj.arrayBuffer();
        if (buf.byteLength > maxBytes) return null;
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf);
      } catch {
        return null;
      }
    },
    history: (opts) => stub.history(opts),
    health: () => stub.health(),
    putFile: async (opts) => resolveSpillToR2(env, stub, await stub.putFile(opts), opts.actor),
    patchFile: async (opts) => resolveSpillToR2(env, stub, await stub.patchFile(opts), opts.actor),
    deleteFile: (opts) => stub.deleteFile(opts),
    moveFile: (opts) => stub.moveFile(opts),
    restoreFile: (opts) => performRestore(env, stub, opts.path, opts.seq, opts.actor),
  };
}

async function streamRawFileResponse(env: Env, rec: FileRecord): Promise<Response> {
  if (rec.storage === "r2") {
    if (!env.DRIVE_BUCKET || !rec.blob_key) {
      return errResp(503, "blob_storage_not_configured", "R2 blob storage (DRIVE_BUCKET) is not configured");
    }
    const obj = await env.DRIVE_BUCKET.get(rec.blob_key);
    if (!obj) {
      return errResp(404, "blob_not_found", `blob '${rec.blob_key}' not found in R2`);
    }
    const headers = baseHeaders({
      "Content-Type": rec.content_type || obj.httpMetadata?.contentType || DEFAULT_BINARY_CONTENT_TYPE,
      "Content-Length": String(obj.size),
      "Content-Disposition": "attachment",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Clanker-Drive-SHA256": rec.hash,
      "X-Clanker-Drive-Storage": "r2",
    });
    return new Response(obj.body, { status: 200, headers });
  }
  const bytes = new TextEncoder().encode(rec.content);
  const headers = baseHeaders({
    "Content-Type": rec.content_type || DEFAULT_TEXT_CONTENT_TYPE,
    "Content-Length": String(bytes.byteLength),
    "Content-Disposition": "attachment",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Clanker-Drive-SHA256": rec.hash,
    "X-Clanker-Drive-Storage": "inline",
  });
  return new Response(bytes, { status: 200, headers });
}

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

async function readRawJsonValue(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; code: string; message: string }> {
  const cl = request.headers.get("Content-Length");
  if (cl !== null) {
    const parsedLen = Number(cl);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { ok: false, status: 413, code: "payload_too_large", message: `request body exceeds ${maxBytes} bytes` };
    }
  }
  if (!request.body) {
    return { ok: false, status: 400, code: "invalid_json", message: "empty request body" };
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
          return { ok: false, status: 413, code: "payload_too_large", message: `request body exceeds ${maxBytes} bytes` };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, status: 400, code: "invalid_json", message: "failed to read request body" };
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(combined);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, code: "invalid_json", message: "failed to parse JSON body" };
  }
}

async function readJsonBody(request: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
  const parsed = await readRawJsonValue(request, maxBytes);
  if (!parsed.ok) {
    return errResp(parsed.status, parsed.code, parsed.message);
  }
  if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return errResp(400, "invalid_json", "request body must be a JSON object");
  }
  return parsed.value as Record<string, unknown>;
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
  const skillFileList = Object.keys(SKILL_FILES)
    .map((f) => `'${f.replace(/'/g, "'\\''")}'`)
    .join(" ");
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
TMP_SKILL=""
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

for SKILL_FILE in ${skillFileList}; do
  SKILL_DEST="$SKILL_DIR/$SKILL_FILE"
  mkdir -p "$(dirname "$SKILL_DEST")"
  TMP_SKILL="$(mktemp "$(dirname "$SKILL_DEST")/.skill-install.XXXXXX")"
  curl -fsSg -K "$TMP_CURL_CFG" -o "$TMP_SKILL" -- "$CLANKER_DRIVE_URL/skill/$SKILL_FILE"
  chmod 0644 "$TMP_SKILL"
  mv "$TMP_SKILL" "$SKILL_DEST"
  TMP_SKILL=""
done

CLANKER_DRIVE_URL="$CLANKER_DRIVE_URL" CLANKER_DRIVE_TOKEN="$CLANKER_DRIVE_TOKEN" CLANKER_DRIVE_DIR="$SYNC_DIR" CLANKER_DRIVE_CONFIG="$CFG_DIR/config.json" "$BIN_DIR/clanker-drive" init >/dev/null

echo "Installed clanker-drive ($TARGET) to $BIN_DIR/clanker-drive"
echo "Installed skill files to $SKILL_DIR"
echo "Wrote config to $CFG_DIR/config.json (sync dir: $SYNC_DIR)"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "Note: add $BIN_DIR to your PATH" ;;
esac
echo "Next: run 'clanker-drive sync' or 'clanker-drive daemon install' to keep $SYNC_DIR live-synced."
`;
}

function windowsInstallerScript(): string {
  const psSkillFiles = Object.keys(SKILL_FILES)
    .map((f) => `'${f.replace(/'/g, "''")}'`)
    .join(", ");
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

  $skillFiles = @(${psSkillFiles})
  foreach ($sf in $skillFiles) {
    $dstSkill = Join-Path $skillDir ($sf -replace '/', '\\')
    $dstParent = Split-Path -Parent $dstSkill
    New-Item -ItemType Directory -Force -Path $dstParent | Out-Null
    Invoke-WebRequest -Uri "$driveUrl/skill/$sf" -Headers $headers -MaximumRedirection 0 -OutFile $tmpSkill -UseBasicParsing
    Move-Item -Force $tmpSkill $dstSkill
  }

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
Write-Host "Installed skill files to $skillDir"
Write-Host "Wrote config to $(Join-Path $cfgDir 'config.json') (sync dir: $syncDir)"
Write-Host "Next: run 'clanker-drive sync' or 'clanker-drive daemon install' to keep $syncDir live-synced."
`;
}

async function runMaintenanceAndBackup(
  env: Env,
  opts?: { gcGraceMs?: number },
): Promise<{
  pruned_versions: number;
  offloaded_versions: number;
  aborted_uploads: number;
  gc_blobs_scanned: number;
  gc_blobs_deleted: number;
  backed_up: boolean;
  count?: number;
  latest_seq?: number;
  key?: string;
}> {
  const stub = getStub(env);
  const { pruned } = await stub.pruneVersions();

  let offloadedVersions = 0;
  let abortedUploads = 0;
  let gcScanned = 0;
  let gcDeleted = 0;

  // 0. Abort expired direct/multipart upload sessions so R2 doesn't retain orphaned multipart parts.
  const s3Cfg = resolveR2S3Config(env);
  for (let batch = 0; batch < 5; batch++) {
    const expiredSessions = await stub.listExpiredUploadSessions(100);
    if (expiredSessions.length === 0) break;
    let progressed = 0;
    for (const sess of expiredSessions) {
      if (sess.mode === "multipart" && sess.r2_upload_id && s3Cfg) {
        try {
          await s3AbortMultipartUpload(s3Cfg, { key: sess.blob_key, uploadId: sess.r2_upload_id });
          abortedUploads++;
        } catch {
          // Leave row for retry on next maintenance pass if R2 abort transiently failed.
          continue;
        }
      }
      const del = await stub.deleteUploadSession(sess.upload_id).catch(() => null);
      if (del && del.ok && del.data.deleted) {
        progressed++;
      }
    }
    if (progressed === 0 || expiredSessions.length < 100) break;
  }

  // 1. Offload old inline file_versions to R2 if DO SQLite is approaching pressure threshold.
  if (env.DRIVE_BUCKET) {
    const softThreshold = workerSoftOffloadBytes(env);
    const offload = await stub.listOffloadableVersions({
      minDbSizeBytes: softThreshold,
      minBytes: 32 * 1024,
      limit: 50,
      maxBytes: 4 * 1024 * 1024,
    });
    if (offload.db_size_bytes >= softThreshold && offload.versions.length > 0) {
      const enc = new TextEncoder();
      for (const v of offload.versions) {
        const blobKey = `blobs/${v.hash}`;
        const lease = await stub.acquireBlobLease(blobKey);
        if (!lease.ok || !lease.lease_id) continue;
        try {
          const existing = await env.DRIVE_BUCKET.head(blobKey);
          if (!existing || existing.size !== v.size) {
            await env.DRIVE_BUCKET.put(blobKey, enc.encode(v.content), {
              sha256: v.hash,
              httpMetadata: { contentType: v.content_type || DEFAULT_TEXT_CONTENT_TYPE },
            });
          }
          await stub.markVersionOffloaded(v.seq, blobKey);
          offloadedVersions++;
        } finally {
          await stub.releaseBlobLease(blobKey, lease.lease_id).catch(() => {});
        }
      }
    }

    // 2. Safe R2 blob GC (runs BEFORE optional BACKUP_BUCKET check).
    const minGraceMs = env.CLANKER_DRIVE_ALLOW_SHORT_GC_GRACE === "1" ? 0 : 15 * 60 * 1000;
    const graceMs = Math.max(minGraceMs, opts?.gcGraceMs ?? DEFAULT_GC_GRACE_MS);
    const cutoffMs = Date.now() - graceMs;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_GC_LIST_PAGES; page++) {
      const listed = await env.DRIVE_BUCKET.list({ prefix: "blobs/", limit: 500, cursor });
      gcScanned += listed.objects.length;
      const oldKeys: string[] = [];
      for (const obj of listed.objects) {
        if (obj.uploaded.getTime() <= cutoffMs) {
          oldKeys.push(obj.key);
        }
      }
      if (oldKeys.length > 0) {
        const { keys: toDelete } = await stub.beginBlobGc(oldKeys);
        if (toDelete.length > 0) {
          try {
            await env.DRIVE_BUCKET.delete(toDelete);
            gcDeleted += toDelete.length;
          } finally {
            await stub.finishBlobGc(toDelete);
          }
        }
      }
      if (!listed.truncated) break;
      cursor = listed.cursor;
    }
  }

  if (!env.BACKUP_BUCKET) {
    return {
      pruned_versions: pruned,
      offloaded_versions: offloadedVersions,
      aborted_uploads: abortedUploads,
      gc_blobs_scanned: gcScanned,
      gc_blobs_deleted: gcDeleted,
      backed_up: false,
    };
  }
  const dateKey = `backups/${new Date().toISOString().slice(0, 10)}.ndjson`;
  const latestKey = "backups/latest.ndjson";
  const putOpts = { httpMetadata: { contentType: "application/x-ndjson; charset=utf-8" } };

  const first = await stub.exportNdjsonChunk({ maxBytes: 8 * 1024 * 1024 });
  if (!first.has_more) {
    await env.BACKUP_BUCKET.put(dateKey, first.ndjson, putOpts);
    await env.BACKUP_BUCKET.put(latestKey, first.ndjson, putOpts);
    return {
      pruned_versions: pruned,
      offloaded_versions: offloadedVersions,
      aborted_uploads: abortedUploads,
      gc_blobs_scanned: gcScanned,
      gc_blobs_deleted: gcDeleted,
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
  const upDate = await env.BACKUP_BUCKET.createMultipartUpload(dateKey, putOpts);
  const upLatest = await env.BACKUP_BUCKET.createMultipartUpload(latestKey, putOpts);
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
    offloaded_versions: offloadedVersions,
    aborted_uploads: abortedUploads,
    gc_blobs_scanned: gcScanned,
    gc_blobs_deleted: gcDeleted,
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

    if (method === "GET" && pathname === "/skill/manifest.json") {
      return jsonResp({ files: Object.keys(SKILL_FILES) });
    }

    if (method === "GET" && pathname.startsWith("/skill/")) {
      const rel = pathname.slice("/skill/".length);
      if (!Object.prototype.hasOwnProperty.call(SKILL_FILES, rel)) {
        return errResp(404, "skill_file_not_found", `skill file '${rel}' not found`);
      }
      const ct = rel.endsWith(".md") ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8";
      return new Response(SKILL_FILES[rel], {
        status: 200,
        headers: baseHeaders({ "Content-Type": ct }),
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

    // Stateless Streamable HTTP MCP endpoint (ro/rw; tools filtered & enforced by principal.scope)
    if (pathname === "/mcp") {
      const origin = request.headers.get("Origin");
      if (origin !== null && origin !== url.origin) {
        return errResp(403, "forbidden_origin", "cross-origin requests to /mcp are not allowed");
      }
      if (method !== "POST") {
        return new Response(
          JSON.stringify({
            error: {
              code: "method_not_allowed",
              message: "MCP endpoint supports POST (stateless Streamable HTTP JSON-RPC 2.0)",
            },
          }),
          {
            status: 405,
            headers: baseHeaders({
              "Content-Type": "application/json; charset=utf-8",
              Allow: "POST",
            }),
          },
        );
      }
      const protoHeader = request.headers.get("MCP-Protocol-Version")?.trim();
      if (protoHeader && !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(protoHeader)) {
        return jsonResp(
          {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: `Unsupported MCP-Protocol-Version: ${protoHeader}`,
            },
          },
          400,
        );
      }
      const parsed = await readRawJsonValue(request, MAX_FILE_JSON_BYTES);
      if (!parsed.ok) {
        return jsonResp(
          {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: parsed.status === 413 ? -32600 : -32700,
              message: parsed.message,
            },
          },
          parsed.status,
        );
      }
      const mcpRes = await handleMcpPayload(parsed.value, {
        principal,
        backend: createMcpBackend(env, stub),
        serverVersion: DRIVE_VERSION,
      });
      if (mcpRes.status === 202 || mcpRes.body === null) {
        return new Response(null, { status: 202, headers: baseHeaders() });
      }
      return jsonResp(mcpRes.body, mcpRes.status);
    }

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
      const raw = url.searchParams.get("raw") === "1" || url.searchParams.get("raw") === "true";
      const res = await stub.getFile({ path });
      if (!res.ok || !raw) return fromDo(res);
      return streamRawFileResponse(env, res.data);
    }

    if (method === "POST" && pathname.startsWith("/v1/blob/") && pathname.endsWith("/presign-get")) {
      if (!env.DRIVE_BUCKET) {
        return errResp(503, "blob_storage_not_configured", "R2 blob storage (DRIVE_BUCKET) is not configured");
      }
      const s3 = resolveR2S3Config(env);
      if (!s3) {
        return errResp(501, "direct_upload_not_configured", "R2 S3 credentials are not configured for presigned URLs");
      }
      const rawHash = pathname.slice("/v1/blob/".length, -"/presign-get".length);
      if (!isValidSha256Hex(rawHash)) {
        return errResp(400, "invalid_hash", "blob hash must be a 64-character hex SHA-256");
      }
      const hash = rawHash.toLowerCase();
      const blobKey = `blobs/${hash}`;
      const head = await headBlob(env, s3, blobKey);
      if (!head.exists) {
        return errResp(404, "blob_not_found", `blob '${hash}' not found`);
      }
      const signed = await presignGetObject(s3, { key: blobKey, expiresSeconds: PRESIGN_GET_EXPIRES_S });
      return jsonResp({
        ...signed,
        hash,
        size: head.size ?? -1,
      });
    }

    if (method === "GET" && pathname.startsWith("/v1/blob/")) {
      if (!env.DRIVE_BUCKET) {
        return errResp(503, "blob_storage_not_configured", "R2 blob storage (DRIVE_BUCKET) is not configured");
      }
      const rawHash = pathname.slice("/v1/blob/".length);
      if (!isValidSha256Hex(rawHash)) {
        return errResp(400, "invalid_hash", "blob hash must be a 64-character hex SHA-256");
      }
      const hash = rawHash.toLowerCase();
      const obj = await env.DRIVE_BUCKET.get(`blobs/${hash}`);
      if (!obj) {
        return errResp(404, "blob_not_found", `blob '${hash}' not found`);
      }
      const headers = baseHeaders({
        "Content-Type": obj.httpMetadata?.contentType || DEFAULT_BINARY_CONTENT_TYPE,
        "Content-Length": String(obj.size),
        "Content-Disposition": "attachment",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Clanker-Drive-SHA256": hash,
        "X-Clanker-Drive-Storage": "r2",
      });
      return new Response(obj.body, { status: 200, headers });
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
      const raw = url.searchParams.get("raw") === "1" || url.searchParams.get("raw") === "true";
      const res = await stub.history({ path, seq: seq.value });
      if (!res.ok || !raw || !res.data.version) return fromDo(res);
      if (res.data.version.deleted) {
        return errResp(410, "version_deleted", `version seq=${seq.value} for '${path}' is a delete tombstone`);
      }
      return streamRawFileResponse(env, res.data.version);
    }

    // Write endpoints
    if (method === "PUT" && pathname === "/v1/file/raw") {
      const denied = requireWrite(principal);
      if (denied) {
        await cancelBodyQuietly(request);
        return denied;
      }
      if (!env.DRIVE_BUCKET) {
        await cancelBodyQuietly(request);
        return errResp(501, "blob_storage_not_configured", "R2 blob storage (DRIVE_BUCKET) is not configured");
      }
      const path = url.searchParams.get("path") ?? "";
      const baseSeq = parseNonNegSafeInt(url.searchParams.get("base_seq"));
      if (!baseSeq.ok) {
        await cancelBodyQuietly(request);
        return errResp(400, "invalid_base_seq", "base_seq must be a non-negative integer");
      }
      const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";

      const rawSha = request.headers.get("X-Clanker-Drive-SHA256");
      if (!isValidSha256Hex(rawSha)) {
        await cancelBodyQuietly(request);
        return errResp(400, "invalid_hash", "X-Clanker-Drive-SHA256 header must be a 64-character hex SHA-256");
      }
      const expectedSha = rawSha.toLowerCase();

      const clHeader = request.headers.get("Content-Length");
      if (clHeader === null || !/^\d+$/.test(clHeader.trim())) {
        await cancelBodyQuietly(request);
        return errResp(411, "length_required", "Content-Length header is required for raw uploads");
      }
      const contentLength = Number(clHeader.trim());
      const maxBytes = workerMaxFileBytes(env);
      if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > maxBytes) {
        await cancelBodyQuietly(request);
        return errResp(413, "file_too_large", `file exceeds ${maxBytes} bytes (${contentLength} bytes)`, {
          size: contentLength,
          max_bytes: maxBytes,
        });
      }
      const contentType = sanitizeContentType(request.headers.get("Content-Type"), DEFAULT_BINARY_CONTENT_TYPE);

      const pre = await stub.preflightBlobPut({
        path,
        hash: expectedSha,
        size: contentLength,
        baseSeq: baseSeq.value,
        force,
      });
      if (!pre.ok) {
        await cancelBodyQuietly(request);
        return fromDo(pre);
      }
      if (pre.data.status === "unchanged") {
        await cancelBodyQuietly(request);
        return jsonResp({ ...pre.data.file, unchanged: true });
      }

      const blobKey = pre.data.blob_key;
      const leaseId = pre.data.lease_id;
      let commitCalled = false;
      try {
        let dedupSkippedPut = false;
        if (pre.data.blob_referenced) {
          const head = await env.DRIVE_BUCKET.head(blobKey);
          if (head && head.size === contentLength) {
            dedupSkippedPut = true;
            await cancelBodyQuietly(request);
          }
        }

        if (!dedupSkippedPut) {
          if (contentLength === 0) {
            await cancelBodyQuietly(request);
            if (expectedSha !== EMPTY_SHA256) {
              return errResp(400, "hash_mismatch", "SHA-256 does not match empty content");
            }
            await env.DRIVE_BUCKET.put(blobKey, new Uint8Array(0), {
              sha256: expectedSha,
              httpMetadata: { contentType },
            });
          } else {
            if (!request.body) {
              return errResp(400, "incomplete_body", "request body is empty despite non-zero Content-Length");
            }
            const fls = new FixedLengthStream(contentLength);
            const pipePromise = request.body.pipeTo(fls.writable);
            const putPromise = env.DRIVE_BUCKET.put(blobKey, fls.readable, {
              sha256: expectedSha,
              httpMetadata: { contentType },
            });
            const [pipeRes, putRes] = await Promise.allSettled([pipePromise, putPromise]);
            if (putRes.status === "rejected" || pipeRes.status === "rejected") {
              const putErr = putRes.status === "rejected" ? putRes.reason : null;
              const pipeErr = pipeRes.status === "rejected" ? pipeRes.reason : null;
              const putMsg = putErr instanceof Error ? putErr.message : putErr ? String(putErr) : "";
              const pipeMsg = pipeErr instanceof Error ? pipeErr.message : pipeErr ? String(pipeErr) : "";
              if (/checksum|sha256|sha-256|digest|10037/i.test(putMsg) || /checksum|sha256|sha-256|digest|10037/i.test(pipeMsg)) {
                return errResp(400, "hash_mismatch", `uploaded bytes did not match X-Clanker-Drive-SHA256 (${putMsg || pipeMsg})`);
              }
              if (
                pipeErr instanceof TypeError ||
                putErr instanceof TypeError ||
                /fixed.?length|length|truncat|incomplete/i.test(pipeMsg) ||
                /fixed.?length|length|truncat|incomplete/i.test(putMsg)
              ) {
                return errResp(400, "incomplete_body", `request body length did not match Content-Length (${pipeMsg || putMsg})`);
              }
              return errResp(500, "r2_put_failed", `failed to store blob in R2: ${putMsg || pipeMsg}`);
            }
          }
        }

        commitCalled = true;
        const committed = await stub.commitBlobFile({
          path: pre.data.path,
          hash: expectedSha,
          size: contentLength,
          contentType,
          blobKey,
          baseSeq: baseSeq.value,
          force,
          dedupSkippedPut,
          leaseId,
          actor: principal.label,
        });
        return fromDo(committed);
      } finally {
        if (leaseId && !commitCalled) {
          await stub.releaseBlobLease(blobKey, leaseId).catch(() => {});
        }
      }
    }

    if (method === "POST" && pathname === "/v1/uploads/init") {
      const denied = requireWrite(principal);
      if (denied) return denied;
      if (!env.DRIVE_BUCKET) {
        return errResp(501, "blob_storage_not_configured", "R2 blob storage (DRIVE_BUCKET) is not configured");
      }
      const s3 = resolveR2S3Config(env);
      if (!s3) {
        return errResp(501, "direct_upload_not_configured", "R2 S3 credentials are not configured for direct uploads");
      }
      const body = await readJsonBody(request, MAX_SMALL_JSON_BYTES);
      if (body instanceof Response) return body;

      const baseSeq = parseNonNegSafeInt(body.base_seq);
      const size = parseNonNegSafeInt(body.size);
      if (!baseSeq.ok || !size.ok || size.value === undefined) {
        return errResp(400, "invalid_param", "size and base_seq must be non-negative integers");
      }
      const sizeBytes = size.value;
      const maxBytes = directMaxFileBytes(env);
      if (sizeBytes > maxBytes) {
        return errResp(413, "file_too_large", `file exceeds ${maxBytes} bytes (${size.value} bytes)`, {
          size: size.value,
          max_bytes: maxBytes,
        });
      }
      if (!isValidSha256Hex(body.hash)) {
        return errResp(400, "invalid_hash", "hash must be a 64-character hex SHA-256");
      }
      const hash = body.hash.toLowerCase();
      const contentType = sanitizeContentType(
        typeof body.content_type === "string" ? body.content_type : undefined,
        DEFAULT_BINARY_CONTENT_TYPE,
      );
      const force = body.force === true;

      const pre = await stub.preflightBlobPut({
        path: body.path as string,
        hash,
        size: size.value,
        baseSeq: baseSeq.value,
        force,
      });
      if (!pre.ok) return fromDo(pre);
      if (pre.data.status === "unchanged") {
        return jsonResp({ status: "unchanged", file: { ...pre.data.file, unchanged: true } });
      }

      const blobKey = pre.data.blob_key;
      const leaseId = pre.data.lease_id;
      let leaseHandled = false;
      try {
        // Check whether blobs/<hash> already exists in R2.
        // - If already referenced and size matches: 0-byte dedup commit.
        // - If already exists with a different size: fail closed so an existing content-addressed blob is never overwritten.
        const head = await headBlob(env, s3, blobKey);
        if (head.exists && head.size !== sizeBytes) {
          return errResp(400, "hash_mismatch", `existing blob size ${head.size ?? -1} does not match requested size ${sizeBytes}`);
        }
        if (pre.data.blob_referenced && head.exists && head.size === sizeBytes) {
          leaseHandled = true;
          const committed = await stub.commitBlobFile({
            path: pre.data.path,
            hash,
            size: sizeBytes,
            contentType,
            blobKey,
            baseSeq: baseSeq.value,
            force,
            dedupSkippedPut: true,
            leaseId,
            actor: principal.label,
          });
          if (!committed.ok) return fromDo(committed);
          return jsonResp({ status: "committed", file: committed.data });
        }

        const mpThreshold = multipartThresholdBytes(env);
        let mode: "single" | "multipart" =
          body.mode === "multipart" || sizeBytes > mpThreshold || sizeBytes > MAX_MULTIPART_PART_SIZE_BYTES
            ? "multipart"
            : "single";
        if (sizeBytes === 0) {
          mode = "single";
        }
        const uploadId = crypto.randomUUID();

        if (mode === "single") {
          const saved = await stub.saveUploadSession({
            uploadId,
            mode: "single",
            path: pre.data.path,
            hash,
            blobKey,
            size: sizeBytes,
            contentType,
            baseSeq: baseSeq.value,
            force,
            actor: principal.label,
            ttlMs: SINGLE_UPLOAD_TTL_MS,
            leaseId,
          });
          leaseHandled = true;
          if (!saved.ok) return fromDo(saved);
          const signed = await presignPutObject(s3, {
            key: blobKey,
            contentLength: sizeBytes,
            contentType,
            sha256Base64: sha256HexToBase64(hash),
            expiresSeconds: PRESIGN_PUT_EXPIRES_S,
          });
          return jsonResp({
            status: "upload",
            mode: "single",
            upload_id: uploadId,
            blob_key: blobKey,
            ...signed,
          });
        }

        // Multipart mode
        const minPart = s3.customEndpoint ? 1024 : MIN_MULTIPART_PART_SIZE_BYTES;
        let plan: { partSize: number; totalParts: number };
        try {
          plan = computeMultipartPlan(size.value, multipartPartSizeBytes(env, s3), minPart);
        } catch (err) {
          if (err instanceof DriveError) {
            return errResp(err.status, err.code, err.message, err.details);
          }
          throw err;
        }

        // Validate optional initial part signing requests before creating the R2 multipart upload.
        const initialPartsReq: { partNumber: number; sha256Base64: string }[] = [];
        if (Array.isArray(body.parts)) {
          if (body.parts.length > MAX_INITIAL_PRESIGNED_PARTS) {
            return errResp(400, "too_many_parts", `at most ${MAX_INITIAL_PRESIGNED_PARTS} parts may be presigned in /init`);
          }
          for (const p of body.parts) {
            const pn = parseNonNegSafeInt((p as Record<string, unknown>)?.part_number);
            const sha = (p as Record<string, unknown>)?.sha256_b64;
            if (!pn.ok || !pn.value || pn.value < 1 || pn.value > plan.totalParts || !isValidSha256Base64(sha)) {
              return errResp(400, "invalid_part", "each part must have valid part_number (1..total_parts) and base64 sha256_b64");
            }
            initialPartsReq.push({ partNumber: pn.value, sha256Base64: sha });
          }
        }

        const { uploadId: r2UploadId } = await s3CreateMultipartUpload(s3, { key: blobKey, contentType });
        let saved: DoResult<UploadSession>;
        try {
          saved = await stub.saveUploadSession({
            uploadId,
            mode: "multipart",
            r2UploadId,
            path: pre.data.path,
            hash,
            blobKey,
            size: sizeBytes,
            contentType,
            partSize: plan.partSize,
            totalParts: plan.totalParts,
            baseSeq: baseSeq.value,
            force,
            actor: principal.label,
            ttlMs: MULTIPART_UPLOAD_TTL_MS,
            leaseId,
          });
          leaseHandled = true;
        } catch (err) {
          await s3AbortMultipartUpload(s3, { key: blobKey, uploadId: r2UploadId }).catch(() => {});
          throw err;
        }
        if (!saved.ok) {
          await s3AbortMultipartUpload(s3, { key: blobKey, uploadId: r2UploadId }).catch(() => {});
          return fromDo(saved);
        }

        const signedParts = await Promise.all(
          initialPartsReq.map(async (p) => {
            const partLen = multipartPartLength(sizeBytes, plan.partSize, p.partNumber, plan.totalParts);
            const signed = await presignUploadPart(s3, {
              key: blobKey,
              uploadId: r2UploadId,
              partNumber: p.partNumber,
              contentLength: partLen,
              sha256Base64: p.sha256Base64,
              expiresSeconds: PRESIGN_PUT_EXPIRES_S,
            });
            return { part_number: p.partNumber, ...signed };
          }),
        );

        return jsonResp({
          status: "upload",
          mode: "multipart",
          upload_id: uploadId,
          blob_key: blobKey,
          part_size: plan.partSize,
          total_parts: plan.totalParts,
          parts: signedParts,
          expires_at: new Date(saved.data.expires_at).toISOString(),
        });
      } finally {
        if (leaseId && !leaseHandled) {
          await stub.releaseBlobLease(blobKey, leaseId).catch(() => {});
        }
      }
    }

    if (method === "POST" && pathname.startsWith("/v1/uploads/") && pathname.endsWith("/parts")) {
      const denied = requireWrite(principal);
      if (denied) return denied;
      const s3 = resolveR2S3Config(env);
      if (!s3) {
        return errResp(501, "direct_upload_not_configured", "R2 S3 credentials are not configured");
      }
      const uploadId = pathname.slice("/v1/uploads/".length, -"/parts".length);
      if (!uploadId || uploadId.includes("/")) {
        return errResp(400, "invalid_upload_id", "invalid upload_id");
      }
      const body = await readJsonBody(request, MAX_SMALL_JSON_BYTES);
      if (body instanceof Response) return body;
      if (!Array.isArray(body.parts) || body.parts.length === 0 || body.parts.length > MAX_PARTS_PER_SIGN_REQ) {
        return errResp(400, "invalid_parts", `parts must be a non-empty array of at most ${MAX_PARTS_PER_SIGN_REQ} items`);
      }

      const sessRes = await stub.getUploadSession(uploadId, MULTIPART_UPLOAD_TTL_MS, principal.label);
      if (!sessRes.ok) return fromDo(sessRes);
      const sess = sessRes.data;
      if (sess.mode !== "multipart" || !sess.r2_upload_id || !sess.part_size || !sess.total_parts) {
        return errResp(400, "not_multipart", "upload session is not a multipart upload");
      }

      const parsedParts: { partNumber: number; sha256Base64: string }[] = [];
      for (const p of body.parts) {
        const pn = parseNonNegSafeInt((p as Record<string, unknown>)?.part_number);
        const sha = (p as Record<string, unknown>)?.sha256_b64;
        if (!pn.ok || !pn.value || pn.value < 1 || pn.value > sess.total_parts || !isValidSha256Base64(sha)) {
          return errResp(400, "invalid_part", `each part must have part_number in 1..${sess.total_parts} and valid base64 sha256_b64`);
        }
        parsedParts.push({ partNumber: pn.value, sha256Base64: sha });
      }

      const signedParts = await Promise.all(
        parsedParts.map(async (p) => {
          const partLen = multipartPartLength(sess.size, sess.part_size!, p.partNumber, sess.total_parts!);
          const signed = await presignUploadPart(s3, {
            key: sess.blob_key,
            uploadId: sess.r2_upload_id!,
            partNumber: p.partNumber,
            contentLength: partLen,
            sha256Base64: p.sha256Base64,
            expiresSeconds: PRESIGN_PUT_EXPIRES_S,
          });
          return { part_number: p.partNumber, ...signed };
        }),
      );

      return jsonResp({
        upload_id: uploadId,
        parts: signedParts,
        expires_at: new Date(sess.expires_at).toISOString(),
      });
    }

    if (method === "POST" && pathname.startsWith("/v1/uploads/") && pathname.endsWith("/complete")) {
      const denied = requireWrite(principal);
      if (denied) return denied;
      const s3 = resolveR2S3Config(env);
      if (!s3) {
        return errResp(501, "direct_upload_not_configured", "R2 S3 credentials are not configured");
      }
      const uploadId = pathname.slice("/v1/uploads/".length, -"/complete".length);
      if (!uploadId || uploadId.includes("/")) {
        return errResp(400, "invalid_upload_id", "invalid upload_id");
      }
      const body = await readJsonBody(request, MAX_UPLOAD_CONTROL_JSON_BYTES);
      if (body instanceof Response) return body;

      const sessRes = await stub.getUploadSession(uploadId, 10 * 60 * 1000, principal.label);
      if (!sessRes.ok) return fromDo(sessRes);
      const sess = sessRes.data;

      if (sess.mode === "single") {
        const head = await headBlob(env, s3, sess.blob_key);
        if (!head.exists) {
          return errResp(400, "blob_not_uploaded", "blob not found in R2; upload to presigned URL before completing");
        }
        if (head.size !== sess.size) {
          return errResp(400, "size_mismatch", `uploaded blob size ${head.size} does not match expected ${sess.size}`);
        }
        const expectedB64 = sha256HexToBase64(sess.hash);
        if (!head.checksumSha256 || head.checksumSha256 !== expectedB64) {
          return errResp(400, "hash_mismatch", "uploaded blob SHA-256 does not match expected hash");
        }
      } else {
        if (!sess.r2_upload_id || !sess.total_parts) {
          return errResp(500, "invalid_session", "multipart upload session missing r2_upload_id");
        }
        if (!Array.isArray(body.parts) || body.parts.length !== sess.total_parts) {
          return errResp(400, "invalid_parts", `expected exactly ${sess.total_parts} completed parts`);
        }
        const seenParts = new Set<number>();
        const completedParts: CompletedPartInput[] = [];
        for (const p of body.parts) {
          const rec = p as Record<string, unknown>;
          const pn = parseNonNegSafeInt(rec?.part_number);
          const etag = typeof rec?.etag === "string" ? rec.etag.trim() : "";
          const sha = rec?.sha256_b64;
          if (!pn.ok || !pn.value || pn.value < 1 || pn.value > sess.total_parts || seenParts.has(pn.value)) {
            return errResp(400, "invalid_parts", `duplicate or out-of-range part_number (expected 1..${sess.total_parts})`);
          }
          if (!etag || etag.length > 256 || !/^[\x20-\x7e]+$/.test(etag) || !isValidSha256Base64(sha)) {
            return errResp(400, "invalid_parts", "each completed part must include valid etag and base64 sha256_b64");
          }
          seenParts.add(pn.value);
          completedParts.push({ partNumber: pn.value, etag, checksumSha256: sha });
        }
        try {
          await s3CompleteMultipartUpload(s3, {
            key: sess.blob_key,
            uploadId: sess.r2_upload_id,
            parts: completedParts,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "multipart completion failed";
          return errResp(400, "multipart_complete_failed", msg);
        }
        const head = await headBlob(env, s3, sess.blob_key);
        if (!head.exists || head.size !== sess.size) {
          return errResp(400, "size_mismatch", `assembled multipart object size ${head.size ?? -1} does not match expected ${sess.size}`);
        }
      }

      const committed = await stub.completeUploadSession({ uploadId, actor: principal.label });
      return fromDo(committed);
    }

    if (method === "POST" && pathname.startsWith("/v1/uploads/") && pathname.endsWith("/abort")) {
      const denied = requireWrite(principal);
      if (denied) return denied;
      const uploadId = pathname.slice("/v1/uploads/".length, -"/abort".length);
      if (!uploadId || uploadId.includes("/")) {
        return errResp(400, "invalid_upload_id", "invalid upload_id");
      }
      const delRes = await stub.deleteUploadSession(uploadId, principal.label);
      if (!delRes.ok) return fromDo(delRes);
      const session = delRes.data.session;
      const s3 = resolveR2S3Config(env);
      if (session && session.mode === "multipart" && session.r2_upload_id && s3) {
        await s3AbortMultipartUpload(s3, { key: session.blob_key, uploadId: session.r2_upload_id }).catch(() => {});
      }
      return jsonResp({ aborted: true, upload_id: uploadId });
    }

    if (method === "POST" && pathname === "/v1/file/commit") {
      const denied = requireWrite(principal);
      if (denied) return denied;
      if (!env.DRIVE_BUCKET) {
        return errResp(501, "blob_storage_not_configured", "R2 blob storage (DRIVE_BUCKET) is not configured");
      }
      const body = await readJsonBody(request, MAX_SMALL_JSON_BYTES);
      if (body instanceof Response) return body;
      const baseSeq = parseNonNegSafeInt(body.base_seq);
      const size = parseNonNegSafeInt(body.size);
      if (!baseSeq.ok || !size.ok || size.value === undefined) {
        return errResp(400, "invalid_param", "size and base_seq must be non-negative integers");
      }
      if (!isValidSha256Hex(body.hash)) {
        return errResp(400, "invalid_hash", "hash must be a 64-character hex SHA-256");
      }
      const hash = body.hash.toLowerCase();
      const contentType = sanitizeContentType(
        typeof body.content_type === "string" ? body.content_type : undefined,
        DEFAULT_BINARY_CONTENT_TYPE,
      );
      const pre = await stub.preflightBlobPut({
        path: body.path as string,
        hash,
        size: size.value,
        baseSeq: baseSeq.value,
        force: body.force === true,
        registerInFlight: false,
      });
      if (!pre.ok) return fromDo(pre);
      if (pre.data.status === "unchanged") {
        return jsonResp({ ...pre.data.file, unchanged: true });
      }
      if (!pre.data.blob_referenced) {
        return errResp(404, "blob_missing", "blob is not referenced; upload bytes via PUT /v1/file/raw");
      }
      const s3 = resolveR2S3Config(env);
      const head = await headBlob(env, s3, pre.data.blob_key);
      if (!head.exists || head.size !== size.value) {
        return errResp(404, "blob_missing", "blob not found in R2; upload bytes via PUT /v1/file/raw");
      }
      const committed = await stub.commitBlobFile({
        path: pre.data.path,
        hash,
        size: size.value,
        contentType,
        blobKey: pre.data.blob_key,
        baseSeq: baseSeq.value,
        force: body.force === true,
        dedupSkippedPut: true,
        actor: principal.label,
      });
      return fromDo(committed);
    }

    if (method === "PUT" && pathname === "/v1/file") {
      const denied = requireWrite(principal);
      if (denied) return denied;
      const body = await readJsonBody(request, MAX_FILE_JSON_BYTES);
      if (body instanceof Response) return body;
      const baseSeq = parseNonNegSafeInt(body.base_seq);
      if (!baseSeq.ok) {
        return errResp(400, "invalid_base_seq", "base_seq must be a non-negative integer");
      }
      const res = await stub.putFile({
        path: body.path as string,
        content: body.content as string,
        contentType: typeof body.content_type === "string" ? body.content_type : undefined,
        baseSeq: baseSeq.value,
        force: body.force === true,
        actor: principal.label,
      });
      return handleSpillToR2(env, stub, res, principal.label);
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
      const res = await stub.patchFile({
        path: body.path as string,
        oldStr: body.old_str as string,
        newStr: body.new_str as string,
        baseSeq: baseSeq.value,
        actor: principal.label,
      });
      return handleSpillToR2(env, stub, res, principal.label);
    }

    if (method === "POST" && pathname === "/v1/restore") {
      const denied = requireWrite(principal);
      if (denied) return denied;
      const body = await readJsonBody(request, MAX_SMALL_JSON_BYTES);
      if (body instanceof Response) return body;
      const seq = parseNonNegSafeInt(body.seq);
      if (!seq.ok || !seq.value) {
        return errResp(400, "invalid_param", "seq must be a positive integer");
      }
      const path = body.path as string;
      return fromDo(await performRestore(env, stub, path, seq.value, principal.label));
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
      const gcGrace = parseNonNegSafeInt(url.searchParams.get("gc_grace_ms"));
      if (!gcGrace.ok) {
        return errResp(400, "invalid_param", "gc_grace_ms must be a non-negative integer");
      }
      const res = await runMaintenanceAndBackup(env, { gcGraceMs: gcGrace.value });
      return jsonResp(res, 200);
    }

    return errResp(404, "not_found", `no route for ${method} ${pathname}`);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runMaintenanceAndBackup(env));
  },
};

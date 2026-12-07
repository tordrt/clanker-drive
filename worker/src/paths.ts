// Path normalization, cross-OS safety checks, hashing, and FTS5 query quoting.
// Pure module — unit-testable outside workerd.

export const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB legacy/no-R2 inline cap
export const DEFAULT_INLINE_MAX_BYTES = 256 * 1024; // 256 KiB inline cap when R2 is bound
export const DEFAULT_WORKER_MAX_FILE_BYTES = 95 * 1024 * 1024; // 95 MiB single-request Worker streaming cap
export const DEFAULT_MAX_FILE_BYTES = DEFAULT_WORKER_MAX_FILE_BYTES;
export const DEFAULT_DIRECT_MAX_FILE_BYTES = 50 * 1024 * 1024 * 1024; // 50 GiB default max when R2 S3 direct upload is enabled
export const HARD_MAX_DIRECT_FILE_BYTES = 5 * 1024 * 1024 * 1024 * 1024; // 5 TiB R2 object limit
export const DEFAULT_DIRECT_UPLOAD_THRESHOLD_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_MULTIPART_THRESHOLD_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_MULTIPART_PART_SIZE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MIN_MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB R2 minimum non-trailing part size
export const MAX_MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB R2 single-part / single-PUT limit
export const MAX_MULTIPART_PARTS = 10_000;
export const DEFAULT_PRESSURE_BYTES = 7_500_000_000; // 7.5 GB DO SQLite pressure valve (Workers Paid 10 GB cap)
export const DEFAULT_VERSION_MAX_AGE_DAYS = 30;
export const DEFAULT_VERSION_MIN_KEEP = 50;
export const DEFAULT_VERSION_MAX_KEEP = 200; // Hard cap per path (0 disables)
export const DEFAULT_VERSION_OFFLOAD_MIN_BYTES = 1024; // 1 KiB min size for proactive R2 version offload
export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const MAX_PATH_BYTES = 512;
export const MAX_QUERY_CHARS = 256;
export const DEFAULT_TEXT_CONTENT_TYPE = "text/plain; charset=utf-8";
export const DEFAULT_BINARY_CONTENT_TYPE = "application/octet-stream";

const WINDOWS_INVALID_CHARS_RE = /[<>:"|?*]/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export class DriveError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "DriveError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const enc = new TextEncoder();

export function utf8ByteLength(s: string): number {
  return enc.encode(s).byteLength;
}

/**
 * Normalize and validate a relative POSIX file path.
 * Enforces UTF-8 NFC, rejects traversal / control chars / reserved temp names,
 * and returns both display path and lowercased key for case-insensitive uniqueness.
 */
export function normalizePath(input: unknown): { path: string; pathLower: string } {
  if (typeof input !== "string") {
    throw new DriveError(400, "invalid_path", "path must be a string");
  }
  const normalized = input.replace(/\\/g, "/").normalize("NFC");
  if (normalized.length === 0) {
    throw new DriveError(400, "invalid_path", "path must not be empty");
  }
  if (utf8ByteLength(normalized) > MAX_PATH_BYTES) {
    throw new DriveError(400, "invalid_path", `path exceeds ${MAX_PATH_BYTES} bytes`);
  }
  if (normalized.startsWith("/") || normalized.endsWith("/")) {
    throw new DriveError(400, "invalid_path", "path must be relative without leading or trailing slash");
  }
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new DriveError(400, "invalid_path", "path contains control characters");
    }
  }
  const parts = normalized.split("/");
  for (const seg of parts) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new DriveError(400, "invalid_path", `invalid path segment '${seg}'`);
    }
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      throw new DriveError(400, "invalid_path", `path segment '${seg}' must not end with a dot or space`);
    }
    if (WINDOWS_INVALID_CHARS_RE.test(seg)) {
      throw new DriveError(400, "invalid_path", `path segment '${seg}' contains cross-OS invalid characters`);
    }
    if (WINDOWS_RESERVED_RE.test(seg)) {
      throw new DriveError(400, "invalid_path", `reserved device name '${seg}'`);
    }
    const lower = seg.toLowerCase();
    if (lower === ".git" || lower.startsWith(".cd-tmp-")) {
      throw new DriveError(400, "invalid_path", `reserved path segment '${seg}'`);
    }
  }
  return { path: normalized, pathLower: normalized.toLowerCase() };
}

/** Normalize an optional prefix for listing or search filtering. */
export function normalizePrefix(input: string | null | undefined): string {
  if (!input) return "";
  const cleaned = input.replace(/\\/g, "/").normalize("NFC").replace(/^\/+/, "");
  if (!cleaned) return "";
  for (let i = 0; i < cleaned.length; i++) {
    const code = cleaned.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new DriveError(400, "invalid_prefix", "prefix contains control characters");
    }
  }
  const parts = cleaned.split("/").filter((s) => s.length > 0);
  for (const seg of parts) {
    if (seg === "." || seg === "..") {
      throw new DriveError(400, "invalid_prefix", "prefix must not contain traversal segments");
    }
  }
  return cleaned;
}

/** Return strict parent directory prefixes (e.g. "a/b/c.md" -> ["a", "a/b"]). */
export function parentPrefixes(pathLower: string): string[] {
  const parts = pathLower.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    out.push(parts.slice(0, i).join("/"));
  }
  return out;
}

/** Validate UTF-8 text content and return exact byte size. */
export function validateContent(input: unknown, maxBytes = MAX_FILE_BYTES): { content: string; size: number } {
  if (typeof input !== "string") {
    throw new DriveError(400, "invalid_content", "content must be a string");
  }
  const size = utf8ByteLength(input);
  if (size > maxBytes) {
    throw new DriveError(413, "file_too_large", `file exceeds ${maxBytes} bytes (${size} bytes)`, {
      size,
      max_bytes: maxBytes,
    });
  }
  return { content: input, size };
}

/** Validate a 64-character hex SHA-256 digest (case-insensitive). */
export function isValidSha256Hex(s: unknown): s is string {
  return typeof s === "string" && /^[0-9a-fA-F]{64}$/.test(s);
}

/** Convert a 64-character hex SHA-256 string to standard base64 (44 chars). */
export function sha256HexToBase64(hex: string): string {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

/** Validate a standard base64-encoded 32-byte SHA-256 digest (44 chars ending with '='). */
export function isValidSha256Base64(s: unknown): s is string {
  return typeof s === "string" && /^[A-Za-z0-9+/]{43}=$/.test(s);
}

/**
 * Compute an R2-compliant uniform non-trailing multipart part size and part count.
 * R2 requires all non-trailing parts to have the exact same byte size (>= 5 MiB, <= 5 GiB, <= 10,000 parts).
 */
export function computeMultipartPlan(
  size: number,
  preferredPartSize = DEFAULT_MULTIPART_PART_SIZE_BYTES,
  minPartSize = MIN_MULTIPART_PART_SIZE_BYTES,
): { partSize: number; totalParts: number } {
  const floor = Math.max(1024, Math.floor(minPartSize));
  let partSize = Math.max(floor, Math.min(Math.floor(preferredPartSize), MAX_MULTIPART_PART_SIZE_BYTES));
  if (size <= 0) {
    return { partSize, totalParts: 1 };
  }
  if (Math.ceil(size / partSize) > MAX_MULTIPART_PARTS) {
    const rawMin = Math.ceil(size / MAX_MULTIPART_PARTS);
    const mib = 1024 * 1024;
    partSize = Math.min(MAX_MULTIPART_PART_SIZE_BYTES, Math.ceil(rawMin / mib) * mib);
  }
  const totalParts = Math.ceil(size / partSize);
  if (totalParts > MAX_MULTIPART_PARTS) {
    throw new DriveError(413, "file_too_large", `file size ${size} exceeds maximum multipart capacity`);
  }
  return { partSize, totalParts };
}

/** Return the exact byte length of 1-based partNumber for a given total size and partSize. */
export function multipartPartLength(size: number, partSize: number, partNumber: number, totalParts: number): number {
  if (partNumber < 1 || partNumber > totalParts) {
    throw new DriveError(400, "invalid_part_number", `part_number ${partNumber} out of range 1..${totalParts}`);
  }
  if (partNumber < totalParts) {
    return partSize;
  }
  return size - (totalParts - 1) * partSize;
}

/** Sanitize an HTTP Content-Type header value for safe storage and replay. */
export function sanitizeContentType(raw: string | null | undefined, fallback = DEFAULT_BINARY_CONTENT_TYPE): string {
  if (!raw) return fallback;
  const trimmed = raw.trim().replace(/[ \t]+/g, " ");
  if (!trimmed || trimmed.length > 128) return fallback;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return fallback;
  }
  if (!/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+(\s*;.*)?$/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/** Parse a positive integer env override, falling back to defaultVal when unset/invalid. */
export function parseEnvBytes(raw: string | undefined, defaultVal: number, minVal = 0, maxVal = Number.MAX_SAFE_INTEGER): number {
  if (!raw || !raw.trim()) return defaultVal;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return defaultVal;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < minVal || n > maxVal) return defaultVal;
  return n;
}

/** Escape special characters for SQLite LIKE ... ESCAPE '\'. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}

/** Split a free-text query into search terms, dropping FTS5 syntax characters. */
export function queryTerms(q: string): string[] {
  return q
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length > 0 && /[\p{L}\p{N}]/u.test(t))
    .slice(0, 16);
}

/**
 * Turn arbitrary user text into a safe FTS5 MATCH expression: every token is
 * wrapped in double quotes so hyphens, colons, parentheses, `NOT`/`OR`/`NEAR`
 * and stray quotes are treated as literal text.
 */
export function buildFtsQuery(q: string, op: "AND" | "OR" = "AND"): string | null {
  const terms = queryTerms(q);
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t}"`).join(op === "AND" ? " " : " OR ");
}

/**
 * Validate and normalize an R2 blob/backup prefix (default "blobs/").
 * Must end with "/", have no leading "/", no traversal segments, and no control characters.
 */
export function normalizeBlobPrefix(input?: string | null, defaultPrefix = "blobs/"): string {
  if (input === undefined || input === null || input === "") return defaultPrefix;
  if (typeof input !== "string") {
    throw new DriveError(400, "invalid_prefix", "blob prefix must be a string");
  }
  const normalized = input.replace(/\\/g, "/").normalize("NFC");
  if (normalized.startsWith("/") || !normalized.endsWith("/")) {
    throw new DriveError(400, "invalid_prefix", "blob prefix must not start with '/' and must end with '/'");
  }
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new DriveError(400, "invalid_prefix", "blob prefix contains control characters");
    }
  }
  const rawParts = normalized.slice(0, -1).split("/");
  if (rawParts.length === 0) {
    throw new DriveError(400, "invalid_prefix", "blob prefix must not be empty");
  }
  for (const seg of rawParts) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new DriveError(400, "invalid_prefix", "blob prefix must not contain empty or traversal segments");
    }
  }
  return `${rawParts.join("/")}/`;
}

export const MAX_PATH_PREFIXES = 32;

/**
 * Canonicalize optional token path prefixes for directory-scoped access control.
 * Returns undefined when input is undefined/null (meaning full drive access).
 * Each returned prefix is NFC-normalized, lowercased, has no leading "/", and ends with "/".
 */
export function canonicalizePathPrefixes(input?: readonly string[] | null): string[] | undefined {
  if (input === undefined || input === null) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") {
      throw new DriveError(400, "invalid_prefix", "path prefix must be a string");
    }
    const cleaned = raw.replace(/\\/g, "/").normalize("NFC").replace(/^\/+/, "").replace(/\/+$/, "");
    if (!cleaned) continue;
    for (let i = 0; i < cleaned.length; i++) {
      const code = cleaned.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) {
        throw new DriveError(400, "invalid_prefix", "path prefix contains control characters");
      }
    }
    const parts = cleaned.split("/");
    for (const seg of parts) {
      if (seg === "" || seg === "." || seg === "..") {
        throw new DriveError(400, "invalid_prefix", `invalid path prefix segment '${seg}'`);
      }
    }
    const canonical = `${parts.join("/").toLowerCase()}/`;
    if (!seen.has(canonical)) {
      if (out.length >= MAX_PATH_PREFIXES) {
        throw new DriveError(400, "invalid_prefix", `too many path prefixes (max ${MAX_PATH_PREFIXES})`);
      }
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

/**
 * Return true if pathLower is permitted by pathPrefixes.
 * When pathPrefixes is undefined, all paths are allowed.
 * When pathPrefixes is an empty array, no paths are allowed.
 */
export function isPathAllowedByPrefixes(pathLower: string, pathPrefixes?: readonly string[]): boolean {
  if (pathPrefixes === undefined) return true;
  if (pathPrefixes.length === 0) return false;
  for (const p of pathPrefixes) {
    if (pathLower.startsWith(p)) return true;
  }
  return false;
}

/**
 * Compute the exclusive lexicographical upper bound for a non-empty prefix
 * so SQLite range predicates `col >= prefix AND col < nextPrefixBound(prefix)` can use B-tree indexes.
 */
export function nextPrefixBound(prefix: string): string {
  const last = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

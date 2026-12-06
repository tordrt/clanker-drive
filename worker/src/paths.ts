// Path normalization, cross-OS safety checks, hashing, and FTS5 query quoting.
// Pure module — unit-testable outside workerd.

export const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB legacy/no-R2 inline cap
export const DEFAULT_INLINE_MAX_BYTES = 256 * 1024; // 256 KiB inline cap when R2 is bound
export const DEFAULT_MAX_FILE_BYTES = 95 * 1024 * 1024; // 95 MiB single-request streaming cap
export const DEFAULT_PRESSURE_BYTES = 7_500_000_000; // 7.5 GB DO SQLite pressure valve (Workers Paid 10 GB cap)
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
    if (lower === ".git" || lower === ".ds_store" || lower === "thumbs.db" || lower.startsWith(".cd-tmp-")) {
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

/** Sanitize an HTTP Content-Type header value for safe storage and replay. */
export function sanitizeContentType(raw: string | null | undefined, fallback = DEFAULT_BINARY_CONTENT_TYPE): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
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

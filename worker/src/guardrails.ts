// Pure, dependency-free guardrails shared by the Worker and the Durable Object.
// Everything here is deterministic and unit-testable under plain Node.

export const ROOTS = ["projects", "domains", "tasks", "inbox", "archive"] as const;
export type Root = (typeof ROOTS)[number];

export const MAX_LINES = 300;
export const NEAR_CAP_NOTICE_LINES = 240; // inline notice on `kb read`
export const NEAR_CAP_HEALTH_LINES = 220; // reported by `kb health`
export const STALE_DAYS = 60;
export const SUMMARY_MIN = 10;
export const SUMMARY_MAX = 180;
export const MAX_TAGS = 12;
export const SQL_MAX_ROWS = 200;

export class KbError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const bad = (code: string, message: string, details?: Record<string, unknown>) =>
  new KbError(400, code, message, details);

// ---------------------------------------------------------------------------
// Paths & taxonomy
// ---------------------------------------------------------------------------

const SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Expected shape per root (segment count including the root itself). */
const ROOT_SHAPES: Record<Exclude<Root, "archive">, { depth: number; hint: string }> = {
  projects: { depth: 3, hint: "projects/<slug>/index.md or projects/<slug>/<topic>.md" },
  domains: { depth: 3, hint: "domains/<slug>/<topic>.md" },
  tasks: { depth: 2, hint: "tasks/active.md or tasks/<topic>.md" },
  inbox: { depth: 2, hint: "inbox/<yyyy-mm-dd-slug>.md" },
};

/**
 * Validate and return a canonical doc path. Throws KbError(400) with a helpful
 * message on any violation. `archive/<original-path>` is valid when the
 * original path is itself a valid live path.
 */
export function validatePath(input: unknown): string {
  if (typeof input !== "string" || input.length === 0) throw bad("invalid_path", "path is required");
  const path = input.trim();
  if (path !== input) throw bad("invalid_path", "path must not have surrounding whitespace");
  if (path.length > 200) throw bad("invalid_path", "path is too long (max 200 chars)");
  if (path.startsWith("/") || path.endsWith("/")) throw bad("invalid_path", "path must not start or end with '/'");
  if (path.includes("..") || path.includes("//") || path.includes("\\"))
    throw bad("invalid_path", "path must not contain '..', '//' or backslashes");
  if (!path.endsWith(".md")) throw bad("invalid_path", "path must end in .md");
  if (path !== path.toLowerCase()) throw bad("invalid_path", "path must be lowercase");

  const segs = path.slice(0, -3).split("/");
  const root = segs[0] as Root;
  if (!ROOTS.includes(root))
    throw bad("invalid_root", `path must start with one of: ${ROOTS.map((r) => r + "/").join(", ")}`);

  if (root === "archive") {
    if (segs.length < 2) throw bad("invalid_path", "archive paths look like archive/<original-path>");
    const inner = path.slice("archive/".length);
    if (inner.startsWith("archive/")) throw bad("invalid_path", "archive paths cannot be nested");
    try {
      validatePath(inner);
    } catch (e) {
      if (e instanceof KbError) throw bad(e.code, `archive/<original-path>: ${e.message}`);
      throw e;
    }
    return path;
  }

  for (const s of segs) {
    if (!SEGMENT.test(s))
      throw bad("invalid_path", `segment '${s}' must be lowercase kebab-case ([a-z0-9] words joined by '-')`);
  }
  const shape = ROOT_SHAPES[root];
  if (segs.length !== shape.depth)
    throw bad("invalid_depth", `${root}/ docs must look like ${shape.hint} (max depth 3)`);
  return path;
}

export const isArchivedPath = (path: string) => path.startsWith("archive/");
export const isInboxPath = (path: string) => path.startsWith("inbox/");

/** Normalize a user-supplied prefix filter ("projects", "projects/", ""). */
export function normalizePrefix(prefix: unknown): string {
  if (prefix == null) return "";
  if (typeof prefix !== "string") throw bad("invalid_prefix", "prefix must be a string");
  const p = prefix.trim().replace(/^\/+/, "");
  if (p.length > 200 || p.includes("..")) throw bad("invalid_prefix", "invalid prefix");
  return p;
}

/** Escape a string for use in a SQL LIKE pattern with ESCAPE '\'. */
export function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (m) => "\\" + m);
}

export function slugify(text: string, maxLen = 50): string {
  const slug = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= maxLen) return slug;
  const cut = slug.slice(0, maxLen);
  const lastDash = cut.lastIndexOf("-");
  return (lastDash > 10 ? cut.slice(0, lastDash) : cut).replace(/-+$/g, "");
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

/** `inbox` relaxes the rules for quick captures: optional and no minimum length. */
export function validateSummary(input: unknown, opts: { optional?: boolean; inbox?: boolean } = {}): string | null {
  if (input == null || input === "") {
    if (opts.optional || opts.inbox) return null;
    throw bad("summary_required", `summary is required (${SUMMARY_MIN}-${SUMMARY_MAX} chars, one line)`);
  }
  if (typeof input !== "string") throw bad("invalid_summary", "summary must be a string");
  const s = input.trim();
  if (/[\r\n]/.test(s)) throw bad("invalid_summary", "summary must be a single line");
  const min = opts.inbox ? 1 : SUMMARY_MIN;
  if (s.length < min || s.length > SUMMARY_MAX)
    throw bad("invalid_summary", `summary must be ${min}-${SUMMARY_MAX} chars (got ${s.length})`);
  return s;
}

/** Derive a summary for inbox captures (no length minimum enforced there). */
export function autoSummary(text: string): string {
  const firstLine =
    text
      .split("\n")
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .find((l) => l.length > 0) ?? "quick note";
  return firstLine.length > SUMMARY_MAX ? firstLine.slice(0, SUMMARY_MAX - 1) + "…" : firstLine;
}

export function normalizeTags(input: unknown): string {
  if (input == null || input === "") return "";
  let parts: string[];
  if (Array.isArray(input)) parts = input.map(String);
  else if (typeof input === "string") parts = input.split(/[\s,]+/);
  else throw bad("invalid_tags", "tags must be a string or array");
  const out: string[] = [];
  for (const raw of parts) {
    const t = raw.trim().toLowerCase().replace(/^#/, "");
    if (!t) continue;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(t) || t.length > 40)
      throw bad("invalid_tags", `tag '${raw}' must be lowercase kebab-case`);
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > MAX_TAGS) throw bad("invalid_tags", `at most ${MAX_TAGS} tags`);
  return out.join(" ");
}

export const STATUSES = ["active", "draft", "archived"] as const;
export function validateStatus(input: unknown, fallback = "active"): string {
  if (input == null || input === "") return fallback;
  if (typeof input !== "string" || !(STATUSES as readonly string[]).includes(input))
    throw bad("invalid_status", `status must be one of: ${STATUSES.join(", ")}`);
  return input;
}

/** Accepts YYYY-MM-DD or a full ISO-8601 timestamp; "" / null clears. */
export function validateReviewAt(input: unknown): string | null {
  if (input == null || input === "" || input === "none") return null;
  if (typeof input !== "string") throw bad("invalid_review_at", "review_at must be an ISO-8601 date string");
  const s = input.trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(s) || Number.isNaN(Date.parse(s)))
    throw bad("invalid_review_at", "review_at must look like YYYY-MM-DD or an ISO-8601 timestamp");
  return s;
}

export function countLines(body: string): number {
  if (body === "") return 0;
  const trimmed = body.endsWith("\n") ? body.slice(0, -1) : body;
  return trimmed.split("\n").length;
}

export function validateBody(input: unknown): { body: string; lineCount: number } {
  if (typeof input !== "string") throw bad("invalid_body", "body must be a string");
  const body = input.replace(/\r\n/g, "\n");
  if (body.trim().length === 0) throw bad("empty_body", "body must not be empty");
  if (body.length > 200_000) throw bad("too_large", "body is too large (max 200 KB)");
  const lineCount = countLines(body);
  if (lineCount > MAX_LINES)
    throw new KbError(
      413,
      "line_cap",
      `body has ${lineCount} lines; hard cap is ${MAX_LINES} (target <150). Split by topic or prune stale text.`,
      { line_count: lineCount, max_lines: MAX_LINES },
    );
  return { body, lineCount };
}

// ---------------------------------------------------------------------------
// Secret scanning
// ---------------------------------------------------------------------------

export const SECRET_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: "aws_access_key_id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "anthropic_api_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { kind: "openai_api_key", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/ },
  { kind: "github_token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { kind: "github_fine_grained_pat", re: /\bgithub_pat_[A-Za-z0-9_]{22,}/ },
  { kind: "slack_token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "private_key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
];

export function findSecrets(text: string): string[] {
  const kinds: string[] = [];
  for (const { kind, re } of SECRET_PATTERNS) if (re.test(text)) kinds.push(kind);
  // Anthropic keys also match the generic sk- rule; report once.
  if (kinds.includes("anthropic_api_key")) return kinds.filter((k) => k !== "openai_api_key");
  return kinds;
}

export function assertNoSecrets(...texts: (string | null | undefined)[]): void {
  const kinds = new Set<string>();
  for (const t of texts) if (t) for (const k of findSecrets(t)) kinds.add(k);
  if (kinds.size > 0)
    throw new KbError(
      422,
      "secret_detected",
      `refusing to store what looks like a secret (${[...kinds].join(", ")}). Never store credentials in the KB.`,
      { kinds: [...kinds] },
    );
}

// ---------------------------------------------------------------------------
// FTS5 query building
// ---------------------------------------------------------------------------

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
 * and stray quotes are treated as literal text. Tokens are implicitly ANDed.
 * Returns null when nothing searchable remains.
 */
export function buildFtsQuery(q: string, op: "AND" | "OR" = "AND"): string | null {
  const terms = queryTerms(q);
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t}"`).join(op === "AND" ? " " : " OR ");
}

// ---------------------------------------------------------------------------
// Near-duplicate detection
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
  (
    "a an and are as at be by for from has have how in into is it its of on or our that the this to " +
    "was were what when where which who why will with about notes note doc docs index md misc general " +
    "stuff info overview my we you your"
  ).split(" "),
);

const stem = (w: string) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

/** Significant terms for duplicate detection (path slug words + summary words). */
export function significantTerms(path: string, summary: string): string[] {
  const pathWords = path
    .replace(/\.md$/, "")
    .split("/")
    .slice(1) // drop the root
    .join(" ")
    .split(/[-\s]+/);
  const summaryWords = summary.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const out: string[] = [];
  for (const w of [...pathWords, ...summaryWords]) {
    const t = stem(w.toLowerCase());
    if (t.length >= 3 && !STOPWORDS.has(t) && !/^\d+$/.test(t) && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 12);
}

/**
 * Similarity between a proposed doc and an existing one, in [0, 1]:
 * |shared terms| / min(|A|, |B|). Requires at least 2 shared terms to be > 0.
 */
export function duplicateScore(
  a: { path: string; summary: string },
  b: { path: string; summary: string },
): number {
  const A = new Set(significantTerms(a.path, a.summary));
  const B = new Set(significantTerms(b.path, b.summary));
  if (A.size === 0 || B.size === 0) return 0;
  let shared = 0;
  for (const t of A) if (B.has(t)) shared++;
  if (shared < 2) return 0;
  return shared / Math.min(A.size, B.size);
}

export const DUPLICATE_THRESHOLD = 0.5;

// ---------------------------------------------------------------------------
// str_replace helpers
// ---------------------------------------------------------------------------

export function countOccurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let i = hay.indexOf(needle);
  while (i !== -1) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const t = s.toLowerCase().replace(/\s+/g, " ").trim();
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** Sørensen–Dice coefficient over character bigrams. */
export function similarity(a: string, b: string): number {
  const A = bigrams(a);
  const B = bigrams(b);
  let total = 0;
  for (const v of A.values()) total += v;
  for (const v of B.values()) total += v;
  if (total === 0) return a.trim() === b.trim() ? 1 : 0;
  let inter = 0;
  for (const [g, v] of A) inter += Math.min(v, B.get(g) ?? 0);
  return (2 * inter) / total;
}

/** Find the line in `body` that most resembles the first meaningful line of `oldStr`. */
export function nearestMatch(
  body: string,
  oldStr: string,
): { line: number; text: string; score: number; whitespace_only: boolean } | null {
  const lines = body.split("\n");
  const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
  const whitespaceOnly = collapse(oldStr).length > 0 && collapse(body).includes(collapse(oldStr));
  const probe = oldStr.split("\n").find((l) => l.trim().length > 0) ?? oldStr;
  let best: { line: number; text: string; score: number } | null = null;
  lines.forEach((text, i) => {
    if (!text.trim()) return;
    const score = similarity(probe, text);
    if (!best || score > best.score) best = { line: i + 1, text, score };
  });
  if (!best) return null;
  const b = best as { line: number; text: string; score: number };
  return {
    line: b.line,
    text: b.text.length > 200 ? b.text.slice(0, 200) + "…" : b.text,
    score: Math.round(b.score * 100) / 100,
    whitespace_only: whitespaceOnly,
  };
}

// ---------------------------------------------------------------------------
// Wikilinks
// ---------------------------------------------------------------------------

const WIKILINK = /\[\[([^\[\]\n|#]+)((?:[#|][^\[\]\n]*)?)\]\]/g;

/** Normalize a wikilink target to a canonical doc path ("foo/bar" -> "foo/bar.md"). */
export function normalizeLinkTarget(target: string): string {
  let t = target.trim().replace(/^\/+/, "").toLowerCase();
  if (!t.endsWith(".md")) t += ".md";
  return t;
}

/** Unique normalized wikilink targets in a body, ignoring fenced/inline code. */
export function parseWikilinks(body: string): string[] {
  const out = new Set<string>();
  for (const m of stripCode(body).matchAll(WIKILINK)) out.add(normalizeLinkTarget(m[1]));
  return [...out];
}

function stripCode(body: string): string {
  return body.replace(/```[\s\S]*?(?:```|$)/g, "").replace(/`[^`\n]*`/g, "");
}

/** Rewrite every [[from]] (incl. [[from|alias]], [[from#h]], [[from-without-.md]]) to `to`. */
export function rewriteWikilinks(body: string, from: string, to: string): { body: string; count: number } {
  let count = 0;
  const out = body.replace(WIKILINK, (whole, target: string, suffix: string) => {
    if (normalizeLinkTarget(target) !== from) return whole;
    count++;
    return `[[${to}${suffix}]]`;
  });
  return { body: out, count };
}

// ---------------------------------------------------------------------------
// Read-only SQL guard
// ---------------------------------------------------------------------------

/**
 * First line of defense for `POST /v1/sql`: single statement, must start with
 * SELECT / WITH / EXPLAIN / VALUES. The authoritative guard is the
 * transactionSync + rowsWritten rollback in the Durable Object.
 */
export function assertReadOnlySql(input: unknown): string {
  if (typeof input !== "string") throw bad("invalid_sql", "query must be a string");
  const sql = input.trim().replace(/[;\s]+$/, "");
  if (!sql) throw bad("invalid_sql", "query is empty");
  if (sql.length > 10_000) throw bad("invalid_sql", "query is too long");
  if (sql.includes(";")) throw bad("multiple_statements", "only a single statement is allowed (no ';')");
  const first = sql.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "").split(/\s|\(/)[0].toUpperCase();
  if (!["SELECT", "WITH", "EXPLAIN", "VALUES"].includes(first))
    throw new KbError(403, "read_only", "kb sql is read-only: query must start with SELECT, WITH, EXPLAIN or VALUES");
  return sql;
}

// ---------------------------------------------------------------------------
// Markdown export / import (YAML frontmatter)
// ---------------------------------------------------------------------------

export interface DocRecord {
  path: string;
  summary: string;
  body: string;
  tags: string;
  status: string;
  version: number;
  line_count: number;
  created_at: string;
  updated_at: string;
  review_at: string | null;
  archived: number;
}

const FRONTMATTER_KEYS = ["path", "summary", "tags", "status", "version", "created_at", "updated_at", "review_at"] as const;

/** Render a doc as Markdown with YAML frontmatter. Scalars are JSON-encoded (valid YAML). */
export function renderMarkdown(doc: DocRecord): string {
  const lines = ["---"];
  for (const k of FRONTMATTER_KEYS) {
    let v: unknown = doc[k];
    if (k === "tags") v = doc.tags ? doc.tags.split(" ") : [];
    lines.push(`${k}: ${JSON.stringify(v ?? null)}`);
  }
  lines.push("---", "");
  return lines.join("\n") + doc.body + (doc.body.endsWith("\n") ? "" : "\n");
}

/** Parse Markdown produced by renderMarkdown (tolerates plain YAML scalars). */
export function parseMarkdown(md: string): Partial<DocRecord> & { body: string } {
  const text = md.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return { body: text };
  const end = text.indexOf("\n---\n", 4);
  if (end === -1) return { body: text };
  const out: Record<string, unknown> = {};
  for (const line of text.slice(4, end).split("\n")) {
    const m = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const raw = m[2].trim();
    let v: unknown = raw;
    try {
      v = JSON.parse(raw);
    } catch {
      v = raw.replace(/^['"]|['"]$/g, "");
    }
    out[m[1]] = v;
  }
  if (Array.isArray(out.tags)) out.tags = (out.tags as unknown[]).join(" ");
  let body = text.slice(end + 5);
  if (body.startsWith("\n")) body = body.slice(1);
  return { ...(out as Partial<DocRecord>), body };
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

export function daysBetween(fromIso: string, now: Date): number {
  const t = Date.parse(fromIso);
  if (Number.isNaN(t)) return 0;
  return Math.floor((now.getTime() - t) / 86_400_000);
}

export function isReviewDue(reviewAt: string | null, now: Date): boolean {
  if (!reviewAt) return false;
  const t = Date.parse(reviewAt.length === 10 ? reviewAt + "T23:59:59Z" : reviewAt);
  return !Number.isNaN(t) && t < now.getTime();
}

export function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : parseInt(String(v ?? ""), 10);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function truthy(v: unknown): boolean {
  return v === true || v === 1 || v === "1" || v === "true" || v === "yes";
}

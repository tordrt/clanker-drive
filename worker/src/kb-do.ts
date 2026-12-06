import { DurableObject } from "cloudflare:workers";
import type { Principal } from "./auth.ts";
import {
  DUPLICATE_THRESHOLD,
  KbError,
  NEAR_CAP_HEALTH_LINES,
  NEAR_CAP_NOTICE_LINES,
  SQL_MAX_ROWS,
  STALE_DAYS,
  assertNoSecrets,
  assertReadOnlySql,
  autoSummary,
  buildFtsQuery,
  clampInt,
  countOccurrences,
  daysBetween,
  duplicateScore,
  isArchivedPath,
  isInboxPath,
  isReviewDue,
  likeEscape,
  nearestMatch,
  normalizePrefix,
  normalizeTags,
  parseMarkdown,
  parseWikilinks,
  queryTerms,
  renderMarkdown,
  rewriteWikilinks,
  significantTerms,
  slugify,
  truthy,
  validateBody,
  validatePath,
  validateReviewAt,
  validateStatus,
  validateSummary,
  type DocRecord,
} from "./guardrails.ts";

export type DoResult =
  | { ok: true; data: unknown }
  | { ok: false; status: number; code: string; message: string; details?: Record<string, unknown> };

type Params = Record<string, unknown>;
type Notice = { type: string; message: string };

export const SCHEMA_VERSION = 1;

const SCHEMA_V1 = [
  `CREATE TABLE IF NOT EXISTS docs (
    path        TEXT PRIMARY KEY,
    summary     TEXT NOT NULL,
    body        TEXT NOT NULL,
    tags        TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'active',
    version     INTEGER NOT NULL DEFAULT 1,
    line_count  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    review_at   TEXT,
    archived    INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(path, summary, tags, body, tokenize = 'porter unicode61')`,
  `CREATE TABLE IF NOT EXISTS doc_versions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    path        TEXT NOT NULL,
    version     INTEGER NOT NULL,
    summary     TEXT NOT NULL,
    body        TEXT NOT NULL,
    changed_by  TEXT NOT NULL,
    change_note TEXT,
    created_at  TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_doc_versions_path ON doc_versions(path, version DESC)`,
];

const WRITE_OPS = new Set(["put", "patch", "note", "move", "archive", "import", "redact"]);
const nowIso = () => new Date().toISOString();

/**
 * KnowledgeBaseDO — the single SQLite-backed Durable Object ("main") that owns
 * all KB state. The Worker calls `call(op, params, principal)` over RPC; every
 * write op runs inside one `ctx.storage.transactionSync(...)`.
 */
export class KnowledgeBaseDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  // -------------------------------------------------------------------------
  // Migrations (PRAGMA user_version, with a storage.kv fallback)
  // -------------------------------------------------------------------------

  // Cloudflare's DO SQLite currently rejects `PRAGMA user_version` (SQLITE_AUTH), so the
  // version is also kept in the DO's synchronous KV (hidden _cf_KV table, not one of ours).
  private getSchemaVersion(): number {
    let pragma = 0;
    try {
      const row = this.sql.exec("PRAGMA user_version").toArray()[0];
      pragma = Number(row ? Object.values(row)[0] : 0) || 0;
    } catch {
      /* not authorized on Cloudflare; fall through to kv */
    }
    return Math.max(pragma, Number(this.ctx.storage.kv.get("schema_version") ?? 0) || 0);
  }

  private setSchemaVersion(v: number): void {
    try {
      this.sql.exec(`PRAGMA user_version = ${Math.trunc(v)}`);
    } catch {
      /* not authorized on Cloudflare */
    }
    this.ctx.storage.kv.put("schema_version", v);
  }

  private migrate(): void {
    const current = this.getSchemaVersion();
    if (current >= SCHEMA_VERSION) return;
    this.ctx.storage.transactionSync(() => {
      if (current < 1) for (const stmt of SCHEMA_V1) this.sql.exec(stmt);
      this.setSchemaVersion(SCHEMA_VERSION);
    });
    console.log(`kb: schema migrated ${current} -> ${SCHEMA_VERSION}`);
  }

  // -------------------------------------------------------------------------
  // RPC entry point
  // -------------------------------------------------------------------------

  async call(op: string, params: Params, principal: Principal): Promise<DoResult> {
    try {
      if (WRITE_OPS.has(op) && principal?.scope !== "rw")
        throw new KbError(403, "forbidden", "this token is read-only");
      return { ok: true, data: this.dispatch(op, params ?? {}, principal) };
    } catch (e) {
      if (e instanceof KbError) return { ok: false, status: e.status, code: e.code, message: e.message, details: e.details };
      console.error("kb internal error", op, e);
      return { ok: false, status: 500, code: "internal", message: (e as Error)?.message ?? String(e) };
    }
  }

  private dispatch(op: string, p: Params, who: Principal): unknown {
    switch (op) {
      case "tree":
        return this.tree(p);
      case "brief":
        return this.brief(p);
      case "read":
        return this.read(p);
      case "search":
        return this.search(p);
      case "sql":
        return this.readOnlySql(p);
      case "history":
        return this.history(p);
      case "health":
        return this.health();
      case "export":
        return this.exportAll(p);
      case "put":
        return this.tx(() => this.put(p, who));
      case "patch":
        return this.tx(() => this.patch(p, who));
      case "note":
        return this.tx(() => this.note(p, who));
      case "move":
        return this.tx(() => this.move(p, who));
      case "archive":
        return this.tx(() => this.archive(p, who));
      case "import":
        return this.tx(() => this.importDocs(p, who));
      case "redact":
        return this.tx(() => this.redact(p, who));
      default:
        throw new KbError(404, "unknown_op", `unknown operation '${op}'`);
    }
  }

  private tx<T>(fn: () => T): T {
    return this.ctx.storage.transactionSync(fn);
  }

  // -------------------------------------------------------------------------
  // Storage helpers
  // -------------------------------------------------------------------------

  private rows<T = Record<string, SqlStorageValue>>(query: string, ...bind: unknown[]): T[] {
    return this.sql.exec(query, ...(bind as SqlStorageValue[])).toArray() as T[];
  }

  private getDoc(path: string): DocRecord | null {
    return this.rows<DocRecord>("SELECT * FROM docs WHERE path = ?", path)[0] ?? null;
  }

  private allPaths(): Set<string> {
    return new Set(this.rows<{ path: string }>("SELECT path FROM docs").map((r) => r.path));
  }

  private saveDoc(d: DocRecord): void {
    this.sql.exec(
      `INSERT INTO docs (path, summary, body, tags, status, version, line_count, created_at, updated_at, review_at, archived)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET summary = excluded.summary, body = excluded.body, tags = excluded.tags,
         status = excluded.status, version = excluded.version, line_count = excluded.line_count,
         created_at = excluded.created_at, updated_at = excluded.updated_at, review_at = excluded.review_at,
         archived = excluded.archived`,
      d.path, d.summary, d.body, d.tags, d.status, d.version, d.line_count, d.created_at, d.updated_at, d.review_at, d.archived,
    );
    this.sql.exec("DELETE FROM docs_fts WHERE path = ?", d.path);
    this.sql.exec("INSERT INTO docs_fts (path, summary, tags, body) VALUES (?, ?, ?, ?)", d.path, d.summary, d.tags, d.body);
  }

  private deleteDoc(path: string): void {
    this.sql.exec("DELETE FROM docs WHERE path = ?", path);
    this.sql.exec("DELETE FROM docs_fts WHERE path = ?", path);
  }

  private logVersion(d: DocRecord, who: Principal, note: unknown, at: string): void {
    this.sql.exec(
      "INSERT INTO doc_versions (path, version, summary, body, changed_by, change_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      d.path, d.version, d.summary, d.body, who.label, typeof note === "string" && note.trim() ? note.trim().slice(0, 500) : null, at,
    );
  }

  private checkExpectedVersion(doc: DocRecord, expected: unknown, required: boolean): void {
    if (expected == null || expected === "") {
      if (!required) return;
      throw new KbError(
        409,
        "version_required",
        `${doc.path} already exists at version ${doc.version}; read it and pass expected_version (kb put --version ${doc.version}) to replace it`,
        { current_version: doc.version, updated_at: doc.updated_at },
      );
    }
    if (Number(expected) !== doc.version)
      throw new KbError(
        409,
        "version_conflict",
        `${doc.path} is at version ${doc.version}, not ${expected}; someone else changed it — re-read and retry`,
        { current_version: doc.version, updated_at: doc.updated_at },
      );
  }

  private requireDoc(path: string): DocRecord {
    const d = this.getDoc(path);
    if (!d) {
      const hint = isArchivedPath(path) ? "" : this.getDoc("archive/" + path) ? ` (it is archived at archive/${path})` : "";
      throw new KbError(404, "not_found", `no doc at ${path}${hint}`);
    }
    return d;
  }

  // -------------------------------------------------------------------------
  // Read ops
  // -------------------------------------------------------------------------

  private tree(p: Params) {
    const prefix = normalizePrefix(p.prefix);
    const summaries = truthy(p.summaries);
    const rows = this.rows<{ path: string; summary?: string }>(
      `SELECT path${summaries ? ", summary" : ""} FROM docs WHERE path LIKE ? ESCAPE '\\' ${truthy(p.all) ? "" : "AND archived = 0"} ORDER BY path`,
      likeEscape(prefix) + "%",
    );
    return summaries ? { count: rows.length, docs: rows } : { count: rows.length, paths: rows.map((r) => r.path) };
  }

  private brief(p: Params) {
    const now = new Date();
    const slug = typeof p.project === "string" ? slugify(p.project) : "";
    const roots = this.rows<{ root: string; n: number }>(
      "SELECT substr(path, 1, instr(path, '/') - 1) AS root, count(*) AS n FROM docs WHERE archived = 0 GROUP BY root ORDER BY root",
    );
    const inbox = this.rows<{ n: number; oldest: string | null }>(
      "SELECT count(*) AS n, min(created_at) AS oldest FROM docs WHERE archived = 0 AND path LIKE 'inbox/%'",
    )[0];
    const active = this.getDoc("tasks/active.md");
    const otherTasks = this.rows<{ path: string; summary: string }>(
      "SELECT path, summary FROM docs WHERE archived = 0 AND path LIKE 'tasks/%' AND path != 'tasks/active.md' ORDER BY path",
    );

    let project: Record<string, unknown> | null = null;
    if (slug) {
      const docs = this.rows<{ path: string; summary: string; version: number; updated_at: string }>(
        "SELECT path, summary, version, updated_at FROM docs WHERE archived = 0 AND path LIKE ? ESCAPE '\\' ORDER BY path",
        `projects/${likeEscape(slug)}/%`,
      );
      const index = this.getDoc(`projects/${slug}/index.md`);
      const exclude = new Set(docs.map((d) => d.path));
      const related = this.searchFts(buildFtsQuery(slug.replace(/-/g, " "), "OR"), "", false, 8)
        .filter((r) => !exclude.has(r.path) && r.path !== "tasks/active.md")
        .slice(0, 5)
        .map(({ path, summary }) => ({ path, summary }));
      project = {
        slug,
        found: docs.length > 0,
        index: index ? { path: index.path, version: index.version, summary: index.summary, body: index.body } : null,
        docs: docs.filter((d) => d.path !== index?.path).map(({ path, summary }) => ({ path, summary })),
        related,
      };
    }

    return {
      project,
      tasks: active
        ? { path: active.path, version: active.version, updated_at: active.updated_at, review_at: active.review_at, body: active.body }
        : null,
      other_tasks: otherTasks,
      inbox: { count: inbox?.n ?? 0, oldest_days: inbox?.oldest ? daysBetween(inbox.oldest, now) : null },
      roots: Object.fromEntries(roots.map((r) => [r.root, r.n])),
    };
  }

  private read(p: Params) {
    const path = validatePath(p.path);
    const doc = this.requireDoc(path);
    const now = new Date();
    const paths = this.allPaths();
    const links = parseWikilinks(doc.body);
    const broken = links.filter((l) => !paths.has(l));
    const backlinks = this.backlinksTo(path);

    const notices: Notice[] = [];
    if (broken.length) notices.push({ type: "broken_link", message: `broken [[links]]: ${broken.join(", ")}` });
    if (!doc.archived) {
      const age = daysBetween(doc.updated_at, now);
      if (age > STALE_DAYS) notices.push({ type: "stale", message: `not updated in ${age} days — verify facts are still current` });
      if (isReviewDue(doc.review_at, now)) notices.push({ type: "review_due", message: `review_at ${doc.review_at} has passed` });
    }
    if (doc.line_count > NEAR_CAP_NOTICE_LINES)
      notices.push({ type: "near_cap", message: `${doc.line_count}/300 lines — condense or split by topic` });
    if (isInboxPath(path)) notices.push({ type: "inbox", message: "inbox capture — file it into projects/, domains/ or tasks/, then kb archive it" });
    return { ...doc, links, backlinks, notices };
  }

  private backlinksTo(path: string): string[] {
    const probe = path.replace(/\.md$/, "");
    return this.rows<{ path: string; body: string }>(
      "SELECT path, body FROM docs WHERE archived = 0 AND path != ? AND instr(lower(body), ?) > 0 ORDER BY path",
      path,
      probe,
    )
      .filter((r) => parseWikilinks(r.body).includes(path))
      .map((r) => r.path);
  }

  private searchFts(match: string | null, prefix: string, all: boolean, limit: number) {
    if (!match) return [];
    return this.rows<{ path: string; summary: string; snippet: string; score: number }>(
      `SELECT docs_fts.path AS path, d.summary AS summary,
              snippet(docs_fts, 3, '«', '»', '…', 12) AS snippet,
              bm25(docs_fts, 10.0, 5.0, 3.0, 1.0) AS score
         FROM docs_fts JOIN docs d ON d.path = docs_fts.path
        WHERE docs_fts MATCH ? AND d.path LIKE ? ESCAPE '\\' ${all ? "" : "AND d.archived = 0"}
        ORDER BY score LIMIT ?`,
      match,
      likeEscape(prefix) + "%",
      limit,
    );
  }

  private search(p: Params) {
    if (typeof p.q !== "string" || !p.q.trim()) throw new KbError(400, "query_required", "q is required");
    const q = p.q;
    const prefix = normalizePrefix(p.prefix);
    const all = truthy(p.all);
    const limit = clampInt(p.limit, 10, 1, 50);
    let results: { path: string; summary: string; snippet: string; score?: number }[];
    let mode = "fts";
    if (truthy(p.raw)) {
      try {
        results = this.searchFts(q, prefix, all, limit);
      } catch (e) {
        throw new KbError(400, "invalid_fts_query", `raw FTS5 query failed: ${(e as Error).message}`);
      }
    } else {
      results = this.searchFts(buildFtsQuery(q), prefix, all, limit);
    }
    if (results.length === 0) {
      mode = "like";
      results = this.searchLike(queryTerms(q), prefix, all, limit);
    }
    return {
      query: q,
      mode,
      count: results.length,
      results: results.map((r) => ({ ...r, score: r.score == null ? undefined : Math.round(r.score * 100) / 100 })),
    };
  }

  private searchLike(terms: string[], prefix: string, all: boolean, limit: number) {
    if (terms.length === 0) return [];
    const where: string[] = [];
    const bind: unknown[] = [];
    for (const t of terms) {
      where.push("(path LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')");
      const pat = `%${likeEscape(t)}%`;
      bind.push(pat, pat, pat, pat);
    }
    const rows = this.rows<{ path: string; summary: string; body: string }>(
      `SELECT path, summary, body FROM docs WHERE path LIKE ? ESCAPE '\\' ${all ? "" : "AND archived = 0"} AND ${where.join(" AND ")}
       ORDER BY updated_at DESC LIMIT ?`,
      likeEscape(prefix) + "%",
      ...bind,
      limit,
    );
    return rows.map((r) => {
      const lower = r.body.toLowerCase();
      const i = lower.indexOf(terms[0].toLowerCase());
      const snippet =
        i < 0 ? r.body.slice(0, 80).replace(/\s+/g, " ") : "…" + r.body.slice(Math.max(0, i - 40), i + 60).replace(/\s+/g, " ") + "…";
      return { path: r.path, summary: r.summary, snippet };
    });
  }

  private readOnlySql(p: Params) {
    const query = assertReadOnlySql(p.query);
    let out: { columns: string[]; rows: unknown[][]; row_count: number; truncated: boolean } | undefined;
    try {
      this.ctx.storage.transactionSync(() => {
        const cur = this.sql.exec(query);
        const rows: unknown[][] = [];
        let total = 0;
        // Consume the cursor fully so rowsWritten is accurate even for `WITH ... DELETE ... RETURNING`.
        for (const r of cur.raw()) {
          total++;
          if (rows.length < SQL_MAX_ROWS) rows.push(r.map((v) => (v instanceof ArrayBuffer ? `<blob ${v.byteLength} bytes>` : v)));
        }
        if (cur.rowsWritten > 0)
          throw new KbError(403, "read_only", "kb sql is read-only: the statement attempted to write and was rolled back");
        out = { columns: cur.columnNames, rows, row_count: total, truncated: total > rows.length };
      });
    } catch (e) {
      if (e instanceof KbError) throw e;
      const msg = (e as Error).message ?? String(e);
      if (/not authorized|SQLITE_AUTH/i.test(msg)) throw new KbError(403, "read_only", `kb sql: ${msg}`);
      throw new KbError(400, "sql_error", msg);
    }
    return out!;
  }

  private history(p: Params) {
    const path = validatePath(p.path);
    if (p.version != null && p.version !== "") {
      const v = clampInt(p.version, 0, 0, Number.MAX_SAFE_INTEGER);
      const row = this.rows("SELECT * FROM doc_versions WHERE path = ? AND version = ? ORDER BY id DESC LIMIT 1", path, v)[0];
      if (!row) throw new KbError(404, "not_found", `no version ${v} recorded for ${path}`);
      return row;
    }
    const versions = this.rows(
      `SELECT version, changed_by, change_note, created_at, summary, length(body) AS chars
         FROM doc_versions WHERE path = ? ORDER BY version DESC, id DESC LIMIT 100`,
      path,
    );
    if (versions.length === 0 && !this.getDoc(path)) throw new KbError(404, "not_found", `no history for ${path}`);
    return { path, current_version: this.getDoc(path)?.version ?? null, versions };
  }

  private health() {
    const now = new Date();
    const live = this.rows<DocRecord>("SELECT * FROM docs WHERE archived = 0 ORDER BY path");
    const paths = this.allPaths();
    const inbound = new Map<string, number>();
    const broken: { from: string; target: string }[] = [];
    for (const d of live) {
      for (const t of parseWikilinks(d.body)) {
        if (!paths.has(t)) broken.push({ from: d.path, target: t });
        else if (t !== d.path) inbound.set(t, (inbound.get(t) ?? 0) + 1);
      }
    }
    const inboxDocs = live.filter((d) => isInboxPath(d.path));
    const oldestInbox = inboxDocs.reduce<DocRecord | null>((a, d) => (!a || d.created_at < a.created_at ? d : a), null);
    const stale: { path: string; days_since_update: number; review_at: string | null; reason: string }[] = [];
    const nearCap: { path: string; line_count: number }[] = [];
    const orphans: { path: string; days_since_update: number }[] = [];
    for (const d of live) {
      const age = daysBetween(d.updated_at, now);
      if (d.line_count > NEAR_CAP_HEALTH_LINES) nearCap.push({ path: d.path, line_count: d.line_count });
      if (isInboxPath(d.path)) continue;
      const due = isReviewDue(d.review_at, now);
      if (age > STALE_DAYS || due)
        stale.push({
          path: d.path,
          days_since_update: age,
          review_at: d.review_at,
          reason: due ? `review_at ${d.review_at} passed` : `not updated in ${age}d`,
        });
      if (!d.path.startsWith("tasks/") && !inbound.has(d.path) && age > STALE_DAYS)
        orphans.push({ path: d.path, days_since_update: age });
    }
    const issues = inboxDocs.length + stale.length + nearCap.length + broken.length + orphans.length;
    return {
      ok: issues === 0,
      totals: {
        live: live.length,
        archived: this.rows<{ n: number }>("SELECT count(*) AS n FROM docs WHERE archived = 1")[0]?.n ?? 0,
        versions: this.rows<{ n: number }>("SELECT count(*) AS n FROM doc_versions")[0]?.n ?? 0,
      },
      inbox: {
        count: inboxDocs.length,
        oldest: oldestInbox ? { path: oldestInbox.path, age_days: daysBetween(oldestInbox.created_at, now) } : null,
        items: inboxDocs.map((d) => ({ path: d.path, summary: d.summary })),
      },
      stale,
      near_cap: nearCap,
      broken_links: broken,
      orphans,
    };
  }

  private exportAll(p: Params) {
    const docs = this.rows<DocRecord>("SELECT * FROM docs ORDER BY path").map((d) => ({ ...d, markdown: renderMarkdown(d) }));
    const out: Record<string, unknown> = { exported_at: nowIso(), schema_version: SCHEMA_VERSION, count: docs.length, docs };
    if (truthy(p.history)) out.history = this.rows("SELECT * FROM doc_versions ORDER BY path, version, id");
    return out;
  }

  // -------------------------------------------------------------------------
  // Write ops (each runs inside transactionSync via dispatch)
  // -------------------------------------------------------------------------

  private findDuplicates(path: string, summary: string) {
    const terms = significantTerms(path, summary);
    if (terms.length < 2) return [];
    const match = `{path summary tags} : (${terms.map((t) => `"${t}"`).join(" OR ")})`;
    const rows = this.rows<{ path: string; summary: string }>(
      `SELECT d.path AS path, d.summary AS summary FROM docs_fts JOIN docs d ON d.path = docs_fts.path
        WHERE docs_fts MATCH ? AND d.archived = 0 AND d.path NOT LIKE 'inbox/%'
        ORDER BY bm25(docs_fts, 10.0, 5.0, 3.0, 1.0) LIMIT 10`,
      match,
    );
    return rows
      .map((r) => ({ ...r, score: Math.round(duplicateScore({ path, summary }, r) * 100) / 100 }))
      .filter((r) => r.score >= DUPLICATE_THRESHOLD)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
  }

  private put(p: Params, who: Principal) {
    const path = validatePath(p.path);
    const existing = this.getDoc(path);
    const inbox = isInboxPath(path);
    const { body, lineCount } = validateBody(p.body);
    let summary = validateSummary(p.summary, { optional: !!existing, inbox });
    summary ??= existing?.summary ?? autoSummary(body);
    const tags = p.tags === undefined && existing ? existing.tags : normalizeTags(p.tags);
    const reviewAt = p.review_at === undefined && existing ? existing.review_at : validateReviewAt(p.review_at);
    let status = p.status === undefined && existing ? existing.status : validateStatus(p.status);
    if (isArchivedPath(path)) status = "archived";
    assertNoSecrets(body, summary, tags);
    const now = nowIso();
    const notices: Notice[] = [];
    if (lineCount > 150) notices.push({ type: "long_doc", message: `${lineCount} lines — target is <150; consider condensing` });

    if (existing) {
      this.checkExpectedVersion(existing, p.expected_version, true);
      if (
        existing.body === body &&
        existing.summary === summary &&
        existing.tags === tags &&
        existing.status === status &&
        existing.review_at === reviewAt
      )
        return { path, version: existing.version, unchanged: true };
      const next: DocRecord = {
        ...existing,
        summary, body, tags, status, review_at: reviewAt, line_count: lineCount,
        version: existing.version + 1,
        updated_at: now,
      };
      this.saveDoc(next);
      this.logVersion(next, who, p.change_note, now);
      return { path, version: next.version, line_count: lineCount, created: false, notices };
    }

    if (isArchivedPath(path))
      throw new KbError(400, "archive_is_read_only", "create docs under a live root, then use kb archive to retire them");
    if (!inbox && !truthy(p.force_new)) {
      const candidates = this.findDuplicates(path, summary);
      if (candidates.length)
        throw new KbError(
          409,
          "near_duplicate",
          "similar docs already exist — update one of them (kb read / kb patch) instead, or retry with --new if this is genuinely distinct",
          { candidates },
        );
    }
    const doc: DocRecord = {
      path, summary, body, tags, status, version: 1, line_count: lineCount,
      created_at: now, updated_at: now, review_at: reviewAt, archived: 0,
    };
    this.saveDoc(doc);
    this.logVersion(doc, who, p.change_note ?? "created", now);
    return { path, version: 1, line_count: lineCount, created: true, notices };
  }

  private patch(p: Params, who: Principal) {
    const path = validatePath(p.path);
    if ("append" in p || p.mode === "append")
      throw new KbError(400, "no_append", "append is not supported on living docs — edit in place with old_str/new_str (canonical state, not a changelog)");
    const doc = this.requireDoc(path);
    this.checkExpectedVersion(doc, p.expected_version, false);

    let body = doc.body;
    const hasEdit = p.old_str !== undefined && p.old_str !== null;
    if (hasEdit) {
      if (typeof p.old_str !== "string" || p.old_str.length === 0) throw new KbError(400, "invalid_old_str", "old_str must be a non-empty string");
      if (typeof p.new_str !== "string") throw new KbError(400, "invalid_new_str", "new_str is required (use \"\" to delete)");
      const oldStr = p.old_str.replace(/\r\n/g, "\n");
      const newStr = p.new_str.replace(/\r\n/g, "\n");
      const n = countOccurrences(body, oldStr);
      if (n === 0) {
        const nearest = nearestMatch(body, oldStr);
        const hint = nearest
          ? nearest.whitespace_only
            ? " — the text exists but whitespace/line breaks differ; copy it exactly from kb read"
            : ` — closest line ${nearest.line}: ${JSON.stringify(nearest.text)}`
          : "";
        throw new KbError(400, "no_match", `old_str not found in ${path}${hint}`, { nearest });
      }
      if (n > 1)
        throw new KbError(400, "ambiguous_match", `old_str matches ${n} places in ${path}; include more surrounding context so it is unique`, { count: n });
      body = body.replace(oldStr, () => newStr);
    } else if (p.summary === undefined && p.tags === undefined && p.review_at === undefined && p.status === undefined) {
      throw new KbError(400, "nothing_to_patch", "provide old_str/new_str and/or summary, tags, review_at, status");
    }

    const { body: checked, lineCount } = validateBody(body);
    const summary = p.summary === undefined ? doc.summary : validateSummary(p.summary, { inbox: isInboxPath(path) }) ?? doc.summary;
    const tags = p.tags === undefined ? doc.tags : normalizeTags(p.tags);
    const reviewAt = p.review_at === undefined ? doc.review_at : validateReviewAt(p.review_at);
    const status = isArchivedPath(path) ? "archived" : p.status === undefined ? doc.status : validateStatus(p.status);
    assertNoSecrets(checked, summary, tags);
    if (checked === doc.body && summary === doc.summary && tags === doc.tags && reviewAt === doc.review_at && status === doc.status)
      return { path, version: doc.version, unchanged: true };

    const now = nowIso();
    const next: DocRecord = { ...doc, body: checked, summary, tags, review_at: reviewAt, status, line_count: lineCount, version: doc.version + 1, updated_at: now };
    this.saveDoc(next);
    this.logVersion(next, who, p.change_note, now);
    return { path, version: next.version, line_count: lineCount, replaced: hasEdit ? 1 : 0 };
  }

  private note(p: Params, who: Principal) {
    if (typeof p.text !== "string" || !p.text.trim()) throw new KbError(400, "text_required", "text is required");
    const title = typeof p.title === "string" && p.title.trim() ? p.title.trim() : null;
    if (title && /[\r\n]/.test(title)) throw new KbError(400, "invalid_title", "title must be a single line");
    const text = p.text.replace(/\r\n/g, "\n").trim();
    const now = nowIso();
    const slug = slugify(title ?? text.split(/\s+/).slice(0, 8).join(" "), 50) || "note";
    const base = `inbox/${now.slice(0, 10)}-${slug}`;
    let path = `${base}.md`;
    for (let i = 2; this.getDoc(path); i++) path = `${base}-${i}.md`;
    validatePath(path);
    const { body, lineCount } = validateBody(title ? `# ${title}\n\n${text}\n` : `${text}\n`);
    const tags = normalizeTags(p.tags);
    const summary = autoSummary(title ?? text);
    assertNoSecrets(body, summary, tags);
    const doc: DocRecord = {
      path, summary, body, tags, status: "active", version: 1, line_count: lineCount,
      created_at: now, updated_at: now, review_at: null, archived: 0,
    };
    this.saveDoc(doc);
    this.logVersion(doc, who, "kb note", now);
    return { path, version: 1, line_count: lineCount };
  }

  /** Rename a doc, carry its history, and rewrite inbound [[wikilinks]] — one transaction (caller's). */
  private relocate(doc: DocRecord, to: string, who: Principal, note: string, status?: string) {
    const from = doc.path;
    if (this.getDoc(to)) throw new KbError(409, "target_exists", `${to} already exists`);
    const now = nowIso();
    const self = rewriteWikilinks(doc.body, from, to);
    this.deleteDoc(from);
    const moved: DocRecord = {
      ...doc,
      path: to,
      body: self.body,
      status: status ?? (isArchivedPath(to) ? "archived" : doc.status === "archived" ? "active" : doc.status),
      archived: isArchivedPath(to) ? 1 : 0,
      version: doc.version + 1,
      updated_at: now,
    };
    this.saveDoc(moved);
    this.sql.exec("UPDATE doc_versions SET path = ? WHERE path = ?", to, from);
    this.logVersion(moved, who, note, now);

    const rewritten: { path: string; links: number; version: number }[] = [];
    const probe = from.replace(/\.md$/, "");
    for (const d of this.rows<DocRecord>("SELECT * FROM docs WHERE path != ? AND instr(lower(body), ?) > 0", to, probe)) {
      const r = rewriteWikilinks(d.body, from, to);
      if (r.count === 0) continue;
      // Mechanical rewrite: bump version + history, but keep updated_at so staleness is not masked.
      const next: DocRecord = { ...d, body: r.body, version: d.version + 1 };
      this.saveDoc(next);
      this.logVersion(next, who, `link rewrite: [[${from}]] -> [[${to}]]`, now);
      rewritten.push({ path: d.path, links: r.count, version: next.version });
    }
    return { from, to, version: moved.version, archived: moved.archived === 1, rewritten_docs: rewritten.length, rewritten };
  }

  private move(p: Params, who: Principal) {
    const from = validatePath(p.from);
    const to = validatePath(p.to);
    if (from === to) throw new KbError(400, "same_path", "from and to are the same");
    const doc = this.requireDoc(from);
    this.checkExpectedVersion(doc, p.expected_version, false);
    const note = typeof p.change_note === "string" && p.change_note.trim() ? `moved from ${from}: ${p.change_note.trim()}` : `moved from ${from}`;
    return this.relocate(doc, to, who, note);
  }

  private archive(p: Params, who: Principal) {
    let path = validatePath(p.path);
    const unarchive = truthy(p.unarchive);
    const extra = typeof p.change_note === "string" && p.change_note.trim() ? `: ${p.change_note.trim()}` : "";
    if (!unarchive) {
      if (isArchivedPath(path)) throw new KbError(400, "already_archived", `${path} is already archived`);
      const doc = this.requireDoc(path);
      this.checkExpectedVersion(doc, p.expected_version, false);
      return this.relocate(doc, `archive/${path}`, who, `archived${extra}`, "archived");
    }
    if (!isArchivedPath(path)) path = `archive/${path}`;
    const doc = this.requireDoc(path);
    this.checkExpectedVersion(doc, p.expected_version, false);
    return this.relocate(doc, path.slice("archive/".length), who, `unarchived${extra}`, "active");
  }

  private importDocs(p: Params, who: Principal) {
    if (!Array.isArray(p.docs)) throw new KbError(400, "docs_required", "docs must be an array (export payload)");
    if (p.docs.length > 5000) throw new KbError(413, "too_many", "import at most 5000 docs per call");
    const overwrite = truthy(p.overwrite);
    const now = nowIso();
    const errors: { index: number; path?: unknown; code: string; message: string }[] = [];
    const prepared: DocRecord[] = [];
    const seen = new Set<string>();
    p.docs.forEach((raw: unknown, index: number) => {
      const rec = (raw ?? {}) as Record<string, unknown>;
      const src: Record<string, unknown> =
        typeof rec.markdown === "string" && rec.body == null ? { path: rec.path, ...parseMarkdown(rec.markdown) } : rec;
      try {
        const path = validatePath(src.path);
        if (seen.has(path)) throw new KbError(400, "duplicate_path", "duplicate path in payload");
        seen.add(path);
        const { body, lineCount } = validateBody(src.body);
        const summary = validateSummary(src.summary, { inbox: isInboxPath(path) }) ?? autoSummary(body);
        const tags = normalizeTags(src.tags);
        const iso = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : now);
        assertNoSecrets(body, summary, tags);
        prepared.push({
          path, summary, body, tags,
          status: isArchivedPath(path) ? "archived" : validateStatus(src.status),
          version: clampInt(src.version, 1, 1, Number.MAX_SAFE_INTEGER),
          line_count: lineCount,
          created_at: iso(src.created_at),
          updated_at: iso(src.updated_at),
          review_at: validateReviewAt(src.review_at),
          archived: isArchivedPath(path) ? 1 : 0,
        });
      } catch (e) {
        if (!(e instanceof KbError)) throw e;
        errors.push({ index, path: src.path, code: e.code, message: e.message });
      }
    });
    if (errors.length) throw new KbError(400, "import_invalid", `${errors.length} record(s) invalid; nothing imported`, { errors: errors.slice(0, 50) });

    const imported: string[] = [];
    const overwritten: string[] = [];
    const skipped: string[] = [];
    for (const d of prepared) {
      const existing = this.getDoc(d.path);
      if (existing && !overwrite) {
        skipped.push(d.path);
        continue;
      }
      if (existing) d.version = existing.version + 1;
      this.saveDoc(d);
      this.logVersion(d, who, existing ? "import (overwrite)" : "import", now);
      (existing ? overwritten : imported).push(d.path);
    }
    return { imported: imported.length, overwritten: overwritten.length, skipped: skipped.length, skipped_paths: skipped };
  }

  private redact(p: Params, who: Principal) {
    const path = validatePath(p.path);
    const raw = Array.isArray(p.versions) ? p.versions : [p.version];
    const versions = raw.map((v) => clampInt(v, 0, 0, Number.MAX_SAFE_INTEGER)).filter((v) => v > 0);
    if (versions.length === 0) throw new KbError(400, "version_required", "version is required");
    const purge = truthy(p.purge);
    const current = this.getDoc(path);
    const results: { version: number; rows: number }[] = [];
    for (const v of versions) {
      if (current && current.version === v)
        throw new KbError(
          409,
          "live_version",
          `v${v} is the live version of ${path}; kb patch the secret out first (creating v${v + 1}), then redact v${v}`,
          { current_version: v },
        );
      const n = this.rows<{ n: number }>("SELECT count(*) AS n FROM doc_versions WHERE path = ? AND version = ?", path, v)[0]?.n ?? 0;
      if (n === 0) throw new KbError(404, "not_found", `no version ${v} recorded for ${path}`);
      if (purge) this.sql.exec("DELETE FROM doc_versions WHERE path = ? AND version = ?", path, v);
      else
        this.sql.exec(
          "UPDATE doc_versions SET summary = '[REDACTED]', body = '[REDACTED]', change_note = ? WHERE path = ? AND version = ?",
          `[redacted by ${who.label} at ${nowIso()}]`,
          path,
          v,
        );
      results.push({ version: v, rows: n });
    }
    return { path, action: purge ? "purged" : "redacted", versions: results };
  }
}

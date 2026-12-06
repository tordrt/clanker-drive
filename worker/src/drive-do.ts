import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.d.ts";
import { sha256Hex, validTokenHashes } from "./auth.ts";
import {
  DriveError,
  MAX_QUERY_CHARS,
  buildFtsQuery,
  normalizePath,
  normalizePrefix,
  parentPrefixes,
  validateContent,
} from "./paths.ts";

export interface FileMeta {
  path: string;
  hash: string;
  size: number;
  seq: number;
  deleted: boolean;
  updated_at: string;
  updated_by: string;
}

export interface FileRecord extends FileMeta {
  content: string;
}

export interface VersionSummary {
  seq: number;
  hash: string;
  size: number;
  deleted: boolean;
  updated_at: string;
  updated_by: string;
}

export interface SearchHit {
  path: string;
  seq: number;
  updated_at: string;
  snippet: string;
}

export interface ChangeNotify {
  type: "change";
  seq: number;
  path: string;
  hash: string;
  deleted: boolean;
  updated_at: string;
  updated_by: string;
}

export type DoResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string; message: string; details?: Record<string, unknown> };

interface WsAttachment {
  label: string;
  scope: "ro" | "rw";
  tokenHash: string;
  clientId: string;
}

interface RawFileRow {
  path: string;
  path_lower: string;
  content: string;
  hash: string;
  size: number;
  seq: number;
  deleted: number;
  updated_at: string;
  updated_by: string;
}

const SCHEMA_VERSION = 2;
const MAX_TOTAL_WS = 64;
const MAX_WS_PER_TOKEN = 16;

function toFileRecord(row: RawFileRow): FileRecord {
  return {
    path: row.path,
    content: row.content,
    hash: row.hash,
    size: row.size,
    seq: row.seq,
    deleted: row.deleted !== 0,
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

function toFileMeta(row: Omit<RawFileRow, "content" | "path_lower">): FileMeta {
  return {
    path: row.path,
    hash: row.hash,
    size: row.size,
    seq: row.seq,
    deleted: row.deleted !== 0,
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

export class ClankerDriveDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
    });
  }

  private migrate(): void {
    // Cloudflare DO SQLite forbids PRAGMA user_version (SQLITE_AUTH); check meta read-only first
    // so cold-start reads do zero SQLite writes once initialized.
    const hasMeta = this.sql
      .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'`)
      .toArray()[0];
    if (hasMeta) {
      const verRow = this.sql
        .exec(`SELECT value FROM meta WHERE key = 'schema_version'`)
        .toArray()[0] as { value: string } | undefined;
      if (verRow && Number(verRow.value) >= SCHEMA_VERSION) {
        return;
      }
    }

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS files (
        path       TEXT PRIMARY KEY,
        path_lower TEXT NOT NULL,
        content    TEXT NOT NULL,
        hash       TEXT NOT NULL,
        size       INTEGER NOT NULL,
        seq        INTEGER NOT NULL,
        deleted    INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_files_path_lower_live
        ON files(path_lower) WHERE deleted = 0;

      CREATE INDEX IF NOT EXISTS idx_files_seq
        ON files(seq);

      CREATE TABLE IF NOT EXISTS file_versions (
        seq        INTEGER PRIMARY KEY,
        path       TEXT NOT NULL,
        content    TEXT NOT NULL,
        hash       TEXT NOT NULL,
        size       INTEGER NOT NULL,
        deleted    INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_file_versions_path_seq
        ON file_versions(path, seq DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
        path,
        content,
        tokenize = 'porter unicode61'
      );
    `);

    this.sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('seq', '0')`);
    this.sql.exec(
      `INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`,
      String(SCHEMA_VERSION),
    );
  }

  private currentSeq(): number {
    const row = this.sql.exec(`SELECT value FROM meta WHERE key = 'seq'`).toArray()[0] as
      | { value: string }
      | undefined;
    return row ? Number(row.value) : 0;
  }

  private nextSeq(): number {
    const next = this.currentSeq() + 1;
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('seq', ?)`, String(next));
    return next;
  }

  private assertNoPrefixCollision(pathLower: string, excludePath?: string): void {
    // 1. Check if a directory already exists at pathLower (live file starting with pathLower + '/').
    // Use an indexed range query instead of LIKE (Cloudflare DO SQLite caps LIKE patterns at 50 bytes).
    const rangeStart = `${pathLower}/`;
    const rangeEnd = `${pathLower}0`; // ASCII '/' is 0x2F, '0' is 0x30
    const child = excludePath
      ? this.sql
          .exec(
            `SELECT path FROM files WHERE deleted = 0 AND path_lower >= ? AND path_lower < ? AND path != ? LIMIT 1`,
            rangeStart,
            rangeEnd,
            excludePath,
          )
          .toArray()[0]
      : this.sql
          .exec(
            `SELECT path FROM files WHERE deleted = 0 AND path_lower >= ? AND path_lower < ? LIMIT 1`,
            rangeStart,
            rangeEnd,
          )
          .toArray()[0];
    if (child) {
      throw new DriveError(409, "path_conflict", `a directory already exists at '${pathLower}'`, {
        conflicting_path: (child as { path: string }).path,
      });
    }

    // 2. Check if any strict parent prefix is already a live file.
    const parents = parentPrefixes(pathLower);
    for (const p of parents) {
      const existingParent = excludePath
        ? this.sql
            .exec(`SELECT path FROM files WHERE deleted = 0 AND path_lower = ? AND path != ? LIMIT 1`, p, excludePath)
            .toArray()[0]
        : this.sql.exec(`SELECT path FROM files WHERE deleted = 0 AND path_lower = ? LIMIT 1`, p).toArray()[0];
      if (existingParent) {
        throw new DriveError(
          409,
          "path_conflict",
          `parent path '${(existingParent as { path: string }).path}' is already a file`,
          { conflicting_path: (existingParent as { path: string }).path },
        );
      }
    }
  }

  private setFts(path: string, content: string | null): void {
    this.sql.exec(`DELETE FROM files_fts WHERE path = ?`, path);
    if (content !== null) {
      this.sql.exec(`INSERT INTO files_fts (path, content) VALUES (?, ?)`, path, content);
    }
  }

  private runResult<T>(fn: () => T): DoResult<T> {
    try {
      return { ok: true, data: fn() };
    } catch (err) {
      if (err instanceof DriveError) {
        return { ok: false, status: err.status, code: err.code, message: err.message, details: err.details };
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // WebSocket Hibernation (notify-only channel)
  // -------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/v1/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const label = request.headers.get("X-CD-Label") ?? "";
      const scope = request.headers.get("X-CD-Scope") as "ro" | "rw" | null;
      const tokenHash = request.headers.get("X-CD-Token-Hash") ?? "";
      if (!label || (scope !== "ro" && scope !== "rw") || !tokenHash) {
        return new Response("Unauthorized", { status: 401 });
      }
      const existingSockets = this.ctx.getWebSockets();
      if (existingSockets.length >= MAX_TOTAL_WS) {
        return new Response("Too many WebSocket connections", { status: 429 });
      }
      let perToken = 0;
      for (const s of existingSockets) {
        const a = s.deserializeAttachment() as WsAttachment | null;
        if (a && a.tokenHash === tokenHash) perToken++;
      }
      if (perToken >= MAX_WS_PER_TOKEN) {
        return new Response("Too many WebSocket connections for token", { status: 429 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      const attachment: WsAttachment = {
        label,
        scope,
        tokenHash,
        clientId: crypto.randomUUID(),
      };
      server.serializeAttachment(attachment);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("Not found", { status: 404 });
  }

  override async webSocketMessage(ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    const valid = await validTokenHashes(this.env.CLANKER_DRIVE_TOKENS);
    if (!att || !valid.has(att.tokenHash)) {
      try {
        ws.close(4001, "token_revoked");
      } catch {
        // ignore
      }
      return;
    }
    // Notify-only channel: clients use RFC 6455 Ping/Pong for keepalives and HTTP for sync.
    // Close sockets sending unexpected application frames to prevent wake-up floods.
    try {
      ws.close(1008, "unexpected_message");
    } catch {
      // ignore
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
    try {
      ws.close(safeCode, reason || "");
    } catch {
      // ignore
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "error");
    } catch {
      // ignore
    }
  }

  private async broadcastChanges(events: ChangeNotify[]): Promise<void> {
    if (events.length === 0) return;
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;

    const valid = await validTokenHashes(this.env.CLANKER_DRIVE_TOKENS);
    const payloads = events.map((e) => JSON.stringify(e));

    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att || !valid.has(att.tokenHash)) {
        try {
          ws.close(4001, "token_revoked");
        } catch {
          // ignore
        }
        continue;
      }
      for (const payload of payloads) {
        try {
          ws.send(payload);
        } catch {
          try {
            ws.close(1011, "send_failed");
          } catch {
            // ignore
          }
          break;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Read RPC methods
  // -------------------------------------------------------------------------

  async getChanges(opts: {
    since?: number;
    limit?: number;
    maxBytes?: number;
  }): Promise<DoResult<{ changes: FileRecord[]; latest_seq: number; has_more: boolean }>> {
    return this.runResult(() => {
      const since = Math.max(0, Math.floor(opts.since ?? 0));
      const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 100)));
      const maxBytes = Math.min(16 * 1024 * 1024, Math.max(1024, Math.floor(opts.maxBytes ?? 4 * 1024 * 1024)));

      const cursor = this.sql.exec(
        `SELECT path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by
         FROM files
         WHERE seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
        since,
        limit + 1,
      );

      const changes: FileRecord[] = [];
      let totalBytes = 0;
      let hasMore = false;

      for (const raw of cursor) {
        const row = raw as unknown as RawFileRow;
        const estBytes = row.size + row.path.length + 160;
        if (changes.length >= limit || (changes.length > 0 && totalBytes + estBytes > maxBytes)) {
          hasMore = true;
          break;
        }
        changes.push(toFileRecord(row));
        totalBytes += estBytes;
      }

      return {
        changes,
        latest_seq: this.currentSeq(),
        has_more: hasMore,
      };
    });
  }

  async listFiles(opts: {
    prefix?: string;
  }): Promise<DoResult<{ count: number; latest_seq: number; files: FileMeta[] }>> {
    return this.runResult(() => {
      const prefix = normalizePrefix(opts.prefix);
      const prefixLen = Array.from(prefix).length;
      const rows = prefix
        ? (this.sql
            .exec(
              `SELECT path, hash, size, seq, deleted, updated_at, updated_by
               FROM files
               WHERE deleted = 0 AND substr(path, 1, ?) = ?
               ORDER BY path ASC`,
              prefixLen,
              prefix,
            )
            .toArray() as unknown as Omit<RawFileRow, "content" | "path_lower">[])
        : (this.sql
            .exec(
              `SELECT path, hash, size, seq, deleted, updated_at, updated_by
               FROM files
               WHERE deleted = 0
               ORDER BY path ASC`,
            )
            .toArray() as unknown as Omit<RawFileRow, "content" | "path_lower">[]);

      return {
        count: rows.length,
        latest_seq: this.currentSeq(),
        files: rows.map(toFileMeta),
      };
    });
  }

  async getFile(opts: { path: string }): Promise<DoResult<FileRecord>> {
    return this.runResult(() => {
      const { path } = normalizePath(opts.path);
      const row = this.sql
        .exec(
          `SELECT path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by
           FROM files
           WHERE path = ? AND deleted = 0`,
          path,
        )
        .toArray()[0] as unknown as RawFileRow | undefined;
      if (!row) {
        throw new DriveError(404, "not_found", `file '${path}' not found`);
      }
      return toFileRecord(row);
    });
  }

  async search(opts: {
    q: string;
    prefix?: string;
    limit?: number;
  }): Promise<DoResult<{ query: string; mode: "fts" | "like"; hits: SearchHit[] }>> {
    return this.runResult(() => {
      const q = (opts.q ?? "").trim();
      if (!q) {
        throw new DriveError(400, "empty_query", "query parameter 'q' is required");
      }
      if (q.length > MAX_QUERY_CHARS) {
        throw new DriveError(400, "query_too_long", `query exceeds ${MAX_QUERY_CHARS} characters`);
      }
      const prefix = normalizePrefix(opts.prefix);
      const prefixLen = Array.from(prefix).length;
      const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 20)));

      const ftsQuery = buildFtsQuery(q);
      if (ftsQuery) {
        try {
          const rows = prefix
            ? (this.sql
                .exec(
                  `SELECT f.path, f.seq, f.updated_at,
                          snippet(files_fts, 1, '[', ']', '…', 24) AS snippet
                   FROM files_fts
                   JOIN files f ON f.path = files_fts.path
                   WHERE files_fts MATCH ? AND f.deleted = 0 AND substr(f.path, 1, ?) = ?
                   ORDER BY bm25(files_fts, 3.0, 1.0)
                   LIMIT ?`,
                  ftsQuery,
                  prefixLen,
                  prefix,
                  limit,
                )
                .toArray() as unknown as SearchHit[])
            : (this.sql
                .exec(
                  `SELECT f.path, f.seq, f.updated_at,
                          snippet(files_fts, 1, '[', ']', '…', 24) AS snippet
                   FROM files_fts
                   JOIN files f ON f.path = files_fts.path
                   WHERE files_fts MATCH ? AND f.deleted = 0
                   ORDER BY bm25(files_fts, 3.0, 1.0)
                   LIMIT ?`,
                  ftsQuery,
                  limit,
                )
                .toArray() as unknown as SearchHit[]);
          if (rows.length > 0) {
            return { query: q, mode: "fts" as const, hits: rows };
          }
        } catch {
          // Fall through to substring search if FTS5 rejects the query.
        }
      }

      const lowerQ = q.toLowerCase();
      const likeCursor = prefix
        ? this.sql.exec(
            `SELECT path, seq, updated_at,
                    instr(lower(content), ?) AS match_pos,
                    length(content) AS content_len,
                    substr(content, CASE WHEN instr(lower(content), ?) > 60 THEN instr(lower(content), ?) - 60 ELSE 1 END, 220) AS snippet_raw
             FROM files
             WHERE deleted = 0
               AND substr(path, 1, ?) = ?
               AND (instr(lower(path), ?) > 0 OR instr(lower(content), ?) > 0)
             ORDER BY updated_at DESC
             LIMIT ?`,
            lowerQ,
            lowerQ,
            lowerQ,
            prefixLen,
            prefix,
            lowerQ,
            lowerQ,
            limit,
          )
        : this.sql.exec(
            `SELECT path, seq, updated_at,
                    instr(lower(content), ?) AS match_pos,
                    length(content) AS content_len,
                    substr(content, CASE WHEN instr(lower(content), ?) > 60 THEN instr(lower(content), ?) - 60 ELSE 1 END, 220) AS snippet_raw
             FROM files
             WHERE deleted = 0
               AND (instr(lower(path), ?) > 0 OR instr(lower(content), ?) > 0)
             ORDER BY updated_at DESC
             LIMIT ?`,
            lowerQ,
            lowerQ,
            lowerQ,
            lowerQ,
            lowerQ,
            limit,
          );

      const hits: SearchHit[] = [];
      for (const raw of likeCursor) {
        const r = raw as unknown as {
          path: string;
          seq: number;
          updated_at: string;
          match_pos: number;
          content_len: number;
          snippet_raw: string;
        };
        const clean = r.snippet_raw.replace(/\s+/g, " ");
        let snippet: string;
        if (r.match_pos > 0) {
          const startPos = r.match_pos > 60 ? r.match_pos - 60 : 1;
          snippet = (startPos > 1 ? "…" : "") + clean + (startPos + 219 < r.content_len ? "…" : "");
        } else {
          snippet = clean.slice(0, 140);
        }
        hits.push({ path: r.path, seq: r.seq, updated_at: r.updated_at, snippet });
      }

      return { query: q, mode: "like" as const, hits };
    });
  }

  async history(opts: {
    path: string;
    seq?: number;
  }): Promise<DoResult<{ path: string; versions?: VersionSummary[]; version?: FileRecord }>> {
    return this.runResult(() => {
      const { path } = normalizePath(opts.path);
      if (opts.seq !== undefined) {
        const row = this.sql
          .exec(
            `SELECT path, '' AS path_lower, content, hash, size, seq, deleted, updated_at, updated_by
             FROM file_versions
             WHERE path = ? AND seq = ?`,
            path,
            opts.seq,
          )
          .toArray()[0] as unknown as RawFileRow | undefined;
        if (!row) {
          throw new DriveError(404, "not_found", `version seq=${opts.seq} for '${path}' not found`);
        }
        return { path, version: toFileRecord(row) };
      }

      const rows = this.sql
        .exec(
          `SELECT seq, hash, size, deleted, updated_at, updated_by
           FROM file_versions
           WHERE path = ?
           ORDER BY seq DESC
           LIMIT 100`,
          path,
        )
        .toArray() as unknown as {
        seq: number;
        hash: string;
        size: number;
        deleted: number;
        updated_at: string;
        updated_by: string;
      }[];

      if (rows.length === 0) {
        throw new DriveError(404, "not_found", `no history found for '${path}'`);
      }

      return {
        path,
        versions: rows.map((r) => ({
          seq: r.seq,
          hash: r.hash,
          size: r.size,
          deleted: r.deleted !== 0,
          updated_at: r.updated_at,
          updated_by: r.updated_by,
        })),
      };
    });
  }

  async health(): Promise<
    DoResult<{
      live_files: number;
      tombstones: number;
      latest_seq: number;
      total_bytes: number;
      versions_count: number;
      versions_bytes: number;
      connected_clients: number;
    }>
  > {
    return this.runResult(() => {
      const fileStats = this.sql
        .exec(
          `SELECT
             COALESCE(SUM(CASE WHEN deleted = 0 THEN 1 ELSE 0 END), 0) AS live_files,
             COALESCE(SUM(CASE WHEN deleted = 1 THEN 1 ELSE 0 END), 0) AS tombstones,
             COALESCE(SUM(CASE WHEN deleted = 0 THEN size ELSE 0 END), 0) AS total_bytes
           FROM files`,
        )
        .toArray()[0] as { live_files: number; tombstones: number; total_bytes: number };

      const versionStats = this.sql
        .exec(
          `SELECT COUNT(*) AS versions_count, COALESCE(SUM(size), 0) AS versions_bytes FROM file_versions`,
        )
        .toArray()[0] as { versions_count: number; versions_bytes: number };

      return {
        live_files: fileStats.live_files,
        tombstones: fileStats.tombstones,
        latest_seq: this.currentSeq(),
        total_bytes: fileStats.total_bytes,
        versions_count: versionStats.versions_count,
        versions_bytes: versionStats.versions_bytes,
        connected_clients: this.ctx.getWebSockets().length,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Write RPC methods
  // -------------------------------------------------------------------------

  async putFile(opts: {
    path: string;
    content: string;
    baseSeq?: number;
    force?: boolean;
    actor: string;
  }): Promise<DoResult<FileRecord & { unchanged?: boolean }>> {
    let normalized: { path: string; pathLower: string };
    let validated: { content: string; size: number };
    try {
      normalized = normalizePath(opts.path);
      validated = validateContent(opts.content);
    } catch (err) {
      if (err instanceof DriveError) {
        return { ok: false, status: err.status, code: err.code, message: err.message, details: err.details };
      }
      throw err;
    }

    const hash = await sha256Hex(validated.content);
    const now = new Date().toISOString();

    let notify: ChangeNotify | null = null;
    const res = this.runResult(() =>
      this.ctx.storage.transactionSync(() => {
        const { path, pathLower } = normalized;
        const { content, size } = validated;

        // Check case-insensitive collision among live files.
        const liveLower = this.sql
          .exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by
             FROM files
             WHERE path_lower = ? AND deleted = 0
             LIMIT 1`,
            pathLower,
          )
          .toArray()[0] as unknown as RawFileRow | undefined;

        if (liveLower && liveLower.path !== path) {
          throw new DriveError(
            409,
            "case_conflict",
            `a live file with different casing already exists at '${liveLower.path}'`,
            { existing_path: liveLower.path, current: toFileRecord(liveLower) },
          );
        }

        // Check file-vs-directory prefix collisions.
        this.assertNoPrefixCollision(pathLower);

        const existing = this.sql
          .exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by
             FROM files
             WHERE path = ?`,
            path,
          )
          .toArray()[0] as unknown as RawFileRow | undefined;

        const checkSeq = !opts.force && opts.baseSeq !== undefined;
        if (checkSeq) {
          const baseSeq = opts.baseSeq!;
          if (baseSeq === 0) {
            // base_seq = 0 expects absent OR currently tombstoned.
            if (existing && existing.deleted === 0) {
              if (existing.hash === hash) {
                return { ...toFileRecord(existing), unchanged: true };
              }
              throw new DriveError(409, "conflict", `file '${path}' already exists at seq ${existing.seq}`, {
                current: toFileRecord(existing),
              });
            }
          } else {
            if (!existing) {
              throw new DriveError(409, "conflict", `file '${path}' does not exist (expected seq ${baseSeq})`, {
                current: null,
              });
            }
            if (existing.deleted !== 0) {
              throw new DriveError(409, "conflict", `file '${path}' was deleted at seq ${existing.seq}`, {
                current: toFileRecord(existing),
              });
            }
            if (existing.seq !== baseSeq) {
              if (existing.hash === hash) {
                return { ...toFileRecord(existing), unchanged: true };
              }
              throw new DriveError(
                409,
                "conflict",
                `file '${path}' changed (expected seq ${baseSeq}, current seq ${existing.seq})`,
                { current: toFileRecord(existing) },
              );
            }
          }
        }
        if (existing && existing.deleted === 0 && existing.hash === hash) {
          // Idempotent write: identical content already live (regardless of base_seq).
          return { ...toFileRecord(existing), unchanged: true };
        }

        const seq = this.nextSeq();
        this.sql.exec(
          `INSERT OR REPLACE INTO files (path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          path,
          pathLower,
          content,
          hash,
          size,
          seq,
          now,
          opts.actor,
        );
        this.sql.exec(
          `INSERT INTO file_versions (seq, path, content, hash, size, deleted, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
          seq,
          path,
          content,
          hash,
          size,
          now,
          opts.actor,
        );
        this.setFts(path, content);

        notify = {
          type: "change",
          seq,
          path,
          hash,
          deleted: false,
          updated_at: now,
          updated_by: opts.actor,
        };

        return {
          path,
          content,
          hash,
          size,
          seq,
          deleted: false,
          updated_at: now,
          updated_by: opts.actor,
        };
      }),
    );

    if (res.ok && notify) {
      await this.broadcastChanges([notify]);
    }
    return res;
  }

  async patchFile(opts: {
    path: string;
    oldStr: string;
    newStr: string;
    baseSeq?: number;
    actor: string;
  }): Promise<DoResult<FileRecord & { unchanged?: boolean }>> {
    let normalized: { path: string; pathLower: string };
    try {
      normalized = normalizePath(opts.path);
      if (typeof opts.oldStr !== "string" || opts.oldStr.length === 0) {
        throw new DriveError(400, "invalid_patch", "old_str must be a non-empty string");
      }
      if (typeof opts.newStr !== "string") {
        throw new DriveError(400, "invalid_patch", "new_str must be a string");
      }
    } catch (err) {
      if (err instanceof DriveError) {
        return { ok: false, status: err.status, code: err.code, message: err.message, details: err.details };
      }
      throw err;
    }

    const existing = this.sql
      .exec(
        `SELECT path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by
         FROM files
         WHERE path = ? AND deleted = 0`,
        normalized.path,
      )
      .toArray()[0] as unknown as RawFileRow | undefined;

    if (!existing) {
      return { ok: false, status: 404, code: "not_found", message: `file '${normalized.path}' not found` };
    }
    if (opts.baseSeq !== undefined && existing.seq !== opts.baseSeq) {
      return {
        ok: false,
        status: 409,
        code: "conflict",
        message: `file '${normalized.path}' changed (expected seq ${opts.baseSeq}, current seq ${existing.seq})`,
        details: { current: toFileRecord(existing) },
      };
    }

    const firstIdx = existing.content.indexOf(opts.oldStr);
    if (firstIdx === -1) {
      return { ok: false, status: 400, code: "no_match", message: "old_str not found in file" };
    }
    if (existing.content.indexOf(opts.oldStr, firstIdx + 1) !== -1) {
      return {
        ok: false,
        status: 400,
        code: "ambiguous_match",
        message: "old_str matches multiple places; include more surrounding context",
      };
    }

    const nextContent =
      existing.content.slice(0, firstIdx) + opts.newStr + existing.content.slice(firstIdx + opts.oldStr.length);

    return this.putFile({
      path: normalized.path,
      content: nextContent,
      baseSeq: existing.seq,
      actor: opts.actor,
    });
  }

  async deleteFile(opts: {
    path: string;
    baseSeq?: number;
    force?: boolean;
    actor: string;
  }): Promise<DoResult<{ path: string; seq: number; deleted: true; unchanged?: boolean }>> {
    const now = new Date().toISOString();
    let notify: ChangeNotify | null = null;

    const res = this.runResult(() =>
      this.ctx.storage.transactionSync(() => {
        const { path, pathLower } = normalizePath(opts.path);
        const existing = this.sql
          .exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by
             FROM files
             WHERE path = ?`,
            path,
          )
          .toArray()[0] as unknown as RawFileRow | undefined;

        if (!existing || existing.deleted !== 0) {
          return {
            path,
            seq: existing ? existing.seq : this.currentSeq(),
            deleted: true as const,
            unchanged: true,
          };
        }

        if (!opts.force && opts.baseSeq !== undefined && existing.seq !== opts.baseSeq) {
          throw new DriveError(
            409,
            "conflict",
            `file '${path}' changed (expected seq ${opts.baseSeq}, current seq ${existing.seq})`,
            { current: toFileRecord(existing) },
          );
        }

        const seq = this.nextSeq();
        this.sql.exec(
          `INSERT OR REPLACE INTO files (path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by)
           VALUES (?, ?, '', '', 0, ?, 1, ?, ?)`,
          path,
          pathLower,
          seq,
          now,
          opts.actor,
        );
        this.sql.exec(
          `INSERT INTO file_versions (seq, path, content, hash, size, deleted, updated_at, updated_by)
           VALUES (?, ?, '', '', 0, 1, ?, ?)`,
          seq,
          path,
          now,
          opts.actor,
        );
        this.setFts(path, null);

        notify = {
          type: "change",
          seq,
          path,
          hash: "",
          deleted: true,
          updated_at: now,
          updated_by: opts.actor,
        };

        return { path, seq, deleted: true as const };
      }),
    );

    if (res.ok && notify) {
      await this.broadcastChanges([notify]);
    }
    return res;
  }

  async moveFile(opts: {
    from: string;
    to: string;
    baseSeq?: number;
    actor: string;
  }): Promise<DoResult<{ from: string; to: string; file: FileRecord }>> {
    const now = new Date().toISOString();
    const notifications: ChangeNotify[] = [];

    const res = this.runResult(() =>
      this.ctx.storage.transactionSync(() => {
        const src = normalizePath(opts.from);
        const dst = normalizePath(opts.to);

        const existing = this.sql
          .exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by
             FROM files
             WHERE path = ? AND deleted = 0`,
            src.path,
          )
          .toArray()[0] as unknown as RawFileRow | undefined;

        if (!existing) {
          throw new DriveError(404, "not_found", `source file '${src.path}' not found`);
        }

        if (opts.baseSeq !== undefined && existing.seq !== opts.baseSeq) {
          throw new DriveError(
            409,
            "conflict",
            `source file '${src.path}' changed (expected seq ${opts.baseSeq}, current seq ${existing.seq})`,
            { current: toFileRecord(existing) },
          );
        }

        if (src.path === dst.path) {
          return { from: src.path, to: dst.path, file: toFileRecord(existing) };
        }

        // Check destination live collision (excluding src itself for case-only rename).
        const destLive = this.sql
          .exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by
             FROM files
             WHERE path_lower = ? AND deleted = 0 AND path != ?
             LIMIT 1`,
            dst.pathLower,
            src.path,
          )
          .toArray()[0] as unknown as RawFileRow | undefined;

        if (destLive) {
          throw new DriveError(409, "conflict", `destination '${destLive.path}' already exists`, {
            existing_path: destLive.path,
          });
        }

        this.assertNoPrefixCollision(dst.pathLower, src.path);

        // 1. Tombstone source path (seq1).
        const seq1 = this.nextSeq();
        this.sql.exec(
          `INSERT OR REPLACE INTO files (path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by)
           VALUES (?, ?, '', '', 0, ?, 1, ?, ?)`,
          src.path,
          src.pathLower,
          seq1,
          now,
          opts.actor,
        );
        this.sql.exec(
          `INSERT INTO file_versions (seq, path, content, hash, size, deleted, updated_at, updated_by)
           VALUES (?, ?, '', '', 0, 1, ?, ?)`,
          seq1,
          src.path,
          now,
          opts.actor,
        );
        this.setFts(src.path, null);

        // 2. Write destination path (seq2).
        const seq2 = this.nextSeq();
        this.sql.exec(
          `INSERT OR REPLACE INTO files (path, path_lower, content, hash, size, seq, deleted, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          dst.path,
          dst.pathLower,
          existing.content,
          existing.hash,
          existing.size,
          seq2,
          now,
          opts.actor,
        );
        this.sql.exec(
          `INSERT INTO file_versions (seq, path, content, hash, size, deleted, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
          seq2,
          dst.path,
          existing.content,
          existing.hash,
          existing.size,
          now,
          opts.actor,
        );
        this.setFts(dst.path, existing.content);

        notifications.push(
          {
            type: "change",
            seq: seq1,
            path: src.path,
            hash: "",
            deleted: true,
            updated_at: now,
            updated_by: opts.actor,
          },
          {
            type: "change",
            seq: seq2,
            path: dst.path,
            hash: existing.hash,
            deleted: false,
            updated_at: now,
            updated_by: opts.actor,
          },
        );

        return {
          from: src.path,
          to: dst.path,
          file: {
            path: dst.path,
            content: existing.content,
            hash: existing.hash,
            size: existing.size,
            seq: seq2,
            deleted: false,
            updated_at: now,
            updated_by: opts.actor,
          },
        };
      }),
    );

    if (res.ok && notifications.length > 0) {
      await this.broadcastChanges(notifications);
    }
    return res;
  }

  /** Prune file_versions older than maxAgeDays while always keeping at least minKeepPerPath per path. */
  async pruneVersions(opts?: { maxAgeDays?: number; minKeepPerPath?: number }): Promise<{ pruned: number }> {
    const maxAgeDays = opts?.maxAgeDays ?? 30;
    const minKeepPerPath = opts?.minKeepPerPath ?? 50;
    const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();

    return this.ctx.storage.transactionSync(() => {
      const before = (
        this.sql.exec(`SELECT COUNT(*) AS c FROM file_versions`).toArray()[0] as { c: number }
      ).c;
      this.sql.exec(
        `DELETE FROM file_versions
         WHERE seq IN (
           SELECT seq FROM (
             SELECT seq, updated_at,
                    ROW_NUMBER() OVER (PARTITION BY path ORDER BY seq DESC) AS rn
             FROM file_versions
           )
           WHERE rn > ? AND updated_at < ?
         )`,
        minKeepPerPath,
        cutoff,
      );
      const after = (
        this.sql.exec(`SELECT COUNT(*) AS c FROM file_versions`).toArray()[0] as { c: number }
      ).c;
      return { pruned: before - after };
    });
  }

  async exportNdjsonChunk(opts?: {
    afterPath?: string;
    maxBytes?: number;
  }): Promise<{ ndjson: string; count: number; last_path: string; has_more: boolean; latest_seq: number }> {
    const afterPath = opts?.afterPath ?? "";
    const maxBytes = Math.min(16 * 1024 * 1024, Math.max(64 * 1024, Math.floor(opts?.maxBytes ?? 8 * 1024 * 1024)));
    const cursor = afterPath
      ? this.sql.exec(
          `SELECT path, content, hash, size, seq, updated_at, updated_by
           FROM files
           WHERE deleted = 0 AND path > ?
           ORDER BY path ASC`,
          afterPath,
        )
      : this.sql.exec(
          `SELECT path, content, hash, size, seq, updated_at, updated_by
           FROM files
           WHERE deleted = 0
           ORDER BY path ASC`,
        );

    const enc = new TextEncoder();
    const lines: string[] = [];
    let totalBytes = 0;
    let lastPath = afterPath;
    let hasMore = false;

    for (const raw of cursor) {
      const row = raw as unknown as Record<string, unknown>;
      const line = JSON.stringify(row) + "\n";
      const lineBytes = enc.encode(line).byteLength;
      if (lines.length > 0 && totalBytes + lineBytes > maxBytes) {
        hasMore = true;
        break;
      }
      lines.push(line);
      totalBytes += lineBytes;
      lastPath = String(row.path);
    }

    return {
      ndjson: lines.join(""),
      count: lines.length,
      last_path: lastPath,
      has_more: hasMore,
      latest_seq: this.currentSeq(),
    };
  }
}

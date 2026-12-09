import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.d.ts";
import { sha256Hex, validTokenHashes } from "./auth.ts";
import { AuthStore, authTablesExist, type AuthSql, type CredentialPrincipal } from "./auth/store.ts";
import { handleAuthRequest, isAuthRoute } from "./auth/routes.ts";
import {
  DEFAULT_BINARY_CONTENT_TYPE,
  DEFAULT_DIRECT_MAX_FILE_BYTES,
  DEFAULT_DIRECT_UPLOAD_THRESHOLD_BYTES,
  DEFAULT_INLINE_MAX_BYTES,
  DEFAULT_MULTIPART_PART_SIZE_BYTES,
  DEFAULT_MULTIPART_THRESHOLD_BYTES,
  DEFAULT_PRESSURE_BYTES,
  DEFAULT_TEXT_CONTENT_TYPE,
  DEFAULT_VERSION_MAX_AGE_DAYS,
  DEFAULT_VERSION_MAX_KEEP,
  DEFAULT_VERSION_MIN_KEEP,
  DEFAULT_VERSION_OFFLOAD_MIN_BYTES,
  DEFAULT_WORKER_MAX_FILE_BYTES,
  DriveError,
  HARD_MAX_DIRECT_FILE_BYTES,
  MAX_FILE_BYTES,
  MAX_MULTIPART_PART_SIZE_BYTES,
  MAX_QUERY_CHARS,
  MIN_MULTIPART_PART_SIZE_BYTES,
  buildFtsQuery,
  canonicalizePathPrefixes,
  isPathAllowedByPrefixes,
  isValidSha256Hex,
  nextPrefixBound,
  normalizeBlobPrefix,
  normalizePath,
  normalizePrefix,
  parentPrefixes,
  parseEnvBytes,
  sanitizeContentType,
  utf8ByteLength,
  validateContent,
} from "./paths.ts";
import { resolveR2S3Config } from "./r2-s3.ts";
import { isTextLikeContentType, runShell, type ShellFile, type ShellFs, type ShellResult } from "./shell.ts";

/** Max size of an R2-backed text file the shell will read inline. */
const SHELL_MAX_R2_TEXT_BYTES = 2 * 1024 * 1024;

export interface PatchEdit {
  oldStr: string;
  newStr: string;
  replaceAll?: boolean;
}

export type StorageKind = "inline" | "r2";

export interface FileMeta {
  path: string;
  hash: string;
  size: number;
  seq: number;
  deleted: boolean;
  storage: StorageKind;
  content_type: string;
  blob_key?: string | null;
  updated_at: string;
  updated_by: string;
}

/** One row of the activity feed: a path's latest change. */
export interface ActivityEntry {
  seq: number;
  path: string;
  deleted: boolean;
  size: number;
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
  storage: StorageKind;
  content_type: string;
  blob_key?: string | null;
  updated_at: string;
  updated_by: string;
}

/** One version in an export page (see docs/export-format.md). */
export interface ExportVersion {
  seq: number;
  path: string;
  deleted: boolean;
  hash: string;
  size: number;
  content_type: string;
  storage: StorageKind;
  updated_at: string;
  updated_by: string;
  /** Inline (text) versions only: the version's content. Its UTF-8 bytes hash to `hash`. */
  content?: string;
}

export interface SearchHit {
  path: string;
  seq: number;
  size: number;
  storage: StorageKind;
  content_type: string;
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
  userId?: string;
  clientId: string;
  authMode?: "env" | "custom";
  expiresAtMs?: number;
  pathPrefixes?: string[];
}

interface RawFileRow {
  path: string;
  path_lower: string;
  content: string;
  hash: string;
  size: number;
  seq: number;
  deleted: number;
  storage: string;
  content_type: string;
  blob_key: string | null;
  updated_at: string;
  updated_by: string;
}

export interface UploadSession {
  upload_id: string;
  mode: "single" | "multipart";
  r2_upload_id?: string | null;
  path: string;
  hash: string;
  blob_key: string;
  size: number;
  content_type: string;
  part_size?: number | null;
  total_parts?: number | null;
  base_seq?: number | null;
  force: boolean;
  actor: string;
  owner_token_hash?: string | null;
  created_at: number;
  expires_at: number;
}

const SCHEMA_VERSION = 6;
const MAX_TOTAL_WS = 64;
const MAX_WS_PER_TOKEN = 16;
const IN_FLIGHT_BLOB_TTL_MS = 10 * 60 * 1000; // 10 min
const GC_DELETING_TTL_MS = 60 * 1000; // 60 s
const UPLOAD_SESSION_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000; // 24 h max lease extension

function normStorage(s: string | undefined | null): StorageKind {
  return s === "r2" ? "r2" : "inline";
}

function toFileRecord(row: RawFileRow): FileRecord {
  const storage = normStorage(row.storage);
  return {
    path: row.path,
    content: storage === "r2" ? "" : row.content,
    hash: row.hash,
    size: row.size,
    seq: row.seq,
    deleted: row.deleted !== 0,
    storage,
    content_type: row.content_type || DEFAULT_TEXT_CONTENT_TYPE,
    ...(row.blob_key ? { blob_key: row.blob_key } : {}),
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

function toFileMeta(row: Omit<RawFileRow, "content" | "path_lower">): FileMeta {
  const storage = normStorage(row.storage);
  return {
    path: row.path,
    hash: row.hash,
    size: row.size,
    seq: row.seq,
    deleted: row.deleted !== 0,
    storage,
    content_type: row.content_type || DEFAULT_TEXT_CONTENT_TYPE,
    ...(row.blob_key ? { blob_key: row.blob_key } : {}),
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

const MAX_IN_FLIGHT_BLOBS = 10_000;
/** Rows an export page examines at most, in or out of the token's path scope. */
const EXPORT_SCAN_ROWS = 5000;
const MAX_PATCH_EDITS = 100;

export class ClankerDriveDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private inFlightBlobs = new Map<string, Map<string, number>>();
  private gcDeletingBlobs = new Map<string, number>();
  private nextLeaseSeq = 0;
  private authStoreCache: AuthStore | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
    });
  }

  // -------------------------------------------------------------------------
  // Sign-in state (self-hosted): tables created on first use, see auth/store.ts
  // -------------------------------------------------------------------------

  private authSql(): AuthSql {
    return {
      exec: (query, ...bindings) => this.sql.exec(query, ...bindings) as unknown as { toArray(): never[] },
      transaction: (fn) => this.ctx.storage.transactionSync(fn),
    };
  }

  private authStore(): AuthStore {
    this.authStoreCache ??= new AuthStore(this.authSql());
    return this.authStoreCache;
  }

  /** The store if this drive has ever been signed in to; never creates the tables. */
  private existingAuthStore(): AuthStore | null {
    if (this.authStoreCache) return this.authStoreCache;
    return authTablesExist(this.authSql()) ? this.authStore() : null;
  }

  /** Resolve a session cookie or CLI device token (by SHA-256 hex) to who it belongs to. */
  async authLookup(kind: "session" | "device", tokenHash: string): Promise<CredentialPrincipal | null> {
    return this.existingAuthStore()?.lookupCredential(kind, tokenHash, Date.now()) ?? null;
  }

  private closeSocketsFor(tokenHashes: string[]): void {
    void this.revokeTokens(tokenHashes);
  }

  /** env-mode WebSocket check: an env token, or a CLI device token that hasn't been revoked. */
  private isLiveEnvModeHash(hash: string, envValid: Set<string>): boolean {
    return envValid.has(hash) || (this.existingAuthStore()?.isLiveDeviceTokenHash(hash) ?? false);
  }

  private hasR2(): boolean {
    return Boolean(this.env.DRIVE_BUCKET);
  }

  private hasDirectR2(): boolean {
    return this.hasR2() && resolveR2S3Config(this.env) !== null;
  }

  private inlineMaxBytes(): number {
    if (!this.hasR2()) return MAX_FILE_BYTES;
    return parseEnvBytes(this.env.CLANKER_DRIVE_INLINE_MAX_BYTES, DEFAULT_INLINE_MAX_BYTES, 0, MAX_FILE_BYTES);
  }

  private workerMaxFileBytes(): number {
    if (!this.hasR2()) return MAX_FILE_BYTES;
    if (this.hasDirectR2()) {
      return Math.min(DEFAULT_WORKER_MAX_FILE_BYTES, this.maxFileBytes());
    }
    return parseEnvBytes(this.env.CLANKER_DRIVE_MAX_FILE_BYTES, DEFAULT_WORKER_MAX_FILE_BYTES, 1024, 500 * 1024 * 1024);
  }

  private maxFileBytes(): number {
    if (!this.hasR2()) return MAX_FILE_BYTES;
    if (this.hasDirectR2()) {
      return parseEnvBytes(
        this.env.CLANKER_DRIVE_MAX_FILE_BYTES,
        DEFAULT_DIRECT_MAX_FILE_BYTES,
        1024,
        HARD_MAX_DIRECT_FILE_BYTES,
      );
    }
    return parseEnvBytes(this.env.CLANKER_DRIVE_MAX_FILE_BYTES, DEFAULT_WORKER_MAX_FILE_BYTES, 1024, 500 * 1024 * 1024);
  }

  private directUploadThresholdBytes(): number {
    return parseEnvBytes(
      this.env.CLANKER_DRIVE_DIRECT_UPLOAD_THRESHOLD_BYTES,
      DEFAULT_DIRECT_UPLOAD_THRESHOLD_BYTES,
      1024,
      DEFAULT_WORKER_MAX_FILE_BYTES,
    );
  }

  private multipartThresholdBytes(): number {
    return parseEnvBytes(
      this.env.CLANKER_DRIVE_MULTIPART_THRESHOLD_BYTES,
      DEFAULT_MULTIPART_THRESHOLD_BYTES,
      1024,
      MAX_MULTIPART_PART_SIZE_BYTES,
    );
  }

  private multipartPartSizeBytes(): number {
    const s3 = resolveR2S3Config(this.env);
    const minPart = s3?.customEndpoint ? 1024 : MIN_MULTIPART_PART_SIZE_BYTES;
    return parseEnvBytes(
      this.env.CLANKER_DRIVE_MULTIPART_PART_SIZE_BYTES,
      DEFAULT_MULTIPART_PART_SIZE_BYTES,
      minPart,
      MAX_MULTIPART_PART_SIZE_BYTES,
    );
  }

  private pressureBytes(): number {
    return parseEnvBytes(this.env.CLANKER_DRIVE_PRESSURE_BYTES, DEFAULT_PRESSURE_BYTES, 64 * 1024 * 1024);
  }

  private pruneBlobLocks(now = Date.now()): void {
    for (const [k, leases] of this.inFlightBlobs) {
      for (const [id, exp] of leases) {
        if (exp <= now) leases.delete(id);
      }
      if (leases.size === 0) this.inFlightBlobs.delete(k);
    }
    for (const [k, exp] of this.gcDeletingBlobs) {
      if (exp <= now) this.gcDeletingBlobs.delete(k);
    }
  }

  private addInFlightLease(blobKey: string, nowMs: number): string {
    this.pruneBlobLocks(nowMs);
    if (!this.inFlightBlobs.has(blobKey) && this.inFlightBlobs.size >= MAX_IN_FLIGHT_BLOBS) {
      const oldestKey = this.inFlightBlobs.keys().next().value;
      if (oldestKey !== undefined) this.inFlightBlobs.delete(oldestKey);
    }
    const leaseId = String(++this.nextLeaseSeq);
    let leases = this.inFlightBlobs.get(blobKey);
    if (!leases) {
      leases = new Map<string, number>();
      this.inFlightBlobs.set(blobKey, leases);
    }
    leases.set(leaseId, nowMs + IN_FLIGHT_BLOB_TTL_MS);
    return leaseId;
  }

  private removeInFlightLease(blobKey: string, leaseId?: string): void {
    if (!leaseId) return;
    const leases = this.inFlightBlobs.get(blobKey);
    if (!leases) return;
    leases.delete(leaseId);
    if (leases.size === 0) this.inFlightBlobs.delete(blobKey);
  }

  private hasInFlightLease(blobKey: string): boolean {
    const leases = this.inFlightBlobs.get(blobKey);
    return Boolean(leases && leases.size > 0);
  }

  /** Acquire an in-flight lease for a blob (used by version offloading); fails if GC is deleting it. */
  async acquireBlobLease(blobKey: string): Promise<{ ok: boolean; lease_id?: string }> {
    const nowMs = Date.now();
    this.pruneBlobLocks(nowMs);
    if (this.gcDeletingBlobs.has(blobKey)) {
      return { ok: false };
    }
    return { ok: true, lease_id: this.addInFlightLease(blobKey, nowMs) };
  }

  /** Release an in-flight blob lease (called on upload/offload error or completion). */
  async releaseBlobLease(blobKey: string, leaseId: string): Promise<void> {
    this.removeInFlightLease(blobKey, leaseId);
  }

  /** The largest file putFile accepts for this token: the R2-backed limit, or the inline cap without R2. */
  private putMaxBytes(cap?: number): number {
    if (this.hasR2()) return this.effectiveMaxFileBytes(cap);
    return cap !== undefined && Number.isSafeInteger(cap) && cap > 0 ? Math.min(MAX_FILE_BYTES, cap) : MAX_FILE_BYTES;
  }

  private effectiveMaxFileBytes(cap?: number): number {
    const envMax = this.maxFileBytes();
    if (cap !== undefined && Number.isSafeInteger(cap) && cap > 0) {
      return Math.min(envMax, cap);
    }
    return envMax;
  }

  private effectiveWorkerMaxFileBytes(cap?: number): number {
    const envMax = this.workerMaxFileBytes();
    if (cap !== undefined && Number.isSafeInteger(cap) && cap > 0) {
      return Math.min(envMax, cap);
    }
    return envMax;
  }

  private assertStorageQuota(
    newSize: number,
    existingLiveSize: number,
    maxStorageBytes?: number,
    excludeUploadId?: string,
    storageOffsetBytes?: number,
  ): void {
    if (maxStorageBytes === undefined || !Number.isSafeInteger(maxStorageBytes) || maxStorageBytes < 0) return;
    const delta = newSize - existingLiveSize;
    if (delta <= 0) return;
    const nowMs = Date.now();
    const liveRow = this.sql
      .exec(`SELECT COALESCE(SUM(size), 0) AS total FROM files WHERE deleted = 0`)
      .toArray()[0] as { total?: number } | undefined;
    const pendingRow = excludeUploadId
      ? (this.sql
          .exec(
            `SELECT COALESCE(SUM(size), 0) AS total FROM upload_sessions WHERE expires_at > ? AND upload_id != ?`,
            nowMs,
            excludeUploadId,
          )
          .toArray()[0] as { total?: number } | undefined)
      : (this.sql
          .exec(`SELECT COALESCE(SUM(size), 0) AS total FROM upload_sessions WHERE expires_at > ?`, nowMs)
          .toArray()[0] as { total?: number } | undefined);
    const driveTotal = Number(liveRow?.total ?? 0) + Number(pendingRow?.total ?? 0);
    const offset =
      storageOffsetBytes !== undefined && Number.isSafeInteger(storageOffsetBytes) && storageOffsetBytes > 0
        ? storageOffsetBytes
        : 0;
    const currentTotal = driveTotal + offset;
    if (currentTotal + delta > maxStorageBytes) {
      throw new DriveError(
        402,
        "quota_exceeded",
        `drive storage quota exceeded (${currentTotal + delta} > ${maxStorageBytes} bytes)`,
        {
          used_bytes: currentTotal,
          ...(offset > 0 ? { drive_used_bytes: driveTotal } : {}),
          requested_delta: delta,
          max_storage_bytes: maxStorageBytes,
        },
      );
    }
  }

  private buildPrefixRangeSql(col: string, prefixes: readonly string[]): { clause: string; params: string[] } {
    const parts: string[] = [];
    const params: string[] = [];
    for (const p of prefixes) {
      parts.push(`(${col} >= ? AND ${col} < ?)`);
      params.push(p, nextPrefixBound(p));
    }
    return { clause: `(${parts.join(" OR ")})`, params };
  }

  private isBlobReferenced(blobKey: string): boolean {
    const row = this.sql
      .exec(
        `SELECT 1 FROM files WHERE blob_key = ?
         UNION ALL
         SELECT 1 FROM file_versions WHERE blob_key = ?
         LIMIT 1`,
        blobKey,
        blobKey,
      )
      .toArray()[0];
    return Boolean(row);
  }

  private isBlobAccessibleSync(blobKey: string, pathPrefixes?: readonly string[]): boolean {
    if (pathPrefixes === undefined) return this.isBlobReferenced(blobKey);
    if (pathPrefixes.length === 0) return false;
    const fileRows = this.sql
      .exec(`SELECT path_lower FROM files WHERE blob_key = ?`, blobKey)
      .toArray() as { path_lower: string }[];
    for (const r of fileRows) {
      if (isPathAllowedByPrefixes(r.path_lower, pathPrefixes)) return true;
    }
    const verRows = this.sql
      .exec(`SELECT path FROM file_versions WHERE blob_key = ?`, blobKey)
      .toArray() as { path: string }[];
    for (const r of verRows) {
      if (isPathAllowedByPrefixes(r.path.toLowerCase(), pathPrefixes)) return true;
    }
    return false;
  }

  /** Check whether a blob key is referenced by at least one file/version accessible under pathPrefixes. */
  async isBlobAccessible(blobKey: string, pathPrefixes?: string[]): Promise<boolean> {
    const canonical = canonicalizePathPrefixes(pathPrefixes);
    return this.isBlobAccessibleSync(blobKey, canonical);
  }

  private hasActiveUploadSession(blobKey: string, nowMs: number): boolean {
    const row = this.sql
      .exec(
        `SELECT 1 FROM upload_sessions WHERE blob_key = ? AND expires_at > ? LIMIT 1`,
        blobKey,
        nowMs,
      )
      .toArray()[0];
    return Boolean(row);
  }

  private migrate(): void {
    // Cloudflare DO SQLite forbids PRAGMA user_version (SQLITE_AUTH); check meta read-only first
    // so cold-start reads do zero SQLite writes once initialized.
    const hasMeta = this.sql
      .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'`)
      .toArray()[0];
    let existingVersion = 0;
    if (hasMeta) {
      const verRow = this.sql
        .exec(`SELECT value FROM meta WHERE key = 'schema_version'`)
        .toArray()[0] as { value: string } | undefined;
      existingVersion = verRow ? Number(verRow.value) : 0;
      if (existingVersion >= SCHEMA_VERSION) {
        return;
      }
    }

    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS files (
          path         TEXT PRIMARY KEY,
          path_lower   TEXT NOT NULL,
          content      TEXT NOT NULL,
          hash         TEXT NOT NULL,
          size         INTEGER NOT NULL,
          seq          INTEGER NOT NULL,
          deleted      INTEGER NOT NULL DEFAULT 0,
          storage      TEXT NOT NULL DEFAULT 'inline',
          content_type TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8',
          blob_key     TEXT,
          updated_at   TEXT NOT NULL,
          updated_by   TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_files_path_lower_live
          ON files(path_lower) WHERE deleted = 0;

        CREATE INDEX IF NOT EXISTS idx_files_seq
          ON files(seq);

        CREATE TABLE IF NOT EXISTS file_versions (
          seq          INTEGER PRIMARY KEY,
          path         TEXT NOT NULL,
          content      TEXT NOT NULL,
          hash         TEXT NOT NULL,
          size         INTEGER NOT NULL,
          deleted      INTEGER NOT NULL,
          storage      TEXT NOT NULL DEFAULT 'inline',
          content_type TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8',
          blob_key     TEXT,
          updated_at   TEXT NOT NULL,
          updated_by   TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_file_versions_path_seq
          ON file_versions(path, seq DESC);
      `);

      // Upgrade existing v1/v2 databases in place before creating blob_key indexes.
      if (hasMeta && existingVersion > 0 && existingVersion < 3) {
        this.sql.exec(`ALTER TABLE files ADD COLUMN storage TEXT NOT NULL DEFAULT 'inline'`);
        this.sql.exec(`ALTER TABLE files ADD COLUMN content_type TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8'`);
        this.sql.exec(`ALTER TABLE files ADD COLUMN blob_key TEXT`);
        this.sql.exec(`ALTER TABLE file_versions ADD COLUMN storage TEXT NOT NULL DEFAULT 'inline'`);
        this.sql.exec(
          `ALTER TABLE file_versions ADD COLUMN content_type TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8'`,
        );
        this.sql.exec(`ALTER TABLE file_versions ADD COLUMN blob_key TEXT`);
      }

      // Fresh DB or upgrade < v6: external-content FTS5 backed by `files` (no duplicate text storage).
      if (existingVersion < 6) {
        this.sql.exec(`
          DROP TABLE IF EXISTS files_fts;
          CREATE VIRTUAL TABLE files_fts USING fts5(
            path,
            content,
            content='files',
            content_rowid='rowid',
            tokenize = 'porter unicode61'
          );
          INSERT INTO files_fts (rowid, path, content)
            SELECT rowid, path, content FROM files WHERE deleted = 0;
        `);
      }

      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS upload_sessions (
          upload_id    TEXT PRIMARY KEY,
          mode         TEXT NOT NULL,
          r2_upload_id TEXT,
          path         TEXT NOT NULL,
          hash         TEXT NOT NULL,
          blob_key     TEXT NOT NULL,
          size         INTEGER NOT NULL,
          content_type TEXT NOT NULL,
          part_size    INTEGER,
          total_parts  INTEGER,
          base_seq     INTEGER,
          force            INTEGER NOT NULL DEFAULT 0,
          actor            TEXT NOT NULL,
          owner_token_hash TEXT,
          created_at       INTEGER NOT NULL,
          expires_at       INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_files_blob_key
          ON files(blob_key) WHERE blob_key IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_file_versions_blob_key
          ON file_versions(blob_key) WHERE blob_key IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_upload_sessions_blob_key
          ON upload_sessions(blob_key);

        CREATE INDEX IF NOT EXISTS idx_upload_sessions_expires
          ON upload_sessions(expires_at);
      `);

      // Upgrade v4 databases in place to add owner_token_hash to upload_sessions.
      if (hasMeta && existingVersion === 4) {
        this.sql.exec(`ALTER TABLE upload_sessions ADD COLUMN owner_token_hash TEXT`);
      }

      this.sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('seq', '0')`);
      this.sql.exec(
        `INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`,
        String(SCHEMA_VERSION),
      );
    });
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

  /** Remove an existing live file's external-content FTS5 entry BEFORE mutating its `files` row. */
  private deleteFtsBeforeWrite(path: string): void {
    const prev = this.sql
      .exec(`SELECT rowid, path, content, deleted FROM files WHERE path = ?`, path)
      .toArray()[0] as { rowid: number; path: string; content: string; deleted: number } | undefined;
    if (prev && prev.deleted === 0) {
      this.sql.exec(
        `INSERT INTO files_fts (files_fts, rowid, path, content) VALUES ('delete', ?, ?, ?)`,
        prev.rowid,
        prev.path,
        prev.content,
      );
    }
  }

  /** Index a newly written live file row into external-content FTS5 AFTER writing `files`. */
  private insertFtsAfterWrite(path: string, content: string): void {
    const row = this.sql.exec(`SELECT rowid FROM files WHERE path = ?`, path).toArray()[0] as
      | { rowid: number }
      | undefined;
    if (row) {
      this.sql.exec(`INSERT INTO files_fts (rowid, path, content) VALUES (?, ?, ?)`, row.rowid, path, content);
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
    if (isAuthRoute(url.pathname)) {
      return handleAuthRequest(request, {
        store: this.authStore(),
        env: this.env,
        closeSockets: (hashes) => this.closeSocketsFor(hashes),
      });
    }
    if (url.pathname === "/v1/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const label = request.headers.get("X-CD-Label") ?? "";
      const scope = request.headers.get("X-CD-Scope") as "ro" | "rw" | null;
      const tokenHash = request.headers.get("X-CD-Token-Hash") ?? "";
      const userId = request.headers.get("X-CD-User-Id")?.trim() || undefined;
      if (!label || (scope !== "ro" && scope !== "rw") || !tokenHash) {
        return new Response("Unauthorized", { status: 401 });
      }
      const authModeHeader = request.headers.get("X-CD-Auth-Mode");
      const authMode: "env" | "custom" = authModeHeader === "custom" ? "custom" : "env";
      const expiresAtRaw = request.headers.get("X-CD-Expires-At");
      let expiresAtMs: number | undefined;
      if (expiresAtRaw) {
        const parsed = Number(expiresAtRaw);
        if (Number.isFinite(parsed) && parsed > 0) {
          expiresAtMs = parsed;
        }
      }
      if (authMode === "custom") {
        // Bound hibernated WS lifetime in custom-auth mode so any missed push-revocation
        // RPC is capped at 1 hour before the client transparently re-authenticates.
        const maxCustomWsExpiry = Date.now() + 60 * 60 * 1000;
        expiresAtMs = expiresAtMs !== undefined ? Math.min(expiresAtMs, maxCustomWsExpiry) : maxCustomWsExpiry;
      }
      const prefixesRaw = request.headers.get("X-CD-Path-Prefixes");
      let pathPrefixes: string[] | undefined;
      if (prefixesRaw) {
        try {
          const parsed = JSON.parse(prefixesRaw);
          if (Array.isArray(parsed)) {
            pathPrefixes = canonicalizePathPrefixes(parsed);
          }
        } catch {
          return new Response("Invalid path prefixes", { status: 400 });
        }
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
        ...(userId ? { userId } : {}),
        clientId: crypto.randomUUID(),
        authMode,
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        ...(pathPrefixes !== undefined ? { pathPrefixes } : {}),
      };
      server.serializeAttachment(attachment);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("Not found", { status: 404 });
  }

  override async webSocketMessage(ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) {
      try {
        ws.close(4001, "token_revoked");
      } catch {
        // ignore
      }
      return;
    }
    if ((att.authMode ?? "env") === "env") {
      const valid = await validTokenHashes(this.env.CLANKER_DRIVE_TOKENS);
      if (!this.isLiveEnvModeHash(att.tokenHash, valid)) {
        try {
          ws.close(4001, "token_revoked");
        } catch {
          // ignore
        }
        return;
      }
    }
    if (att.expiresAtMs !== undefined && Date.now() >= att.expiresAtMs) {
      try {
        ws.close(4001, "token_expired");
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

  /** Immediately close all hibernated WebSockets authenticated with tokenHash (no persistent blacklist). */
  async revokeToken(tokenHash: string): Promise<{ closed: number }> {
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att && att.tokenHash === tokenHash) {
        try {
          ws.close(4001, "token_revoked");
        } catch {
          // ignore
        }
        closed++;
      }
    }
    return { closed };
  }

  /** Immediately close all hibernated WebSockets matching any hash in tokenHashes (no persistent blacklist). */
  async revokeTokens(tokenHashes: string[]): Promise<{ closed: number }> {
    if (tokenHashes.length === 0) return { closed: 0 };
    const set = new Set(tokenHashes);
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att && set.has(att.tokenHash)) {
        try {
          ws.close(4001, "token_revoked");
        } catch {
          // ignore
        }
        closed++;
      }
    }
    return { closed };
  }

  /** Immediately close all hibernated WebSockets belonging to userId (no persistent blacklist). */
  async revokeUser(userId: string): Promise<{ closed: number }> {
    if (!userId) return { closed: 0 };
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att && att.userId === userId) {
        try {
          ws.close(4001, "token_revoked");
        } catch {
          // ignore
        }
        closed++;
      }
    }
    return { closed };
  }

  /** Return total live (non-deleted) file bytes stored in this drive. */
  async liveBytes(): Promise<number> {
    const row = this.sql
      .exec(`SELECT COALESCE(SUM(size), 0) AS total FROM files WHERE deleted = 0`)
      .toArray()[0] as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }

  /** Immediately close all hibernated WebSockets on this drive. */
  async revokeAllTokens(): Promise<{ closed: number }> {
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4001, "token_revoked");
      } catch {
        // ignore
      }
      closed++;
    }
    return { closed };
  }

  /** Close all WebSockets and permanently delete all DO SQLite storage for this drive. */
  async purgeDrive(): Promise<void> {
    await this.revokeAllTokens();
    this.inFlightBlobs.clear();
    this.gcDeletingBlobs.clear();
    await this.ctx.storage.deleteAll();
    this.authStoreCache = null; // its tables are gone; recreated lazily on the next sign-in
    this.migrate();
  }

  private async broadcastChanges(events: ChangeNotify[]): Promise<void> {
    if (events.length === 0) return;
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;

    let envValid: Set<string> | null = null;
    const nowMs = Date.now();
    const prepared = events.map((e) => ({ pathLower: e.path.toLowerCase(), payload: JSON.stringify(e) }));

    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att) {
        try {
          ws.close(4001, "token_revoked");
        } catch {
          // ignore
        }
        continue;
      }
      if ((att.authMode ?? "env") === "env") {
        if (envValid === null) {
          envValid = await validTokenHashes(this.env.CLANKER_DRIVE_TOKENS);
        }
        if (!this.isLiveEnvModeHash(att.tokenHash, envValid)) {
          try {
            ws.close(4001, "token_revoked");
          } catch {
            // ignore
          }
          continue;
        }
      }
      if (att.expiresAtMs !== undefined && nowMs >= att.expiresAtMs) {
        try {
          ws.close(4001, "token_expired");
        } catch {
          // ignore
        }
        continue;
      }
      for (const item of prepared) {
        if (!isPathAllowedByPrefixes(item.pathLower, att.pathPrefixes)) continue;
        try {
          ws.send(item.payload);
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
    pathPrefixes?: string[];
  }): Promise<DoResult<{ changes: FileRecord[]; latest_seq: number; has_more: boolean }>> {
    return this.runResult(() => {
      const since = Math.max(0, Math.floor(opts.since ?? 0));
      const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 100)));
      const maxBytes = Math.min(16 * 1024 * 1024, Math.max(1024, Math.floor(opts.maxBytes ?? 4 * 1024 * 1024)));
      const pathPrefixes = canonicalizePathPrefixes(opts.pathPrefixes);
      if (pathPrefixes !== undefined && pathPrefixes.length === 0) {
        return { changes: [], latest_seq: this.currentSeq(), has_more: false };
      }

      const rangeFilter = pathPrefixes ? this.buildPrefixRangeSql("path_lower", pathPrefixes) : null;
      const cursor = rangeFilter
        ? this.sql.exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
             FROM files
             WHERE seq > ? AND ${rangeFilter.clause}
             ORDER BY seq ASC
             LIMIT ?`,
            since,
            ...rangeFilter.params,
            limit + 1,
          )
        : this.sql.exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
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
        const estBytes = (row.storage === "r2" ? 0 : row.size) + row.path.length + 220;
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

  /**
   * Each path's latest change, newest first, for an activity feed. Pages with `before` (exclusive seq).
   * Metadata only: no file content.
   */
  async recentChanges(opts: {
    before?: number;
    limit?: number;
    pathPrefixes?: string[];
  }): Promise<DoResult<{ entries: ActivityEntry[]; next: number | null }>> {
    return this.runResult(() => {
      const before = opts.before !== undefined && opts.before > 0 ? Math.floor(opts.before) : Number.MAX_SAFE_INTEGER;
      const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
      const pathPrefixes = canonicalizePathPrefixes(opts.pathPrefixes);
      if (pathPrefixes !== undefined && pathPrefixes.length === 0) return { entries: [], next: null };
      const rangeFilter = pathPrefixes ? this.buildPrefixRangeSql("path_lower", pathPrefixes) : null;
      const rows = this.sql
        .exec(
          `SELECT path, seq, deleted, size, updated_at, updated_by
           FROM files
           WHERE seq < ?${rangeFilter ? ` AND ${rangeFilter.clause}` : ""}
           ORDER BY seq DESC
           LIMIT ?`,
          before,
          ...(rangeFilter ? rangeFilter.params : []),
          limit + 1,
        )
        .toArray() as unknown as Array<{ path: string; seq: number; deleted: number; size: number; updated_at: string; updated_by: string }>;
      const entries: ActivityEntry[] = rows.slice(0, limit).map((r) => ({
        seq: r.seq,
        path: r.path,
        deleted: Boolean(r.deleted),
        size: r.size,
        updated_at: r.updated_at,
        updated_by: r.updated_by,
      }));
      return { entries, next: rows.length > limit ? entries[entries.length - 1].seq : null };
    });
  }

  async listFiles(opts: {
    prefix?: string;
    pathPrefixes?: string[];
  }): Promise<DoResult<{ count: number; latest_seq: number; files: FileMeta[] }>> {
    return this.runResult(() => {
      const prefix = normalizePrefix(opts.prefix);
      const prefixLen = Array.from(prefix).length;
      const pathPrefixes = canonicalizePathPrefixes(opts.pathPrefixes);
      if (pathPrefixes !== undefined && pathPrefixes.length === 0) {
        return { count: 0, latest_seq: this.currentSeq(), files: [] };
      }

      const clauses = ["deleted = 0"];
      const params: unknown[] = [];
      if (prefix) {
        clauses.push("substr(path, 1, ?) = ?");
        params.push(prefixLen, prefix);
      }
      if (pathPrefixes) {
        const rangeFilter = this.buildPrefixRangeSql("path_lower", pathPrefixes);
        clauses.push(rangeFilter.clause);
        params.push(...rangeFilter.params);
      }

      const rows = this.sql
        .exec(
          `SELECT path, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
           FROM files
           WHERE ${clauses.join(" AND ")}
           ORDER BY path ASC`,
          ...params,
        )
        .toArray() as unknown as Omit<RawFileRow, "content" | "path_lower">[];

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
          `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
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
    pathPrefixes?: string[];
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
      const pathPrefixes = canonicalizePathPrefixes(opts.pathPrefixes);
      if (pathPrefixes !== undefined && pathPrefixes.length === 0) {
        return { query: q, mode: "fts" as const, hits: [] };
      }

      const ftsQuery = buildFtsQuery(q);
      if (ftsQuery) {
        try {
          const ftsClauses = ["files_fts MATCH ?", "f.deleted = 0"];
          const ftsParams: unknown[] = [ftsQuery];
          if (prefix) {
            ftsClauses.push("substr(f.path, 1, ?) = ?");
            ftsParams.push(prefixLen, prefix);
          }
          if (pathPrefixes) {
            const rangeFilter = this.buildPrefixRangeSql("f.path_lower", pathPrefixes);
            ftsClauses.push(rangeFilter.clause);
            ftsParams.push(...rangeFilter.params);
          }
          ftsParams.push(limit);

          const rows = this.sql
            .exec(
              `SELECT f.path, f.seq, f.size, f.storage, f.content_type, f.updated_at,
                      snippet(files_fts, 1, '[', ']', '…', 24) AS snippet
               FROM files_fts
               JOIN files f ON f.rowid = files_fts.rowid
               WHERE ${ftsClauses.join(" AND ")}
               ORDER BY bm25(files_fts, 3.0, 1.0)
               LIMIT ?`,
              ...ftsParams,
            )
            .toArray() as unknown as SearchHit[];
          if (rows.length > 0) {
            return {
              query: q,
              mode: "fts" as const,
              hits: rows.map((r) => ({
                path: r.path,
                seq: r.seq,
                size: r.size,
                storage: normStorage(r.storage),
                content_type: r.content_type || DEFAULT_TEXT_CONTENT_TYPE,
                updated_at: r.updated_at,
                snippet: r.snippet ?? "",
              })),
            };
          }
        } catch {
          // Fall through to substring search if FTS5 rejects the query.
        }
      }

      const lowerQ = q.toLowerCase();
      const likeClauses = ["deleted = 0"];
      const likeParams: unknown[] = [lowerQ, lowerQ, lowerQ];
      if (prefix) {
        likeClauses.push("substr(path, 1, ?) = ?");
        likeParams.push(prefixLen, prefix);
      }
      if (pathPrefixes) {
        const rangeFilter = this.buildPrefixRangeSql("path_lower", pathPrefixes);
        likeClauses.push(rangeFilter.clause);
        likeParams.push(...rangeFilter.params);
      }
      likeClauses.push("(instr(lower(path), ?) > 0 OR instr(lower(content), ?) > 0)");
      likeParams.push(lowerQ, lowerQ, limit);

      const likeCursor = this.sql.exec(
        `SELECT path, seq, size, storage, content_type, updated_at,
                instr(lower(content), ?) AS match_pos,
                length(content) AS content_len,
                substr(content, CASE WHEN instr(lower(content), ?) > 60 THEN instr(lower(content), ?) - 60 ELSE 1 END, 220) AS snippet_raw
         FROM files
         WHERE ${likeClauses.join(" AND ")}
         ORDER BY updated_at DESC
         LIMIT ?`,
        ...likeParams,
      );

      const hits: SearchHit[] = [];
      for (const raw of likeCursor) {
        const r = raw as unknown as {
          path: string;
          seq: number;
          size: number;
          storage: string;
          content_type: string;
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
        hits.push({
          path: r.path,
          seq: r.seq,
          size: r.size,
          storage: normStorage(r.storage),
          content_type: r.content_type || DEFAULT_TEXT_CONTENT_TYPE,
          updated_at: r.updated_at,
          snippet,
        });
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
            `SELECT path, '' AS path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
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
          `SELECT seq, hash, size, deleted, storage, content_type, blob_key, updated_at, updated_by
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
        storage: string;
        content_type: string;
        blob_key: string | null;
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
          storage: normStorage(r.storage),
          content_type: r.content_type || DEFAULT_TEXT_CONTENT_TYPE,
          ...(r.blob_key ? { blob_key: r.blob_key } : {}),
          updated_at: r.updated_at,
          updated_by: r.updated_by,
        })),
      };
    });
  }

  /**
   * One page of every retained version, in ascending seq order, for `GET /v1/export/versions`.
   * Includes delete tombstones and, for inline (text) versions, their content so an exporter needs no
   * extra request per small file; R2-backed bytes are fetched by hash via `/v1/blob/<sha>`.
   *
   * Pages are bounded three ways so a page stays within Worker CPU/memory limits on any drive: `limit`
   * versions, `maxBytes` of inline content (at least one version is always returned), and at most
   * EXPORT_SCAN_ROWS rows examined, which matters for a path-scoped token on a drive where most
   * versions are out of scope. `next_after` is the cursor for the next page: every version with
   * seq <= next_after has been considered.
   */
  async exportVersions(opts: {
    after?: number;
    limit?: number;
    maxBytes?: number;
    pathPrefixes?: string[];
  }): Promise<DoResult<{ versions: ExportVersion[]; next_after: number; has_more: boolean; latest_seq: number }>> {
    return this.runResult(() => {
      const after = Math.max(0, Math.floor(opts.after ?? 0));
      const limit = Math.min(1000, Math.max(1, Math.floor(opts.limit ?? 500)));
      const maxBytes = Math.min(16 * 1024 * 1024, Math.max(1024, Math.floor(opts.maxBytes ?? 4 * 1024 * 1024)));
      const pathPrefixes = canonicalizePathPrefixes(opts.pathPrefixes);
      const latestSeq = this.currentSeq();
      if (pathPrefixes !== undefined && pathPrefixes.length === 0) {
        return { versions: [], next_after: latestSeq, has_more: false, latest_seq: latestSeq };
      }

      // Metadata only; inline content is read per selected row below so out-of-scope or
      // over-budget rows never pull their content into memory.
      const cursor = this.sql.exec(
        `SELECT seq, path, hash, size, deleted, storage, content_type, updated_at, updated_by
         FROM file_versions
         WHERE seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
        after,
        EXPORT_SCAN_ROWS + 1,
      );

      const versions: ExportVersion[] = [];
      let totalBytes = 0;
      let nextAfter = after;
      let scanned = 0;
      let hasMore = false;
      for (const raw of cursor) {
        const r = raw as unknown as {
          seq: number;
          path: string;
          hash: string;
          size: number;
          deleted: number;
          storage: string;
          content_type: string;
          updated_at: string;
          updated_by: string;
        };
        if (scanned >= EXPORT_SCAN_ROWS) {
          hasMore = true;
          break;
        }
        if (pathPrefixes !== undefined && !isPathAllowedByPrefixes(r.path.toLowerCase(), pathPrefixes)) {
          scanned++;
          nextAfter = r.seq;
          continue;
        }
        if (versions.length >= limit) {
          hasMore = true;
          break;
        }
        const deleted = r.deleted !== 0;
        const storage = deleted ? "inline" : normStorage(r.storage);
        const v: ExportVersion = {
          seq: r.seq,
          path: r.path,
          deleted,
          hash: deleted ? "" : r.hash,
          size: deleted ? 0 : r.size,
          content_type: r.content_type || DEFAULT_TEXT_CONTENT_TYPE,
          storage,
          updated_at: r.updated_at,
          updated_by: r.updated_by,
        };
        if (!deleted && storage === "inline") {
          const c = this.sql.exec(`SELECT content FROM file_versions WHERE seq = ?`, r.seq).toArray()[0] as
            | { content: string }
            | undefined;
          v.content = c?.content ?? "";
        }
        // Count the version as it will be sent: JSON escaping can make text several times larger.
        const encodedBytes = utf8ByteLength(JSON.stringify(v));
        if (versions.length > 0 && totalBytes + encodedBytes > maxBytes) {
          hasMore = true;
          break;
        }
        scanned++;
        nextAfter = r.seq;
        versions.push(v);
        totalBytes += encodedBytes;
      }
      if (!hasMore) nextAfter = Math.max(nextAfter, latestSeq);
      return { versions, next_after: nextAfter, has_more: hasMore, latest_seq: latestSeq };
    });
  }

  /**
   * Run a read-only drive_sh command line over this drive's live files. Executes inside the DO so
   * grep/cat read SQLite rows directly; R2-backed text (<= 2 MiB) is fetched on demand.
   */
  async shell(opts: { command: string; pathPrefixes?: string[]; maxFileBytes?: number }): Promise<DoResult<ShellResult>> {
    if (typeof opts.command !== "string" || !opts.command.trim()) {
      return { ok: false, status: 400, code: "invalid_command", message: "command must be a non-empty string" };
    }
    const pathPrefixes = canonicalizePathPrefixes(opts.pathPrefixes);
    const inScope = (path: string) => pathPrefixes === undefined || isPathAllowedByPrefixes(path.toLowerCase(), pathPrefixes);
    const fs: ShellFs = {
      files: async () => {
        const res = await this.listFiles({ pathPrefixes: opts.pathPrefixes });
        if (!res.ok) return [];
        return res.data.files.map(
          (f): ShellFile => ({
            path: f.path,
            size: f.size,
            seq: f.seq,
            updated_at: f.updated_at,
            updated_by: f.updated_by,
            content_type: f.content_type,
            storage: f.storage,
            hash: f.hash,
          }),
        );
      },
      readText: async (file) => {
        if (!inScope(file.path)) return null;
        const row = this.sql
          .exec(`SELECT content, storage, blob_key, size, content_type FROM files WHERE path = ? AND deleted = 0`, file.path)
          .toArray()[0] as { content: string; storage: string; blob_key: string | null; size: number; content_type: string } | undefined;
        if (!row) return null;
        if (normStorage(row.storage) === "inline") return row.content;
        const bucket = this.env.DRIVE_BUCKET;
        if (!bucket || !row.blob_key || row.size > SHELL_MAX_R2_TEXT_BYTES || !isTextLikeContentType(row.content_type)) {
          return null;
        }
        const obj = await bucket.get(row.blob_key);
        if (!obj) return null;
        try {
          return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await obj.arrayBuffer());
        } catch {
          return null;
        }
      },
      search: async (query, prefix, limit) => {
        const res = await this.search({ q: query, prefix, limit, pathPrefixes: opts.pathPrefixes });
        return res.ok ? res.data.hits.map((h) => ({ path: h.path, seq: h.seq, snippet: h.snippet })) : res.message;
      },
      history: async (path) => {
        let normalized: string;
        try {
          normalized = normalizePath(path).path;
        } catch (err) {
          return err instanceof Error ? err.message : "invalid path";
        }
        if (!inScope(normalized)) return `'${normalized}' is outside token path scope`;
        const res = await this.history({ path: normalized });
        if (!res.ok) return res.message;
        return (res.data.versions ?? []).map((v) => ({
          seq: v.seq,
          size: v.size,
          deleted: v.deleted,
          updated_at: v.updated_at,
          updated_by: v.updated_by,
        }));
      },
      info: async () => {
        const res = await this.health({ maxFileBytes: opts.maxFileBytes });
        return res.ok ? res.data : { error: res.message };
      },
    };
    return { ok: true, data: await runShell(opts.command, fs) };
  }

  async health(opts?: { maxFileBytes?: number }): Promise<
    DoResult<{
      live_files: number;
      inline_files: number;
      r2_files: number;
      tombstones: number;
      latest_seq: number;
      total_bytes: number;
      versions_count: number;
      versions_bytes: number;
      connected_clients: number;
      blob_storage: boolean;
      direct_upload: boolean;
      inline_max_bytes: number;
      worker_max_file_bytes: number;
      direct_upload_threshold_bytes: number;
      multipart_threshold_bytes: number;
      multipart_part_size_bytes: number;
      max_file_bytes: number;
      db_size_bytes: number;
    }>
  > {
    return this.runResult(() => {
      const fileStats = this.sql
        .exec(
          `SELECT
             COALESCE(SUM(CASE WHEN deleted = 0 THEN 1 ELSE 0 END), 0) AS live_files,
             COALESCE(SUM(CASE WHEN deleted = 0 AND storage != 'r2' THEN 1 ELSE 0 END), 0) AS inline_files,
             COALESCE(SUM(CASE WHEN deleted = 0 AND storage = 'r2' THEN 1 ELSE 0 END), 0) AS r2_files,
             COALESCE(SUM(CASE WHEN deleted = 1 THEN 1 ELSE 0 END), 0) AS tombstones,
             COALESCE(SUM(CASE WHEN deleted = 0 THEN size ELSE 0 END), 0) AS total_bytes
           FROM files`,
        )
        .toArray()[0] as {
        live_files: number;
        inline_files: number;
        r2_files: number;
        tombstones: number;
        total_bytes: number;
      };

      const versionStats = this.sql
        .exec(
          `SELECT COUNT(*) AS versions_count, COALESCE(SUM(size), 0) AS versions_bytes FROM file_versions`,
        )
        .toArray()[0] as { versions_count: number; versions_bytes: number };

      return {
        live_files: fileStats.live_files,
        inline_files: fileStats.inline_files,
        r2_files: fileStats.r2_files,
        tombstones: fileStats.tombstones,
        latest_seq: this.currentSeq(),
        total_bytes: fileStats.total_bytes,
        versions_count: versionStats.versions_count,
        versions_bytes: versionStats.versions_bytes,
        connected_clients: this.ctx.getWebSockets().length,
        blob_storage: this.hasR2(),
        direct_upload: this.hasDirectR2(),
        inline_max_bytes: this.inlineMaxBytes(),
        worker_max_file_bytes: this.effectiveWorkerMaxFileBytes(opts?.maxFileBytes),
        direct_upload_threshold_bytes: this.directUploadThresholdBytes(),
        multipart_threshold_bytes: this.multipartThresholdBytes(),
        multipart_part_size_bytes: this.multipartPartSizeBytes(),
        max_file_bytes: this.effectiveMaxFileBytes(opts?.maxFileBytes),
        db_size_bytes: this.sql.databaseSize,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Write RPC methods
  // -------------------------------------------------------------------------

  async putFile(opts: {
    path: string;
    content: string;
    contentType?: string;
    baseSeq?: number;
    force?: boolean;
    actor: string;
    maxFileBytes?: number;
    maxStorageBytes?: number;
    storageOffsetBytes?: number;
  }): Promise<DoResult<FileRecord & { unchanged?: boolean }>> {
    let normalized: { path: string; pathLower: string };
    let validated: { content: string; size: number };
    const maxAllowed = this.putMaxBytes(opts.maxFileBytes);
    try {
      normalized = normalizePath(opts.path);
      validated = validateContent(opts.content, maxAllowed);
    } catch (err) {
      if (err instanceof DriveError) {
        return { ok: false, status: err.status, code: err.code, message: err.message, details: err.details };
      }
      throw err;
    }

    const contentType = sanitizeContentType(opts.contentType, DEFAULT_TEXT_CONTENT_TYPE);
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
            `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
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
            `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
             FROM files
             WHERE path = ?`,
            path,
          )
          .toArray()[0] as unknown as RawFileRow | undefined;

        const checkSeq = !opts.force && opts.baseSeq !== undefined;
        if (checkSeq) {
          const baseSeq = opts.baseSeq!;
          if (baseSeq === 0) {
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
          return { ...toFileRecord(existing), unchanged: true };
        }

        this.assertStorageQuota(
          size,
          existing && existing.deleted === 0 ? existing.size : 0,
          opts.maxStorageBytes,
          undefined,
          opts.storageOffsetBytes,
        );

        // Spill to R2 if R2 is bound and content exceeds inline cap or DO is under storage pressure.
        if (this.hasR2() && (size > this.inlineMaxBytes() || this.sql.databaseSize >= this.pressureBytes())) {
          throw new DriveError(0, "spill_to_r2", "content should be stored in R2", {
            path,
            hash,
            size,
            content,
            content_type: contentType,
            base_seq: opts.baseSeq,
            force: opts.force === true,
          });
        }

        const seq = this.nextSeq();
        this.deleteFtsBeforeWrite(path);
        this.sql.exec(
          `INSERT OR REPLACE INTO files (path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, 0, 'inline', ?, NULL, ?, ?)`,
          path,
          pathLower,
          content,
          hash,
          size,
          seq,
          contentType,
          now,
          opts.actor,
        );
        this.sql.exec(
          `INSERT INTO file_versions (seq, path, content, hash, size, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, 0, 'inline', ?, NULL, ?, ?)`,
          seq,
          path,
          content,
          hash,
          size,
          contentType,
          now,
          opts.actor,
        );
        this.insertFtsAfterWrite(path, content);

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
          storage: "inline" as const,
          content_type: contentType,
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

  /** Pre-check collisions, base_seq, and R2 dedup eligibility before streaming bytes to R2. */
  async preflightBlobPut(opts: {
    path: string;
    hash: string;
    size: number;
    baseSeq?: number;
    force?: boolean;
    registerInFlight?: boolean;
    blobPrefix?: string;
    pathPrefixes?: string[];
    maxFileBytes?: number;
    maxStorageBytes?: number;
    storageOffsetBytes?: number;
  }): Promise<
    DoResult<
      | { status: "unchanged"; file: FileRecord }
      | {
          status: "proceed";
          path: string;
          blob_key: string;
          blob_referenced: boolean;
          blob_exists_in_drive: boolean;
          lease_id?: string;
        }
    >
  > {
    return this.runResult(() => {
      const { path, pathLower } = normalizePath(opts.path);
      if (!isValidSha256Hex(opts.hash)) {
        throw new DriveError(400, "invalid_hash", "hash must be a 64-character hex SHA-256");
      }
      const hash = opts.hash.toLowerCase();
      const maxAllowed = this.effectiveMaxFileBytes(opts.maxFileBytes);
      if (!Number.isSafeInteger(opts.size) || opts.size < 0 || opts.size > maxAllowed) {
        throw new DriveError(413, "file_too_large", `file exceeds ${maxAllowed} bytes`, {
          size: opts.size,
          max_bytes: maxAllowed,
        });
      }
      const prefix = normalizeBlobPrefix(opts.blobPrefix);
      const blobKey = `${prefix}${hash}`;
      const canonicalPrefixes = canonicalizePathPrefixes(opts.pathPrefixes);
      const nowMs = Date.now();
      this.pruneBlobLocks(nowMs);
      if (this.gcDeletingBlobs.has(blobKey)) {
        throw new DriveError(503, "retry_later", "blob is currently undergoing garbage collection; retry shortly");
      }

      const liveLower = this.sql
        .exec(
          `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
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

      this.assertNoPrefixCollision(pathLower);

      const existing = this.sql
        .exec(
          `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
           FROM files
           WHERE path = ?`,
          path,
        )
        .toArray()[0] as unknown as RawFileRow | undefined;

      const checkSeq = !opts.force && opts.baseSeq !== undefined;
      if (checkSeq) {
        const baseSeq = opts.baseSeq!;
        if (baseSeq === 0) {
          if (existing && existing.deleted === 0) {
            if (existing.hash === hash) {
              return { status: "unchanged" as const, file: toFileRecord(existing) };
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
              return { status: "unchanged" as const, file: toFileRecord(existing) };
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
        return { status: "unchanged" as const, file: toFileRecord(existing) };
      }

      this.assertStorageQuota(
        opts.size,
        existing && existing.deleted === 0 ? existing.size : 0,
        opts.maxStorageBytes,
        undefined,
        opts.storageOffsetBytes,
      );

      const leaseId = opts.registerInFlight === false ? undefined : this.addInFlightLease(blobKey, nowMs);
      return {
        status: "proceed" as const,
        path,
        blob_key: blobKey,
        blob_referenced: this.isBlobAccessibleSync(blobKey, canonicalPrefixes),
        blob_exists_in_drive: this.isBlobReferenced(blobKey),
        ...(leaseId ? { lease_id: leaseId } : {}),
      };
    });
  }

  /** Atomically commit an R2-backed file after the blob has been verified in R2. */
  async commitBlobFile(opts: {
    path: string;
    hash: string;
    size: number;
    contentType?: string;
    blobKey: string;
    blobPrefix?: string;
    pathPrefixes?: string[];
    maxFileBytes?: number;
    maxStorageBytes?: number;
    storageOffsetBytes?: number;
    baseSeq?: number;
    force?: boolean;
    dedupSkippedPut?: boolean;
    leaseId?: string;
    deleteUploadId?: string;
    actor: string;
  }): Promise<DoResult<FileRecord & { unchanged?: boolean }>> {
    const now = new Date().toISOString();
    let notify: ChangeNotify | null = null;
    const hash = opts.hash.toLowerCase();
    const blobKey = opts.blobKey;

    const res = this.runResult(() =>
      this.ctx.storage.transactionSync(() => {
        const { path, pathLower } = normalizePath(opts.path);
        const prefix = normalizeBlobPrefix(opts.blobPrefix);
        if (!isValidSha256Hex(hash) || blobKey !== `${prefix}${hash}`) {
          throw new DriveError(400, "invalid_hash", "invalid blob hash or key");
        }
        const maxAllowed = this.effectiveMaxFileBytes(opts.maxFileBytes);
        if (!Number.isSafeInteger(opts.size) || opts.size < 0 || opts.size > maxAllowed) {
          throw new DriveError(413, "file_too_large", `file exceeds ${maxAllowed} bytes`);
        }
        const canonicalPrefixes = canonicalizePathPrefixes(opts.pathPrefixes);
        const contentType = sanitizeContentType(opts.contentType, DEFAULT_BINARY_CONTENT_TYPE);

        const liveLower = this.sql
          .exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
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

        this.assertNoPrefixCollision(pathLower);

        const existing = this.sql
          .exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
             FROM files
             WHERE path = ?`,
            path,
          )
          .toArray()[0] as unknown as RawFileRow | undefined;

        const checkSeq = !opts.force && opts.baseSeq !== undefined;
        if (checkSeq) {
          const baseSeq = opts.baseSeq!;
          if (baseSeq === 0) {
            if (existing && existing.deleted === 0) {
              if (existing.hash === hash) {
                if (opts.deleteUploadId) {
                  this.sql.exec(`DELETE FROM upload_sessions WHERE upload_id = ?`, opts.deleteUploadId);
                }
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
                if (opts.deleteUploadId) {
                  this.sql.exec(`DELETE FROM upload_sessions WHERE upload_id = ?`, opts.deleteUploadId);
                }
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
          if (opts.deleteUploadId) {
            this.sql.exec(`DELETE FROM upload_sessions WHERE upload_id = ?`, opts.deleteUploadId);
          }
          return { ...toFileRecord(existing), unchanged: true };
        }

        this.pruneBlobLocks();
        if (this.gcDeletingBlobs.has(blobKey)) {
          throw new DriveError(503, "retry_later", "blob is currently undergoing garbage collection; retry shortly");
        }

        // If the Worker skipped R2.put via dedup, re-verify the blob is still accessible inside the txn.
        if (opts.dedupSkippedPut && !this.isBlobAccessibleSync(blobKey, canonicalPrefixes)) {
          throw new DriveError(404, "blob_missing", "blob is no longer referenced; upload required");
        }

        this.assertStorageQuota(
          opts.size,
          existing && existing.deleted === 0 ? existing.size : 0,
          opts.maxStorageBytes,
          opts.deleteUploadId,
          opts.storageOffsetBytes,
        );

        const seq = this.nextSeq();
        this.deleteFtsBeforeWrite(path);
        this.sql.exec(
          `INSERT OR REPLACE INTO files (path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, '', ?, ?, ?, 0, 'r2', ?, ?, ?, ?)`,
          path,
          pathLower,
          hash,
          opts.size,
          seq,
          contentType,
          blobKey,
          now,
          opts.actor,
        );
        this.sql.exec(
          `INSERT INTO file_versions (seq, path, content, hash, size, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, '', ?, ?, 0, 'r2', ?, ?, ?, ?)`,
          seq,
          path,
          hash,
          opts.size,
          contentType,
          blobKey,
          now,
          opts.actor,
        );
        this.insertFtsAfterWrite(path, "");
        if (opts.deleteUploadId) {
          this.sql.exec(`DELETE FROM upload_sessions WHERE upload_id = ?`, opts.deleteUploadId);
        }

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
          content: "",
          hash,
          size: opts.size,
          seq,
          deleted: false,
          storage: "r2" as const,
          content_type: contentType,
          blob_key: blobKey,
          updated_at: now,
          updated_by: opts.actor,
        };
      }),
    );

    this.removeInFlightLease(blobKey, opts.leaseId);
    if (res.ok && notify) {
      await this.broadcastChanges([notify]);
    }
    return res;
  }

  async patchFile(opts: {
    path: string;
    /** Single edit (legacy form); ignored when `edits` is given. */
    oldStr?: string;
    newStr?: string;
    /** Edits applied in order, all-or-nothing. */
    edits?: PatchEdit[];
    baseSeq?: number;
    actor: string;
    maxFileBytes?: number;
    maxStorageBytes?: number;
    storageOffsetBytes?: number;
  }): Promise<DoResult<FileRecord & { unchanged?: boolean }>> {
    let normalized: { path: string; pathLower: string };
    let edits: PatchEdit[];
    try {
      normalized = normalizePath(opts.path);
      edits = opts.edits !== undefined ? opts.edits : [{ oldStr: opts.oldStr as string, newStr: opts.newStr as string }];
      if (!Array.isArray(edits) || edits.length === 0) {
        throw new DriveError(400, "invalid_patch", "edits must be a non-empty array");
      }
      if (edits.length > MAX_PATCH_EDITS) {
        throw new DriveError(400, "invalid_patch", `at most ${MAX_PATCH_EDITS} edits per patch`);
      }
      edits.forEach((e, i) => {
        const where = edits.length > 1 ? ` (edit ${i + 1})` : "";
        if (typeof e?.oldStr !== "string" || e.oldStr.length === 0) {
          throw new DriveError(400, "invalid_patch", `old_str must be a non-empty string${where}`);
        }
        if (typeof e.newStr !== "string") {
          throw new DriveError(400, "invalid_patch", `new_str must be a string${where}`);
        }
        if (e.replaceAll !== undefined && typeof e.replaceAll !== "boolean") {
          throw new DriveError(400, "invalid_patch", `replace_all must be a boolean${where}`);
        }
      });
    } catch (err) {
      if (err instanceof DriveError) {
        return { ok: false, status: err.status, code: err.code, message: err.message, details: err.details };
      }
      throw err;
    }

    const existing = this.sql
      .exec(
        `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
         FROM files
         WHERE path = ? AND deleted = 0`,
        normalized.path,
      )
      .toArray()[0] as unknown as RawFileRow | undefined;

    if (!existing) {
      return { ok: false, status: 404, code: "not_found", message: `file '${normalized.path}' not found` };
    }
    if (existing.storage === "r2") {
      return {
        ok: false,
        status: 400,
        code: "not_patchable",
        message: "patch is only supported for inline UTF-8 text files; use write or sync for binary or large files",
      };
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

    // Patching works on inline text in memory, so cap the result at the inline-era 2 MiB limit (or the token's lower
    // limit) and check before each string is built: replace_all across many edits can otherwise grow it exponentially.
    // UTF-16 length never exceeds UTF-8 byte length, so a length over the cap is always over in bytes too.
    const maxAllowed = Math.min(MAX_FILE_BYTES, this.putMaxBytes(opts.maxFileBytes));
    const tooLarge = (chars: number, i: number): DoResult<never> => ({
      ok: false,
      status: 413,
      code: "file_too_large",
      message: `edit ${i + 1} would make the file exceed ${maxAllowed} bytes, the most an edit can produce; no edits were applied (use write for larger files)`,
      details: { edit: i + 1, max_bytes: maxAllowed, size: chars },
    });
    let nextContent = existing.content;
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i]!;
      const where = edits.length > 1 ? ` (edit ${i + 1} of ${edits.length}; no edits were applied)` : "";
      const firstIdx = nextContent.indexOf(e.oldStr);
      if (firstIdx === -1) {
        return { ok: false, status: 400, code: "no_match", message: `old_str not found in file${where}`, details: { edit: i + 1 } };
      }
      if (e.replaceAll) {
        // Count occurrences without materializing them, stopping as soon as the result is known to be too large.
        const growth = e.newStr.length - e.oldStr.length;
        let projected = nextContent.length;
        for (let at = firstIdx; at !== -1; at = nextContent.indexOf(e.oldStr, at + e.oldStr.length)) {
          projected += growth;
          if (projected > maxAllowed) return tooLarge(projected, i);
        }
        nextContent = nextContent.split(e.oldStr).join(e.newStr);
        continue;
      }
      if (nextContent.indexOf(e.oldStr, firstIdx + 1) !== -1) {
        return {
          ok: false,
          status: 400,
          code: "ambiguous_match",
          message: `old_str matches multiple places; include more surrounding context or set replace_all${where}`,
          details: { edit: i + 1 },
        };
      }
      const projected = nextContent.length + e.newStr.length - e.oldStr.length;
      if (projected > maxAllowed) return tooLarge(projected, i);
      nextContent = nextContent.slice(0, firstIdx) + e.newStr + nextContent.slice(firstIdx + e.oldStr.length);
    }

    return this.putFile({
      path: normalized.path,
      content: nextContent,
      contentType: existing.content_type,
      baseSeq: existing.seq,
      actor: opts.actor,
      maxFileBytes: opts.maxFileBytes,
      maxStorageBytes: opts.maxStorageBytes,
      storageOffsetBytes: opts.storageOffsetBytes,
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
            `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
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
        this.deleteFtsBeforeWrite(path);
        this.sql.exec(
          `INSERT OR REPLACE INTO files (path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, '', '', 0, ?, 1, 'inline', ?, NULL, ?, ?)`,
          path,
          pathLower,
          seq,
          DEFAULT_TEXT_CONTENT_TYPE,
          now,
          opts.actor,
        );
        this.sql.exec(
          `INSERT INTO file_versions (seq, path, content, hash, size, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, '', '', 0, 1, 'inline', ?, NULL, ?, ?)`,
          seq,
          path,
          DEFAULT_TEXT_CONTENT_TYPE,
          now,
          opts.actor,
        );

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
            `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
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

        const destLive = this.sql
          .exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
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
        this.deleteFtsBeforeWrite(src.path);
        this.sql.exec(
          `INSERT OR REPLACE INTO files (path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, '', '', 0, ?, 1, 'inline', ?, NULL, ?, ?)`,
          src.path,
          src.pathLower,
          seq1,
          DEFAULT_TEXT_CONTENT_TYPE,
          now,
          opts.actor,
        );
        this.sql.exec(
          `INSERT INTO file_versions (seq, path, content, hash, size, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, '', '', 0, 1, 'inline', ?, NULL, ?, ?)`,
          seq1,
          src.path,
          DEFAULT_TEXT_CONTENT_TYPE,
          now,
          opts.actor,
        );

        // 2. Write destination path (seq2), preserving storage/content_type/blob_key (0 R2 ops).
        const storage = normStorage(existing.storage);
        const contentType = existing.content_type || DEFAULT_TEXT_CONTENT_TYPE;
        const seq2 = this.nextSeq();
        this.deleteFtsBeforeWrite(dst.path);
        this.sql.exec(
          `INSERT OR REPLACE INTO files (path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
          dst.path,
          dst.pathLower,
          storage === "r2" ? "" : existing.content,
          existing.hash,
          existing.size,
          seq2,
          storage,
          contentType,
          existing.blob_key,
          now,
          opts.actor,
        );
        this.sql.exec(
          `INSERT INTO file_versions (seq, path, content, hash, size, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
          seq2,
          dst.path,
          storage === "r2" ? "" : existing.content,
          existing.hash,
          existing.size,
          storage,
          contentType,
          existing.blob_key,
          now,
          opts.actor,
        );
        this.insertFtsAfterWrite(dst.path, storage === "inline" ? existing.content : "");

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
            content: storage === "r2" ? "" : existing.content,
            hash: existing.hash,
            size: existing.size,
            seq: seq2,
            deleted: false,
            storage,
            content_type: contentType,
            ...(existing.blob_key ? { blob_key: existing.blob_key } : {}),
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

  /** Restore a historical version (inline or R2) server-side with full path/case invariant checks. */
  async restoreFile(opts: {
    path: string;
    seq: number;
    actor: string;
    maxFileBytes?: number;
    maxStorageBytes?: number;
    storageOffsetBytes?: number;
    rehydratedContent?: string;
  }): Promise<DoResult<FileRecord>> {
    const now = new Date().toISOString();
    let notify: ChangeNotify | null = null;

    const res = this.runResult(() =>
      this.ctx.storage.transactionSync(() => {
        const { path, pathLower } = normalizePath(opts.path);
        const ver = this.sql
          .exec(
            `SELECT path, '' AS path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
             FROM file_versions
             WHERE path = ? AND seq = ?`,
            path,
            opts.seq,
          )
          .toArray()[0] as unknown as RawFileRow | undefined;

        if (!ver) {
          throw new DriveError(404, "not_found", `version seq=${opts.seq} for '${path}' not found`);
        }
        if (ver.deleted !== 0) {
          throw new DriveError(400, "version_deleted", `seq ${opts.seq} is a delete tombstone; pick an earlier non-deleted seq`);
        }

        const liveLower = this.sql
          .exec(
            `SELECT path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by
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

        this.assertNoPrefixCollision(pathLower);

        const maxAllowed = this.effectiveMaxFileBytes(opts.maxFileBytes);
        if (ver.size > maxAllowed) {
          throw new DriveError(413, "file_too_large", `restored version exceeds max file size (${maxAllowed} bytes)`);
        }

        const existingLiveSize = liveLower && liveLower.path === path ? liveLower.size : 0;
        this.assertStorageQuota(ver.size, existingLiveSize, opts.maxStorageBytes, undefined, opts.storageOffsetBytes);

        const canRehydrateInline =
          opts.rehydratedContent !== undefined &&
          ver.size <= this.inlineMaxBytes() &&
          this.sql.databaseSize < this.pressureBytes();
        const storage: StorageKind = canRehydrateInline ? "inline" : normStorage(ver.storage);
        const contentType = ver.content_type || DEFAULT_TEXT_CONTENT_TYPE;
        const content = storage === "r2" ? "" : canRehydrateInline ? opts.rehydratedContent! : ver.content;
        const blobKey = storage === "r2" ? ver.blob_key : null;
        const newSeq = this.nextSeq();

        this.deleteFtsBeforeWrite(path);
        this.sql.exec(
          `INSERT OR REPLACE INTO files (path, path_lower, content, hash, size, seq, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
          path,
          pathLower,
          content,
          ver.hash,
          ver.size,
          newSeq,
          storage,
          contentType,
          blobKey,
          now,
          opts.actor,
        );
        this.sql.exec(
          `INSERT INTO file_versions (seq, path, content, hash, size, deleted, storage, content_type, blob_key, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
          newSeq,
          path,
          content,
          ver.hash,
          ver.size,
          storage,
          contentType,
          blobKey,
          now,
          opts.actor,
        );
        this.insertFtsAfterWrite(path, storage === "inline" ? content : "");

        notify = {
          type: "change",
          seq: newSeq,
          path,
          hash: ver.hash,
          deleted: false,
          updated_at: now,
          updated_by: opts.actor,
        };

        return {
          path,
          content,
          hash: ver.hash,
          size: ver.size,
          seq: newSeq,
          deleted: false,
          storage,
          content_type: contentType,
          ...(blobKey ? { blob_key: blobKey } : {}),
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

  /** Persist a durable direct-upload session and release the temporary in-flight lease. */
  async saveUploadSession(opts: {
    uploadId: string;
    mode: "single" | "multipart";
    r2UploadId?: string;
    path: string;
    hash: string;
    blobKey: string;
    size: number;
    contentType: string;
    partSize?: number;
    totalParts?: number;
    baseSeq?: number;
    force?: boolean;
    actor: string;
    ownerTokenHash?: string;
    maxStorageBytes?: number;
    storageOffsetBytes?: number;
    ttlMs: number;
    leaseId?: string;
  }): Promise<DoResult<UploadSession>> {
    const nowMs = Date.now();
    const expiresAt = nowMs + Math.max(60_000, Math.min(opts.ttlMs, UPLOAD_SESSION_MAX_LIFETIME_MS));
    const res = this.runResult(() =>
      this.ctx.storage.transactionSync(() => {
        this.pruneBlobLocks(nowMs);
        if (this.gcDeletingBlobs.has(opts.blobKey)) {
          throw new DriveError(503, "retry_later", "blob is currently undergoing garbage collection; retry shortly");
        }
        const totalActiveRow = this.sql
          .exec(`SELECT COUNT(*) AS cnt FROM upload_sessions WHERE expires_at > ?`, nowMs)
          .toArray()[0] as { cnt?: number } | undefined;
        if (Number(totalActiveRow?.cnt ?? 0) >= 256) {
          throw new DriveError(429, "too_many_uploads", "too many concurrent active upload sessions; retry later");
        }
        const ownerActiveRow = opts.ownerTokenHash
          ? (this.sql
              .exec(
                `SELECT COUNT(*) AS cnt FROM upload_sessions WHERE owner_token_hash = ? AND expires_at > ?`,
                opts.ownerTokenHash,
                nowMs,
              )
              .toArray()[0] as { cnt?: number } | undefined)
          : (this.sql
              .exec(`SELECT COUNT(*) AS cnt FROM upload_sessions WHERE actor = ? AND expires_at > ?`, opts.actor, nowMs)
              .toArray()[0] as { cnt?: number } | undefined);
        if (Number(ownerActiveRow?.cnt ?? 0) >= 32) {
          throw new DriveError(429, "too_many_uploads", "too many concurrent active upload sessions for this token");
        }
        const existingRow = this.sql
          .exec(`SELECT size FROM files WHERE path = ? AND deleted = 0`, opts.path)
          .toArray()[0] as { size?: number } | undefined;
        this.assertStorageQuota(
          opts.size,
          Number(existingRow?.size ?? 0),
          opts.maxStorageBytes,
          undefined,
          opts.storageOffsetBytes,
        );
        this.sql.exec(
          `INSERT INTO upload_sessions (
             upload_id, mode, r2_upload_id, path, hash, blob_key, size, content_type,
             part_size, total_parts, base_seq, force, actor, owner_token_hash, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          opts.uploadId,
          opts.mode,
          opts.r2UploadId ?? null,
          opts.path,
          opts.hash.toLowerCase(),
          opts.blobKey,
          opts.size,
          opts.contentType,
          opts.partSize ?? null,
          opts.totalParts ?? null,
          opts.baseSeq ?? null,
          opts.force ? 1 : 0,
          opts.actor,
          opts.ownerTokenHash ?? null,
          nowMs,
          expiresAt,
        );
        return {
          upload_id: opts.uploadId,
          mode: opts.mode,
          r2_upload_id: opts.r2UploadId ?? null,
          path: opts.path,
          hash: opts.hash.toLowerCase(),
          blob_key: opts.blobKey,
          size: opts.size,
          content_type: opts.contentType,
          part_size: opts.partSize ?? null,
          total_parts: opts.totalParts ?? null,
          base_seq: opts.baseSeq ?? null,
          force: Boolean(opts.force),
          actor: opts.actor,
          owner_token_hash: opts.ownerTokenHash ?? null,
          created_at: nowMs,
          expires_at: expiresAt,
        };
      }),
    );
    this.removeInFlightLease(opts.blobKey, opts.leaseId);
    return res;
  }

  private rowToUploadSession(row: Record<string, unknown>): UploadSession {
    return {
      upload_id: String(row.upload_id),
      mode: row.mode === "multipart" ? "multipart" : "single",
      r2_upload_id: row.r2_upload_id ? String(row.r2_upload_id) : null,
      path: String(row.path),
      hash: String(row.hash),
      blob_key: String(row.blob_key),
      size: Number(row.size),
      content_type: String(row.content_type),
      part_size: row.part_size !== null && row.part_size !== undefined ? Number(row.part_size) : null,
      total_parts: row.total_parts !== null && row.total_parts !== undefined ? Number(row.total_parts) : null,
      base_seq: row.base_seq !== null && row.base_seq !== undefined ? Number(row.base_seq) : null,
      force: Number(row.force) !== 0,
      actor: String(row.actor),
      owner_token_hash: row.owner_token_hash ? String(row.owner_token_hash) : null,
      created_at: Number(row.created_at),
      expires_at: Number(row.expires_at),
    };
  }

  private assertUploadSessionOwner(sess: UploadSession, actor?: string, ownerTokenHash?: string): void {
    if (sess.owner_token_hash && ownerTokenHash !== undefined) {
      if (sess.owner_token_hash !== ownerTokenHash) {
        throw new DriveError(403, "forbidden", "upload session belongs to a different token");
      }
      return;
    }
    if (actor !== undefined && sess.actor !== actor) {
      throw new DriveError(403, "forbidden", "upload session belongs to a different token");
    }
  }

  /** Fetch an active upload session, optionally extending its lease TTL (capped at 24h from creation). */
  async getUploadSession(
    uploadId: string,
    extendMs?: number,
    actor?: string,
    ownerTokenHash?: string,
  ): Promise<DoResult<UploadSession>> {
    return this.runResult(() => {
      const row = this.sql
        .exec(`SELECT * FROM upload_sessions WHERE upload_id = ?`, uploadId)
        .toArray()[0] as Record<string, unknown> | undefined;
      if (!row) {
        throw new DriveError(404, "upload_not_found", `upload session '${uploadId}' not found`);
      }
      const sess = this.rowToUploadSession(row);
      this.assertUploadSessionOwner(sess, actor, ownerTokenHash);
      const nowMs = Date.now();
      if (sess.expires_at <= nowMs) {
        throw new DriveError(410, "upload_expired", `upload session '${uploadId}' has expired`);
      }
      if (extendMs && extendMs > 0) {
        const maxExp = sess.created_at + UPLOAD_SESSION_MAX_LIFETIME_MS;
        const nextExp = Math.min(maxExp, Math.max(sess.expires_at, nowMs + extendMs));
        if (nextExp > sess.expires_at) {
          this.sql.exec(`UPDATE upload_sessions SET expires_at = ? WHERE upload_id = ?`, nextExp, uploadId);
          sess.expires_at = nextExp;
        }
      }
      return sess;
    });
  }

  /** Delete an upload session row (after abort or cron cleanup). */
  async deleteUploadSession(
    uploadId: string,
    actor?: string,
    ownerTokenHash?: string,
  ): Promise<DoResult<{ deleted: boolean; session?: UploadSession }>> {
    return this.runResult(() => {
      const row = this.sql
        .exec(`SELECT * FROM upload_sessions WHERE upload_id = ?`, uploadId)
        .toArray()[0] as Record<string, unknown> | undefined;
      if (!row) return { deleted: false };
      const session = this.rowToUploadSession(row);
      this.assertUploadSessionOwner(session, actor, ownerTokenHash);
      this.sql.exec(`DELETE FROM upload_sessions WHERE upload_id = ?`, uploadId);
      return { deleted: true, session };
    });
  }

  /** List expired upload sessions for nightly cron cleanup (aborting orphaned R2 multipart uploads). */
  async listExpiredUploadSessions(limit = 50): Promise<UploadSession[]> {
    const nowMs = Date.now();
    const rows = this.sql
      .exec(`SELECT * FROM upload_sessions WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?`, nowMs, Math.min(100, Math.max(1, limit)))
      .toArray() as Record<string, unknown>[];
    return rows.map((r) => this.rowToUploadSession(r));
  }

  /** Atomically commit a completed direct upload session and delete its upload_sessions row. */
  async completeUploadSession(opts: {
    uploadId: string;
    actor: string;
    ownerTokenHash?: string;
    blobPrefix?: string;
    pathPrefixes?: string[];
    maxFileBytes?: number;
    maxStorageBytes?: number;
    storageOffsetBytes?: number;
  }): Promise<DoResult<FileRecord & { unchanged?: boolean }>> {
    const row = this.sql
      .exec(`SELECT * FROM upload_sessions WHERE upload_id = ?`, opts.uploadId)
      .toArray()[0] as Record<string, unknown> | undefined;
    if (!row) {
      return { ok: false, status: 404, code: "upload_not_found", message: `upload session '${opts.uploadId}' not found` };
    }
    const sess = this.rowToUploadSession(row);
    try {
      this.assertUploadSessionOwner(sess, opts.actor, opts.ownerTokenHash);
    } catch (err) {
      if (err instanceof DriveError) {
        return { ok: false, status: err.status, code: err.code, message: err.message, details: err.details };
      }
      throw err;
    }
    if (sess.expires_at <= Date.now()) {
      return { ok: false, status: 410, code: "upload_expired", message: `upload session '${opts.uploadId}' has expired` };
    }
    const res = await this.commitBlobFile({
      path: sess.path,
      hash: sess.hash,
      size: sess.size,
      contentType: sess.content_type,
      blobKey: sess.blob_key,
      blobPrefix: opts.blobPrefix,
      pathPrefixes: opts.pathPrefixes,
      maxFileBytes: opts.maxFileBytes,
      maxStorageBytes: opts.maxStorageBytes,
      storageOffsetBytes: opts.storageOffsetBytes,
      baseSeq: sess.base_seq ?? undefined,
      force: sess.force,
      deleteUploadId: opts.uploadId,
      actor: opts.actor,
    });
    if (!res.ok && (res.status === 409 || res.status === 402)) {
      this.sql.exec(`DELETE FROM upload_sessions WHERE upload_id = ?`, opts.uploadId);
    }
    return res;
  }

  /** Mark unreferenced candidate blob keys as GC-deleting so uploads cannot race R2.delete(). */
  async beginBlobGc(candidateKeys: string[]): Promise<{ keys: string[] }> {
    const nowMs = Date.now();
    this.pruneBlobLocks(nowMs);
    const toDelete: string[] = [];
    for (const key of candidateKeys) {
      if (this.hasInFlightLease(key)) continue;
      if (this.hasActiveUploadSession(key, nowMs)) continue;
      if (this.isBlobReferenced(key)) continue;
      this.gcDeletingBlobs.set(key, nowMs + GC_DELETING_TTL_MS);
      toDelete.push(key);
    }
    return { keys: toDelete };
  }

  /** Clear GC-deleting markers after R2.delete() completes. */
  async finishBlobGc(keys: string[]): Promise<void> {
    for (const key of keys) {
      this.gcDeletingBlobs.delete(key);
    }
  }

  /** List non-latest inline file_versions (>= minBytes) eligible for R2 offload. */
  async listOffloadableVersions(opts?: {
    minDbSizeBytes?: number;
    minBytes?: number;
    limit?: number;
    maxBytes?: number;
  }): Promise<{
    db_size_bytes: number;
    has_more: boolean;
    versions: { seq: number; path: string; content: string; hash: string; size: number; content_type: string }[];
  }> {
    const dbSize = this.sql.databaseSize;
    if (opts?.minDbSizeBytes !== undefined && dbSize < opts.minDbSizeBytes) {
      return { db_size_bytes: dbSize, has_more: false, versions: [] };
    }
    const minBytes = opts?.minBytes ?? DEFAULT_VERSION_OFFLOAD_MIN_BYTES;
    const limit = Math.min(100, Math.max(1, opts?.limit ?? 50));
    const maxBytes = opts?.maxBytes ?? 4 * 1024 * 1024;
    const cursor = this.sql.exec(
      `SELECT fv.seq, fv.path, fv.content, fv.hash, fv.size, fv.content_type
       FROM file_versions fv
       LEFT JOIN files f ON f.path = fv.path AND f.seq = fv.seq
       WHERE fv.storage = 'inline' AND fv.deleted = 0 AND fv.size >= ? AND f.path IS NULL
       ORDER BY fv.seq ASC
       LIMIT ?`,
      minBytes,
      limit + 1,
    );
    const versions: { seq: number; path: string; content: string; hash: string; size: number; content_type: string }[] = [];
    let totalBytes = 0;
    let hasMore = false;
    for (const raw of cursor) {
      const row = raw as unknown as {
        seq: number;
        path: string;
        content: string;
        hash: string;
        size: number;
        content_type: string;
      };
      if (versions.length >= limit || (versions.length > 0 && totalBytes + row.size > maxBytes)) {
        hasMore = true;
        break;
      }
      versions.push(row);
      totalBytes += row.size;
    }
    return { db_size_bytes: dbSize, has_more: hasMore, versions };
  }

  /** Update an offloaded file_versions row to point to its R2 blob and drop inline content. */
  async markVersionOffloaded(seq: number, blobKey: string): Promise<void> {
    this.sql.exec(
      `UPDATE file_versions
       SET content = '', storage = 'r2', blob_key = ?
       WHERE seq = ? AND storage = 'inline'`,
      blobKey,
      seq,
    );
  }

  /**
   * Prune file_versions older than maxAgeDays (keeping at least minKeepPerPath per path),
   * and enforce an optional hard cap (maxKeepPerPath, 0 disables). Always retains rn = 1 (latest).
   * When maxVersionsBytes is specified and total version bytes still exceed the budget,
   * prunes oldest versions globally (relaxing minKeepPerPath down to 1) until under budget.
   */
  async pruneVersions(opts?: {
    maxAgeDays?: number;
    minKeepPerPath?: number;
    maxKeepPerPath?: number;
    maxVersionsBytes?: number;
  }): Promise<{ pruned: number }> {
    const rawMaxAge = opts?.maxAgeDays ?? DEFAULT_VERSION_MAX_AGE_DAYS;
    const rawMinKeep = opts?.minKeepPerPath ?? DEFAULT_VERSION_MIN_KEEP;
    const rawMaxKeep = opts?.maxKeepPerPath ?? DEFAULT_VERSION_MAX_KEEP;
    const maxAgeDays = Number.isFinite(rawMaxAge) ? Math.max(0, Math.floor(rawMaxAge)) : DEFAULT_VERSION_MAX_AGE_DAYS;
    const minKeepPerPath = Number.isFinite(rawMinKeep)
      ? Math.max(1, Math.floor(rawMinKeep))
      : DEFAULT_VERSION_MIN_KEEP;
    const normalizedMaxKeep = Number.isFinite(rawMaxKeep) ? Math.max(0, Math.floor(rawMaxKeep)) : DEFAULT_VERSION_MAX_KEEP;
    const effectiveMaxKeep = normalizedMaxKeep > 0 ? Math.max(minKeepPerPath, normalizedMaxKeep) : 0;
    const maxVersionsBytes = opts?.maxVersionsBytes;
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
           WHERE rn > 1
             AND ((rn > ? AND updated_at < ?) OR (? > 0 AND rn > ?))
         )`,
        minKeepPerPath,
        cutoff,
        effectiveMaxKeep,
        effectiveMaxKeep,
      );

      if (maxVersionsBytes !== undefined && Number.isSafeInteger(maxVersionsBytes) && maxVersionsBytes >= 0) {
        let totalBytes = Number(
          (this.sql.exec(`SELECT COALESCE(SUM(size), 0) AS total FROM file_versions`).toArray()[0] as { total?: number })
            ?.total ?? 0,
        );
        if (totalBytes > maxVersionsBytes) {
          const candidates = this.sql
            .exec(
              `SELECT seq, size FROM (
                 SELECT seq, size,
                        ROW_NUMBER() OVER (PARTITION BY path ORDER BY seq DESC) AS rn
                 FROM file_versions
               )
               WHERE rn > 1
               ORDER BY seq ASC`,
            )
            .toArray() as { seq: number; size: number }[];
          const toDelete: number[] = [];
          for (const row of candidates) {
            if (totalBytes <= maxVersionsBytes) break;
            toDelete.push(row.seq);
            totalBytes -= Number(row.size ?? 0);
          }
          // Cloudflare DO SQLite caps bound parameters at 100 per query.
          const chunkSize = 90;
          for (let i = 0; i < toDelete.length; i += chunkSize) {
            const chunk = toDelete.slice(i, i + chunkSize);
            const placeholders = chunk.map(() => "?").join(", ");
            this.sql.exec(`DELETE FROM file_versions WHERE seq IN (${placeholders})`, ...chunk);
          }
        }
      }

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
          `SELECT path, content, hash, size, seq, storage, content_type, blob_key, updated_at, updated_by
           FROM files
           WHERE deleted = 0 AND path > ?
           ORDER BY path ASC`,
          afterPath,
        )
      : this.sql.exec(
          `SELECT path, content, hash, size, seq, storage, content_type, blob_key, updated_at, updated_by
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

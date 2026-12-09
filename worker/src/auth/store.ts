// Sign-in state for a self-hosted drive, kept in the "main" Durable Object's SQLite next to the drive.
//
// People, passkeys, single-use WebAuthn challenges, browser sessions, device-approval requests,
// CLI device tokens and rate-limit counters. Every secret (session value, device token, device code)
// is stored only as a SHA-256 hash. The tables are created on first use, so Durable Objects that
// never see a sign-in (multi-tenant hosts embedding createDriveHandler) never get them.
//
// The class is plain synchronous SQL over a small interface so it can run under node:sqlite in
// unit tests; `now` is always passed in.

import { base64UrlDecode, base64UrlEncode, constantTimeEqual } from "./webauthn.ts";

export type Scope = "ro" | "rw";

/** The subset of Durable Object SqlStorage this store uses. */
export interface AuthSql {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
  /** Run fn atomically (DO: ctx.storage.transactionSync). */
  transaction<T>(fn: () => T): T;
}

export interface Person {
  id: string;
  name: string;
  scope: Scope;
  isOwner: boolean;
  createdAt: number;
}

export interface PasskeyRow {
  id: string;
  personId: string;
  credentialId: string;
  name: string;
  publicKeyJwk: JsonWebKey;
  algorithm: number;
  signCount: number;
  transports: string[];
  backupEligible: boolean;
  backedUp: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface ClientInfo {
  userAgent?: string;
  ip?: string;
  country?: string;
}

export type DeviceKind = "cli" | "browser";

export interface DeviceRequestInfo {
  kind: DeviceKind;
  deviceName: string;
  deviceOs?: string;
  deviceArch?: string;
  cliVersion?: string;
}

export interface DeviceRequestView {
  userCode: string;
  kind: DeviceKind;
  deviceName: string;
  deviceOs: string | null;
  deviceArch: string | null;
  cliVersion: string | null;
  userAgent: string | null;
  ip: string | null;
  country: string | null;
  createdAt: number;
  expiresAt: number;
}

export type PollResult =
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "approved"; personId: string; request: DeviceRequestView };

export interface CredentialPrincipal {
  kind: "session" | "device";
  id: string;
  personId: string;
  personName: string;
  scope: Scope;
  /** Device name for CLI tokens, person name for sessions. */
  label: string;
}

/** Expands an IPv6 address to its 8 groups as numbers; null if it isn't one. */
function ipv6Groups(ip: string): number[] | null {
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  const nums = groups.slice(0, 8).map((g) => parseInt(g || "0", 16));
  return nums.length === 8 && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? nums : null;
}

/**
 * Who's asking, for rate limits and per-requester caps: the IPv4 address, or the IPv6 /64 (one host
 * usually owns a whole /64). prefixBits 56 gives the coarser key for a connection's whole delegation.
 */
export function clientKey(ip: string | null | undefined, prefixBits: 64 | 56 = 64): string {
  if (!ip) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip.slice(0, 64);
  const g = ipv6Groups(ip);
  if (!g) return `bad:${ip.slice(0, 64)}`;
  const kept = prefixBits === 64 ? g.slice(0, 4) : [...g.slice(0, 3), g[3] & 0xff00];
  return `${kept.map((n) => n.toString(16)).join(":")}::/${prefixBits}`;
}

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const DEVICE_REQUEST_TTL_MS = 10 * 60 * 1000;
export const CLI_POLL_INTERVAL_S = 5;
export const BROWSER_POLL_INTERVAL_S = 3;
// Waiting device requests are capped per requester (IPv4 address or IPv6 /64) and per IPv6 /56, so one
// source can't crowd out others without many networks; the global cap only bounds storage.
export const MAX_PENDING_DEVICE_REQUESTS = 1000;
export const MAX_PENDING_DEVICE_REQUESTS_PER_CLIENT = 5; // per IPv4 address or IPv6 /64
export const MAX_PENDING_DEVICE_REQUESTS_PER_NETWORK = 50; // per IPv6 /56, so one delegation can't fill the table
export const MAX_OPEN_CHALLENGES = 1000;
export const MAX_OPEN_CHALLENGES_PER_PERSON = 10;
export const MAX_PASSKEYS_PER_PERSON = 20;
export const MAX_SESSIONS_PER_PERSON = 50;
export const MAX_DEVICE_TOKENS_PER_PERSON = 100;
const LAST_USED_RESOLUTION_MS = 5 * 60 * 1000;
const POLL_TOLERANCE_MS = 1000;

export const DEVICE_TOKEN_PREFIX = "cdd_";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export class AuthError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function randomSecret(byteLen = 32): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomCrockford(len: number): string {
  // 256 is a multiple of 32, so masking keeps every symbol equally likely.
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < len; i++) out += CROCKFORD[bytes[i] & 31];
  return out;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomCrockford(20).toLowerCase()}`;
}

/** An 8-symbol Crockford Base32 code shown as "ABCD-EFGH" (40 bits). */
export function generateUserCode(): string {
  const raw = randomCrockford(8);
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/** Normalizes what a person types: case, spaces, dashes, and Crockford look-alikes (I/L→1, O→0). */
export function normalizeUserCode(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 32) return null;
  const cleaned = input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(cleaned)) return null;
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

export async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  let out = "";
  for (let i = 0; i < d.length; i++) out += d[i].toString(16).padStart(2, "0");
  return out;
}

function clip(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  // Strip control characters: these strings are shown on the approval page and in settings.
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  return s ? s.slice(0, max) : null;
}

function bool(v: unknown): boolean {
  return v === 1 || v === true;
}

function num(v: unknown): number {
  return typeof v === "number" ? v : Number(v ?? 0);
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS auth_people (
     id         TEXT PRIMARY KEY,
     name       TEXT NOT NULL,
     scope      TEXT NOT NULL CHECK (scope IN ('ro','rw')),
     is_owner   INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS auth_passkeys (
     id             TEXT PRIMARY KEY,
     person_id      TEXT NOT NULL REFERENCES auth_people(id) ON DELETE CASCADE,
     credential_id  TEXT NOT NULL UNIQUE,
     name           TEXT NOT NULL,
     public_key_jwk TEXT NOT NULL,
     algorithm      INTEGER NOT NULL,
     sign_count     INTEGER NOT NULL DEFAULT 0,
     transports     TEXT,
     backup_eligible INTEGER NOT NULL DEFAULT 0,
     backed_up      INTEGER NOT NULL DEFAULT 0,
     created_at     INTEGER NOT NULL,
     last_used_at   INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS auth_passkeys_person ON auth_passkeys(person_id)`,
  `CREATE TABLE IF NOT EXISTS auth_challenges (
     id         TEXT PRIMARY KEY,
     challenge  TEXT NOT NULL,
     kind       TEXT NOT NULL CHECK (kind IN ('registration','authentication')),
     person_id  TEXT,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS auth_challenges_expiry ON auth_challenges(expires_at)`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
     id           TEXT PRIMARY KEY,
     person_id    TEXT NOT NULL REFERENCES auth_people(id) ON DELETE CASCADE,
     token_hash   TEXT NOT NULL UNIQUE,
     method       TEXT NOT NULL,
     user_agent   TEXT,
     ip           TEXT,
     country      TEXT,
     created_at   INTEGER NOT NULL,
     last_used_at INTEGER NOT NULL,
     expires_at   INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS auth_sessions_person ON auth_sessions(person_id)`,
  `CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions(expires_at)`,
  `CREATE TABLE IF NOT EXISTS auth_device_requests (
     id               TEXT PRIMARY KEY,
     device_code_hash TEXT NOT NULL UNIQUE,
     user_code        TEXT NOT NULL UNIQUE,
     kind             TEXT NOT NULL CHECK (kind IN ('cli','browser')),
     device_name      TEXT NOT NULL,
     device_os        TEXT,
     device_arch      TEXT,
     cli_version      TEXT,
     user_agent       TEXT,
     ip               TEXT,
     country          TEXT,
     client_key       TEXT,
     network_key      TEXT,
     status           TEXT NOT NULL CHECK (status IN ('pending','approved','denied')),
     approved_by      TEXT,
     poll_interval_s  INTEGER NOT NULL,
     last_polled_at   INTEGER,
     created_at       INTEGER NOT NULL,
     expires_at       INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS auth_device_requests_expiry ON auth_device_requests(expires_at)`,
  `CREATE TABLE IF NOT EXISTS auth_device_tokens (
     id           TEXT PRIMARY KEY,
     person_id    TEXT NOT NULL REFERENCES auth_people(id) ON DELETE CASCADE,
     token_hash   TEXT NOT NULL UNIQUE,
     name         TEXT NOT NULL,
     device_os    TEXT,
     device_arch  TEXT,
     cli_version  TEXT,
     ip           TEXT,
     country      TEXT,
     created_at   INTEGER NOT NULL,
     last_used_at INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS auth_device_tokens_person ON auth_device_tokens(person_id)`,
  `CREATE TABLE IF NOT EXISTS auth_rate (
     key          TEXT PRIMARY KEY,
     window_start INTEGER NOT NULL,
     count        INTEGER NOT NULL
   )`,
  // Server secrets (the HMAC key for stateless sign-in challenges).
  `CREATE TABLE IF NOT EXISTS auth_meta (
     key   TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  // Sign-in challenges already answered with a valid passkey assertion (single use).
  `CREATE TABLE IF NOT EXISTS auth_used_challenges (
     hash       TEXT PRIMARY KEY,
     expires_at INTEGER NOT NULL
   )`,
];

/** True when this SQLite database already has the auth tables (no writes). */
export function authTablesExist(sql: AuthSql): boolean {
  return sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'auth_device_tokens'`).toArray().length > 0;
}

export class AuthStore {
  private lastPruneMs = 0;
  private sql: AuthSql;

  constructor(sql: AuthSql) {
    this.sql = sql;
    // Idempotent (CREATE … IF NOT EXISTS), so tables added later appear on existing databases too.
    // Only runs when something actually uses sign-in (see authTablesExist for read-only checks).
    sql.transaction(() => {
      for (const stmt of SCHEMA) sql.exec(stmt);
    });
  }

  private rows<T extends Record<string, unknown>>(query: string, ...b: unknown[]): T[] {
    return this.sql.exec<T>(query, ...b).toArray();
  }

  private one<T extends Record<string, unknown>>(query: string, ...b: unknown[]): T | null {
    return this.rows<T>(query, ...b)[0] ?? null;
  }

  private count(query: string, ...b: unknown[]): number {
    return num(this.one<{ n: number }>(query, ...b)?.n);
  }

  /** Drop expired rows. Cheap (indexed); runs at most once a minute. */
  prune(now: number, force = false): void {
    if (!force && now - this.lastPruneMs < 60_000) return;
    this.lastPruneMs = now;
    this.sql.exec(`DELETE FROM auth_challenges WHERE expires_at <= ?`, now);
    this.sql.exec(`DELETE FROM auth_used_challenges WHERE expires_at <= ?`, now);
    this.sql.exec(`DELETE FROM auth_sessions WHERE expires_at <= ?`, now);
    this.sql.exec(`DELETE FROM auth_device_requests WHERE expires_at <= ?`, now);
    this.sql.exec(`DELETE FROM auth_rate WHERE window_start <= ?`, now - 24 * 60 * 60 * 1000);
  }

  // ---------------------------------------------------------------------------
  // Rate limits: fixed windows per key. Returns false when the call is over the limit.
  // ---------------------------------------------------------------------------

  hit(key: string, limit: number, windowMs: number, now: number): boolean {
    const k = key.slice(0, 200);
    const row = this.one<{ window_start: number; count: number }>(`SELECT window_start, count FROM auth_rate WHERE key = ?`, k);
    if (!row || now - num(row.window_start) >= windowMs) {
      this.sql.exec(
        `INSERT INTO auth_rate (key, window_start, count) VALUES (?, ?, 1)
         ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = 1`,
        k,
        now,
      );
      return limit >= 1;
    }
    if (num(row.count) >= limit) return false;
    this.sql.exec(`UPDATE auth_rate SET count = count + 1 WHERE key = ?`, k);
    return true;
  }

  // ---------------------------------------------------------------------------
  // People
  // ---------------------------------------------------------------------------

  private toPerson(r: Record<string, unknown>): Person {
    return {
      id: String(r.id),
      name: String(r.name),
      scope: r.scope === "rw" ? "rw" : "ro",
      isOwner: bool(r.is_owner),
      createdAt: num(r.created_at),
    };
  }

  getPerson(id: string): Person | null {
    const r = this.one(`SELECT * FROM auth_people WHERE id = ?`, id);
    return r ? this.toPerson(r) : null;
  }

  /** The owner: the person the admin token signs in as. Created on first setup. */
  getOwner(): Person | null {
    const r = this.one(`SELECT * FROM auth_people WHERE is_owner = 1 ORDER BY created_at ASC LIMIT 1`);
    return r ? this.toPerson(r) : null;
  }

  ensureOwner(name: string | null, now: number): Person {
    const existing = this.getOwner();
    if (existing) return existing;
    const id = newId("per");
    this.sql.exec(
      `INSERT INTO auth_people (id, name, scope, is_owner, created_at) VALUES (?, ?, 'rw', 1, ?)`,
      id,
      clip(name, 64) ?? "Owner",
      now,
    );
    return this.getPerson(id)!;
  }

  renamePerson(id: string, name: string): Person {
    const n = clip(name, 64);
    if (!n) throw new AuthError(400, "invalid_name", "name is required");
    this.sql.exec(`UPDATE auth_people SET name = ? WHERE id = ?`, n, id);
    return this.getPerson(id)!;
  }

  passkeyCount(personId?: string): number {
    return personId
      ? this.count(`SELECT COUNT(*) AS n FROM auth_passkeys WHERE person_id = ?`, personId)
      : this.count(`SELECT COUNT(*) AS n FROM auth_passkeys`);
  }

  // ---------------------------------------------------------------------------
  // Sign-in challenges are stateless: random bytes + expiry, MACed with a key kept here. Nothing is
  // stored until a valid passkey assertion uses one, so strangers asking for challenges can't fill a
  // table or crowd out a real sign-in. Single use comes from recording the used ones until expiry.
  // ---------------------------------------------------------------------------

  private async challengeKey(): Promise<CryptoKey> {
    let raw = this.one<{ value: string }>(`SELECT value FROM auth_meta WHERE key = 'challenge_hmac'`)?.value;
    if (!raw) {
      this.sql.exec(`INSERT OR IGNORE INTO auth_meta (key, value) VALUES ('challenge_hmac', ?)`, randomSecret(32));
      raw = this.one<{ value: string }>(`SELECT value FROM auth_meta WHERE key = 'challenge_hmac'`)!.value;
    }
    return crypto.subtle.importKey("raw", base64UrlDecode(String(raw)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  }

  private async challengeMac(data: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.sign("HMAC", await this.challengeKey(), data)).slice(0, 16);
  }

  /** A sign-in challenge (base64url of 16 random bytes ‖ 8-byte expiry ‖ 16-byte MAC). */
  async issueLoginChallenge(now: number): Promise<string> {
    const data = new Uint8Array(24);
    crypto.getRandomValues(data.subarray(0, 16));
    new DataView(data.buffer).setBigUint64(16, BigInt(now + CHALLENGE_TTL_MS));
    const out = new Uint8Array(40);
    out.set(data);
    out.set(await this.challengeMac(data), 24);
    return base64UrlEncode(out);
  }

  /** Whether this is an unexpired challenge we issued (not whether it was used: see markLoginChallengeUsed). */
  async checkLoginChallenge(challenge: unknown, now: number): Promise<boolean> {
    if (typeof challenge !== "string" || challenge.length !== 54) return false;
    let bytes: Uint8Array;
    try {
      bytes = base64UrlDecode(challenge, 40);
    } catch {
      return false;
    }
    if (bytes.length !== 40 || base64UrlEncode(bytes) !== challenge) return false;
    const data = bytes.slice(0, 24);
    if (!constantTimeEqual(await this.challengeMac(data), bytes.slice(24))) return false;
    return Number(new DataView(data.buffer).getBigUint64(16)) > now;
  }

  /** Records a checked challenge as used. False if it already was (a replay). Synchronous: no interleaving. */
  markLoginChallengeUsed(challenge: string, challengeHash: string, now: number): boolean {
    const bytes = base64UrlDecode(challenge, 40);
    const expiresAt = Number(new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(16));
    this.prune(now);
    return (
      this.rows(`INSERT INTO auth_used_challenges (hash, expires_at) VALUES (?, ?) ON CONFLICT(hash) DO NOTHING RETURNING hash`, challengeHash, expiresAt)
        .length === 1
    );
  }

  // ---------------------------------------------------------------------------
  // WebAuthn registration challenges (signed-in only): single use, short TTL, bound to a person.
  // ---------------------------------------------------------------------------

  createChallenge(kind: "registration" | "authentication", challenge: string, personId: string | null, now: number): string {
    this.prune(now);
    // Only signed-in people create these (adding a passkey). Abandoned ones are dropped oldest-first so
    // retrying never locks anyone out; the caps just bound storage.
    if (personId !== null) {
      this.sql.exec(
        `DELETE FROM auth_challenges WHERE id IN (
           SELECT id FROM auth_challenges WHERE person_id = ? ORDER BY expires_at DESC LIMIT -1 OFFSET ?)`,
        personId,
        MAX_OPEN_CHALLENGES_PER_PERSON - 1,
      );
    }
    this.sql.exec(
      `DELETE FROM auth_challenges WHERE id IN (SELECT id FROM auth_challenges ORDER BY expires_at DESC LIMIT -1 OFFSET ?)`,
      MAX_OPEN_CHALLENGES - 1,
    );
    const id = newId("wac");
    this.sql.exec(
      `INSERT INTO auth_challenges (id, challenge, kind, person_id, expires_at) VALUES (?, ?, ?, ?, ?)`,
      id,
      challenge,
      kind,
      personId,
      now + CHALLENGE_TTL_MS,
    );
    return id;
  }

  /** Atomically takes the challenge: a second call with the same id gets null. */
  consumeChallenge(id: unknown, kind: "registration" | "authentication", personId: string | null, now: number): string | null {
    if (typeof id !== "string" || !id || id.length > 64) return null;
    const row = this.one<{ challenge: string; person_id: string | null; expires_at: number }>(
      `DELETE FROM auth_challenges WHERE id = ? AND kind = ? RETURNING challenge, person_id, expires_at`,
      id,
      kind,
    );
    if (!row || num(row.expires_at) <= now) return null;
    if ((row.person_id ?? null) !== personId) return null;
    return String(row.challenge);
  }

  // ---------------------------------------------------------------------------
  // Passkeys
  // ---------------------------------------------------------------------------

  private toPasskey(r: Record<string, unknown>): PasskeyRow {
    return {
      id: String(r.id),
      personId: String(r.person_id),
      credentialId: String(r.credential_id),
      name: String(r.name),
      publicKeyJwk: parseJson<JsonWebKey>(r.public_key_jwk, { kty: "invalid" }),
      algorithm: num(r.algorithm),
      signCount: num(r.sign_count),
      transports: parseJson<string[]>(r.transports, []).filter((t) => typeof t === "string"),
      backupEligible: bool(r.backup_eligible),
      backedUp: bool(r.backed_up),
      createdAt: num(r.created_at),
      lastUsedAt: r.last_used_at === null || r.last_used_at === undefined ? null : num(r.last_used_at),
    };
  }

  listPasskeys(personId: string): PasskeyRow[] {
    return this.rows(`SELECT * FROM auth_passkeys WHERE person_id = ? ORDER BY created_at DESC`, personId).map((r) => this.toPasskey(r));
  }

  findPasskeyByCredentialId(credentialId: string): PasskeyRow | null {
    if (credentialId.length > 1400) return null;
    const r = this.one(`SELECT * FROM auth_passkeys WHERE credential_id = ?`, credentialId);
    return r ? this.toPasskey(r) : null;
  }

  addPasskey(
    personId: string,
    v: {
      credentialId: string;
      name: unknown;
      publicKeyJwk: JsonWebKey;
      algorithm: number;
      signCount: number;
      transports: string[];
      backupEligible: boolean;
      backedUp: boolean;
    },
    now: number,
  ): PasskeyRow {
    return this.sql.transaction(() => {
      if (this.passkeyCount(personId) >= MAX_PASSKEYS_PER_PERSON) {
        throw new AuthError(400, "passkey_limit_reached", `at most ${MAX_PASSKEYS_PER_PERSON} passkeys are allowed`);
      }
      if (this.findPasskeyByCredentialId(v.credentialId)) {
        throw new AuthError(409, "credential_exists", "this passkey is already registered");
      }
      const id = newId("pk");
      this.sql.exec(
        `INSERT INTO auth_passkeys (id, person_id, credential_id, name, public_key_jwk, algorithm, sign_count, transports,
                                    backup_eligible, backed_up, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        id,
        personId,
        v.credentialId,
        clip(v.name, 64) ?? "Passkey",
        JSON.stringify(v.publicKeyJwk),
        v.algorithm,
        v.signCount,
        JSON.stringify(v.transports.slice(0, 8)),
        v.backupEligible ? 1 : 0,
        v.backedUp ? 1 : 0,
        now,
      );
      return this.toPasskey(this.one(`SELECT * FROM auth_passkeys WHERE id = ?`, id)!);
    });
  }

  /**
   * Records a successful assertion. Compare-and-swap on the stored counter, so two assertions
   * verified concurrently against the same old counter can't both win.
   */
  recordPasskeyUse(
    id: string,
    expectedOldCount: number,
    v: { signCount: number; backupEligible: boolean; backedUp: boolean },
    now: number,
  ): boolean {
    const updated = this.rows(
      `UPDATE auth_passkeys SET sign_count = ?, backup_eligible = ?, backed_up = ?, last_used_at = ?
       WHERE id = ? AND sign_count = ? RETURNING id`,
      v.signCount,
      v.backupEligible ? 1 : 0,
      v.backedUp ? 1 : 0,
      now,
      id,
      expectedOldCount,
    );
    return updated.length === 1;
  }

  deletePasskey(personId: string, id: string): boolean {
    return this.rows(`DELETE FROM auth_passkeys WHERE id = ? AND person_id = ? RETURNING id`, id, personId).length === 1;
  }

  // ---------------------------------------------------------------------------
  // Sessions (browser). Only the SHA-256 of the cookie value is stored.
  // ---------------------------------------------------------------------------

  async createSession(
    personId: string,
    method: "passkey" | "admin_token" | "device_approval",
    client: ClientInfo,
    now: number,
  ): Promise<{ id: string; token: string; expiresAt: number }> {
    const token = randomSecret(32);
    const hash = await sha256Hex(token);
    const id = newId("ses");
    const expiresAt = now + SESSION_TTL_MS;
    this.sql.transaction(() => {
      this.prune(now);
      this.sql.exec(
        `INSERT INTO auth_sessions (id, person_id, token_hash, method, user_agent, ip, country, created_at, last_used_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        personId,
        hash,
        method,
        clip(client.userAgent, 256),
        clip(client.ip, 64),
        clip(client.country, 8),
        now,
        now,
        expiresAt,
      );
      // Keep the newest sessions only, so the table can't grow without bound.
      this.sql.exec(
        `DELETE FROM auth_sessions WHERE person_id = ? AND id NOT IN
           (SELECT id FROM auth_sessions WHERE person_id = ? ORDER BY created_at DESC LIMIT ?)`,
        personId,
        personId,
        MAX_SESSIONS_PER_PERSON,
      );
    });
    return { id, token, expiresAt };
  }

  listSessions(personId: string, now: number) {
    return this.rows(
      `SELECT id, method, user_agent, ip, country, created_at, last_used_at, expires_at
       FROM auth_sessions WHERE person_id = ? AND expires_at > ? ORDER BY last_used_at DESC`,
      personId,
      now,
    ).map((r) => ({
      id: String(r.id),
      method: String(r.method),
      userAgent: (r.user_agent as string | null) ?? null,
      ip: (r.ip as string | null) ?? null,
      country: (r.country as string | null) ?? null,
      createdAt: num(r.created_at),
      lastUsedAt: num(r.last_used_at),
      expiresAt: num(r.expires_at),
    }));
  }

  deleteSession(personId: string, id: string): boolean {
    return this.rows(`DELETE FROM auth_sessions WHERE id = ? AND person_id = ? RETURNING id`, id, personId).length === 1;
  }

  deleteSessionByHash(hash: string): void {
    this.sql.exec(`DELETE FROM auth_sessions WHERE token_hash = ?`, hash);
  }

  // ---------------------------------------------------------------------------
  // Credential lookup for /v1 requests (session cookie or CLI device token, by hash).
  // ---------------------------------------------------------------------------

  lookupCredential(kind: "session" | "device", hash: string, now: number): CredentialPrincipal | null {
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    if (kind === "session") {
      const r = this.one(
        `SELECT s.id, s.last_used_at, s.expires_at, p.id AS person_id, p.name, p.scope
         FROM auth_sessions s JOIN auth_people p ON p.id = s.person_id WHERE s.token_hash = ?`,
        hash,
      );
      if (!r) return null;
      if (num(r.expires_at) <= now) {
        this.sql.exec(`DELETE FROM auth_sessions WHERE id = ?`, r.id);
        return null;
      }
      if (now - num(r.last_used_at) >= LAST_USED_RESOLUTION_MS) {
        this.sql.exec(`UPDATE auth_sessions SET last_used_at = ? WHERE id = ?`, now, r.id);
      }
      return {
        kind,
        id: String(r.id),
        personId: String(r.person_id),
        personName: String(r.name),
        scope: r.scope === "rw" ? "rw" : "ro",
        label: String(r.name),
      };
    }
    const r = this.one(
      `SELECT t.id, t.name AS device_name, t.last_used_at, p.id AS person_id, p.name, p.scope
       FROM auth_device_tokens t JOIN auth_people p ON p.id = t.person_id WHERE t.token_hash = ?`,
      hash,
    );
    if (!r) return null;
    if (r.last_used_at === null || now - num(r.last_used_at) >= LAST_USED_RESOLUTION_MS) {
      this.sql.exec(`UPDATE auth_device_tokens SET last_used_at = ? WHERE id = ?`, now, r.id);
    }
    return {
      kind,
      id: String(r.id),
      personId: String(r.person_id),
      personName: String(r.name),
      scope: r.scope === "rw" ? "rw" : "ro",
      label: String(r.device_name),
    };
  }

  /** For hibernated WebSockets: is this a live CLI device token? (No writes.) */
  isLiveDeviceTokenHash(hash: string): boolean {
    return this.rows(`SELECT 1 FROM auth_device_tokens WHERE token_hash = ?`, hash).length > 0;
  }

  // ---------------------------------------------------------------------------
  // Device approval ("sign in from another device", and `clanker-drive login`)
  //
  //   start ──► pending ──approve──► approved ──poll──► (consumed: row deleted, credential issued)
  //                │  └────deny────► denied   ──poll──► access_denied (until expiry)
  //                └──── expires_at passes ──► expired (row pruned)
  // ---------------------------------------------------------------------------

  async startDeviceRequest(info: DeviceRequestInfo, client: ClientInfo, now: number) {
    this.prune(now);
    const key = clientKey(client.ip);
    const network = clientKey(client.ip, 56);
    if (
      this.count(`SELECT COUNT(*) AS n FROM auth_device_requests WHERE client_key = ? AND expires_at > ?`, key, now) >=
        MAX_PENDING_DEVICE_REQUESTS_PER_CLIENT ||
      this.count(`SELECT COUNT(*) AS n FROM auth_device_requests WHERE network_key = ? AND expires_at > ?`, network, now) >=
        MAX_PENDING_DEVICE_REQUESTS_PER_NETWORK ||
      this.count(`SELECT COUNT(*) AS n FROM auth_device_requests WHERE expires_at > ?`, now) >= MAX_PENDING_DEVICE_REQUESTS
    ) {
      throw new AuthError(429, "slow_down", "too many sign-in requests are waiting; retry shortly");
    }
    const deviceCode = randomSecret(32);
    const hash = await sha256Hex(deviceCode);
    const interval = info.kind === "cli" ? CLI_POLL_INTERVAL_S : BROWSER_POLL_INTERVAL_S;
    const expiresAt = now + DEVICE_REQUEST_TTL_MS;
    for (let attempt = 0; ; attempt++) {
      const userCode = generateUserCode();
      if (this.rows(`SELECT 1 FROM auth_device_requests WHERE user_code = ?`, userCode).length > 0) {
        if (attempt < 5) continue;
        throw new AuthError(503, "try_again", "could not allocate a code; retry");
      }
      this.sql.exec(
        `INSERT INTO auth_device_requests (id, device_code_hash, user_code, kind, device_name, device_os, device_arch, cli_version,
                                           user_agent, ip, country, client_key, network_key, status, approved_by, poll_interval_s,
                                           last_polled_at, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL, ?, ?)`,
        newId("dev"),
        hash,
        userCode,
        info.kind,
        clip(info.deviceName, 64) ?? (info.kind === "cli" ? "clanker-drive CLI" : "Browser"),
        clip(info.deviceOs, 32),
        clip(info.deviceArch, 32),
        clip(info.cliVersion, 32),
        clip(client.userAgent, 256),
        clip(client.ip, 64),
        clip(client.country, 8),
        key,
        network,
        interval,
        now,
        expiresAt,
      );
      return { deviceCode, userCode, expiresIn: Math.floor(DEVICE_REQUEST_TTL_MS / 1000), interval };
    }
  }

  private toRequestView(r: Record<string, unknown>): DeviceRequestView {
    return {
      userCode: String(r.user_code),
      kind: r.kind === "browser" ? "browser" : "cli",
      deviceName: String(r.device_name),
      deviceOs: (r.device_os as string | null) ?? null,
      deviceArch: (r.device_arch as string | null) ?? null,
      cliVersion: (r.cli_version as string | null) ?? null,
      userAgent: (r.user_agent as string | null) ?? null,
      ip: (r.ip as string | null) ?? null,
      country: (r.country as string | null) ?? null,
      createdAt: num(r.created_at),
      expiresAt: num(r.expires_at),
    };
  }

  /** What's asking for access. Only pending, unexpired requests are visible. */
  lookupDeviceRequest(userCode: unknown, now: number): DeviceRequestView | null {
    const code = normalizeUserCode(userCode);
    if (!code) return null;
    const r = this.one(`SELECT * FROM auth_device_requests WHERE user_code = ? AND status = 'pending' AND expires_at > ?`, code, now);
    return r ? this.toRequestView(r) : null;
  }

  /** pending → approved (once). Returns the request, or null if it's gone, expired or already handled. */
  approveDeviceRequest(userCode: unknown, personId: string, now: number): DeviceRequestView | null {
    const code = normalizeUserCode(userCode);
    if (!code) return null;
    return this.sql.transaction(() => {
      // Refuse up front rather than consume the approval and fail when the CLI collects its token.
      const kind = this.one(`SELECT kind FROM auth_device_requests WHERE user_code = ? AND status = 'pending'`, code)?.kind;
      if (kind === "cli" && this.count(`SELECT COUNT(*) AS n FROM auth_device_tokens WHERE person_id = ?`, personId) >= MAX_DEVICE_TOKENS_PER_PERSON) {
        throw new AuthError(400, "device_limit_reached", `At most ${MAX_DEVICE_TOKENS_PER_PERSON} CLI devices can be signed in. Revoke one in Settings first.`);
      }
      const r = this.one(
        `UPDATE auth_device_requests SET status = 'approved', approved_by = ?
         WHERE user_code = ? AND status = 'pending' AND expires_at > ? RETURNING *`,
        personId,
        code,
        now,
      );
      return r ? this.toRequestView(r) : null;
    });
  }

  /** pending → denied. */
  denyDeviceRequest(userCode: unknown, now: number): boolean {
    const code = normalizeUserCode(userCode);
    if (!code) return false;
    return (
      this.rows(
        `UPDATE auth_device_requests SET status = 'denied' WHERE user_code = ? AND status = 'pending' AND expires_at > ? RETURNING id`,
        code,
        now,
      ).length === 1
    );
  }

  /**
   * One poll by the device holding device_code. An approved request is consumed here (the row is
   * deleted in the same statement), so exactly one poll ever gets "approved". A request started as
   * one kind can't be redeemed as the other.
   */
  async pollDeviceRequest(deviceCode: unknown, kind: DeviceKind, now: number): Promise<PollResult> {
    if (typeof deviceCode !== "string" || deviceCode.length < 20 || deviceCode.length > 128) return { status: "expired" };
    const hash = await sha256Hex(deviceCode);
    return this.sql.transaction((): PollResult => {
      const r = this.one(`SELECT * FROM auth_device_requests WHERE device_code_hash = ? AND kind = ?`, hash, kind);
      if (!r || num(r.expires_at) <= now) return { status: "expired" };
      if (r.status === "denied") return { status: "denied" };
      if (r.status === "pending") {
        const last = r.last_polled_at === null || r.last_polled_at === undefined ? null : num(r.last_polled_at);
        this.sql.exec(`UPDATE auth_device_requests SET last_polled_at = ? WHERE id = ?`, now, r.id);
        if (last !== null && now - last < num(r.poll_interval_s) * 1000 - POLL_TOLERANCE_MS) return { status: "slow_down" };
        return { status: "pending" };
      }
      const taken = this.one(`DELETE FROM auth_device_requests WHERE id = ? AND status = 'approved' RETURNING *`, r.id);
      if (!taken || !taken.approved_by) return { status: "expired" };
      return { status: "approved", personId: String(taken.approved_by), request: this.toRequestView(taken) };
    });
  }

  // ---------------------------------------------------------------------------
  // CLI device tokens
  // ---------------------------------------------------------------------------

  async issueDeviceToken(personId: string, req: DeviceRequestView, now: number): Promise<{ id: string; token: string }> {
    const token = `${DEVICE_TOKEN_PREFIX}${randomSecret(32)}`;
    const hash = await sha256Hex(token);
    const id = newId("tok");
    this.sql.transaction(() => {
      if (this.count(`SELECT COUNT(*) AS n FROM auth_device_tokens WHERE person_id = ?`, personId) >= MAX_DEVICE_TOKENS_PER_PERSON) {
        throw new AuthError(400, "device_limit_reached", `at most ${MAX_DEVICE_TOKENS_PER_PERSON} CLI devices can be signed in; revoke one first`);
      }
      this.sql.exec(
        `INSERT INTO auth_device_tokens (id, person_id, token_hash, name, device_os, device_arch, cli_version, ip, country, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        id,
        personId,
        hash,
        req.deviceName,
        req.deviceOs,
        req.deviceArch,
        req.cliVersion,
        req.ip,
        req.country,
        now,
      );
    });
    return { id, token };
  }

  listDeviceTokens(personId: string) {
    return this.rows(
      `SELECT id, name, device_os, device_arch, cli_version, ip, country, created_at, last_used_at
       FROM auth_device_tokens WHERE person_id = ? ORDER BY created_at DESC`,
      personId,
    ).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      deviceOs: (r.device_os as string | null) ?? null,
      deviceArch: (r.device_arch as string | null) ?? null,
      cliVersion: (r.cli_version as string | null) ?? null,
      ip: (r.ip as string | null) ?? null,
      country: (r.country as string | null) ?? null,
      createdAt: num(r.created_at),
      lastUsedAt: r.last_used_at === null || r.last_used_at === undefined ? null : num(r.last_used_at),
    }));
  }

  /** Revokes a CLI device token; returns its hash so open WebSockets using it can be closed. */
  revokeDeviceToken(personId: string, id: string): string | null {
    const r = this.one<{ token_hash: string }>(
      `DELETE FROM auth_device_tokens WHERE id = ? AND person_id = ? RETURNING token_hash`,
      id,
      personId,
    );
    return r ? String(r.token_hash) : null;
  }

  revokeDeviceTokenByHash(hash: string): boolean {
    return this.rows(`DELETE FROM auth_device_tokens WHERE token_hash = ? RETURNING id`, hash).length === 1;
  }
}

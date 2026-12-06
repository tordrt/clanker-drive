// Bearer-token auth backed by the CLANKER_DRIVE_TOKENS Worker secret. Pure; unit-testable.

export type Scope = "ro" | "rw";

export interface Principal {
  label: string;
  scope: Scope;
  tokenHash: string;
}

export interface TokenEntry {
  token: string;
  label: string;
  scope: Scope;
}

/**
 * Parse CLANKER_DRIVE_TOKENS. Accepted shapes:
 *   {"<token>": {"label": "laptop", "scope": "rw"}, ...}
 *   [{"token": "<token>", "label": "laptop", "scope": "rw"}, ...]
 * Invalid entries are dropped; an unparsable secret yields no tokens (fail closed).
 */
export function parseTokens(raw: string | undefined): TokenEntry[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  const entries: TokenEntry[] = [];
  const push = (token: unknown, v: unknown) => {
    if (typeof token !== "string" || token.length < 16 || !v || typeof v !== "object") return;
    const { label, scope } = v as Record<string, unknown>;
    if (typeof label !== "string" || !label || (scope !== "ro" && scope !== "rw")) return;
    entries.push({ token, label, scope });
  };
  if (Array.isArray(data)) for (const e of data) push((e as Record<string, unknown>)?.token, e);
  else if (data && typeof data === "object") for (const [k, v] of Object.entries(data)) push(k, v);
  return entries;
}

export async function sha256Bytes(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(s: string): Promise<string> {
  return bytesToHex(await sha256Bytes(s));
}

/** Constant-time comparison of two equal-length byte arrays. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Resolve the Authorization header to a principal. Hashes both sides to fixed
 * length and compares every configured token without early exit.
 */
export async function authenticate(header: string | null, tokens: TokenEntry[]): Promise<Principal | null> {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  if (!m || tokens.length === 0) return null;
  const presented = await sha256Bytes(m[1]);
  const presentedHex = bytesToHex(presented);
  let found: Principal | null = null;
  for (const t of tokens) {
    const ok = timingSafeEqual(presented, await sha256Bytes(t.token));
    if (ok && !found) found = { label: t.label, scope: t.scope, tokenHash: presentedHex };
  }
  return found;
}

/** Build a set of valid token SHA-256 hashes (used to detect revoked hibernated WebSockets). */
export async function validTokenHashes(raw: string | undefined): Promise<Set<string>> {
  const tokens = parseTokens(raw);
  const hashes = new Set<string>();
  for (const t of tokens) hashes.add(await sha256Hex(t.token));
  return hashes;
}

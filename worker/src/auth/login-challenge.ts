// Stateless passkey sign-in challenges, shared with hosts through "clanker-drive/auth".
//
// A challenge is base64url(16 random bytes ‖ 8-byte big-endian expiry in ms ‖ first 16 bytes of an
// HMAC-SHA-256 over the first 24). Nothing is written when one is issued, so strangers asking for challenges
// can't fill a table or crowd out a real sign-in. Single use is the caller's: once a passkey assertion over
// the challenge verifies, record its hash until the expiry check() returned, and refuse it if already recorded.
//
// WebCrypto only. The HMAC key is kept wherever the host likes, through LoginChallengeKeyStore.

import { base64UrlDecode, base64UrlEncode, constantTimeEqual } from "./webauthn.ts";

export const LOGIN_CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** Length of an encoded challenge: base64url of 40 bytes, no padding. */
export const LOGIN_CHALLENGE_LENGTH = 54;

/** Where the challenge HMAC key lives. Either method may be synchronous (Durable Object SQLite) or not (D1). */
export interface LoginChallengeKeyStore {
  /** The stored key (base64url text, as newLoginChallengeKey makes), or null if none was stored yet. */
  readKey(): string | null | undefined | Promise<string | null | undefined>;
  /** Stores this key unless one is already stored: the first writer wins, and readKey is asked again after. */
  insertKeyIfMissing(key: string): void | Promise<unknown>;
}

/** A fresh HMAC key: base64url of 32 random bytes. */
export function newLoginChallengeKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

/**
 * The expiry encoded in a challenge, without checking its MAC. Only meaningful for a challenge that
 * LoginChallenges.check accepted (which returns the same value); null if it isn't shaped like one.
 */
export function loginChallengeExpiry(challenge: string): number | null {
  if (challenge.length !== LOGIN_CHALLENGE_LENGTH) return null;
  try {
    const bytes = base64UrlDecode(challenge, 40);
    if (bytes.length !== 40) return null;
    return Number(new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(16));
  } catch {
    return null;
  }
}

/** Issues and checks sign-in challenges with the key from a LoginChallengeKeyStore (read once, then cached). */
export class LoginChallenges {
  private key: Promise<CryptoKey> | null = null;
  private readonly keys: LoginChallengeKeyStore;
  private readonly ttlMs: number;

  constructor(keys: LoginChallengeKeyStore, opts: { ttlMs?: number } = {}) {
    this.keys = keys;
    this.ttlMs = opts.ttlMs ?? LOGIN_CHALLENGE_TTL_MS;
  }

  private async loadKey(): Promise<CryptoKey> {
    let raw = await this.keys.readKey();
    if (!raw) {
      await this.keys.insertKeyIfMissing(newLoginChallengeKey());
      raw = await this.keys.readKey();
    }
    if (!raw) throw new Error("login challenge key is missing");
    return crypto.subtle.importKey("raw", base64UrlDecode(String(raw), 64), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  }

  private cryptoKey(): Promise<CryptoKey> {
    if (!this.key) {
      const key = this.loadKey();
      this.key = key;
      // A failed load (storage hiccup) is retried on the next call instead of being cached.
      key.catch(() => {
        if (this.key === key) this.key = null;
      });
    }
    return this.key;
  }

  private async mac(data: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.sign("HMAC", await this.cryptoKey(), data)).slice(0, 16);
  }

  /** A fresh challenge, valid for the TTL (LOGIN_CHALLENGE_TTL_MS unless given). */
  async issue(now: number): Promise<string> {
    const data = new Uint8Array(24);
    crypto.getRandomValues(data.subarray(0, 16));
    new DataView(data.buffer).setBigUint64(16, BigInt(now + this.ttlMs));
    const out = new Uint8Array(40);
    out.set(data);
    out.set(await this.mac(data), 24);
    return base64UrlEncode(out);
  }

  /**
   * The expiry of an unexpired challenge this key issued, or null if it's forged, malformed or expired.
   * Says nothing about whether it was already used: the caller records that.
   */
  async check(challenge: unknown, now: number): Promise<number | null> {
    if (typeof challenge !== "string" || challenge.length !== LOGIN_CHALLENGE_LENGTH) return null;
    let bytes: Uint8Array;
    try {
      bytes = base64UrlDecode(challenge, 40);
    } catch {
      return null;
    }
    if (bytes.length !== 40 || base64UrlEncode(bytes) !== challenge) return null;
    const data = bytes.slice(0, 24);
    if (!constantTimeEqual(await this.mac(data), bytes.slice(24))) return null;
    const expiresAt = Number(new DataView(data.buffer).getBigUint64(16));
    return expiresAt > now ? expiresAt : null;
  }
}

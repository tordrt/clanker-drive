/**
 * Self-contained WebAuthn (Passkey) registration & authentication verifier
 * using standard WebCrypto (works in Cloudflare Workers and Node.js 20+).
 *
 * Supports ES256 (-7, P-256), RS256 (-257, RSASSA-PKCS1-v1_5), and EdDSA (-8, Ed25519).
 *
 * Ported from clanker-drive-cloud (worker/src/lib/webauthn.ts). Changes since the port, worth taking back:
 * - authenticatorData must not carry trailing bytes unless the extensions (ED) flag is set;
 * - the backup-state (BS) flag without backup-eligible (BE) is rejected, as the spec requires;
 * - rawId, when sent, must equal id.
 */

export const COSE_ALG_ES256 = -7;
export const COSE_ALG_RS256 = -257;
export const COSE_ALG_EDDSA = -8;

export const SUPPORTED_PUBKEY_ALGS = [
  { type: "public-key" as const, alg: COSE_ALG_ES256 },
  { type: "public-key" as const, alg: COSE_ALG_RS256 },
  { type: "public-key" as const, alg: COSE_ALG_EDDSA },
];

export class WebAuthnError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const MAX_CLIENT_DATA_BYTES = 4096;
const MAX_AUTH_DATA_BYTES = 4096;
const MAX_ATTESTATION_BYTES = 16384;
const MAX_SIGNATURE_BYTES = 1024;
const MAX_CBOR_NODES = 256;

export function base64UrlDecode(str: string, maxBytes?: number): Uint8Array {
  if (typeof str !== "string" || str.length === 0) {
    throw new WebAuthnError("invalid_encoding", "empty base64url string");
  }
  if (maxBytes !== undefined && str.length > Math.ceil((maxBytes * 4) / 3) + 4) {
    throw new WebAuthnError("input_too_large", "WebAuthn field exceeds maximum size");
  }
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  try {
    const binary = atob(normalized + pad);
    if (maxBytes !== undefined && binary.length > maxBytes) {
      throw new WebAuthnError("input_too_large", "WebAuthn field exceeds maximum size");
    }
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch (err) {
    if (err instanceof WebAuthnError) throw err;
    throw new WebAuthnError("invalid_encoding", "invalid base64url string");
  }
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return new Uint8Array(digest);
}

// ---------------------------------------------------------------------------
// Minimal, bounds-checked CBOR decoder (RFC 8949) for attestationObject & COSE
// ---------------------------------------------------------------------------

type CborValue =
  | number
  | boolean
  | null
  | undefined
  | string
  | Uint8Array
  | CborValue[]
  | Map<number | string, CborValue>;

class CborReader {
  private readonly buf: Uint8Array;
  private readonly view: DataView;
  private nodes = 0;
  offset = 0;

  constructor(buf: Uint8Array, startOffset = 0) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.offset = startOffset;
  }

  private need(n: number): void {
    if (this.offset + n > this.buf.length) {
      throw new WebAuthnError("invalid_cbor", "unexpected end of CBOR data");
    }
  }

  private readUint(addl: number): number {
    if (addl < 24) return addl;
    if (addl === 24) {
      this.need(1);
      return this.buf[this.offset++];
    }
    if (addl === 25) {
      this.need(2);
      const v = this.view.getUint16(this.offset, false);
      this.offset += 2;
      return v;
    }
    if (addl === 26) {
      this.need(4);
      const v = this.view.getUint32(this.offset, false);
      this.offset += 4;
      return v;
    }
    if (addl === 27) {
      this.need(8);
      const hi = this.view.getUint32(this.offset, false);
      const lo = this.view.getUint32(this.offset + 4, false);
      this.offset += 8;
      return hi * 2 ** 32 + lo;
    }
    throw new WebAuthnError("invalid_cbor", `unsupported CBOR additional info ${addl}`);
  }

  readValue(depth = 0): CborValue {
    if (depth > 16) throw new WebAuthnError("invalid_cbor", "CBOR nesting too deep");
    if (++this.nodes > MAX_CBOR_NODES) throw new WebAuthnError("invalid_cbor", "CBOR item limit exceeded");
    this.need(1);
    const initial = this.buf[this.offset++];
    const major = initial >> 5;
    const addl = initial & 0x1f;

    switch (major) {
      case 0: // unsigned int
        return this.readUint(addl);
      case 1: // negative int
        return -1 - this.readUint(addl);
      case 2: { // byte string
        const len = this.readUint(addl);
        this.need(len);
        const bytes = this.buf.slice(this.offset, this.offset + len);
        this.offset += len;
        return bytes;
      }
      case 3: { // UTF-8 text string
        const len = this.readUint(addl);
        this.need(len);
        const text = new TextDecoder().decode(this.buf.subarray(this.offset, this.offset + len));
        this.offset += len;
        return text;
      }
      case 4: { // array
        const len = this.readUint(addl);
        const arr: CborValue[] = [];
        for (let i = 0; i < len; i++) {
          arr.push(this.readValue(depth + 1));
        }
        return arr;
      }
      case 5: { // map
        const len = this.readUint(addl);
        const map = new Map<number | string, CborValue>();
        for (let i = 0; i < len; i++) {
          const k = this.readValue(depth + 1);
          const v = this.readValue(depth + 1);
          if (typeof k === "number" || typeof k === "string") {
            if (map.has(k)) {
              throw new WebAuthnError("invalid_cbor", "duplicate key in CBOR map");
            }
            map.set(k, v);
          }
        }
        return map;
      }
      case 6: // tag (unwrap)
        this.readUint(addl);
        return this.readValue(depth + 1);
      case 7: { // simple / float
        if (addl === 20) return false;
        if (addl === 21) return true;
        if (addl === 22) return null;
        if (addl === 23) return undefined;
        if (addl === 25) {
          this.need(2);
          this.offset += 2;
          return 0;
        }
        if (addl === 26) {
          this.need(4);
          const v = this.view.getFloat32(this.offset, false);
          this.offset += 4;
          return v;
        }
        if (addl === 27) {
          this.need(8);
          const v = this.view.getFloat64(this.offset, false);
          this.offset += 8;
          return v;
        }
        throw new WebAuthnError("invalid_cbor", `unsupported CBOR simple value ${addl}`);
      }
      default:
        throw new WebAuthnError("invalid_cbor", `unsupported CBOR major type ${major}`);
    }
  }
}

export function decodeCbor(buf: Uint8Array, startOffset = 0): CborValue {
  return new CborReader(buf, startOffset).readValue();
}

/** Decode one CBOR item and report the offset just past it. */
function decodeCborItem(buf: Uint8Array, startOffset: number): { value: CborValue; end: number } {
  const reader = new CborReader(buf, startOffset);
  const value = reader.readValue();
  return { value, end: reader.offset };
}

// ---------------------------------------------------------------------------
// COSE public key -> JWK + WebCrypto import
// ---------------------------------------------------------------------------

function coseKeyToJwk(cose: Map<number | string, CborValue>): { algorithm: number; jwk: JsonWebKey } {
  const kty = cose.get(1);
  const alg = cose.get(3);

  if (alg === COSE_ALG_ES256 && kty === 2) {
    const crv = cose.get(-1);
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) {
      throw new WebAuthnError("invalid_public_key", "invalid ES256 COSE public key");
    }
    return {
      algorithm: COSE_ALG_ES256,
      jwk: {
        kty: "EC",
        crv: "P-256",
        x: base64UrlEncode(x),
        y: base64UrlEncode(y),
        ext: true,
      },
    };
  }

  if (alg === COSE_ALG_RS256 && kty === 3) {
    const n = cose.get(-1);
    const e = cose.get(-2);
    if (
      !(n instanceof Uint8Array) ||
      !(e instanceof Uint8Array) ||
      n.length < 256 ||
      n[0] === 0 ||
      e.length === 0 ||
      e[0] === 0
    ) {
      throw new WebAuthnError("invalid_public_key", "invalid RS256 COSE public key (minimum 2048-bit required)");
    }
    return {
      algorithm: COSE_ALG_RS256,
      jwk: {
        kty: "RSA",
        n: base64UrlEncode(n),
        e: base64UrlEncode(e),
        ext: true,
      },
    };
  }

  if (alg === COSE_ALG_EDDSA && kty === 1) {
    const crv = cose.get(-1);
    const x = cose.get(-2);
    if (crv !== 6 || !(x instanceof Uint8Array) || x.length !== 32) {
      throw new WebAuthnError("invalid_public_key", "invalid Ed25519 COSE public key");
    }
    return {
      algorithm: COSE_ALG_EDDSA,
      jwk: {
        kty: "OKP",
        crv: "Ed25519",
        x: base64UrlEncode(x),
        ext: true,
      },
    };
  }

  throw new WebAuthnError("unsupported_algorithm", `unsupported COSE key algorithm: ${String(alg)}`);
}

async function importPublicKey(jwk: JsonWebKey, algorithm: number): Promise<CryptoKey> {
  if (algorithm === COSE_ALG_ES256) {
    return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  }
  if (algorithm === COSE_ALG_RS256) {
    return crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  }
  if (algorithm === COSE_ALG_EDDSA) {
    return crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
  }
  throw new WebAuthnError("unsupported_algorithm", `unsupported algorithm ${algorithm}`);
}

/**
 * Convert an ASN.1 DER-encoded ECDSA signature (SEQUENCE { INTEGER r, INTEGER s })
 * into the fixed 64-byte IEEE P1363 format (r || s) required by WebCrypto ECDSA P-256.
 */
export function derEcdsaToRaw(der: Uint8Array, coordBytes = 32): Uint8Array {
  let offset = 0;
  if (der.length < 8 || der[offset++] !== 0x30) {
    throw new WebAuthnError("invalid_signature", "ECDSA signature is not an ASN.1 SEQUENCE");
  }
  let seqLen = der[offset++];
  if (seqLen & 0x80) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes === 0 || lenBytes > 2 || offset + lenBytes > der.length) {
      throw new WebAuthnError("invalid_signature", "invalid ASN.1 SEQUENCE length");
    }
    seqLen = 0;
    for (let i = 0; i < lenBytes; i++) {
      seqLen = (seqLen << 8) | der[offset++];
    }
    if (seqLen < 0x80 || (lenBytes === 2 && seqLen < 0x100)) {
      throw new WebAuthnError("invalid_signature", "non-canonical ASN.1 SEQUENCE length");
    }
  }
  if (offset + seqLen !== der.length) {
    throw new WebAuthnError("invalid_signature", "ASN.1 SEQUENCE length mismatch");
  }

  const readInteger = (): Uint8Array => {
    if (offset + 2 > der.length || der[offset++] !== 0x02) {
      throw new WebAuthnError("invalid_signature", "expected ASN.1 INTEGER");
    }
    const len = der[offset++];
    if (len === 0 || (len & 0x80) !== 0 || offset + len > der.length) {
      throw new WebAuthnError("invalid_signature", "invalid ASN.1 INTEGER length");
    }
    let slice = der.subarray(offset, offset + len);
    offset += len;
    // Reject negative integers (unsigned ECDSA r/s must have high bit 0 or a single 0x00 sign pad)
    if (slice[0] & 0x80) {
      throw new WebAuthnError("invalid_signature", "negative ASN.1 INTEGER in ECDSA signature");
    }
    // Enforce minimal DER integer encoding: leading 0x00 is only valid when the next byte has its high bit set
    if (slice.length > 1 && slice[0] === 0x00) {
      if ((slice[1] & 0x80) === 0) {
        throw new WebAuthnError("invalid_signature", "non-canonical leading zero in ASN.1 INTEGER");
      }
      slice = slice.subarray(1);
    }
    if (slice.length > coordBytes) {
      throw new WebAuthnError("invalid_signature", "ECDSA coordinate exceeds curve size");
    }
    const padded = new Uint8Array(coordBytes);
    padded.set(slice, coordBytes - slice.length);
    return padded;
  };

  const r = readInteger();
  const s = readInteger();
  if (offset !== der.length) {
    throw new WebAuthnError("invalid_signature", "trailing bytes in ASN.1 ECDSA signature");
  }

  const out = new Uint8Array(coordBytes * 2);
  out.set(r, 0);
  out.set(s, coordBytes);
  return out;
}

// ---------------------------------------------------------------------------
// ClientDataJSON & AuthenticatorData validation
// ---------------------------------------------------------------------------

interface ClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin?: boolean;
}

function parseAndVerifyClientData(
  clientDataJSONB64: string,
  expectedType: "webauthn.create" | "webauthn.get",
  expectedChallenge: string,
  expectedOrigins: Set<string>,
): { raw: Uint8Array; parsed: ClientData } {
  const raw = base64UrlDecode(clientDataJSONB64, MAX_CLIENT_DATA_BYTES);
  let parsed: ClientData;
  try {
    const decoded: unknown = JSON.parse(new TextDecoder().decode(raw));
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      throw new WebAuthnError("invalid_client_data", "clientDataJSON must be a JSON object");
    }
    parsed = decoded as ClientData;
  } catch (err) {
    if (err instanceof WebAuthnError) throw err;
    throw new WebAuthnError("invalid_client_data", "clientDataJSON is not valid JSON");
  }

  if (parsed.type !== expectedType) {
    throw new WebAuthnError("invalid_client_data", `unexpected clientData type: ${String(parsed.type)}`);
  }
  if (typeof parsed.challenge !== "string") {
    throw new WebAuthnError("invalid_client_data", "missing challenge in clientDataJSON");
  }
  const enc = new TextEncoder();
  if (!constantTimeEqual(enc.encode(parsed.challenge), enc.encode(expectedChallenge))) {
    throw new WebAuthnError("challenge_mismatch", "WebAuthn challenge mismatch");
  }
  if (typeof parsed.origin !== "string" || !expectedOrigins.has(parsed.origin)) {
    throw new WebAuthnError("origin_mismatch", `WebAuthn origin not allowed: ${String(parsed.origin)}`);
  }
  if (parsed.crossOrigin === true) {
    throw new WebAuthnError("origin_mismatch", "cross-origin WebAuthn requests are not allowed");
  }

  return { raw, parsed };
}

interface ParsedAuthData {
  rpIdHash: Uint8Array;
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  backupEligible: boolean;
  backedUp: boolean;
  attestedCredentialData: boolean;
  signCount: number;
  credentialId?: Uint8Array;
  cosePublicKey?: Map<number | string, CborValue>;
}

function parseAuthenticatorData(authData: Uint8Array): ParsedAuthData {
  if (authData.length < 37) {
    throw new WebAuthnError("invalid_auth_data", "authenticatorData too short");
  }
  const rpIdHash = authData.subarray(0, 32);
  const flags = authData[32];
  const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const signCount = view.getUint32(33, false);

  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const backupEligible = (flags & 0x08) !== 0;
  const backedUp = (flags & 0x10) !== 0;
  const attestedCredentialData = (flags & 0x40) !== 0;
  const hasExtensions = (flags & 0x80) !== 0;
  if (backedUp && !backupEligible) {
    throw new WebAuthnError("invalid_auth_data", "backup state set on a credential that is not backup eligible");
  }

  let credentialId: Uint8Array | undefined;
  let cosePublicKey: Map<number | string, CborValue> | undefined;

  if (attestedCredentialData) {
    // 37 + 16 (aaguid) + 2 (credIdLen) = 55 bytes minimum
    if (authData.length < 55) {
      throw new WebAuthnError("invalid_auth_data", "attested credential data truncated");
    }
    const credIdLen = view.getUint16(53, false);
    const credIdEnd = 55 + credIdLen;
    if (credIdLen === 0 || credIdEnd >= authData.length) {
      throw new WebAuthnError("invalid_auth_data", "invalid credentialId length");
    }
    credentialId = authData.slice(55, credIdEnd);
    const { value: decoded, end } = decodeCborItem(authData, credIdEnd);
    if (!(decoded instanceof Map)) {
      throw new WebAuthnError("invalid_public_key", "COSE public key must be a CBOR map");
    }
    if (!hasExtensions && end !== authData.length) {
      throw new WebAuthnError("invalid_auth_data", "trailing bytes after attested credential data");
    }
    cosePublicKey = decoded;
  } else if (!hasExtensions && authData.length !== 37) {
    throw new WebAuthnError("invalid_auth_data", "trailing bytes in authenticatorData");
  }

  return {
    rpIdHash,
    flags,
    userPresent,
    userVerified,
    backupEligible,
    backedUp,
    attestedCredentialData,
    signCount,
    credentialId,
    cosePublicKey,
  };
}

// ---------------------------------------------------------------------------
// Public verification APIs
// ---------------------------------------------------------------------------

export interface RegistrationCredentialJSON {
  id: string;
  rawId?: string;
  type: "public-key";
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
}

export interface VerifiedRegistration {
  credentialId: string;
  publicKeyJwk: JsonWebKey;
  algorithm: number;
  signCount: number;
  backupEligible: boolean;
  backedUp: boolean;
  transports: string[];
}

export async function verifyRegistrationResponse(opts: {
  credential: RegistrationCredentialJSON;
  expectedChallenge: string;
  expectedOrigins: Set<string>;
  expectedRpId: string;
}): Promise<VerifiedRegistration> {
  const { credential, expectedChallenge, expectedOrigins, expectedRpId } = opts;
  if (!credential || credential.type !== "public-key" || !credential.response) {
    throw new WebAuthnError("invalid_credential", "invalid WebAuthn registration credential");
  }

  parseAndVerifyClientData(
    credential.response.clientDataJSON,
    "webauthn.create",
    expectedChallenge,
    expectedOrigins,
  );

  const attestationBytes = base64UrlDecode(credential.response.attestationObject, MAX_ATTESTATION_BYTES);
  const attestationObj = decodeCbor(attestationBytes);
  if (!(attestationObj instanceof Map)) {
    throw new WebAuthnError("invalid_attestation", "attestationObject must be a CBOR map");
  }
  const authDataBytes = attestationObj.get("authData");
  if (!(authDataBytes instanceof Uint8Array)) {
    throw new WebAuthnError("invalid_attestation", "attestationObject missing authData");
  }

  const authData = parseAuthenticatorData(authDataBytes);
  const expectedRpIdHash = await sha256(new TextEncoder().encode(expectedRpId));
  if (!constantTimeEqual(authData.rpIdHash, expectedRpIdHash)) {
    throw new WebAuthnError("rp_id_mismatch", "RP ID hash mismatch");
  }
  if (!authData.userPresent) {
    throw new WebAuthnError("user_not_present", "authenticator did not confirm user presence");
  }
  if (!authData.userVerified) {
    throw new WebAuthnError("user_not_verified", "authenticator did not confirm user verification");
  }
  if (!authData.attestedCredentialData || !authData.credentialId || !authData.cosePublicKey) {
    throw new WebAuthnError("missing_credential_data", "registration missing attested credential data");
  }

  const credentialId = base64UrlEncode(authData.credentialId);
  if (typeof credential.rawId === "string" && credential.rawId !== credential.id) {
    throw new WebAuthnError("credential_id_mismatch", "credential.rawId does not match credential.id");
  }
  if (typeof credential.id === "string" && credential.id !== credentialId) {
    throw new WebAuthnError("credential_id_mismatch", "credential.id does not match attested credentialId");
  }
  const { algorithm, jwk } = coseKeyToJwk(authData.cosePublicKey);

  // Validate key imports cleanly into WebCrypto
  await importPublicKey(jwk, algorithm);

  const transports = Array.isArray(credential.response.transports)
    ? credential.response.transports.filter((t): t is string => typeof t === "string").slice(0, 8)
    : [];

  return {
    credentialId,
    publicKeyJwk: jwk,
    algorithm,
    signCount: authData.signCount,
    backupEligible: authData.backupEligible,
    backedUp: authData.backedUp,
    transports,
  };
}

export interface AuthenticationCredentialJSON {
  id: string;
  rawId?: string;
  type: "public-key";
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string | null;
  };
}

export interface StoredPasskey {
  credentialId: string;
  publicKeyJwk: JsonWebKey;
  algorithm: number;
  signCount: number;
}

export interface VerifiedAuthentication {
  newSignCount: number;
  backupEligible: boolean;
  backedUp: boolean;
}

export async function verifyAuthenticationResponse(opts: {
  credential: AuthenticationCredentialJSON;
  expectedChallenge: string;
  expectedOrigins: Set<string>;
  expectedRpId: string;
  expectedUserHandle?: string;
  stored: StoredPasskey;
}): Promise<VerifiedAuthentication> {
  const { credential, expectedChallenge, expectedOrigins, expectedRpId, expectedUserHandle, stored } = opts;
  if (!credential || credential.type !== "public-key" || !credential.response) {
    throw new WebAuthnError("invalid_credential", "invalid WebAuthn authentication credential");
  }
  if (credential.id !== stored.credentialId) {
    throw new WebAuthnError("credential_id_mismatch", "credential.id does not match stored credential");
  }
  if (typeof credential.rawId === "string" && credential.rawId !== credential.id) {
    throw new WebAuthnError("credential_id_mismatch", "credential.rawId does not match credential.id");
  }
  if (expectedUserHandle && typeof credential.response.userHandle === "string" && credential.response.userHandle.length > 0) {
    const enc = new TextEncoder();
    if (!constantTimeEqual(enc.encode(credential.response.userHandle), enc.encode(expectedUserHandle))) {
      throw new WebAuthnError("user_handle_mismatch", "credential userHandle does not match account");
    }
  }

  const { raw: clientDataRaw } = parseAndVerifyClientData(
    credential.response.clientDataJSON,
    "webauthn.get",
    expectedChallenge,
    expectedOrigins,
  );

  const authDataBytes = base64UrlDecode(credential.response.authenticatorData, MAX_AUTH_DATA_BYTES);
  const authData = parseAuthenticatorData(authDataBytes);

  const expectedRpIdHash = await sha256(new TextEncoder().encode(expectedRpId));
  if (!constantTimeEqual(authData.rpIdHash, expectedRpIdHash)) {
    throw new WebAuthnError("rp_id_mismatch", "RP ID hash mismatch");
  }
  if (!authData.userPresent) {
    throw new WebAuthnError("user_not_present", "authenticator did not confirm user presence");
  }
  if (!authData.userVerified) {
    throw new WebAuthnError("user_not_verified", "authenticator did not confirm user verification");
  }

  // Clone detection per WebAuthn spec: synced passkeys report 0/0, hardware keys strictly increment.
  if ((stored.signCount > 0 || authData.signCount > 0) && authData.signCount <= stored.signCount) {
    throw new WebAuthnError("sign_count_rollback", "authenticator sign counter did not advance");
  }

  const clientDataHash = await sha256(clientDataRaw);
  const signedData = new Uint8Array(authDataBytes.length + clientDataHash.length);
  signedData.set(authDataBytes, 0);
  signedData.set(clientDataHash, authDataBytes.length);

  const rawSig = base64UrlDecode(credential.response.signature, MAX_SIGNATURE_BYTES);
  const cryptoKey = await importPublicKey(stored.publicKeyJwk, stored.algorithm);

  let valid = false;
  if (stored.algorithm === COSE_ALG_ES256) {
    const p1363Sig = derEcdsaToRaw(rawSig, 32);
    valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      cryptoKey,
      p1363Sig as BufferSource,
      signedData as BufferSource,
    );
  } else if (stored.algorithm === COSE_ALG_RS256) {
    valid = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      cryptoKey,
      rawSig as BufferSource,
      signedData as BufferSource,
    );
  } else if (stored.algorithm === COSE_ALG_EDDSA) {
    valid = await crypto.subtle.verify(
      { name: "Ed25519" },
      cryptoKey,
      rawSig as BufferSource,
      signedData as BufferSource,
    );
  }

  if (!valid) {
    throw new WebAuthnError("invalid_signature", "passkey signature verification failed");
  }

  return {
    newSignCount: authData.signCount,
    backupEligible: authData.backupEligible,
    backedUp: authData.backedUp,
  };
}

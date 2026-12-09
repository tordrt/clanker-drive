// A software WebAuthn authenticator for tests: builds the same attestation / assertion bytes a
// browser hands back, signed with a real ES256 or Ed25519 key.
import crypto from "node:crypto";

export const b64u = (buf) => Buffer.from(buf).toString("base64url");
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest();

// --- minimal CBOR encoder (ints, byte/text strings, maps) ----------------------------------------
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}
export function cbor(v) {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") {
    const b = Buffer.from(v, "utf8");
    return Buffer.concat([head(3, b.length), b]);
  }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  if (v instanceof Map) {
    const parts = [head(5, v.size)];
    for (const [k, val] of v) parts.push(cbor(k), cbor(val));
    return Buffer.concat(parts);
  }
  throw new Error(`cbor: unsupported ${typeof v}`);
}

export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
export const FLAG_BE = 0x08;
export const FLAG_BS = 0x10;
export const FLAG_AT = 0x40;
export const FLAG_ED = 0x80;

export class SoftAuthenticator {
  constructor({ alg = "ES256", rpId = "drive.example", origin = "https://drive.example", counter = 0 } = {}) {
    this.alg = alg;
    this.rpId = rpId;
    this.origin = origin;
    this.counter = counter;
    this.credentialId = crypto.randomBytes(16);
    this.userHandle = null;
    if (alg === "ES256") {
      this.keys = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
      const jwk = this.keys.publicKey.export({ format: "jwk" });
      this.cose = new Map([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x, "base64url")],
        [-3, Buffer.from(jwk.y, "base64url")],
      ]);
    } else if (alg === "EdDSA") {
      this.keys = crypto.generateKeyPairSync("ed25519");
      const jwk = this.keys.publicKey.export({ format: "jwk" });
      this.cose = new Map([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, Buffer.from(jwk.x, "base64url")],
      ]);
    } else throw new Error(alg);
  }

  get id() {
    return b64u(this.credentialId);
  }

  authData({ flags = FLAG_UP | FLAG_UV, attested = false, rpId = this.rpId, trailing } = {}) {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter >>> 0, 0);
    const parts = [sha256(rpId), Buffer.from([flags | (attested ? FLAG_AT : 0)]), count];
    if (attested) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(this.credentialId.length, 0);
      parts.push(Buffer.alloc(16), len, this.credentialId, cbor(this.cose));
    }
    if (trailing) parts.push(trailing);
    return Buffer.concat(parts);
  }

  clientData(type, challenge, over = {}) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false, ...over }));
  }

  /** navigator.credentials.create() result, JSON-encoded the way web/src/lib/webauthn.ts sends it. */
  register(options, over = {}) {
    if (options?.user?.id) this.userHandle = options.user.id;
    const authData = this.authData({ attested: true, flags: over.flags, rpId: over.rpId, trailing: over.trailing });
    const att = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    return {
      id: over.id ?? this.id,
      rawId: over.rawId ?? this.id,
      type: "public-key",
      response: {
        clientDataJSON: b64u(this.clientData("webauthn.create", over.challenge ?? options.challenge, over.clientData)),
        attestationObject: b64u(att),
        transports: ["internal"],
      },
    };
  }

  /** navigator.credentials.get() result. Bumps the counter unless the authenticator keeps it at 0. */
  assert(options, over = {}) {
    if (this.counter > 0 || over.bump) this.counter += 1;
    if (over.counter !== undefined) this.counter = over.counter;
    const authData = this.authData({ flags: over.flags, rpId: over.rpId, trailing: over.trailing });
    const clientDataJSON = this.clientData("webauthn.get", over.challenge ?? options.challenge, over.clientData);
    const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
    let sig =
      this.alg === "ES256"
        ? crypto.sign("sha256", signed, this.keys.privateKey)
        : crypto.sign(null, signed, this.keys.privateKey);
    if (over.corruptSignature) {
      sig = Buffer.from(sig);
      sig[sig.length - 1] ^= 1;
    }
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: b64u(clientDataJSON),
        authenticatorData: b64u(authData),
        signature: b64u(sig),
        userHandle: over.userHandle !== undefined ? over.userHandle : this.userHandle,
      },
    };
  }
}

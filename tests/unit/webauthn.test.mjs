import assert from "node:assert/strict";
import test from "node:test";
import {
  WebAuthnError,
  decodeCbor,
  derEcdsaToRaw,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "../../worker/src/auth/webauthn.ts";
import { FLAG_BS, FLAG_ED, FLAG_UP, FLAG_UV, SoftAuthenticator, b64u, cbor } from "./helpers/soft-authenticator.mjs";

const ORIGIN = "https://drive.example";
const RP_ID = "drive.example";
const origins = new Set([ORIGIN]);
const challenge = () => b64u(Buffer.from(crypto.getRandomValues(new Uint8Array(32))));

async function registered(alg, counter = 0) {
  const auth = new SoftAuthenticator({ alg, counter });
  const ch = challenge();
  const reg = await verifyRegistrationResponse({
    credential: auth.register({ challenge: ch, user: { id: b64u(Buffer.from("per_1")) } }),
    expectedChallenge: ch,
    expectedOrigins: origins,
    expectedRpId: RP_ID,
  });
  const stored = { credentialId: reg.credentialId, publicKeyJwk: reg.publicKeyJwk, algorithm: reg.algorithm, signCount: reg.signCount };
  return { auth, reg, stored };
}

async function rejects(promise, code) {
  await assert.rejects(promise, (e) => e instanceof WebAuthnError && e.code === code, `expected ${code}`);
}

for (const alg of ["ES256", "EdDSA"]) {
  test(`${alg}: registration and authentication round-trip`, async () => {
    const { auth, reg, stored } = await registered(alg);
    assert.equal(reg.credentialId, auth.id);
    assert.equal(reg.algorithm, alg === "ES256" ? -7 : -8);
    assert.deepEqual(reg.transports, ["internal"]);

    const ch = challenge();
    const res = await verifyAuthenticationResponse({
      credential: auth.assert({ challenge: ch }),
      expectedChallenge: ch,
      expectedOrigins: origins,
      expectedRpId: RP_ID,
      expectedUserHandle: b64u(Buffer.from("per_1")),
      stored,
    });
    assert.equal(res.newSignCount, 0);
  });
}

test("registration rejects wrong challenge, origin, RP ID, type, cross-origin, missing UV", async () => {
  const auth = new SoftAuthenticator();
  const ch = challenge();
  const verify = (credential, over = {}) =>
    verifyRegistrationResponse({ credential, expectedChallenge: ch, expectedOrigins: origins, expectedRpId: RP_ID, ...over });

  await rejects(verify(auth.register({ challenge: challenge() })), "challenge_mismatch");
  await rejects(verify(auth.register({ challenge: ch }), { expectedOrigins: new Set(["https://evil.example"]) }), "origin_mismatch");
  await rejects(verify(auth.register({ challenge: ch }, { clientData: { crossOrigin: true } })), "origin_mismatch");
  await rejects(verify(auth.register({ challenge: ch }, { rpId: "evil.example" })), "rp_id_mismatch");
  await rejects(verify(auth.register({ challenge: ch }, { clientData: { type: "webauthn.get" } })), "invalid_client_data");
  await rejects(verify(auth.register({ challenge: ch }, { flags: FLAG_UP })), "user_not_verified");
  await rejects(verify(auth.register({ challenge: ch }, { flags: FLAG_UV })), "user_not_present");
});

test("registration rejects trailing bytes, BS without BE, and id/rawId mismatches", async () => {
  const auth = new SoftAuthenticator();
  const ch = challenge();
  const verify = (credential) =>
    verifyRegistrationResponse({ credential, expectedChallenge: ch, expectedOrigins: origins, expectedRpId: RP_ID });

  await rejects(verify(auth.register({ challenge: ch }, { trailing: Buffer.from([0]) })), "invalid_auth_data");
  await rejects(verify(auth.register({ challenge: ch }, { flags: FLAG_UP | FLAG_UV | FLAG_BS })), "invalid_auth_data");
  await rejects(verify(auth.register({ challenge: ch }, { id: b64u(Buffer.from("other-credential")) })), "credential_id_mismatch");
  await rejects(verify(auth.register({ challenge: ch }, { rawId: b64u(Buffer.from("other-credential")) })), "credential_id_mismatch");
  // Extension data is allowed after the key when the ED flag says so.
  const ok = await verify(auth.register({ challenge: ch }, { flags: FLAG_UP | FLAG_UV | FLAG_ED, trailing: cbor(new Map([["credProtect", 2]])) }));
  assert.equal(ok.credentialId, auth.id);
});

test("authentication rejects tampering, wrong user, and wrong RP", async () => {
  const { auth, stored } = await registered("ES256");
  const ch = challenge();
  const verify = (credential, over = {}) =>
    verifyAuthenticationResponse({
      credential,
      expectedChallenge: ch,
      expectedOrigins: origins,
      expectedRpId: RP_ID,
      expectedUserHandle: b64u(Buffer.from("per_1")),
      stored,
      ...over,
    });

  await rejects(verify(auth.assert({ challenge: ch }, { corruptSignature: true })), "invalid_signature");
  await rejects(verify(auth.assert({ challenge: challenge() })), "challenge_mismatch");
  await rejects(verify(auth.assert({ challenge: ch }, { rpId: "evil.example" })), "rp_id_mismatch");
  await rejects(verify(auth.assert({ challenge: ch }, { userHandle: b64u(Buffer.from("per_2")) })), "user_handle_mismatch");
  await rejects(verify(auth.assert({ challenge: ch }, { flags: FLAG_UP })), "user_not_verified");
  await rejects(verify(auth.assert({ challenge: ch }, { trailing: Buffer.from([1, 2]) })), "invalid_auth_data");
  await rejects(verify(auth.assert({ challenge: ch }), { stored: { ...stored, credentialId: "someone-else" } }), "credential_id_mismatch");
  // A signature from a different key fails even with everything else right.
  const other = await registered("ES256");
  await rejects(verify(other.auth.assert({ challenge: ch }), { stored: { ...other.stored, publicKeyJwk: stored.publicKeyJwk } }), "invalid_signature");
});

test("authentication enforces the signature counter (clone detection)", async () => {
  const { auth, stored } = await registered("ES256", 5);
  const verify = (credential, ch, s) =>
    verifyAuthenticationResponse({ credential, expectedChallenge: ch, expectedOrigins: origins, expectedRpId: RP_ID, stored: s });

  let ch = challenge();
  const first = await verify(auth.assert({ challenge: ch }), ch, stored);
  assert.equal(first.newSignCount, 6);
  const after = { ...stored, signCount: first.newSignCount };

  ch = challenge();
  await rejects(verify(auth.assert({ challenge: ch }, { counter: 6 }), ch, after), "sign_count_rollback");
  ch = challenge();
  await rejects(verify(auth.assert({ challenge: ch }, { counter: 3 }), ch, after), "sign_count_rollback");
  ch = challenge();
  await rejects(verify(auth.assert({ challenge: ch }, { counter: 0 }), ch, after), "sign_count_rollback");
  ch = challenge();
  assert.equal((await verify(auth.assert({ challenge: ch }, { counter: 9 }), ch, after)).newSignCount, 9);
});

test("DER ECDSA signatures are parsed strictly", () => {
  const raw = derEcdsaToRaw(Buffer.from("30080202017f0202017f", "hex"));
  assert.equal(raw.length, 64);
  assert.throws(() => derEcdsaToRaw(Buffer.from("3006020100020100", "hex").subarray(0, 5)), WebAuthnError);
  // Non-minimal leading zero.
  assert.throws(() => derEcdsaToRaw(Buffer.from("30080203000001020101", "hex")), WebAuthnError);
  // Trailing garbage.
  assert.throws(() => derEcdsaToRaw(Buffer.from("300602010102010100", "hex")), WebAuthnError);
});

test("CBOR decoder bounds input", () => {
  assert.throws(() => decodeCbor(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff])), WebAuthnError);
  assert.throws(() => decodeCbor(Buffer.from([0xa2, 0x01, 0x01, 0x01, 0x02])), /duplicate key/);
  let nested = Buffer.from([0x01]);
  for (let i = 0; i < 40; i++) nested = Buffer.concat([Buffer.from([0x81]), nested]);
  assert.throws(() => decodeCbor(nested), /too deep/);
});

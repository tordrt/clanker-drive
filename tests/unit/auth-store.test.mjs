import assert from "node:assert/strict";
import test from "node:test";
import {
  AuthError,
  AuthStore,
  DEVICE_REQUEST_TTL_MS,
  MAX_OPEN_CHALLENGES_PER_PERSON,
  MAX_PENDING_DEVICE_REQUESTS,
  MAX_PENDING_DEVICE_REQUESTS_PER_CLIENT,
  MAX_PENDING_DEVICE_REQUESTS_PER_NETWORK,
  clientKey,
  SESSION_TTL_MS,
  authTablesExist,
  normalizeUserCode,
  sha256Hex,
} from "../../worker/src/auth/store.ts";
import { createAuthSql } from "./helpers/auth-sqlite.mjs";

const T0 = 1_800_000_000_000;

function setup() {
  const sql = createAuthSql();
  const store = new AuthStore(sql);
  const owner = store.ensureOwner("Ada", T0);
  return { sql, store, owner };
}

test("tables are created on first use only, and tables added later appear on existing databases", () => {
  const sql = createAuthSql();
  assert.equal(authTablesExist(sql), false);
  new AuthStore(sql);
  assert.equal(authTablesExist(sql), true);
  new AuthStore(sql); // idempotent
  sql.exec(`DROP TABLE auth_meta`);
  new AuthStore(sql);
  assert.equal(sql.exec(`SELECT 1 FROM sqlite_master WHERE name = 'auth_meta'`).toArray().length, 1);
});

test("user codes normalize what people type", () => {
  assert.equal(normalizeUserCode("abcd-efgh"), "ABCD-EFGH");
  assert.equal(normalizeUserCode(" abcd efgh "), "ABCD-EFGH");
  assert.equal(normalizeUserCode("0OIL-1234"), "0011-1234");
  assert.equal(normalizeUserCode("ABCD-EFG"), null);
  assert.equal(normalizeUserCode("ABCD-EFGU"), null); // U isn't Crockford
  assert.equal(normalizeUserCode(42), null);
  assert.equal(normalizeUserCode("A".repeat(100)), null);
});

test("device flow: pending → approved → consumed exactly once", async () => {
  const { store, owner } = setup();
  const started = await store.startDeviceRequest({ kind: "cli", deviceName: "laptop\u001b[31m", deviceOs: "linux" }, { ip: "203.0.113.9" }, T0);
  assert.match(started.userCode, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(started.interval, 5);

  const view = store.lookupDeviceRequest(started.userCode.toLowerCase(), T0 + 1000);
  assert.equal(view.kind, "cli");
  assert.equal(view.deviceName, "laptop[31m", "control characters are stripped");
  assert.equal(view.ip, "203.0.113.9");

  assert.deepEqual(await store.pollDeviceRequest(started.deviceCode, "cli", T0 + 1000), { status: "pending" });
  assert.deepEqual(await store.pollDeviceRequest(started.deviceCode, "cli", T0 + 2000), { status: "slow_down" });

  assert.ok(store.approveDeviceRequest(started.userCode, owner.id, T0 + 3000));
  assert.equal(store.approveDeviceRequest(started.userCode, owner.id, T0 + 3000), null, "approve is single use");
  assert.equal(store.denyDeviceRequest(started.userCode, T0 + 3000), false, "can't deny after approval");
  assert.equal(store.lookupDeviceRequest(started.userCode, T0 + 3000), null, "no longer pending");

  // The wrong kind can't redeem it (a browser request can't be turned into a CLI token, or vice versa).
  assert.deepEqual(await store.pollDeviceRequest(started.deviceCode, "browser", T0 + 9000), { status: "expired" });

  const res = await store.pollDeviceRequest(started.deviceCode, "cli", T0 + 9000);
  assert.equal(res.status, "approved");
  assert.equal(res.personId, owner.id);
  assert.deepEqual(await store.pollDeviceRequest(started.deviceCode, "cli", T0 + 15000), { status: "expired" }, "consumed");
});

test("device flow: deny, expiry, garbage codes", async () => {
  const { store, owner } = setup();
  const a = await store.startDeviceRequest({ kind: "browser", deviceName: "Firefox on Linux" }, {}, T0);
  assert.equal(a.interval, 3);
  assert.equal(store.denyDeviceRequest(a.userCode, T0 + 1), true);
  assert.equal(store.approveDeviceRequest(a.userCode, owner.id, T0 + 2), null, "denied can't be approved");
  assert.deepEqual(await store.pollDeviceRequest(a.deviceCode, "browser", T0 + 5000), { status: "denied" });

  const b = await store.startDeviceRequest({ kind: "cli", deviceName: "box" }, {}, T0);
  const late = T0 + DEVICE_REQUEST_TTL_MS + 1;
  assert.equal(store.lookupDeviceRequest(b.userCode, late), null);
  assert.equal(store.approveDeviceRequest(b.userCode, owner.id, late), null, "expired can't be approved");
  assert.deepEqual(await store.pollDeviceRequest(b.deviceCode, "cli", late), { status: "expired" });

  // Approved, but the device only comes back after expiry: nothing is issued.
  const c = await store.startDeviceRequest({ kind: "cli", deviceName: "box" }, {}, T0);
  assert.ok(store.approveDeviceRequest(c.userCode, owner.id, T0 + 1));
  assert.deepEqual(await store.pollDeviceRequest(c.deviceCode, "cli", late), { status: "expired" });

  for (const bad of [undefined, "", "short", "x".repeat(500), 12]) {
    assert.deepEqual(await store.pollDeviceRequest(bad, "cli", T0), { status: "expired" });
  }
  assert.equal(store.lookupDeviceRequest("not a code", T0), null);
});

test("device flow: one source can't crowd out others; a global cap bounds storage", async () => {
  const { store } = setup();
  const from = (ip) => ({ ip });
  for (let i = 0; i < MAX_PENDING_DEVICE_REQUESTS_PER_CLIENT; i++) await store.startDeviceRequest({ kind: "cli", deviceName: `d${i}` }, from("2001:db8:1:2::1"), T0);
  // Rotating addresses inside the same IPv6 /64 is the same source.
  await assert.rejects(store.startDeviceRequest({ kind: "cli", deviceName: "x" }, from("2001:db8:1:2:ffff::9"), T0), (e) => e instanceof AuthError && e.status === 429);
  // Rotating /64s inside one /56 hits the network cap.
  let n56 = 0;
  for (let i = 3; i < 200; i++) {
    try {
      await store.startDeviceRequest({ kind: "cli", deviceName: "r" }, from(`2001:db8:1:${i.toString(16)}::1`), T0);
      n56++;
    } catch (e) {
      assert.equal(e.status, 429);
      break;
    }
  }
  assert.equal(n56 + MAX_PENDING_DEVICE_REQUESTS_PER_CLIENT, MAX_PENDING_DEVICE_REQUESTS_PER_NETWORK);
  await store.startDeviceRequest({ kind: "browser", deviceName: "victim" }, from("198.51.100.4"), T0);
  let refusedAt = -1;
  for (let i = 0; i < MAX_PENDING_DEVICE_REQUESTS; i++) {
    try {
      await store.startDeviceRequest({ kind: "cli", deviceName: `g${i}` }, from(`10.${i >> 8}.${i & 255}.1`), T0);
    } catch (e) {
      assert.equal(e.status, 429);
      refusedAt = i;
      break;
    }
  }
  assert.equal(refusedAt, MAX_PENDING_DEVICE_REQUESTS - MAX_PENDING_DEVICE_REQUESTS_PER_NETWORK - 1, "global cap bounds storage");
  // Once they expire, new ones are accepted again.
  await store.startDeviceRequest({ kind: "cli", deviceName: "later" }, from("2001:db8:1:2::1"), T0 + DEVICE_REQUEST_TTL_MS + 60_001);
});

test("registration challenges: retrying drops the person's oldest instead of refusing", () => {
  const { store, owner } = setup();
  const first = store.createChallenge("registration", "c0", owner.id, T0);
  for (let i = 1; i <= MAX_OPEN_CHALLENGES_PER_PERSON; i++) store.createChallenge("registration", `c${i}`, owner.id, T0 + i);
  const last = store.createChallenge("registration", "last", owner.id, T0 + 100);
  assert.equal(store.consumeChallenge(first, "registration", owner.id, T0 + 101), null, "oldest dropped");
  assert.equal(store.consumeChallenge(last, "registration", owner.id, T0 + 101), "last");
});

test("login challenges are stateless: MACed, expiring, single use once a passkey signed one", async () => {
  const { store, sql } = setup();
  const before = sql.exec(`SELECT COUNT(*) AS n FROM auth_used_challenges`).toArray()[0].n;
  const ch = await store.issueLoginChallenge(T0);
  for (let i = 0; i < 50; i++) await store.issueLoginChallenge(T0);
  assert.equal(sql.exec(`SELECT COUNT(*) AS n FROM auth_used_challenges`).toArray()[0].n, before, "issuing stores nothing");
  assert.equal(await store.checkLoginChallenge(ch, T0 + 1000), true);
  assert.equal(await store.checkLoginChallenge(ch, T0 + 5 * 60 * 1000 + 1), false, "expired");
  const forged = ch.slice(0, 10) + (ch[10] === "A" ? "B" : "A") + ch.slice(11);
  assert.equal(await store.checkLoginChallenge(forged, T0), false, "MAC");
  assert.equal(await store.checkLoginChallenge(ch + "A", T0), false);
  assert.equal(await store.checkLoginChallenge(42, T0), false);
  assert.equal(await new AuthStore(createAuthSql()).checkLoginChallenge(ch, T0), false, "another drive's key");
  const h = await sha256Hex(ch);
  assert.equal(store.markLoginChallengeUsed(ch, h, T0), true);
  assert.equal(store.markLoginChallengeUsed(ch, h, T0), false, "replay");
});

test("clientKey: IPv4 as is (also IPv4-mapped), IPv6 by /64 or /56", () => {
  assert.equal(clientKey("203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("2001:db8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(clientKey("2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(clientKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(clientKey("2001:db8:1:2ab::", 56), clientKey("2001:db8:1:2cd::9", 56), "same /56");
  assert.notEqual(clientKey("2001:db8:1:2ab::"), clientKey("2001:db8:1:2cd::9"), "different /64");
  assert.equal(clientKey("2001:db8:1:2ab::", 56), "2001:db8:1:200::/56");
  assert.equal(clientKey(undefined), "unknown");
});

test("rate limiter: fixed window per key", () => {
  const { store } = setup();
  for (let i = 0; i < 3; i++) assert.equal(store.hit("k", 3, 60_000, T0 + i), true);
  assert.equal(store.hit("k", 3, 60_000, T0 + 10), false);
  assert.equal(store.hit("other", 3, 60_000, T0 + 10), true, "keys are independent");
  assert.equal(store.hit("k", 3, 60_000, T0 + 60_000), true, "a new window starts");
});

test("challenges are single use, expire, and stay bound to their person", () => {
  const { store, owner } = setup();
  const id = store.createChallenge("registration", "abc", owner.id, T0);
  assert.equal(store.consumeChallenge(id, "authentication", null, T0), null, "kind must match");
  assert.equal(store.consumeChallenge(id, "registration", owner.id, T0), "abc");
  assert.equal(store.consumeChallenge(id, "registration", owner.id, T0), null, "second use fails");

  const other = store.createChallenge("registration", "def", owner.id, T0);
  assert.equal(store.consumeChallenge(other, "registration", "per_someone_else", T0), null, "person must match");
  assert.equal(store.consumeChallenge(other, "registration", owner.id, T0), null, "a failed attempt burns it");

  const old = store.createChallenge("authentication", "ghi", null, T0);
  assert.equal(store.consumeChallenge(old, "authentication", null, T0 + 5 * 60_000 + 1), null, "expired");
});

test("sessions: hashed at rest, expire, revocable", async () => {
  const { sql, store, owner } = setup();
  const s = await store.createSession(owner.id, "passkey", { userAgent: "UA", ip: "198.51.100.7" }, T0);
  const hash = await sha256Hex(s.token);
  const stored = sql.exec("SELECT token_hash FROM auth_sessions").toArray();
  assert.deepEqual(stored, [{ token_hash: hash }], "only the hash is stored");
  assert.ok(!JSON.stringify(sql.exec("SELECT * FROM auth_sessions").toArray()).includes(s.token));

  const p = store.lookupCredential("session", hash, T0 + 1);
  assert.equal(p.personId, owner.id);
  assert.equal(p.scope, "rw");
  assert.equal(store.lookupCredential("device", hash, T0 + 1), null, "a session is not a device token");
  assert.equal(store.lookupCredential("session", hash, T0 + SESSION_TTL_MS), null, "expired");

  const s2 = await store.createSession(owner.id, "passkey", {}, T0);
  assert.equal(store.deleteSession(owner.id, s2.id), true);
  assert.equal(store.lookupCredential("session", await sha256Hex(s2.token), T0 + 1), null);
});

test("CLI device tokens: issued once, hashed, revocable", async () => {
  const { store, owner } = setup();
  const started = await store.startDeviceRequest({ kind: "cli", deviceName: "build-box", deviceOs: "linux", deviceArch: "amd64" }, {}, T0);
  store.approveDeviceRequest(started.userCode, owner.id, T0);
  const res = await store.pollDeviceRequest(started.deviceCode, "cli", T0 + 6000);
  const issued = await store.issueDeviceToken(owner.id, res.request, T0 + 6000);
  assert.match(issued.token, /^cdd_[A-Za-z0-9_-]{43}$/);
  const hash = await sha256Hex(issued.token);
  const p = store.lookupCredential("device", hash, T0 + 7000);
  assert.equal(p.label, "build-box");
  assert.equal(store.isLiveDeviceTokenHash(hash), true);
  assert.equal(store.listDeviceTokens(owner.id)[0].deviceArch, "amd64");

  assert.equal(store.revokeDeviceToken("per_other", issued.id), null, "only the owner of the token can revoke it");
  assert.equal(store.revokeDeviceToken(owner.id, issued.id), hash);
  assert.equal(store.lookupCredential("device", hash, T0 + 8000), null);
  assert.equal(store.isLiveDeviceTokenHash(hash), false);
});

test("passkey counter update is compare-and-swap", () => {
  const { store, owner } = setup();
  const pk = store.addPasskey(
    owner.id,
    { credentialId: "cred-1", name: "Mac", publicKeyJwk: { kty: "EC" }, algorithm: -7, signCount: 4, transports: [], backupEligible: false, backedUp: false },
    T0,
  );
  assert.throws(
    () => store.addPasskey(owner.id, { credentialId: "cred-1", name: "dup", publicKeyJwk: { kty: "EC" }, algorithm: -7, signCount: 0, transports: [], backupEligible: false, backedUp: false }, T0),
    (e) => e instanceof AuthError && e.code === "credential_exists",
  );
  assert.equal(store.recordPasskeyUse(pk.id, 4, { signCount: 5, backupEligible: false, backedUp: false }, T0), true);
  assert.equal(store.recordPasskeyUse(pk.id, 4, { signCount: 5, backupEligible: false, backedUp: false }, T0), false, "a racing second use loses");
  assert.equal(store.findPasskeyByCredentialId("cred-1").signCount, 5);
});

test("approving a CLI login past the device limit is refused up front, leaving the request waiting", async () => {
  const { store, owner, sql } = setup();
  const { MAX_DEVICE_TOKENS_PER_PERSON } = await import("../../worker/src/auth/store.ts");
  for (let i = 0; i < MAX_DEVICE_TOKENS_PER_PERSON; i++) {
    sql.exec(`INSERT INTO auth_device_tokens (id, person_id, token_hash, name, created_at) VALUES (?, ?, ?, 'd', ?)`, `tok_${i}`, owner.id, `h${i}`, T0);
  }
  const req = await store.startDeviceRequest({ kind: "cli", deviceName: "one more" }, { ip: "203.0.113.1" }, T0);
  assert.throws(() => store.approveDeviceRequest(req.userCode, owner.id, T0), (e) => e instanceof AuthError && e.code === "device_limit_reached");
  assert.equal((await store.pollDeviceRequest(req.deviceCode, "cli", T0 + 10_000)).status, "pending");
  // Browsers aren't CLI devices.
  const b = await store.startDeviceRequest({ kind: "browser", deviceName: "b" }, { ip: "203.0.113.1" }, T0);
  assert.ok(store.approveDeviceRequest(b.userCode, owner.id, T0));
});

// "clanker-drive/auth": the pieces hosts (clanker-drive-cloud) share with the self-hosted drive.
import assert from "node:assert/strict";
import test from "node:test";
import {
  LOGIN_CHALLENGE_TTL_MS,
  LoginChallenges,
  base64UrlDecode,
  base64UrlEncode,
  clientIp,
  clientKey,
  ipDisplayPrefix,
  isIpv6Key,
  loginChallengeExpiry,
  newLoginChallengeKey,
  verifyAuthenticationResponse,
} from "../../worker/src/auth/index.ts";
import { AuthStore } from "../../worker/src/auth/store.ts";
import { createAuthSql } from "./helpers/auth-sqlite.mjs";

const T0 = 1_800_000_000_000;

/** An async key store, as a D1-backed host would write one. */
function memoryKeys() {
  const state = { key: null, reads: 0, inserts: 0 };
  return {
    state,
    store: {
      async readKey() {
        state.reads++;
        return state.key;
      },
      async insertKeyIfMissing(key) {
        state.inserts++;
        state.key ??= key;
      },
    },
  };
}

test("the auth entry point exports the WebAuthn verifier and helpers", () => {
  assert.equal(typeof verifyAuthenticationResponse, "function");
  assert.deepEqual([...base64UrlDecode(base64UrlEncode(new Uint8Array([1, 2, 255])))], [1, 2, 255]);
});

test("LoginChallenges over an async store: creates the key once, issues, checks, expires", async () => {
  const { state, store } = memoryKeys();
  const challenges = new LoginChallenges(store);
  const [a, b] = await Promise.all([challenges.issue(T0), challenges.issue(T0)]);
  assert.equal(state.inserts, 1, "key created once");
  assert.equal(a.length, 54);
  assert.notEqual(a, b);
  assert.equal(await challenges.check(a, T0 + 1000), T0 + LOGIN_CHALLENGE_TTL_MS);
  assert.equal(loginChallengeExpiry(a), T0 + LOGIN_CHALLENGE_TTL_MS);
  assert.equal(await challenges.check(a, T0 + LOGIN_CHALLENGE_TTL_MS), null, "expired");
  const reads = state.reads;
  await challenges.check(b, T0);
  assert.equal(state.reads, reads, "key cached after the first load");

  // Forged or malformed.
  const bytes = base64UrlDecode(a);
  bytes[30] ^= 1;
  assert.equal(await challenges.check(base64UrlEncode(bytes), T0), null);
  bytes[30] ^= 1;
  bytes[20] ^= 1; // later expiry without a matching MAC
  assert.equal(await challenges.check(base64UrlEncode(bytes), T0), null);
  for (const bad of [undefined, 42, "", "x".repeat(54), `${a.slice(0, 53)}=`]) {
    assert.equal(await challenges.check(bad, T0), null, String(bad));
  }
  assert.equal(loginChallengeExpiry("short"), null);

  // Another instance over a different key rejects it; one over the same key accepts it.
  assert.equal(await new LoginChallenges(memoryKeys().store).check(a, T0), null);
  assert.ok(await new LoginChallenges(store).check(a, T0));
  assert.ok(await new LoginChallenges(store, { ttlMs: 1000 }).check(await new LoginChallenges(store, { ttlMs: 1000 }).issue(T0), T0 + 999));
});

test("LoginChallenges retries a failed key load instead of caching the failure", async () => {
  let fail = true;
  const key = newLoginChallengeKey();
  const challenges = new LoginChallenges({
    readKey: async () => {
      if (fail) throw new Error("storage down");
      return key;
    },
    insertKeyIfMissing: () => {},
  });
  await assert.rejects(challenges.issue(T0), /storage down/);
  fail = false;
  assert.ok(await challenges.check(await challenges.issue(T0), T0));
});

test("the self-hosted store's challenges use the same format and key storage", async () => {
  const sql = createAuthSql();
  const store = new AuthStore(sql);
  const challenge = await store.issueLoginChallenge(T0);
  const stored = sql.exec(`SELECT value FROM auth_meta WHERE key = 'challenge_hmac'`).toArray()[0].value;
  const shared = new LoginChallenges({ readKey: () => stored, insertKeyIfMissing: () => assert.fail("key exists") });
  assert.equal(await shared.check(challenge, T0), T0 + LOGIN_CHALLENGE_TTL_MS);
  assert.ok(await store.checkLoginChallenge(await shared.issue(T0), T0));
  assert.equal(store.markLoginChallengeUsed("not-a-challenge", "h", T0), false);
});

test("clientIp reads CF-Connecting-IP only", () => {
  const req = (h) => new Request("https://drive.example/", { headers: h });
  assert.equal(clientIp(req({ "CF-Connecting-IP": " 203.0.113.9 " })), "203.0.113.9");
  assert.equal(clientIp(req({ "X-Forwarded-For": "203.0.113.9" })), null);
  assert.equal(clientIp(req({ "CF-Connecting-IP": "  " })), null);
});

test("isIpv6Key and ipDisplayPrefix", () => {
  assert.equal(isIpv6Key(clientKey("2001:db8::1")), true);
  assert.equal(isIpv6Key(clientKey("2001:db8::1", 56)), false);
  assert.equal(isIpv6Key(clientKey("203.0.113.9")), false);
  assert.equal(ipDisplayPrefix("203.0.113.9"), "203.0.113");
  assert.equal(ipDisplayPrefix("::ffff:203.0.113.9"), "203.0.113");
  assert.equal(ipDisplayPrefix("2001:db8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(ipDisplayPrefix("zz:zz"), null);
  assert.equal(ipDisplayPrefix(null), null);
});

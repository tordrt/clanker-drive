// The sign-in HTTP API (worker/src/auth/routes.ts) end to end over a real SQLite store and a
// software passkey: first setup, passkey register/sign-in, CSRF, browser + CLI device approval.
import assert from "node:assert/strict";
import test from "node:test";
import { handleAuthRequest, describeUserAgent } from "../../worker/src/auth/routes.ts";
import { AuthStore, sha256Hex } from "../../worker/src/auth/store.ts";
import { createAuthSql } from "./helpers/auth-sqlite.mjs";
import { SoftAuthenticator } from "./helpers/soft-authenticator.mjs";

const ORIGIN = "https://drive.example";
const ADMIN = "admin-rw-token-0123456789abcdef";
const READER = "reader-ro-token-0123456789abcdef";
const T0 = 1_800_000_000_000;

function setup() {
  const store = new AuthStore(createAuthSql());
  let now = T0;
  const closed = [];
  const env = {
    CLANKER_DRIVE_TOKENS: JSON.stringify({ [ADMIN]: { label: "admin", scope: "rw" }, [READER]: { label: "reader", scope: "ro" } }),
  };
  const ctx = { store, env, now: () => now, closeSockets: (h) => closed.push(...h) };
  /** A browser on ORIGIN (or a CLI with browser: false). Keeps its own cookie jar. */
  function client({ ip = "203.0.113.7", browser = true, ua = "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0" } = {}) {
    const c = { cookie: null };
    c.call = async (method, path, body, extra = {}) => {
      const headers = new Headers({ "CF-Connecting-IP": ip, "User-Agent": ua });
      if (browser) {
        headers.set("Sec-Fetch-Site", extra.site ?? "same-origin");
        if (method !== "GET" || extra.origin) headers.set("Origin", extra.origin ?? ORIGIN);
        if (c.cookie) headers.set("Cookie", `__Host-cd_session=${c.cookie}`);
      }
      if (extra.origin === null) headers.delete("Origin");
      for (const [k, v] of Object.entries(extra.headers ?? {})) headers.set(k, v);
      if (body !== undefined) headers.set("Content-Type", "application/json");
      const res = await handleAuthRequest(
        new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
        ctx,
      );
      const set = res.headers.get("Set-Cookie");
      if (set) {
        const m = /^__Host-cd_session=([^;]*);/.exec(set);
        assert.ok(m, set);
        c.cookie = m[1] || null;
      }
      const data = await res.json();
      return { status: res.status, data, setCookie: set, headers: res.headers };
    };
    return c;
  }
  return { store, ctx, client, closed, advance: (ms) => (now += ms), now: () => now };
}

async function setUpOwnerWithPasskey(t) {
  const browser = t.client();
  assert.equal((await browser.call("POST", "/auth/token", { token: ADMIN, name: "Ada" })).status, 200);
  const auth = new SoftAuthenticator({ rpId: "drive.example", origin: ORIGIN });
  const opts = await browser.call("POST", "/auth/passkeys/register/options");
  const reg = await browser.call("POST", "/auth/passkeys/register/verify", {
    challenge_id: opts.data.challenge_id,
    name: "Laptop",
    credential: auth.register(opts.data.options),
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  return { browser, auth };
}

test("first setup: only a read-write admin token starts a session; cookie is __Host-, HttpOnly, Secure, Lax", async () => {
  const t = setup();
  const b = t.client();
  assert.deepEqual((await b.call("GET", "/auth/state")).data, { setup_needed: true, signed_in: false });

  assert.equal((await b.call("POST", "/auth/token", { token: "nope" })).status, 401);
  assert.equal((await b.call("POST", "/auth/token", { token: READER })).status, 401, "read-only tokens can't set up");
  assert.equal(b.cookie, null);

  const ok = await b.call("POST", "/auth/token", { token: ADMIN, name: "Ada" });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.person.name, "Ada");
  assert.match(ok.setCookie, /^__Host-cd_session=[A-Za-z0-9_-]{20,}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  assert.equal(ok.headers.get("Cache-Control"), "no-store");
  assert.doesNotMatch(JSON.stringify(ok.data), new RegExp(b.cookie), "the session value is never in a body");

  const state = (await b.call("GET", "/auth/state")).data;
  assert.equal(state.signed_in, true);
  assert.equal(state.setup_needed, false, "an owner exists: sign-in offers every way in");
  assert.equal(state.passkey_count, 0);

  // The stored session is a hash, not the cookie value.
  assert.ok(t.store.lookupCredential("session", await sha256Hex(b.cookie), t.now()));
});

test("browser endpoints refuse cross-site and Origin-less writes", async () => {
  const t = setup();
  const b = t.client();
  assert.equal((await b.call("POST", "/auth/token", { token: ADMIN }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await b.call("POST", "/auth/token", { token: ADMIN }, { origin: null })).status, 403);
  assert.equal((await b.call("POST", "/auth/token", { token: ADMIN }, { site: "same-site" })).status, 403);
  assert.equal((await b.call("GET", "/auth/state", undefined, { site: "cross-site" })).status, 403);
  assert.equal(b.cookie, null);

  await b.call("POST", "/auth/token", { token: ADMIN });
  // A signed-in cookie doesn't help a cross-site request either.
  assert.equal((await b.call("POST", "/auth/device/approve", { user_code: "ABCD-EFGH" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await b.call("DELETE", "/auth/devices/tok_x", undefined, { site: "cross-site" })).status, 403);
});

test("passkey: register, sign out, sign in; challenges are single use and expire; counter regressions fail", async () => {
  const t = setup();
  const { browser, auth } = await setUpOwnerWithPasskey(t);
  const st = (await browser.call("GET", "/auth/state")).data;
  assert.equal(st.passkey_count, 1);

  const before = browser.cookie;
  const out = await browser.call("POST", "/auth/logout");
  assert.match(out.setCookie, /Max-Age=0/);
  assert.equal(t.store.lookupCredential("session", await sha256Hex(before), t.now()), null, "server-side session is gone");
  assert.equal((await browser.call("GET", "/auth/state")).data.signed_in, false);

  const fresh = t.client();
  const o = await fresh.call("POST", "/auth/passkey/login/options");
  assert.equal(o.data.options.rpId, "drive.example");
  assert.equal(o.data.options.userVerification, "required");
  const assertion = auth.assert(o.data.options, { bump: true });
  const v = await fresh.call("POST", "/auth/passkey/login/verify", { challenge_id: o.data.challenge_id, credential: assertion });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.ok(fresh.cookie);

  // Replaying the same challenge fails.
  const other = t.client();
  assert.equal((await other.call("POST", "/auth/passkey/login/verify", { challenge_id: o.data.challenge_id, credential: assertion })).status, 401);

  // An expired challenge fails.
  const o2 = await other.call("POST", "/auth/passkey/login/options");
  t.advance(6 * 60 * 1000);
  assert.equal(
    (await other.call("POST", "/auth/passkey/login/verify", { challenge_id: o2.data.challenge_id, credential: auth.assert(o2.data.options) })).status,
    401,
  );

  // A forged or tampered challenge is refused before any signature check.
  const o5 = await other.call("POST", "/auth/passkey/login/options");
  const tampered = o5.data.challenge_id.slice(0, -2) + (o5.data.challenge_id.endsWith("AA") ? "BA" : "AA");
  assert.equal(
    (await other.call("POST", "/auth/passkey/login/verify", { challenge_id: tampered, credential: auth.assert({ challenge: tampered }) })).status,
    401,
  );

  // A cloned authenticator (counter goes backwards) is refused.
  const o3 = await other.call("POST", "/auth/passkey/login/options");
  const r3 = await other.call("POST", "/auth/passkey/login/verify", {
    challenge_id: o3.data.challenge_id,
    credential: auth.assert(o3.data.options, { counter: 1 }),
  });
  assert.equal(r3.status, 401);

  // Wrong origin in clientData is refused.
  const o4 = await other.call("POST", "/auth/passkey/login/options");
  const r4 = await other.call("POST", "/auth/passkey/login/verify", {
    challenge_id: o4.data.challenge_id,
    credential: auth.assert(o4.data.options, { clientData: { origin: "https://evil.example" } }),
  });
  assert.equal(r4.status, 401);
  assert.equal(other.cookie, null);
});

test("settings: list and remove passkeys, sessions and devices only for yourself", async () => {
  const t = setup();
  const { browser } = await setUpOwnerWithPasskey(t);
  const pk = (await browser.call("GET", "/auth/passkeys")).data.passkeys;
  assert.equal(pk.length, 1);
  assert.equal(pk[0].name, "Laptop");

  const second = t.client({ ua: "Mozilla/5.0 (Macintosh; Mac OS X 14_0) Safari/605" });
  await second.call("POST", "/auth/token", { token: ADMIN });
  const sessions = (await browser.call("GET", "/auth/sessions")).data.sessions;
  assert.equal(sessions.length, 2);
  assert.equal(sessions.filter((s) => s.current).length, 1);
  const theirs = sessions.find((s) => !s.current);
  assert.equal(theirs.device, "Safari on macOS");
  assert.equal((await browser.call("DELETE", `/auth/sessions/${theirs.id}`)).status, 200);
  assert.equal((await second.call("GET", "/auth/state")).data.signed_in, false);

  assert.equal((await browser.call("DELETE", `/auth/passkeys/${pk[0].id}`)).status, 200);
  assert.equal((await browser.call("DELETE", `/auth/passkeys/${pk[0].id}`)).status, 404);
  assert.equal((await t.client().call("GET", "/auth/passkeys")).status, 401);
});

test("sign in from another browser: code approved from a signed-in browser, single use", async () => {
  const t = setup();
  const { browser } = await setUpOwnerWithPasskey(t);
  const newcomer = t.client({ ip: "198.51.100.9", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604" });

  const start = await newcomer.call("POST", "/auth/device/start");
  assert.equal(start.status, 200);
  assert.match(start.data.user_code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.equal(start.data.verification_uri, `${ORIGIN}/ui/device`);
  assert.equal((await newcomer.call("POST", "/auth/device/poll", { device_code: start.data.device_code })).data.status, "pending");

  // The approval page needs a session and shows what's asking.
  assert.equal((await t.client().call("GET", `/auth/device/lookup?code=${start.data.user_code}`)).status, 401);
  const look = await browser.call("GET", `/auth/device/lookup?code=${start.data.user_code.toLowerCase().replace("-", " ")}`);
  assert.equal(look.status, 200);
  assert.equal(look.data.request.kind, "browser");
  assert.equal(look.data.request.device_name, "Safari on iPhone");
  assert.equal(look.data.request.ip, "198.51.100.9");
  assert.equal(look.data.you.ip, "203.0.113.7");
  assert.equal(JSON.stringify(look.data).includes(start.data.device_code), false, "device code never leaves the requester");

  assert.equal((await browser.call("POST", "/auth/device/approve", { user_code: start.data.user_code })).status, 200);
  assert.equal((await browser.call("POST", "/auth/device/approve", { user_code: start.data.user_code })).status, 404, "single use");

  t.advance(3000);
  const done = await newcomer.call("POST", "/auth/device/poll", { device_code: start.data.device_code });
  assert.equal(done.data.status, "approved");
  assert.ok(newcomer.cookie);
  assert.equal((await newcomer.call("GET", "/auth/state")).data.signed_in, true);

  t.advance(3000);
  const again = t.client();
  assert.equal((await again.call("POST", "/auth/device/poll", { device_code: start.data.device_code })).data.status, "expired", "consumed");
  assert.equal(again.cookie, null);
});

test("device requests: deny, expiry, and a browser code can't be redeemed by the CLI", async () => {
  const t = setup();
  const { browser } = await setUpOwnerWithPasskey(t);
  const a = t.client();
  const s1 = (await a.call("POST", "/auth/device/start")).data;
  assert.equal((await browser.call("POST", "/auth/device/deny", { user_code: s1.user_code })).status, 200);
  assert.equal((await a.call("POST", "/auth/device/poll", { device_code: s1.device_code })).data.status, "denied");
  assert.equal((await browser.call("POST", "/auth/device/approve", { user_code: s1.user_code })).status, 404, "denied can't be approved");

  const s2 = (await a.call("POST", "/auth/device/start")).data;
  await browser.call("POST", "/auth/device/approve", { user_code: s2.user_code });
  const cli = t.client({ browser: false });
  const wrongKind = await cli.call("POST", "/oauth/device/token", { device_code: s2.device_code });
  assert.equal(wrongKind.data.error, "expired_token");

  const s3 = (await a.call("POST", "/auth/device/start")).data;
  t.advance(10 * 60 * 1000 + 1);
  assert.equal((await browser.call("GET", `/auth/device/lookup?code=${s3.user_code}`)).status, 404);
  assert.equal((await browser.call("POST", "/auth/device/approve", { user_code: s3.user_code })).status, 404);
  assert.equal((await a.call("POST", "/auth/device/poll", { device_code: s3.device_code })).data.status, "expired");
});

test("CLI device flow (RFC 8628): pending, slow_down, approve, one token, revoke", async () => {
  const t = setup();
  const { browser } = await setUpOwnerWithPasskey(t);
  const cli = t.client({ browser: false, ua: "clanker-drive/0.3.0" });
  const code = await cli.call("POST", "/oauth/device/code", { device_name: "build-box", device_os: "linux", device_arch: "amd64", cli_version: "0.3.0" });
  assert.equal(code.status, 200);
  assert.equal(code.data.verification_uri_complete, `${ORIGIN}/ui/device?code=${code.data.user_code}`);
  assert.equal(code.data.interval, 5);

  const poll = () => cli.call("POST", "/oauth/device/token", { device_code: code.data.device_code });
  const p1 = await poll();
  assert.deepEqual([p1.status, p1.data.error], [400, "authorization_pending"]);
  const p2 = await poll();
  assert.equal(p2.data.error, "slow_down", "polling faster than the interval");
  t.advance(5000);

  const look = await browser.call("GET", `/auth/device/lookup?code=${code.data.user_code}`);
  assert.equal(look.data.request.kind, "cli");
  assert.equal(look.data.request.device_name, "build-box");
  assert.equal(look.data.request.device_os, "linux");
  await browser.call("POST", "/auth/device/approve", { user_code: code.data.user_code });

  const ok = await poll();
  assert.equal(ok.status, 200);
  assert.match(ok.data.access_token, /^cdd_[A-Za-z0-9_-]{40,}$/);
  assert.equal(ok.data.token_type, "Bearer");
  assert.equal(ok.data.drive_url, ORIGIN);
  t.advance(5000);
  assert.equal((await poll()).data.error, "expired_token", "the token is handed out once");

  const hash = await sha256Hex(ok.data.access_token);
  assert.equal(t.store.lookupCredential("device", hash, t.now()).personId, look.data.request && t.store.getOwner().id);

  const devices = (await browser.call("GET", "/auth/devices")).data.devices;
  assert.equal(devices.length, 1);
  assert.equal(devices[0].name, "build-box");
  assert.equal((await browser.call("DELETE", `/auth/devices/${devices[0].id}`)).status, 200);
  assert.deepEqual(t.closed, [hash], "open WebSockets for that token are closed");
  assert.equal(t.store.lookupCredential("device", hash, t.now()), null);
});

test("CLI logout revokes only device tokens; cross-origin browser calls to /oauth are refused", async () => {
  const t = setup();
  const { browser } = await setUpOwnerWithPasskey(t);
  const cli = t.client({ browser: false });
  const code = (await cli.call("POST", "/oauth/device/code", {})).data;
  await browser.call("POST", "/auth/device/approve", { user_code: code.user_code });
  const tok = (await cli.call("POST", "/oauth/device/token", { device_code: code.device_code })).data.access_token;

  assert.equal((await cli.call("POST", "/v1/auth/logout", undefined, { headers: { Authorization: `Bearer ${ADMIN}` } })).status, 400);
  assert.equal((await cli.call("POST", "/v1/auth/logout", undefined, { headers: { Authorization: `Bearer ${tok}` } })).status, 200);
  assert.equal((await cli.call("POST", "/v1/auth/logout", undefined, { headers: { Authorization: `Bearer ${tok}` } })).status, 401);
  assert.equal(t.closed.length, 1);

  const evil = await cli.call("POST", "/oauth/device/code", {}, { headers: { Origin: "https://evil.example" } });
  assert.equal(evil.status, 403);
  const sameSite = await cli.call("POST", "/oauth/device/code", {}, { headers: { "Sec-Fetch-Site": "same-site" } });
  assert.equal(sameSite.status, 403, "another page on a sibling origin can't start CLI requests either");
});

test("rate limits: admin token guesses, device starts, approvals", async () => {
  const t = setup();
  const b = t.client();
  const statuses = [];
  for (let i = 0; i < 11; i++) statuses.push((await b.call("POST", "/auth/token", { token: `wrong-${i}` })).status);
  assert.deepEqual(statuses, [...Array(10).fill(401), 429]);
  assert.equal((await b.call("POST", "/auth/token", { token: ADMIN })).status, 429, "even the right token waits out the window");
  assert.equal((await t.client({ ip: "192.0.2.1" }).call("POST", "/auth/token", { token: ADMIN })).status, 200, "per IP");

  const starts = [];
  for (let i = 0; i < 11; i++) starts.push((await b.call("POST", "/auth/device/start")).status);
  assert.equal(starts.at(-1), 429);
  const cli = t.client({ browser: false });
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await cli.call("POST", "/oauth/device/code", {})).status);
  assert.equal(codes.at(-1), 429);
});

test("approval guesses are rate limited per session", async () => {
  const t = setup();
  const { browser } = await setUpOwnerWithPasskey(t);
  const statuses = [];
  for (let i = 0; i < 31; i++) statuses.push((await browser.call("GET", `/auth/device/lookup?code=AAAA-AAA${i % 10}`)).status);
  assert.equal(statuses.at(-1), 429);
  assert.equal(statuses.filter((s) => s === 404).length, 30);
});

test("tokens, codes and cookies never reach the console", async () => {
  const seen = [];
  const orig = {};
  for (const k of ["log", "info", "warn", "error", "debug"]) {
    orig[k] = console[k];
    console[k] = (...a) => seen.push(a.map(String).join(" "));
  }
  try {
    const t = setup();
    const { browser } = await setUpOwnerWithPasskey(t);
    const cli = t.client({ browser: false });
    const code = (await cli.call("POST", "/oauth/device/code", {})).data;
    await browser.call("POST", "/auth/device/approve", { user_code: code.user_code });
    const tok = (await cli.call("POST", "/oauth/device/token", { device_code: code.device_code })).data.access_token;
    const secrets = [ADMIN, browser.cookie, code.user_code, code.device_code, tok];
    for (const line of seen) for (const s of secrets) assert.equal(line.includes(s), false);
  } finally {
    Object.assign(console, orig);
  }
});

test("request bodies are capped even without Content-Length", async () => {
  const t = setup();
  let sent = 0;
  const body = new ReadableStream({
    pull(c) {
      if (sent > 8 * 1024 * 1024) return c.close();
      sent += 64 * 1024;
      c.enqueue(new Uint8Array(64 * 1024));
    },
  });
  const res = await handleAuthRequest(
    new Request(`${ORIGIN}/auth/token`, { method: "POST", body, duplex: "half", headers: { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" } }),
    t.ctx,
  );
  assert.equal(res.status, 413);
  assert.ok(sent < 1024 * 1024, `stopped reading early (read ${sent} bytes)`);
});

test("describeUserAgent names common browsers", () => {
  assert.equal(describeUserAgent("Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Edg/130.0"), "Edge on Windows");
  assert.equal(describeUserAgent("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0"), "Firefox on Linux");
  assert.equal(describeUserAgent(null), "Browser");
});

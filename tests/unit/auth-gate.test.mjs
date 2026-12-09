// Cookie vs bearer routing in the self-hosted Worker: which credential each path accepts, the CSRF
// rules for cookie requests, and that sign-in cookies never ride on /bin, /install or /skill.
import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class DurableObject {}" };
    }
    return nextResolve(specifier, context);
  },
});

const { createDriveHandler, createSelfHostedHooks } = await import("../../worker/src/lib.ts");
const { requestCredential, cookieAllowedPath } = await import("../../worker/src/auth/gate.ts");
const { relyingParty } = await import("../../worker/src/auth/origin.ts");
const { sha256Hex } = await import("../../worker/src/auth/store.ts");

const ORIGIN = "https://drive.example";
const ENV_TOKEN = "env-rw-token-0123456789abcdef";
const SESSION = "s".repeat(43);
const DEVICE = `cdd_${"d".repeat(43)}`;

function setup() {
  const lookups = [];
  const authFetches = [];
  const sessionHash = sha256Hex(SESSION);
  const deviceHash = sha256Hex(DEVICE);
  const stub = {
    async authLookup(kind, hash) {
      lookups.push(kind);
      if (kind === "session" && hash === (await sessionHash))
        return { kind: "session", id: "ses_1", personId: "per_1", personName: "Ada", scope: "rw", label: "Ada (browser)" };
      if (kind === "device" && hash === (await deviceHash))
        return { kind: "device", id: "tok_1", personId: "per_1", personName: "Ada", scope: "rw", label: "Ada (cli)" };
      return null;
    },
    async health() {
      return { ok: true, data: { latest_seq: 0, live_files: 0, total_bytes: 0 } };
    },
    async fetch(req) {
      authFetches.push(new URL(req.url).pathname);
      return Response.json({ from: "do" }, { headers: { "Set-Cookie": "cd_session=x" } });
    },
  };
  const env = {
    CLANKER_DRIVE_TOKENS: JSON.stringify({ [ENV_TOKEN]: { label: "laptop", scope: "rw" } }),
    DRIVE: { idFromName: (n) => n, get: () => stub },
    ASSETS: { fetch: async () => new Response("BINARY", { status: 200 }) },
  };
  const handler = createDriveHandler(createSelfHostedHooks({ skillMd: "# skill" }));
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const call = (path, { method = "GET", cookie, bearer, origin, site, headers = {} } = {}) => {
    const h = new Headers(headers);
    if (cookie) h.set("Cookie", `__Host-cd_session=${cookie}`);
    if (bearer) h.set("Authorization", `Bearer ${bearer}`);
    if (origin) h.set("Origin", origin);
    if (site) h.set("Sec-Fetch-Site", site);
    return handler.fetch(new Request(`${ORIGIN}${path}`, { method, headers: h }), env, ctx);
  };
  return { call, lookups, authFetches };
}

test("cookie is accepted on /v1 data routes, same-origin", async () => {
  const t = setup();
  const res = await t.call("/v1/health", { cookie: SESSION, site: "same-origin" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).scope, "rw");
  // A typed-in URL (Sec-Fetch-Site: none) can read; older browsers without fetch metadata too.
  assert.equal((await t.call("/v1/health", { cookie: SESSION, site: "none" })).status, 200);
  assert.equal((await t.call("/v1/health", { cookie: SESSION })).status, 200);
  assert.equal((await t.call("/v1/health", { cookie: "x".repeat(43) })).status, 401, "unknown session");
});

test("cookie requests from other sites, and cookie writes without our Origin, are refused", async () => {
  const t = setup();
  for (const site of ["cross-site", "same-site"]) {
    const r = await t.call("/v1/health", { cookie: SESSION, site });
    assert.equal(r.status, 403, site);
    assert.equal((await r.json()).error.code, "forbidden_origin");
  }
  assert.equal((await t.call("/v1/health", { cookie: SESSION, origin: "https://evil.example" })).status, 403);
  assert.equal((await t.call("/v1/restore", { method: "POST", cookie: SESSION, site: "same-origin" })).status, 403, "no Origin");
  assert.equal((await t.call("/v1/restore", { method: "POST", cookie: SESSION, origin: "https://evil.example" })).status, 403);
  assert.equal((await t.call("/v1/restore", { method: "POST", cookie: SESSION, origin: ORIGIN, site: "none" })).status, 403);
  // With our Origin the request is authenticated and reaches the handler (which rejects the empty body).
  const ok = await t.call("/v1/restore", { method: "POST", cookie: SESSION, origin: ORIGIN, site: "same-origin" });
  assert.notEqual(ok.status, 401);
  assert.notEqual(ok.status, 403);
});

test("WebSocket, MCP, /bin and /d/:id paths never accept the cookie", async () => {
  const t = setup();
  for (const path of ["/v1/ws", "/mcp", "/bin/linux-amd64", "/d/main/v1/health"]) {
    const r = await t.call(path, { cookie: SESSION, origin: ORIGIN, site: "same-origin", headers: { Upgrade: "websocket" } });
    assert.equal(r.status, 401, path);
  }
  assert.ok(!t.lookups.includes("session"), "the session was never even looked up");
});

test("bearer auth is unchanged and wins over a cookie", async () => {
  const t = setup();
  assert.equal((await t.call("/v1/health", { bearer: ENV_TOKEN })).status, 200);
  assert.deepEqual(t.lookups, [], "env tokens don't touch the Durable Object");
  assert.equal((await t.call("/v1/health", { bearer: DEVICE })).status, 200, "CLI device token");
  assert.equal((await t.call("/v1/health", { bearer: "wrong-token-0123456789", cookie: SESSION })).status, 401, "a bad bearer isn't rescued by the cookie");
  // A bearer ignores CSRF headers entirely (scripts, CLI), as before.
  assert.equal((await t.call("/v1/health", { bearer: ENV_TOKEN, site: "cross-site", origin: "https://evil.example" })).status, 200);
  // Random non-device bearers don't hit the Durable Object.
  t.lookups.length = 0;
  await t.call("/v1/health", { bearer: "random-token-0123456789" });
  assert.deepEqual(t.lookups, []);
});

test("sign-in routes go to the Durable Object; /install, /skill and /bin never set cookies", async () => {
  const t = setup();
  for (const p of ["/auth/state", "/oauth/device/code", "/v1/auth/logout"]) await t.call(p);
  assert.deepEqual(t.authFetches, ["/auth/state", "/oauth/device/code", "/v1/auth/logout"]);
  for (const p of ["/install", "/install.ps1", "/skill", "/bin/linux-amd64"]) {
    const r = await t.call(p, { bearer: ENV_TOKEN, cookie: SESSION });
    assert.equal(r.headers.get("Set-Cookie"), null, p);
  }
});

test("requestCredential and relyingParty", () => {
  const req = (url, headers = {}) => new Request(url, { headers });
  assert.equal(cookieAllowedPath("/v1/files"), true);
  assert.equal(cookieAllowedPath("/v1/ws"), false);
  assert.equal(cookieAllowedPath("/mcp"), false);
  assert.deepEqual(requestCredential(req(`${ORIGIN}/v1/files`, { Authorization: "Basic x" }), {}), { kind: "none" });
  // http://localhost dev uses the unprefixed cookie name; the __Host- name isn't read there.
  assert.equal(requestCredential(req("http://127.0.0.1:8787/v1/files", { Cookie: `cd_session=${SESSION}` }), {}).kind, "session");
  assert.equal(requestCredential(req("http://127.0.0.1:8787/v1/files", { Cookie: `__Host-cd_session=${SESSION}` }), {}).kind, "none");
  // Two cookies with the same name (cookie tossing from a sibling subdomain): refuse.
  assert.equal(requestCredential(req(`${ORIGIN}/v1/files`, { Cookie: `__Host-cd_session=${SESSION}; __Host-cd_session=${SESSION}` }), {}).kind, "none");

  const pinned = { CLANKER_DRIVE_ORIGIN: "https://drive.example.com", CLANKER_DRIVE_RP_ID: "example.com" };
  const rp = relyingParty(req("https://drive-worker.example.workers.dev/auth/state"), pinned);
  assert.equal(rp.origin, "https://drive.example.com");
  assert.equal(rp.rpId, "example.com");
  const dev = relyingParty(req("http://127.0.0.1:8787/x"), pinned);
  assert.deepEqual([...dev.origins], ["http://127.0.0.1:8787"], "loopback dev ignores the pin");
  assert.equal(dev.origin, "http://localhost:8787", "links go to localhost: WebAuthn has no RP ID for an IP");
  assert.equal(dev.rpId, "localhost");
  assert.equal(relyingParty(req("http://localhost:8787/x"), pinned).rpId, "localhost");
  const viaVite = relyingParty(req("http://localhost:8787/auth/token", { Origin: "http://localhost:5173" }), {});
  assert.deepEqual([...viaVite.origins].sort(), ["http://localhost:5173", "http://localhost:8787"], "dev proxy origin on loopback only");
  assert.deepEqual([...relyingParty(req(`${ORIGIN}/auth/token`, { Origin: "http://localhost:5173" }), {}).origins], [ORIGIN]);
  assert.equal(relyingParty(req(`${ORIGIN}/x`), { CLANKER_DRIVE_RP_ID: "other.example" }).rpId, "drive.example", "an RP ID that doesn't cover the host is ignored");
});

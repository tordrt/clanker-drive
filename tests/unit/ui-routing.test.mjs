import test from "node:test";
import assert from "node:assert/strict";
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
const { UI_CSP } = await import("../../worker/src/ui.ts");

const TOKEN = "ui-test-rw-token-0123456789";
const INDEX_HTML = '<!doctype html><script type="module" src="/ui/assets/index-abc123.js"></script>';

/** Fake Static Assets binding over a dist/-shaped file map; records every path it is asked for. */
function fakeAssets(files, { spa = false } = {}) {
  const requested = [];
  return {
    requested,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      requested.push(pathname);
      if (!Object.prototype.hasOwnProperty.call(files, pathname)) {
        return spa
          ? new Response("<!doctype html>", { status: 200, headers: { "Content-Type": "text/html" } })
          : new Response("nope", { status: 404 });
      }
      const ct = pathname.endsWith(".html") ? "text/html" : pathname.endsWith(".js") ? "text/javascript" : "application/octet-stream";
      return new Response(files[pathname], { status: 200, headers: { "Content-Type": ct, ETag: '"e1"' } });
    },
  };
}

const DIST_FILES = {
  "/ui/index.html": INDEX_HTML,
  "/ui/assets/index-abc123.js": "console.log('ui')",
  "/bin/clanker-drive-linux-amd64": "BINARY",
};

function setup(hooks = createSelfHostedHooks(), files = DIST_FILES, assetOpts = {}) {
  const assets = fakeAssets(files, assetOpts);
  const env = {
    ASSETS: assets,
    CLANKER_DRIVE_TOKENS: JSON.stringify({ [TOKEN]: { label: "laptop", scope: "rw" } }),
    DRIVE: {
      idFromName: (n) => n,
      // The handler may create a stub up front; calling it from /ui or /bin would be a bug.
      get: () =>
        new Proxy(
          {},
          {
            get(_t, prop) {
              if (prop === "then") return undefined;
              throw new Error(`the Durable Object must not be used by /ui or /bin (stub.${String(prop)})`);
            },
          },
        ),
    },
  };
  const handler = createDriveHandler(hooks);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const get = (path, init = {}) => handler.fetch(new Request(`https://drive.example${path}`, init), env, ctx);
  return { get, assets };
}

test("/ui is public, served from dist/ui with a strict CSP", async () => {
  const { get } = setup();
  const res = await get("/ui/");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), INDEX_HTML);
  assert.equal(res.headers.get("Content-Type"), "text/html");
  assert.equal(res.headers.get("Content-Security-Policy"), UI_CSP);
  assert.match(UI_CSP, /script-src 'self'(;|$)/);
  assert.match(UI_CSP, /connect-src 'self'(;|$)/);
  assert.match(UI_CSP, /img-src 'self' blob: data:(;|$)/);
  assert.doesNotMatch(UI_CSP, /unsafe-inline|unsafe-eval/);
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(res.headers.get("Cache-Control"), "no-cache");
  // Static only: no drive data, so no version header from the authenticated API either.
  assert.equal(res.headers.get("X-Clanker-Drive-Version"), null);
});

test("/ui deep links fall back to index.html (SPA routing)", async () => {
  const { get, assets } = setup();
  for (const p of ["/ui/deep/link", "/ui/file?path=notes%2Fa.md&history=1", "/ui/activity", "/ui/assets/", "/ui/assets/a/b.js"]) {
    const res = await get(p);
    assert.equal(res.status, 200, p);
    assert.equal(await res.text(), INDEX_HTML, p);
    assert.equal(res.headers.get("Content-Security-Policy"), UI_CSP, p);
  }
  assert.ok(assets.requested.every((p) => p.startsWith("/ui/")), `only dist/ui is read: ${assets.requested}`);
});

test("/ui redirects to /ui/ and serves hashed assets as immutable", async () => {
  const { get } = setup();
  const redirect = await get("/ui?x=1");
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("Location"), "/ui/?x=1");

  const js = await get("/ui/assets/index-abc123.js");
  assert.equal(js.status, 200);
  assert.equal(await js.text(), "console.log('ui')");
  assert.match(js.headers.get("Cache-Control"), /immutable/);
  assert.equal(js.headers.get("Content-Security-Policy"), UI_CSP);

  const missing = await get("/ui/assets/index-gone.js");
  assert.equal(missing.status, 404, "a stale hashed asset is a 404, not index.html");

  const head = await get("/ui/", { method: "HEAD" });
  assert.equal(head.status, 200);

  const post = await get("/ui/", { method: "POST", body: "x" });
  assert.equal(post.status, 405);
});

test("/ui cannot be used to reach the binaries", async () => {
  const { get, assets } = setup();
  for (const p of ["/ui/assets/..%2F..%2Fbin%2Fclanker-drive-linux-amd64", "/ui/%2e%2e/bin/clanker-drive-linux-amd64", "/ui/../bin/linux-amd64"]) {
    const res = await get(p);
    const body = await res.text();
    assert.notEqual(body, "BINARY", p);
  }
  assert.ok(!assets.requested.includes("/bin/clanker-drive-linux-amd64"), `binary never fetched without auth: ${assets.requested}`);
});

test("/bin still requires bearer auth and is served from dist/bin", async () => {
  const { get, assets } = setup();
  const anon = await get("/bin/linux-amd64");
  assert.equal(anon.status, 401);
  const bad = await get("/bin/linux-amd64", { headers: { Authorization: "Bearer wrong-token-0123456789" } });
  assert.equal(bad.status, 401);
  assert.equal(assets.requested.length, 0);

  const ok = await get("/bin/linux-amd64", { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "BINARY");
  assert.deepEqual(assets.requested, ["/bin/clanker-drive-linux-amd64"]);
  assert.equal(ok.headers.get("Content-Type"), "application/octet-stream");
});

test("/bin falls back to binaries at the assets root (the layout before dist/bin + dist/ui)", async () => {
  const { get, assets } = setup(createSelfHostedHooks(), { "/clanker-drive-linux-amd64": "OLD-LAYOUT" });
  const ok = await get("/bin/linux-amd64", { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "OLD-LAYOUT");
  assert.deepEqual(assets.requested, ["/bin/clanker-drive-linux-amd64", "/clanker-drive-linux-amd64"]);
  const missing = await get("/bin/darwin-arm64", { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(missing.status, 404);
});

test("/bin never serves an SPA not-found page as a binary", async () => {
  // Like not_found_handling = "single-page-application": unknown paths answer 200 with index.html.
  const { get } = setup(createSelfHostedHooks(), { "/clanker-drive-linux-amd64": "OLD-LAYOUT" }, { spa: true });
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  const ok = await get("/bin/linux-amd64", auth);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "OLD-LAYOUT");
  assert.equal((await get("/bin/darwin-arm64", auth)).status, 404);
});

test("the rest of the API stays behind auth, and /d/:id/ui is not the UI", async () => {
  const { get } = setup();
  for (const p of ["/v1/files", "/v1/health", "/install", "/d/main/ui/", "/uix", "/"]) {
    const res = await get(p);
    assert.equal(res.status, 401, p);
  }
});

test("/ui is opt-in: only hosts that set serveUi serve it", async () => {
  const base = createSelfHostedHooks();
  assert.equal(base.serveUi, true);
  const { serveUi: _omit, ...withoutUi } = base;
  for (const hooks of [withoutUi, { ...base, serveUi: false }, { ...withoutUi, handleDistribution: true }]) {
    const { get } = setup(hooks);
    const res = await get("/ui/");
    assert.equal(res.status, 401);
  }
  const { get } = setup({ ...base, handleDistribution: false, serveUi: true });
  assert.equal((await get("/ui/")).status, 200);
});

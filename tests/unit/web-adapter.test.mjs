import test from "node:test";
import assert from "node:assert/strict";
import { createHttpDriveApi } from "../../web/src/api/http.ts";
import { ApiError } from "../../web/src/api/types.ts";
import { resolveDriveUrl } from "../../web/src/app/session.ts";
import { diffLines } from "../../web/src/lib/diff.ts";

/** Fake fetch: routes by pathname to handlers, records every call. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (input, init = {}) => {
    const url = new URL(String(input), "https://drive.example");
    const headers = new Headers(init.headers);
    const call = { url, method: init.method ?? "GET", headers, body: init.body, credentials: init.credentials };
    calls.push(call);
    const handler = routes[url.pathname];
    if (!handler) return Response.json({ error: { code: "not_found", message: `no route ${url.pathname}` } }, { status: 404 });
    const out = await handler(call);
    return out instanceof Response ? out : Response.json(out);
  };
  return { fn, calls };
}

const rec = (path, seq, extra = {}) => ({
  path,
  seq,
  hash: "h",
  size: 3,
  deleted: false,
  storage: "inline",
  content_type: "text/markdown",
  content: "abc",
  updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
  updated_by: `agent-${seq}`,
  ...extra,
});

test("sends the bearer token on every call, same-origin by default, and never cookies", async () => {
  const f = fakeFetch({
    "/v1/files": () => ({ count: 0, latest_seq: 0, files: [] }),
    "/v1/file": () => rec("notes/a.md", 1),
    "/v1/search": () => ({ query: "x", mode: "fts", hits: [] }),
    "/v1/history": () => ({ path: "notes/a.md", versions: [] }),
  });
  const api = createHttpDriveApi({ token: "tok-123", fetch: f.fn });
  await api.listFiles();
  await api.listFiles("notes/");
  await api.getFile("notes/a b&c.md");
  await api.search("hello world", "notes/");
  await api.history("notes/a.md");
  await api.history("notes/a.md", 7);

  for (const c of f.calls) {
    assert.equal(c.headers.get("Authorization"), "Bearer tok-123");
    assert.equal(c.credentials, "omit");
  }
  const urls = f.calls.map((c) => c.url.pathname + c.url.search);
  assert.deepEqual(urls, [
    "/v1/files",
    "/v1/files?prefix=notes%2F",
    "/v1/file?path=notes%2Fa+b%26c.md",
    "/v1/search?q=hello+world&prefix=notes%2F",
    "/v1/history?path=notes%2Fa.md",
    "/v1/history?path=notes%2Fa.md&seq=7",
  ]);
  assert.equal(f.calls[2].url.searchParams.get("path"), "notes/a b&c.md");
});

test("addresses one drive via /d/:driveId and honours a base URL", async () => {
  const f = fakeFetch({ "/d/team%20one/v1/files": () => ({ count: 0, latest_seq: 0, files: [] }) });
  const api = createHttpDriveApi({ baseUrl: "https://drive.example/", token: "t", driveId: "team one", fetch: f.fn });
  await api.listFiles();
  assert.equal(f.calls[0].url.href, "https://drive.example/d/team%20one/v1/files");
});

test("maps error envelopes to ApiError with status and code", async () => {
  const f = fakeFetch({
    "/v1/file": () => Response.json({ error: { code: "not_found", message: "file 'x' not found" } }, { status: 404 }),
    "/v1/health": () => new Response("boom", { status: 500 }),
  });
  const api = createHttpDriveApi({ token: "t", fetch: f.fn });
  await assert.rejects(api.getFile("x"), (err) => err instanceof ApiError && err.status === 404 && err.code === "not_found" && /not found/.test(err.message));
  await assert.rejects(api.health(), (err) => err instanceof ApiError && err.status === 500 && err.message === "HTTP 500");
});

test("fetchRaw returns the live bytes, or a stored version's bytes with seq", async () => {
  const f = fakeFetch({
    "/v1/file": () => new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png" } }),
    "/v1/history": () => new Response(new Uint8Array([9]), { headers: { "Content-Type": "image/png" } }),
  });
  const api = createHttpDriveApi({ token: "t", fetch: f.fn });
  const live = await api.fetchRaw("img/a.png");
  assert.deepEqual([...new Uint8Array(await live.arrayBuffer())], [1, 2, 3]);
  assert.equal(live.type, "image/png");
  const old = await api.fetchRaw("img/a.png", 4);
  assert.deepEqual([...new Uint8Array(await old.arrayBuffer())], [9]);
  assert.equal(f.calls[0].url.search, "?path=img%2Fa.png&raw=1");
  assert.equal(f.calls[1].url.search, "?path=img%2Fa.png&seq=4&raw=1");
  assert.equal(f.calls[1].headers.get("Authorization"), "Bearer t");
});

test("restore POSTs path and seq as JSON", async () => {
  const f = fakeFetch({ "/v1/restore": (c) => rec(JSON.parse(c.body).path, 12) });
  const api = createHttpDriveApi({ token: "t", fetch: f.fn });
  const out = await api.restore("notes/a.md", 3);
  assert.equal(out.seq, 12);
  assert.equal(f.calls[0].method, "POST");
  assert.equal(f.calls[0].headers.get("Content-Type"), "application/json");
  assert.deepEqual(JSON.parse(f.calls[0].body), { path: "notes/a.md", seq: 3 });
});

test("canWrite follows the token scope from /v1/health (cached, retried after failure)", async () => {
  let scope = "ro";
  let fail = true;
  const f = fakeFetch({
    "/v1/health": () => (fail ? Response.json({ error: { code: "x", message: "down" } }, { status: 503 }) : { scope, latest_seq: 5, live_files: 1, total_bytes: 3 }),
  });
  const api = createHttpDriveApi({ token: "t", fetch: f.fn });
  await assert.rejects(api.canWrite());
  fail = false;
  assert.equal(await api.canWrite(), false);
  scope = "rw";
  assert.equal(await api.canWrite(), false, "scope is cached for the session");
  assert.equal(f.calls.length, 2);
  assert.equal(await createHttpDriveApi({ token: "t", fetch: f.fn }).canWrite(), true);
});

test("activity walks /v1/changes backwards: newest first, paged with `before`", async () => {
  // 30 paths, each with a sparse latest seq (3, 6, ... 90), like the files table behind /v1/changes.
  const all = Array.from({ length: 30 }, (_, i) => rec(`f${i}.md`, (i + 1) * 3, i === 4 ? { deleted: true } : {}));
  const f = fakeFetch({
    "/v1/health": () => ({ scope: "rw", latest_seq: 90, live_files: 30, total_bytes: 0 }),
    "/v1/changes": (c) => {
      const since = Number(c.url.searchParams.get("since"));
      const limit = Math.min(Number(c.url.searchParams.get("limit") ?? 100), 4); // tiny pages exercise the cursor
      const rows = all.filter((r) => r.seq > since);
      return { changes: rows.slice(0, limit), latest_seq: 90, has_more: rows.length > limit };
    },
  });
  const api = createHttpDriveApi({ token: "t", fetch: f.fn });

  const first = await api.activity({ limit: 10 });
  assert.deepEqual(first.entries.map((e) => e.seq), [90, 87, 84, 81, 78, 75, 72, 69, 66, 63]);
  assert.deepEqual(Object.keys(first.entries[0]).sort(), ["deleted", "path", "seq", "size", "updated_at", "updated_by"]);
  assert.equal(first.entries[0].updated_by, "agent-90");
  assert.equal(first.next, 63);

  const seen = [...first.entries];
  let next = first.next;
  while (next !== null) {
    const page = await api.activity({ before: next, limit: 10 });
    assert.ok(page.entries.every((e) => e.seq < next));
    seen.push(...page.entries);
    next = page.next;
  }
  assert.deepEqual(seen.map((e) => e.seq), all.map((r) => r.seq).reverse(), "every change exactly once, newest first");
  assert.equal(seen.find((e) => e.path === "f4.md").deleted, true);
});

test("activity on an empty drive", async () => {
  const f = fakeFetch({
    "/v1/health": () => ({ scope: "ro", latest_seq: 0, live_files: 0, total_bytes: 0 }),
    "/v1/changes": () => ({ changes: [], latest_seq: 0, has_more: false }),
  });
  const out = await createHttpDriveApi({ token: "t", fetch: f.fn }).activity();
  assert.deepEqual(out, { entries: [], next: null });
});

test("login drive URL must stay on the page's origin (CSP connect-src 'self')", () => {
  const origin = "https://drive.example";
  assert.deepEqual(resolveDriveUrl("", origin), { ok: true, baseUrl: "" });
  assert.deepEqual(resolveDriveUrl("https://drive.example", origin), { ok: true, baseUrl: "" });
  assert.deepEqual(resolveDriveUrl("https://drive.example/d/main/", origin), { ok: true, baseUrl: "/d/main" });
  assert.deepEqual(resolveDriveUrl("/d/main", origin), { ok: true, baseUrl: "/d/main" });
  assert.equal(resolveDriveUrl("https://evil.example", origin).ok, false);
  assert.equal(resolveDriveUrl("http://[bad", origin).ok, false);
});

test("diffLines: LCS line diff", () => {
  assert.deepEqual(diffLines("a\nb\nc", "a\nc\nd"), [
    { kind: "same", text: "a" },
    { kind: "removed", text: "b" },
    { kind: "same", text: "c" },
    { kind: "added", text: "d" },
  ]);
  assert.equal(diffLines("x\n".repeat(3000), "y\n".repeat(3000)), null, "too large to diff");
});

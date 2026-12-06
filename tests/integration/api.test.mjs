// End-to-end tests against a real Worker + SQLite Durable Object under `wrangler dev`.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { RO, RW, startServer } from "../helpers/server.mjs";

let s;
before(async () => {
  s = await startServer({ config: "tests/wrangler.test.toml" });
});
after(async () => s?.stop());

const put = (path, body, extra = {}) => s.req("PUT", "/v1/doc", { body: { path, body, ...extra } });
const read = async (path) => (await s.req("GET", "/v1/doc", { query: { path } })).json;

describe("auth & headers", () => {
  test("every response carries X-KB-Version, including 401/404", async () => {
    for (const [path, token, status] of [["/v1/tree", RW, 200], ["/v1/tree", null, 401], ["/v1/tree", "wrong-token-000000000", 401], ["/nope", RW, 404]]) {
      const r = await s.req("GET", path, { token });
      assert.equal(r.status, status, path);
      assert.match(r.headers.get("x-kb-version") ?? "", /^\d+$/);
    }
  });

  test("distribution endpoints require auth and serve the bundle", async () => {
    assert.equal((await s.req("GET", "/cli", { token: null })).status, 401);
    const cli = await s.req("GET", "/cli", { token: RO });
    assert.equal(cli.status, 200);
    assert.ok(cli.text.startsWith("#!/usr/bin/env python3"));
    assert.match(cli.text, new RegExp(`^CLI_VERSION = ${cli.headers.get("x-kb-version")}$`, "m"));
    const skill = await s.req("GET", "/skill", { token: RO });
    assert.ok(skill.text.startsWith("---\nname: kb"));
    const install = await s.req("GET", "/install", { token: RO });
    assert.ok(install.text.startsWith("#!/bin/sh"));
    assert.ok(!install.text.includes(RO), "installer must never embed the token");
  });

  test("ro tokens can read but every write endpoint returns 403", async () => {
    assert.equal((await s.req("GET", "/v1/health", { token: RO })).status, 200);
    assert.equal((await s.req("POST", "/v1/sql", { token: RO, body: { query: "SELECT 1" } })).status, 200);
    for (const [m, p] of [["PUT", "/v1/doc"], ["PATCH", "/v1/doc"], ["POST", "/v1/note"], ["POST", "/v1/move"], ["POST", "/v1/archive"], ["POST", "/v1/import"], ["POST", "/v1/redact"], ["POST", "/v1/backup"]]) {
      const r = await s.req(m, p, { token: RO, body: { path: "tasks/active.md", body: "x", text: "x" } });
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.equal(r.json.error.code, "forbidden");
    }
  });

  test("405 on wrong method, 400 on bad JSON", async () => {
    assert.equal((await s.req("DELETE", "/v1/doc")).status, 405);
    const res = await fetch(s.url + "/v1/note", { method: "POST", headers: { Authorization: `Bearer ${RW}` }, body: "{nope" });
    assert.equal(res.status, 400);
  });
});

describe("PUT /v1/doc", () => {
  test("creates, validates taxonomy/summary/cap/secrets", async () => {
    const r = await put("domains/homelab/networking.md", "# Networking\n\n- VLAN 10: trusted\n- DNS: pihole at 10.0.0.2\n", {
      summary: "Home network VLANs, DNS resolvers and router setup",
      tags: "homelab dns",
    });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.version, 1);

    assert.equal((await put("notes/x.md", "x", { summary: "a valid summary" })).json.error.code, "invalid_root");
    assert.equal((await put("projects/a/b/c.md", "x", { summary: "a valid summary" })).json.error.code, "invalid_depth");
    assert.equal((await put("projects/abc/index.md", "x")).json.error.code, "summary_required");
    assert.equal((await put("projects/abc/index.md", "x", { summary: "short" })).json.error.code, "invalid_summary");
    const big = await put("projects/abc/index.md", "line\n".repeat(301), { summary: "a valid summary here" });
    assert.equal(big.status, 413);
    assert.equal(big.json.error.code, "line_cap");
    const secret = await put("projects/abc/index.md", "aws AKIAIOSFODNN7EXAMPLE", { summary: "a valid summary here" });
    assert.equal(secret.status, 422);
    assert.deepEqual(secret.json.error.details.kinds, ["aws_access_key_id"]);
    const jwt = await put("projects/abc/index.md", "ok", { summary: "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmN" });
    assert.equal(jwt.status, 422);
    assert.equal((await put("archive/projects/abc/index.md", "x", { summary: "a valid summary here" })).json.error.code, "archive_is_read_only");
  });

  test("near-duplicate gate blocks, --new (force_new) overrides", async () => {
    const dup = await put("domains/homelab/network.md", "# Net\n", { summary: "Homelab network: VLANs and DNS resolvers" });
    assert.equal(dup.status, 409, dup.text);
    assert.equal(dup.json.error.code, "near_duplicate");
    assert.equal(dup.json.error.details.candidates[0].path, "domains/homelab/networking.md");
    const forced = await put("domains/homelab/network.md", "# Net\n", { summary: "Homelab network: VLANs and DNS resolvers", force_new: true });
    assert.equal(forced.status, 201);
    const unrelated = await put("domains/finance/taxes.md", "# Taxes\n", { summary: "Yearly tax filing checklist and deadlines" });
    assert.equal(unrelated.status, 201, unrelated.text);
  });

  test("replace requires matching expected_version (409 otherwise) and snapshots history", async () => {
    const p = "domains/finance/taxes.md";
    const noVer = await put(p, "# Taxes v2\n");
    assert.equal(noVer.status, 409);
    assert.equal(noVer.json.error.code, "version_required");
    assert.equal(noVer.json.error.details.current_version, 1);
    const stale = await put(p, "# Taxes v2\n", { expected_version: 7 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.code, "version_conflict");
    const ok = await put(p, "# Taxes v2\n", { expected_version: 1, change_note: "rewrite" });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.version, 2);
    const doc = await read(p);
    assert.equal(doc.body, "# Taxes v2\n");
    assert.equal(doc.summary, "Yearly tax filing checklist and deadlines", "summary kept when omitted on replace");
    const same = await put(p, "# Taxes v2\n", { expected_version: 2 });
    assert.equal(same.json.unchanged, true);
    const h = (await s.req("GET", "/v1/history", { query: { path: p } })).json;
    assert.deepEqual(h.versions.map((v) => v.version), [2, 1]);
    assert.equal(h.versions[0].changed_by, "test-writer");
    assert.equal(h.versions[0].change_note, "rewrite");
    const v1 = (await s.req("GET", "/v1/history", { query: { path: p, version: 1 } })).json;
    assert.equal(v1.body, "# Taxes\n");
  });
});

describe("PATCH /v1/doc", () => {
  const p = "domains/homelab/networking.md";

  test("surgical replace + version snapshot", async () => {
    const r = await s.req("PATCH", "/v1/doc", { body: { path: p, old_str: "pihole at 10.0.0.2", new_str: "adguard at 10.0.0.3", change_note: "swap dns" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.version, 2);
    const doc = await read(p);
    assert.match(doc.body, /adguard at 10\.0\.0\.3/);
    assert.doesNotMatch(doc.body, /pihole/);
    const v1 = (await s.req("GET", "/v1/history", { query: { path: p, version: 1 } })).json;
    assert.match(v1.body, /pihole/);
  });

  test("no match returns nearest-line hint; ambiguous match asks for context", async () => {
    const miss = await s.req("PATCH", "/v1/doc", { body: { path: p, old_str: "- VLAN 10: trustd", new_str: "x" } });
    assert.equal(miss.status, 400);
    assert.equal(miss.json.error.code, "no_match");
    assert.equal(miss.json.error.details.nearest.line, 3);
    assert.match(miss.json.error.message, /closest line 3: "- VLAN 10: trusted"/);
    const amb = await s.req("PATCH", "/v1/doc", { body: { path: p, old_str: "- ", new_str: "* " } });
    assert.equal(amb.json.error.code, "ambiguous_match");
    assert.equal(amb.json.error.details.count, 2);
  });

  test("rejects append, secrets, cap overflow, stale version; supports metadata-only", async () => {
    assert.equal((await s.req("PATCH", "/v1/doc", { body: { path: p, append: "more" } })).json.error.code, "no_append");
    assert.equal((await s.req("PATCH", "/v1/doc", { body: { path: p, old_str: "trusted", new_str: "ghp_" + "x".repeat(36) } })).status, 422);
    assert.equal((await s.req("PATCH", "/v1/doc", { body: { path: p, old_str: "trusted", new_str: "a\n".repeat(300) } })).status, 413);
    assert.equal((await s.req("PATCH", "/v1/doc", { body: { path: p, old_str: "trusted", new_str: "t", expected_version: 1 } })).status, 409);
    const meta = await s.req("PATCH", "/v1/doc", { body: { path: p, tags: "homelab dns network", review_at: "2027-01-15" } });
    assert.equal(meta.status, 200, meta.text);
    const doc = await read(p);
    assert.equal(doc.tags, "homelab dns network");
    assert.equal(doc.review_at, "2027-01-15");
    assert.equal((await s.req("PATCH", "/v1/doc", { body: { path: "tasks/nope.md", old_str: "a", new_str: "b" } })).status, 404);
  });
});

describe("search", () => {
  test("auto-quoted FTS5 never throws on hostile input", async () => {
    await put("projects/edge-api/index.md", "# Edge API\n\nBuilt on cloudflare-workers with foo:bar routing. NOT a monolith.\n", {
      summary: "Edge API project running on Cloudflare Workers",
      tags: "cloudflare",
    });
    for (const q of ["cloudflare-workers", "foo:bar", "NOT", '"unbalanced', "(paren", "a*b", "NEAR(x y)", "^col", "-- ;"]) {
      const r = await s.req("GET", "/v1/search", { query: { q } });
      assert.equal(r.status, 200, `${q}: ${r.text}`);
    }
    const hit = (await s.req("GET", "/v1/search", { query: { q: "cloudflare-workers" } })).json;
    assert.equal(hit.mode, "fts");
    assert.equal(hit.results[0].path, "projects/edge-api/index.md");
    const colon = (await s.req("GET", "/v1/search", { query: { q: "foo:bar" } })).json;
    assert.equal(colon.results[0].path, "projects/edge-api/index.md");
  });

  test("LIKE fallback when FTS returns nothing (e.g. substrings)", async () => {
    const r = (await s.req("GET", "/v1/search", { query: { q: "onolit" } })).json;
    assert.equal(r.mode, "like");
    assert.equal(r.results[0].path, "projects/edge-api/index.md");
  });

  test("prefix filter, raw mode and raw syntax errors", async () => {
    const pre = (await s.req("GET", "/v1/search", { query: { q: "dns", prefix: "projects/" } })).json;
    assert.ok(pre.results.every((x) => x.path.startsWith("projects/")));
    const raw = (await s.req("GET", "/v1/search", { query: { q: "cloudflare OR adguard", raw: 1 } })).json;
    assert.ok(raw.count >= 2);
    const bad = await s.req("GET", "/v1/search", { query: { q: '"unbalanced', raw: 1 } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, "invalid_fts_query");
  });
});

describe("POST /v1/sql", () => {
  test("selects with column names and row cap", async () => {
    const r = (await s.req("POST", "/v1/sql", { body: { query: "SELECT path, version FROM docs ORDER BY path;" } })).json;
    assert.deepEqual(r.columns, ["path", "version"]);
    assert.ok(r.rows.length >= 3);
    const many = (await s.req("POST", "/v1/sql", { body: { query: "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 500) SELECT i FROM n" } })).json;
    assert.equal(many.rows.length, 200);
    assert.equal(many.row_count, 500);
    assert.equal(many.truncated, true);
  });

  test("rejects semicolons / multiple statements and non-SELECT", async () => {
    for (const query of ["SELECT 1; SELECT 2", "SELECT ';'", "DELETE FROM docs", "UPDATE docs SET body = ''", "DROP TABLE docs", "PRAGMA user_version = 9"]) {
      const r = await s.req("POST", "/v1/sql", { body: { query } });
      assert.ok([400, 403].includes(r.status), `${query}: ${r.status}`);
    }
  });

  test("WITH ... DELETE is rolled back via rowsWritten guard, even for rw tokens", async () => {
    const before = (await s.req("POST", "/v1/sql", { body: { query: "SELECT count(*) FROM docs" } })).json.rows[0][0];
    assert.ok(before > 0);
    for (const query of ["WITH x AS (SELECT 1) DELETE FROM docs", "WITH x AS (SELECT 1) DELETE FROM docs RETURNING path", "WITH x AS (SELECT 1) INSERT INTO doc_versions (path, version, summary, body, changed_by, created_at) SELECT 'a', 1, 's', 'b', 'c', 'd' FROM x"]) {
      const r = await s.req("POST", "/v1/sql", { body: { query } });
      assert.equal(r.status, 403, `${query}: ${r.text}`);
      assert.equal(r.json.error.code, "read_only");
    }
    const after = (await s.req("POST", "/v1/sql", { body: { query: "SELECT count(*) FROM docs" } })).json.rows[0][0];
    assert.equal(after, before);
    const fts = (await s.req("GET", "/v1/search", { query: { q: "adguard" } })).json;
    assert.equal(fts.count, 1);
  });
});

describe("note / move / archive", () => {
  test("note captures into inbox with generated path + summary and secret scan", async () => {
    const r = await s.req("POST", "/v1/note", { body: { text: "Look into replacing the NAS drives before warranty ends", tags: "homelab" } });
    assert.equal(r.status, 200, r.text);
    assert.match(r.json.path, /^inbox\/\d{4}-\d{2}-\d{2}-look-into-replacing-the-nas-drives-before-warranty\.md$/);
    const again = await s.req("POST", "/v1/note", { body: { text: "Look into replacing the NAS drives before warranty ends" } });
    assert.equal(again.json.path, r.json.path.replace(/\.md$/, "-2.md"));
    const titled = await s.req("POST", "/v1/note", { body: { text: "body", title: "Call ISP" } });
    assert.match(titled.json.path, /-call-isp\.md$/);
    const doc = await read(titled.json.path);
    assert.equal(doc.summary, "Call ISP");
    assert.equal(doc.body, "# Call ISP\n\nbody\n");
    assert.ok(doc.notices.some((n) => n.type === "inbox"));
    assert.equal((await s.req("POST", "/v1/note", { body: { text: "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz" } })).status, 422);
  });

  test("move rewrites inbound [[wikilinks]] atomically and carries history", async () => {
    await put("projects/kb/index.md", "# KB\n\nSee [[projects/kb/design.md]] and [[projects/kb/design|the design]].\n", { summary: "Knowledge base project overview and status" });
    await put("projects/kb/design.md", "# Design\n\nSelf: [[projects/kb/design.md#top]]\n", { summary: "Knowledge base architecture decisions record" , force_new: true});
    await put("tasks/active.md", "# Active\n\n- [ ] finish [[projects/kb/design.md]]\n- [ ] review [[projects/kb/index.md]]\n", { summary: "Active cross-project priorities and follow-ups" });
    const before = await read("projects/kb/design.md");
    assert.deepEqual(before.backlinks, ["projects/kb/index.md", "tasks/active.md"]);

    const r = await s.req("POST", "/v1/move", { body: { from: "projects/kb/design.md", to: "projects/kb/architecture.md" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.rewritten_docs, 2);
    assert.deepEqual(r.json.rewritten.map((x) => x.path).sort(), ["projects/kb/index.md", "tasks/active.md"]);

    assert.equal((await s.req("GET", "/v1/doc", { query: { path: "projects/kb/design.md" } })).status, 404);
    const moved = await read("projects/kb/architecture.md");
    assert.equal(moved.version, 2);
    assert.match(moved.body, /\[\[projects\/kb\/architecture\.md#top\]\]/);
    assert.deepEqual(moved.backlinks, ["projects/kb/index.md", "tasks/active.md"]);
    const idx = await read("projects/kb/index.md");
    assert.equal(idx.body, "# KB\n\nSee [[projects/kb/architecture.md]] and [[projects/kb/architecture.md|the design]].\n");
    assert.equal(idx.version, 2);
    const hist = (await s.req("GET", "/v1/history", { query: { path: "projects/kb/architecture.md" } })).json;
    assert.deepEqual(hist.versions.map((v) => v.version), [2, 1]);
    assert.match(hist.versions[0].change_note, /moved from projects\/kb\/design\.md/);
    const fts = (await s.req("GET", "/v1/search", { query: { q: "architecture decisions" } })).json;
    assert.equal(fts.results[0].path, "projects/kb/architecture.md");

    assert.equal((await s.req("POST", "/v1/move", { body: { from: "projects/kb/index.md", to: "tasks/active.md" } })).status, 409);
    assert.equal((await s.req("POST", "/v1/move", { body: { from: "projects/kb/index.md", to: "bad/path.md" } })).status, 400);
  });

  test("archive hides from tree/search, keeps links valid, unarchive restores", async () => {
    const r = await s.req("POST", "/v1/archive", { body: { path: "projects/edge-api/index.md", change_note: "shipped" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.to, "archive/projects/edge-api/index.md");
    const tree = (await s.req("GET", "/v1/tree")).json.paths;
    assert.ok(!tree.includes("archive/projects/edge-api/index.md"));
    const all = (await s.req("GET", "/v1/tree", { query: { all: 1 } })).json.paths;
    assert.ok(all.includes("archive/projects/edge-api/index.md"));
    assert.equal((await s.req("GET", "/v1/search", { query: { q: "monolith" } })).json.count, 0);
    assert.equal((await s.req("GET", "/v1/search", { query: { q: "monolith", all: 1 } })).json.count, 1);
    const doc = await read("archive/projects/edge-api/index.md");
    assert.equal(doc.archived, 1);
    assert.equal(doc.status, "archived");
    const missing = await s.req("GET", "/v1/doc", { query: { path: "projects/edge-api/index.md" } });
    assert.match(missing.json.error.message, /archived at archive\/projects\/edge-api\/index\.md/);

    const un = await s.req("POST", "/v1/archive", { body: { path: "projects/edge-api/index.md", unarchive: true } });
    assert.equal(un.status, 200, un.text);
    const back = await read("projects/edge-api/index.md");
    assert.equal(back.archived, 0);
    assert.equal(back.status, "active");
  });
});

describe("tree / brief / health", () => {
  test("tree returns paths by default, summaries opt-in, prefix scoped", async () => {
    const t = (await s.req("GET", "/v1/tree", { query: { prefix: "projects/kb" } })).json;
    assert.deepEqual(t.paths, ["projects/kb/architecture.md", "projects/kb/index.md"]);
    assert.equal(t.docs, undefined);
    const ts = (await s.req("GET", "/v1/tree", { query: { prefix: "projects/kb/", summaries: 1 } })).json;
    assert.equal(ts.docs[1].summary, "Knowledge base project overview and status");
  });

  test("brief packs project index, docs, tasks, inbox count and root counts", async () => {
    const b = (await s.req("GET", "/v1/brief", { query: { project: "KB" } })).json;
    assert.equal(b.project.slug, "kb");
    assert.equal(b.project.found, true);
    assert.equal(b.project.index.path, "projects/kb/index.md");
    assert.deepEqual(b.project.docs.map((d) => d.path), ["projects/kb/architecture.md"]);
    assert.match(b.tasks.body, /finish \[\[projects\/kb\/architecture\.md\]\]/);
    assert.equal(b.inbox.count, 3);
    assert.equal(b.roots.projects, 3);
    const none = (await s.req("GET", "/v1/brief", { query: { project: "unknown-thing" } })).json;
    assert.equal(none.project.found, false);
    const noProject = (await s.req("GET", "/v1/brief")).json;
    assert.equal(noProject.project, null);
  });

  test("health reports inbox, stale, near-cap, broken links, orphans; read shows notices", async () => {
    const old = "2026-01-01T00:00:00.000Z";
    const imp = await s.req("POST", "/v1/import", {
      body: {
        docs: [
          { path: "domains/legacy/old-notes.md", summary: "Old legacy notes nobody links to", body: "# Old\n\nSee [[domains/legacy/missing.md]]\n", created_at: old, updated_at: old },
          { path: "domains/legacy/big.md", summary: "A big doc that is close to the cap", body: "line\n".repeat(250) },
          { path: "tasks/renewals.md", summary: "Domain and certificate renewals", body: "# Renewals\n", review_at: "2026-02-01" },
        ],
      },
    });
    assert.equal(imp.status, 200, imp.text);
    const h = (await s.req("GET", "/v1/health")).json;
    assert.equal(h.ok, false);
    assert.equal(h.inbox.count, 3);
    assert.ok(h.inbox.oldest.path.startsWith("inbox/"));
    assert.deepEqual(h.stale.map((x) => x.path).sort(), ["domains/legacy/old-notes.md", "tasks/renewals.md"]);
    assert.deepEqual(h.near_cap, [{ path: "domains/legacy/big.md", line_count: 250 }]);
    assert.deepEqual(h.broken_links, [{ from: "domains/legacy/old-notes.md", target: "domains/legacy/missing.md" }]);
    assert.deepEqual(h.orphans.map((o) => o.path), ["domains/legacy/old-notes.md"]);

    const doc = await read("domains/legacy/old-notes.md");
    assert.deepEqual(doc.notices.map((n) => n.type).sort(), ["broken_link", "stale"]);
    assert.ok((await read("domains/legacy/big.md")).notices.some((n) => n.type === "near_cap"));
    assert.ok((await read("tasks/renewals.md")).notices.some((n) => n.type === "review_due"));
  });
});

describe("export / import / redact / backup", () => {
  test("export renders frontmatter; import restores into a fresh DO with --overwrite semantics", async () => {
    const ex = (await s.req("GET", "/v1/export")).json;
    assert.ok(ex.count >= 10);
    const d = ex.docs.find((x) => x.path === "projects/kb/index.md");
    assert.ok(d.markdown.startsWith('---\npath: "projects/kb/index.md"\nsummary: "Knowledge base project overview and status"\n'));
    const nd = await s.req("GET", "/v1/export", { query: { format: "ndjson" } });
    assert.match(nd.headers.get("content-type"), /ndjson/);
    assert.equal(nd.text.trim().split("\n").length, ex.count);

    // Re-import everything: all skipped since they exist.
    const skipRes = await s.req("POST", "/v1/import", { body: { docs: ex.docs.map((x) => ({ markdown: x.markdown })) } });
    assert.equal(skipRes.status, 200, skipRes.text);
    const skip = skipRes.json;
    assert.equal(skip.skipped, ex.count);
    assert.equal(skip.imported, 0);

    // Restore into a second, empty server from markdown-only records.
    const fresh = await startServer();
    try {
      const r = await fresh.req("POST", "/v1/import", { body: { docs: ex.docs.map((x) => ({ markdown: x.markdown })) } });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.imported, ex.count);
      const ex2 = (await fresh.req("GET", "/v1/export")).json;
      const strip = (docs) => docs.map(({ path, summary, body, tags, status, version, created_at, updated_at, review_at, archived }) => ({ path, summary, body, tags, status, version, created_at, updated_at, review_at, archived }));
      assert.deepEqual(strip(ex2.docs), strip(ex.docs));
      const q = (await fresh.req("GET", "/v1/search", { query: { q: "adguard" } })).json;
      assert.equal(q.count, 1, "FTS index rebuilt on import");
      // Overwrite bumps version.
      const ow = (await fresh.req("POST", "/v1/import", { body: { overwrite: true, docs: [{ markdown: d.markdown.replace("See ", "Read ") }] } })).json;
      assert.equal(ow.overwritten, 1);
      assert.equal((await fresh.req("GET", "/v1/doc", { query: { path: d.path } })).json.version, d.version + 1);
    } finally {
      await fresh.stop();
    }

    // Invalid payload is all-or-nothing.
    const bad = await s.req("POST", "/v1/import", { body: { docs: [{ path: "domains/ok/fine.md", summary: "valid summary here", body: "x" }, { path: "bad.md", body: "x" }] } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.details.errors[0].index, 1);
    assert.equal((await s.req("GET", "/v1/doc", { query: { path: "domains/ok/fine.md" } })).status, 404);
  });

  test("redact scrubs or purges a historical version but refuses the live one", async () => {
    const p = "domains/homelab/networking.md";
    const cur = (await read(p)).version;
    const live = await s.req("POST", "/v1/redact", { body: { path: p, version: cur } });
    assert.equal(live.status, 409);
    const r = await s.req("POST", "/v1/redact", { body: { path: p, version: 1 } });
    assert.equal(r.status, 200, r.text);
    const v1 = (await s.req("GET", "/v1/history", { query: { path: p, version: 1 } })).json;
    assert.equal(v1.body, "[REDACTED]");
    assert.match(v1.change_note, /redacted by test-writer/);
    const purge = await s.req("POST", "/v1/redact", { body: { path: p, version: 2, purge: true } });
    assert.equal(purge.json.action, "purged");
    assert.equal((await s.req("GET", "/v1/history", { query: { path: p, version: 2 } })).status, 404);
    assert.equal((await s.req("POST", "/v1/redact", { body: { path: p, version: 99 } })).status, 404);
  });

  test("backup writes NDJSON to R2 when bound; scheduled handler runs", async () => {
    const r = await s.req("POST", "/v1/backup");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.skipped, false);
    assert.equal(r.json.keys[1], "backups/latest.ndjson");
    assert.match(r.json.keys[0], /^backups\/\d{4}-\d{2}-\d{2}\.ndjson$/);
    const sched = await fetch(s.url + "/cdn-cgi/handler/scheduled");
    assert.equal(sched.status, 200);
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import * as g from "../../worker/src/guardrails.ts";

const throwsCode = (fn, code, status) =>
  assert.throws(fn, (e) => {
    assert.ok(e instanceof g.KbError, `expected KbError, got ${e}`);
    assert.equal(e.code, code, e.message);
    if (status) assert.equal(e.status, status);
    return true;
  });

test("validatePath accepts the 5-root taxonomy", () => {
  for (const p of [
    "projects/homelab/index.md",
    "projects/kb-v3/architecture.md",
    "domains/finance/taxes-2026.md",
    "tasks/active.md",
    "tasks/waiting-on.md",
    "inbox/2026-12-06-buy-ssd.md",
    "archive/projects/old-thing/index.md",
    "archive/inbox/2026-01-01-x.md",
  ])
    assert.equal(g.validatePath(p), p);
});

test("validatePath rejects bad roots, depth, case, traversal", () => {
  throwsCode(() => g.validatePath("notes/foo.md"), "invalid_root");
  throwsCode(() => g.validatePath("projects/foo.md"), "invalid_depth");
  throwsCode(() => g.validatePath("projects/a/b/c.md"), "invalid_depth");
  throwsCode(() => g.validatePath("domains/x.md"), "invalid_depth");
  throwsCode(() => g.validatePath("tasks/a/b.md"), "invalid_depth");
  throwsCode(() => g.validatePath("Projects/a/index.md"), "invalid_path");
  throwsCode(() => g.validatePath("projects/My_Proj/index.md"), "invalid_path");
  throwsCode(() => g.validatePath("projects/a--b/index.md"), "invalid_path");
  throwsCode(() => g.validatePath("projects/../tasks/active.md"), "invalid_path");
  throwsCode(() => g.validatePath("/tasks/active.md"), "invalid_path");
  throwsCode(() => g.validatePath("tasks/active.txt"), "invalid_path");
  throwsCode(() => g.validatePath("tasks/active.md/"), "invalid_path");
  throwsCode(() => g.validatePath("archive/archive/tasks/x.md"), "invalid_path");
  throwsCode(() => g.validatePath("archive/projects/x.md"), "invalid_depth");
  throwsCode(() => g.validatePath(""), "invalid_path");
  throwsCode(() => g.validatePath(42), "invalid_path");
});

test("summary, tags, status, review_at validation", () => {
  assert.equal(g.validateSummary("  Home network layout  "), "Home network layout");
  throwsCode(() => g.validateSummary("short"), "invalid_summary");
  throwsCode(() => g.validateSummary("x".repeat(181)), "invalid_summary");
  throwsCode(() => g.validateSummary("two\nlines here ok"), "invalid_summary");
  throwsCode(() => g.validateSummary(undefined), "summary_required");
  assert.equal(g.validateSummary(undefined, { optional: true }), null);

  assert.equal(g.normalizeTags("Infra, DNS  #homelab dns"), "infra dns homelab");
  assert.equal(g.normalizeTags(["a", "b"]), "a b");
  throwsCode(() => g.normalizeTags("bad_tag"), "invalid_tags");
  throwsCode(() => g.normalizeTags(Array.from({ length: 13 }, (_, i) => "t" + i)), "invalid_tags");

  assert.equal(g.validateStatus(undefined), "active");
  throwsCode(() => g.validateStatus("done"), "invalid_status");

  assert.equal(g.validateReviewAt("2026-12-20"), "2026-12-20");
  assert.equal(g.validateReviewAt("2026-12-20T10:00:00Z"), "2026-12-20T10:00:00Z");
  assert.equal(g.validateReviewAt(""), null);
  throwsCode(() => g.validateReviewAt("next week"), "invalid_review_at");
});

test("300-line hard cap and line counting", () => {
  assert.equal(g.countLines("a\nb\n"), 2);
  assert.equal(g.countLines("a\nb"), 2);
  assert.equal(g.validateBody("x\n".repeat(300)).lineCount, 300);
  throwsCode(() => g.validateBody("x\n".repeat(301)), "line_cap", 413);
  throwsCode(() => g.validateBody("   \n"), "empty_body");
  assert.equal(g.validateBody("a\r\nb").body, "a\nb");
});

test("secret scanning catches common credential shapes", () => {
  const cases = {
    aws_access_key_id: "key AKIAIOSFODNN7EXAMPLE here",
    openai_api_key: "sk-proj-abcdefghijklmnopqrstuvwxyz123456",
    anthropic_api_key: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
    github_token: "ghp_" + "a".repeat(36),
    github_fine_grained_pat: "github_pat_11ABCDEFG0123456789_abcdefghij",
    private_key: "-----BEGIN OPENSSH PRIVATE KEY-----",
    jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
  };
  for (const [kind, text] of Object.entries(cases)) assert.deepEqual(g.findSecrets(text), [kind], kind);
  assert.deepEqual(g.findSecrets("rsa public key, skeleton, task-list, AKIA lowercase akiaxxxx"), []);
  throwsCode(() => g.assertNoSecrets("fine", "AKIAIOSFODNN7EXAMPLE"), "secret_detected", 422);
});

test("FTS5 auto-quoting neutralizes syntax", () => {
  assert.equal(g.buildFtsQuery("cloudflare-workers"), '"cloudflare-workers"');
  assert.equal(g.buildFtsQuery("foo:bar NOT baz"), '"foo:bar" "NOT" "baz"');
  assert.equal(g.buildFtsQuery('"unbalanced quote'), '"unbalanced" "quote"');
  assert.equal(g.buildFtsQuery("a OR b", "OR"), '"a" OR "OR" OR "b"');
  assert.equal(g.buildFtsQuery('  " ( ) * '), null);
  assert.equal(g.buildFtsQuery("(near) col:*"), '"(near)" "col:*"');
});

test("near-duplicate scoring", () => {
  const a = { path: "domains/homelab/networking.md", summary: "Home network VLANs and DNS setup" };
  const b = { path: "domains/homelab/network.md", summary: "Homelab network: VLANs, DNS resolvers" };
  const c = { path: "domains/finance/taxes.md", summary: "Yearly tax filing checklist" };
  assert.ok(g.duplicateScore(a, b) >= g.DUPLICATE_THRESHOLD);
  assert.equal(g.duplicateScore(a, c), 0);
  assert.ok(g.significantTerms("projects/kb-v3/index.md", "The KB architecture").includes("architecture"));
  assert.ok(!g.significantTerms("projects/kb-v3/index.md", "The KB architecture").includes("index"));
});

test("str_replace helpers: occurrences + nearest-match hint", () => {
  assert.equal(g.countOccurrences("a b a b a", "a"), 3);
  assert.equal(g.countOccurrences("abc", ""), 0);
  const body = "# Title\n\n- router: unifi dream machine\n- switch: 8 port\n";
  const hint = g.nearestMatch(body, "- router: unify dream machin");
  assert.equal(hint.line, 3);
  assert.equal(hint.text, "- router: unifi dream machine");
  assert.equal(hint.whitespace_only, false);
  assert.equal(g.nearestMatch(body, "-   switch:  8 port").whitespace_only, true);
});

test("wikilinks: parse, ignore code, rewrite variants", () => {
  const body = "See [[projects/a/index.md]], [[domains/x/y]] and [[projects/a/index.md|A]].\n`[[tasks/code.md]]`\n```\n[[tasks/fenced.md]]\n```\n";
  assert.deepEqual(g.parseWikilinks(body).sort(), ["domains/x/y.md", "projects/a/index.md"]);
  const r = g.rewriteWikilinks(
    "[[projects/a/index.md]] [[projects/a/index]] [[projects/a/index.md|alias]] [[projects/a/index.md#h]] [[projects/ab/index.md]]",
    "projects/a/index.md",
    "projects/b/index.md",
  );
  assert.equal(r.count, 4);
  assert.equal(r.body, "[[projects/b/index.md]] [[projects/b/index.md]] [[projects/b/index.md|alias]] [[projects/b/index.md#h]] [[projects/ab/index.md]]");
});

test("read-only SQL pre-check", () => {
  assert.equal(g.assertReadOnlySql("SELECT 1;  "), "SELECT 1");
  assert.equal(g.assertReadOnlySql("  -- comment\n with x as (select 1) select * from x"), "-- comment\n with x as (select 1) select * from x");
  throwsCode(() => g.assertReadOnlySql("SELECT 1; DELETE FROM docs"), "multiple_statements");
  throwsCode(() => g.assertReadOnlySql("SELECT ';'"), "multiple_statements");
  throwsCode(() => g.assertReadOnlySql("DELETE FROM docs"), "read_only", 403);
  throwsCode(() => g.assertReadOnlySql("PRAGMA table_list"), "read_only", 403);
  throwsCode(() => g.assertReadOnlySql(""), "invalid_sql");
});

test("markdown frontmatter round-trip", () => {
  const doc = {
    path: "domains/x/y.md", summary: 'Has "quotes": and colons', body: "# Y\n\nbody\n", tags: "a b",
    status: "active", version: 3, line_count: 3, created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-02-01T00:00:00.000Z", review_at: null, archived: 0,
  };
  const md = g.renderMarkdown(doc);
  assert.ok(md.startsWith('---\npath: "domains/x/y.md"\n'));
  const back = g.parseMarkdown(md);
  for (const k of ["path", "summary", "body", "tags", "status", "version", "created_at", "updated_at", "review_at"]) assert.deepEqual(back[k], doc[k], k);
  assert.deepEqual(g.parseMarkdown("no frontmatter"), { body: "no frontmatter" });
});

test("slugify, likeEscape, review dates", () => {
  assert.equal(g.slugify("Buy a new SSD (2TB) — Crucial!"), "buy-a-new-ssd-2tb-crucial");
  assert.ok(g.slugify("word ".repeat(40)).length <= 50);
  assert.equal(g.likeEscape("100%_a\\b"), "100\\%\\_a\\\\b");
  const now = new Date("2026-12-06T12:00:00Z");
  assert.equal(g.isReviewDue("2026-12-05", now), true);
  assert.equal(g.isReviewDue("2026-12-06", now), false);
  assert.equal(g.daysBetween("2026-10-01T00:00:00Z", now), 66);
});

test("inbox summaries are lenient", () => {
  assert.equal(g.validateSummary("Call ISP", { inbox: true }), "Call ISP");
  assert.equal(g.validateSummary(undefined, { inbox: true }), null);
  assert.throws(() => g.validateSummary("x".repeat(181), { inbox: true }));
});

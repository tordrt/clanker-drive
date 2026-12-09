import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createTestDrive } from "./helpers/do-sqlite.mjs";

const { createDriveHandler, EXPORT_FORMAT, EXPORT_FORMAT_VERSION } = await import("../../worker/src/lib.ts");

const sha256 = (s) => crypto.createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");

async function seed(drive) {
  const must = async (p) => {
    const r = await p;
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.data;
  };
  await must(drive.putFile({ path: "notes/a.md", content: "one", actor: "alice" }));
  await must(drive.putFile({ path: "notes/a.md", content: "two ✓", actor: "bob" }));
  await must(drive.putFile({ path: "secret/s.md", content: "hidden", actor: "alice" }));
  await must(drive.deleteFile({ path: "notes/a.md", actor: "alice" }));
  await must(drive.putFile({ path: "notes/b.md", content: "bee", actor: "alice" }));
  await must(drive.moveFile({ from: "notes/b.md", to: "notes/c.md", actor: "carol" }));
}

async function exportAll(drive, opts = {}) {
  const all = [];
  let after = 0;
  let pages = 0;
  for (;;) {
    const res = await drive.exportVersions({ ...opts, after });
    assert.equal(res.ok, true);
    all.push(...res.data.versions);
    assert.ok(res.data.next_after >= after, "cursor never moves backwards");
    after = res.data.next_after;
    pages++;
    if (!res.data.has_more) return { all, pages, last: res.data };
  }
}

test("exportVersions returns every version in seq order, tombstones and renames included", async () => {
  const { drive } = createTestDrive();
  await seed(drive);
  const { all, last } = await exportAll(drive);
  assert.deepEqual(
    all.map((v) => [v.seq, v.path, v.deleted]),
    [
      [1, "notes/a.md", false],
      [2, "notes/a.md", false],
      [3, "secret/s.md", false],
      [4, "notes/a.md", true],
      [5, "notes/b.md", false],
      [6, "notes/b.md", true],
      [7, "notes/c.md", false],
    ],
  );
  assert.equal(last.latest_seq, 7);
  assert.equal(last.next_after, 7);
  assert.deepEqual(
    all.map((v) => v.updated_by),
    ["alice", "bob", "alice", "alice", "alice", "carol", "carol"],
  );
  for (const v of all) {
    assert.match(v.updated_at, /^\d{4}-\d\d-\d\dT/);
    if (v.deleted) {
      assert.equal(v.hash, "");
      assert.equal(v.size, 0);
      assert.equal(v.content, undefined);
    } else {
      assert.equal(v.storage, "inline");
      assert.equal(v.hash, sha256(v.content), `hash of ${v.path}@${v.seq}`);
      assert.equal(v.size, Buffer.byteLength(v.content, "utf8"));
    }
  }
  assert.equal(all[1].content, "two ✓");
  // A rename keeps the bytes: same hash at the new path.
  assert.equal(all[6].hash, all[4].hash);
});

test("exportVersions pages by limit and byte budget without skipping or repeating", async () => {
  const { drive } = createTestDrive();
  await seed(drive);
  const full = (await exportAll(drive)).all.map((v) => v.seq);

  const byLimit = await exportAll(drive, { limit: 2 });
  assert.deepEqual(byLimit.all.map((v) => v.seq), full);
  assert.equal(byLimit.pages, 4);

  // Budget below one version still returns one version per page (no livelock).
  const big = "x".repeat(4000);
  await drive.putFile({ path: "notes/big1.md", content: big, actor: "a" });
  await drive.putFile({ path: "notes/big2.md", content: big, actor: "a" });
  const byBytes = await exportAll(drive, { maxBytes: 1024 });
  assert.deepEqual(byBytes.all.map((v) => v.seq), [...full, 8, 9]);
  assert.ok(byBytes.pages >= 3);

  const resumed = await drive.exportVersions({ after: 5 });
  assert.deepEqual(resumed.data.versions.map((v) => v.seq), [6, 7, 8, 9]);
  const done = await drive.exportVersions({ after: 9 });
  assert.deepEqual(done.data, { versions: [], next_after: 9, has_more: false, latest_seq: 9 });
});

test("exportVersions budgets pages by their JSON size, not the raw text size", async () => {
  const { drive } = createTestDrive();
  // 3,000 control characters are 3,000 bytes of text but about 18,000 bytes of JSON.
  const escaped = "\u0001".repeat(3000);
  await drive.putFile({ path: "a.txt", content: escaped, actor: "a" });
  await drive.putFile({ path: "b.txt", content: escaped, actor: "a" });
  const page = await drive.exportVersions({ maxBytes: 20_000 });
  assert.deepEqual(page.data.versions.map((v) => v.seq), [1]);
  assert.ok(JSON.stringify(page.data).length < 20_000 + 1024);
  assert.equal(page.data.has_more, true);
  const rest = await drive.exportVersions({ maxBytes: 20_000, after: page.data.next_after });
  assert.deepEqual(rest.data.versions.map((v) => v.seq), [2]);
  assert.equal(rest.data.versions[0].content, escaped);
});

test("exportVersions honours path scope, including an empty scope", async () => {
  const { drive } = createTestDrive();
  await seed(drive);
  const { all, last } = await exportAll(drive, { pathPrefixes: ["Notes/"] });
  assert.ok(all.length > 0);
  assert.ok(all.every((v) => v.path.startsWith("notes/")));
  assert.ok(!all.some((v) => v.path.startsWith("secret/")));
  assert.equal(last.next_after, 7);

  const none = await drive.exportVersions({ pathPrefixes: [] });
  assert.deepEqual(none.data.versions, []);
  assert.equal(none.data.has_more, false);
});

test("exportVersions bounds the rows it scans for a scoped token and still makes progress", async () => {
  const { drive, db } = createTestDrive();
  // 6,000 out-of-scope versions, then one in scope. Insert rows directly: the export only reads
  // file_versions, and 6,000 putFile calls would only slow the test down.
  const insert = db.prepare(
    `INSERT INTO file_versions (seq, path, content, hash, size, deleted, storage, content_type, blob_key, updated_at, updated_by)
     VALUES (?, ?, 'x', ?, 1, 0, 'inline', 'text/plain', NULL, '2026-01-01T00:00:00Z', 'a')`,
  );
  db.exec("BEGIN");
  for (let seq = 1; seq <= 6000; seq++) insert.run(seq, `other/f${seq}.md`, sha256("x"));
  insert.run(6001, "notes/in.md", sha256("x"));
  db.exec("COMMIT");
  db.prepare(`UPDATE meta SET value = '6001' WHERE key = 'seq'`).run();

  const first = await drive.exportVersions({ pathPrefixes: ["notes/"] });
  assert.deepEqual(first.data.versions, []);
  assert.equal(first.data.has_more, true);
  assert.equal(first.data.next_after, 5000);

  const second = await drive.exportVersions({ pathPrefixes: ["notes/"], after: first.data.next_after });
  assert.deepEqual(second.data.versions.map((v) => v.path), ["notes/in.md"]);
  assert.equal(second.data.has_more, false);
  assert.equal(second.data.next_after, 6001);
});

test("GET /v1/export/versions serves pages through createDriveHandler within the token's scope", async () => {
  const { drive } = createTestDrive();
  await seed(drive);
  let principal = { tokenId: "t", tokenHash: "h".repeat(64), label: "agent", scope: "ro", driveId: "drv_1" };
  const handler = createDriveHandler({
    async authenticate() {
      return principal;
    },
    getDriveStub() {
      return drive;
    },
  });
  const ctx = { waitUntil() {} };
  const get = async (q) => {
    const res = await handler.fetch(new Request(`https://api.example/d/drv_1/v1/export/versions${q}`), {}, ctx);
    return { status: res.status, body: await res.json() };
  };

  const full = await get("?limit=3");
  assert.equal(full.status, 200);
  assert.equal(full.body.format, EXPORT_FORMAT);
  assert.equal(full.body.format_version, EXPORT_FORMAT_VERSION);
  assert.equal(full.body.drive_id, "drv_1");
  assert.equal(full.body.path_prefixes, undefined);
  assert.deepEqual(full.body.versions.map((v) => v.seq), [1, 2, 3]);
  assert.equal(full.body.has_more, true);
  const next = await get(`?after=${full.body.next_after}`);
  assert.deepEqual(next.body.versions.map((v) => v.seq), [4, 5, 6, 7]);

  assert.equal((await get("?after=-1")).status, 400);
  assert.equal((await get("?limit=abc")).status, 400);

  principal = { ...principal, pathPrefixes: ["secret/"] };
  const scoped = await get("");
  assert.equal(scoped.status, 200);
  assert.deepEqual(scoped.body.path_prefixes, ["secret/"]);
  assert.deepEqual(scoped.body.versions.map((v) => v.path), ["secret/s.md"]);

  // A token for another drive cannot read this one.
  principal = { ...principal, driveId: "drv_other", pathPrefixes: undefined };
  assert.equal((await get("")).status, 403);
});

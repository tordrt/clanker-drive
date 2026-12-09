// `clanker-drive export` against a real `wrangler dev` Worker + SQLite DO + local R2: a drive with
// edits, deletes, renames, a restore, R2-backed text, binary files and one path with more versions
// than /v1/history lists must come back version for version, byte for byte.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RW_TOKEN = "export-rw-token-0123456789abcdef";
const RO_TOKEN = "export-ro-token-0123456789abcdef";

function hostTarget() {
  const osMap = { darwin: "darwin", linux: "linux" };
  const archMap = { arm64: "arm64", x64: "amd64" };
  return `${osMap[process.platform]}-${archMap[process.arch]}`;
}

const DRIVE_BIN = path.join(ROOT, "dist", "bin", `clanker-drive-${hostTarget()}`);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForServer(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/v1/health`, { headers: { Authorization: `Bearer ${RW_TOKEN}` } });
      if (r.ok) return;
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`wrangler dev did not become ready at ${url}`);
}

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function readExport(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const versions = fs
    .readFileSync(path.join(dir, "versions.ndjson"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return { manifest, versions };
}

const blobPath = (dir, hash) => path.join(dir, "blobs", hash.slice(0, 2), hash);

test("clanker-drive export brings back every version and its bytes", async (t) => {
  assert.ok(fs.existsSync(DRIVE_BIN), `Expected built Go binary at ${DRIVE_BIN}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-drive-export-"));
  const configPath = path.join(tmpRoot, "wrangler.r2.toml");
  const baseToml = fs.readFileSync(path.join(ROOT, "wrangler.toml"), "utf8");
  fs.writeFileSync(
    configPath,
    baseToml
      .replace('main = "worker/src/index.ts"', `main = "${path.join(ROOT, "worker", "src", "index.ts")}"`)
      .replace('directory = "./dist"', `directory = "${path.join(ROOT, "dist")}"`) +
      `\n[[r2_buckets]]\nbinding = "DRIVE_BUCKET"\nbucket_name = "clanker-drive-export-test"\n`,
    "utf8",
  );

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tokensJson = JSON.stringify({
    [RW_TOKEN]: { label: "exporter-rw", scope: "rw" },
    [RO_TOKEN]: { label: "exporter-ro", scope: "ro" },
  });
  const wrangler = spawn(
    path.join(ROOT, "node_modules", ".bin", "wrangler"),
    [
      "dev",
      "--local",
      "--config",
      configPath,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      path.join(tmpRoot, "wrangler-state"),
      "--var",
      `CLANKER_DRIVE_TOKENS:${tokensJson}`,
      // Text over 1 KiB goes to R2, so the export covers both inline and R2-backed text.
      "--var",
      "CLANKER_DRIVE_INLINE_MAX_BYTES:1024",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  let wranglerLogs = "";
  wrangler.stdout.on("data", (d) => (wranglerLogs += d.toString()));
  wrangler.stderr.on("data", (d) => (wranglerLogs += d.toString()));
  t.after(async () => {
    try {
      wrangler.kill("SIGTERM");
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  try {
    await waitForServer(baseUrl);
  } catch (err) {
    throw new Error(`${err.message}\nwrangler logs:\n${wranglerLogs}`);
  }

  const home = path.join(tmpRoot, "home");
  fs.mkdirSync(home);
  const envFor = (token) => ({
    PATH: process.env.PATH,
    HOME: home,
    CLANKER_DRIVE_URL: baseUrl,
    CLANKER_DRIVE_TOKEN: token,
    CLANKER_DRIVE_NO_UPGRADE_HINT: "1",
  });
  const rw = envFor(RW_TOKEN);
  const drive = (args, input, env = rw) => execFileSync(DRIVE_BIN, args, { env, input, encoding: "utf8" });
  const api = async (method, p, body) => {
    const r = await fetch(`${baseUrl}${p}`, {
      method,
      headers: { Authorization: `Bearer ${RW_TOKEN}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await r.json();
    assert.ok(r.ok, `${method} ${p}: ${JSON.stringify(json)}`);
    return json;
  };

  // --- Build a drive with history -------------------------------------------------------------
  // `bytes` is what each put version should export as, keyed by seq.
  const bytes = new Map();
  const put = (p, content) => {
    const rec = JSON.parse(drive(["write", p, "--json"], content));
    bytes.set(rec.seq, Buffer.from(content, "utf8"));
    return rec.seq;
  };
  put("notes/todo.md", "- [ ] one\n");
  put("notes/todo.md", "- [x] one\n- [ ] two\n");
  const patched = JSON.parse(drive(["patch", "notes/todo.md", "--old", "two", "--new", "deux", "--json"]));
  bytes.set(patched.seq, Buffer.from("- [x] one\n- [ ] deux\n"));
  const bigText = "long line of text that will spill to R2\n".repeat(60);
  put("docs/big.md", bigText);
  put("docs/big.md", bigText + "one more\n");
  put("Ünïcode/naïve café.md", "unicode ✓\n");

  const binA = crypto.randomBytes(300 * 1024);
  const binB = Buffer.concat([binA.subarray(0, 1000), crypto.randomBytes(5000)]);
  const binFile = path.join(tmpRoot, "image.bin");
  fs.writeFileSync(binFile, binA);
  const binRec1 = JSON.parse(drive(["write", "media/image.bin", "--file", binFile, "--content-type", "image/png", "--json"]));
  bytes.set(binRec1.seq, binA);
  fs.writeFileSync(binFile, binB);
  const binRec2 = JSON.parse(drive(["write", "media/image.bin", "--file", binFile, "--content-type", "image/png", "--json"]));
  bytes.set(binRec2.seq, binB);

  put("scratch/tmp.md", "temporary\n");
  drive(["rm", "scratch/tmp.md"]);
  // A rename is a delete at the old path plus a put of the same bytes at the new one.
  const moved = JSON.parse(drive(["mv", "notes/todo.md", "archive/todo.md", "--json"]));
  bytes.set(moved.file.seq, Buffer.from("- [x] one\n- [ ] deux\n"));
  drive(["mv", "media/image.bin", "media/renamed.bin"]);
  const renamedBin = JSON.parse(drive(["ls", "media/", "--json"])).files.find((f) => f.path === "media/renamed.bin");
  bytes.set(renamedBin.seq, binB);
  // Restore brings a deleted file back as a new version.
  const tmpHistory = JSON.parse(drive(["history", "scratch/tmp.md", "--json"]));
  const restored = JSON.parse(drive(["restore", "scratch/tmp.md", "--seq", String(tmpHistory.versions.at(-1).seq), "--json"]));
  bytes.set(restored.seq, Buffer.from("temporary\n"));

  // More versions of one path than /v1/history lists (100).
  for (let i = 0; i < 120; i++) {
    const rec = await api("PUT", "/v1/file", { path: "log/busy.md", content: `entry ${i}\n` });
    bytes.set(rec.seq, Buffer.from(`entry ${i}\n`));
  }
  const busyHistory = await api("GET", "/v1/history?path=log%2Fbusy.md");
  assert.equal(busyHistory.versions.length, 100, "history caps at 100, export must not");

  // --- Export (read-only token: export needs no write access) ---------------------------------
  const out = path.join(tmpRoot, "export");
  const ro = envFor(RO_TOKEN);
  const first = JSON.parse(drive(["export", out, "--json"], undefined, ro));
  const health = await api("GET", "/v1/health");

  const check = () => {
    const { manifest, versions } = readExport(out);
    assert.equal(manifest.format, "clanker-drive-export");
    assert.equal(manifest.format_version, 1);
    assert.equal(manifest.complete, true);
    assert.equal(manifest.source.drive_id, "main");
    assert.equal(manifest.source.url, baseUrl);
    const latest = versions.at(-1).seq;
    assert.equal(manifest.through_seq, latest);
    assert.equal(manifest.version_count, versions.length);

    // Strictly ascending seq; the drive's seq counter has no gaps and nothing was pruned, so
    // every seq from 1 to latest must be present.
    assert.deepEqual(
      versions.map((v) => v.seq),
      Array.from({ length: latest }, (_, i) => i + 1),
    );
    const hashes = new Set();
    for (const v of versions) {
      assert.match(v.updated_at, /^\d{4}-\d\d-\d\dT/);
      assert.ok(v.updated_by === "exporter-rw", `updated_by for ${v.path}@${v.seq}: ${v.updated_by}`);
      if (v.op === "delete") {
        assert.equal(v.sha256, undefined);
        assert.equal(v.size, 0);
        assert.ok(!bytes.has(v.seq), `seq ${v.seq} should be a put`);
        continue;
      }
      assert.equal(v.op, "put");
      const want = bytes.get(v.seq);
      assert.ok(want, `unexpected put at seq ${v.seq} (${v.path})`);
      const got = fs.readFileSync(blobPath(out, v.sha256));
      assert.ok(got.equals(want), `bytes of ${v.path}@${v.seq}`);
      assert.equal(v.sha256, sha256(want));
      assert.equal(v.size, want.length);
      hashes.add(v.sha256);
    }
    assert.equal(manifest.blob_count, hashes.size);
    assert.equal(fs.readdirSync(path.join(out, "blobs")).flatMap((d) => fs.readdirSync(path.join(out, "blobs", d))).length, hashes.size);
    return { manifest, versions };
  };

  const { versions } = check();
  assert.equal(first.new_versions, versions.length);
  assert.equal(versions.length, health.latest_seq);
  const byPath = (p) => versions.filter((v) => v.path === p);
  assert.equal(byPath("log/busy.md").length, 120);
  assert.deepEqual(
    byPath("notes/todo.md").map((v) => v.op),
    ["put", "put", "put", "delete"],
  );
  assert.deepEqual(byPath("scratch/tmp.md").map((v) => v.op), ["put", "delete", "put"]);
  assert.equal(byPath("media/image.bin")[0].content_type, "image/png");
  assert.equal(byPath("Ünïcode/naïve café.md").length, 1);
  // Rename keeps the hash; the R2 blob is stored once.
  assert.equal(byPath("media/renamed.bin")[0].sha256, byPath("media/image.bin")[1].sha256);
  // Each version agrees with what /v1/history says about it.
  for (const p of ["notes/todo.md", "media/image.bin", "docs/big.md"]) {
    const h = await api("GET", `/v1/history?path=${encodeURIComponent(p)}`);
    const fromHistory = h.versions
      .map((v) => ({ seq: v.seq, deleted: v.deleted, hash: v.deleted ? undefined : v.hash, at: v.updated_at }))
      .reverse();
    const fromExport = byPath(p).map((v) => ({ seq: v.seq, deleted: v.op === "delete", hash: v.sha256, at: v.updated_at }));
    assert.deepEqual(fromExport, fromHistory, p);
  }

  // --- Rerun: nothing new, then only what changed since -----------------------------------------
  const again = JSON.parse(drive(["export", out, "--json"], undefined, ro));
  assert.equal(again.new_versions, 0);
  assert.equal(again.new_blob_bytes, 0);

  put("notes/new.md", "after the first export\n");
  drive(["rm", "docs/big.md"]);
  const third = JSON.parse(drive(["export", out, "--json"], undefined, ro));
  assert.equal(third.new_versions, 2);
  assert.equal(third.new_blobs, 1);
  check();

  // --verify re-hashes everything and repairs a damaged blob.
  const victim = blobPath(out, sha256(binA));
  const damaged = fs.readFileSync(victim);
  damaged[0] ^= 0xff;
  fs.writeFileSync(victim, damaged);
  const verified = JSON.parse(drive(["export", out, "--verify", "--json"], undefined, ro));
  assert.equal(verified.new_versions, 0);
  assert.equal(verified.new_blobs, 1);
  check();

  // The human-readable form works too.
  const text = drive(["export", out], undefined, ro);
  assert.match(text, /complete through seq \d+/);
});

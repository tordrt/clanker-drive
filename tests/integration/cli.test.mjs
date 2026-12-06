// CLI smoke tests: run the real Python `cli/kb` (and the /install script) against wrangler dev.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, RO, RW, startServer } from "../helpers/server.mjs";

const CLI = join(ROOT, "cli/kb");
let s;
let home;

before(async () => {
  s = await startServer(); // default wrangler.toml: no R2 binding
  home = mkdtempSync(join(tmpdir(), "kb-cli-home-"));
});
after(async () => {
  await s?.stop();
  if (home) rmSync(home, { recursive: true, force: true });
});

function kb(args, { input, token = RW, env = {}, cli = CLI, cwd = home } = {}) {
  const r = spawnSync("python3", [cli, ...args], {
    input,
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, KB_URL: s.url, KB_TOKEN: token, KB_NO_AUTO_UPDATE: "1", ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const ok = (r) => {
  assert.equal(r.code, 0, `exit ${r.code}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
};

describe("kb CLI", () => {
  test("py_compile and help", () => {
    execFileSync("python3", ["-c", "import sys; compile(open(sys.argv[1]).read(), sys.argv[1], 'exec')", CLI]);
    assert.match(ok(kb(["--help"])), /brief.*tree.*read.*search.*sql.*put.*patch.*note.*mv.*archive.*history.*health.*export.*import.*redact.*upgrade/s);
  });

  test("token is never accepted as a flag; missing config is a clear error", () => {
    assert.equal(kb(["tree", "--token", "x"]).code, 2);
    const r = kb(["tree"], { env: { KB_URL: "", KB_TOKEN: "" } });
    assert.equal(r.code, 1);
    assert.match(r.err, /set KB_URL and KB_TOKEN/);
  });

  test("put (stdin + --file), near-dup conflict, --new, read, tree", () => {
    assert.match(
      ok(kb(["put", "domains/homelab/networking.md", "--summary", "Home network VLANs, DNS resolvers and router setup", "--tags", "homelab dns"], {
        input: "# Networking\n\n- VLAN 10: trusted\n- DNS: pihole at 10.0.0.2\n- see [[tasks/active.md]]\n",
      })),
      /^created domains\/homelab\/networking\.md \(v1, 5 lines\)/,
    );
    const dup = kb(["put", "domains/homelab/network.md", "--summary", "Homelab network: VLANs and DNS resolvers"], { input: "# x\n" });
    assert.equal(dup.code, 3);
    assert.match(dup.err, /near_duplicate/);
    assert.match(dup.err, /candidate: domains\/homelab\/networking\.md/);
    ok(kb(["put", "domains/homelab/network.md", "--summary", "Homelab network: VLANs and DNS resolvers", "--new"], { input: "# x\n" }));

    const f = join(home, "tasks.md");
    writeFileSync(f, "# Active\n\n- [ ] renew domain\n- [ ] migrate [[domains/homelab/networking.md]]\n");
    assert.match(ok(kb(["put", "tasks/active.md", "--summary", "Active cross-project priorities", "--file", f, "--review-in", "14d"])), /created tasks\/active\.md/);

    const read = ok(kb(["read", "domains/homelab/networking.md"]));
    assert.match(read, /^# domains\/homelab\/networking\.md \(v1, 5 lines, updated \d{4}-\d{2}-\d{2}, tags: homelab dns\)/);
    assert.match(read, /backlinks: tasks\/active\.md/);
    assert.match(read, /\n---\n# Networking/);

    assert.equal(ok(kb(["tree"])).trim(), "domains/homelab/network.md\ndomains/homelab/networking.md\ntasks/active.md");
    assert.match(ok(kb(["tree", "tasks/", "--summaries"])), /tasks\/active\.md — Active cross-project priorities/);
    const j = JSON.parse(ok(kb(["tree", "--json"])));
    assert.equal(j.count, 3);
  });

  test("put replace needs --version; conflict exits 3", () => {
    const body = "# Active\n\n- [ ] renew domain\n- [ ] migrate [[domains/homelab/networking.md]]\n- [ ] new item\n";
    const r = kb(["put", "tasks/active.md"], { input: body });
    assert.equal(r.code, 3);
    assert.match(r.err, /current version: 1/);
    assert.match(ok(kb(["put", "tasks/active.md", "--version", "1", "--note", "add item"], { input: body })), /updated tasks\/active\.md \(v2/);
  });

  test("patch: surgical edit, nearest-match hint, metadata-only", () => {
    assert.match(ok(kb(["patch", "domains/homelab/networking.md", "--old", "pihole at 10.0.0.2", "--new", "adguard at 10.0.0.3", "--note", "swap"])), /patched .* \(v2/);
    const miss = kb(["patch", "domains/homelab/networking.md", "--old", "- VLAN 10: trustd", "--new", "x"]);
    assert.equal(miss.code, 1);
    assert.match(miss.err, /closest line 3: "- VLAN 10: trusted"/);
    ok(kb(["patch", "domains/homelab/networking.md", "--tags", "homelab dns network"]));
    assert.match(ok(kb(["read", "domains/homelab/networking.md"])), /tags: homelab dns network/);
  });

  test("search (hostile input safe), sql (read-only)", () => {
    assert.match(ok(kb(["search", "adguard"])), /^domains\/homelab\/networking\.md — /);
    for (const q of ["cloudflare-workers", "foo:bar", "NOT", '"unbalanced']) ok(kb(["search", q]));
    assert.match(ok(kb(["search", "VLAN", "--prefix", "tasks/"])), /no matches/);
    const out = ok(kb(["sql", "SELECT path, version FROM docs ORDER BY path"]));
    assert.match(out, /^path\tversion\ndomains\/homelab\/network\.md\t1\n/);
    const semi = kb(["sql", "SELECT 1; DELETE FROM docs"]);
    assert.equal(semi.code, 1);
    assert.match(semi.err, /multiple_statements/);
    const del = kb(["sql", "WITH x AS (SELECT 1) DELETE FROM docs"]);
    assert.match(del.err, /read_only/);
    assert.equal(ok(kb(["tree"])).trim().split("\n").length, 3);
  });

  test("note, mv (link rewrite), archive/unarchive, history", () => {
    const n = ok(kb(["note", "Check UPS battery health", "--title", "UPS battery"]));
    assert.match(n, /^noted inbox\/\d{4}-\d{2}-\d{2}-ups-battery\.md/);
    const mv = ok(kb(["mv", "domains/homelab/networking.md", "domains/homelab/lan.md"]));
    assert.match(mv, /moved domains\/homelab\/networking\.md -> domains\/homelab\/lan\.md/);
    assert.match(mv, /rewrote \[\[links\]\] in 1 doc\(s\): tasks\/active\.md/);
    assert.match(ok(kb(["read", "tasks/active.md"])), /\[\[domains\/homelab\/lan\.md\]\]/);
    assert.match(ok(kb(["archive", "domains/homelab/network.md", "--note", "dup"])), /archived domains\/homelab\/network\.md -> archive\/domains\/homelab\/network\.md/);
    assert.doesNotMatch(ok(kb(["tree"])), /network\.md/);
    assert.match(ok(kb(["tree", "--all"])), /archive\/domains\/homelab\/network\.md/);
    ok(kb(["archive", "domains/homelab/network.md", "--unarchive"]));
    ok(kb(["archive", "domains/homelab/network.md"]));
    const h = ok(kb(["history", "domains/homelab/lan.md"]));
    assert.match(h, /^domains\/homelab\/lan\.md \(current v4\)/);
    assert.match(h, /v4 .* test-writer +moved from domains\/homelab\/networking\.md/);
    assert.match(ok(kb(["history", "domains/homelab/lan.md", "--version", "1"])), /pihole at 10\.0\.0\.2/);
  });

  test("brief auto-detects project from git remote", () => {
    ok(kb(["put", "projects/my-repo/index.md", "--summary", "My repo project overview and status"], { input: "# My Repo\n\nStatus: building\n" }));
    const repo = join(home, "checkout");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:someone/My_Repo.git"], { cwd: repo });
    const out = ok(kb(["brief"], { cwd: repo }));
    assert.match(out, /== project: my-repo ==/);
    assert.match(out, /Status: building/);
    assert.match(out, /== tasks\/active\.md \(v\d+/);
    assert.match(out, /inbox 1/);
    assert.match(ok(kb(["brief", "nothing-here"])), /no projects\/nothing-here\/ yet/);
  });

  test("health, redact, backup no-op without R2", async () => {
    const h = ok(kb(["health"]));
    assert.match(h, /^kb health: \d+ live, 1 archived/);
    assert.match(h, /inbox \(1, oldest 0d\):/);
    const live = kb(["redact", "domains/homelab/lan.md", "--version", "4"]);
    assert.equal(live.code, 3);
    assert.match(ok(kb(["redact", "domains/homelab/lan.md", "--version", "1", "--version", "2"])), /redacted domains\/homelab\/lan\.md v1, v2/);
    assert.match(ok(kb(["history", "domains/homelab/lan.md", "--version", "1"])), /\[REDACTED\]/);
    const b = await s.req("POST", "/v1/backup");
    assert.deepEqual(b.json, { skipped: true, reason: "BACKUP_BUCKET is not bound" });
  });

  test("ro token: reads work, writes rejected", () => {
    ok(kb(["tree"], { token: RO }));
    const w = kb(["note", "nope"], { token: RO });
    assert.equal(w.code, 1);
    assert.match(w.err, /403 \(forbidden\)/);
  });

  test("export <dir> / import <dir> round-trip into a fresh server", async () => {
    const dir = join(home, "export");
    const exported = Number(/exported (\d+) doc\(s\)/.exec(ok(kb(["export", dir])))[1]);
    assert.ok(exported >= 5);
    const md = readFileSync(join(dir, "projects/my-repo/index.md"), "utf8");
    assert.ok(md.startsWith('---\npath: "projects/my-repo/index.md"\nsummary: "My repo project overview and status"\n'));
    assert.ok(existsSync(join(dir, "archive/domains/homelab/network.md")));
    assert.match(ok(kb(["import", dir])), /imported 0, overwrote 0, skipped \d+/);

    const fresh = await startServer();
    try {
      const out = ok(kb(["import", dir], { env: { KB_URL: fresh.url } }));
      assert.match(out, new RegExp(`^imported ${exported}, overwrote 0, skipped 0`));
      const a = JSON.parse(ok(kb(["export", join(home, "ignored"), "--json"])));
      const tree1 = ok(kb(["tree", "--all"]));
      const tree2 = ok(kb(["tree", "--all"], { env: { KB_URL: fresh.url } }));
      assert.equal(tree2, tree1);
      assert.equal(ok(kb(["read", "tasks/active.md"], { env: { KB_URL: fresh.url } })), ok(kb(["read", "tasks/active.md"])));
      assert.equal(a.written, exported);
    } finally {
      await fresh.stop();
    }
  });

  test("config file fallback (~/.config/kb/config.json)", () => {
    const cfgDir = join(home, ".config/kb");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ url: s.url, token: RO }));
    const r = spawnSync("python3", [CLI, "tree"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, KB_NO_AUTO_UPDATE: "1" } });
    assert.equal(r.status, 0, r.stderr);
    rmSync(cfgDir, { recursive: true, force: true });
  });
});

describe("self-update", () => {
  const serverVersion = () => Number(/^CLI_VERSION = (\d+)$/m.exec(readFileSync(CLI, "utf8"))[1]);
  const stale = (dir) => {
    mkdirSync(dir, { recursive: true });
    const p = join(dir, "kb");
    writeFileSync(p, readFileSync(CLI, "utf8").replace(/^CLI_VERSION = \d+$/m, "CLI_VERSION = 0"));
    chmodSync(p, 0o755);
    return p;
  };

  test("higher X-KB-Version triggers atomic swap of CLI + SKILL.md", () => {
    const dir = join(home, "upd/bin");
    const cli = stale(dir);
    const skill = join(home, "upd/skills/kb/SKILL.md");
    const r = kb(["tree"], { cli, env: { KB_NO_AUTO_UPDATE: "", KB_SKILL_PATH: skill } });
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, new RegExp(`kb: updated v0 -> v${serverVersion()}`));
    assert.match(readFileSync(cli, "utf8"), new RegExp(`^CLI_VERSION = ${serverVersion()}$`, "m"));
    assert.ok(statSync(cli).mode & 0o111, "executable bit preserved");
    assert.ok(readFileSync(skill, "utf8").startsWith("---\nname: kb"));
    // Second run: already current, no update message.
    assert.equal(kb(["tree"], { cli, env: { KB_NO_AUTO_UPDATE: "", KB_SKILL_PATH: skill } }).err, "");
  });

  test("KB_NO_AUTO_UPDATE disables it; read-only dirs are skipped gracefully; kb upgrade", () => {
    const cli = stale(join(home, "noupd/bin"));
    kb(["tree"], { cli, env: { KB_SKILL_PATH: join(home, "noupd/SKILL.md") } });
    assert.match(readFileSync(cli, "utf8"), /^CLI_VERSION = 0$/m);

    if (process.getuid?.() !== 0) {
      const roDir = join(home, "ro/bin");
      const roCli = stale(roDir);
      chmodSync(roDir, 0o555);
      const r = kb(["tree"], { cli: roCli, env: { KB_NO_AUTO_UPDATE: "", KB_SKILL_PATH: join(home, "ro/SKILL.md") } });
      chmodSync(roDir, 0o755);
      assert.equal(r.code, 0, r.err);
      assert.match(r.err, /update skipped for .*ro\/bin\/kb/);
      assert.match(readFileSync(roCli, "utf8"), /^CLI_VERSION = 0$/m);
    }

    const up = kb(["upgrade"], { cli, env: { KB_SKILL_PATH: join(home, "noupd/SKILL.md") } });
    assert.equal(up.code, 0, up.err);
    assert.match(readFileSync(cli, "utf8"), new RegExp(`^CLI_VERSION = ${serverVersion()}$`, "m"));
    assert.match(ok(kb(["upgrade"], { cli })), /up to date/);
  });
});

describe("/install", () => {
  test("installer script installs CLI, SKILL.md and a 0600 config without embedding the token", async () => {
    const ihome = mkdtempSync(join(tmpdir(), "kb-install-"));
    try {
      const script = (await s.req("GET", "/install", { token: RO })).text;
      execFileSync("sh", ["-n"], { input: script });
      const env = { PATH: process.env.PATH, HOME: ihome, KB_URL: s.url, KB_TOKEN: RO };
      const out = execFileSync("sh", ["-c", 'curl -fsSL -H "Authorization: Bearer $KB_TOKEN" "$KB_URL/install" | sh'], { env, encoding: "utf8" });
      assert.match(out, /kb v\d+ installed/);
      const bin = join(ihome, ".local/bin/kb");
      assert.ok(statSync(bin).mode & 0o100);
      assert.ok(readFileSync(join(ihome, ".agents/skills/kb/SKILL.md"), "utf8").startsWith("---\nname: kb"));
      const cfgPath = join(ihome, ".config/kb/config.json");
      assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(readFileSync(cfgPath, "utf8")), { url: s.url, token: RO });
      // Installed CLI works from config alone.
      const r = spawnSync("python3", [bin, "tree"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: ihome } });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /tasks\/active\.md/);
      // Re-running is idempotent and leaves no temp files behind.
      execFileSync("sh", ["-c", 'curl -fsSL -H "Authorization: Bearer $KB_TOKEN" "$KB_URL/install" | sh'], { env });
      assert.deepEqual(spawnSync("ls", ["-A", join(ihome, ".local/bin")], { encoding: "utf8" }).stdout.trim(), "kb");
      // Missing token fails cleanly.
      const noTok = spawnSync("sh", [], { input: script, encoding: "utf8", env: { PATH: process.env.PATH, HOME: ihome } });
      assert.notEqual(noTok.status, 0);
      assert.match(noTok.stderr, /set KB_TOKEN/);
    } finally {
      rmSync(ihome, { recursive: true, force: true });
    }
  });
});

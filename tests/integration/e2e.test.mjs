import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RW_TOKEN = "integration-rw-token-0123456789";
const RO_TOKEN = "integration-ro-token-0123456789";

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
      const r = await fetch(`${url}/v1/health`, {
        headers: { Authorization: `Bearer ${RW_TOKEN}` },
      });
      if (r.ok) return;
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`wrangler dev did not become ready at ${url}`);
}

async function waitUntil(fn, timeoutMs = 8_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr}` : ""}`);
}

function runDrive(args, env, input) {
  return execFileSync(DRIVE_BIN, args, {
    env: { ...process.env, ...env },
    input,
    encoding: "utf8",
  });
}

test("full Worker + SQLite DO + Go CLI + 2-daemon live sync E2E", async (t) => {
  assert.ok(fs.existsSync(DRIVE_BIN), `Expected built Go binary at ${DRIVE_BIN}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-drive-e2e-"));
  const persistDir = path.join(tmpRoot, "wrangler-state");
  const r2ConfigPath = path.join(tmpRoot, "wrangler.r2.toml");
  const baseToml = fs.readFileSync(path.join(ROOT, "wrangler.toml"), "utf8");
  const r2Toml =
    baseToml
      .replace('main = "worker/src/index.ts"', `main = "${path.join(ROOT, "worker", "src", "index.ts")}"`)
      .replace('directory = "./dist"', `directory = "${path.join(ROOT, "dist")}"`) +
    `\n[[r2_buckets]]\nbinding = "DRIVE_BUCKET"\nbucket_name = "clanker-drive-blobs-test"\n` +
    `\n[[r2_buckets]]\nbinding = "BACKUP_BUCKET"\nbucket_name = "clanker-drive-backups-test"\n`;
  fs.writeFileSync(r2ConfigPath, r2Toml, "utf8");

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const tokensJson = JSON.stringify({
    [RW_TOKEN]: { label: "test-rw", scope: "rw" },
    [RO_TOKEN]: { label: "test-ro", scope: "ro" },
  });

  const wrangler = spawn(
    path.join(ROOT, "node_modules", ".bin", "wrangler"),
    [
      "dev",
      "--local",
      "--config",
      r2ConfigPath,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      persistDir,
      "--var",
      `CLANKER_DRIVE_TOKENS:${tokensJson}`,
      "--var",
      "CLANKER_DRIVE_ALLOW_SHORT_GC_GRACE:1",
    ],
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let wranglerLogs = "";
  wrangler.stdout.on("data", (d) => (wranglerLogs += d.toString()));
  wrangler.stderr.on("data", (d) => (wranglerLogs += d.toString()));

  const daemons = [];
  t.after(async () => {
    for (const d of daemons) {
      try {
        d.kill("SIGTERM");
      } catch {}
    }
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

  // -------------------------------------------------------------------------
  // 1. Auth & distribution endpoints (including Static Assets binary serving)
  // -------------------------------------------------------------------------
  const unauth = await fetch(`${baseUrl}/v1/health`);
  assert.equal(unauth.status, 401);

  const roWrite = await fetch(`${baseUrl}/v1/file`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${RO_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path: "denied.md", content: "nope" }),
  });
  assert.equal(roWrite.status, 403);

  const binResp = await fetch(`${baseUrl}/bin/${hostTarget()}`, {
    headers: { Authorization: `Bearer ${RO_TOKEN}` },
  });
  assert.equal(binResp.status, 200);
  const expectedSha = binResp.headers.get("X-Clanker-Drive-SHA256");
  assert.ok(expectedSha && expectedSha.length === 64, "X-Clanker-Drive-SHA256 header present");
  const binBuf = Buffer.from(await binResp.arrayBuffer());
  const actualSha = crypto.createHash("sha256").update(binBuf).digest("hex");
  assert.equal(actualSha, expectedSha);

  // /bin stays behind auth now that dist/ (not dist/bin/) is the Static Assets root.
  assert.equal((await fetch(`${baseUrl}/bin/${hostTarget()}`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/bin/clanker-drive-${hostTarget()}`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/clanker-drive-${hostTarget()}`)).status, 401);

  // Public web UI (dist/ui): no token needed, SPA fallback, strict CSP, hashed assets.
  const uiIndex = await fetch(`${baseUrl}/ui/file?path=notes%2Fa.md&history=1`);
  assert.equal(uiIndex.status, 200);
  assert.match(uiIndex.headers.get("Content-Type") ?? "", /text\/html/);
  assert.match(uiIndex.headers.get("Content-Security-Policy") ?? "", /script-src 'self';.*connect-src 'self'/);
  const uiHtml = await uiIndex.text();
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(uiHtml), "index.html has no inline scripts");
  const uiScript = /src="(\/ui\/assets\/[^"]+\.js)"/.exec(uiHtml)?.[1];
  assert.ok(uiScript, "index.html references a bundled script");
  const uiJs = await fetch(`${baseUrl}${uiScript}`);
  assert.equal(uiJs.status, 200);
  assert.match(uiJs.headers.get("Content-Type") ?? "", /javascript/);
  assert.match(uiJs.headers.get("Cache-Control") ?? "", /immutable/);
  assert.equal((await fetch(`${baseUrl}/ui`, { redirect: "manual" })).status, 308);

  // Verify unauthenticated 401 omits X-Clanker-Drive-Version and includes nosniff.
  const unauthResp = await fetch(`${baseUrl}/v1/health`);
  assert.equal(unauthResp.status, 401);
  assert.equal(unauthResp.headers.get("X-Clanker-Drive-Version"), null);
  assert.equal(unauthResp.headers.get("X-Content-Type-Options"), "nosniff");

  // Verify Windows PowerShell installer endpoint (and Windows binary if present in dist/bin).
  const ps1Resp = await fetch(`${baseUrl}/install.ps1`, {
    headers: { Authorization: `Bearer ${RO_TOKEN}` },
  });
  assert.equal(ps1Resp.status, 200);
  const ps1Text = await ps1Resp.text();
  assert.ok(ps1Text.includes("windows-$arch") && ps1Text.includes("Get-FileHash"));
  assert.ok(
    ps1Text.includes("Write-Error 'Set $env:CLANKER_DRIVE_URL and $env:CLANKER_DRIVE_TOKEN"),
    "ps1 error must single-quote env vars",
  );
  assert.ok(ps1Text.includes("-MaximumRedirection 0"), "ps1 must disable redirects");
  assert.ok(ps1Text.includes(".agents\\skills\\clanker-drive"), "ps1 must install into clanker-drive skill dir");
  assert.ok(ps1Text.includes("'SKILL.md'") && ps1Text.includes("'CLI.md'") && ps1Text.includes("'HYGIENE.md'"), "ps1 must install all skill files");
  if (fs.existsSync(path.join(ROOT, "dist", "bin", "clanker-drive-windows-amd64.exe"))) {
    const winBin = await fetch(`${baseUrl}/bin/windows-amd64`, {
      headers: { Authorization: `Bearer ${RO_TOKEN}` },
    });
    assert.equal(winBin.status, 200);
    const winSha = winBin.headers.get("X-Clanker-Drive-SHA256");
    const winBuf = Buffer.from(await winBin.arrayBuffer());
    assert.equal(crypto.createHash("sha256").update(winBuf).digest("hex"), winSha);
  }

  // Run the real /install script into a fresh HOME directory.
  const installHome = path.join(tmpRoot, "install-home");
  fs.mkdirSync(path.join(installHome, ".claude"), { recursive: true });
  const installScript = await (
    await fetch(`${baseUrl}/install`, { headers: { Authorization: `Bearer ${RW_TOKEN}` } })
  ).text();
  assert.ok(!installScript.includes('-H "Authorization: Bearer'), "/install must not pass bearer token in curl argv");
  execFileSync("sh", ["-c", installScript], {
    env: {
      PATH: process.env.PATH,
      HOME: installHome,
      CLANKER_DRIVE_URL: baseUrl,
      CLANKER_DRIVE_TOKEN: RW_TOKEN,
    },
    encoding: "utf8",
  });
  assert.ok(fs.existsSync(path.join(installHome, ".local", "bin", "clanker-drive")));
  const installedSkillDir = path.join(installHome, ".agents", "skills", "clanker-drive");
  assert.ok(fs.existsSync(path.join(installedSkillDir, "SKILL.md")));
  assert.ok(fs.existsSync(path.join(installedSkillDir, "CLI.md")));
  assert.ok(fs.existsSync(path.join(installedSkillDir, "HYGIENE.md")));
  assert.equal(
    fs.readFileSync(path.join(installedSkillDir, "SKILL.md"), "utf8"),
    fs.readFileSync(path.join(ROOT, "skill", "SKILL.md"), "utf8"),
  );
  assert.equal(
    fs.readFileSync(path.join(installedSkillDir, "CLI.md"), "utf8"),
    fs.readFileSync(path.join(ROOT, "skill", "CLI.md"), "utf8"),
  );
  assert.equal(
    fs.readFileSync(path.join(installedSkillDir, "HYGIENE.md"), "utf8"),
    fs.readFileSync(path.join(ROOT, "skill", "HYGIENE.md"), "utf8"),
  );
  const claudeSkillDir = path.join(installHome, ".claude", "skills", "clanker-drive");
  for (const f of ["SKILL.md", "CLI.md", "HYGIENE.md"]) {
    assert.equal(
      fs.readFileSync(path.join(claudeSkillDir, f), "utf8"),
      fs.readFileSync(path.join(ROOT, "skill", f), "utf8"),
      `installer should also write ${f} to ~/.claude/skills/clanker-drive`,
    );
  }
  // Without ~/.claude the installer must not create one.
  const noClaudeHome = path.join(tmpRoot, "install-home-no-claude");
  fs.mkdirSync(noClaudeHome, { recursive: true });
  execFileSync("sh", ["-c", installScript], {
    env: { PATH: process.env.PATH, HOME: noClaudeHome, CLANKER_DRIVE_URL: baseUrl, CLANKER_DRIVE_TOKEN: RW_TOKEN },
    encoding: "utf8",
  });
  assert.ok(fs.existsSync(path.join(noClaudeHome, ".agents", "skills", "clanker-drive", "SKILL.md")));
  assert.ok(!fs.existsSync(path.join(noClaudeHome, ".claude")), "installer must not create ~/.claude");

  // An unwritable Claude skills dir only warns; the install still completes.
  const blockedHome = path.join(tmpRoot, "install-home-blocked-claude");
  fs.mkdirSync(path.join(blockedHome, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(blockedHome, ".claude", "skills"), "not a dir");
  const blockedRun = spawnSync("sh", ["-c", installScript], {
    env: { PATH: process.env.PATH, HOME: blockedHome, CLANKER_DRIVE_URL: baseUrl, CLANKER_DRIVE_TOKEN: RW_TOKEN },
    encoding: "utf8",
  });
  assert.equal(blockedRun.status, 0, blockedRun.stderr);
  assert.match(blockedRun.stderr, /skipping the Claude Code skill copy/);
  assert.ok(fs.existsSync(path.join(blockedHome, ".agents", "skills", "clanker-drive", "HYGIENE.md")));
  assert.ok(fs.existsSync(path.join(blockedHome, ".config", "clanker-drive", "config.json")));

  const cfgDirStat = fs.statSync(path.join(installHome, ".config", "clanker-drive"));
  assert.equal(cfgDirStat.mode & 0o777, 0o700);
  const cfgStat = fs.statSync(path.join(installHome, ".config", "clanker-drive", "config.json"));
  assert.equal(cfgStat.mode & 0o777, 0o600);

  // Verify /skill, /skill/manifest.json, /skill/:file, and 404 on unknown skill file.
  const skillLegacyResp = await fetch(`${baseUrl}/skill`, {
    headers: { Authorization: `Bearer ${RO_TOKEN}` },
  });
  assert.equal(skillLegacyResp.status, 200);
  assert.equal(await skillLegacyResp.text(), fs.readFileSync(path.join(ROOT, "skill", "SKILL.md"), "utf8"));

  const skillManifestResp = await fetch(`${baseUrl}/skill/manifest.json`, {
    headers: { Authorization: `Bearer ${RO_TOKEN}` },
  });
  assert.equal(skillManifestResp.status, 200);
  const skillManifest = await skillManifestResp.json();
  assert.ok(
    Array.isArray(skillManifest.files) &&
      skillManifest.files.includes("SKILL.md") &&
      skillManifest.files.includes("CLI.md") &&
      skillManifest.files.includes("HYGIENE.md"),
  );

  const skillMissingResp = await fetch(`${baseUrl}/skill/does-not-exist.md`, {
    headers: { Authorization: `Bearer ${RO_TOKEN}` },
  });
  assert.equal(skillMissingResp.status, 404);

  // Verify `clanker-drive upgrade --force` updates all skill files into CLANKER_DRIVE_SKILL_DIR.
  const upgradeSkillDir = path.join(tmpRoot, "upgrade-skill");
  const installedBin = path.join(installHome, ".local", "bin", "clanker-drive");
  const upgradeOut = JSON.parse(
    execFileSync(installedBin, ["upgrade", "--force", "--json"], {
      env: {
        PATH: process.env.PATH,
        HOME: installHome,
        CLANKER_DRIVE_URL: baseUrl,
        CLANKER_DRIVE_TOKEN: RW_TOKEN,
        CLANKER_DRIVE_SKILL_DIR: upgradeSkillDir,
      },
      encoding: "utf8",
    }),
  );
  assert.equal(upgradeOut.upgraded, true);
  assert.equal(upgradeOut.skill_updated, true);
  assert.equal(
    fs.readFileSync(path.join(upgradeSkillDir, "SKILL.md"), "utf8"),
    fs.readFileSync(path.join(ROOT, "skill", "SKILL.md"), "utf8"),
  );
  assert.equal(
    fs.readFileSync(path.join(upgradeSkillDir, "CLI.md"), "utf8"),
    fs.readFileSync(path.join(ROOT, "skill", "CLI.md"), "utf8"),
  );
  assert.equal(
    fs.readFileSync(path.join(upgradeSkillDir, "HYGIENE.md"), "utf8"),
    fs.readFileSync(path.join(ROOT, "skill", "HYGIENE.md"), "utf8"),
  );

  // Verify self-documenting CLI help works without any auth env vars or config.
  const noAuthEnv = { PATH: process.env.PATH, HOME: path.join(tmpRoot, "empty-home") };
  const rootHelp = execFileSync(installedBin, ["--help"], { env: noAuthEnv, encoding: "utf8" });
  assert.ok(rootHelp.includes("Exit codes") && rootHelp.includes("CLANKER_DRIVE_URL"));
  const writeHelp = execFileSync(installedBin, ["write", "--help"], { env: noAuthEnv, encoding: "utf8" });
  assert.ok(writeHelp.includes("Usage: clanker-drive write") && writeHelp.includes("--base-seq"));
  const mvHelp = execFileSync(installedBin, ["help", "mv"], { env: noAuthEnv, encoding: "utf8" });
  assert.ok(mvHelp.includes("Usage: clanker-drive mv"));
  const helpHelp = execFileSync(installedBin, ["help", "--help"], { env: noAuthEnv, encoding: "utf8" });
  assert.ok(helpHelp.includes("clanker-drive help [command]"));

  // -------------------------------------------------------------------------
  // 2. Stateless CLI & Cross-OS DO invariants
  // -------------------------------------------------------------------------
  const cliEnv = {
    CLANKER_DRIVE_URL: baseUrl,
    CLANKER_DRIVE_TOKEN: RW_TOKEN,
    CLANKER_DRIVE_NO_UPGRADE_HINT: "1",
  };

  runDrive(["write", "Projects/Notes.md"], cliEnv, "Initial C++ note\nline two\n");
  assert.equal(runDrive(["read", "Projects/Notes.md"], cliEnv), "Initial C++ note\nline two\n");

  // Case-insensitive live collision must fail with 409 (exit code 3).
  assert.throws(
    () => runDrive(["write", "projects/notes.md"], cliEnv, "collision"),
    (e) => e.status === 3,
  );

  // File-vs-directory prefix collision must fail with 409.
  assert.throws(
    () => runDrive(["write", "Projects/Notes.md/child.md"], cliEnv, "bad"),
    (e) => e.status === 3,
  );

  // Case-only move must succeed!
  runDrive(["mv", "Projects/Notes.md", "projects/notes.md"], cliEnv);
  assert.equal(runDrive(["read", "projects/notes.md"], cliEnv), "Initial C++ note\nline two\n");

  // Patch, search (FTS5 + LIKE fallback), history, restore.
  runDrive(["patch", "projects/notes.md", "--old", "line two", "--new", "line 2 updated"], cliEnv);
  const searchJson = JSON.parse(runDrive(["search", "C++", "--json"], cliEnv));
  assert.equal(searchJson.hits.length, 1);
  assert.equal(searchJson.hits[0].path, "projects/notes.md");

  const histJson = JSON.parse(runDrive(["history", "projects/notes.md", "--json"], cliEnv));
  assert.ok(histJson.versions.length >= 2);
  const firstSeq = histJson.versions[histJson.versions.length - 1].seq;
  runDrive(["restore", "projects/notes.md", "--seq", String(firstSeq)], cliEnv);
  assert.equal(runDrive(["read", "projects/notes.md"], cliEnv), "Initial C++ note\nline two\n");

  // UTF-8 NFD input normalizes to NFC on server.
  runDrive(["write", "notes/cafe\u0301.md"], cliEnv, "espresso\n");
  assert.equal(runDrive(["read", "notes/caf\u00e9.md"], cliEnv), "espresso\n");

  // Byte-paginated /v1/changes test + invalid param rejection + idempotent base_seq write.
  const badSince = await fetch(`${baseUrl}/v1/changes?since=-1`, {
    headers: { Authorization: `Bearer ${RO_TOKEN}` },
  });
  assert.equal(badSince.status, 400);

  const badBoolBaseSeq = await fetch(`${baseUrl}/v1/file`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${RW_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path: "projects/notes.md", content: "x", base_seq: false }),
  });
  assert.equal(badBoolBaseSeq.status, 400);

  const curNote = await (
    await fetch(`${baseUrl}/v1/file?path=projects/notes.md`, {
      headers: { Authorization: `Bearer ${RO_TOKEN}` },
    })
  ).json();
  const idemPut = await (
    await fetch(`${baseUrl}/v1/file`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${RW_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "projects/notes.md", content: curNote.content, base_seq: curNote.seq }),
    })
  ).json();
  assert.equal(idemPut.unchanged, true);
  assert.equal(idemPut.seq, curNote.seq);

  const page1 = await (
    await fetch(`${baseUrl}/v1/changes?since=0&limit=1`, {
      headers: { Authorization: `Bearer ${RO_TOKEN}` },
    })
  ).json();
  assert.equal(page1.changes.length, 1);
  assert.equal(page1.has_more, true);

  // /v1/activity: each path's latest change, newest first, paged with `before`, metadata only.
  const actHeaders = { headers: { Authorization: `Bearer ${RO_TOKEN}` } };
  const act1 = await (await fetch(`${baseUrl}/v1/activity?limit=2`, actHeaders)).json();
  assert.equal(act1.entries.length, 2);
  assert.ok(act1.entries[0].seq > act1.entries[1].seq);
  assert.equal(act1.entries[0].path, "notes/café.md", "most recent write comes first");
  assert.equal(act1.entries[0].content, undefined, "activity carries no file content");
  assert.equal(act1.next, act1.entries[1].seq);
  const act2 = await (await fetch(`${baseUrl}/v1/activity?limit=2&before=${act1.next}`, actHeaders)).json();
  assert.ok(act2.entries.every((e) => e.seq < act1.next));
  assert.equal((await fetch(`${baseUrl}/v1/activity?before=-1`, actHeaders)).status, 400);

  // -------------------------------------------------------------------------
  // 3. Two live Go `kb daemon` processes E2E sync test
  // -------------------------------------------------------------------------
  const dirA = path.join(tmpRoot, "device-a");
  const stateA = path.join(tmpRoot, "state-a");
  const dirB = path.join(tmpRoot, "device-b");
  const stateB = path.join(tmpRoot, "state-b");

  const envA = { ...cliEnv, CLANKER_DRIVE_DIR: dirA, CLANKER_DRIVE_STATE_DIR: stateA, CLANKER_DRIVE_DEVICE: "laptop" };
  const envB = { ...cliEnv, CLANKER_DRIVE_DIR: dirB, CLANKER_DRIVE_STATE_DIR: stateB, CLANKER_DRIVE_DEVICE: "desktop" };

  let daemonALogs = "";
  let daemonBLogs = "";
  const startDaemon = (env, onLog) => {
    const p = spawn(DRIVE_BIN, ["daemon"], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    p.stdout.on("data", (d) => onLog(d.toString()));
    p.stderr.on("data", (d) => onLog(d.toString()));
    daemons.push(p);
    return p;
  };

  const daemonA = startDaemon(envA, (s) => (daemonALogs += s));
  let daemonB = startDaemon(envB, (s) => (daemonBLogs += s));

  // Both daemons should pull existing files on startup.
  await waitUntil(
    () =>
      fs.existsSync(path.join(dirA, "projects", "notes.md")) &&
      fs.existsSync(path.join(dirB, "projects", "notes.md")),
    8_000,
    "initial startup sync on both daemons",
  );

  // Verify WS connected count on health endpoint reaches 2.
  await waitUntil(async () => {
    const h = await (
      await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${RO_TOKEN}` } })
    ).json();
    return h.connected_clients >= 2;
  }, 8_000, "2 WS clients connected");

  // Live create in Device A -> appears in Device B via notify-only WS!
  fs.mkdirSync(path.join(dirA, "domains", "infra"), { recursive: true });
  fs.writeFileSync(path.join(dirA, "domains", "infra", "dns.md"), "# DNS\nCloudflare\n");
  await waitUntil(
    () =>
      fs.existsSync(path.join(dirB, "domains", "infra", "dns.md")) &&
      fs.readFileSync(path.join(dirB, "domains", "infra", "dns.md"), "utf8") === "# DNS\nCloudflare\n",
    8_000,
    "live nested create A -> B",
  );

  // Stateless CLI write -> appears live in BOTH A and B!
  runDrive(["write", "tasks/active.md"], cliEnv, "- [ ] Ship kb v2\n");
  await waitUntil(
    () =>
      fs.existsSync(path.join(dirA, "tasks", "active.md")) &&
      fs.existsSync(path.join(dirB, "tasks", "active.md")),
    8_000,
    "CLI write -> both daemons",
  );

  // Live delete in Device B -> deleted in Device A!
  fs.unlinkSync(path.join(dirB, "domains", "infra", "dns.md"));
  await waitUntil(
    () => !fs.existsSync(path.join(dirA, "domains", "infra", "dns.md")),
    8_000,
    "live delete B -> A",
  );

  // -------------------------------------------------------------------------
  // 4. Offline conflict & offline tombstone propagation
  // -------------------------------------------------------------------------
  // Stop Daemon B to simulate Device B going offline.
  daemonB.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 400));

  // While B is offline:
  // - Device A edits tasks/active.md AND deletes notes/café.md
  // - Device B edits tasks/active.md differently on disk
  fs.writeFileSync(path.join(dirA, "tasks", "active.md"), "- [x] Ship kb v2 (from laptop)\n");
  fs.unlinkSync(path.join(dirA, "notes", "caf\u00e9.md"));

  await waitUntil(async () => {
    const r = await fetch(`${baseUrl}/v1/file?path=tasks/active.md`, {
      headers: { Authorization: `Bearer ${RO_TOKEN}` },
    });
    const f = await r.json();
    const del = await fetch(`${baseUrl}/v1/file?path=${encodeURIComponent("notes/caf\u00e9.md")}`, {
      headers: { Authorization: `Bearer ${RO_TOKEN}` },
    });
    return f.content === "- [x] Ship kb v2 (from laptop)\n" && del.status === 404;
  }, 8_000, "Device A changes committed to server");

  fs.writeFileSync(path.join(dirB, "tasks", "active.md"), "- [ ] Ship kb v2 (offline desktop edit)\n");

  // Restart Daemon B -> should:
  // 1) Delete notes/café.md cleanly (no resurrection!)
  // 2) Create a lossless .conflict-desktop-... file for tasks/active.md
  // 3) Converge tasks/active.md to laptop's canonical server version
  // 4) Sync the conflict file back to Device A!
  daemonB = startDaemon(envB, (s) => (daemonBLogs += s));

  await waitUntil(() => !fs.existsSync(path.join(dirB, "notes", "caf\u00e9.md")), 8_000, "offline tombstone applied on B");

  let conflictName = "";
  await waitUntil(() => {
    const files = fs.readdirSync(path.join(dirB, "tasks"));
    const found = files.find((f) => f.includes(".conflict-desktop-"));
    if (found) {
      conflictName = found;
      return true;
    }
    return false;
  }, 8_000, "conflict file created on B");

  assert.equal(
    fs.readFileSync(path.join(dirB, "tasks", "active.md"), "utf8"),
    "- [x] Ship kb v2 (from laptop)\n",
  );
  assert.equal(
    fs.readFileSync(path.join(dirB, "tasks", conflictName), "utf8"),
    "- [ ] Ship kb v2 (offline desktop edit)\n",
  );

  // Conflict file should also sync back to Device A!
  try {
    await waitUntil(
      () => fs.existsSync(path.join(dirA, "tasks", conflictName)),
      8_000,
      "conflict file synced to Device A",
    );
  } catch (err) {
    throw new Error(`${err.message}\n--- daemonA ---\n${daemonALogs}\n--- daemonB ---\n${daemonBLogs}`);
  }

  // Steady-state echo-loop check: seq should not advance over 1.5s of idle time.
  const h1 = await (
    await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${RO_TOKEN}` } })
  ).json();
  await new Promise((r) => setTimeout(r, 1500));
  const h2 = await (
    await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${RO_TOKEN}` } })
  ).json();
  assert.equal(h2.latest_seq, h1.latest_seq, "no echo loops in steady state");

  // Running one-shot `kb sync` while daemonA is active must NOT deadlock!
  const syncOut = JSON.parse(runDrive(["sync", "--json"], envA));
  assert.ok(syncOut.last_seq >= h2.latest_seq, "kb sync succeeded alongside running daemon");

  // Hyphen-prefixed search query works cleanly via CLI.
  const hyphenSearch = JSON.parse(runDrive(["search", "- [x]", "--json"], cliEnv));
  assert.ok(hyphenSearch.hits.some((h) => h.path === "tasks/active.md"));

  // -------------------------------------------------------------------------
  // 5. Hybrid R2 binary & large file E2E (streaming, conflicts, restore, GC)
  // -------------------------------------------------------------------------
  const healthR2 = await (
    await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${RO_TOKEN}` } })
  ).json();
  assert.equal(healthR2.blob_storage, true, "DRIVE_BUCKET should be enabled in R2 E2E test");

  // 5a. Corrupt SHA-256 raw upload must be rejected and never committed.
  const corruptPut = await fetch(`${baseUrl}/v1/file/raw?path=media/corrupt.bin`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${RW_TOKEN}`,
      "Content-Type": "application/octet-stream",
      "Content-Length": "4",
      "X-Clanker-Drive-SHA256": "0".repeat(64),
    },
    body: new Uint8Array([1, 2, 3, 4]),
  });
  assert.equal(corruptPut.status, 400);
  const corruptCheck = await fetch(`${baseUrl}/v1/file?path=media/corrupt.bin`, {
    headers: { Authorization: `Bearer ${RO_TOKEN}` },
  });
  assert.equal(corruptCheck.status, 404);

  // 5b. Binary file (PNG header + invalid UTF-8 bytes) dropped in Device A -> syncs to Device B!
  const pngV1 = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]),
    crypto.randomBytes(64 * 1024),
  ]);
  fs.mkdirSync(path.join(dirA, "media"), { recursive: true });
  fs.writeFileSync(path.join(dirA, "media", "Screenshot.png"), pngV1);
  await waitUntil(
    () =>
      fs.existsSync(path.join(dirB, "media", "Screenshot.png")) &&
      fs.readFileSync(path.join(dirB, "media", "Screenshot.png")).equals(pngV1),
    8_000,
    "binary PNG live sync A -> B",
  );

  // Verify stored in R2, searchable by filename, and patch is rejected with 400 not_patchable.
  const pngMeta = JSON.parse(runDrive(["read", "media/Screenshot.png", "--json"], cliEnv));
  assert.equal(pngMeta.storage, "r2");
  assert.equal(pngMeta.content_type, "image/png");
  assert.equal(pngMeta.content, "");

  const pngSearch = JSON.parse(runDrive(["search", "Screenshot", "--json"], cliEnv));
  assert.ok(pngSearch.hits.some((h) => h.path === "media/Screenshot.png" && h.storage === "r2"));

  const badPatch = await fetch(`${baseUrl}/v1/file`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${RW_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path: "media/Screenshot.png", old_str: "PNG", new_str: "JPG" }),
  });
  assert.equal(badPatch.status, 400);
  const badPatchJson = await badPatch.json();
  assert.equal(badPatchJson.error.code, "not_patchable");

  // CLI read --out and write --file round-trip for binary files.
  const outPng = path.join(tmpRoot, "downloaded.png");
  runDrive(["read", "media/Screenshot.png", "--out", outPng], cliEnv);
  assert.ok(fs.readFileSync(outPng).equals(pngV1), "CLI read --out must be byte-identical");

  // Case-only move of R2 file works metadata-only.
  runDrive(["mv", "media/Screenshot.png", "media/screenshot.png"], cliEnv);
  const pngMovedMeta = JSON.parse(runDrive(["read", "media/screenshot.png", "--json"], cliEnv));
  assert.equal(pngMovedMeta.storage, "r2");
  assert.equal(pngMovedMeta.hash, pngMeta.hash);

  // Overwrite screenshot.png with v2, then restore v1 via server-side POST /v1/restore!
  const pngV2Path = path.join(tmpRoot, "v2.png");
  const pngV2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]), crypto.randomBytes(16 * 1024)]);
  fs.writeFileSync(pngV2Path, pngV2);
  runDrive(["write", "media/screenshot.png", "--file", pngV2Path, "--force"], cliEnv);
  const pngHist = JSON.parse(runDrive(["history", "media/screenshot.png", "--json"], cliEnv));
  const v1Seq = pngHist.versions[pngHist.versions.length - 1].seq;
  runDrive(["restore", "media/screenshot.png", "--seq", String(v1Seq)], cliEnv);
  const restoredPng = path.join(tmpRoot, "restored.png");
  runDrive(["read", "media/screenshot.png", "--out", restoredPng], cliEnv);
  assert.ok(fs.readFileSync(restoredPng).equals(pngV1), "restored binary must match v1 bytes");

  // 5c. Large UTF-8 file (> 256 KiB) routes to R2 and syncs A -> B.
  const bigLog = "2026-12-06 INFO large log entry line\n".repeat(9000); // ~333 KiB > 256 KiB
  fs.writeFileSync(path.join(dirA, "logs.txt"), bigLog, "utf8");
  await waitUntil(
    () =>
      fs.existsSync(path.join(dirB, "logs.txt")) &&
      fs.readFileSync(path.join(dirB, "logs.txt"), "utf8") === bigLog,
    8_000,
    "large UTF-8 file (>256 KiB) sync A -> B",
  );
  const bigMeta = JSON.parse(runDrive(["read", "logs.txt", "--json"], cliEnv));
  assert.equal(bigMeta.storage, "r2");

  // 5d. Offline binary conflict -> lossless binary .conflict-desktop-*.png on both devices.
  await waitUntil(
    () =>
      fs.existsSync(path.join(dirB, "media", "screenshot.png")) &&
      fs.readFileSync(path.join(dirB, "media", "screenshot.png")).equals(pngV1),
    8_000,
    "Device B has restored screenshot.png before offline test",
  );
  daemonB.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 400));

  const pngAEdit = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa]), crypto.randomBytes(8 * 1024)]);
  const pngBEdit = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xbb]), crypto.randomBytes(8 * 1024)]);
  fs.writeFileSync(path.join(dirA, "media", "screenshot.png"), pngAEdit);
  await waitUntil(async () => {
    const r = await fetch(`${baseUrl}/v1/file?path=media/screenshot.png`, {
      headers: { Authorization: `Bearer ${RO_TOKEN}` },
    });
    const f = await r.json();
    return f.hash === crypto.createHash("sha256").update(pngAEdit).digest("hex");
  }, 8_000, "Device A binary edit committed");

  fs.writeFileSync(path.join(dirB, "media", "screenshot.png"), pngBEdit);
  daemonB = startDaemon(envB, (s) => (daemonBLogs += s));

  let binConflictName = "";
  await waitUntil(() => {
    const files = fs.readdirSync(path.join(dirB, "media"));
    const found = files.find((f) => f.includes(".conflict-desktop-") && f.endsWith(".png"));
    if (found) {
      binConflictName = found;
      return true;
    }
    return false;
  }, 8_000, "binary conflict file created on B");

  assert.ok(fs.readFileSync(path.join(dirB, "media", "screenshot.png")).equals(pngAEdit));
  assert.ok(fs.readFileSync(path.join(dirB, "media", binConflictName)).equals(pngBEdit));
  await waitUntil(
    () =>
      fs.existsSync(path.join(dirA, "media", binConflictName)) &&
      fs.readFileSync(path.join(dirA, "media", binConflictName)).equals(pngBEdit),
    8_000,
    "binary conflict file synced to Device A",
  );

  // 5d-bis. `clanker-drive conflicts` list, diff, and resolve (local + remote, text + binary).
  const textConflictRel = `tasks/${conflictName}`;
  const binConflictRel = `media/${binConflictName}`;

  const localConflicts = JSON.parse(runDrive(["conflicts", "--json"], envB));
  assert.equal(localConflicts.source, "local");
  assert.equal(localConflicts.count, 2);
  const localTextEntry = localConflicts.conflicts.find((c) => c.conflict_path === textConflictRel);
  const localBinEntry = localConflicts.conflicts.find((c) => c.conflict_path === binConflictRel);
  assert.ok(localTextEntry, "expected text conflict in local conflicts list");
  assert.equal(localTextEntry.canonical_path, "tasks/active.md");
  assert.equal(localTextEntry.canonical_confidence, "exact");
  assert.equal(localTextEntry.device, "desktop");
  assert.equal(localTextEntry.is_binary, false);
  assert.ok(localBinEntry, "expected binary conflict in local conflicts list");
  assert.equal(localBinEntry.canonical_path, "media/screenshot.png");
  assert.equal(localBinEntry.is_binary, true);

  // Stateless remote listing (no local sync dir configured).
  const statelessEnv = { ...cliEnv, CLANKER_DRIVE_DIR: path.join(tmpRoot, "no-such-dir") };
  const remoteConflicts = JSON.parse(runDrive(["conflicts", "--json"], statelessEnv));
  assert.equal(remoteConflicts.source, "remote");
  assert.equal(remoteConflicts.count, 2);

  // Diff text conflict by canonical path on Device B.
  const textDiff = JSON.parse(runDrive(["conflicts", "diff", "tasks/active.md", "--json"], envB));
  assert.equal(textDiff.is_binary, false);
  assert.equal(textDiff.identical, false);
  assert.ok(textDiff.diff.includes("-- [x] Ship kb v2 (from laptop)"), `unexpected diff:\n${textDiff.diff}`);
  assert.ok(textDiff.diff.includes("+- [ ] Ship kb v2 (offline desktop edit)"), `unexpected diff:\n${textDiff.diff}`);

  // Diff binary conflict returns metadata only (no binary bytes in diff).
  const binDiff = JSON.parse(runDrive(["conflicts", "diff", binConflictRel, "--json"], envB));
  assert.equal(binDiff.is_binary, true);
  assert.equal(binDiff.diff || "", "");

  // Resolve text conflict locally (--keep canonical) -> converges across both daemons.
  const textResolve = JSON.parse(
    runDrive(["conflicts", "resolve", textConflictRel, "--keep", "canonical", "--json"], envB),
  );
  assert.equal(textResolve.mode, "local");
  assert.equal(textResolve.strategy, "canonical");
  await waitUntil(
    () =>
      !fs.existsSync(path.join(dirA, "tasks", conflictName)) &&
      !fs.existsSync(path.join(dirB, "tasks", conflictName)),
    8_000,
    "resolved text conflict deleted on both A and B",
  );
  assert.equal(
    fs.readFileSync(path.join(dirA, "tasks", "active.md"), "utf8"),
    "- [x] Ship kb v2 (from laptop)\n",
  );

  // Resolve binary R2 conflict remotely (--keep conflict) -> 0-byte CommitBlob converges losslessly on both daemons.
  const binResolve = JSON.parse(
    runDrive(["conflicts", "resolve", binConflictRel, "--keep", "conflict", "--remote", "--json"], statelessEnv),
  );
  assert.equal(binResolve.mode, "remote");
  assert.equal(binResolve.strategy, "conflict");
  assert.ok(binResolve.canonical_seq > 0);
  assert.ok(binResolve.deleted_seq > 0);
  await waitUntil(
    () =>
      !fs.existsSync(path.join(dirA, "media", binConflictName)) &&
      !fs.existsSync(path.join(dirB, "media", binConflictName)) &&
      fs.readFileSync(path.join(dirA, "media", "screenshot.png")).equals(pngBEdit) &&
      fs.readFileSync(path.join(dirB, "media", "screenshot.png")).equals(pngBEdit),
    8_000,
    "resolved binary R2 conflict converged on both A and B",
  );

  // Verify no active conflicts remain anywhere.
  const remaining = JSON.parse(runDrive(["conflicts", "--all", "--json"], envB));
  assert.equal(remaining.count, 0);

  // 5e. Nightly maintenance, proactive R2 version offload, inline rehydration on restore (including UTF-8 BOM), and safe R2 GC.
  const offloadV1 = "\uFEFF# Offload Test v1\nUniqueOffloadAlphaToken\n" + "padding line for offload threshold\n".repeat(40);
  const offloadV2 = "# Offload Test v2\nUniqueOffloadBetaToken\n" + "updated padding line for v2\n".repeat(40);
  const offPut1 = JSON.parse(runDrive(["write", "notes/offload-test.md", "--json"], cliEnv, offloadV1));
  assert.equal(offPut1.storage, "inline");
  const offPut2 = JSON.parse(runDrive(["write", "notes/offload-test.md", "--json"], cliEnv, offloadV2));
  assert.equal(offPut2.storage, "inline");

  const backupResp = await (
    await fetch(`${baseUrl}/v1/backup?gc_grace_ms=0`, {
      method: "POST",
      headers: { Authorization: `Bearer ${RW_TOKEN}` },
    })
  ).json();
  assert.equal(backupResp.backed_up, true);
  assert.ok(backupResp.offloaded_versions >= 1, "maintenance should proactively offload non-latest inline versions >= 1 KiB to R2");
  assert.ok(backupResp.gc_blobs_scanned >= 1, "R2 GC should scan blobs/");
  assert.equal(backupResp.gc_blobs_deleted, 0, "live and versioned blobs must NOT be deleted by GC");

  const offHist = JSON.parse(runDrive(["history", "notes/offload-test.md", "--json"], cliEnv));
  const v1Entry = offHist.versions.find((v) => v.seq === offPut1.seq);
  const v2Entry = offHist.versions.find((v) => v.seq === offPut2.seq);
  assert.equal(v1Entry.storage, "r2", "older inline version should be offloaded to R2");
  assert.equal(v2Entry.storage, "inline", "latest version should remain inline");

  // Restoring an offloaded text version should transparently rehydrate it back to inline (FTS5 + patchable).
  const restoredOffload = JSON.parse(
    runDrive(["restore", "notes/offload-test.md", "--seq", String(offPut1.seq), "--json"], cliEnv),
  );
  assert.equal(restoredOffload.storage, "inline", "restored text version should rehydrate to inline");
  const offSearch = JSON.parse(runDrive(["search", "UniqueOffloadAlphaToken", "--json"], cliEnv));
  assert.equal(offSearch.mode, "fts");
  assert.equal(offSearch.hits.length, 1);
  assert.equal(offSearch.hits[0].path, "notes/offload-test.md");
  runDrive(
    ["patch", "notes/offload-test.md", "--old", "UniqueOffloadAlphaToken", "--new", "UniqueOffloadGammaToken"],
    cliEnv,
  );
  const offSearchAfterPatch = JSON.parse(runDrive(["search", "UniqueOffloadGammaToken", "--json"], cliEnv));
  assert.equal(offSearchAfterPatch.mode, "fts");
  assert.equal(offSearchAfterPatch.hits.length, 1);
  const offSearchOldGone = JSON.parse(runDrive(["search", "UniqueOffloadAlphaToken", "--json"], cliEnv));
  assert.equal(offSearchOldGone.hits.length, 0, "old FTS5 tokens must be removed after patch");

  // Keep daemonA referenced so linter/GC stays happy.
  assert.ok(daemonA.pid > 0);
});

test("graceful zero-R2 fallback when DRIVE_BUCKET is not bound", async (t) => {
  assert.ok(fs.existsSync(DRIVE_BIN), `Expected built Go binary at ${DRIVE_BIN}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-drive-nor2-"));
  const persistDir = path.join(tmpRoot, "wrangler-state");
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tokensJson = JSON.stringify({ [RW_TOKEN]: { label: "test-rw", scope: "rw" } });

  // Uses default wrangler.toml (DRIVE_BUCKET commented out).
  const wrangler = spawn(
    path.join(ROOT, "node_modules", ".bin", "wrangler"),
    [
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      persistDir,
      "--var",
      `CLANKER_DRIVE_TOKENS:${tokensJson}`,
      "--var",
      "CLANKER_DRIVE_ALLOW_SHORT_GC_GRACE:1",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(async () => {
    try {
      wrangler.kill("SIGTERM");
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  await waitForServer(baseUrl);
  const h = await (await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${RW_TOKEN}` } })).json();
  assert.equal(h.blob_storage, false);

  const syncDir = path.join(tmpRoot, "sync");
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(syncDir, { recursive: true });
  const bigUtf8 = "fallback utf8 line\n".repeat(16_000); // ~304 KiB (>256 KiB, <=2 MiB)
  fs.writeFileSync(path.join(syncDir, "big.md"), bigUtf8, "utf8");
  fs.writeFileSync(path.join(syncDir, "photo.bin"), Buffer.from([0x00, 0xff, 0xfe, 0x01]));

  const syncOut = JSON.parse(
    runDrive(["sync", "--json"], {
      CLANKER_DRIVE_URL: baseUrl,
      CLANKER_DRIVE_TOKEN: RW_TOKEN,
      CLANKER_DRIVE_DIR: syncDir,
      CLANKER_DRIVE_STATE_DIR: stateDir,
      CLANKER_DRIVE_NO_UPGRADE_HINT: "1",
    }),
  );
  assert.equal(syncOut.pushed, 1, "304 KiB UTF-8 file should succeed via zero-R2 JSON fallback");
  assert.equal(syncOut.skipped["photo.bin"], "blob-storage-not-configured");
});

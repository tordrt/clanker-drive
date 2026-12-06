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
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      persistDir,
      "--var",
      `CLANKER_DRIVE_TOKENS:${tokensJson}`,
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
  fs.mkdirSync(installHome, { recursive: true });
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
  assert.ok(fs.existsSync(path.join(installHome, ".agents", "skills", "clanker-drive", "SKILL.md")));
  const cfgDirStat = fs.statSync(path.join(installHome, ".config", "clanker-drive"));
  assert.equal(cfgDirStat.mode & 0o777, 0o700);
  const cfgStat = fs.statSync(path.join(installHome, ".config", "clanker-drive", "config.json"));
  assert.equal(cfgStat.mode & 0o777, 0o600);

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

  // Keep daemonA referenced so linter/GC stays happy.
  assert.ok(daemonA.pid > 0);
});

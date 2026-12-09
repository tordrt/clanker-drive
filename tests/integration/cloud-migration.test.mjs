// E2E: switching two self-hosted devices to "Clanker Drive Cloud" with `clanker-drive login`.
//
// Two real `wrangler dev` Workers play the old self-hosted server and the cloud drive. A small
// Node server stands in for the cloud's account layer: OAuth device flow, GET /v1/drives,
// drive-scoped whoami (quota), logout, and /d/<id>/... routing (incl. WebSocket) to the drive Worker.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const OLD_TOKEN = "migration-old-token-0123456789";
const CLOUD_DRIVE_TOKEN = "migration-cloud-token-0123456789";
const DRIVE_ID = "drv-personal";
const MOVED = "CLANKER-DRIVE-MOVED.md";

function hostTarget() {
  const osMap = { darwin: "darwin", linux: "linux" };
  const archMap = { arm64: "arm64", x64: "amd64" };
  return `${osMap[process.platform]}-${archMap[process.arch]}`;
}

const DRIVE_BIN = path.join(ROOT, "dist", "bin", `clanker-drive-${hostTarget()}`);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", async () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitUntil(fn, timeoutMs = 15_000, label = "condition", diag = null) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr}` : ""}${diag ? `\n${diag()}` : ""}`);
}

function startWrangler({ tmpRoot, name, token }) {
  const configPath = path.join(tmpRoot, `wrangler.${name}.toml`);
  const baseToml = fs.readFileSync(path.join(ROOT, "wrangler.toml"), "utf8");
  fs.writeFileSync(
    configPath,
    baseToml
      .replace('main = "worker/src/index.ts"', `main = "${path.join(ROOT, "worker", "src", "index.ts")}"`)
      .replace('directory = "./dist"', `directory = "${path.join(ROOT, "dist")}"`) +
      `\n[[r2_buckets]]\nbinding = "DRIVE_BUCKET"\nbucket_name = "clanker-drive-blobs-${name}"\n`,
    "utf8",
  );
  return Promise.all([getFreePort(), getFreePort()]).then(([port, inspectorPort]) => {
    const proc = spawn(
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
        "--inspector-port",
        String(inspectorPort),
        "--persist-to",
        path.join(tmpRoot, `wrangler-state-${name}`),
        "--var",
        `CLANKER_DRIVE_TOKENS:${JSON.stringify({ [token]: { label: name, scope: "rw" } })}`,
      ],
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    let logs = "";
    proc.stdout.on("data", (d) => (logs += d.toString()));
    proc.stderr.on("data", (d) => (logs += d.toString()));
    const url = `http://127.0.0.1:${port}`;
    return {
      proc,
      port,
      url,
      get logs() {
        return logs;
      },
      async ready() {
        await waitUntil(
          async () => (await fetch(`${url}/v1/health`, { headers: { Authorization: `Bearer ${token}` } })).ok,
          30_000,
          `wrangler ${name} ready`,
          () => logs,
        );
      },
      async api(pathname, init = {}) {
        const r = await fetch(`${url}${pathname}`, {
          ...init,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
        });
        return { status: r.status, body: await r.json().catch(() => null) };
      },
      async listPaths() {
        const { body } = await this.api("/v1/files");
        return (body?.files ?? []).map((f) => f.path).sort();
      },
      async versions(p) {
        const { body } = await this.api(`/v1/history?path=${encodeURIComponent(p)}`);
        return body?.versions ?? [];
      },
      async readText(p) {
        const { status, body } = await this.api(`/v1/file?path=${encodeURIComponent(p)}`);
        return status === 200 ? body.content : null;
      },
    };
  });
}

/** Fake Clanker Drive Cloud account layer in front of the "cloud" drive Worker. */
async function startFakeCloud(drivePort) {
  const state = { issued: new Set(), revoked: new Set(), n: 0, availableBytes: 10 * 1024 * 1024 * 1024 };
  let apiUrl = "";
  const authed = (req) => {
    const tok = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    return state.issued.has(tok) && !state.revoked.has(tok) ? tok : null;
  };
  const sendJSON = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const drivePrefix = `/d/${DRIVE_ID}`;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (req.method === "POST" && u.pathname === "/oauth/device/code") {
      state.n++;
      return sendJSON(res, 200, {
        device_code: `dc-${state.n}`,
        user_code: "ABCD-EFGH",
        verification_uri: `${apiUrl}/device`,
        verification_uri_complete: `${apiUrl}/device?code=ABCD-EFGH`,
        expires_in: 600,
        interval: 2,
      });
    }
    if (req.method === "POST" && u.pathname === "/oauth/device/token") {
      const token = `acct-token-${state.n}-${Date.now()}`;
      state.issued.add(token);
      return sendJSON(res, 200, {
        access_token: token,
        token_type: "bearer",
        token_scope: "account",
        api_url: apiUrl,
        drive_url: `${apiUrl}${drivePrefix}`,
        drive_id: DRIVE_ID,
        drive_slug: "personal",
        drive_name: "Personal",
        device_id: `dev-${state.n}`,
        user_email: "user@example.com",
      });
    }
    const tok = authed(req);
    if (!tok) return sendJSON(res, 401, { error: { code: "unauthorized", message: "bad token" } });
    if (req.method === "POST" && u.pathname === "/v1/auth/logout") {
      state.revoked.add(tok);
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === "GET" && u.pathname === "/v1/drives") {
      return sendJSON(res, 200, {
        drives: [{ id: DRIVE_ID, slug: "personal", name: "Personal", url: `${apiUrl}${drivePrefix}`, role: "owner", scope: "rw", is_shared: false }],
      });
    }
    if (req.method === "GET" && u.pathname === `${drivePrefix}/v1/whoami`) {
      return sendJSON(res, 200, {
        email: "user@example.com",
        plan: "free",
        drive_id: DRIVE_ID,
        quota: { max_storage_bytes: 1 << 30, used_bytes: 0, available_bytes: state.availableBytes, max_file_bytes: 50 * 1024 * 1024 },
      });
    }
    if (!u.pathname.startsWith(`${drivePrefix}/`)) return sendJSON(res, 404, { error: { code: "not_found", message: u.pathname } });
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: drivePort,
        method: req.method,
        path: u.pathname.slice(drivePrefix.length) + u.search,
        headers: { ...req.headers, host: `127.0.0.1:${drivePort}`, authorization: `Bearer ${CLOUD_DRIVE_TOKEN}` },
      },
      (up) => {
        res.writeHead(up.statusCode, up.headers);
        up.pipe(res);
      },
    );
    upstream.on("error", () => sendJSON(res, 502, { error: { code: "bad_gateway", message: "upstream" } }));
    req.pipe(upstream);
  });

  // WebSocket upgrades for /d/<id>/v1/ws -> raw TCP pipe to the drive Worker.
  server.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url, "http://x");
    if (!authed(req) || !u.pathname.startsWith(`${drivePrefix}/`)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    const up = net.connect(drivePort, "127.0.0.1", async () => {
      const headers = { ...req.headers, host: `127.0.0.1:${drivePort}`, authorization: `Bearer ${CLOUD_DRIVE_TOKEN}` };
      let raw = `${req.method} ${u.pathname.slice(drivePrefix.length)}${u.search} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(headers)) raw += `${k}: ${v}\r\n`;
      up.write(raw + "\r\n");
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    const close = () => {
      up.destroy();
      socket.destroy();
    };
    up.on("error", close);
    socket.on("error", close);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    url: apiUrl,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function createDevice({ name, tmpRoot }) {
  const home = path.join(tmpRoot, `home-${name}`);
  const stateDir = path.join(tmpRoot, `state-${name}`);
  const configPath = path.join(home, ".config", "clanker-drive", "config.json");
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("CLANKER_DRIVE_") || k === "XDG_STATE_HOME" || k === "CLAUDE_CONFIG_DIR") delete env[k];
  Object.assign(env, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    CLANKER_DRIVE_CONFIG: configPath,
    CLANKER_DRIVE_STATE_DIR: stateDir,
    CLANKER_DRIVE_DEVICE: name,
    CLANKER_DRIVE_NO_UPGRADE_HINT: "1",
    CLANKER_DRIVE_SKILL_DIR: path.join(home, "skills"),
  });
  let proc = null;
  let logs = "";
  const dir = path.join(home, "clanker-drive");
  return {
    name,
    home,
    dir,
    stateDir,
    get logs() {
      return logs;
    },
    // Async on purpose: the fake cloud server lives in this process, so spawnSync would deadlock it.
    run(args) {
      return new Promise((resolve) => {
        const p = spawn(DRIVE_BIN, args, { env, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        p.stdout.on("data", (d) => (stdout += d.toString()));
        p.stderr.on("data", (d) => (stderr += d.toString()));
        p.stdin.end();
        const timer = setTimeout(() => p.kill("SIGKILL"), 60_000);
        p.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr, json: () => JSON.parse(stdout) });
        });
      });
    },
    config() {
      return JSON.parse(fs.readFileSync(configPath, "utf8"));
    },
    startDaemon() {
      proc = spawn(DRIVE_BIN, ["daemon"], { env, stdio: ["ignore", "pipe", "pipe"] });
      proc.stdout.on("data", (d) => (logs += d.toString()));
      proc.stderr.on("data", (d) => (logs += d.toString()));
    },
    async stopDaemon() {
      if (!proc) return;
      const p = proc;
      proc = null;
      if (p.exitCode !== null || p.signalCode !== null) return;
      const exited = new Promise((resolve) => p.once("exit", resolve));
      p.kill("SIGTERM");
      const t = setTimeout(() => p.kill("SIGKILL"), 4_000);
      await exited;
      clearTimeout(t);
    },
    daemonStatus() {
      try {
        return JSON.parse(fs.readFileSync(path.join(stateDir, "status.json"), "utf8"));
      } catch {
        return null;
      }
    },
    file(rel) {
      return path.join(dir, ...rel.split("/"));
    },
    exists(rel) {
      return fs.existsSync(this.file(rel));
    },
    write(rel, content) {
      fs.mkdirSync(path.dirname(this.file(rel)), { recursive: true });
      fs.writeFileSync(this.file(rel), content);
    },
    read(rel) {
      return fs.readFileSync(this.file(rel), "utf8");
    },
    listLocal() {
      const out = [];
      const walk = (d, pre) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const rel = pre ? `${pre}/${e.name}` : e.name;
          if (e.isDirectory()) walk(path.join(d, e.name), rel);
          else out.push(rel);
        }
      };
      if (fs.existsSync(dir)) walk(dir, "");
      return out.sort();
    },
  };
}

test("self-hosted -> cloud login switch on two devices: no data loss, no duplicates, right prompts", async (t) => {
  assert.ok(fs.existsSync(DRIVE_BIN), `Expected built Go binary at ${DRIVE_BIN}`);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-drive-migration-"));

  const oldSrv = await startWrangler({ tmpRoot, name: "old", token: OLD_TOKEN });
  const cloudDrive = await startWrangler({ tmpRoot, name: "cloud", token: CLOUD_DRIVE_TOKEN });
  const devices = [];
  let fakeCloud = null;

  t.after(async () => {
    await Promise.all(devices.map((d) => d.stopDaemon()));
    await fakeCloud?.close();
    for (const w of [oldSrv, cloudDrive]) {
      try {
        w.proc.kill("SIGTERM");
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  await Promise.all([oldSrv.ready(), cloudDrive.ready()]);
  fakeCloud = await startFakeCloud(cloudDrive.port);

  const a = createDevice({ name: "host-a", tmpRoot });
  const b = createDevice({ name: "host-b", tmpRoot });
  devices.push(a, b);
  const diag = () =>
    devices.map((d) => `--- ${d.name} status=${JSON.stringify(d.daemonStatus())}\n${d.logs.slice(-3000)}`).join("\n") +
    `\n--- cloud wrangler ---\n${cloudDrive.logs.slice(-1500)}`;

  // Both devices on the self-hosted server with live daemons.
  for (const d of [a, b]) {
    const r = await d.run(["init", "--url", oldSrv.url, "--token", OLD_TOKEN, "--device", d.name, "--json"]);
    assert.equal(r.code, 0, r.stderr);
  }
  a.startDaemon();
  b.startDaemon();
  await waitUntil(() => a.daemonStatus()?.state === "connected" && b.daemonStatus()?.state === "connected", 15_000, "legacy daemons connected", diag);

  a.write("notes/shared.md", "shared v1\n");
  a.write("docs/readme.md", "# readme\n");
  a.write("img/logo.bin", Buffer.from([0, 1, 2, 3, 255, 254, 253]));
  await waitUntil(
    () => b.exists("notes/shared.md") && b.exists("docs/readme.md") && b.exists("img/logo.bin"),
    15_000,
    "legacy files on host-b",
    diag,
  );

  // host-b goes offline and keeps working.
  await b.stopDaemon();
  b.write("notes/shared.md", "shared v1\nedited on host-b while offline\n");
  b.write("b-only/extra.md", "only on host-b\n");

  // An agent config on host-a still points at the old server.
  fs.writeFileSync(path.join(a.home, ".mcp.json"), JSON.stringify({ mcpServers: { drive: { url: `${oldSrv.url}/mcp` } } }));

  await t.test("first device: non-interactive login without --yes changes nothing", async () => {
    const r = await a.run(["login", "--url", fakeCloud.url, "--no-browser", "--json"]);
    assert.equal(r.code, 1, `expected exit 1\n${r.stdout}\n${r.stderr}`);
    const out = r.json();
    assert.equal(out.error, "choice_required");
    assert.equal(out.case, "cloud_empty");
    assert.match(out.hint, /--yes/);
    assert.equal(a.config().url, oldSrv.url, "config must be untouched");
    assert.ok(fakeCloud.state.revoked.size >= 1, "unused device token should be revoked");
  });

  await t.test("first device: upload that can't fit the plan stops with a billing link", async () => {
    fakeCloud.state.availableBytes = 5;
    try {
      const r = await a.run(["login", "--url", fakeCloud.url, "--no-browser", "--yes", "--json"]);
      assert.equal(r.code, 1, `expected exit 1\n${r.stdout}\n${r.stderr}`);
      const out = r.json();
      assert.equal(out.error, "quota_exceeded");
      assert.equal(out.billing_url, `https://app.clankerdrive.com/billing?need_bytes=${out.upload_bytes}&reason=migrate`);
      assert.ok(out.upload_bytes > 0);
      assert.equal(a.config().url, oldSrv.url, "config must be untouched");
      assert.ok(fs.existsSync(path.join(a.stateDir, "manifest.json")), "legacy manifest must stay");
    } finally {
      fakeCloud.state.availableBytes = 10 * 1024 * 1024 * 1024;
    }
  });

  await t.test("first device: --yes switches ~/clanker-drive in place and leaves the moved note", async () => {
    const r = await a.run(["login", "--url", fakeCloud.url, "--no-browser", "--yes", "--json"]);
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    const out = r.json();
    assert.equal(out.case, "cloud_empty");
    assert.equal(out.choice, "merge");
    assert.equal(out.dir, a.dir);
    assert.equal(out.home_drive, DRIVE_ID);
    assert.equal(out.final_sync, true);
    assert.equal(out.moved_note_written, true);
    assert.deepEqual(out.agent_configs, [path.join(a.home, ".mcp.json")]);

    const cfg = a.config();
    assert.equal(cfg.url, undefined);
    assert.equal(cfg.token, undefined);
    assert.equal(cfg.home_drive, DRIVE_ID);
    assert.equal(cfg.root_dir, path.join(a.home, "clanker-drives"));
    assert.equal(cfg.drives.length, 1);
    assert.equal(cfg.drives[0].dir, a.dir);
    assert.ok(fs.existsSync(path.join(out.legacy_archive, "manifest.json")));
    assert.ok(fs.existsSync(path.join(out.legacy_archive, "legacy.json")));
    assert.ok(!fs.existsSync(path.join(a.stateDir, "manifest.json")));

    assert.match(await oldSrv.readText(MOVED), /This drive moved to Clanker Drive Cloud[\s\S]*host-a switched/);

    // The foreground daemon reloaded onto the cloud drive and uploads the folder.
    await waitUntil(
      async () => {
        const p = await cloudDrive.listPaths();
        return ["notes/shared.md", "docs/readme.md", "img/logo.bin"].every((x) => p.includes(x));
      },
      20_000,
      "host-a files uploaded to the cloud",
      diag,
    );

    const where = await a.run(["where"]);
    assert.equal(where.code, 0, where.stderr);
    assert.equal(where.stdout.trim(), a.dir);
  });

  await t.test("second device: status shows the moved hint; diverged folder needs a choice", async () => {
    // host-b's daemon is still stopped; the final sync inside login pulls the moved note.
    const r = await b.run(["login", "--url", fakeCloud.url, "--no-browser", "--json"]);
    assert.equal(r.code, 1, `expected exit 1\n${r.stdout}\n${r.stderr}`);
    const out = r.json();
    assert.equal(out.error, "choice_required");
    assert.equal(out.case, "diverged");
    assert.equal(out.counts.differ, 1);
    assert.equal(out.counts.local_only, 1);
    assert.equal(out.counts.remote_only, 0);
    assert.deepEqual(out.differ, ["notes/shared.md"]);
    assert.deepEqual(out.choices, ["merge", "cloud", "separate"]);
    assert.equal(b.config().url, oldSrv.url, "config must be untouched");
    assert.ok(b.exists(MOVED), "the note stays on a device that hasn't switched");

    const st = await b.run(["status"]);
    assert.match(st.stdout, /This drive moved to Clanker Drive Cloud/);
  });

  await t.test("second device: --existing=merge keeps both versions and nothing is lost", async () => {
    const r = await b.run(["login", "--url", fakeCloud.url, "--no-browser", "--existing=merge", "--json"]);
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    const out = r.json();
    assert.equal(out.case, "diverged");
    assert.equal(out.choice, "merge");
    assert.equal(out.moved_note_written, false, "only the first device writes the note");
    assert.ok(!b.exists(MOVED), "the note is removed locally before switching");

    b.startDaemon();
    await waitUntil(
      async () => {
        const p = await cloudDrive.listPaths();
        return p.includes("b-only/extra.md") && p.some((x) => x.startsWith("notes/shared.conflict-host-b"));
      },
      20_000,
      "host-b extra file and conflict copy uploaded",
      diag,
    );
    await waitUntil(
      () => a.exists("b-only/extra.md") && a.listLocal().some((x) => x.startsWith("notes/shared.conflict-host-b")),
      20_000,
      "host-a received host-b's files",
      diag,
    );

    const cloudPaths = await cloudDrive.listPaths();
    assert.ok(!cloudPaths.includes(MOVED), "the moved note must never reach the cloud");
    const conflicts = cloudPaths.filter((p) => p.includes(".conflict-"));
    assert.equal(conflicts.length, 1, `exactly one conflict copy, got ${conflicts}`);
    assert.deepEqual(
      cloudPaths.filter((p) => !p.includes(".conflict-")).sort(),
      [".clankerignore", "b-only/extra.md", "docs/readme.md", "img/logo.bin", "notes/shared.md"],
    );
    assert.equal(await cloudDrive.readText("notes/shared.md"), "shared v1\n");
    assert.equal(await cloudDrive.readText(conflicts[0]), "shared v1\nedited on host-b while offline\n");
    assert.equal(await cloudDrive.readText("b-only/extra.md"), "only on host-b\n");
    assert.deepEqual(fs.readFileSync(b.file("img/logo.bin")), Buffer.from([0, 1, 2, 3, 255, 254, 253]));

    // No duplicate uploads: host-b adopted the files host-a had already uploaded instead of writing them again.
    for (const p of ["docs/readme.md", "img/logo.bin", "notes/shared.md"]) {
      const versions = await cloudDrive.versions(p);
      assert.equal(versions.length, 1, `${p} should have one cloud version, got ${JSON.stringify(versions)}`);
    }
  });

  await t.test("rollback restores the self-hosted config and manifest", async () => {
    await b.stopDaemon();
    const r = await b.run(["login", "--rollback-legacy", "--json"]);
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    const cfg = b.config();
    assert.equal(cfg.url, oldSrv.url);
    assert.equal(cfg.token, OLD_TOKEN);
    assert.equal(cfg.drives, undefined);
    assert.ok(fs.existsSync(path.join(b.stateDir, "manifest.json")));
    // The merge dropped the moved note locally; the restored manifest must not track it, or the
    // next sync would delete it from the old server.
    const manifest = JSON.parse(fs.readFileSync(path.join(b.stateDir, "manifest.json"), "utf8"));
    assert.equal(manifest.files?.["CLANKER-DRIVE-MOVED.md"], undefined);
  });
});

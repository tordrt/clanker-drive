import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RW_TOKEN = "multihost-rw-token-0123456789";
const RO_TOKEN = "multihost-ro-token-0123456789";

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

/**
 * Lightweight TCP proxy that can sever and restore all connections to a
 * simulated host without stopping the host's daemon process.
 */
async function createTcpProxy(targetHost, targetPort) {
  let blocked = false;
  const activeSockets = new Set();

  const server = net.createServer((clientSock) => {
    if (blocked) {
      clientSock.destroy();
      return;
    }
    const upstreamSock = net.connect({ host: targetHost, port: targetPort });
    activeSockets.add(clientSock);
    activeSockets.add(upstreamSock);

    const cleanup = () => {
      activeSockets.delete(clientSock);
      activeSockets.delete(upstreamSock);
      if (!clientSock.destroyed) clientSock.destroy();
      if (!upstreamSock.destroyed) upstreamSock.destroy();
    };

    clientSock.on("error", cleanup);
    upstreamSock.on("error", cleanup);
    clientSock.on("close", cleanup);
    upstreamSock.on("close", cleanup);

    clientSock.pipe(upstreamSock);
    upstreamSock.pipe(clientSock);
  });

  await new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", resolve);
    server.once("error", reject);
  });

  const { port } = server.address();

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    disconnect() {
      blocked = true;
      for (const sock of [...activeSockets]) {
        sock.destroy();
      }
      activeSockets.clear();
    },
    reconnect() {
      blocked = false;
    },
    async close() {
      this.disconnect();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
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

async function waitUntil(fn, timeoutMs = 12_000, label = "condition", onTimeoutDiag = null) {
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
  const diag = onTimeoutDiag ? `\n${onTimeoutDiag()}` : "";
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr}` : ""}${diag}`);
}

function createHost({ name, tmpRoot, url, token = RW_TOKEN }) {
  const dir = path.join(tmpRoot, `drive-${name}`);
  const stateDir = path.join(tmpRoot, `state-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  let proc = null;
  let logs = "";

  return {
    name,
    dir,
    stateDir,
    get logs() {
      return logs;
    },
    get pid() {
      return proc ? proc.pid : null;
    },
    start() {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        throw new Error(`Host ${name} daemon is already running`);
      }
      proc = spawn(DRIVE_BIN, ["daemon"], {
        env: {
          ...process.env,
          CLANKER_DRIVE_URL: url,
          CLANKER_DRIVE_TOKEN: token,
          CLANKER_DRIVE_DIR: dir,
          CLANKER_DRIVE_STATE_DIR: stateDir,
          CLANKER_DRIVE_DEVICE: name,
          CLANKER_DRIVE_NO_UPGRADE_HINT: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      proc.stdout.on("data", (d) => (logs += d.toString()));
      proc.stderr.on("data", (d) => (logs += d.toString()));
      return proc;
    },
    async stop(signal = "SIGTERM") {
      if (!proc) return;
      const p = proc;
      proc = null;
      if (p.exitCode !== null || p.signalCode !== null) return;
      const exited = new Promise((resolve) => p.once("exit", () => resolve(true)));
      try {
        p.kill(signal);
      } catch {}
      let timer;
      const timedOut = new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), 3_000);
        timer.unref?.();
      });
      const didExit = await Promise.race([exited, timedOut]);
      clearTimeout(timer);
      if (!didExit && signal !== "SIGKILL") {
        try {
          p.kill("SIGKILL");
        } catch {}
        await exited;
      }
    },
    readStatus() {
      const statusPath = path.join(stateDir, "status.json");
      if (!fs.existsSync(statusPath)) return null;
      try {
        return JSON.parse(fs.readFileSync(statusPath, "utf8"));
      } catch {
        return null;
      }
    },
    filePath(rel) {
      return path.join(dir, ...rel.split("/"));
    },
    exists(rel) {
      return fs.existsSync(this.filePath(rel));
    },
    writeFile(rel, content) {
      const full = this.filePath(rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    },
    readText(rel) {
      return fs.readFileSync(this.filePath(rel), "utf8");
    },
    readBytes(rel) {
      return fs.readFileSync(this.filePath(rel));
    },
    unlink(rel) {
      fs.unlinkSync(this.filePath(rel));
    },
  };
}

test("multi-host sync: network partition, .clankerignore E2E, 3+ hosts/RO, and SIGKILL recovery", async (t) => {
  assert.ok(fs.existsSync(DRIVE_BIN), `Expected built Go binary at ${DRIVE_BIN}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-drive-multihost-"));
  const persistDir = path.join(tmpRoot, "wrangler-state");
  const r2ConfigPath = path.join(tmpRoot, "wrangler.r2.toml");
  const baseToml = fs.readFileSync(path.join(ROOT, "wrangler.toml"), "utf8");
  const r2Toml =
    baseToml
      .replace('main = "worker/src/index.ts"', `main = "${path.join(ROOT, "worker", "src", "index.ts")}"`)
      .replace('directory = "./dist/bin"', `directory = "${path.join(ROOT, "dist", "bin")}"`) +
    `\n[[r2_buckets]]\nbinding = "DRIVE_BUCKET"\nbucket_name = "clanker-drive-blobs-multihost"\n` +
    `\n[[r2_buckets]]\nbinding = "BACKUP_BUCKET"\nbucket_name = "clanker-drive-backups-multihost"\n`;
  fs.writeFileSync(r2ConfigPath, r2Toml, "utf8");

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tokensJson = JSON.stringify({
    [RW_TOKEN]: { label: "multihost-rw", scope: "rw" },
    [RO_TOKEN]: { label: "multihost-ro", scope: "ro" },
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

  const hosts = [];
  const proxies = [];

  t.after(async () => {
    await Promise.all(hosts.map((h) => h.stop("SIGTERM")));
    await Promise.all(proxies.map((p) => p.close()));
    try {
      wrangler.kill("SIGTERM");
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const diag = () =>
    hosts.map((h) => `--- ${h.name} (status=${JSON.stringify(h.readStatus())}) ---\n${h.logs}`).join("\n") +
    `\n--- wrangler ---\n${wranglerLogs.slice(-1500)}`;

  try {
    await waitForServer(baseUrl);
  } catch (err) {
    throw new Error(`${err.message}\nwrangler logs:\n${wranglerLogs}`);
  }

  const proxyB = await createTcpProxy("127.0.0.1", port);
  proxies.push(proxyB);

  const hostA = createHost({ name: "host-a", tmpRoot, url: baseUrl, token: RW_TOKEN });
  const hostB = createHost({ name: "host-b", tmpRoot, url: proxyB.url, token: RW_TOKEN });
  hosts.push(hostA, hostB);

  hostA.start();
  hostB.start();

  await waitUntil(
    () => hostA.readStatus()?.state === "connected" && hostB.readStatus()?.state === "connected",
    10_000,
    "host-a and host-b connected",
    diag,
  );

  let partitionConflictName = "";

  // -------------------------------------------------------------------------
  // 1. Live network partition & reconnect (daemon stays running throughout)
  // -------------------------------------------------------------------------
  await t.test("live network partition and reconnect while daemon stays running", async () => {
    hostA.writeFile("partition/shared.md", "initial shared content\n");
    await waitUntil(
      () => hostB.exists("partition/shared.md") && hostB.readText("partition/shared.md") === "initial shared content\n",
      8_000,
      "initial partition/shared.md synced to host-b",
      diag,
    );

    const pidBeforePartition = hostB.pid;

    // Sever host-b's network link while keeping its daemon process alive.
    proxyB.disconnect();
    await waitUntil(
      () => hostB.readStatus()?.state === "reconnecting",
      8_000,
      "host-b detects WS disconnect and enters reconnecting state",
      diag,
    );

    // Concurrent edits on both sides during the partition.
    hostA.writeFile("partition/shared.md", "from host-a during partition\n");
    hostA.writeFile("partition/from-a.md", "a-only during partition\n");

    await waitUntil(
      async () => {
        const r1 = await fetch(`${baseUrl}/v1/file?path=partition/shared.md`, {
          headers: { Authorization: `Bearer ${RO_TOKEN}` },
        });
        const r2 = await fetch(`${baseUrl}/v1/file?path=partition/from-a.md`, {
          headers: { Authorization: `Bearer ${RO_TOKEN}` },
        });
        if (!r1.ok || !r2.ok) return false;
        const f1 = await r1.json();
        return f1.content === "from host-a during partition\n";
      },
      8_000,
      "host-a edits committed to server while host-b is partitioned",
      diag,
    );

    const logLenBeforeLocalWrite = hostB.logs.length;
    hostB.writeFile("partition/shared.md", "from host-b during partition\n");
    hostB.writeFile("partition/from-b.md", "b-only during partition\n");

    // Wait for host-b's debounced push to actually fail while partitioned so
    // reconciliation deterministically runs via ws-connect full sync.
    await waitUntil(
      () => hostB.logs.slice(logLenBeforeLocalWrite).includes("push failed"),
      8_000,
      "host-b local push fails while partitioned",
      diag,
    );

    // Restore host-b's network link and verify automatic WS reconnect + full convergence.
    proxyB.reconnect();

    await waitUntil(
      () => hostB.readStatus()?.state === "connected",
      20_000,
      "host-b automatically reconnects after partition heals",
      diag,
    );
    assert.equal(hostB.pid, pidBeforePartition, "host-b daemon stayed alive across the partition");

    await waitUntil(
      () =>
        hostB.exists("partition/from-a.md") &&
        hostB.readText("partition/from-a.md") === "a-only during partition\n" &&
        hostA.exists("partition/from-b.md") &&
        hostA.readText("partition/from-b.md") === "b-only during partition\n" &&
        hostB.readText("partition/shared.md") === "from host-a during partition\n",
      12_000,
      "bidirectional sync convergence after partition heals",
      diag,
    );

    await waitUntil(
      () => {
        const files = fs.readdirSync(path.join(hostB.dir, "partition"));
        const found = files.find((f) => f.includes(".conflict-host-b-"));
        if (found) {
          partitionConflictName = found;
          return true;
        }
        return false;
      },
      10_000,
      "conflict file created on host-b after partition",
      diag,
    );

    assert.equal(hostB.readText(`partition/${partitionConflictName}`), "from host-b during partition\n");
    await waitUntil(
      () =>
        hostA.exists(`partition/${partitionConflictName}`) &&
        hostA.readText(`partition/${partitionConflictName}`) === "from host-b during partition\n",
      10_000,
      "partition conflict file synced to host-a",
      diag,
    );
  });

  // -------------------------------------------------------------------------
  // 2. Live .clankerignore propagation & watcher reload across hosts
  // -------------------------------------------------------------------------
  await t.test("live .clankerignore propagation and rule reload across daemons", async () => {
    hostA.writeFile(".clankerignore", "*.secret\nscratch/\n");
    await waitUntil(
      () => hostB.exists(".clankerignore") && hostB.readText(".clankerignore") === "*.secret\nscratch/\n",
      8_000,
      ".clankerignore synced from host-a to host-b",
      diag,
    );

    // Give host-b's watcher a brief moment to reload the newly pulled .clankerignore.
    await new Promise((r) => setTimeout(r, 400));

    hostB.writeFile("ignore-test/local.secret", "top secret\n");
    hostB.writeFile("ignore-test/scratch/tmp.md", "scratchpad\n");
    hostB.writeFile("ignore-test/visible.md", "visible note\n");

    await waitUntil(
      () => hostA.exists("ignore-test/visible.md") && hostA.readText("ignore-test/visible.md") === "visible note\n",
      8_000,
      "non-ignored file synced from host-b to host-a",
      diag,
    );

    // Give any stray push a moment to settle, then verify ignored files never left host-b.
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(hostA.exists("ignore-test/local.secret"), false, "*.secret must stay local to host-b");
    assert.equal(hostA.exists("ignore-test/scratch/tmp.md"), false, "scratch/ must stay local to host-b");
    assert.equal(hostB.exists("ignore-test/local.secret"), true, "*.secret must remain intact on host-b");

    const secretResp = await fetch(`${baseUrl}/v1/file?path=ignore-test/local.secret`, {
      headers: { Authorization: `Bearer ${RO_TOKEN}` },
    });
    assert.equal(secretResp.status, 404, "ignored file must not be uploaded to server");

    // Relax .clankerignore on host-a (remove *.secret, keep scratch/) and verify live reload on host-b.
    hostA.writeFile(".clankerignore", "scratch/\n");
    await waitUntil(
      () => hostB.readText(".clankerignore") === "scratch/\n",
      8_000,
      "updated .clankerignore synced to host-b",
      diag,
    );

    await waitUntil(
      () => hostA.exists("ignore-test/local.secret") && hostA.readText("ignore-test/local.secret") === "top secret\n",
      10_000,
      "previously ignored *.secret syncs after .clankerignore rule removal",
      diag,
    );

    hostB.writeFile("ignore-test/scratch/still-ignored.md", "still local\n");
    hostB.writeFile("ignore-test/after-update.md", "synced after update\n");
    await waitUntil(
      () => hostA.exists("ignore-test/after-update.md"),
      8_000,
      "post-update visible file synced to host-a",
      diag,
    );
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(hostA.exists("ignore-test/scratch/still-ignored.md"), false, "scratch/ remains ignored");
    const stillIgnoredResp = await fetch(`${baseUrl}/v1/file?path=ignore-test/scratch/still-ignored.md`, {
      headers: { Authorization: `Bearer ${RO_TOKEN}` },
    });
    assert.equal(stillIgnoredResp.status, 404, "scratch/ file must not be uploaded to server");
  });

  // -------------------------------------------------------------------------
  // 3. 3+ hosts: late-joining host and read-only (RO) host
  // -------------------------------------------------------------------------
  const hostC = createHost({ name: "host-c", tmpRoot, url: baseUrl, token: RW_TOKEN });
  const hostRO = createHost({ name: "host-ro", tmpRoot, url: baseUrl, token: RO_TOKEN });
  hosts.push(hostC, hostRO);

  await t.test("late-joining host and read-only host converge on populated drive", async () => {
    const blobBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]), crypto.randomBytes(32 * 1024)]);
    hostA.writeFile("multi/blob.bin", blobBytes);
    hostA.writeFile("multi/doc.md", "multi-host doc v1\n");
    hostA.writeFile("multi/ephemeral.md", "to be deleted\n");

    await waitUntil(
      () =>
        hostB.exists("multi/blob.bin") &&
        hostB.readBytes("multi/blob.bin").equals(blobBytes) &&
        hostB.exists("multi/ephemeral.md"),
      10_000,
      "multi-host seed files synced to host-b",
      diag,
    );

    hostA.unlink("multi/ephemeral.md");
    await waitUntil(() => !hostB.exists("multi/ephemeral.md"), 8_000, "ephemeral tombstone synced to host-b", diag);

    assert.ok(partitionConflictName, "expected partition conflict filename from subtest 1");

    // Boot late-joining RW host-c and RO host-ro onto the already-populated drive.
    hostC.start();
    hostRO.start();

    for (const h of [hostC, hostRO]) {
      await waitUntil(
        () =>
          h.readStatus()?.state === "connected" &&
          h.exists("partition/shared.md") &&
          h.exists(`partition/${partitionConflictName}`) &&
          h.exists("multi/doc.md") &&
          h.exists("multi/blob.bin") &&
          h.readBytes("multi/blob.bin").equals(blobBytes),
        12_000,
        `${h.name} initial convergence on populated drive`,
        diag,
      );
      assert.equal(h.exists("multi/ephemeral.md"), false, `${h.name} must not resurrect deleted file`);
    }

    // Live edit on host-c fans out to host-a, host-b, and host-ro.
    hostC.writeFile("multi/from-c.md", "hello from host-c\n");
    await waitUntil(
      () =>
        hostA.exists("multi/from-c.md") &&
        hostB.exists("multi/from-c.md") &&
        hostRO.exists("multi/from-c.md") &&
        hostRO.readText("multi/from-c.md") === "hello from host-c\n",
      10_000,
      "host-c edit fanned out to host-a, host-b, and host-ro",
      diag,
    );

    // Local write on RO host must be ignored locally (pull-only mode; no 403 retry loop)
    // without uploading to the server or disrupting host-ro's pull loop.
    const roPidBeforeWrite = hostRO.pid;
    hostRO.writeFile("multi/ro-local.md", "should not upload\n");
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(hostRO.readStatus()?.last_error ?? "", "", "RO host must not enter a 403 error loop on local write");
    const roServerCheck = await fetch(`${baseUrl}/v1/file?path=multi/ro-local.md`, {
      headers: { Authorization: `Bearer ${RO_TOKEN}` },
    });
    assert.equal(roServerCheck.status, 404, "RO host write must not be uploaded to server");

    hostA.writeFile("multi/after-ro-write.md", "host-ro still pulls\n");
    await waitUntil(
      () =>
        hostRO.exists("multi/after-ro-write.md") &&
        hostRO.readText("multi/after-ro-write.md") === "host-ro still pulls\n",
      10_000,
      "host-ro continues pulling remote changes after rejected local write",
      diag,
    );
    assert.equal(hostRO.pid, roPidBeforeWrite, "host-ro daemon stayed alive after 403 rejection");
    assert.equal(hostA.exists("multi/ro-local.md"), false, "RO host write must not propagate to host-a");
    assert.equal(hostC.exists("multi/ro-local.md"), false, "RO host write must not propagate to host-c");
  });

  // -------------------------------------------------------------------------
  // 4. Hard crash (SIGKILL) and stale lock recovery
  // -------------------------------------------------------------------------
  await t.test("hard SIGKILL crash recovery without stale locks or echo loops", async () => {
    await hostB.stop("SIGKILL");

    hostA.writeFile("crash/from-a.md", "created while host-b was dead\n");
    hostA.writeFile("multi/doc.md", "multi-host doc v2 (during crash)\n");

    await waitUntil(
      () =>
        hostC.exists("crash/from-a.md") &&
        hostC.readText("multi/doc.md") === "multi-host doc v2 (during crash)\n",
      8_000,
      "host-a changes committed while host-b is SIGKILLed",
      diag,
    );

    // Write a new file on host-b's disk while its daemon is dead.
    hostB.writeFile("crash/written-while-dead.md", "queued on host-b disk\n");

    // Restart host-b and verify clean lock acquisition + bidirectional catch-up.
    hostB.start();
    await waitUntil(
      () =>
        hostB.readStatus()?.pid === hostB.pid &&
        hostB.readStatus()?.state === "connected" &&
        hostB.exists("crash/from-a.md") &&
        hostB.readText("multi/doc.md") === "multi-host doc v2 (during crash)\n" &&
        hostA.exists("crash/written-while-dead.md") &&
        hostC.exists("crash/written-while-dead.md") &&
        hostRO.exists("crash/written-while-dead.md"),
      12_000,
      "host-b recovers from SIGKILL and converges with all hosts",
      diag,
    );

    // Steady-state check: no echo loops across all 4 running daemons.
    const h1 = await (
      await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${RO_TOKEN}` } })
    ).json();
    assert.ok(h1.connected_clients >= 4, `expected >= 4 connected WS clients, got ${h1.connected_clients}`);
    await new Promise((r) => setTimeout(r, 1_500));
    const h2 = await (
      await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${RO_TOKEN}` } })
    ).json();
    assert.equal(h2.latest_seq, h1.latest_seq, "no echo loops across 4 active daemons");
  });

  // -------------------------------------------------------------------------
  // 5. Cross-directory moves, folder renames, and offline move vs. remote edit
  // -------------------------------------------------------------------------
  await t.test("cross-directory moves, folder renames, and offline move vs remote edit", async () => {
    const moveBin = crypto.randomBytes(64 * 1024);
    hostA.writeFile("moves/src/note.md", "cross-dir inline note\n");
    hostA.writeFile("moves/src/blob.bin", moveBin);
    hostA.writeFile("moves/folder-a/one.md", "folder file one\n");
    hostA.writeFile("moves/folder-a/sub/two.md", "folder file two\n");
    hostA.writeFile("moves/offline.md", "offline v1\n");

    await waitUntil(
      () =>
        hostB.exists("moves/src/note.md") &&
        hostB.exists("moves/src/blob.bin") &&
        hostB.readBytes("moves/src/blob.bin").equals(moveBin) &&
        hostB.exists("moves/folder-a/one.md") &&
        hostB.exists("moves/folder-a/sub/two.md") &&
        hostB.exists("moves/offline.md"),
      12_000,
      "initial move test files synced to host-b",
      diag,
    );

    // 1. Live cross-directory move of inline + R2 binary on host-a.
    fs.mkdirSync(hostA.filePath("moves/dst"), { recursive: true });
    fs.renameSync(hostA.filePath("moves/src/note.md"), hostA.filePath("moves/dst/note.md"));
    fs.renameSync(hostA.filePath("moves/src/blob.bin"), hostA.filePath("moves/dst/blob.bin"));

    await waitUntil(
      () =>
        !hostB.exists("moves/src/note.md") &&
        !hostB.exists("moves/src/blob.bin") &&
        hostB.exists("moves/dst/note.md") &&
        hostB.readText("moves/dst/note.md") === "cross-dir inline note\n" &&
        hostB.exists("moves/dst/blob.bin") &&
        hostB.readBytes("moves/dst/blob.bin").equals(moveBin),
      12_000,
      "cross-dir inline and R2 moves converged on host-b",
      diag,
    );

    // Verify server recorded the destination as R2 storage (0-byte metadata move).
    const movedBlobMeta = await (
      await fetch(`${baseUrl}/v1/file?path=${encodeURIComponent("moves/dst/blob.bin")}`, {
        headers: { Authorization: `Bearer ${RO_TOKEN}` },
      })
    ).json();
    assert.equal(movedBlobMeta.storage, "r2");

    // 2. Live folder rename on host-a.
    fs.renameSync(hostA.filePath("moves/folder-a"), hostA.filePath("moves/folder-b"));
    await waitUntil(
      () =>
        !hostB.exists("moves/folder-a/one.md") &&
        !hostB.exists("moves/folder-a/sub/two.md") &&
        hostB.exists("moves/folder-b/one.md") &&
        hostB.readText("moves/folder-b/one.md") === "folder file one\n" &&
        hostB.exists("moves/folder-b/sub/two.md") &&
        hostB.readText("moves/folder-b/sub/two.md") === "folder file two\n",
      12_000,
      "folder rename converged on host-b",
      diag,
    );

    // 3. Offline partition: host-b moves moves/offline.md -> moves/archived/offline.md
    //    while host-a edits moves/offline.md. Both must survive after reconnect.
    proxyB.disconnect();
    await waitUntil(
      () => hostB.readStatus()?.state === "reconnecting",
      8_000,
      "host-b enters reconnecting before offline move",
      diag,
    );

    hostA.writeFile("moves/offline.md", "offline remote edit v2\n");
    await waitUntil(
      async () => {
        const r = await fetch(`${baseUrl}/v1/file?path=${encodeURIComponent("moves/offline.md")}`, {
          headers: { Authorization: `Bearer ${RO_TOKEN}` },
        });
        if (!r.ok) return false;
        const f = await r.json();
        return f.content === "offline remote edit v2\n";
      },
      8_000,
      "host-a edit to moves/offline.md committed while host-b is offline",
      diag,
    );

    fs.mkdirSync(hostB.filePath("moves/archived"), { recursive: true });
    fs.renameSync(hostB.filePath("moves/offline.md"), hostB.filePath("moves/archived/offline.md"));

    proxyB.reconnect();
    await waitUntil(
      () =>
        hostB.readStatus()?.state === "connected" &&
        hostB.exists("moves/offline.md") &&
        hostB.readText("moves/offline.md") === "offline remote edit v2\n" &&
        hostB.exists("moves/archived/offline.md") &&
        hostB.readText("moves/archived/offline.md") === "offline v1\n" &&
        hostA.exists("moves/offline.md") &&
        hostA.readText("moves/offline.md") === "offline remote edit v2\n" &&
        hostA.exists("moves/archived/offline.md") &&
        hostA.readText("moves/archived/offline.md") === "offline v1\n",
      15_000,
      "offline move vs remote edit preserved both files on host-a and host-b",
      diag,
    );
  });

  // -------------------------------------------------------------------------
  // 6. Automatic clean 3-way line merge for non-overlapping edits
  // -------------------------------------------------------------------------
  await t.test("clean 3-way merge for non-overlapping edits across partitioned hosts", async () => {
    const baseContent = [
      "# Shared Notes",
      "",
      "## Section A",
      "alpha: v1",
      "",
      "## Shared Context",
      "unchanged middle line",
      "",
      "## Section B",
      "beta: v1",
      "",
    ].join("\n");
    const hostAEdit = baseContent.replace("alpha: v1", "alpha: edited-by-host-a");
    const hostBEdit = baseContent.replace("beta: v1", "beta: edited-by-host-b");
    const expectedMerged = baseContent
      .replace("alpha: v1", "alpha: edited-by-host-a")
      .replace("beta: v1", "beta: edited-by-host-b");

    hostA.writeFile("merge/doc.md", baseContent);
    await waitUntil(
      () =>
        hostB.exists("merge/doc.md") &&
        hostB.readText("merge/doc.md") === baseContent &&
        hostC.exists("merge/doc.md") &&
        hostRO.exists("merge/doc.md"),
      10_000,
      "initial merge/doc.md synced to all hosts",
      diag,
    );

    // Partition host-b while keeping its daemon alive.
    proxyB.disconnect();
    await waitUntil(
      () => hostB.readStatus()?.state === "reconnecting",
      8_000,
      "host-b detects disconnect for merge test",
      diag,
    );

    // Non-overlapping edits on host-a (Section A) and host-b (Section B).
    hostA.writeFile("merge/doc.md", hostAEdit);
    await waitUntil(
      async () => {
        const r = await fetch(`${baseUrl}/v1/file?path=merge/doc.md`, {
          headers: { Authorization: `Bearer ${RO_TOKEN}` },
        });
        if (!r.ok) return false;
        const f = await r.json();
        return f.content === hostAEdit;
      },
      8_000,
      "host-a Section A edit committed while host-b is partitioned",
      diag,
    );

    const logLenBefore = hostB.logs.length;
    hostB.writeFile("merge/doc.md", hostBEdit);
    await waitUntil(
      () => hostB.logs.slice(logLenBefore).includes("push failed"),
      8_000,
      "host-b local push fails while partitioned",
      diag,
    );

    // Heal partition and verify clean 3-way merge convergence across all 4 hosts.
    proxyB.reconnect();
    await waitUntil(
      () =>
        hostB.readStatus()?.state === "connected" &&
        hostA.readText("merge/doc.md") === expectedMerged &&
        hostB.readText("merge/doc.md") === expectedMerged &&
        hostC.readText("merge/doc.md") === expectedMerged &&
        hostRO.readText("merge/doc.md") === expectedMerged,
      20_000,
      "all 4 hosts converge to cleanly 3-way merged merge/doc.md",
      diag,
    );

    for (const h of [hostA, hostB, hostC, hostRO]) {
      const files = fs.readdirSync(path.join(h.dir, "merge"));
      const conflictFiles = files.filter((f) => f.includes(".conflict-"));
      assert.deepEqual(conflictFiles, [], `${h.name} must not create .conflict-* files on clean 3-way merge`);
      assert.equal(h.readText("merge/doc.md").includes("<<<<<<<"), false, "never write git conflict markers");
    }

    // Verify no echo loops after merge convergence.
    const hm1 = await (
      await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${RO_TOKEN}` } })
    ).json();
    await new Promise((r) => setTimeout(r, 1_500));
    const hm2 = await (
      await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${RO_TOKEN}` } })
    ).json();
    assert.equal(hm2.latest_seq, hm1.latest_seq, "no echo loops after 3-way merge across 4 daemons");
  });
});

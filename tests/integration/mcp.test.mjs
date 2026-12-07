import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RW_TOKEN = "mcp-integration-rw-token-0123456789";
const RO_TOKEN = "mcp-integration-ro-token-0123456789";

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

async function mcpPost(baseUrl, token, body) {
  const resp = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await resp.text();
  return {
    status: resp.status,
    headers: resp.headers,
    json: text ? JSON.parse(text) : null,
  };
}

test("Streamable HTTP /mcp endpoint E2E (auth, scopes, CRUD, search, history, restore, R2 spill)", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-drive-mcp-"));
  const persistDir = path.join(tmpRoot, "wrangler-state");
  const r2ConfigPath = path.join(tmpRoot, "wrangler.r2.toml");
  const baseToml = fs.readFileSync(path.join(ROOT, "wrangler.toml"), "utf8");
  const r2Toml =
    baseToml
      .replace('main = "worker/src/index.ts"', `main = "${path.join(ROOT, "worker", "src", "index.ts")}"`)
      .replace('directory = "./dist/bin"', `directory = "${path.join(ROOT, "dist", "bin")}"`) +
    `\n[[r2_buckets]]\nbinding = "DRIVE_BUCKET"\nbucket_name = "clanker-drive-mcp-blobs-test"\n`;
  fs.writeFileSync(r2ConfigPath, r2Toml, "utf8");

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tokensJson = JSON.stringify({
    [RW_TOKEN]: { label: "mcp-rw", scope: "rw" },
    [RO_TOKEN]: { label: "mcp-ro", scope: "ro" },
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
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );

  let logs = "";
  wrangler.stdout.on("data", (d) => (logs += d.toString()));
  wrangler.stderr.on("data", (d) => (logs += d.toString()));

  t.after(async () => {
    wrangler.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  try {
    await waitForServer(baseUrl);

    // 1. Auth & HTTP method checks
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(unauth.status, 401);

    const getResp = await fetch(`${baseUrl}/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${RW_TOKEN}` },
    });
    assert.equal(getResp.status, 405);
    assert.equal(getResp.headers.get("allow"), "POST");

    const parseErr = await mcpPost(baseUrl, RW_TOKEN, "{not json");
    assert.equal(parseErr.status, 400);
    assert.equal(parseErr.json.error.code, -32700);

    // Cross-origin request rejected; unsupported MCP-Protocol-Version rejected
    const badOrigin = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RW_TOKEN}`,
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(badOrigin.status, 403);

    const badProto = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RW_TOKEN}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "1999-01-01",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(badProto.status, 400);
    assert.equal((await badProto.json()).error.code, -32600);

    // Oversized body (> 3 MiB) returns 413
    const tooLarge = await mcpPost(baseUrl, RW_TOKEN, "x".repeat(3 * 1024 * 1024 + 64));
    assert.equal(tooLarge.status, 413);

    // 2. Initialize + notifications/initialized + ping
    const init = await mcpPost(baseUrl, RW_TOKEN, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.protocolVersion, "2025-06-18");
    assert.equal(init.json.result.serverInfo.name, "clanker-drive");

    const notif = await mcpPost(baseUrl, RW_TOKEN, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal(notif.status, 202);
    assert.equal(notif.json, null);

    // 3. Scope filtering: ro sees 5 read tools and cannot call drive_write
    const roList = await mcpPost(baseUrl, RO_TOKEN, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(roList.json.result.tools.length, 5);
    const rwList = await mcpPost(baseUrl, RW_TOKEN, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    assert.equal(rwList.json.result.tools.length, 10);

    const roWrite = await mcpPost(baseUrl, RO_TOKEN, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "drive_write", arguments: { path: "notes/blocked.md", content: "nope" } },
    });
    assert.equal(roWrite.json.result.isError, true);
    assert.match(roWrite.json.result.content[0].text, /forbidden/i);

    // 4. Write, list, read, search, patch (including conflict check)
    const write1 = await mcpPost(baseUrl, RW_TOKEN, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "drive_write",
        arguments: { path: "notes/mcp-test.md", content: "# MCP Note\nInitial keyword: starlight\n" },
      },
    });
    assert.equal(write1.json.result.isError, undefined);
    const written = JSON.parse(write1.json.result.content[0].text);
    assert.equal(written.path, "notes/mcp-test.md");
    assert.equal(written.seq, 1);

    const listed = await mcpPost(baseUrl, RO_TOKEN, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "drive_list", arguments: { prefix: "notes/" } },
    });
    const listData = JSON.parse(listed.json.result.content[0].text);
    assert.equal(listData.count, 1);
    assert.equal(listData.files[0].path, "notes/mcp-test.md");

    const searched = await mcpPost(baseUrl, RO_TOKEN, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "drive_search", arguments: { query: "starlight" } },
    });
    const searchData = JSON.parse(searched.json.result.content[0].text);
    assert.equal(searchData.hits.length, 1);
    assert.equal(searchData.hits[0].path, "notes/mcp-test.md");

    const patched = await mcpPost(baseUrl, RW_TOKEN, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "drive_patch",
        arguments: { path: "notes/mcp-test.md", old_str: "starlight", new_str: "moonlight", base_seq: 1 },
      },
    });
    assert.equal(patched.json.result.isError, undefined);
    const patchedMeta = JSON.parse(patched.json.result.content[0].text);
    assert.equal(patchedMeta.seq, 2);

    const stalePatch = await mcpPost(baseUrl, RW_TOKEN, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "drive_patch",
        arguments: { path: "notes/mcp-test.md", old_str: "moonlight", new_str: "sunlight", base_seq: 1 },
      },
    });
    assert.equal(stalePatch.json.result.isError, true);
    assert.match(stalePatch.json.result.content[0].text, /conflict/i);

    const readAfterPatch = await mcpPost(baseUrl, RO_TOKEN, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "drive_read", arguments: { path: "notes/mcp-test.md" } },
    });
    assert.match(readAfterPatch.json.result.content[0].text, /Seq: 2/);
    assert.match(readAfterPatch.json.result.content[0].text, /moonlight/);

    // 5. Move, history, delete, restore, health
    const moved = await mcpPost(baseUrl, RW_TOKEN, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "drive_move", arguments: { from: "notes/mcp-test.md", to: "notes/mcp-renamed.md" } },
    });
    assert.equal(moved.json.result.isError, undefined);
    assert.equal(JSON.parse(moved.json.result.content[0].text).to, "notes/mcp-renamed.md");

    const del = await mcpPost(baseUrl, RW_TOKEN, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "drive_delete", arguments: { path: "notes/mcp-renamed.md" } },
    });
    assert.equal(JSON.parse(del.json.result.content[0].text).deleted, true);

    const hist = await mcpPost(baseUrl, RO_TOKEN, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "drive_history", arguments: { path: "notes/mcp-renamed.md" } },
    });
    const histData = JSON.parse(hist.json.result.content[0].text);
    const nonDeletedVer = histData.versions.find((v) => !v.deleted);
    assert.ok(nonDeletedVer);

    const histSnap = await mcpPost(baseUrl, RO_TOKEN, {
      jsonrpc: "2.0",
      id: 130,
      method: "tools/call",
      params: { name: "drive_history", arguments: { path: "notes/mcp-renamed.md", seq: nonDeletedVer.seq } },
    });
    assert.equal(histSnap.json.result.isError, undefined);
    assert.match(histSnap.json.result.content[0].text, /moonlight/);

    const restored = await mcpPost(baseUrl, RW_TOKEN, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "drive_restore", arguments: { path: "notes/mcp-renamed.md", seq: nonDeletedVer.seq } },
    });
    assert.equal(restored.json.result.isError, undefined);

    const health = await mcpPost(baseUrl, RO_TOKEN, {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "drive_health", arguments: {} },
    });
    assert.ok(JSON.parse(health.json.result.content[0].text).live_files >= 1);

    // 6. Large UTF-8 text (> 256 KiB) spills to R2 on drive_write and reads back cleanly via drive_read
    const largeText = "line-of-text-for-r2-spill\n".repeat(12_000); // ~312 KiB
    const bigWrite = await mcpPost(baseUrl, RW_TOKEN, {
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: { name: "drive_write", arguments: { path: "notes/big-r2.md", content: largeText } },
    });
    assert.equal(bigWrite.json.result.isError, undefined);
    const bigMeta = JSON.parse(bigWrite.json.result.content[0].text);
    assert.equal(bigMeta.storage, "r2");

    const bigRead = await mcpPost(baseUrl, RO_TOKEN, {
      jsonrpc: "2.0",
      id: 17,
      method: "tools/call",
      params: { name: "drive_read", arguments: { path: "notes/big-r2.md" } },
    });
    assert.equal(bigRead.json.result.isError, undefined);
    assert.ok(bigRead.json.result.content[0].text.endsWith(largeText));
  } catch (err) {
    console.error("wrangler logs:\n" + logs);
    throw err;
  }
});

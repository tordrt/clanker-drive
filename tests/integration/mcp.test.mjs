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

    // 3. Scope filtering: ro sees the 2 read tools and cannot call drive_write
    const roList = await mcpPost(baseUrl, RO_TOKEN, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(
      roList.json.result.tools.map((t) => t.name),
      ["drive_sh", "drive_read"],
    );
    const rwList = await mcpPost(baseUrl, RW_TOKEN, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    assert.equal(rwList.json.result.tools.length, 7);

    const roWrite = await mcpPost(baseUrl, RO_TOKEN, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "drive_write", arguments: { path: "notes/blocked.md", content: "nope" } },
    });
    assert.equal(roWrite.json.result.isError, true);
    assert.match(roWrite.json.result.content[0].text, /forbidden/i);

    let nextId = 100;
    const call = async (token, name, args) => {
      const res = await mcpPost(baseUrl, token, {
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      });
      assert.equal(res.status, 200);
      return res.json.result;
    };
    const sh = async (command, token = RO_TOKEN) => {
      const r = await call(token, "drive_sh", { command });
      assert.equal(r.isError, undefined, r.content[0].text);
      return r.content[0].text;
    };

    // 4. Write, explore with drive_sh, edit (multi-edit, conflict, all-or-nothing), read
    const write1 = await call(RW_TOKEN, "drive_write", {
      path: "notes/mcp-test.md",
      content: "# MCP Note\nInitial keyword: starlight\nstatus: draft\n",
    });
    assert.equal(write1.isError, undefined);
    const written = JSON.parse(write1.content[0].text);
    assert.equal(written.path, "notes/mcp-test.md");
    assert.equal(written.seq, 1);
    await call(RW_TOKEN, "drive_write", { path: "projects/alpha/plan.md", content: "- [ ] ship drive_sh\n- [x] design\n" });

    assert.equal(await sh("ls"), "notes/\nprojects/");
    assert.equal(await sh("ls notes"), "mcp-test.md");
    assert.equal(await sh("grep -rn starlight"), "notes/mcp-test.md:2:Initial keyword: starlight");
    assert.equal(await sh("grep -rl '\\[ \\]' . | xargs wc -l"), "2 ./projects/alpha/plan.md");
    assert.equal(await sh("find . -name '*.md' | sort"), "./notes/mcp-test.md\n./projects/alpha/plan.md");
    assert.match(await sh("search starlight"), /^notes\/mcp-test\.md \(seq 1\): .*starlight/);
    assert.match(await sh("stat notes/mcp-test.md"), /\nseq: 1\n/);
    assert.match(await sh("tree"), /\n\n3 directories, 2 files$/);
    assert.match(await sh("rm notes/mcp-test.md"), /read-only[\s\S]*\[exit code 126\]/);
    assert.match(await sh("echo x > notes/new.md"), /read-only/);

    const edited = await call(RW_TOKEN, "drive_edit", {
      path: "notes/mcp-test.md",
      base_seq: 1,
      edits: [
        { old_str: "starlight", new_str: "moonlight" },
        { old_str: "status: draft", new_str: "status: final" },
      ],
    });
    assert.equal(edited.isError, undefined, edited.content[0].text);
    assert.equal(JSON.parse(edited.content[0].text).seq, 3); // seq is drive-global; plan.md took 2

    const staleEdit = await call(RW_TOKEN, "drive_edit", {
      path: "notes/mcp-test.md",
      base_seq: 1,
      edits: [{ old_str: "moonlight", new_str: "sunlight" }],
    });
    assert.equal(staleEdit.isError, true);
    assert.match(staleEdit.content[0].text, /conflict/i);

    const partialEdit = await call(RW_TOKEN, "drive_edit", {
      path: "notes/mcp-test.md",
      edits: [
        { old_str: "moonlight", new_str: "sunlight" },
        { old_str: "not in the file", new_str: "x" },
      ],
    });
    assert.equal(partialEdit.isError, true);
    assert.match(partialEdit.content[0].text, /no_match.*edit 2 of 2; no edits were applied/);

    // replace_all edits that would grow the file past the size limit are refused before the text is built.
    const doubling = Array.from({ length: 40 }, () => ({ old_str: "o", new_str: "oo", replace_all: true }));
    const blowup = await call(RW_TOKEN, "drive_edit", { path: "notes/mcp-test.md", edits: doubling });
    assert.equal(blowup.isError, true);
    assert.match(blowup.content[0].text, /file_too_large.*would make the file exceed .* no edits were applied/);

    const readAfterEdit = await call(RO_TOKEN, "drive_read", { path: "notes/mcp-test.md" });
    assert.match(readAfterEdit.content[0].text, /Seq: 3 /);
    assert.match(readAfterEdit.content[0].text, /Lines: 1-3 of 3\n\n {5}1\t# MCP Note\n {5}2\tInitial keyword: moonlight\n {5}3\tstatus: final$/);
    const window = await call(RO_TOKEN, "drive_read", { path: "notes/mcp-test.md", offset: 2, limit: 1 });
    assert.match(window.content[0].text, /Lines: 2-2 of 3\n\n {5}2\tInitial keyword: moonlight\n\n\[1 more line; continue with offset=3\]$/);

    // REST PATCH accepts the same multi-edit form (used by the CLI)
    const restPatch = await fetch(`${baseUrl}/v1/file`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${RW_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "projects/alpha/plan.md",
        edits: [{ old_str: "- [ ]", new_str: "- [x]", replace_all: true }],
      }),
    });
    assert.equal(restPatch.status, 200);
    assert.equal(await sh("grep -c '\\[x\\]' projects/alpha/plan.md"), "2");

    // 5. Move, delete, history, read an old version, restore, df
    const moved = await call(RW_TOKEN, "drive_move", { from: "notes/mcp-test.md", to: "notes/mcp-renamed.md" });
    assert.equal(moved.isError, undefined);
    assert.equal(JSON.parse(moved.content[0].text).to, "notes/mcp-renamed.md");

    const del = await call(RW_TOKEN, "drive_delete", { path: "notes/mcp-renamed.md" });
    assert.equal(JSON.parse(del.content[0].text).deleted, true);
    assert.match(await sh("ls notes"), /cannot access 'notes'/); // folders are implicit: gone with their last file

    const hist = await sh("history notes/mcp-renamed.md");
    const histLines = hist.split("\n").slice(1);
    assert.match(histLines[0], /deleted/);
    const liveLine = histLines.find((l) => !/deleted/.test(l));
    assert.ok(liveLine, hist);
    const oldSeq = parseInt(liveLine.trim().split(/\s+/)[0], 10);

    const oldVersion = await call(RO_TOKEN, "drive_read", { path: "notes/mcp-renamed.md", version: oldSeq });
    assert.equal(oldVersion.isError, undefined, oldVersion.content[0].text);
    assert.match(oldVersion.content[0].text, /moonlight/);

    const restored = await call(RW_TOKEN, "drive_restore", { path: "notes/mcp-renamed.md", seq: oldSeq });
    assert.equal(restored.isError, undefined);
    assert.equal(await sh("ls notes"), "mcp-renamed.md");
    assert.match(await sh("df"), /live_files: 2\n/);

    // 6. Large UTF-8 text (> 256 KiB) spills to R2 on drive_write; drive_read and drive_sh read it back from R2
    const largeText = "line-of-text-for-r2-spill\n".repeat(12_000); // ~312 KiB
    const bigWrite = await call(RW_TOKEN, "drive_write", { path: "notes/big-r2.md", content: largeText });
    assert.equal(bigWrite.isError, undefined);
    const bigMeta = JSON.parse(bigWrite.content[0].text);
    assert.equal(bigMeta.storage, "r2");

    const bigRead = await call(RO_TOKEN, "drive_read", { path: "notes/big-r2.md", offset: 11_999 });
    assert.equal(bigRead.isError, undefined);
    assert.match(bigRead.content[0].text, /Lines: 11999-12000 of 12000\n\n 11999\tline-of-text-for-r2-spill\n 12000\tline-of-text-for-r2-spill$/);
    assert.equal(await sh("grep -c spill notes/big-r2.md"), "12000");
    assert.equal(await sh("wc -l notes/big-r2.md"), "12000 notes/big-r2.md");
  } catch (err) {
    console.error("wrangler logs:\n" + logs);
    throw err;
  }
});

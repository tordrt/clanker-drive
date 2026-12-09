import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PROTOCOL_VERSION,
  MAX_BATCH_SIZE,
  handleMcpMessage,
  handleMcpPayload,
  isTextLikeContentType,
  listToolsForScope,
} from "../../worker/src/mcp.ts";

const RW_PRINCIPAL = { label: "agent-rw", scope: "rw", tokenHash: "a".repeat(64) };
const RO_PRINCIPAL = { label: "agent-ro", scope: "ro", tokenHash: "b".repeat(64) };

function makeMockBackend(overrides = {}) {
  const sampleFile = {
    path: "notes/hello.md",
    content: "# Hello\nWorld",
    hash: "0".repeat(64),
    size: 13,
    seq: 4,
    deleted: false,
    storage: "inline",
    content_type: "text/markdown; charset=utf-8",
    updated_at: "2026-01-01T00:00:00.000Z",
    updated_by: "agent-rw",
  };
  return {
    shell: async ({ command }) => ({
      ok: true,
      data: { stdout: `ran: ${command}\n`, stderr: "", exit_code: 0, truncated: false },
    }),
    getFile: async () => ({ ok: true, data: sampleFile }),
    readR2Text: async () => "spilled text content",
    history: async ({ path, seq }) =>
      seq
        ? { ok: true, data: { path, version: { ...sampleFile, seq } } }
        : { ok: true, data: { path, versions: [{ seq: 4, hash: sampleFile.hash, size: 13, deleted: false }] } },
    putFile: async ({ path, content }) => ({
      ok: true,
      data: { ...sampleFile, path, content, seq: 5, size: content.length },
    }),
    patchFile: async ({ path }) => ({ ok: true, data: { ...sampleFile, path, seq: 6 } }),
    deleteFile: async ({ path }) => ({ ok: true, data: { path, seq: 7, deleted: true } }),
    moveFile: async ({ from, to }) => ({
      ok: true,
      data: { from, to, file: { ...sampleFile, path: to, seq: 8 } },
    }),
    restoreFile: async ({ path }) => ({ ok: true, data: { ...sampleFile, path, seq: 9 } }),
    ...overrides,
  };
}

test("initialize negotiates supported protocolVersion and falls back to latest", async () => {
  const backend = makeMockBackend();
  const r1 = await handleMcpMessage(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
    { principal: RW_PRINCIPAL, backend, serverVersion: 42 },
  );
  assert.equal(r1.result.protocolVersion, "2025-03-26");
  assert.equal(r1.result.serverInfo.name, "clanker-drive");
  assert.equal(r1.result.serverInfo.version, "42");
  assert.deepEqual(r1.result.capabilities, { tools: { listChanged: false } });

  const r2 = await handleMcpMessage(
    { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } },
    { principal: RW_PRINCIPAL, backend, serverVersion: 42 },
  );
  assert.equal(r2.result.protocolVersion, DEFAULT_PROTOCOL_VERSION);
});

test("notifications return 202 with null body; ping returns empty object", async () => {
  const backend = makeMockBackend();
  const notif = await handleMcpPayload(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { principal: RO_PRINCIPAL, backend, serverVersion: 1 },
  );
  assert.equal(notif.status, 202);
  assert.equal(notif.body, null);

  const ping = await handleMcpPayload(
    { jsonrpc: "2.0", id: "p1", method: "ping" },
    { principal: RO_PRINCIPAL, backend, serverVersion: 1 },
  );
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.body, { jsonrpc: "2.0", id: "p1", result: {} });
});

test("tools/list filters by token scope and write calls are rejected for ro tokens", async () => {
  const roTools = listToolsForScope("ro");
  const rwTools = listToolsForScope("rw");
  assert.deepEqual(
    roTools.map((t) => t.name),
    ["drive_sh", "drive_read"],
  );
  assert.deepEqual(
    rwTools.map((t) => t.name),
    ["drive_sh", "drive_read", "drive_write", "drive_edit", "drive_move", "drive_delete", "drive_restore"],
  );
  assert.ok(roTools.every((t) => t.annotations?.readOnlyHint === true));

  const backend = makeMockBackend();
  const listRes = await handleMcpMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { principal: RO_PRINCIPAL, backend, serverVersion: 1 },
  );
  assert.equal(listRes.result.tools.length, 2);

  const writeAttempt = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "drive_write", arguments: { path: "a.md", content: "hi" } },
    },
    { principal: RO_PRINCIPAL, backend, serverVersion: 1 },
  );
  assert.equal(writeAttempt.result.isError, true);
  assert.match(writeAttempt.result.content[0].text, /forbidden/i);
});

test("drive_read formats inline text, R2 text, and R2 binary files appropriately", async () => {
  const backend = makeMockBackend();
  const inlineRes = await handleMcpMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "drive_read", arguments: { path: "notes/hello.md" } } },
    { principal: RO_PRINCIPAL, backend, serverVersion: 1 },
  );
  assert.equal(inlineRes.result.isError, undefined);
  assert.match(inlineRes.result.content[0].text, /^Path: notes\/hello\.md\nSeq: 4/);
  assert.match(inlineRes.result.content[0].text, /Lines: 1-2 of 2\n\n {5}1\t# Hello\n {5}2\tWorld$/);

  const r2TextBackend = makeMockBackend({
    getFile: async () => ({
      ok: true,
      data: {
        path: "big.md",
        content: "",
        hash: "1".repeat(64),
        size: 300_000,
        seq: 10,
        deleted: false,
        storage: "r2",
        blob_key: "blobs/" + "1".repeat(64),
        content_type: "text/markdown; charset=utf-8",
        updated_at: "2026-01-01T00:00:00.000Z",
        updated_by: "agent-rw",
      },
    }),
  });
  const r2TextRes = await handleMcpMessage(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "drive_read", arguments: { path: "big.md" } } },
    { principal: RO_PRINCIPAL, backend: r2TextBackend, serverVersion: 1 },
  );
  assert.match(r2TextRes.result.content[0].text, /1\tspilled text content$/);

  const r2BinBackend = makeMockBackend({
    getFile: async () => ({
      ok: true,
      data: {
        path: "img.png",
        content: "",
        hash: "2".repeat(64),
        size: 4096,
        seq: 11,
        deleted: false,
        storage: "r2",
        blob_key: "blobs/" + "2".repeat(64),
        content_type: "image/png",
        updated_at: "2026-01-01T00:00:00.000Z",
        updated_by: "agent-rw",
      },
    }),
  });
  const r2BinRes = await handleMcpMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "drive_read", arguments: { path: "img.png" } } },
    { principal: RO_PRINCIPAL, backend: r2BinBackend, serverVersion: 1 },
  );
  assert.match(r2BinRes.result.content[0].text, /Binary or large R2-backed file/);
});

test("JSON-RPC error handling for unknown methods, unknown tools, invalid args, and batches", async () => {
  const backend = makeMockBackend();
  const opts = { principal: RW_PRINCIPAL, backend, serverVersion: 1 };

  const badMethod = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "nope/foo" }, opts);
  assert.equal(badMethod.error.code, -32601);

  const badTool = await handleMcpMessage(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nonexistent" } },
    opts,
  );
  assert.equal(badTool.error.code, -32602);

  const badArgs = await handleMcpMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "drive_write", arguments: { path: "a.md" } } },
    opts,
  );
  assert.equal(badArgs.result.isError, true);
  assert.match(badArgs.result.content[0].text, /invalid_arguments/);

  const batch = await handleMcpPayload(
    [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 10, method: "ping" },
    ],
    opts,
  );
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body, [{ jsonrpc: "2.0", id: 10, result: {} }]);

  const emptyBatch = await handleMcpPayload([], opts);
  assert.equal(emptyBatch.status, 400);
  assert.equal(emptyBatch.body.error.code, -32600);

  // Batch size cap
  const bigBatch = Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, i) => ({
    jsonrpc: "2.0",
    id: i,
    method: "ping",
  }));
  const overBatch = await handleMcpPayload(bigBatch, opts);
  assert.equal(overBatch.status, 400);
  assert.equal(overBatch.body.error.code, -32600);

  // All-notification batch returns 202 with null body
  const notifBatch = await handleMcpPayload(
    [{ jsonrpc: "2.0", method: "notifications/initialized" }],
    opts,
  );
  assert.equal(notifBatch.status, 202);
  assert.equal(notifBatch.body, null);

  // Malformed objects without id return 400 -32600 (not 202)
  for (const bad of [{}, { foo: "bar" }, { jsonrpc: "1.0", method: "ping" }, { jsonrpc: "2.0", method: "" }, null, 123, { jsonrpc: "2.0", id: true, method: "ping" }]) {
    const res = await handleMcpPayload(bad, opts);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
    assert.equal(res.body.error.code, -32600);
  }

  // tools/call missing name or non-object arguments
  const noName = await handleMcpMessage({ jsonrpc: "2.0", id: 20, method: "tools/call", params: {} }, opts);
  assert.equal(noName.error.code, -32602);
  const badArgsObj = await handleMcpMessage(
    { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "drive_sh", arguments: "nope" } },
    opts,
  );
  assert.equal(badArgsObj.error.code, -32602);
});

test("drive_read range/version args, tombstones, drive_restore seq, and backend exceptions", async () => {
  const backend = makeMockBackend({
    history: async ({ path, seq }) =>
      seq === 3
        ? {
            ok: true,
            data: {
              path,
              version: {
                path,
                content: "",
                hash: "0".repeat(64),
                size: 0,
                seq: 3,
                deleted: true,
                storage: "inline",
                content_type: "text/markdown; charset=utf-8",
                updated_at: "2026-01-01T00:00:00.000Z",
                updated_by: "agent-rw",
              },
            },
          }
        : {
            ok: true,
            data: {
              path,
              version: {
                path,
                content: "historical text",
                hash: "0".repeat(64),
                size: 15,
                seq: seq ?? 2,
                deleted: false,
                storage: "inline",
                content_type: "text/markdown; charset=utf-8",
                updated_at: "2026-01-01T00:00:00.000Z",
                updated_by: "agent-rw",
              },
            },
          },
    putFile: async () => {
      throw new Error("simulated internal secret crash");
    },
  });
  const opts = { principal: RW_PRINCIPAL, backend, serverVersion: 1 };

  for (const bad of [{ offset: 0 }, { limit: 0 }, { limit: -1 }, { version: 0 }, { offset: "2" }]) {
    const r = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "drive_read", arguments: { path: "notes/hello.md", ...bad } } },
      opts,
    );
    assert.equal(r.result.isError, true, JSON.stringify(bad));
    assert.match(r.result.content[0].text, /invalid_arguments/);
  }

  const snap = await handleMcpMessage(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "drive_read", arguments: { path: "notes/hello.md", version: 2 } } },
    opts,
  );
  assert.match(snap.result.content[0].text, /Seq: 2 /);
  assert.match(snap.result.content[0].text, /1\thistorical text$/);

  const tomb = await handleMcpMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "drive_read", arguments: { path: "notes/hello.md", version: 3 } } },
    opts,
  );
  assert.match(tomb.result.content[0].text, /Deleted tombstone/);

  const badRestore = await handleMcpMessage(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "drive_restore", arguments: { path: "notes/hello.md", seq: 0 } } },
    opts,
  );
  assert.equal(badRestore.result.isError, true);

  // Unhandled backend throw -> sanitized JSON-RPC -32603 without leaking error message
  const crash = await handleMcpMessage(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "drive_write", arguments: { path: "a.md", content: "x" } } },
    opts,
  );
  assert.equal(crash.error.code, -32603);
  assert.equal(crash.error.message, "Internal error");
  assert.doesNotMatch(JSON.stringify(crash), /simulated internal secret crash/);
});

test("isTextLikeContentType distinguishes text/structured formats from binaries", () => {
  assert.equal(isTextLikeContentType("text/markdown; charset=utf-8"), true);
  assert.equal(isTextLikeContentType("application/json"), true);
  assert.equal(isTextLikeContentType("application/ld+json"), true);
  assert.equal(isTextLikeContentType("image/png"), false);
  assert.equal(isTextLikeContentType("application/pdf"), false);
  assert.equal(isTextLikeContentType("application/octet-stream"), false);
});

test("drive_read windows long files with offset/limit and points at the next offset", async () => {
  const content = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const backend = makeMockBackend({
    getFile: async () => ({
      ok: true,
      data: {
        path: "long.md",
        content,
        hash: "0".repeat(64),
        size: content.length,
        seq: 7,
        deleted: false,
        storage: "inline",
        content_type: "text/markdown; charset=utf-8",
        updated_at: "2026-01-01T00:00:00.000Z",
        updated_by: "agent-rw",
      },
    }),
  });
  const call = async (args) =>
    (
      await handleMcpMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "drive_read", arguments: { path: "long.md", ...args } } },
        { principal: RO_PRINCIPAL, backend, serverVersion: 1 },
      )
    ).result.content[0].text;

  // Short lines: no line cap, the whole 2,500-line file fits in one call.
  const whole = await call({});
  assert.match(whole, /Lines: 1-2500 of 2500/);
  assert.doesNotMatch(whole, /continue with offset/);

  // An explicit limit above the old 2,000-line cap is honored.
  assert.match(await call({ limit: 2200 }), /Lines: 1-2200 of 2500\n[\s\S]*\[300 more lines; continue with offset=2201\]$/);

  const window = await call({ offset: 10, limit: 3 });
  assert.match(window, /Lines: 10-12 of 2500\n\n {4}10\tline 10\n {4}11\tline 11\n {4}12\tline 12\n/);

  const past = await call({ offset: 9999 });
  assert.match(past, /past the end; the file has 2500 lines/);
});

test("drive_read stops at the character budget, not a line count", async () => {
  const line = "x".repeat(992); // with the 7-character number prefix and newline, 1,000 characters per line
  const content = Array.from({ length: 300 }, () => line).join("\n") + "\n";
  const backend = makeMockBackend({
    getFile: async () => ({
      ok: true,
      data: {
        path: "wide.md",
        content,
        hash: "0".repeat(64),
        size: content.length,
        seq: 7,
        deleted: false,
        storage: "inline",
        content_type: "text/markdown; charset=utf-8",
        updated_at: "2026-01-01T00:00:00.000Z",
        updated_by: "agent-rw",
      },
    }),
  });
  const text = (
    await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "drive_read", arguments: { path: "wide.md" } } },
      { principal: RO_PRINCIPAL, backend, serverVersion: 1 },
    )
  ).result.content[0].text;
  assert.match(text, /Lines: 1-100 of 300/);
  assert.match(text, /\[200 more lines; continue with offset=101\]$/);
});

test("drive_sh forwards the command and formats stdout, stderr and exit code", async () => {
  let seen;
  const backend = makeMockBackend({
    shell: async ({ command }) => {
      seen = command;
      return { ok: true, data: { stdout: "", stderr: "grep: x: No such file or directory\n", exit_code: 2, truncated: false } };
    },
  });
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "drive_sh", arguments: { command: "grep foo x" } } },
    { principal: RO_PRINCIPAL, backend, serverVersion: 1 },
  );
  assert.equal(seen, "grep foo x");
  assert.equal(res.result.isError, undefined);
  assert.equal(res.result.content[0].text, "[stderr]\ngrep: x: No such file or directory\n[exit code 2]");

  for (const bad of [{}, { command: "" }, { command: "   " }, { command: 5 }]) {
    const r = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "drive_sh", arguments: bad } },
      { principal: RO_PRINCIPAL, backend, serverVersion: 1 },
    );
    assert.equal(r.result.isError, true, JSON.stringify(bad));
  }
});

test("drive_edit validates edits and passes them to the backend", async () => {
  let seen;
  const backend = makeMockBackend({
    patchFile: async (opts) => {
      seen = opts;
      return { ok: true, data: { path: opts.path, seq: 6, hash: "0".repeat(64), size: 1 } };
    },
  });
  const opts = { principal: RW_PRINCIPAL, backend, serverVersion: 1 };
  const ok = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "drive_edit",
        arguments: {
          path: "a.md",
          base_seq: 4,
          edits: [
            { old_str: "a", new_str: "b" },
            { old_str: "x", new_str: "", replace_all: true },
          ],
        },
      },
    },
    opts,
  );
  assert.equal(ok.result.isError, undefined);
  assert.deepEqual(seen.edits, [
    { oldStr: "a", newStr: "b" },
    { oldStr: "x", newStr: "", replaceAll: true },
  ]);
  assert.equal(seen.baseSeq, 4);
  assert.equal(seen.actor, "agent-rw");

  for (const edits of [undefined, [], "x", [{ old_str: "", new_str: "y" }], [{ old_str: "a" }], [{ old_str: "a", new_str: "b", replace_all: "yes" }]]) {
    const r = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "drive_edit", arguments: { path: "a.md", edits } } },
      opts,
    );
    assert.equal(r.result.isError, true, JSON.stringify(edits));
    assert.match(r.result.content[0].text, /invalid_arguments/);
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import {
  DriveError,
  MAX_PATH_PREFIXES,
  canonicalizePathPrefixes,
  isPathAllowedByPrefixes,
  nextPrefixBound,
  normalizeBlobPrefix,
} from "../../worker/src/paths.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class DurableObject {}" };
    }
    return nextResolve(specifier, context);
  },
});

const { createDriveHandler, runDriveMaintenance } = await import("../../worker/src/lib.ts");

test("normalizeBlobPrefix validates and normalizes prefixes strictly", () => {
  assert.equal(normalizeBlobPrefix(undefined), "blobs/");
  assert.equal(normalizeBlobPrefix(""), "blobs/");
  assert.equal(normalizeBlobPrefix(null, "drives/d1/blobs/"), "drives/d1/blobs/");
  assert.equal(normalizeBlobPrefix("drives/abc-123/blobs/"), "drives/abc-123/blobs/");

  assert.throws(() => normalizeBlobPrefix("/blobs/"), DriveError);
  assert.throws(() => normalizeBlobPrefix("blobs"), DriveError);
  assert.throws(() => normalizeBlobPrefix("drives//blobs/"), DriveError);
  assert.throws(() => normalizeBlobPrefix("drives/../blobs/"), DriveError);
  assert.throws(() => normalizeBlobPrefix("drives/./blobs/"), DriveError);
  assert.throws(() => normalizeBlobPrefix("drives/\x00/blobs/"), DriveError);
});

test("canonicalizePathPrefixes and isPathAllowedByPrefixes enforce directory boundaries", () => {
  assert.equal(canonicalizePathPrefixes(undefined), undefined);
  assert.equal(canonicalizePathPrefixes(null), undefined);
  assert.deepEqual(canonicalizePathPrefixes([]), []);
  assert.deepEqual(canonicalizePathPrefixes(["/Notes/", "notes", "Projects/App/"]), ["notes/", "projects/app/"]);

  assert.equal(isPathAllowedByPrefixes("anything/file.md", undefined), true);
  assert.equal(isPathAllowedByPrefixes("anything/file.md", []), false);
  assert.equal(isPathAllowedByPrefixes("notes/a.md", ["notes/"]), true);
  assert.equal(isPathAllowedByPrefixes("notes/sub/b.md", ["notes/"]), true);
  assert.equal(isPathAllowedByPrefixes("notes-secret/a.md", ["notes/"]), false);
  assert.equal(isPathAllowedByPrefixes("notes", ["notes/"]), false);

  assert.equal(nextPrefixBound("notes/"), "notes0");

  assert.throws(() => canonicalizePathPrefixes(["notes/../secret"]), DriveError);
  assert.throws(() => canonicalizePathPrefixes(["notes//sub"]), DriveError);
  assert.throws(() => canonicalizePathPrefixes(["notes/\n"]), DriveError);

  const tooMany = Array.from({ length: MAX_PATH_PREFIXES + 1 }, (_, i) => `dir${i}`);
  assert.throws(() => canonicalizePathPrefixes(tooMany), DriveError);
});

test("createDriveHandler enforces multi-tenant routing, fail-closed prefixes, blob access, and backup scope", async () => {
  const calls = [];
  const mutations = [];
  const fakeStub = {
    async health() {
      return { ok: true, data: { ok: true, live_files: 0, total_bytes: 0, latest_seq: 0 } };
    },
    async isBlobAccessible(blobKey, pathPrefixes) {
      calls.push({ fn: "isBlobAccessible", blobKey, pathPrefixes });
      return false;
    },
    async putFile(opts) {
      calls.push({ fn: "putFile", opts });
      return {
        ok: true,
        data: {
          path: opts.path,
          hash: "a".repeat(64),
          size: opts.content.length,
          seq: 1,
          deleted: false,
          storage: "inline",
          content_type: "text/markdown",
          updated_at: "2026-12-07T00:00:00Z",
          updated_by: opts.actor,
          unchanged: true,
        },
      };
    },
    async fetch(req) {
      calls.push({
        fn: "ws",
        authMode: req.headers.get("X-CD-Auth-Mode"),
        label: req.headers.get("X-CD-Label"),
      });
      return new Response("ws-ok", { status: 200 });
    },
  };

  let currentPrincipal = {
    tokenId: "tok-1",
    tokenHash: "b".repeat(64),
    label: "agent",
    scope: "rw",
    driveId: "drv_123",
  };

  const handler = createDriveHandler({
    async authenticate() {
      return currentPrincipal;
    },
    getDriveStub() {
      return fakeStub;
    },
    async onAfterMutation(_dctx, event) {
      mutations.push(event);
    },
    allowBackupEndpoint: true,
  });

  const env = {
    DRIVE_BUCKET: {
      async get() {
        throw new Error("DRIVE_BUCKET.get should not be called when isBlobAccessible returns false");
      },
    },
  };
  const ctx = {
    waitUntil(p) {
      void p;
    },
  };

  // 1. Malformed percent-encoding in /d/:driveId returns 400, not 500.
  const badDriveResp = await handler.fetch(new Request("https://api.example/d/%E0%A4%A/v1/health"), env, ctx);
  assert.equal(badDriveResp.status, 400);

  // 2. Wrong driveId in /d/:driveId returns 403 forbidden_drive.
  const wrongDriveResp = await handler.fetch(new Request("https://api.example/d/drv_other/v1/health"), env, ctx);
  assert.equal(wrongDriveResp.status, 403);

  // 3. Matching /d/:driveId succeeds.
  const okDriveResp = await handler.fetch(new Request("https://api.example/d/drv_123/v1/health"), env, ctx);
  assert.equal(okDriveResp.status, 200);

  // 4. Unscoped token on GET /v1/blob/:hash still calls isBlobAccessible with fail-closed per-drive prefix.
  const hash = "c".repeat(64);
  const blobResp = await handler.fetch(new Request(`https://api.example/d/drv_123/v1/blob/${hash}`), env, ctx);
  assert.equal(blobResp.status, 404);
  assert.deepEqual(calls.at(-1), {
    fn: "isBlobAccessible",
    blobKey: `drives/drv_123/blobs/${hash}`,
    pathPrefixes: undefined,
  });

  // 5. No-op PUT (unchanged: true) must not fire onAfterMutation.
  const putResp = await handler.fetch(
    new Request("https://api.example/d/drv_123/v1/file", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "notes/a.md", content: "hi" }),
    }),
    env,
    ctx,
  );
  assert.equal(putResp.status, 200);
  assert.equal(mutations.length, 0);

  // 6. Path-scoped token cannot call POST /v1/backup and gets 403 on inaccessible blob.
  currentPrincipal = { ...currentPrincipal, pathPrefixes: ["notes/"] };
  const backupResp = await handler.fetch(
    new Request("https://api.example/d/drv_123/v1/backup", { method: "POST" }),
    env,
    ctx,
  );
  assert.equal(backupResp.status, 403);

  const scopedBlobResp = await handler.fetch(new Request(`https://api.example/d/drv_123/v1/blob/${hash}`), env, ctx);
  assert.equal(scopedBlobResp.status, 403);

  // 7. Expired token returns 401 token_expired.
  currentPrincipal = { ...currentPrincipal, expiresAtMs: Date.now() - 1000 };
  const expResp = await handler.fetch(new Request("https://api.example/d/drv_123/v1/health"), env, ctx);
  assert.equal(expResp.status, 401);
});

test("createDriveHandler supports account-scoped /d/:driveId auth, actor, userId WS header, storageOffsetBytes, liveBytes, and health scope", async () => {
  const seenAuthPaths = [];
  const calls = [];
  const mutations = [];
  const pendingWaitUntil = [];

  const fakeStub = {
    async health() {
      return { ok: true, data: { live_files: 1, total_bytes: 512, latest_seq: 3 } };
    },
    async liveBytes() {
      return 1024;
    },
    async putFile(opts) {
      calls.push({ fn: "putFile", opts });
      return {
        ok: true,
        data: {
          path: opts.path,
          hash: "a".repeat(64),
          size: opts.content.length,
          seq: 4,
          deleted: false,
          storage: "inline",
          content_type: "text/markdown",
          updated_at: "2026-12-07T00:00:00Z",
          updated_by: opts.actor,
        },
      };
    },
    async fetch(req) {
      calls.push({
        fn: "ws",
        label: req.headers.get("X-CD-Label"),
        userId: req.headers.get("X-CD-User-Id"),
        scope: req.headers.get("X-CD-Scope"),
      });
      return new Response("ws-ok", { status: 200 });
    },
  };

  let currentScope = "rw";
  const handler = createDriveHandler({
    async authenticate(request) {
      const u = new URL(request.url);
      seenAuthPaths.push(u.pathname);
      const m = /^\/d\/([^/]+)\//.exec(u.pathname);
      return {
        tokenId: "dev-tok-1",
        tokenHash: "d".repeat(64),
        label: "macbook",
        actor: "alice@example.com (macbook)",
        userId: "usr_alice",
        scope: currentScope,
        driveId: m ? decodeURIComponent(m[1]) : "drv_default",
        maxStorageBytes: 10_000,
        storageOffsetBytes: 4_000,
      };
    },
    getDriveStub() {
      return fakeStub;
    },
    async onAfterMutation(_dctx, event) {
      mutations.push(event);
    },
  });

  const env = {};
  const ctx = {
    waitUntil(p) {
      pendingWaitUntil.push(p);
    },
  };

  // 1. Original /d/:driveId pathname is passed to hooks.authenticate; /v1/health includes scope.
  currentScope = "ro";
  const healthResp = await handler.fetch(new Request("https://api.example/d/drv_shared/v1/health"), env, ctx);
  assert.equal(healthResp.status, 200);
  assert.equal(seenAuthPaths[0], "/d/drv_shared/v1/health");
  const healthJson = await healthResp.json();
  assert.equal(healthJson.scope, "ro");

  // 2. WebSocket forwards X-CD-User-Id and X-CD-Label=actor, stripping spoofed incoming X-CD-User-Id.
  const wsResp = await handler.fetch(
    new Request("https://api.example/d/drv_shared/v1/ws", {
      headers: { Upgrade: "websocket", "X-CD-User-Id": "usr_spoofed" },
    }),
    env,
    ctx,
  );
  assert.equal(wsResp.status, 200);
  assert.deepEqual(calls.at(-1), {
    fn: "ws",
    label: "alice@example.com (macbook)",
    userId: "usr_alice",
    scope: "ro",
  });

  // 3. PUT forwards actor + storageOffsetBytes and passes liveBytes to onAfterMutation.
  currentScope = "rw";
  const putResp = await handler.fetch(
    new Request("https://api.example/d/drv_shared/v1/file", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "notes/hello.md", content: "hello" }),
    }),
    env,
    ctx,
  );
  assert.equal(putResp.status, 200);
  await Promise.all(pendingWaitUntil);
  assert.equal(calls.at(-1).opts.actor, "alice@example.com (macbook)");
  assert.equal(calls.at(-1).opts.storageOffsetBytes, 4_000);
  assert.deepEqual(mutations, [{ kind: "put", path: "notes/hello.md", seq: 4, liveBytes: 1024 }]);
});

test("runDriveMaintenance forwards maxVersionsBytes to pruneVersions", async () => {
  let seenPruneOpts = null;
  const fakeStub = {
    async pruneVersions(opts) {
      seenPruneOpts = opts;
      return { pruned: 3 };
    },
    async listExpiredUploadSessions() {
      return [];
    },
    async health() {
      return { ok: true, data: { total_bytes: 100, versions_bytes: 200, db_size_bytes: 4096, live_files: 1, latest_seq: 5 } };
    },
  };
  const res = await runDriveMaintenance(
    {},
    {
      stub: fakeStub,
      maxAgeDays: 14,
      minKeepPerPath: 10,
      maxVersionsBytes: 1_000_000,
      enableBackup: false,
    },
  );
  assert.equal(res.pruned_versions, 3);
  assert.deepEqual(seenPruneOpts, {
    maxAgeDays: 14,
    minKeepPerPath: 10,
    maxKeepPerPath: 200,
    maxVersionsBytes: 1_000_000,
  });
});

test("runDriveMaintenance proactively offloads inline versions and forwards retention env vars", async () => {
  const prunedCalls = [];
  const offloadCalls = [];
  const offloadedSeqs = [];
  const r2Store = new Map();
  const hash1 = "b".repeat(64);
  const hash2 = "c".repeat(64);
  const hashFail = "d".repeat(64);
  const body = "x".repeat(2048);
  const batches = [
    {
      db_size_bytes: 128_000,
      has_more: true,
      versions: [
        { seq: 1, path: "notes/big.md", content: body, hash: hash1, size: body.length, content_type: "text/markdown; charset=utf-8" },
        { seq: 2, path: "notes/flaky.md", content: body, hash: hashFail, size: body.length, content_type: "text/markdown; charset=utf-8" },
      ],
    },
    {
      db_size_bytes: 128_000,
      has_more: false,
      versions: [
        { seq: 3, path: "notes/big2.md", content: body, hash: hash2, size: body.length, content_type: "text/markdown; charset=utf-8" },
      ],
    },
  ];
  let gcListed = false;

  const stub = {
    pruneVersions: async (opts) => {
      prunedCalls.push(opts);
      return { pruned: 3 };
    },
    listExpiredUploadSessions: async () => [],
    listOffloadableVersions: async (opts) => {
      offloadCalls.push(opts);
      return batches.shift() ?? { db_size_bytes: 128_000, has_more: false, versions: [] };
    },
    acquireBlobLease: async () => ({ ok: true, lease_id: "lease-1" }),
    releaseBlobLease: async () => {},
    markVersionOffloaded: async (seq, blobKey) => {
      offloadedSeqs.push({ seq, blobKey });
    },
    health: async () => ({
      ok: true,
      data: { total_bytes: 2048, versions_bytes: 2048, db_size_bytes: 128_000, live_files: 1, latest_seq: 4 },
    }),
  };

  const env = {
    CLANKER_DRIVE_VERSION_MAX_AGE_DAYS: "14",
    CLANKER_DRIVE_VERSION_MIN_KEEP: "10",
    CLANKER_DRIVE_VERSION_MAX_KEEP: "40",
    CLANKER_DRIVE_VERSION_OFFLOAD_MIN_BYTES: "512",
    DRIVE_BUCKET: {
      head: async (k) => (r2Store.has(k) ? { size: r2Store.get(k).byteLength } : null),
      put: async (k, v) => {
        if (k === `blobs/${hashFail}`) throw new Error("transient R2 error");
        r2Store.set(k, v);
      },
      list: async () => {
        gcListed = true;
        return { objects: [], truncated: false };
      },
      delete: async () => {},
    },
  };

  const res = await runDriveMaintenance(env, { stub, enableBackup: false });
  assert.equal(res.pruned_versions, 3);
  assert.equal(res.offloaded_versions, 2);
  assert.equal(offloadCalls.length, 2, "must continue to batch 2 when has_more is true even with < 100 versions");
  assert.equal(gcListed, true, "transient offload failure must not abort R2 GC");
  assert.deepEqual(prunedCalls, [{ maxAgeDays: 14, minKeepPerPath: 10, maxKeepPerPath: 40 }]);
  assert.equal(offloadCalls[0].minBytes, 512);
  assert.equal(offloadCalls[0].minDbSizeBytes, undefined);
  assert.deepEqual(offloadedSeqs, [
    { seq: 1, blobKey: `blobs/${hash1}` },
    { seq: 3, blobKey: `blobs/${hash2}` },
  ]);
  assert.ok(r2Store.has(`blobs/${hash1}`));
  assert.ok(r2Store.has(`blobs/${hash2}`));
});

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

const { createDriveHandler } = await import("../../worker/src/lib.ts");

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

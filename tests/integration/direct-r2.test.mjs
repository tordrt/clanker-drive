import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RW_TOKEN = "direct-rw-token-0123456789abcdef";
const RO_TOKEN = "direct-ro-token-0123456789abcdef";
const S3_ACCESS_KEY = "TESTACCESSKEY123";
const S3_SECRET_KEY = "TESTSECRETKEY4567890";
const S3_BUCKET = "clanker-drive-direct-test";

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

function runDrive(args, env, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      DRIVE_BIN,
      args,
      {
        env: { ...process.env, ...env },
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${err.message}\nstderr: ${stderr}`));
          return;
        }
        resolve(stdout);
      },
    );
    if (input !== undefined && child.stdin) {
      child.stdin.end(input);
    }
  });
}

/**
 * Lightweight in-process mock S3 server validating SigV4 presence, x-amz-checksum-sha256,
 * Single PUT, Multipart Create/UploadPart/Complete/Abort, HEAD, and Range GET.
 */
function startMockS3Server() {
  const objects = new Map(); // key -> { body: Buffer, sha256B64?: string, etag: string }
  const uploads = new Map(); // uploadId -> { key, parts: Map<number, { body: Buffer, etag: string, sha256B64: string }> }
  const stats = {
    singlePuts: 0,
    partPuts: 0,
    partFailuresInjected: 0,
    rangeGets: 0,
    abortedUploads: 0,
  };
  let failPart3Once = true;
  let truncateFirstGet = true;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const parts = url.pathname.replace(/^\/+/, "").split("/");
      const bucket = decodeURIComponent(parts[0] || "");
      const key = parts.slice(1).map(decodeURIComponent).join("/");

      if (bucket !== S3_BUCKET) {
        res.writeHead(404).end("NoSuchBucket");
        return;
      }

      // Require SigV4 query params or Authorization header; reject Clanker Bearer token leakage.
      const auth = req.headers.authorization || "";
      if (auth.toLowerCase().startsWith("bearer ")) {
        res.writeHead(400).end("BearerTokenLeakedToS3");
        return;
      }
      const isPresigned = url.searchParams.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256";
      const isSignedHeader = auth.startsWith("AWS4-HMAC-SHA256 ");
      if (!isPresigned && !isSignedHeader) {
        res.writeHead(403).end("MissingSigV4");
        return;
      }
      if (isPresigned) {
        const sig = url.searchParams.get("X-Amz-Signature") || "";
        if (!/^[0-9a-f]{64}$/.test(sig)) {
          res.writeHead(403).end("InvalidSignature");
          return;
        }
      }

      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);

      // CreateMultipartUpload: POST /<bucket>/<key>?uploads
      if (req.method === "POST" && url.searchParams.has("uploads")) {
        const uploadId = "mp-" + crypto.randomUUID();
        uploads.set(uploadId, { key, parts: new Map() });
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
        return;
      }

      // CompleteMultipartUpload: POST /<bucket>/<key>?uploadId=...
      if (req.method === "POST" && url.searchParams.has("uploadId")) {
        const uploadId = url.searchParams.get("uploadId");
        const up = uploads.get(uploadId);
        if (!up || up.key !== key) {
          res.writeHead(404).end("NoSuchUpload");
          return;
        }
        const xml = body.toString("utf8");
        const partMatches = [...xml.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><ChecksumSHA256>([^<]+)<\/ChecksumSHA256><\/Part>/g)];
        if (partMatches.length === 0) {
          res.writeHead(400).end("MalformedXML");
          return;
        }
        const assembled = [];
        for (const m of partMatches) {
          const pn = Number(m[1]);
          const etag = m[2].replace(/&quot;/g, '"');
          const shaB64 = m[3];
          const stored = up.parts.get(pn);
          if (!stored || stored.etag !== etag || stored.sha256B64 !== shaB64) {
            res.writeHead(400).end("InvalidPart");
            return;
          }
          assembled.push(stored.body);
        }
        const finalBuf = Buffer.concat(assembled);
        const etag = `"${crypto.createHash("md5").update(finalBuf).digest("hex")}-${partMatches.length}"`;
        objects.set(key, { body: finalBuf, etag });
        uploads.delete(uploadId);
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(`<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>`);
        return;
      }

      // AbortMultipartUpload: DELETE /<bucket>/<key>?uploadId=...
      if (req.method === "DELETE" && url.searchParams.has("uploadId")) {
        const uploadId = url.searchParams.get("uploadId");
        if (uploads.delete(uploadId)) {
          stats.abortedUploads++;
        }
        res.writeHead(204).end();
        return;
      }

      // UploadPart: PUT /<bucket>/<key>?partNumber=N&uploadId=...
      if (req.method === "PUT" && url.searchParams.has("partNumber") && url.searchParams.has("uploadId")) {
        const pn = Number(url.searchParams.get("partNumber"));
        const uploadId = url.searchParams.get("uploadId");
        const up = uploads.get(uploadId);
        if (!up || up.key !== key) {
          res.writeHead(404).end("NoSuchUpload");
          return;
        }
        if (failPart3Once && pn === 3) {
          failPart3Once = false;
          stats.partFailuresInjected++;
          res.writeHead(503).end("TransientPartError");
          return;
        }
        const expectedSha = req.headers["x-amz-checksum-sha256"];
        const actualSha = crypto.createHash("sha256").update(body).digest("base64");
        if (!expectedSha || expectedSha !== actualSha) {
          res.writeHead(400).end("BadDigest");
          return;
        }
        const etag = `"${crypto.createHash("md5").update(body).digest("hex")}"`;
        up.parts.set(pn, { body, etag, sha256B64: actualSha });
        stats.partPuts++;
        res.writeHead(200, { ETag: etag, "x-amz-checksum-sha256": actualSha }).end();
        return;
      }

      // Single PutObject: PUT /<bucket>/<key>
      if (req.method === "PUT") {
        const expectedSha = req.headers["x-amz-checksum-sha256"];
        const actualSha = crypto.createHash("sha256").update(body).digest("base64");
        if (!expectedSha || expectedSha !== actualSha) {
          res.writeHead(400).end("BadDigest");
          return;
        }
        const etag = `"${crypto.createHash("md5").update(body).digest("hex")}"`;
        objects.set(key, { body, sha256B64: actualSha, etag });
        stats.singlePuts++;
        res.writeHead(200, { ETag: etag, "x-amz-checksum-sha256": actualSha }).end();
        return;
      }

      // HeadObject: HEAD /<bucket>/<key>
      if (req.method === "HEAD") {
        const obj = objects.get(key);
        if (!obj) {
          res.writeHead(404).end();
          return;
        }
        const hdrs = {
          "Content-Length": String(obj.body.length),
          ETag: obj.etag,
        };
        if (obj.sha256B64) {
          hdrs["x-amz-checksum-sha256"] = obj.sha256B64;
        }
        res.writeHead(200, hdrs).end();
        return;
      }

      // GetObject with Range support: GET /<bucket>/<key>
      if (req.method === "GET") {
        const obj = objects.get(key);
        if (!obj) {
          res.writeHead(404).end("NoSuchKey");
          return;
        }
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (!m) {
            res.writeHead(416).end();
            return;
          }
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), obj.body.length - 1) : obj.body.length - 1;
          if (start >= obj.body.length || start > end) {
            res.writeHead(416).end();
            return;
          }
          stats.rangeGets++;
          const slice = obj.body.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Length": String(slice.length),
            "Content-Range": `bytes ${start}-${end}/${obj.body.length}`,
            ETag: obj.etag,
          });
          res.end(slice);
          return;
        }

        // Inject a mid-stream truncation once on a large (>20 KiB) GET to test Range resume!
        if (truncateFirstGet && obj.body.length > 20_000) {
          truncateFirstGet = false;
          const partial = obj.body.subarray(0, 12_345);
          res.writeHead(200, {
            "Content-Length": String(obj.body.length),
            ETag: obj.etag,
          });
          res.write(partial);
          // Abruptly destroy the socket to simulate a mid-download network drop.
          setTimeout(() => req.socket.destroy(), 20);
          return;
        }

        res.writeHead(200, {
          "Content-Length": String(obj.body.length),
          ETag: obj.etag,
        });
        res.end(obj.body);
        return;
      }

      res.writeHead(405).end();
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });

  return { server, objects, uploads, stats };
}

test("Direct-to-R2 presigned PUT, parallel resumable multipart, Range GET resume, dedup, and per-device max_sync_file_bytes", async (t) => {
  assert.ok(fs.existsSync(DRIVE_BIN), `Expected built Go binary at ${DRIVE_BIN}`);

  const mockS3 = startMockS3Server();
  const s3Port = await getFreePort();
  await new Promise((resolve) => mockS3.server.listen(s3Port, "127.0.0.1", resolve));
  t.after(() => mockS3.server.close());

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-drive-direct-"));
  const persistDir = path.join(tmpRoot, "wrangler-state");
  const r2ConfigPath = path.join(tmpRoot, "wrangler.direct.toml");
  const baseToml = fs.readFileSync(path.join(ROOT, "wrangler.toml"), "utf8");
  const directToml =
    baseToml
      .replace('main = "worker/src/index.ts"', `main = "${path.join(ROOT, "worker", "src", "index.ts")}"`)
      .replace('directory = "./dist/bin"', `directory = "${path.join(ROOT, "dist", "bin")}"`) +
    `\n[[r2_buckets]]\nbinding = "DRIVE_BUCKET"\nbucket_name = "${S3_BUCKET}"\n`;
  fs.writeFileSync(r2ConfigPath, directToml, "utf8");

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tokensJson = JSON.stringify({
    [RW_TOKEN]: { label: "direct-rw", scope: "rw" },
    [RO_TOKEN]: { label: "direct-ro", scope: "ro" },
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
      `CLANKER_DRIVE_R2_ENDPOINT:http://127.0.0.1:${s3Port}`,
      "--var",
      `CLANKER_DRIVE_R2_BUCKET_NAME:${S3_BUCKET}`,
      "--var",
      `CLANKER_DRIVE_R2_ACCESS_KEY_ID:${S3_ACCESS_KEY}`,
      "--var",
      `CLANKER_DRIVE_R2_SECRET_ACCESS_KEY:${S3_SECRET_KEY}`,
      "--var",
      "CLANKER_DRIVE_DIRECT_UPLOAD_THRESHOLD_BYTES:4096",
      "--var",
      "CLANKER_DRIVE_MULTIPART_THRESHOLD_BYTES:16384",
      "--var",
      "CLANKER_DRIVE_MULTIPART_PART_SIZE_BYTES:8192",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );

  let wranglerLogs = "";
  wrangler.stdout.on("data", (d) => (wranglerLogs += d.toString()));
  wrangler.stderr.on("data", (d) => (wranglerLogs += d.toString()));
  t.after(() => {
    wrangler.kill("SIGTERM");
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  await waitForServer(baseUrl);

  const cliStateDir = path.join(tmpRoot, "cli-state");
  const cliEnv = {
    CLANKER_DRIVE_URL: baseUrl,
    CLANKER_DRIVE_TOKEN: RW_TOKEN,
    CLANKER_DRIVE_STATE_DIR: cliStateDir,
    CLANKER_DRIVE_NO_UPGRADE_HINT: "1",
  };

  // 1. Verify /v1/health advertises direct_upload and 50 GiB default max_file_bytes.
  const healthRes = await fetch(`${baseUrl}/v1/health`, {
    headers: { Authorization: `Bearer ${RW_TOKEN}` },
  });
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.blob_storage, true);
  assert.equal(health.direct_upload, true);
  assert.equal(health.worker_max_file_bytes, 95 * 1024 * 1024);
  assert.equal(health.max_file_bytes, 50 * 1024 * 1024 * 1024);
  assert.equal(health.direct_upload_threshold_bytes, 4096);
  assert.equal(health.multipart_threshold_bytes, 16384);
  assert.equal(health.multipart_part_size_bytes, 8192);

  // 2. Single Presigned PUT (10 KiB binary file: > 4 KiB direct threshold, <= 16 KiB multipart threshold).
  const singleBuf = crypto.randomBytes(10_240);
  const singleHash = crypto.createHash("sha256").update(singleBuf).digest("hex");
  const singleSrc = path.join(tmpRoot, "single.bin");
  fs.writeFileSync(singleSrc, singleBuf);

  const singleWriteOut = JSON.parse(
    await runDrive(["--json", "write", "blobs/single.bin", "--file", singleSrc], cliEnv),
  );
  assert.equal(singleWriteOut.storage, "r2");
  assert.equal(singleWriteOut.hash, singleHash);
  assert.equal(singleWriteOut.size, singleBuf.length);
  assert.equal(mockS3.stats.singlePuts, 1);

  // 3. Parallel Resumable Multipart Upload (45 KiB = 6 parts of 8 KiB; mock S3 fails part 3 once).
  const mpBuf = crypto.randomBytes(45_000);
  const mpHash = crypto.createHash("sha256").update(mpBuf).digest("hex");
  const mpSrc = path.join(tmpRoot, "multipart.bin");
  fs.writeFileSync(mpSrc, mpBuf);

  const mpWriteOut = JSON.parse(
    await runDrive(["--json", "write", "blobs/multipart.bin", "--file", mpSrc], cliEnv),
  );
  assert.equal(mpWriteOut.storage, "r2");
  assert.equal(mpWriteOut.hash, mpHash);
  assert.equal(mpWriteOut.size, mpBuf.length);
  assert.equal(mockS3.stats.partFailuresInjected, 1, "part 3 should have hit transient 503 and retried");
  assert.equal(mockS3.stats.partPuts, 6, "all 6 parts should be uploaded");
  assert.equal(mockS3.objects.get(`blobs/${mpHash}`)?.body.equals(mpBuf), true);

  // 4. 0-byte Dedup on direct upload (same 45 KiB content to a new path = 0 extra S3 PUTs).
  const dedupOut = JSON.parse(
    await runDrive(["--json", "write", "blobs/multipart-copy.bin", "--file", mpSrc], cliEnv),
  );
  assert.equal(dedupOut.hash, mpHash);
  assert.equal(mockS3.stats.partPuts, 6, "dedup must not re-upload any parts");

  // 5. Presigned GET with mid-stream truncation + HTTP Range resume (via ro token too!).
  const dlOut = path.join(tmpRoot, "downloaded-mp.bin");
  await runDrive(["read", "blobs/multipart.bin", "-o", dlOut], {
    ...cliEnv,
    CLANKER_DRIVE_TOKEN: RO_TOKEN,
  });
  assert.equal(fs.readFileSync(dlOut).equals(mpBuf), true, "resumed download must match original bytes");
  assert.ok(mockS3.stats.rangeGets >= 1, "should have resumed via HTTP Range");

  // 6. Per-device max_sync_file_bytes: sync with 20 KiB cap skips 45 KiB files, pulls 10 KiB file.
  const syncDir = path.join(tmpRoot, "sync-device");
  const syncStateDir = path.join(tmpRoot, "sync-state");
  const cappedSum = JSON.parse(
    await runDrive(["--json", "sync"], {
      ...cliEnv,
      CLANKER_DRIVE_DIR: syncDir,
      CLANKER_DRIVE_STATE_DIR: syncStateDir,
      CLANKER_DRIVE_MAX_SYNC_FILE_BYTES: "20000",
    }),
  );
  assert.equal(fs.existsSync(path.join(syncDir, "blobs/single.bin")), true);
  assert.equal(fs.existsSync(path.join(syncDir, "blobs/multipart.bin")), false);
  assert.ok(cappedSum.skipped["blobs/multipart.bin"]?.includes("too-large-for-device-sync"));

  // Raising max_sync_file_bytes to 0 (unlimited) automatically pulls previously skipped large files!
  const uncappedSum = JSON.parse(
    await runDrive(["--json", "sync"], {
      ...cliEnv,
      CLANKER_DRIVE_DIR: syncDir,
      CLANKER_DRIVE_STATE_DIR: syncStateDir,
      CLANKER_DRIVE_MAX_SYNC_FILE_BYTES: "0",
    }),
  );
  assert.equal(fs.readFileSync(path.join(syncDir, "blobs/multipart.bin")).equals(mpBuf), true);
  assert.equal(fs.readFileSync(path.join(syncDir, "blobs/multipart-copy.bin")).equals(mpBuf), true);
  assert.equal(uncappedSum.skipped, undefined);

  // 7. Explicit abort cleans up R2 multipart upload; ro token is rejected with 403.
  const fakeHash = crypto.createHash("sha256").update("abort-me").digest("hex");
  const roInitResp = await fetch(`${baseUrl}/v1/uploads/init`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RO_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ path: "blobs/ro-denied.bin", hash: fakeHash, size: 32768, mode: "multipart" }),
  });
  assert.equal(roInitResp.status, 403);

  // Attempting to overwrite an existing blobs/<hash> with a different size fails closed (400 hash_mismatch).
  const poisonResp = await fetch(`${baseUrl}/v1/uploads/init`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RW_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ path: "blobs/poison.bin", hash: mpHash, size: mpBuf.length + 1, mode: "multipart" }),
  });
  assert.equal(poisonResp.status, 400);
  const poisonBody = await poisonResp.json();
  assert.equal(poisonBody.error?.code, "hash_mismatch");

  const initResp = await fetch(`${baseUrl}/v1/uploads/init`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RW_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ path: "blobs/aborted.bin", hash: fakeHash, size: 32768, mode: "multipart" }),
  });
  assert.equal(initResp.status, 200);
  const initData = await initResp.json();
  assert.equal(initData.mode, "multipart");
  assert.equal(mockS3.uploads.size, 1);

  const abortResp = await fetch(`${baseUrl}/v1/uploads/${initData.upload_id}/abort`, {
    method: "POST",
    headers: { Authorization: `Bearer ${RW_TOKEN}` },
  });
  assert.equal(abortResp.status, 200);
  assert.equal(mockS3.uploads.size, 0);
  assert.equal(mockS3.stats.abortedUploads, 1);

  // 8. Sync pushing a new large file via direct multipart upload.
  const syncPushBuf = crypto.randomBytes(24_000);
  const syncPushHash = crypto.createHash("sha256").update(syncPushBuf).digest("hex");
  fs.writeFileSync(path.join(syncDir, "blobs/pushed-via-sync.bin"), syncPushBuf);
  const pushSum = JSON.parse(
    await runDrive(["--json", "sync"], {
      ...cliEnv,
      CLANKER_DRIVE_DIR: syncDir,
      CLANKER_DRIVE_STATE_DIR: syncStateDir,
      CLANKER_DRIVE_MAX_SYNC_FILE_BYTES: "0",
    }),
  );
  assert.equal(pushSum.pushed, 1);
  assert.equal(mockS3.objects.get(`blobs/${syncPushHash}`)?.body.equals(syncPushBuf), true);

  assert.ok(wranglerLogs.length >= 0);
});

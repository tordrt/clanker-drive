import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { authenticate, parseTokens, validTokenHashes } from "../../worker/src/auth.ts";
import {
  DriveError,
  EMPTY_SHA256,
  buildFtsQuery,
  computeMultipartPlan,
  escapeLike,
  isValidSha256Base64,
  isValidSha256Hex,
  multipartPartLength,
  normalizePath,
  normalizePrefix,
  parentPrefixes,
  parseEnvBytes,
  sanitizeContentType,
  sha256HexToBase64,
  validateContent,
} from "../../worker/src/paths.ts";
import {
  presignGetObject,
  presignPutObject,
  presignUploadPart,
  resolveR2S3Config,
} from "../../worker/src/r2-s3.ts";

test("parseTokens & authenticate enforce constant-time auth and fail closed", async () => {
  assert.deepEqual(parseTokens(undefined), []);
  assert.deepEqual(parseTokens("not-json"), []);

  const raw = JSON.stringify({
    "short": { label: "bad", scope: "rw" },
    "valid-rw-token-0123456789": { label: "laptop", scope: "rw" },
    "valid-ro-token-0123456789": { label: "ci", scope: "ro" },
  });
  const tokens = parseTokens(raw);
  assert.equal(tokens.length, 2);

  assert.equal(await authenticate(null, tokens), null);
  assert.equal(await authenticate("Bearer wrong-token-0123456789", tokens), null);

  const p = await authenticate("Bearer valid-rw-token-0123456789", tokens);
  assert.ok(p);
  assert.equal(p.label, "laptop");
  assert.equal(p.scope, "rw");
  assert.equal(p.tokenHash.length, 64);

  const hashes = await validTokenHashes(raw);
  assert.equal(hashes.has(p.tokenHash), true);
});

test("normalizePath enforces NFC, POSIX slashes, and blocks traversal/reserved names", () => {
  const nfd = normalizePath("notes\\cafe\u0301.md");
  assert.equal(nfd.path, "notes/caf\u00e9.md");
  assert.equal(nfd.pathLower, "notes/caf\u00e9.md");

  const mixed = normalizePath("Projects/Alpha/README.md");
  assert.equal(mixed.path, "Projects/Alpha/README.md");
  assert.equal(mixed.pathLower, "projects/alpha/readme.md");

  for (const bad of [
    "",
    "/lead.md",
    "trail/",
    "../a.md",
    "a/../b.md",
    "a//b.md",
    ".git/HEAD",
    ".GIT/config",
    "x/.cd-tmp-1",
    "a\x00b",
    "notes/CON.md",
    "notes/nul",
    "notes/LPT9.txt",
    "meetings/10:30.md",
    "faq/why?.md",
    "notes/a|b.md",
    "notes/trailing.",
    "notes/trailing ",
  ]) {
    assert.throws(() => normalizePath(bad), DriveError, `should reject ${JSON.stringify(bad)}`);
  }

  assert.deepEqual(parentPrefixes("a/b/c.md"), ["a", "a/b"]);
  assert.deepEqual(parentPrefixes("root.md"), []);
  assert.equal(normalizePrefix("/projects/"), "projects/");
});

test("validateContent checks UTF-8 size limit and dynamic cap", () => {
  const ok = validateContent("hello world");
  assert.equal(ok.size, 11);
  assert.throws(() => validateContent("a".repeat(2 * 1024 * 1024 + 1)), (e) => e instanceof DriveError && e.status === 413);
  assert.throws(() => validateContent("12345", 4), (e) => e instanceof DriveError && e.status === 413);
});

test("isValidSha256Hex, sanitizeContentType, and parseEnvBytes validate inputs safely", () => {
  assert.equal(isValidSha256Hex(EMPTY_SHA256), true);
  assert.equal(isValidSha256Hex(EMPTY_SHA256.toUpperCase()), true);
  assert.equal(isValidSha256Hex("abc"), false);
  assert.equal(isValidSha256Hex("z".repeat(64)), false);

  assert.equal(sanitizeContentType("image/png"), "image/png");
  assert.equal(sanitizeContentType("text/markdown; charset=utf-8"), "text/markdown; charset=utf-8");
  assert.equal(sanitizeContentType("image/png\r\nX-Injected: 1"), "application/octet-stream");
  assert.equal(sanitizeContentType("not a mime"), "application/octet-stream");
  assert.equal(sanitizeContentType(""), "application/octet-stream");

  assert.equal(parseEnvBytes(undefined, 123), 123);
  assert.equal(parseEnvBytes("4096", 123), 4096);
  assert.equal(parseEnvBytes("-5", 123), 123);
  assert.equal(parseEnvBytes("abc", 123), 123);
  assert.equal(parseEnvBytes("10", 123, 100), 123);
});

test("buildFtsQuery safely quotes operators & special chars; escapeLike escapes wildcards", () => {
  assert.equal(buildFtsQuery('foo-bar "baz" NOT C++'), '"foo-bar" "baz" "NOT" "C++"');
  assert.equal(buildFtsQuery("   ---   "), null);
  assert.equal(escapeLike("100%_done\\ok"), "100\\%\\_done\\\\ok");
});

test("sha256HexToBase64, computeMultipartPlan, and multipartPartLength handle large sizes", () => {
  const b64 = sha256HexToBase64(EMPTY_SHA256);
  assert.equal(b64, "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=");
  assert.equal(isValidSha256Base64(b64), true);
  assert.equal(isValidSha256Base64("not-base64"), false);

  // 50 GiB at 16 MiB parts -> 3,200 parts
  const plan50G = computeMultipartPlan(50 * 1024 * 1024 * 1024);
  assert.equal(plan50G.partSize, 16 * 1024 * 1024);
  assert.equal(plan50G.totalParts, 3200);

  // 200 GiB auto-scales above 16 MiB so totalParts <= 10,000
  const plan200G = computeMultipartPlan(200 * 1024 * 1024 * 1024);
  assert.ok(plan200G.totalParts <= 10_000);
  assert.ok(plan200G.partSize >= 20 * 1024 * 1024);

  // Exact trailing part length
  assert.equal(multipartPartLength(40_000, 16_384, 1, 3), 16_384);
  assert.equal(multipartPartLength(40_000, 16_384, 2, 3), 16_384);
  assert.equal(multipartPartLength(40_000, 16_384, 3, 3), 40_000 - 32_768);
  assert.throws(() => multipartPartLength(40_000, 16_384, 4, 3), DriveError);
});

test("resolveR2S3Config and SigV4 presigners produce valid path-style URLs and signed headers", async () => {
  assert.equal(resolveR2S3Config({}), null);
  assert.equal(
    resolveR2S3Config({
      CLANKER_DRIVE_R2_ACCOUNT_ID: "bad/acct..id",
      CLANKER_DRIVE_R2_BUCKET_NAME: "clanker-drive-blobs",
      CLANKER_DRIVE_R2_ACCESS_KEY_ID: "AKIAEXAMPLE",
      CLANKER_DRIVE_R2_SECRET_ACCESS_KEY: "secret-example-key",
    }),
    null,
  );
  assert.equal(
    resolveR2S3Config({
      CLANKER_DRIVE_R2_ENDPOINT: "http://example.com",
      CLANKER_DRIVE_R2_BUCKET_NAME: "clanker-drive-blobs",
      CLANKER_DRIVE_R2_ACCESS_KEY_ID: "AKIAEXAMPLE",
      CLANKER_DRIVE_R2_SECRET_ACCESS_KEY: "secret-example-key",
    }),
    null,
  );

  const cfg = resolveR2S3Config({
    CLANKER_DRIVE_R2_ACCOUNT_ID: "acct123",
    CLANKER_DRIVE_R2_BUCKET_NAME: "clanker-drive-blobs",
    CLANKER_DRIVE_R2_ACCESS_KEY_ID: "AKIAEXAMPLE",
    CLANKER_DRIVE_R2_SECRET_ACCESS_KEY: "secret-example-key",
  });
  assert.ok(cfg);
  assert.equal(cfg.endpoint, "https://acct123.r2.cloudflarestorage.com");
  assert.equal(cfg.customEndpoint, false);

  const fixedNow = new Date("2026-12-07T12:00:00.000Z");
  const shaB64 = sha256HexToBase64(EMPTY_SHA256);

  const put = await presignPutObject(cfg, {
    key: `blobs/${EMPTY_SHA256}`,
    contentLength: 1024,
    contentType: "text/plain;   charset=utf-8",
    sha256Base64: shaB64,
    expiresSeconds: 900,
    now: fixedNow,
  });
  const putUrl = new URL(put.url);
  assert.equal(putUrl.pathname, `/clanker-drive-blobs/blobs/${EMPTY_SHA256}`);
  assert.equal(putUrl.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.equal(
    putUrl.searchParams.get("X-Amz-SignedHeaders"),
    "content-length;content-type;host;x-amz-checksum-sha256",
  );
  assert.equal(put.headers["Content-Type"], "text/plain; charset=utf-8");
  assert.equal(put.headers["x-amz-checksum-sha256"], shaB64);

  // Independently verify AWS SigV4 HMAC-SHA256 signature for the presigned GET URL.
  const get = await presignGetObject(cfg, {
    key: `blobs/${EMPTY_SHA256}`,
    expiresSeconds: 900,
    now: fixedNow,
  });
  const getUrl = new URL(get.url);
  assert.equal(getUrl.searchParams.get("X-Amz-SignedHeaders"), "host");
  assert.deepEqual(get.headers, {});
  const canonicalQuery = [
    `X-Amz-Algorithm=AWS4-HMAC-SHA256`,
    `X-Amz-Credential=${encodeURIComponent("AKIAEXAMPLE/20261207/auto/s3/aws4_request")}`,
    `X-Amz-Date=20261207T120000Z`,
    `X-Amz-Expires=900`,
    `X-Amz-SignedHeaders=host`,
  ].join("&");
  const canonicalRequest = [
    "GET",
    `/clanker-drive-blobs/blobs/${EMPTY_SHA256}`,
    canonicalQuery,
    "host:acct123.r2.cloudflarestorage.com\n",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const hashedCanonical = crypto.createHash("sha256").update(canonicalRequest).digest("hex");
  const stringToSign = ["AWS4-HMAC-SHA256", "20261207T120000Z", "20261207/auto/s3/aws4_request", hashedCanonical].join("\n");
  const hmac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();
  const signingKey = hmac(hmac(hmac(hmac("AWS4secret-example-key", "20261207"), "auto"), "s3"), "aws4_request");
  const expectedSig = crypto.createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  assert.equal(getUrl.searchParams.get("X-Amz-Signature"), expectedSig);

  const part = await presignUploadPart(cfg, {
    key: `blobs/${EMPTY_SHA256}`,
    uploadId: "up-1",
    partNumber: 2,
    contentLength: 8192,
    sha256Base64: shaB64,
    now: fixedNow,
  });
  const partUrl = new URL(part.url);
  assert.equal(partUrl.searchParams.get("partNumber"), "2");
  assert.equal(partUrl.searchParams.get("uploadId"), "up-1");
  assert.equal(partUrl.searchParams.get("X-Amz-SignedHeaders"), "content-length;host;x-amz-checksum-sha256");
});

import assert from "node:assert/strict";
import test from "node:test";
import { authenticate, parseTokens, validTokenHashes } from "../../worker/src/auth.ts";
import {
  DriveError,
  EMPTY_SHA256,
  buildFtsQuery,
  escapeLike,
  isValidSha256Hex,
  normalizePath,
  normalizePrefix,
  parentPrefixes,
  parseEnvBytes,
  sanitizeContentType,
  validateContent,
} from "../../worker/src/paths.ts";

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

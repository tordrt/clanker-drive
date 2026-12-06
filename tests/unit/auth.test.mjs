import { test } from "node:test";
import assert from "node:assert/strict";
import { authenticate, parseTokens, timingSafeEqual } from "../../worker/src/auth.ts";

test("parseTokens accepts map and array shapes, drops invalid entries", () => {
  const map = parseTokens(JSON.stringify({
    "token-rw-0123456789": { label: "laptop", scope: "rw" },
    "token-ro-0123456789": { label: "ci", scope: "ro" },
    "short": { label: "x", scope: "rw" },
    "token-bad-scope-0000": { label: "x", scope: "admin" },
  }));
  assert.deepEqual(map.map((t) => t.label), ["laptop", "ci"]);
  const arr = parseTokens(JSON.stringify([{ token: "token-arr-0123456789", label: "a", scope: "ro" }, { label: "nolabel" }]));
  assert.deepEqual(arr, [{ token: "token-arr-0123456789", label: "a", scope: "ro" }]);
  assert.deepEqual(parseTokens("not json"), []);
  assert.deepEqual(parseTokens(undefined), []);
});

test("authenticate resolves bearer tokens and fails closed", async () => {
  const tokens = parseTokens(JSON.stringify({ "token-rw-0123456789": { label: "laptop", scope: "rw" } }));
  assert.deepEqual(await authenticate("Bearer token-rw-0123456789", tokens), { label: "laptop", scope: "rw" });
  assert.deepEqual(await authenticate("bearer token-rw-0123456789", tokens), { label: "laptop", scope: "rw" });
  assert.equal(await authenticate("Bearer token-rw-012345678", tokens), null);
  assert.equal(await authenticate("token-rw-0123456789", tokens), null);
  assert.equal(await authenticate(null, tokens), null);
  assert.equal(await authenticate("Bearer token-rw-0123456789", []), null);
});

test("timingSafeEqual", () => {
  assert.equal(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2])), true);
  assert.equal(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3])), false);
  assert.equal(timingSafeEqual(new Uint8Array([1]), new Uint8Array([1, 2])), false);
});

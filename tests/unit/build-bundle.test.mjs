import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

test("build-bundle bumps KB_VERSION only when CLI/SKILL content changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-bundle-"));
  try {
    for (const p of ["scripts", "cli", "skill"]) cpSync(join(ROOT, p), join(dir, p), { recursive: true });
    mkdirSync(join(dir, "worker/src"), { recursive: true });
    const run = (...a) => execFileSync("node", [join(dir, "scripts/build-bundle.mjs"), ...a], { encoding: "utf8" });
    const version = () => JSON.parse(readFileSync(join(dir, "kb-version.json"), "utf8")).version;

    run();
    assert.equal(version(), 1);
    run();
    assert.equal(version(), 1, "no content change -> no bump");
    assert.match(run("--check"), /up to date/);

    writeFileSync(join(dir, "skill/SKILL.md"), readFileSync(join(dir, "skill/SKILL.md"), "utf8") + "\n- new rule\n");
    assert.equal(spawnSync("node", [join(dir, "scripts/build-bundle.mjs"), "--check"]).status, 1);
    run();
    assert.equal(version(), 2);
    const cli = readFileSync(join(dir, "cli/kb"), "utf8");
    assert.match(cli, /^CLI_VERSION = 2$/m, "CLI_VERSION rewritten in place");
    assert.ok(statSync(join(dir, "cli/kb")).mode & 0o100);
    const bundle = readFileSync(join(dir, "worker/src/bundle.ts"), "utf8");
    assert.match(bundle, /^export const KB_VERSION = 2;$/m);
    assert.ok(bundle.includes(JSON.stringify(cli)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

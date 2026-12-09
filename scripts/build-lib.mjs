#!/usr/bin/env node
// `npm run build:lib`: the published `clanker-drive` package's dist/worker (the ./worker, ./auth and ./paths
// exports). tsc emits JS + declarations; env.d.ts is a hand-written declaration file tsc never copies, but
// the emitted declarations import it (DriveEnv), so it is shipped as is.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rewriteDeclarationSpecifiers } from "./lib-declarations.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "dist", "worker");

fs.rmSync(OUT, { recursive: true, force: true });
execFileSync(process.execPath, [path.join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.lib.json"], {
  cwd: ROOT,
  stdio: "inherit",
});
fs.copyFileSync(path.join(ROOT, "worker", "src", "env.d.ts"), path.join(OUT, "env.d.ts"));
rewriteDeclarationSpecifiers(OUT);

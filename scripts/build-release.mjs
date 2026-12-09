#!/usr/bin/env node
// Cross-compiles the Go `clanker-drive` binary into dist/bin/, builds the web UI into dist/ui/
// (both served via Workers Static Assets from dist/), and generates worker/src/bundle.ts
// (DRIVE_VERSION, SKILL_MD, BINARY_SHA256). Pass --no-ui to skip the UI build.

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_DIR = path.join(ROOT, "cli");
const DIST = path.join(ROOT, "dist");
const DIST_BIN = path.join(DIST, "bin");
const WEB_DIR = path.join(ROOT, "web");
const SKILL_DIR = path.join(ROOT, "skill");
const VERSION_FILE = path.join(ROOT, "version.json");
const BUNDLE_OUT = path.join(ROOT, "worker", "src", "bundle.ts");

const ALL_TARGETS = [
  { os: "darwin", arch: "arm64", ext: "" },
  { os: "darwin", arch: "amd64", ext: "" },
  { os: "linux", arch: "arm64", ext: "" },
  { os: "linux", arch: "amd64", ext: "" },
  { os: "windows", arch: "amd64", ext: ".exe" },
  { os: "windows", arch: "arm64", ext: ".exe" },
];

const hostOnly = process.argv.includes("--host-only");
const skipUi = process.argv.includes("--no-ui");

function hostTarget() {
  const osMap = { darwin: "darwin", linux: "linux", win32: "windows" };
  const archMap = { arm64: "arm64", x64: "amd64" };
  const os = osMap[process.platform];
  const arch = archMap[process.arch];
  if (!os || !arch) {
    throw new Error(`Unsupported host platform for --host-only: ${process.platform}/${process.arch}`);
  }
  return { os, arch, ext: os === "windows" ? ".exe" : "" };
}

function collectFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (
      (entry.name.endsWith(".go") && !entry.name.endsWith("_test.go")) ||
      entry.name === "go.mod" ||
      entry.name === "go.sum"
    ) {
      out.push(full);
    }
  }
  return out;
}

function collectSkillFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectSkillFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function computeSourceHash(skillFilePaths) {
  const hash = crypto.createHash("sha256");
  const files = [...collectFiles(CLI_DIR), ...skillFilePaths].sort();
  for (const f of files) {
    hash.update(path.relative(ROOT, f));
    hash.update("\0");
    hash.update(fs.readFileSync(f));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function resolveVersion(srcHash) {
  let state = { version: 1, hash: "" };
  if (fs.existsSync(VERSION_FILE)) {
    state = JSON.parse(fs.readFileSync(VERSION_FILE, "utf8"));
  }
  if (state.hash && state.hash !== srcHash) {
    state = { version: (state.version || 0) + 1, hash: srcHash };
    fs.writeFileSync(VERSION_FILE, JSON.stringify(state, null, 2) + "\n");
  } else if (!state.hash) {
    state = { version: state.version || 1, hash: srcHash };
    fs.writeFileSync(VERSION_FILE, JSON.stringify(state, null, 2) + "\n");
  }
  return state.version;
}

const SKILL_REL_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function validateSkillRelPath(rel) {
  if (!SKILL_REL_RE.test(rel) || rel === "manifest.json") {
    throw new Error(`Invalid skill file path ${JSON.stringify(rel)}`);
  }
  for (const seg of rel.split("/")) {
    if (seg === "." || seg === ".." || seg.startsWith(".") || seg.endsWith(".") || WIN_RESERVED_RE.test(seg)) {
      throw new Error(`Invalid skill path segment ${JSON.stringify(seg)} in ${JSON.stringify(rel)}`);
    }
  }
}

const skillEntries = collectSkillFiles(SKILL_DIR)
  .map((full) => ({
    full,
    rel: path.relative(SKILL_DIR, full).split(path.sep).join("/"),
  }))
  .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

const skillFiles = Object.create(null);
for (const { full, rel } of skillEntries) {
  validateSkillRelPath(rel);
  skillFiles[rel] = fs.readFileSync(full, "utf8");
}
if (!Object.prototype.hasOwnProperty.call(skillFiles, "SKILL.md")) {
  throw new Error(`Missing required skill/SKILL.md in ${SKILL_DIR}`);
}

const srcHash = computeSourceHash(skillEntries.map((e) => e.full));
const version = resolveVersion(srcHash);

fs.mkdirSync(DIST_BIN, { recursive: true });

const targets = hostOnly ? [hostTarget()] : ALL_TARGETS;
const shaMap = {};

for (const { os, arch, ext } of targets) {
  const name = `clanker-drive-${os}-${arch}${ext}`;
  const outPath = path.join(DIST_BIN, name);
  execFileSync(
    "go",
    [
      "build",
      "-buildvcs=false",
      "-trimpath",
      `-ldflags=-s -w -X main.version=${version}`,
      "-o",
      outPath,
      "./cmd/clanker-drive",
    ],
    {
      cwd: CLI_DIR,
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: os,
        GOARCH: arch,
      },
      stdio: "inherit",
    },
  );
  const digest = crypto.createHash("sha256").update(fs.readFileSync(outPath)).digest("hex");
  shaMap[`${os}-${arch}`] = digest;
}

// Write SHA entries in deterministic ALL_TARGETS order (preserving existing binaries on --host-only).
const orderedShaMap = {};
for (const { os, arch, ext } of ALL_TARGETS) {
  const key = `${os}-${arch}`;
  if (shaMap[key]) {
    orderedShaMap[key] = shaMap[key];
    continue;
  }
  const p = path.join(DIST_BIN, `clanker-drive-${key}${ext}`);
  if (fs.existsSync(p)) {
    orderedShaMap[key] = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  }
}

const skillMd = skillFiles["SKILL.md"];
const bundleSource = `// GENERATED by scripts/build-release.mjs — do not edit by hand.

export const DRIVE_VERSION = ${version};

export const BINARY_SHA256: Record<string, string> = ${JSON.stringify(orderedShaMap, null, 2)};

export const SKILL_MD = ${JSON.stringify(skillMd)};

export const SKILL_FILES: Record<string, string> = ${JSON.stringify(skillFiles, null, 2)};
`;

fs.writeFileSync(BUNDLE_OUT, bundleSource);
console.log(
  `Built clanker-drive v${version} (${Object.keys(orderedShaMap).join(", ")}) -> worker/src/bundle.ts`,
);

// dist/ is the Static Assets root: keep the npm library output (dist/worker, from build:lib) out of it.
fs.writeFileSync(path.join(DIST, ".assetsignore"), "worker/\n");

if (!skipUi) {
  const { build } = await import("vite");
  await build({ root: WEB_DIR, configFile: path.join(WEB_DIR, "vite.config.ts"), logLevel: "warn" });
  console.log("Built web UI -> dist/ui/");
}

#!/usr/bin/env node
// Packs `clanker-drive` and `@clanker-drive/web` the way `npm publish` would, installs both tarballs into a
// throwaway host app (shaped like clanker-drive-cloud), and checks that the host can use them:
//   - TypeScript resolves every export it imports, without allowImportingTsExtensions;
//   - "clanker-drive/auth" runs under plain Node (WebCrypto only);
//   - Vite + Tailwind 4 build the host, with theme.css imported and the package's classes picked up
//     through `@source "../node_modules/@clanker-drive/web/dist"`.
// Needs network access for the host's own dependencies. Pass --keep to leave the temp directory behind.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const keep = process.argv.includes("--keep");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
// Under `npm run`, npm hands its settings to children as npm_config_* (such as this repo's allowScripts),
// which a nested npm in another project refuses or misapplies: run every command without them.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_(config|package|lifecycle)_/i.test(k)));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const webPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "web", "package.json"), "utf8"));
if (rootPkg.version !== webPkg.version) {
  throw new Error(`clanker-drive is ${rootPkg.version} but @clanker-drive/web is ${webPkg.version}: release them together`);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-drive-packages-"));
try {
  // Build first (prepack's job when publishing), so pack's JSON report is all that reaches stdout.
  execFileSync(npm, ["run", "build:lib", "--workspaces", "--include-workspace-root"], { cwd: ROOT, env, stdio: "inherit" });
  const packed = JSON.parse(
    run(npm, ["pack", "--json", "--ignore-scripts", "--pack-destination", dir, "--workspaces", "--include-workspace-root"], ROOT),
  );
  const tarball = (name) => {
    const p = packed.find((x) => x.name === name);
    if (!p) throw new Error(`npm pack did not produce ${name}`);
    return `file:./${p.filename}`;
  };
  for (const p of packed) {
    const files = p.files.map((f) => f.path);
    console.log(`${p.name}@${p.version}: ${files.length} files, ${(p.size / 1024).toFixed(0)} kB packed`);
    const stray = files.filter((f) => /(^|\/)(src|tests?|node_modules)\//.test(f) && !f.startsWith("dist/"));
    if (stray.length) throw new Error(`${p.name} would publish ${stray.join(", ")}`);
  }

  const dev = webPkg.devDependencies;
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "host",
        private: true,
        type: "module",
        dependencies: {
          "clanker-drive": tarball("clanker-drive"),
          "@clanker-drive/web": tarball("@clanker-drive/web"),
          react: dev.react,
          "react-dom": dev["react-dom"],
          "react-router-dom": dev["react-router-dom"],
          "@tanstack/react-query": dev["@tanstack/react-query"],
          "lucide-react": dev["lucide-react"],
        },
        devDependencies: {
          "@cloudflare/workers-types": rootPkg.devDependencies["@cloudflare/workers-types"],
          "@types/react": dev["@types/react"],
          "@types/react-dom": dev["@types/react-dom"],
          "@vitejs/plugin-react": dev["@vitejs/plugin-react"],
          "@tailwindcss/vite": dev["@tailwindcss/vite"],
          tailwindcss: dev.tailwindcss,
          typescript: dev.typescript,
          vite: dev.vite,
        },
      },
      null,
      2,
    ),
  );
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const strict = {
    target: "es2022",
    module: "es2022",
    moduleResolution: "bundler",
    strict: true,
    noEmit: true,
    isolatedModules: true,
    verbatimModuleSyntax: true,
    skipLibCheck: false,
  };
  write("worker/tsconfig.json", JSON.stringify({ compilerOptions: { ...strict, lib: ["es2023"], types: ["@cloudflare/workers-types"] }, include: ["*.ts"] }));
  write(
    "worker/index.ts",
    `import { ClankerDriveDO, createDriveHandler, runDriveMaintenance, sha256Hex, timingSafeEqual, canonicalizePathPrefixes, DriveError, type DoResult, type DriveEnv } from "clanker-drive/worker";
import { LoginChallenges, clientIp, clientKey, ipDisplayPrefix, isIpv6Key, verifyAuthenticationResponse, verifyRegistrationResponse, base64UrlEncode, type LoginChallengeKeyStore } from "clanker-drive/auth";
import { normalizePath } from "clanker-drive/paths";
const keys: LoginChallengeKeyStore = { readKey: async () => null, insertKeyIfMissing: async () => {} };
export const used = [ClankerDriveDO, createDriveHandler, runDriveMaintenance, sha256Hex, timingSafeEqual, canonicalizePathPrefixes, DriveError, new LoginChallenges(keys), clientIp, clientKey, ipDisplayPrefix, isIpv6Key, verifyAuthenticationResponse, verifyRegistrationResponse, base64UrlEncode, normalizePath];
export type T = [DoResult<unknown>, DriveEnv];
`,
  );
  write(
    "web/tsconfig.json",
    JSON.stringify({ compilerOptions: { ...strict, lib: ["es2023", "DOM", "DOM.Iterable"], jsx: "react-jsx", types: ["vite/client"] }, include: ["src"] }),
  );
  write(
    "web/src/main.tsx",
    `import "./index.css";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { ActivityPage, ApiError, BrowserPage, DriveUiProvider, FilePage, type DriveApi } from "@clanker-drive/web";
declare const api: DriveApi;
const pages = [ActivityPage, FilePage, ApiError];
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={new QueryClient()}>
    <BrowserRouter>
      <DriveUiProvider api={api} basePath="/drives/x" driveName="x" canWrite>
        <BrowserPage />
      </DriveUiProvider>
    </BrowserRouter>
  </QueryClientProvider>,
);
export { pages };
`,
  );
  write(
    "web/src/index.css",
    `@import "tailwindcss";\n@import "@clanker-drive/web/theme.css";\n@source "../../node_modules/@clanker-drive/web/dist";\n`,
  );
  write("web/index.html", `<!doctype html><div id="root"></div><script type="module" src="/src/main.tsx"></script>\n`);
  write(
    "web/vite.config.ts",
    `import { defineConfig } from "vite";\nimport react from "@vitejs/plugin-react";\nimport tailwindcss from "@tailwindcss/vite";\nexport default defineConfig({ plugins: [react(), tailwindcss()], logLevel: "warn" });\n`,
  );

  console.log("Installing the packed tarballs into a host app…");
  run(npm, ["install", "--no-audit", "--no-fund", "--loglevel=error"], dir);

  const tsc = path.join(dir, "node_modules", "typescript", "bin", "tsc");
  run(process.execPath, [tsc, "-p", "worker"], dir);
  run(process.execPath, [tsc, "-p", "web"], dir);
  console.log("TypeScript: clanker-drive/worker, /auth, /paths and @clanker-drive/web resolve and typecheck");

  const authCheck = `
    import { LoginChallenges, clientKey } from "clanker-drive/auth";
    let key = null;
    const c = new LoginChallenges({ readKey: async () => key, insertKeyIfMissing: async (k) => { key ??= k; } });
    const now = Date.now();
    if (!(await c.check(await c.issue(now), now))) throw new Error("challenge round trip failed");
    if (clientKey("2001:db8::1") !== "2001:db8:0:0::/64") throw new Error("clientKey");
  `;
  run(process.execPath, ["--input-type=module", "-e", authCheck], dir);
  console.log("Node: clanker-drive/auth imports and runs");

  run(process.execPath, [path.join(dir, "node_modules", "vite", "bin", "vite.js"), "build"], path.join(dir, "web"));
  const assets = path.join(dir, "web", "dist", "assets");
  const css = fs.readdirSync(assets).filter((f) => f.endsWith(".css")).map((f) => fs.readFileSync(path.join(assets, f), "utf8")).join("");
  // A theme token from theme.css, and a utility only the package's pages use.
  if (!css.includes("--line-strong")) throw new Error("theme.css was not included in the host's CSS");
  if (!css.includes(".space-y-1\\.5")) throw new Error("Tailwind did not pick up classes from @clanker-drive/web/dist");
  console.log("Vite + Tailwind: host app builds with theme.css and the package's classes");
} finally {
  if (keep) console.log(`Kept ${dir}`);
  else fs.rmSync(dir, { recursive: true, force: true });
}

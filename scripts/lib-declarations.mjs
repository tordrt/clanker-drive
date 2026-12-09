// Shared by the npm library builds (scripts/build-lib.mjs, web/scripts/finish-lib.mjs).
import fs from "node:fs";
import path from "node:path";

// tsc keeps the source's relative ".ts"/".tsx"/".d.ts" specifiers in the .d.ts files it writes. Hosts without
// allowImportingTsExtensions can't follow those, so point them at ".js", which resolves to the .d.ts beside it.
const SPECIFIER = /(\bfrom\s+|\bimport\s*\(\s*)(["'])(\.{1,2}\/[^"']+?)(?:\.d)?\.tsx?\2/g;

export function rewriteDeclarationSpecifiers(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) rewriteDeclarationSpecifiers(full);
    else if (entry.name.endsWith(".d.ts")) {
      const src = fs.readFileSync(full, "utf8");
      const out = src.replace(SPECIFIER, (_, lead, q, spec) => `${lead}${q}${spec}.js${q}`);
      if (out !== src) fs.writeFileSync(full, out);
    }
  }
}

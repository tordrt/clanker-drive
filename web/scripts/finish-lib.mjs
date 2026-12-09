// Last step of `npm run build:lib`: ships theme.css beside the Vite build and fixes the declarations' imports.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rewriteDeclarationSpecifiers } from "../../scripts/lib-declarations.mjs";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(WEB, "dist");

fs.copyFileSync(path.join(WEB, "src", "styles", "theme.css"), path.join(DIST, "theme.css"));
rewriteDeclarationSpecifiers(DIST);

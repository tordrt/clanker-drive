import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The published @clanker-drive/web package (`npm run build:lib`): the shared pages and the DriveApi
// contract as ES modules in dist/, with react, react-router-dom, @tanstack/react-query and lucide-react
// left to the host app (peer dependencies). Hosts style it with Tailwind 4 scanning dist/ plus theme.css.
const peers = ["react", "react-dom", "react-router-dom", "@tanstack/react-query", "lucide-react"];

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    copyPublicDir: false,
    sourcemap: true,
    minify: false,
    lib: {
      entry: "src/index.ts",
      formats: ["es"],
      fileName: "index",
    },
    rollupOptions: {
      external: (id) => peers.some((p) => id === p || id.startsWith(`${p}/`)),
    },
  },
});

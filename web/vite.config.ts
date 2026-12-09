import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// The self-hosted app is served by the core Worker at /ui (see worker/src/lib.ts).
export default defineConfig({
  base: "/ui/",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "../dist/ui",
    emptyOutDir: true,
    // No inline <script>/<style>: the Worker serves /ui with script-src 'self'.
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
  },
  server: {
    // `npm run dev:ui`: hot-reload the UI against a local `npm run dev` Worker. Open http://localhost:5173/ui
    // (passkeys need a domain name, not 127.0.0.1); on loopback the Worker accepts the dev server's Origin.
    proxy: Object.fromEntries(["/v1", "/d", "/auth", "/oauth"].map((p) => [p, "http://127.0.0.1:8787"])),
  },
});

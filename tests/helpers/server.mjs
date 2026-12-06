// Starts a real local Worker + SQLite Durable Object via `wrangler dev` (workerd),
// with an isolated persistence dir, and returns a tiny HTTP client.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const RW = "test-rw-token-0123456789";
export const RO = "test-ro-token-0123456789";
export const TOKENS = JSON.stringify({
  [RW]: { label: "test-writer", scope: "rw" },
  [RO]: { label: "test-reader", scope: "ro" },
});

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export async function startServer({ config = "wrangler.toml" } = {}) {
  const port = await freePort();
  const persist = mkdtempSync(join(tmpdir(), "kb-test-"));
  const child = spawn(
    join(ROOT, "node_modules/.bin/wrangler"),
    ["dev", "-c", join(ROOT, config), "--port", String(port), "--ip", "127.0.0.1", "--persist-to", persist,
     "--var", `KB_TOKENS:${TOKENS}`, "--test-scheduled", "--log-level", "warn", "--show-interactive-dev-session=false"],
    { cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } },
  );
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      await fetch(url + "/");
      break;
    } catch {
      if (child.exitCode != null || Date.now() > deadline) throw new Error("wrangler dev failed to start:\n" + log);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const stop = async () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
    rmSync(persist, { recursive: true, force: true });
  };

  async function req(method, path, { token = RW, body, query } = {}) {
    const u = new URL(url + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    const res = await fetch(u, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }
  return { url, port, stop, req, log: () => log };
}

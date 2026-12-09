// Public web UI at /ui (built by `npm run build:ui` into dist/ui/, served via Workers Static Assets).
// The UI is static JS: no drive data is served here. The app sends the user's bearer token itself.

export const UI_PREFIX = "/ui";

/** Locked down: same-origin scripts/styles/fonts/XHR only, no inline script, images also from blob:/data: for previews. */
export const UI_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

// Vite emits content-hashed files flat under /ui/assets/. Anything else under /ui is an app route.
const UI_ASSET_RE = /^\/ui\/assets\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isUiPath(pathname: string): boolean {
  return pathname === UI_PREFIX || pathname.startsWith(`${UI_PREFIX}/`);
}

function uiHeaders(base: Headers | undefined, cacheControl: string): Headers {
  const h = new Headers();
  const ct = base?.get("Content-Type");
  if (ct) h.set("Content-Type", ct);
  const etag = base?.get("ETag");
  if (etag) h.set("ETag", etag);
  h.set("Cache-Control", cacheControl);
  h.set("Content-Security-Policy", UI_CSP);
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "no-referrer");
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  return h;
}

function plain(status: number, body: string, extra?: Record<string, string>): Response {
  const h = uiHeaders(undefined, "no-store");
  h.set("Content-Type", "text/plain; charset=utf-8");
  for (const [k, v] of Object.entries(extra ?? {})) h.set(k, v);
  return new Response(body, { status, headers: h });
}

/**
 * Serves /ui (redirect), /ui/assets/<hashed file>, and index.html for every other /ui/* path
 * (SPA fallback). Only files under dist/ui/ are reachable: the asset path is never taken from
 * anything but the validated pathname.
 */
export async function serveUi(request: Request, assets: Fetcher | undefined, pathname: string): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return plain(405, "method not allowed", { Allow: "GET, HEAD" });
  }
  const url = new URL(request.url);
  if (pathname === UI_PREFIX) {
    const h = uiHeaders(undefined, "no-store");
    h.set("Location", `${UI_PREFIX}/${url.search}`);
    return new Response(null, { status: 308, headers: h });
  }
  if (!assets) return plain(503, "web UI assets binding is not configured");

  const isAsset = UI_ASSET_RE.test(pathname);
  const assetUrl = new URL(isAsset ? pathname : `${UI_PREFIX}/index.html`, url.origin);
  const fwd = new Headers();
  const inm = request.headers.get("If-None-Match");
  if (inm) fwd.set("If-None-Match", inm);
  const resp = await assets.fetch(new Request(assetUrl.toString(), { method, headers: fwd }));

  if (resp.status === 304) {
    return new Response(null, { status: 304, headers: uiHeaders(resp.headers, isAsset ? "public, max-age=31536000, immutable" : "no-cache") });
  }
  if (!resp.ok) {
    await resp.body?.cancel();
    return isAsset ? plain(404, "not found") : plain(503, "web UI is not built: run `npm run build:ui`");
  }
  const headers = uiHeaders(resp.headers, isAsset ? "public, max-age=31536000, immutable" : "no-cache");
  return new Response(method === "HEAD" ? null : resp.body, { status: 200, headers });
}

// Which origin and WebAuthn RP ID this drive answers for, and the cookie / CSRF rules built on them.
// Pure; shared by the Worker (cookie auth on /v1) and the Durable Object (/auth routes).

export interface OriginEnv {
  /** Optional, e.g. "https://drive.example.com": pin the web origin (custom domains, proxies). */
  CLANKER_DRIVE_ORIGIN?: string;
  /** Optional WebAuthn RP ID, e.g. "example.com": must be the origin's host or a parent domain of it. */
  CLANKER_DRIVE_RP_ID?: string;
}

export interface RelyingParty {
  /** Origins whose requests (and WebAuthn clientData) we accept. */
  origins: Set<string>;
  /** The origin to put in links we hand out (verification URLs). localhost for loopback IPs. */
  origin: string;
  rpId: string;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function pinnedOrigin(env: OriginEnv): URL | null {
  const raw = env.CLANKER_DRIVE_ORIGIN?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) return null;
    return u;
  } catch {
    return null;
  }
}

/**
 * The origin comes from the request host unless CLANKER_DRIVE_ORIGIN pins it. Requests to a
 * loopback host (wrangler dev) always use their own origin so local testing works with the pin set.
 */
export function relyingParty(request: Request, env: OriginEnv): RelyingParty {
  const reqUrl = new URL(request.url);
  const pinned = isLoopbackHost(reqUrl.hostname) ? null : pinnedOrigin(env);
  const base = pinned ?? reqUrl;
  const host = base.hostname;
  let rpId = host;
  const override = env.CLANKER_DRIVE_RP_ID?.trim().toLowerCase();
  if (override && (host === override || host.endsWith(`.${override}`)) && !isLoopbackHost(reqUrl.hostname)) {
    rpId = override;
  }
  // WebAuthn has no RP ID for an IP address, so links handed out by a drive reached at 127.0.0.1 / [::1]
  // (e.g. `clanker-drive login --url http://127.0.0.1:8787`) send the approver to localhost instead.
  // The RP ID is localhost for every loopback request (pages must be opened on localhost to use passkeys).
  let linkOrigin = base.origin;
  if (!pinned && (reqUrl.hostname === "127.0.0.1" || reqUrl.hostname === "[::1]")) {
    const u = new URL(reqUrl.origin);
    u.hostname = "localhost";
    linkOrigin = u.origin;
    rpId = "localhost";
  }
  const origins = new Set([base.origin]);
  // Local development only: the Vite dev server (`npm run dev:ui`) proxies to the Worker from another
  // localhost port. Browsers mark a different-port page as same-site, so the Sec-Fetch-Site check
  // still refuses other local pages; the dev server's own requests arrive as same-origin.
  if (isLoopbackHost(reqUrl.hostname)) {
    const o = request.headers.get("Origin");
    if (o && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(o)) origins.add(o);
  }
  return { origins, origin: linkOrigin, rpId };
}

export function isSecureRequest(request: Request): boolean {
  return new URL(request.url).protocol === "https:";
}

/** __Host- prefix on HTTPS (no Domain, Path=/, Secure). Plain name on http://localhost dev. */
export function sessionCookieName(request: Request): string {
  return isSecureRequest(request) ? "__Host-cd_session" : "cd_session";
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  let found: string | null = null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    if (found !== null) return null; // Duplicate cookie names: ambiguous (cookie tossing), refuse.
    found = part.slice(i + 1).trim();
  }
  return found && /^[A-Za-z0-9_-]{20,128}$/.test(found) ? found : null;
}

export function sessionCookie(request: Request, value: string, maxAgeS: number): string {
  const attrs = [`${sessionCookieName(request)}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeS}`];
  if (isSecureRequest(request)) attrs.push("Secure");
  return attrs.join("; ");
}

export function clearSessionCookie(request: Request): string {
  return sessionCookie(request, "", 0);
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

/**
 * CSRF check for requests that ride on the session cookie.
 *
 * - Unsafe methods need an Origin header equal to our origin. Browsers send Origin on every
 *   cross-origin request and on every same-origin non-GET fetch, so a missing Origin means
 *   "not a browser fetch from our page" and is refused.
 * - Any method: a Sec-Fetch-Site other than same-origin (or "none" for a typed-in GET) is refused,
 *   so another site can't even make the browser load /v1 data with the cookie attached.
 *
 * Returns null when allowed, or a short reason.
 */
export function cookieRequestRejection(request: Request, rp: RelyingParty): string | null {
  const method = request.method.toUpperCase();
  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null && site !== "same-origin" && !(site === "none" && SAFE_METHODS.has(method))) {
    return "cross-site request rejected";
  }
  if (SAFE_METHODS.has(method)) {
    const origin = request.headers.get("Origin");
    if (origin !== null && !rp.origins.has(origin)) return "cross-origin request rejected";
    return null;
  }
  const origin = request.headers.get("Origin");
  if (origin === null || !rp.origins.has(origin)) return "cross-origin request rejected";
  return null;
}

// HTTP API for signing in to a self-hosted drive. Runs inside the "main" Durable Object, which owns
// the auth tables, so check-then-act steps (single-use challenges and codes) can't race.
//
//   GET    /auth/state                      setup needed? signed in as whom?
//   POST   /auth/token                      admin token (CLANKER_DRIVE_TOKENS, rw) → session: first setup + recovery
//   POST   /auth/passkey/login/options|verify
//   POST   /auth/logout
//   GET    /auth/passkeys                   ┐
//   POST   /auth/passkeys/register/options  │ session required
//   POST   /auth/passkeys/register/verify   │
//   DELETE /auth/passkeys/:id               │
//   GET    /auth/sessions, DELETE /auth/sessions/:id
//   GET    /auth/devices,  DELETE /auth/devices/:id
//   PATCH  /auth/me                         ┘
//   POST   /auth/device/start | poll        a new browser asks to be signed in
//   GET    /auth/device/lookup?code=        ┐ session required: what's asking,
//   POST   /auth/device/approve | deny      ┘ then approve or deny it
//   POST   /oauth/device/code | token       RFC 8628 device flow for `clanker-drive login`
//   POST   /v1/auth/logout                  CLI revokes its own device token
//
// Browser endpoints only accept requests whose Origin is this drive's origin. Responses are never cached.

import { authenticate, parseTokens } from "../auth.ts";
import {
  clearSessionCookie,
  relyingParty,
  readCookie,
  sessionCookie,
  sessionCookieName,
  type OriginEnv,
  type RelyingParty,
} from "./origin.ts";
import {
  AuthError,
  AuthStore,
  DEVICE_TOKEN_PREFIX,
  SESSION_TTL_MS,
  CHALLENGE_TTL_MS,
  clientKey,
  sha256Hex,
  type ClientInfo,
  type CredentialPrincipal,
  type DeviceRequestView,
} from "./store.ts";
import {
  base64UrlEncode,
  SUPPORTED_PUBKEY_ALGS,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  WebAuthnError,
  type AuthenticationCredentialJSON,
  type RegistrationCredentialJSON,
} from "./webauthn.ts";

export interface AuthRoutesEnv extends OriginEnv {
  CLANKER_DRIVE_TOKENS?: string;
}

export interface AuthRoutesContext {
  store: AuthStore;
  env: AuthRoutesEnv;
  now?: () => number;
  /** Close hibernated WebSockets authenticated with these token hashes (revocation). */
  closeSockets?: (tokenHashes: string[]) => void;
}

const MAX_BODY_BYTES = 64 * 1024;
const RP_NAME = "clanker-drive";

const MIN = 60 * 1000;
const LIMITS = {
  tokenLogin: { limit: 10, windowMs: 15 * MIN },
  passkeyOptions: { limit: 60, windowMs: MIN },
  passkeyVerify: { limit: 30, windowMs: MIN },
  deviceStart: { limit: 10, windowMs: 10 * MIN },
  devicePoll: { limit: 120, windowMs: MIN },
  deviceApprove: { limit: 30, windowMs: 10 * MIN },
  passkeyRegister: { limit: 20, windowMs: 10 * MIN },
};

export function isAuthRoute(pathname: string): boolean {
  return pathname.startsWith("/auth/") || pathname.startsWith("/oauth/device/") || pathname === "/v1/auth/logout";
}

function headers(extra?: Record<string, string>): Headers {
  const h = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  for (const [k, v] of Object.entries(extra ?? {})) h.set(k, v);
  return h;
}

function json(data: unknown, status = 200, extra?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), { status, headers: headers(extra) });
}

function err(status: number, code: string, message: string, extra?: Record<string, string>): Response {
  return json({ error: { code, message } }, status, extra);
}

function oauthErr(code: string, status = 400): Response {
  return json({ error: code }, status);
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const len = Number(request.headers.get("Content-Length") ?? "0");
  if (len > MAX_BODY_BYTES) throw new AuthError(413, "payload_too_large", "request body too large");
  // Stream with a cap: a body without Content-Length is never buffered past MAX_BODY_BYTES.
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new AuthError(413, "payload_too_large", "request body too large");
      }
      chunks.push(value);
    }
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) buf.set(c, (off += c.byteLength) - c.byteLength);
  const text = new TextDecoder().decode(buf);
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    throw new AuthError(400, "invalid_json", "request body must be a JSON object");
  }
}

export function clientInfo(request: Request): ClientInfo {
  return {
    userAgent: request.headers.get("User-Agent") ?? undefined,
    // CF-Connecting-IP is set by Cloudflare's edge and can't be supplied by the client there.
    ip: request.headers.get("CF-Connecting-IP") ?? undefined,
    country: request.headers.get("CF-IPCountry") ?? undefined,
  };
}

/** "Firefox on Linux" from a User-Agent, for naming a browser that asks to sign in. */
export function describeUserAgent(ua: string | null | undefined): string {
  if (!ua) return "Browser";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua) || /Chromium\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Browser";
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /CrOS/.test(ua)
          ? "ChromeOS"
          : /Mac OS X|Macintosh/.test(ua)
            ? "macOS"
            : /Windows/.test(ua)
              ? "Windows"
              : /Linux/.test(ua)
                ? "Linux"
                : "";
  return os ? `${browser} on ${os}` : browser;
}

function randomChallenge(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

function requestView(v: DeviceRequestView) {
  return {
    user_code: v.userCode,
    kind: v.kind,
    device_name: v.deviceName,
    device_os: v.deviceOs,
    device_arch: v.deviceArch,
    cli_version: v.cliVersion,
    user_agent: v.userAgent,
    ip: v.ip,
    country: v.country,
    created_at: v.createdAt,
    expires_at: v.expiresAt,
  };
}

interface SessionCtx {
  principal: CredentialPrincipal;
  hash: string;
}

export async function handleAuthRequest(request: Request, ctx: AuthRoutesContext): Promise<Response> {
  try {
    return await route(request, ctx);
  } catch (e) {
    if (e instanceof AuthError) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/oauth/")) return oauthErr(e.code === "slow_down" ? "slow_down" : e.code, e.status === 429 ? 429 : 400);
      return err(e.status, e.code, e.message);
    }
    throw e;
  }
}

async function route(request: Request, ctx: AuthRoutesContext): Promise<Response> {
  const { store, env } = ctx;
  const now = ctx.now ?? Date.now;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const rp = relyingParty(request, env);
  const client = clientInfo(request);
  const ipKey = clientKey(client.ip);
  const limit = (name: keyof typeof LIMITS, key: string) => {
    const l = LIMITS[name];
    if (!store.hit(`${name}:${key}`, l.limit, l.windowMs, now())) {
      throw new AuthError(429, "rate_limited", "too many attempts; wait a few minutes and try again");
    }
  };

  // --- CLI (no cookies; not a browser endpoint, but refuse cross-origin browser calls) ------------
  if (path.startsWith("/oauth/device/") || path === "/v1/auth/logout") {
    const origin = request.headers.get("Origin");
    if (origin !== null && !rp.origins.has(origin)) return err(403, "forbidden_origin", "cross-origin request rejected");
    const fetchSite = request.headers.get("Sec-Fetch-Site");
    if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") {
      return err(403, "forbidden_origin", "cross-site request rejected");
    }
    if (method !== "POST") return err(405, "method_not_allowed", "use POST");
    if (path === "/oauth/device/code") return cliDeviceCode(request, ctx, rp, client, limit, ipKey, now);
    if (path === "/oauth/device/token") return cliDeviceToken(request, ctx, limit, ipKey, now);
    if (path === "/v1/auth/logout") return cliLogout(request, ctx);
    return err(404, "not_found", "not found");
  }

  // --- Browser endpoints: same-origin only -------------------------------------------------------
  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null && site !== "same-origin" && !(site === "none" && method === "GET")) {
    return err(403, "forbidden_origin", "cross-site request rejected");
  }
  if (method !== "GET" && method !== "HEAD") {
    const origin = request.headers.get("Origin");
    if (origin === null || !rp.origins.has(origin)) return err(403, "forbidden_origin", "cross-origin request rejected");
  }

  const session = await currentSession(request, store, now());
  const needSession = (): SessionCtx => {
    if (!session) throw new AuthError(401, "unauthorized", "sign in first");
    return session;
  };

  if (method === "GET" && path === "/auth/state") {
    // Setup is only for the very first visit. Once an owner exists, a signed-out browser gets every way
    // in (passkey, another device, admin token), even if no passkey has been added yet.
    const setupNeeded = store.getOwner() === null;
    if (!session) return json({ setup_needed: setupNeeded, signed_in: false });
    const person = store.getPerson(session.principal.personId)!;
    return json({
      setup_needed: setupNeeded,
      signed_in: true,
      person: { id: person.id, name: person.name, scope: person.scope, is_owner: person.isOwner },
      passkey_count: store.passkeyCount(person.id),
      session_id: session.principal.id,
    });
  }

  if (method === "POST" && path === "/auth/token") {
    limit("tokenLogin", ipKey);
    const body = await readBody(request);
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const p = token ? await authenticate(`Bearer ${token}`, parseTokens(env.CLANKER_DRIVE_TOKENS)) : null;
    if (!p || p.scope !== "rw") {
      return err(401, "invalid_token", "That isn't a read-write token from CLANKER_DRIVE_TOKENS.");
    }
    const owner = store.ensureOwner(typeof body.name === "string" ? body.name : null, now());
    return startSession(request, store, owner.id, "admin_token", client, now());
  }

  if (method === "POST" && path === "/auth/logout") {
    if (session) store.deleteSessionByHash(session.hash);
    return json({ signed_out: true }, 200, { "Set-Cookie": clearSessionCookie(request) });
  }

  if (method === "POST" && path === "/auth/passkey/login/options") {
    limit("passkeyOptions", ipKey);
    const challenge = await store.issueLoginChallenge(now());
    return json({
      // The challenge is self-contained (MACed, with its expiry); challenge_id is kept for the client.
      challenge_id: challenge,
      options: { challenge, rpId: rp.rpId, timeout: CHALLENGE_TTL_MS, userVerification: "required", allowCredentials: [] },
    });
  }

  if (method === "POST" && path === "/auth/passkey/login/verify") {
    limit("passkeyVerify", ipKey);
    const body = await readBody(request);
    const credential = body.credential as AuthenticationCredentialJSON | undefined;
    const challenge = body.challenge_id;
    if (typeof challenge !== "string" || !(await store.checkLoginChallenge(challenge, now()))) {
      return err(401, "invalid_challenge", "This sign-in attempt expired. Try again.");
    }
    const challengeHash = await sha256Hex(challenge);
    const fail = () => err(401, "passkey_failed", "That passkey wasn't accepted.");
    if (!credential || typeof credential.id !== "string" || !credential.id) return fail();
    const passkey = store.findPasskeyByCredentialId(credential.id);
    if (!passkey) return fail();
    let verified;
    try {
      verified = await verifyAuthenticationResponse({
        credential,
        expectedChallenge: challenge,
        expectedOrigins: rp.origins,
        expectedRpId: rp.rpId,
        expectedUserHandle: base64UrlEncode(new TextEncoder().encode(passkey.personId)),
        stored: {
          credentialId: passkey.credentialId,
          publicKeyJwk: passkey.publicKeyJwk,
          algorithm: passkey.algorithm,
          signCount: passkey.signCount,
        },
      });
    } catch {
      return fail();
    }
    // Single use, recorded only now that a real passkey signed it (and synchronously with the counter update).
    if (!store.markLoginChallengeUsed(challenge, challengeHash, now())) {
      return err(401, "invalid_challenge", "This sign-in attempt was already used. Try again.");
    }
    if (!store.recordPasskeyUse(passkey.id, passkey.signCount, { signCount: verified.newSignCount, backupEligible: verified.backupEligible, backedUp: verified.backedUp }, now())) {
      return fail();
    }
    return startSession(request, store, passkey.personId, "passkey", client, now());
  }

  if (method === "GET" && path === "/auth/passkeys") {
    const s = needSession();
    return json({
      passkeys: store.listPasskeys(s.principal.personId).map((p) => ({
        id: p.id,
        name: p.name,
        backed_up: p.backedUp,
        created_at: p.createdAt,
        last_used_at: p.lastUsedAt,
      })),
    });
  }

  if (method === "POST" && path === "/auth/passkeys/register/options") {
    const s = needSession();
    limit("passkeyRegister", s.principal.personId);
    const person = store.getPerson(s.principal.personId)!;
    const existing = store.listPasskeys(person.id);
    const challenge = randomChallenge();
    const challengeId = store.createChallenge("registration", challenge, person.id, now());
    return json({
      challenge_id: challengeId,
      options: {
        challenge,
        rp: { name: RP_NAME, id: rp.rpId },
        user: { id: base64UrlEncode(new TextEncoder().encode(person.id)), name: person.name, displayName: person.name },
        pubKeyCredParams: SUPPORTED_PUBKEY_ALGS,
        timeout: CHALLENGE_TTL_MS,
        attestation: "none",
        excludeCredentials: existing.map((p) => ({
          id: p.credentialId,
          type: "public-key",
          ...(p.transports.length ? { transports: p.transports } : {}),
        })),
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      },
    });
  }

  if (method === "POST" && path === "/auth/passkeys/register/verify") {
    const s = needSession();
    limit("passkeyRegister", s.principal.personId);
    const body = await readBody(request);
    const challenge = store.consumeChallenge(body.challenge_id, "registration", s.principal.personId, now());
    if (!challenge) return err(400, "invalid_challenge", "This registration expired. Try again.");
    let verified;
    try {
      verified = await verifyRegistrationResponse({
        credential: body.credential as RegistrationCredentialJSON,
        expectedChallenge: challenge,
        expectedOrigins: rp.origins,
        expectedRpId: rp.rpId,
      });
    } catch (e) {
      return err(400, e instanceof WebAuthnError ? e.code : "registration_failed", "The passkey couldn't be verified.");
    }
    const pk = store.addPasskey(s.principal.personId, { ...verified, name: body.name }, now());
    return json({ id: pk.id, name: pk.name, backed_up: pk.backedUp, created_at: pk.createdAt, last_used_at: null }, 201);
  }

  const passkeyMatch = /^\/auth\/passkeys\/([a-z0-9_]{1,64})$/.exec(path);
  if (method === "DELETE" && passkeyMatch) {
    const s = needSession();
    if (!store.deletePasskey(s.principal.personId, passkeyMatch[1])) return err(404, "not_found", "passkey not found");
    return json({ deleted: true });
  }

  if (method === "GET" && path === "/auth/sessions") {
    const s = needSession();
    return json({
      sessions: store.listSessions(s.principal.personId, now()).map((x) => ({
        id: x.id,
        method: x.method,
        device: describeUserAgent(x.userAgent),
        user_agent: x.userAgent,
        ip: x.ip,
        country: x.country,
        created_at: x.createdAt,
        last_used_at: x.lastUsedAt,
        expires_at: x.expiresAt,
        current: x.id === s.principal.id,
      })),
    });
  }

  const sessionMatch = /^\/auth\/sessions\/([a-z0-9_]{1,64})$/.exec(path);
  if (method === "DELETE" && sessionMatch) {
    const s = needSession();
    if (!store.deleteSession(s.principal.personId, sessionMatch[1])) return err(404, "not_found", "session not found");
    const current = sessionMatch[1] === s.principal.id;
    return json({ deleted: true, current }, 200, current ? { "Set-Cookie": clearSessionCookie(request) } : undefined);
  }

  if (method === "GET" && path === "/auth/devices") {
    const s = needSession();
    return json({
      devices: store.listDeviceTokens(s.principal.personId).map((d) => ({
        id: d.id,
        name: d.name,
        device_os: d.deviceOs,
        device_arch: d.deviceArch,
        cli_version: d.cliVersion,
        ip: d.ip,
        country: d.country,
        created_at: d.createdAt,
        last_used_at: d.lastUsedAt,
      })),
    });
  }

  const deviceMatch = /^\/auth\/devices\/([a-z0-9_]{1,64})$/.exec(path);
  if (method === "DELETE" && deviceMatch) {
    const s = needSession();
    const hash = store.revokeDeviceToken(s.principal.personId, deviceMatch[1]);
    if (!hash) return err(404, "not_found", "device not found");
    ctx.closeSockets?.([hash]);
    return json({ revoked: true });
  }

  if (method === "PATCH" && path === "/auth/me") {
    const s = needSession();
    const body = await readBody(request);
    const p = store.renamePerson(s.principal.personId, typeof body.name === "string" ? body.name : "");
    return json({ person: { id: p.id, name: p.name, scope: p.scope, is_owner: p.isOwner } });
  }

  // --- Sign in from another device (browser side) -------------------------------------------------
  if (method === "POST" && path === "/auth/device/start") {
    limit("deviceStart", ipKey);
    const started = await store.startDeviceRequest({ kind: "browser", deviceName: describeUserAgent(client.userAgent) }, client, now());
    const verificationUri = `${rp.origin}/ui/device`;
    return json({
      device_code: started.deviceCode,
      user_code: started.userCode,
      verification_uri: verificationUri,
      expires_in: started.expiresIn,
      interval: started.interval,
    });
  }

  if (method === "POST" && path === "/auth/device/poll") {
    limit("devicePoll", ipKey);
    const body = await readBody(request);
    const res = await store.pollDeviceRequest(body.device_code, "browser", now());
    if (res.status !== "approved") return json({ status: res.status });
    if (!store.getPerson(res.personId)) return json({ status: "expired" });
    return startSession(request, store, res.personId, "device_approval", client, now(), { status: "approved" });
  }

  if (method === "GET" && path === "/auth/device/lookup") {
    const s = needSession();
    limit("deviceApprove", s.principal.id);
    const v = store.lookupDeviceRequest(url.searchParams.get("code"), now());
    if (!v) return err(404, "not_found", "No sign-in request with that code is waiting. Codes expire after 10 minutes and work once.");
    return json({ request: requestView(v), you: { ip: client.ip ?? null, country: client.country ?? null } });
  }

  if (method === "POST" && (path === "/auth/device/approve" || path === "/auth/device/deny")) {
    const s = needSession();
    limit("deviceApprove", s.principal.id);
    const body = await readBody(request);
    if (path === "/auth/device/deny") {
      if (!store.denyDeviceRequest(body.user_code, now())) return err(404, "not_found", "That request is no longer waiting.");
      return json({ denied: true });
    }
    const v = store.approveDeviceRequest(body.user_code, s.principal.personId, now());
    if (!v) return err(404, "not_found", "That request is no longer waiting. Codes expire after 10 minutes and work once.");
    return json({ approved: true, request: requestView(v) });
  }

  return err(404, "not_found", "not found");
}

async function currentSession(request: Request, store: AuthStore, now: number): Promise<SessionCtx | null> {
  const raw = readCookie(request, sessionCookieName(request));
  if (!raw) return null;
  const hash = await sha256Hex(raw);
  const principal = store.lookupCredential("session", hash, now);
  return principal ? { principal, hash } : null;
}

async function startSession(
  request: Request,
  store: AuthStore,
  personId: string,
  method: "passkey" | "admin_token" | "device_approval",
  client: ClientInfo,
  now: number,
  body?: Record<string, unknown>,
): Promise<Response> {
  // A fresh random value on every sign-in (no fixation); the old session, if any, is ended.
  const old = readCookie(request, sessionCookieName(request));
  if (old) store.deleteSessionByHash(await sha256Hex(old));
  const s = await store.createSession(personId, method, client, now);
  const person = store.getPerson(personId)!;
  return json(
    body ?? { signed_in: true, person: { id: person.id, name: person.name, scope: person.scope, is_owner: person.isOwner } },
    200,
    { "Set-Cookie": sessionCookie(request, s.token, Math.floor(SESSION_TTL_MS / 1000)) },
  );
}

async function cliDeviceCode(
  request: Request,
  ctx: AuthRoutesContext,
  rp: RelyingParty,
  client: ClientInfo,
  limit: (name: keyof typeof LIMITS, key: string) => void,
  ipKey: string,
  now: () => number,
): Promise<Response> {
  try {
    limit("deviceStart", ipKey);
  } catch {
    return oauthErr("slow_down", 429);
  }
  const body = await readBody(request).catch(() => ({}) as Record<string, unknown>);
  const started = await ctx.store.startDeviceRequest(
    {
      kind: "cli",
      deviceName: typeof body.device_name === "string" ? body.device_name : "clanker-drive CLI",
      deviceOs: typeof body.device_os === "string" ? body.device_os : undefined,
      deviceArch: typeof body.device_arch === "string" ? body.device_arch : undefined,
      cliVersion: typeof body.cli_version === "string" ? body.cli_version : undefined,
    },
    client,
    now(),
  );
  const verificationUri = `${rp.origin}/ui/device`;
  return json({
    device_code: started.deviceCode,
    user_code: started.userCode,
    verification_uri: verificationUri,
    verification_uri_complete: `${verificationUri}?code=${encodeURIComponent(started.userCode)}`,
    expires_in: started.expiresIn,
    interval: started.interval,
  });
}

async function cliDeviceToken(
  request: Request,
  ctx: AuthRoutesContext,
  limit: (name: keyof typeof LIMITS, key: string) => void,
  ipKey: string,
  now: () => number,
): Promise<Response> {
  try {
    limit("devicePoll", ipKey);
  } catch {
    return oauthErr("slow_down", 429);
  }
  const body = await readBody(request).catch(() => ({}) as Record<string, unknown>);
  if (typeof body.device_code !== "string" || !body.device_code) return oauthErr("invalid_request");
  const res = await ctx.store.pollDeviceRequest(body.device_code, "cli", now());
  switch (res.status) {
    case "pending":
      return oauthErr("authorization_pending");
    case "slow_down":
      return oauthErr("slow_down");
    case "denied":
      return oauthErr("access_denied");
    case "expired":
      return oauthErr("expired_token");
  }
  if (!ctx.store.getPerson(res.personId)) return oauthErr("expired_token");
  const issued = await ctx.store.issueDeviceToken(res.personId, res.request, now());
  return json({
    access_token: issued.token,
    token_type: "Bearer",
    // The URL the CLI used: a drive-scoped token for this one drive (the CLI's classic single-drive flow).
    drive_url: new URL(request.url).origin,
    device_id: issued.id,
  });
}

async function cliLogout(request: Request, ctx: AuthRoutesContext): Promise<Response> {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("Authorization") ?? "");
  if (!m) return err(401, "unauthorized", "missing bearer token");
  if (!m[1].startsWith(DEVICE_TOKEN_PREFIX)) {
    return err(400, "not_revocable", "only tokens issued by `clanker-drive login` can be revoked here; edit CLANKER_DRIVE_TOKENS for the others");
  }
  const hash = await sha256Hex(m[1]);
  if (!ctx.store.revokeDeviceTokenByHash(hash)) return err(401, "unauthorized", "invalid bearer token");
  ctx.closeSockets?.([hash]);
  return json({ revoked: true });
}

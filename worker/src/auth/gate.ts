// Which credential a request to the self-hosted Worker may use. Pure; unit-tested.
//
// - An Authorization header always wins and is the only thing looked at when present
//   (CLI, daemon, MCP clients, scripts). Bearer auth is unchanged.
// - The session cookie is accepted only on /v1/* data routes, never on /v1/ws, /mcp, /bin,
//   /install or /skill, and only for same-origin requests (see cookieRequestRejection).

import { cookieRequestRejection, readCookie, relyingParty, sessionCookieName, type OriginEnv } from "./origin.ts";

export type RequestCredential =
  | { kind: "bearer"; token: string }
  | { kind: "session"; value: string }
  | { kind: "none" }
  | { kind: "reject"; status: number; code: string; message: string };

export function cookieAllowedPath(pathname: string): boolean {
  return pathname.startsWith("/v1/") && pathname !== "/v1/ws";
}

export function requestCredential(request: Request, env: OriginEnv): RequestCredential {
  const authz = request.headers.get("Authorization");
  if (authz !== null) {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(authz);
    return m ? { kind: "bearer", token: m[1] } : { kind: "none" };
  }
  const pathname = new URL(request.url).pathname;
  if (!cookieAllowedPath(pathname)) return { kind: "none" };
  const value = readCookie(request, sessionCookieName(request));
  if (!value) return { kind: "none" };
  const why = cookieRequestRejection(request, relyingParty(request, env));
  if (why) return { kind: "reject", status: 403, code: "forbidden_origin", message: why };
  return { kind: "session", value };
}

// The self-hosted app's login: a bearer token kept in sessionStorage (cleared when the tab closes).

export interface Session {
  /** Drive API base: "" for same origin, or a same-origin path prefix such as "/d/main". */
  baseUrl: string;
  token: string;
}

const KEY = "clanker-drive.session";

export function loadSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<Session>;
    return typeof s.token === "string" && s.token ? { token: s.token, baseUrl: typeof s.baseUrl === "string" ? s.baseUrl : "" } : null;
  } catch {
    return null;
  }
}

export function saveSession(s: Session) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // Private mode / storage disabled: the session lives only in memory for this page load.
  }
}

export function clearSession() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}

/**
 * Turns the "Drive URL" field into an API base. The page's CSP only allows requests to its own
 * origin, so another origin is rejected up front with a clear message instead of a blocked fetch.
 */
export function resolveDriveUrl(input: string, origin: string): { ok: true; baseUrl: string } | { ok: false; message: string } {
  const trimmed = input.trim();
  if (!trimmed) return { ok: true, baseUrl: "" };
  let u: URL;
  try {
    u = new URL(trimmed, origin);
  } catch {
    return { ok: false, message: "That isn't a valid URL." };
  }
  if (u.origin !== origin) {
    return { ok: false, message: `This page can only reach the drive that serves it (${origin}). Open /ui on the other drive instead.` };
  }
  return { ok: true, baseUrl: u.pathname.replace(/\/+$/, "") };
}

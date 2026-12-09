// Client for the self-hosted sign-in API (/auth/*). Same-origin fetches that carry the HttpOnly session
// cookie; the page never sees the cookie or any long-lived token. Plain TS, unit-testable under Node.

import { ApiError } from "../api/types.ts";
import type { PasskeyCreationOptionsJSON, PasskeyRequestOptionsJSON } from "../lib/webauthn.ts";

export interface Person {
  id: string;
  name: string;
  scope: "ro" | "rw";
  is_owner: boolean;
}

export type AuthState =
  | { setup_needed: boolean; signed_in: false }
  | { setup_needed: boolean; signed_in: true; person: Person; passkey_count: number; session_id: string };

export interface PasskeyInfo {
  id: string;
  name: string;
  backed_up: boolean;
  created_at: number;
  last_used_at: number | null;
}

export interface SessionInfo {
  id: string;
  method: "passkey" | "admin_token" | "device_approval";
  device: string;
  user_agent: string | null;
  ip: string | null;
  country: string | null;
  created_at: number;
  last_used_at: number | null;
  expires_at: number;
  current: boolean;
}

export interface DeviceInfo {
  id: string;
  name: string;
  device_os: string | null;
  device_arch: string | null;
  cli_version: string | null;
  ip: string | null;
  country: string | null;
  created_at: number;
  last_used_at: number | null;
}

export interface SignInRequest {
  user_code: string;
  kind: "browser" | "cli";
  device_name: string;
  device_os: string | null;
  device_arch: string | null;
  cli_version: string | null;
  user_agent: string | null;
  ip: string | null;
  country: string | null;
  created_at: number;
  expires_at: number;
}

export interface DeviceStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export type DevicePoll = { status: "pending" | "slow_down" | "denied" | "expired" | "approved" };

export function createAuthApi(doFetch: typeof fetch = (i, init) => fetch(i, init)) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const resp = await doFetch(path, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
    });
    const data = (await resp.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
    if (!resp.ok) throw new ApiError(resp.status, data.error?.code ?? "error", data.error?.message ?? `HTTP ${resp.status}`);
    return data as T;
  }
  return {
    state: () => call<AuthState>("GET", "/auth/state"),
    /** First setup and recovery: trade an admin token for a session. The token is not kept anywhere. */
    tokenLogin: (token: string, name?: string) => call<{ signed_in: true; person: Person }>("POST", "/auth/token", { token, name }),
    logout: () => call<{ signed_out: true }>("POST", "/auth/logout"),
    passkeyLoginOptions: () => call<{ challenge_id: string; options: PasskeyRequestOptionsJSON }>("POST", "/auth/passkey/login/options"),
    passkeyLoginVerify: (challengeId: string, credential: unknown) =>
      call<{ signed_in: true; person: Person }>("POST", "/auth/passkey/login/verify", { challenge_id: challengeId, credential }),
    listPasskeys: () => call<{ passkeys: PasskeyInfo[] }>("GET", "/auth/passkeys"),
    passkeyRegisterOptions: () => call<{ challenge_id: string; options: PasskeyCreationOptionsJSON }>("POST", "/auth/passkeys/register/options"),
    passkeyRegisterVerify: (challengeId: string, name: string, credential: unknown) =>
      call<PasskeyInfo>("POST", "/auth/passkeys/register/verify", { challenge_id: challengeId, name, credential }),
    deletePasskey: (id: string) => call<{ deleted: true }>("DELETE", `/auth/passkeys/${encodeURIComponent(id)}`),
    listSessions: () => call<{ sessions: SessionInfo[] }>("GET", "/auth/sessions"),
    deleteSession: (id: string) => call<{ deleted: true; current: boolean }>("DELETE", `/auth/sessions/${encodeURIComponent(id)}`),
    listDevices: () => call<{ devices: DeviceInfo[] }>("GET", "/auth/devices"),
    revokeDevice: (id: string) => call<{ revoked: true }>("DELETE", `/auth/devices/${encodeURIComponent(id)}`),
    rename: (name: string) => call<{ person: Person }>("PATCH", "/auth/me", { name }),
    deviceStart: () => call<DeviceStart>("POST", "/auth/device/start"),
    devicePoll: (deviceCode: string) => call<DevicePoll>("POST", "/auth/device/poll", { device_code: deviceCode }),
    deviceLookup: (code: string) =>
      call<{ request: SignInRequest; you: { ip: string | null; country: string | null } }>("GET", `/auth/device/lookup?code=${encodeURIComponent(code)}`),
    deviceApprove: (code: string) => call<{ approved: true }>("POST", "/auth/device/approve", { user_code: code }),
    deviceDeny: (code: string) => call<{ denied: true }>("POST", "/auth/device/deny", { user_code: code }),
  };
}

export type AuthApi = ReturnType<typeof createAuthApi>;
export const authApi = createAuthApi();

/** A short default name for a passkey made on this device ("Mac", "iPhone", …). */
export function defaultPasskeyName(ua: string): string {
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
  if (/Android/i.test(ua)) return "Android";
  if (/Windows/i.test(ua)) return "Windows";
  if (/CrOS/i.test(ua)) return "ChromeOS";
  if (/Linux/i.test(ua)) return "Linux";
  return "Passkey";
}

/** "abcd efgh" → "ABCD-EFGH" once 8 code symbols are typed; null until then. */
export function completeCode(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[^0-9A-Z]/g, "");
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : null;
}

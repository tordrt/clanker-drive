// DriveApi over clanker-drive core's REST API (/v1/*, or /d/:driveId/v1/*): a bearer token, or the
// self-hosted /ui session cookie when no token is given.
// Plain TS with no DOM-only imports so it can be unit-tested under Node.

import {
  ApiError,
  type ActivityResult,
  type DriveApi,
  type FileList,
  type FileRecord,
  type HistoryResult,
  type SearchResult,
} from "./types.ts";

export interface HttpDriveApiOptions {
  /** Origin (and optional path prefix) of the drive Worker. Empty string = same origin. */
  baseUrl?: string;
  /** Bearer token. Omit to ride on the same-origin session cookie (the self-hosted /ui app). */
  token?: string;
  /** Address one drive explicitly via /d/:driveId (multi-drive deployments). */
  driveId?: string;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
}

export interface DriveHealth {
  scope: "ro" | "rw";
  latest_seq: number;
  live_files: number;
  total_bytes: number;
}

export interface HttpDriveApi extends DriveApi {
  /** Validates the token and returns its scope; also primes canWrite(). */
  health(): Promise<DriveHealth>;
  activity(opts?: { before?: number; limit?: number }): Promise<ActivityResult>;
  canWrite(): Promise<boolean>;
}

export function createHttpDriveApi(opts: HttpDriveApiOptions): HttpDriveApi {
  const doFetch = opts.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const base = (opts.baseUrl ?? "").replace(/\/+$/, "") + (opts.driveId ? `/d/${encodeURIComponent(opts.driveId)}` : "");
  const authHeader = opts.token ? `Bearer ${opts.token}` : null;
  let healthPromise: Promise<DriveHealth> | null = null;

  function url(path: string, params: Record<string, string | number | undefined> = {}): string {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
    const q = qs.toString();
    return `${base}${path}${q ? `?${q}` : ""}`;
  }

  async function request(u: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (authHeader) headers.set("Authorization", authHeader);
    if (init.body) headers.set("Content-Type", "application/json");
    // A bearer token never travels with cookies; cookie mode only ever sends them to this origin.
    const credentials: RequestCredentials = authHeader ? "omit" : "same-origin";
    const resp = await doFetch(u, { ...init, headers, credentials, cache: "no-store" });
    if (!resp.ok) {
      const data = (await resp.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      throw new ApiError(resp.status, data.error?.code ?? "error", data.error?.message ?? `HTTP ${resp.status}`);
    }
    return resp;
  }

  async function json<T>(u: string, init?: RequestInit): Promise<T> {
    return (await (await request(u, init)).json()) as T;
  }

  const api: HttpDriveApi = {
    health() {
      healthPromise ??= json<DriveHealth>(url("/v1/health")).catch((err) => {
        healthPromise = null;
        throw err;
      });
      return healthPromise;
    },

    async canWrite() {
      return (await api.health()).scope === "rw";
    },

    listFiles(prefix) {
      return json<FileList>(url("/v1/files", { prefix }));
    },

    getFile(path) {
      return json<FileRecord>(url("/v1/file", { path }));
    },

    async fetchRaw(path, seq) {
      const u = seq === undefined ? url("/v1/file", { path, raw: 1 }) : url("/v1/history", { path, seq, raw: 1 });
      return (await request(u)).blob();
    },

    search(q, prefix) {
      return json<SearchResult>(url("/v1/search", { q, prefix }));
    },

    history(path, seq) {
      return json<HistoryResult>(url("/v1/history", { path, seq }));
    },

    async restore(path, seq) {
      const rec = await json<FileRecord>(url("/v1/restore"), { method: "POST", body: JSON.stringify({ path, seq }) });
      return rec;
    },

    activity({ before, limit = 50 } = {}) {
      return json<ActivityResult>(url("/v1/activity", { before, limit }));
    },
  };
  return api;
}

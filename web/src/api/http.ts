// DriveApi over clanker-drive core's bearer-token REST API (/v1/*, or /d/:driveId/v1/*).
// Plain TS with no DOM-only imports so it can be unit-tested under Node.

import {
  ApiError,
  type ActivityEntry,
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
  token: string;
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

interface ChangesResponse {
  changes: FileRecord[];
  latest_seq: number;
  has_more: boolean;
}

const CHANGES_PAGE = 500;
const ACTIVITY_MAX_ROUNDS = 12;

export function createHttpDriveApi(opts: HttpDriveApiOptions): HttpDriveApi {
  const doFetch = opts.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const base = (opts.baseUrl ?? "").replace(/\/+$/, "") + (opts.driveId ? `/d/${encodeURIComponent(opts.driveId)}` : "");
  const authHeader = `Bearer ${opts.token}`;
  let healthPromise: Promise<DriveHealth> | null = null;

  function url(path: string, params: Record<string, string | number | undefined> = {}): string {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
    const q = qs.toString();
    return `${base}${path}${q ? `?${q}` : ""}`;
  }

  async function request(u: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", authHeader);
    if (init.body) headers.set("Content-Type", "application/json");
    const resp = await doFetch(u, { ...init, headers, credentials: "omit", cache: "no-store" });
    if (!resp.ok) {
      const data = (await resp.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      throw new ApiError(resp.status, data.error?.code ?? "error", data.error?.message ?? `HTTP ${resp.status}`);
    }
    return resp;
  }

  async function json<T>(u: string, init?: RequestInit): Promise<T> {
    return (await (await request(u, init)).json()) as T;
  }

  /** Changes with since < seq < until, oldest first. */
  async function changesBetween(since: number, until: number): Promise<FileRecord[]> {
    const out: FileRecord[] = [];
    let cursor = since;
    for (;;) {
      const page = await json<ChangesResponse>(url("/v1/changes", { since: cursor, limit: CHANGES_PAGE }));
      for (const c of page.changes) {
        if (c.seq >= until) return out;
        out.push(c);
      }
      if (!page.has_more || page.changes.length === 0) return out;
      cursor = page.changes[page.changes.length - 1].seq;
    }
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

    /**
     * /v1/changes is a forward cursor over each path's latest change. Walk backwards from `before`
     * in widening seq windows until `limit` entries are found or the start of the drive is reached.
     */
    async activity({ before, limit = 50 } = {}) {
      let until = before ?? (await api.health()).latest_seq + 1;
      const found: ActivityEntry[] = [];
      let span = Math.max(limit * 4, 64);
      for (let round = 0; round < ACTIVITY_MAX_ROUNDS && until > 1 && found.length <= limit; round++) {
        const since = Math.max(0, until - 1 - span);
        const chunk = await changesBetween(since, until);
        for (let i = chunk.length - 1; i >= 0; i--) {
          const c = chunk[i];
          found.push({
            seq: c.seq,
            path: c.path,
            deleted: Boolean(c.deleted),
            size: c.size,
            updated_at: c.updated_at,
            updated_by: c.updated_by,
          });
        }
        until = since + 1;
        span *= 2;
      }
      const entries = found.slice(0, limit);
      const more = found.length > limit || until > 1;
      return { entries, next: more && entries.length > 0 ? entries[entries.length - 1].seq : null };
    },
  };
  return api;
}

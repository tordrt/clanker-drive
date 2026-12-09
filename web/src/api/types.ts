// The backend contract the shared pages talk to. Core implements it over the bearer-token
// REST API (./http.ts); clanker-drive-cloud can implement it over its own session API.

export type StorageKind = "inline" | "r2";

export interface FileMeta {
  path: string;
  hash: string;
  size: number;
  seq: number;
  storage: StorageKind;
  content_type: string;
  updated_at: string;
  updated_by: string;
}

/** A file or a stored version. `content` is the text for inline files; for R2-stored files it is not the real bytes. */
export interface FileRecord extends FileMeta {
  content: string;
  deleted?: boolean;
}

export interface SearchHit {
  path: string;
  seq: number;
  size: number;
  storage: StorageKind;
  content_type: string;
  updated_at: string;
  snippet: string;
}

export interface VersionSummary {
  seq: number;
  hash: string;
  size: number;
  deleted: boolean;
  storage: StorageKind;
  content_type: string;
  updated_at: string;
  updated_by: string;
}

export interface FileList {
  count: number;
  latest_seq: number;
  files: FileMeta[];
}

export interface SearchResult {
  query: string;
  mode: string;
  hits: SearchHit[];
}

export interface HistoryResult {
  path: string;
  /** Present when listing (no seq): newest first. */
  versions?: VersionSummary[];
  /** Present when one version was asked for. */
  version?: FileRecord;
}

/** One entry of the activity feed: the latest change to a path. */
export interface ActivityEntry {
  seq: number;
  path: string;
  deleted: boolean;
  size: number;
  updated_at: string;
  updated_by: string;
}

export interface ActivityResult {
  entries: ActivityEntry[];
  /** Pass as `before` to load older entries; null when there is nothing older. */
  next: number | null;
}

export interface DriveInfo {
  id: string;
  name: string;
}

export interface DriveApi {
  listFiles(prefix?: string): Promise<FileList>;
  getFile(path: string): Promise<FileRecord>;
  /** The file's real bytes; with `seq`, the bytes of that stored version. Sent with auth, so it works for private drives. */
  fetchRaw(path: string, seq?: number): Promise<Blob>;
  search(q: string, prefix?: string): Promise<SearchResult>;
  history(path: string, seq?: number): Promise<HistoryResult>;
  restore(path: string, seq: number): Promise<FileRecord>;
  /** Recent changes, newest first. Optional: pages hide the Activity view when it is missing. */
  activity?(opts?: { before?: number; limit?: number }): Promise<ActivityResult>;
  listDrives?(): Promise<DriveInfo[]>;
  /** False for read-only access: restore is hidden. Defaults to true when missing. */
  canWrite?(): boolean | Promise<boolean>;
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

# Drive export format (v1)

`clanker-drive export <dir>` writes a drive and its full retained history to a directory. The
format is the same for a self-hosted drive and for Clanker Drive Cloud. It holds everything an
import needs to rebuild the history faithfully: every retained version of every path, deletes
included, in original seq order, with original times, authors, sizes and SHA-256 hashes, plus
each distinct file content stored once.

This document is the contract between the exporter (the Go CLI, `cli/internal/export`), the server
API it reads (`GET /v1/export/versions`), and any importer.

## Layout

```text
<dir>/
  manifest.json            what was exported, from where, and how far
  versions.ndjson          one JSON object per version, ascending seq
  blobs/<aa>/<sha256>      file bytes, named by their lowercase hex SHA-256; <aa> = first 2 chars
```

The export may also contain `.lock` (keeps two exports from running in the same directory at
once) and `.partial/` (downloads in progress, gone when a run finishes). Readers ignore both.

The directory can be archived as-is (`tar`, `zip`) for transport. Nothing in the format depends on
file timestamps or permissions.

## `manifest.json`

```json
{
  "format": "clanker-drive-export",
  "format_version": 1,
  "source": {
    "url": "https://clanker-drive.example.workers.dev",
    "drive_id": "main",
    "path_prefixes": ["notes/"]
  },
  "exporter": "clanker-drive CLI v5",
  "created_at": "2026-12-09T18:00:00.000Z",
  "updated_at": "2026-12-09T18:02:13.512Z",
  "complete": true,
  "through_seq": 48213,
  "version_count": 31877,
  "blob_count": 9120,
  "blob_bytes": 734003200,
  "versions_bytes": 7340032
}
```

| Field | Meaning |
|---|---|
| `format`, `format_version` | Always `"clanker-drive-export"` and `1` for this document. |
| `source.url` | Server the export was read from. |
| `source.drive_id` | The server's id for the drive (`"main"` on a self-hosted Worker). |
| `source.path_prefixes` | Present only when the token was path-scoped: the export holds only paths under these lowercase prefixes. Absent means the whole drive. |
| `created_at`, `updated_at` | When the first run started and the last run committed (ISO 8601, UTC). |
| `complete` | `true` when, at `updated_at`, every retained version up to the drive's latest seq was exported. `false` means a run was interrupted: rerun the export before importing. |
| `through_seq` | Every retained version with `seq <= through_seq` is in `versions.ndjson`. When `complete`, this is the drive's latest seq at `updated_at`. |
| `version_count` | Lines in `versions.ndjson`. |
| `blob_count`, `blob_bytes` | Distinct blobs referenced by `versions.ndjson`, and their total size. |
| `versions_bytes` | Bytes of `versions.ndjson` covered by this manifest. The exporter uses it to discard a half-written tail after a crash. Importers can ignore it. |

Readers must ignore fields they do not know.

## `versions.ndjson`

UTF-8, one JSON object per line, each line ending in `\n`, in strictly ascending `seq`.

```json
{"seq":1,"path":"notes/todo.md","op":"put","sha256":"8f43…","size":10,"content_type":"text/markdown; charset=utf-8","updated_at":"2026-11-02T09:14:03.120Z","updated_by":"laptop"}
{"seq":2,"path":"media/logo.png","op":"put","sha256":"c0ff…","size":48213,"content_type":"image/png","updated_at":"2026-11-02T09:15:44.001Z","updated_by":"laptop"}
{"seq":3,"path":"notes/todo.md","op":"delete","size":0,"updated_at":"2026-11-03T12:00:00.000Z","updated_by":"agent"}
```

| Field | Meaning |
|---|---|
| `seq` | The version's original drive-wide sequence number. |
| `path` | The path as stored: NFC, `/`-separated, original case. |
| `op` | `"put"`: the path holds these bytes from this seq on. `"delete"`: the path was deleted (a tombstone). |
| `sha256` | `put` only. Lowercase hex SHA-256 of the bytes; the blob is `blobs/<sha256[0:2]>/<sha256>`. |
| `size` | Byte length of the content (`0` for `delete`). |
| `content_type` | `put` only. The stored media type. Text written through the text API has a `text/*` type and is UTF-8. |
| `updated_at` | When the server committed this version (ISO 8601, UTC, millisecond precision). |
| `updated_by` | Who wrote it: the token label, device name or account actor the server recorded. |

What the history looks like:

- **Edits**, including `patch`, are `put`s of the whole new content.
- **Renames** (`mv`) are two consecutive seqs at the same `updated_at`: a `delete` at the old path,
  then a `put` of the same `sha256` at the new path.
- **Restores** are a `put` of the old version's bytes at a new seq.
- **Case-only renames** are a `delete` then a `put` of paths that differ only in case.

`seq` values are unique and increasing, but not necessarily contiguous. Gaps appear where:

- the server pruned old versions under its retention policy (self-hosted defaults: versions older
  than 30 days beyond the newest 50 per path, and at most 200 per path; a host can also cap the
  total bytes of history). The latest version of every path is always kept, so the live state is
  always complete, but the oldest `put` in the export may not be the one that created the path;
- `source.path_prefixes` excludes other paths' versions.

## Blobs

`blobs/<aa>/<sha256>` holds the exact bytes whose SHA-256 is `<sha256>`. A blob is stored once,
however many versions or paths reference it. The exporter verifies every blob's hash and size
before writing it; `clanker-drive export <dir> --verify` re-hashes all of them and fetches again
any that are missing or damaged.

## Importing (for implementers)

An import rebuilds a drive by replaying `versions.ndjson` in order:

1. Refuse an export whose `format` or `format_version` you do not support, or whose
   `complete` is `false`.
2. Before trusting a blob, check that its SHA-256 matches its name and its length matches `size`.
3. Apply each line in `seq` order: `put` sets the path's content (by `sha256`), `content_type`,
   `updated_at` and `updated_by`; `delete` makes it a tombstone. Keep the original `seq`,
   `updated_at` and `updated_by` on the version record instead of the import time and actor.
4. The live drive is each path's last line: `put` means live, `delete` means deleted. The source
   server enforced case-insensitive uniqueness of live paths after every version, so replaying
   in order never produces two live paths that differ only by case.
5. Original seqs can be kept as-is only in an empty target drive whose seq counter then continues
   from `through_seq`. Importing into a drive that already has history means assigning new seqs
   in the same order and recording the mapping.

## What is not exported

Tokens, users, passkeys, sessions, devices, drive settings, upload sessions and other drive
metadata. Synced files such as `.clankerignore` are ordinary paths and are included.

## Server API: `GET /v1/export/versions`

The exporter reads the history from this endpoint. It is available to `ro` and `rw` tokens.

```http
GET /v1/export/versions?after=<seq>&limit=<n>&max_bytes=<bytes>
```

| Parameter | Default | Meaning |
|---|---|---|
| `after` | `0` | Return versions with `seq > after`. |
| `limit` | `500` (max `1000`) | At most this many versions. |
| `max_bytes` | 4 MiB (max 16 MiB) | Budget for inline content in the page. At least one version is always returned. |

```json
{
  "format": "clanker-drive-export",
  "format_version": 1,
  "drive_id": "main",
  "path_prefixes": ["notes/"],
  "versions": [
    {"seq": 7, "path": "notes/a.md", "deleted": false, "hash": "…", "size": 3, "content_type": "text/plain; charset=utf-8",
     "storage": "inline", "updated_at": "…", "updated_by": "laptop", "content": "one"},
    {"seq": 9, "path": "notes/b.png", "deleted": false, "hash": "…", "size": 48213, "content_type": "image/png",
     "storage": "r2", "updated_at": "…", "updated_by": "laptop"}
  ],
  "next_after": 9,
  "has_more": true,
  "latest_seq": 48213
}
```

- `versions` are in ascending seq. Delete tombstones have `deleted: true`, `hash: ""`, `size: 0`.
- Inline (text) versions carry their `content`; its UTF-8 bytes hash to `hash`. Other versions
  (`storage: "r2"`) are fetched by hash from `GET /v1/blob/<hash>`, or from a presigned R2 URL via
  `POST /v1/blob/<hash>/presign-get` where the server has R2 S3 credentials (`501` otherwise).
- Pass `next_after` as the next `after`. Every version with `seq <= next_after` has been
  considered, so cursors are safe to persist and resume from. When `has_more` is `false`, the page
  ends the history as of `latest_seq`.
- A page examines at most 5,000 versions, so a path-scoped token on a large drive may get pages
  with few or no versions and `has_more: true`; keep paging.
- `path_prefixes` is present for path-scoped tokens, which see only versions under their prefixes,
  and blob reads are scoped the same way. A token never sees another drive's versions.

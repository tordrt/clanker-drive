// Stateless Streamable HTTP MCP (Model Context Protocol) server for clanker-drive.
// Pure TypeScript (zero runtime dependencies); unit-testable with a mock McpBackend.

import type { Principal, Scope } from "./auth.ts";

export type McpPrincipal = Principal & { actor?: string };
import type { DoResult, FileMeta, FileRecord, SearchHit, VersionSummary } from "./drive-do.ts";

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const MAX_R2_TEXT_READ_BYTES = 2 * 1024 * 1024; // 2 MiB max inline text read from R2
export const MAX_BATCH_SIZE = 20;
const MAX_BATCH_R2_TEXT_BYTES = 4 * 1024 * 1024; // 4 MiB cumulative R2 text reads per batch

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
    additionalProperties?: boolean;
  };
  annotations?: McpToolAnnotations;
}

interface InternalToolDef extends McpToolDefinition {
  scope: Scope;
}

const TOOL_DEFS: readonly InternalToolDef[] = [
  {
    name: "drive_list",
    scope: "ro",
    description: "List live files in clanker-drive, optionally filtered by a path prefix (e.g. 'notes/' or 'projects/alpha/').",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Optional path prefix filter (e.g. 'notes/')." },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "List Drive Files",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "drive_search",
    scope: "ro",
    description: "Full-text search across Markdown/text notes (and path search for binary/R2 files).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text." },
        prefix: { type: "string", description: "Optional path prefix filter." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max results (default 20, max 100)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: {
      title: "Search Drive",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "drive_read",
    scope: "ro",
    description: "Read a file's metadata and text content by path. Returns seq for optimistic concurrency (base_seq).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path in the drive (e.g. 'notes/todo.md')." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: {
      title: "Read Drive File",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "drive_history",
    scope: "ro",
    description: "List historical versions of a file, or read a specific historical snapshot when seq is provided.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        seq: { type: "integer", minimum: 1, description: "Optional version sequence number to read a specific snapshot." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: {
      title: "File Version History",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "drive_health",
    scope: "ro",
    description: "Get clanker-drive health, file/version counts, storage usage, and server capabilities.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: "Drive Health",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "drive_write",
    scope: "rw",
    description: "Create or replace a UTF-8 text/Markdown file in clanker-drive. Pass base_seq for optimistic concurrency.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path (e.g. 'notes/meeting.md')." },
        content: { type: "string", description: "Full UTF-8 text content of the file." },
        content_type: { type: "string", description: "Optional MIME type (default 'text/markdown; charset=utf-8')." },
        base_seq: { type: "integer", minimum: 0, description: "Optional expected current seq (0 to require file does not exist)." },
        force: { type: "boolean", description: "Overwrite without checking base_seq." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    annotations: {
      title: "Write Drive File",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "drive_patch",
    scope: "rw",
    description: "Edit an existing text file by replacing a unique exact substring (old_str) with new_str.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        old_str: { type: "string", description: "Exact substring to replace (must occur exactly once in the file)." },
        new_str: { type: "string", description: "Replacement text." },
        base_seq: { type: "integer", minimum: 0, description: "Optional expected current seq for optimistic concurrency." },
      },
      required: ["path", "old_str", "new_str"],
      additionalProperties: false,
    },
    annotations: {
      title: "Patch Drive File",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "drive_delete",
    scope: "rw",
    description: "Soft-delete a file (creates a tombstone; previous versions remain recoverable via drive_history and drive_restore).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path to delete." },
        base_seq: { type: "integer", minimum: 0, description: "Optional expected current seq." },
        force: { type: "boolean", description: "Delete without checking base_seq." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: {
      title: "Delete Drive File",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "drive_move",
    scope: "rw",
    description: "Atomically rename or move a file (supports case-only renames).",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Current relative file path." },
        to: { type: "string", description: "Destination relative file path." },
        base_seq: { type: "integer", minimum: 0, description: "Optional expected current seq of the source file." },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    annotations: {
      title: "Move Drive File",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "drive_restore",
    scope: "rw",
    description: "Restore a file to a previous historical version (or undelete it) using a seq from drive_history.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        seq: { type: "integer", minimum: 1, description: "Historical version seq to restore." },
      },
      required: ["path", "seq"],
      additionalProperties: false,
    },
    annotations: {
      title: "Restore Drive File",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

const TOOLS_BY_NAME = new Map<string, InternalToolDef>(TOOL_DEFS.map((t) => [t.name, t]));

export function listToolsForScope(scope: Scope): McpToolDefinition[] {
  return TOOL_DEFS.filter((t) => scope === "rw" || t.scope === "ro").map(({ scope: _s, ...pub }) => pub);
}

export interface McpBackend {
  listFiles(opts: { prefix?: string }): Promise<DoResult<{ count: number; latest_seq: number; files: FileMeta[] }>>;
  search(opts: {
    q: string;
    prefix?: string;
    limit?: number;
  }): Promise<DoResult<{ query: string; mode: "fts" | "like"; hits: SearchHit[] }>>;
  getFile(opts: { path: string }): Promise<DoResult<FileRecord>>;
  readR2Text?(blobKey: string, maxBytes: number): Promise<string | null>;
  history(opts: {
    path: string;
    seq?: number;
  }): Promise<DoResult<{ path: string; versions?: VersionSummary[]; version?: FileRecord }>>;
  health(): Promise<DoResult<Record<string, unknown>>>;
  putFile(opts: {
    path: string;
    content: string;
    contentType?: string;
    baseSeq?: number;
    force?: boolean;
    actor: string;
  }): Promise<DoResult<FileRecord & { unchanged?: boolean }>>;
  patchFile(opts: {
    path: string;
    oldStr: string;
    newStr: string;
    baseSeq?: number;
    actor: string;
  }): Promise<DoResult<FileRecord & { unchanged?: boolean }>>;
  deleteFile(opts: {
    path: string;
    baseSeq?: number;
    force?: boolean;
    actor: string;
  }): Promise<DoResult<{ path: string; seq: number; deleted: true; unchanged?: boolean }>>;
  moveFile(opts: {
    from: string;
    to: string;
    baseSeq?: number;
    actor: string;
  }): Promise<DoResult<{ from: string; to: string; file: FileRecord }>>;
  restoreFile(opts: { path: string; seq: number; actor: string }): Promise<DoResult<FileRecord>>;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface ToolCallResult {
  content: [{ type: "text"; text: string }];
  isError?: boolean;
}

function okText(text: string): ToolCallResult {
  return { content: [{ type: "text", text }] };
}

function errText(code: string, message: string, details?: Record<string, unknown>): ToolCallResult {
  const suffix = details && Object.keys(details).length > 0 ? `\n${JSON.stringify(details)}` : "";
  return { content: [{ type: "text", text: `Error (${code}): ${message}${suffix}` }], isError: true };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseOptionalNonNegInt(v: unknown, name: string): { ok: true; value?: number } | { ok: false; error: ToolCallResult } {
  if (v === undefined || v === null) return { ok: true, value: undefined };
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
    return { ok: false, error: errText("invalid_arguments", `'${name}' must be a non-negative integer`) };
  }
  return { ok: true, value: v };
}

function parseRequiredString(v: unknown, name: string): { ok: true; value: string } | { ok: false; error: ToolCallResult } {
  if (typeof v !== "string") {
    return { ok: false, error: errText("invalid_arguments", `'${name}' must be a string`) };
  }
  return { ok: true, value: v };
}

export function isTextLikeContentType(ct: string | undefined): boolean {
  if (!ct) return true;
  const mime = ct.split(";")[0].trim().toLowerCase();
  if (mime.startsWith("text/")) return true;
  return (
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "application/toml" ||
    mime === "application/x-sh" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  );
}

async function formatFileRecordForRead(
  rec: FileRecord,
  backend: McpBackend,
  r2Budget?: { remainingBytes: number },
): Promise<string> {
  const header =
    `Path: ${rec.path}\n` +
    `Seq: ${rec.seq} | Size: ${rec.size} | Updated: ${rec.updated_at} | Storage: ${rec.storage} | Content-Type: ${rec.content_type}`;

  if (rec.deleted) {
    return `${header}\n\n[Deleted tombstone — this version represents a deletion.]`;
  }

  if (rec.storage === "inline") {
    return `${header}\n\n${rec.content}`;
  }

  if (rec.size <= MAX_R2_TEXT_READ_BYTES && isTextLikeContentType(rec.content_type)) {
    if (r2Budget && rec.size > r2Budget.remainingBytes) {
      return `${header}\n\n[R2-backed file (${rec.size} bytes, sha256=${rec.hash}); skipped inline read due to batch size budget.]`;
    }
    if (rec.blob_key && backend.readR2Text) {
      const text = await backend.readR2Text(rec.blob_key, MAX_R2_TEXT_READ_BYTES);
      if (text !== null) {
        if (r2Budget) r2Budget.remainingBytes -= rec.size;
        return `${header}\n\n${text}`;
      }
    }
    return `${header}\n\n[R2-backed file (${rec.size} bytes, sha256=${rec.hash}); text content could not be read inline.]`;
  }

  return `${header}\n\n[Binary or large R2-backed file (${rec.size} bytes, sha256=${rec.hash}); cannot display inline as text.]`;
}

function fileSummary(rec: FileRecord & { unchanged?: boolean }): Record<string, unknown> {
  return {
    path: rec.path,
    seq: rec.seq,
    hash: rec.hash,
    size: rec.size,
    storage: rec.storage,
    content_type: rec.content_type,
    updated_at: rec.updated_at,
    updated_by: rec.updated_by,
    ...(rec.unchanged ? { unchanged: true } : {}),
  };
}

async function executeTool(
  tool: InternalToolDef,
  args: Record<string, unknown>,
  principal: McpPrincipal,
  backend: McpBackend,
  r2Budget?: { remainingBytes: number },
): Promise<ToolCallResult> {
  if (tool.scope === "rw" && principal.scope !== "rw") {
    return errText("forbidden", "write scope ('rw') required");
  }
  const actor = principal.actor || principal.label;

  switch (tool.name) {
    case "drive_list": {
      if (args.prefix !== undefined && typeof args.prefix !== "string") {
        return errText("invalid_arguments", "'prefix' must be a string");
      }
      const res = await backend.listFiles({ prefix: args.prefix as string | undefined });
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(JSON.stringify(res.data, null, 2));
    }

    case "drive_search": {
      const q = parseRequiredString(args.query, "query");
      if (!q.ok) return q.error;
      if (args.prefix !== undefined && typeof args.prefix !== "string") {
        return errText("invalid_arguments", "'prefix' must be a string");
      }
      const limit = parseOptionalNonNegInt(args.limit, "limit");
      if (!limit.ok) return limit.error;
      if (limit.value !== undefined && (limit.value < 1 || limit.value > 100)) {
        return errText("invalid_arguments", "'limit' must be an integer between 1 and 100");
      }
      const res = await backend.search({
        q: q.value,
        prefix: args.prefix as string | undefined,
        limit: limit.value,
      });
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(JSON.stringify(res.data, null, 2));
    }

    case "drive_read": {
      const path = parseRequiredString(args.path, "path");
      if (!path.ok) return path.error;
      const res = await backend.getFile({ path: path.value });
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(await formatFileRecordForRead(res.data, backend, r2Budget));
    }

    case "drive_history": {
      const path = parseRequiredString(args.path, "path");
      if (!path.ok) return path.error;
      const seq = parseOptionalNonNegInt(args.seq, "seq");
      if (!seq.ok) return seq.error;
      if (seq.value === 0) {
        return errText("invalid_arguments", "'seq' must be a positive integer");
      }
      const res = await backend.history({ path: path.value, seq: seq.value });
      if (!res.ok) return errText(res.code, res.message, res.details);
      if (res.data.version) {
        return okText(await formatFileRecordForRead(res.data.version, backend, r2Budget));
      }
      return okText(JSON.stringify(res.data, null, 2));
    }

    case "drive_health": {
      const res = await backend.health();
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(JSON.stringify(res.data, null, 2));
    }

    case "drive_write": {
      const path = parseRequiredString(args.path, "path");
      if (!path.ok) return path.error;
      const content = parseRequiredString(args.content, "content");
      if (!content.ok) return content.error;
      if (args.content_type !== undefined && typeof args.content_type !== "string") {
        return errText("invalid_arguments", "'content_type' must be a string");
      }
      const baseSeq = parseOptionalNonNegInt(args.base_seq, "base_seq");
      if (!baseSeq.ok) return baseSeq.error;
      if (args.force !== undefined && typeof args.force !== "boolean") {
        return errText("invalid_arguments", "'force' must be a boolean");
      }
      const res = await backend.putFile({
        path: path.value,
        content: content.value,
        contentType: args.content_type as string | undefined,
        baseSeq: baseSeq.value,
        force: args.force === true,
        actor,
      });
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(JSON.stringify(fileSummary(res.data), null, 2));
    }

    case "drive_patch": {
      const path = parseRequiredString(args.path, "path");
      if (!path.ok) return path.error;
      const oldStr = parseRequiredString(args.old_str, "old_str");
      if (!oldStr.ok) return oldStr.error;
      const newStr = parseRequiredString(args.new_str, "new_str");
      if (!newStr.ok) return newStr.error;
      const baseSeq = parseOptionalNonNegInt(args.base_seq, "base_seq");
      if (!baseSeq.ok) return baseSeq.error;
      const res = await backend.patchFile({
        path: path.value,
        oldStr: oldStr.value,
        newStr: newStr.value,
        baseSeq: baseSeq.value,
        actor,
      });
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(JSON.stringify(fileSummary(res.data), null, 2));
    }

    case "drive_delete": {
      const path = parseRequiredString(args.path, "path");
      if (!path.ok) return path.error;
      const baseSeq = parseOptionalNonNegInt(args.base_seq, "base_seq");
      if (!baseSeq.ok) return baseSeq.error;
      if (args.force !== undefined && typeof args.force !== "boolean") {
        return errText("invalid_arguments", "'force' must be a boolean");
      }
      const res = await backend.deleteFile({
        path: path.value,
        baseSeq: baseSeq.value,
        force: args.force === true,
        actor,
      });
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(JSON.stringify(res.data, null, 2));
    }

    case "drive_move": {
      const from = parseRequiredString(args.from, "from");
      if (!from.ok) return from.error;
      const to = parseRequiredString(args.to, "to");
      if (!to.ok) return to.error;
      const baseSeq = parseOptionalNonNegInt(args.base_seq, "base_seq");
      if (!baseSeq.ok) return baseSeq.error;
      const res = await backend.moveFile({
        from: from.value,
        to: to.value,
        baseSeq: baseSeq.value,
        actor,
      });
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(
        JSON.stringify(
          {
            from: res.data.from,
            to: res.data.to,
            file: fileSummary(res.data.file),
          },
          null,
          2,
        ),
      );
    }

    case "drive_restore": {
      const path = parseRequiredString(args.path, "path");
      if (!path.ok) return path.error;
      const seq = parseOptionalNonNegInt(args.seq, "seq");
      if (!seq.ok) return seq.error;
      if (!seq.value || seq.value < 1) {
        return errText("invalid_arguments", "'seq' must be a positive integer");
      }
      const res = await backend.restoreFile({
        path: path.value,
        seq: seq.value,
        actor,
      });
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(JSON.stringify(fileSummary(res.data), null, 2));
    }

    default:
      return errText("unknown_tool", `unknown tool '${tool.name}'`);
  }
}

export interface HandleMcpOptions {
  principal: McpPrincipal;
  backend: McpBackend;
  serverVersion: string | number;
  r2Budget?: { remainingBytes: number };
}

/**
 * Handle a single JSON-RPC 2.0 MCP message.
 * Returns `null` for valid notifications (messages without an `id`), or a JsonRpcResponse for requests/errors.
 */
export async function handleMcpMessage(raw: unknown, opts: HandleMcpOptions): Promise<JsonRpcResponse | null> {
  if (!isPlainObject(raw)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: message must be a JSON object" },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(raw, "id") && raw.id !== undefined;
  const rawId = raw.id;
  if (hasId && rawId !== null && typeof rawId !== "string" && typeof rawId !== "number") {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: 'id' must be a string, number, or null" },
    };
  }
  const id = (hasId ? rawId : null) as string | number | null;

  if (raw.jsonrpc !== "2.0" || typeof raw.method !== "string" || !raw.method) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request: expected jsonrpc '2.0' and non-empty method" },
    };
  }

  const method = raw.method;
  const params = raw.params;

  // Valid JSON-RPC 2.0 notifications have no `id` and expect no response (HTTP 202 Accepted).
  if (!hasId) {
    return null;
  }

  switch (method) {
    case "initialize": {
      const requested = isPlainObject(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "clanker-drive",
            version: String(opts.serverVersion),
          },
          instructions:
            "Shared live-synced drive for Markdown notes, project context, and files. " +
            "Use drive_list or drive_search to discover files, drive_read to inspect them, " +
            "and drive_write or drive_patch to update them (pass base_seq from drive_read for safe concurrent edits).",
        },
      };
    }

    case "ping": {
      return { jsonrpc: "2.0", id, result: {} };
    }

    case "tools/list": {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: listToolsForScope(opts.principal.scope),
        },
      };
    }

    case "tools/call": {
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: 'name' must be a non-empty string" },
        };
      }
      const tool = TOOLS_BY_NAME.get(params.name);
      if (!tool) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${params.name}` },
        };
      }
      let args: Record<string, unknown> = {};
      if (params.arguments !== undefined) {
        if (!isPlainObject(params.arguments)) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: 'arguments' must be an object" },
          };
        }
        args = params.arguments;
      }

      try {
        const result = await executeTool(tool, args, opts.principal, opts.backend, opts.r2Budget);
        return { jsonrpc: "2.0", id, result };
      } catch {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "Internal error" },
        };
      }
    }

    default: {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    }
  }
}

export interface McpHttpResult {
  status: number;
  body: unknown | null;
}

/**
 * Handle a parsed JSON payload from `POST /mcp` (single JSON-RPC message or batch array).
 */
export async function handleMcpPayload(payload: unknown, opts: HandleMcpOptions): Promise<McpHttpResult> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return {
        status: 400,
        body: {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: empty batch" },
        },
      };
    }
    if (payload.length > MAX_BATCH_SIZE) {
      return {
        status: 400,
        body: {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: `Invalid Request: batch size exceeds maximum of ${MAX_BATCH_SIZE}` },
        },
      };
    }
    const batchOpts: HandleMcpOptions = {
      ...opts,
      r2Budget: opts.r2Budget ?? { remainingBytes: MAX_BATCH_R2_TEXT_BYTES },
    };
    const responses: JsonRpcResponse[] = [];
    for (const item of payload) {
      const resp = await handleMcpMessage(item, batchOpts);
      if (resp !== null) responses.push(resp);
    }
    if (responses.length === 0) {
      return { status: 202, body: null };
    }
    return { status: 200, body: responses };
  }

  const resp = await handleMcpMessage(payload, opts);
  if (resp === null) {
    return { status: 202, body: null };
  }
  const status = resp.error?.code === -32600 ? 400 : 200;
  return { status, body: resp };
}

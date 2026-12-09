// Stateless Streamable HTTP MCP (Model Context Protocol) server for clanker-drive.
// Pure TypeScript (zero runtime dependencies); unit-testable with a mock McpBackend.

import type { Principal, Scope } from "./auth.ts";

export type McpPrincipal = Principal & { actor?: string };
import type { DoResult, FileRecord, PatchEdit, VersionSummary } from "./drive-do.ts";
import { formatShellResult, isTextLikeContentType, MAX_SHELL_COMMAND_CHARS, type ShellResult } from "./shell.ts";

export { isTextLikeContentType };

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const MAX_R2_TEXT_READ_BYTES = 2 * 1024 * 1024; // 2 MiB max inline text read from R2
export const MAX_BATCH_SIZE = 20;
const MAX_BATCH_R2_TEXT_BYTES = 4 * 1024 * 1024; // 4 MiB cumulative R2 text reads per batch
// drive_read returns whole lines until this many characters (~25k tokens), the size MCP clients such as Claude Code
// accept from one tool call by default. There is no line cap: short-line files come back in one call.
const MAX_READ_CHARS = 100_000;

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

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const TOOL_DEFS: readonly InternalToolDef[] = [
  {
    name: "drive_sh",
    scope: "ro",
    description:
      "Run a read-only shell command over the drive to explore, search and read files. Paths are relative to the drive root. " +
      "Commands: ls, tree, cat, head, tail, grep (directories are searched recursively; basic regex by default, -E for extended), " +
      "rg, find, wc, sort, uniq, cut, tr, sed (read-only: p d q s///), xargs, echo, printf, basename, dirname, plus " +
      "`search QUERY` (ranked full-text search with snippets), `stat PATH` (seq, size, author), `history PATH` (versions) and `df` (usage and limits). " +
      "Pipes, &&, ||, ;, quotes, globs (*, **, ?, {a,b}), 2>/dev/null and `cd DIR &&` work. " +
      "No variables, $(...), subshells or writes: change files with drive_write / drive_edit / drive_move / drive_delete. " +
      "Output is capped at about 60,000 characters. Example: grep -rn -i 'todo' notes/ | head -20",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command line to run, e.g. `ls -l projects/` or `grep -rl 'meeting' . | xargs head -5`." },
      },
      required: ["command"],
      additionalProperties: false,
    },
    annotations: { title: "Drive Shell (read-only)", ...READ_ONLY_ANNOTATIONS },
  },
  {
    name: "drive_read",
    scope: "ro",
    description:
      "Read a text file with line numbers (each line is `<number><TAB><text>`; strip the prefix before quoting text in drive_edit). " +
      "Returns the whole file when it fits in about 100,000 characters; otherwise as many lines as fit, ending with the offset to continue from. Use offset/limit for a narrower window. The header shows the file's seq: pass it as base_seq to write tools to detect concurrent changes. " +
      "Pass version (a seq from `history PATH` in drive_sh) to read an earlier version.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path in the drive (e.g. 'notes/todo.md')." },
        offset: { type: "integer", minimum: 1, description: "First line to return, counted from 1 (default 1)." },
        limit: { type: "integer", minimum: 1, description: "Maximum lines to return (default: as many as fit in about 100,000 characters)." },
        version: { type: "integer", minimum: 1, description: "Optional historical version seq to read instead of the live file." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: { title: "Read Drive File", ...READ_ONLY_ANNOTATIONS },
  },
  {
    name: "drive_write",
    scope: "rw",
    description:
      "Create a UTF-8 text/Markdown file, or replace its whole content. Prefer drive_edit for changes to existing files. " +
      "Pass base_seq (from drive_read) to fail instead of overwriting someone else's change, or base_seq 0 to require that the file does not exist yet.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path (e.g. 'notes/meeting.md'). Parent folders are implicit." },
        content: { type: "string", description: "Full UTF-8 text content of the file." },
        content_type: { type: "string", description: "Optional MIME type (default 'text/markdown; charset=utf-8')." },
        base_seq: { type: "integer", minimum: 0, description: "Optional expected current seq (0 = file must not exist)." },
        force: { type: "boolean", description: "Overwrite without checking base_seq." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    annotations: {
      title: "Write Drive File",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "drive_edit",
    scope: "rw",
    description:
      "Edit a text file by exact string replacement. Each edit's old_str must occur exactly once in the file (include enough surrounding lines to make it unique) " +
      "unless replace_all is true. Edits apply in order and all-or-nothing: if one fails, nothing changes. Optional base_seq guards against concurrent changes.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        edits: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          description: "Replacements, applied in order.",
          items: {
            type: "object",
            properties: {
              old_str: { type: "string", description: "Exact text to replace (no line-number prefixes)." },
              new_str: { type: "string", description: "Replacement text (empty string deletes old_str)." },
              replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring exactly one." },
            },
            required: ["old_str", "new_str"],
            additionalProperties: false,
          },
        },
        base_seq: { type: "integer", minimum: 0, description: "Optional expected current seq for optimistic concurrency." },
      },
      required: ["path", "edits"],
      additionalProperties: false,
    },
    annotations: {
      title: "Edit Drive File",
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
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "drive_delete",
    scope: "rw",
    description: "Delete a file. Earlier versions stay recoverable with drive_restore (list them with `history PATH` in drive_sh).",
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
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "drive_restore",
    scope: "rw",
    description: "Restore a file to an earlier version, or undelete it, using a seq from `history PATH` in drive_sh.",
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
      title: "Restore Drive File Version",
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
  getFile(opts: { path: string }): Promise<DoResult<FileRecord>>;
  readR2Text?(blobKey: string, maxBytes: number): Promise<string | null>;
  history(opts: {
    path: string;
    seq?: number;
  }): Promise<DoResult<{ path: string; versions?: VersionSummary[]; version?: FileRecord }>>;
  shell(opts: { command: string }): Promise<DoResult<ShellResult>>;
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
    edits: PatchEdit[];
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

/** Text of a record, or a bracketed note explaining why it cannot be shown. */
async function recordText(
  rec: FileRecord,
  backend: McpBackend,
  r2Budget?: { remainingBytes: number },
): Promise<{ text: string } | { note: string }> {
  if (rec.deleted) return { note: "[Deleted tombstone — this version represents a deletion.]" };
  if (rec.storage === "inline") return { text: rec.content };
  if (rec.size <= MAX_R2_TEXT_READ_BYTES && isTextLikeContentType(rec.content_type)) {
    if (r2Budget && rec.size > r2Budget.remainingBytes) {
      return { note: `[R2-backed file (${rec.size} bytes, sha256=${rec.hash}); skipped inline read due to batch size budget.]` };
    }
    if (rec.blob_key && backend.readR2Text) {
      const text = await backend.readR2Text(rec.blob_key, MAX_R2_TEXT_READ_BYTES);
      if (text !== null) {
        if (r2Budget) r2Budget.remainingBytes -= rec.size;
        return { text };
      }
    }
    return { note: `[R2-backed file (${rec.size} bytes, sha256=${rec.hash}); text content could not be read inline.]` };
  }
  return { note: `[Binary or large R2-backed file (${rec.size} bytes, sha256=${rec.hash}); cannot display inline as text.]` };
}

async function formatFileRecordForRead(
  rec: FileRecord,
  backend: McpBackend,
  window: { offset?: number; limit?: number },
  r2Budget?: { remainingBytes: number },
): Promise<string> {
  const header =
    `Path: ${rec.path}\n` +
    `Seq: ${rec.seq} | Size: ${rec.size} | Updated: ${rec.updated_at} by ${rec.updated_by} | Content-Type: ${rec.content_type}`;
  const body = await recordText(rec, backend, r2Budget);
  if ("note" in body) return `${header}\n\n${body.note}`;

  const lines = body.text === "" ? [] : body.text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const total = lines.length;
  if (total === 0) return `${header}\nLines: 0 (empty file)`;
  const start = Math.max(1, window.offset ?? 1);
  if (start > total) {
    return `${header}\nLines: none (offset ${start} is past the end; the file has ${total} line${total === 1 ? "" : "s"})`;
  }
  const maxLines = window.limit ?? Infinity;
  const out: string[] = [];
  let chars = 0;
  let end = start - 1;
  for (let i = start - 1; i < total && out.length < maxLines; i++) {
    const line = `${String(i + 1).padStart(6)}\t${lines[i]}`;
    if (out.length > 0 && chars + line.length > MAX_READ_CHARS) break;
    out.push(line);
    chars += line.length + 1;
    end = i + 1;
  }
  let footer = "";
  if (end < total) footer = `\n\n[${total - end} more line${total - end === 1 ? "" : "s"}; continue with offset=${end + 1}]`;
  return `${header}\nLines: ${start}-${end} of ${total}\n\n${out.join("\n")}${footer}`;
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

function parseEdits(v: unknown): { ok: true; value: PatchEdit[] } | { ok: false; error: ToolCallResult } {
  if (!Array.isArray(v) || v.length === 0) {
    return { ok: false, error: errText("invalid_arguments", "'edits' must be a non-empty array of {old_str, new_str, replace_all?}") };
  }
  const edits: PatchEdit[] = [];
  for (let i = 0; i < v.length; i++) {
    const e = v[i];
    const where = `edits[${i}]`;
    if (!isPlainObject(e)) return { ok: false, error: errText("invalid_arguments", `'${where}' must be an object`) };
    if (typeof e.old_str !== "string" || e.old_str.length === 0) {
      return { ok: false, error: errText("invalid_arguments", `'${where}.old_str' must be a non-empty string`) };
    }
    if (typeof e.new_str !== "string") {
      return { ok: false, error: errText("invalid_arguments", `'${where}.new_str' must be a string`) };
    }
    if (e.replace_all !== undefined && typeof e.replace_all !== "boolean") {
      return { ok: false, error: errText("invalid_arguments", `'${where}.replace_all' must be a boolean`) };
    }
    edits.push({ oldStr: e.old_str, newStr: e.new_str, ...(e.replace_all ? { replaceAll: true } : {}) });
  }
  return { ok: true, value: edits };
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
    case "drive_sh": {
      const command = parseRequiredString(args.command, "command");
      if (!command.ok) return command.error;
      if (!command.value.trim()) return errText("invalid_arguments", "'command' must not be empty");
      if (command.value.length > MAX_SHELL_COMMAND_CHARS) {
        return errText("invalid_arguments", `'command' exceeds ${MAX_SHELL_COMMAND_CHARS} characters`);
      }
      const res = await backend.shell({ command: command.value });
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(formatShellResult(res.data));
    }

    case "drive_read": {
      const path = parseRequiredString(args.path, "path");
      if (!path.ok) return path.error;
      const offset = parseOptionalNonNegInt(args.offset, "offset");
      if (!offset.ok) return offset.error;
      const limit = parseOptionalNonNegInt(args.limit, "limit");
      if (!limit.ok) return limit.error;
      const version = parseOptionalNonNegInt(args.version, "version");
      if (!version.ok) return version.error;
      if (offset.value === 0) return errText("invalid_arguments", "'offset' must be a positive integer (lines count from 1)");
      if (limit.value === 0) return errText("invalid_arguments", "'limit' must be a positive integer");
      if (version.value === 0) return errText("invalid_arguments", "'version' must be a positive integer");
      const window = { offset: offset.value, limit: limit.value };
      if (version.value !== undefined) {
        const res = await backend.history({ path: path.value, seq: version.value });
        if (!res.ok) return errText(res.code, res.message, res.details);
        if (!res.data.version) return errText("not_found", `version ${version.value} of '${path.value}' not found`);
        return okText(await formatFileRecordForRead(res.data.version, backend, window, r2Budget));
      }
      const res = await backend.getFile({ path: path.value });
      if (!res.ok) return errText(res.code, res.message, res.details);
      return okText(await formatFileRecordForRead(res.data, backend, window, r2Budget));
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

    case "drive_edit": {
      const path = parseRequiredString(args.path, "path");
      if (!path.ok) return path.error;
      const edits = parseEdits(args.edits);
      if (!edits.ok) return edits.error;
      const baseSeq = parseOptionalNonNegInt(args.base_seq, "base_seq");
      if (!baseSeq.ok) return baseSeq.error;
      const res = await backend.patchFile({
        path: path.value,
        edits: edits.value,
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
            "Explore and search with drive_sh (a read-only shell: ls, tree, grep -rn, find, cat, head, `search QUERY`, `history PATH`), " +
            "read files with drive_read, and change them with drive_edit (exact string replacement) or drive_write (whole file). " +
            "Pass the seq from drive_read as base_seq when writing so concurrent edits from other agents and machines are never silently overwritten.",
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

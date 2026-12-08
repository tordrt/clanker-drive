// Read-only, sandboxed shell emulator over the drive's virtual file tree.
//
// Agents already know `ls`, `grep -rn`, `find`, `head`, `sed -n` and pipes, so one `drive_sh`
// call can replace many structured tool calls. Nothing here touches a real filesystem or process:
// commands are TypeScript functions over a `ShellFs`, which the Durable Object backs with SQLite
// (and R2 for large text). Writes, redirection to files, substitutions and subshells are rejected.
// Pure TypeScript (zero runtime dependencies) so it unit-tests with an in-memory ShellFs.

export interface ShellFile {
  path: string; // drive-relative, no leading slash (e.g. "notes/todo.md")
  size: number;
  seq: number;
  updated_at: string;
  updated_by: string;
  content_type: string;
  storage: string;
  hash: string;
}

export interface ShellVersion {
  seq: number;
  size: number;
  deleted: boolean;
  updated_at: string;
  updated_by: string;
}

export interface ShellSearchHit {
  path: string;
  seq: number;
  snippet: string;
}

export interface ShellFs {
  /** All live files visible to the caller. */
  files(): Promise<ShellFile[]>;
  /** UTF-8 text of a file, or null when it is binary / too large / unreadable. */
  readText(file: ShellFile): Promise<string | null>;
  /** Ranked full-text search; returns an error message string on failure. */
  search?(query: string, prefix: string | undefined, limit: number): Promise<ShellSearchHit[] | string>;
  /** Version history for a path (including deleted ones); returns an error message string on failure. */
  history?(path: string): Promise<ShellVersion[] | string>;
  /** Drive statistics and capabilities. */
  info?(): Promise<Record<string, unknown>>;
}

export interface ShellLimits {
  /** Max characters of final stdout returned to the caller. */
  maxOutputChars: number;
  /** Max characters any intermediate stream may hold. */
  maxStreamChars: number;
  /** Max total bytes of file content read in one call. */
  maxReadBytes: number;
  /** Wall-clock budget in milliseconds. */
  timeoutMs: number;
  /** Max command invocations (xargs fan-out included). */
  maxCommands: number;
}

export const DEFAULT_SHELL_LIMITS: ShellLimits = {
  maxOutputChars: 60_000,
  maxStreamChars: 4 * 1024 * 1024,
  maxReadBytes: 16 * 1024 * 1024,
  timeoutMs: 10_000,
  maxCommands: 2_000,
};

export const MAX_SHELL_COMMAND_CHARS = 16 * 1024;

export interface ShellResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  truncated: boolean;
}

class ShellError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Raised when a whole-run budget is exhausted; aborts the remaining command line. */
class FatalShellError extends ShellError {}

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

// ---------------------------------------------------------------------------
// Tokenizer & parser
// ---------------------------------------------------------------------------

interface Word {
  text: string;
  /** Glob source with quoted metacharacters backslash-escaped; set only if an unquoted glob char occurred. */
  glob: string | null;
}

type Redirect =
  | { kind: "discard"; fd: 1 | 2 }
  | { kind: "merge" } // 2>&1
  | { kind: "stdin"; target: Word };

interface SimpleCommand {
  argv: Word[];
  redirects: Redirect[];
}

type Connector = ";" | "&&" | "||";

interface Pipeline {
  connector: Connector; // how this pipeline joins the previous one
  commands: SimpleCommand[];
}

type Token = { t: "word"; w: Word } | { t: "op"; op: string };

const GLOB_CHARS = new Set(["*", "?", "["]);

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = src.length;

  const unsupportedDollar = (j: number): boolean => {
    const c = src[j + 1];
    return c !== undefined && (c === "(" || c === "{" || /[A-Za-z_0-9@*#?$!-]/.test(c));
  };

  while (i < n) {
    const c = src[i]!;
    if (c === " " || c === "\t") {
      i++;
      continue;
    }
    if (c === "\\" && src[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (c === "\n" || c === ";") {
      tokens.push({ t: "op", op: ";" });
      i++;
      continue;
    }
    if (c === "#") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "|") {
      if (src[i + 1] === "|") {
        tokens.push({ t: "op", op: "||" });
        i += 2;
      } else if (src[i + 1] === "&") {
        tokens.push({ t: "op", op: "|" });
        tokens.push({ t: "op", op: "2>&1" });
        i += 2;
      } else {
        tokens.push({ t: "op", op: "|" });
        i++;
      }
      continue;
    }
    if (c === "&") {
      if (src[i + 1] === "&") {
        tokens.push({ t: "op", op: "&&" });
        i += 2;
        continue;
      }
      if (src[i + 1] === ">") {
        tokens.push({ t: "op", op: "&>" });
        i += 2;
        continue;
      }
      throw new ShellError("background jobs ('&') are not supported");
    }
    if (c === "(" || c === ")") {
      throw new ShellError("subshells and grouping '( )' are not supported; quote or escape the parenthesis");
    }
    if (c === "<") {
      if (src[i + 1] === "<") throw new ShellError("here-documents are not supported");
      if (src[i + 1] === "(") throw new ShellError("process substitution is not supported");
      tokens.push({ t: "op", op: "<" });
      i++;
      continue;
    }
    if (c === ">") {
      if (src[i + 1] === ">") {
        tokens.push({ t: "op", op: ">>" });
        i += 2;
      } else if (src[i + 1] === "&") {
        tokens.push({ t: "op", op: ">&" });
        i += 2;
      } else {
        tokens.push({ t: "op", op: ">" });
        i++;
      }
      continue;
    }

    // Word (possibly an fd-prefixed redirection like 2> or 2>&1).
    let text = "";
    let glob = "";
    let hasGlob = false;
    let braceDepth = 0;
    const startI = i;
    const pushQuoted = (s: string) => {
      text += s;
      for (const ch of s) glob += "*?[]{}\\".includes(ch) ? `\\${ch}` : ch;
    };
    while (i < n) {
      const ch = src[i]!;
      if (" \t\n;|&<>()".includes(ch)) break;
      if (ch === "'") {
        const end = src.indexOf("'", i + 1);
        if (end === -1) throw new ShellError("unterminated single quote");
        pushQuoted(src.slice(i + 1, end));
        i = end + 1;
        continue;
      }
      if (ch === '"') {
        i++;
        let buf = "";
        let closed = false;
        while (i < n) {
          const d = src[i]!;
          if (d === '"') {
            closed = true;
            i++;
            break;
          }
          if (d === "\\" && i + 1 < n && '"\\$`\n'.includes(src[i + 1]!)) {
            if (src[i + 1] !== "\n") buf += src[i + 1];
            i += 2;
            continue;
          }
          if (d === "$" && unsupportedDollar(i)) {
            throw new ShellError("variables and command substitution ('$...') are not supported");
          }
          if (d === "`") throw new ShellError("command substitution ('`...`') is not supported");
          buf += d;
          i++;
        }
        if (!closed) throw new ShellError("unterminated double quote");
        pushQuoted(buf);
        continue;
      }
      if (ch === "\\") {
        if (i + 1 < n) {
          pushQuoted(src[i + 1]!);
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === "$" && unsupportedDollar(i)) {
        throw new ShellError("variables and command substitution ('$...') are not supported");
      }
      if (ch === "`") throw new ShellError("command substitution ('`...`') is not supported");
      if (ch === "~" && i === startI && (i + 1 >= n || "/ \t\n;|&".includes(src[i + 1]!))) {
        text += "/";
        glob += "/";
        i++;
        continue;
      }
      if (GLOB_CHARS.has(ch)) hasGlob = true;
      if (ch === "{") braceDepth++;
      if (ch === "}" && braceDepth > 0) braceDepth--;
      if (ch === "," && braceDepth > 0) hasGlob = true;
      text += ch;
      glob += ch;
      i++;
    }

    // fd-prefixed redirection: digits immediately followed by > or <
    if (/^[0-9]$/.test(text) && glob === text && (src[i] === ">" || src[i] === "<")) {
      const fd = text;
      if (src[i] === ">" && src[i + 1] === "&") {
        tokens.push({ t: "op", op: `${fd}>&` });
        i += 2;
      } else if (src[i] === ">" && src[i + 1] === ">") {
        tokens.push({ t: "op", op: `${fd}>>` });
        i += 2;
      } else if (src[i] === ">") {
        tokens.push({ t: "op", op: `${fd}>` });
        i++;
      } else {
        tokens.push({ t: "op", op: `${fd}<` });
        i++;
      }
      continue;
    }
    tokens.push({ t: "word", w: { text, glob: hasGlob ? glob : null } });
  }
  return tokens;
}

function parse(src: string): Pipeline[] {
  const tokens = tokenize(src);
  const pipelines: Pipeline[] = [];
  let connector: Connector = ";";
  let commands: SimpleCommand[] = [];
  let cur: SimpleCommand = { argv: [], redirects: [] };
  let k = 0;

  const endCommand = (what: string) => {
    if (cur.argv.length === 0) throw new ShellError(`syntax error near '${what}'`);
    commands.push(cur);
    cur = { argv: [], redirects: [] };
  };
  const endPipeline = (what: string, next: Connector) => {
    if (cur.argv.length === 0 && commands.length === 0) {
      if (what === ";" && connector === ";") return; // empty statement, e.g. trailing ';' or blank line
      throw new ShellError(`syntax error near '${what}'`);
    }
    endCommand(what);
    pipelines.push({ connector, commands });
    commands = [];
    connector = next;
  };
  const takeTarget = (op: string): Word => {
    const t = tokens[k];
    if (!t || t.t !== "word") throw new ShellError(`syntax error: '${op}' needs a target`);
    k++;
    return t.w;
  };
  const isDevNull = (w: Word) => w.text === "/dev/null";

  while (k < tokens.length) {
    const tok = tokens[k++]!;
    if (tok.t === "word") {
      cur.argv.push(tok.w);
      continue;
    }
    const op = tok.op;
    switch (op) {
      case "|":
        endCommand("|");
        break;
      case "&&":
      case "||":
        endPipeline(op, op);
        break;
      case ";":
        endPipeline(";", ";");
        break;
      case "2>&1":
        if (commands.length === 0 && pipelines.length === 0 && cur.argv.length === 0) {
          throw new ShellError("syntax error near '|&'");
        }
        // `a |& b` — merge stderr of the command just closed.
        (commands[commands.length - 1] ?? cur).redirects.push({ kind: "merge" });
        break;
      case "<":
      case "0<":
        cur.redirects.push({ kind: "stdin", target: takeTarget(op) });
        break;
      case ">":
      case "1>":
      case ">>":
      case "1>>": {
        const target = takeTarget(op);
        if (!isDevNull(target)) {
          throw new ShellError("drive_sh is read-only: output redirection to files is not allowed; use drive_write / drive_edit");
        }
        cur.redirects.push({ kind: "discard", fd: 1 });
        break;
      }
      case "2>":
      case "2>>": {
        const target = takeTarget(op);
        if (!isDevNull(target)) {
          throw new ShellError("drive_sh is read-only: output redirection to files is not allowed; use drive_write / drive_edit");
        }
        cur.redirects.push({ kind: "discard", fd: 2 });
        break;
      }
      case "&>": {
        const target = takeTarget(op);
        if (!isDevNull(target)) {
          throw new ShellError("drive_sh is read-only: output redirection to files is not allowed; use drive_write / drive_edit");
        }
        cur.redirects.push({ kind: "discard", fd: 1 }, { kind: "discard", fd: 2 });
        break;
      }
      case "2>&": {
        const target = takeTarget(op);
        if (target.text !== "1") throw new ShellError(`unsupported redirection '2>&${target.text}'`);
        cur.redirects.push({ kind: "merge" });
        break;
      }
      case ">&":
      case "1>&": {
        const target = takeTarget(op);
        if (target.text === "2" || target.text === "1") break; // stdout->stderr: keep visible
        throw new ShellError(`unsupported redirection '>&${target.text}'`);
      }
      default:
        throw new ShellError(`unsupported redirection '${op}'`);
    }
  }
  if (cur.argv.length > 0 || commands.length > 0) {
    endCommand("end of input");
    pipelines.push({ connector, commands });
  } else if (connector !== ";") {
    throw new ShellError(`syntax error: command expected after '${connector}'`);
  }
  return pipelines;
}

// ---------------------------------------------------------------------------
// Globs & regular expressions
// ---------------------------------------------------------------------------

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/**
 * Compile a glob to a RegExp source (anchored). `slash`: whether `*`/`?` may match '/'.
 * Supports `*`, `**`, `?`, `[...]` (`!`/`^` negation), `{a,b}` alternation and backslash escapes.
 */
function globToRegexSource(glob: string, slash: boolean): string {
  let out = "";
  let i = 0;
  const n = glob.length;
  const any = slash ? "." : "[^/]";
  let braceDepth = 0;
  while (i < n) {
    const c = glob[i]!;
    if (c === "\\" && i + 1 < n) {
      out += escapeRegex(glob[i + 1]!);
      i += 2;
      continue;
    }
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches zero or more directories; bare `**` matches anything.
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
        continue;
      }
      out += `${any}*`;
      i++;
      continue;
    }
    if (c === "?") {
      out += any;
      i++;
      continue;
    }
    if (c === "[") {
      let j = i + 1;
      if (glob[j] === "!" || glob[j] === "^") j++;
      if (glob[j] === "]") j++;
      while (j < n && glob[j] !== "]") j++;
      if (j >= n) {
        out += "\\[";
        i++;
        continue;
      }
      let body = glob.slice(i + 1, j);
      let neg = false;
      if (body.startsWith("!") || body.startsWith("^")) {
        neg = true;
        body = body.slice(1);
      }
      body = convertPosixClasses(body).replace(/\\(?![\]\-^\\dDwWsS])/g, "\\\\");
      out += `[${neg ? "^" : ""}${body}]`;
      i = j + 1;
      continue;
    }
    if (c === "{") {
      // Only treat as alternation if a matching '}' with a ',' at this depth exists.
      let depth = 0;
      let hasComma = false;
      let j = i;
      for (; j < n; j++) {
        const d = glob[j]!;
        if (d === "\\") {
          j++;
          continue;
        }
        if (d === "{") depth++;
        else if (d === "}") {
          depth--;
          if (depth === 0) break;
        } else if (d === "," && depth === 1) hasComma = true;
      }
      if (j < n && hasComma) {
        out += "(?:";
        braceDepth++;
        i++;
        continue;
      }
      out += "\\{";
      i++;
      continue;
    }
    if (c === "," && braceDepth > 0) {
      out += "|";
      i++;
      continue;
    }
    if (c === "}" && braceDepth > 0) {
      out += ")";
      braceDepth--;
      i++;
      continue;
    }
    out += escapeRegex(c);
    i++;
  }
  return out;
}

function globToRegex(glob: string, opts: { slash: boolean; ci?: boolean }): RegExp {
  try {
    return new RegExp(`^${globToRegexSource(glob, opts.slash)}$`, opts.ci ? "i" : "");
  } catch (err) {
    throw new ShellError(`invalid glob pattern '${glob}': ${(err as Error).message}`);
  }
}

const POSIX_CLASSES: Record<string, string> = {
  alpha: "a-zA-Z",
  digit: "0-9",
  alnum: "a-zA-Z0-9",
  upper: "A-Z",
  lower: "a-z",
  space: "\\s",
  blank: " \\t",
  punct: "!-\\/:-@\\[-`{-~",
  xdigit: "0-9A-Fa-f",
  word: "\\w",
  cntrl: "\\x00-\\x1f\\x7f",
  print: "\\x20-\\x7e",
  graph: "\\x21-\\x7e",
};

function convertPosixClasses(body: string): string {
  return body.replace(/\[:([a-z]+):\]/g, (m, name: string) => POSIX_CLASSES[name] ?? m);
}

/** Copy a bracket expression starting at `i` ('['), returning [jsSource, nextIndex]. */
function copyBracket(p: string, i: number): [string, number] {
  let j = i + 1;
  if (p[j] === "^") j++;
  if (p[j] === "]") j++;
  while (j < p.length && p[j] !== "]") {
    if (p[j] === "[" && p[j + 1] === ":") {
      const close = p.indexOf(":]", j + 2);
      if (close !== -1) {
        j = close + 2;
        continue;
      }
    }
    if (p[j] === "\\") j++;
    j++;
  }
  if (j >= p.length) return ["\\[", i + 1];
  let body = p.slice(i + 1, j);
  let neg = "";
  if (body.startsWith("^")) {
    neg = "^";
    body = body.slice(1);
  }
  if (body.startsWith("]")) body = `\\]${body.slice(1)}`;
  return [`[${neg}${convertPosixClasses(body)}]`, j + 1];
}

/** POSIX basic regex (grep/sed default) → JS regex source. */
export function breToJs(p: string): string {
  let out = "";
  let i = 0;
  while (i < p.length) {
    const c = p[i]!;
    if (c === "[") {
      const [src, next] = copyBracket(p, i);
      out += src;
      i = next;
      continue;
    }
    if (c === "\\" && i + 1 < p.length) {
      const d = p[i + 1]!;
      if ("(){}|+?".includes(d)) out += d;
      else if (d === "<" || d === ">") out += "\\b";
      else out += `\\${d}`;
      i += 2;
      continue;
    }
    if ("(){}|+?".includes(c)) {
      out += `\\${c}`;
      i++;
      continue;
    }
    if (c === "*" && (i === 0 || out.endsWith("^") || out.endsWith("("))) {
      out += "\\*";
      i++;
      continue;
    }
    if (c === "/") {
      out += "\\/";
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** POSIX extended regex (grep -E / sed -E) → JS regex source (mostly identical). */
export function ereToJs(p: string): string {
  let out = "";
  let i = 0;
  while (i < p.length) {
    const c = p[i]!;
    if (c === "[") {
      const [src, next] = copyBracket(p, i);
      out += src;
      i = next;
      continue;
    }
    if (c === "\\" && i + 1 < p.length) {
      const d = p[i + 1]!;
      out += d === "<" || d === ">" ? "\\b" : `\\${d}`;
      i += 2;
      continue;
    }
    if (c === "{" && !/^\{\d+(,\d*)?\}/.test(p.slice(i))) {
      out += "\\{";
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function compileRegex(cmd: string, source: string, flags: string): RegExp {
  try {
    return new RegExp(source, flags);
  } catch (err) {
    throw new ShellError(`${cmd}: invalid regular expression: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// Option parsing
// ---------------------------------------------------------------------------

interface Opts {
  flags: Set<string>;
  vals: Map<string, string[]>;
  rest: string[];
}

/**
 * getopt-style parser. `spec`: short options, a trailing ':' means it takes a value (e.g. "rnA:B:").
 * `longs`: long name → short key (with trailing ':' if it takes a value; key may be a long-only name).
 * Options and operands may be interleaved; `--` ends options. `stopAtFirstOperand` mimics POSIX order.
 */
function getopt(
  cmd: string,
  args: string[],
  spec: string,
  longs: Record<string, string> = {},
  stopAtFirstOperand = false,
): Opts {
  const takesValue = new Set<string>();
  const known = new Set<string>();
  for (let i = 0; i < spec.length; i++) {
    const ch = spec[i]!;
    if (ch === ":") continue;
    known.add(ch);
    if (spec[i + 1] === ":") takesValue.add(ch);
  }
  const flags = new Set<string>();
  const vals = new Map<string, string[]>();
  const rest: string[] = [];
  const addVal = (k: string, v: string) => {
    const arr = vals.get(k) ?? [];
    arr.push(v);
    vals.set(k, arr);
  };
  let i = 0;
  let operandsOnly = false;
  while (i < args.length) {
    const a = args[i]!;
    i++;
    if (operandsOnly || a === "-" || !a.startsWith("-")) {
      rest.push(a);
      if (stopAtFirstOperand) operandsOnly = true;
      continue;
    }
    if (a === "--") {
      operandsOnly = true;
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      const target = longs[name];
      if (target === undefined) throw new ShellError(`${cmd}: unrecognized option '--${name}'`);
      if (target.endsWith(":")) {
        const key = target.slice(0, -1);
        let v: string | undefined = eq === -1 ? undefined : a.slice(eq + 1);
        if (v === undefined) {
          v = args[i];
          i++;
        }
        if (v === undefined) throw new ShellError(`${cmd}: option '--${name}' requires an argument`);
        addVal(key, v);
      } else if (target !== "") {
        flags.add(target);
      }
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if (!known.has(ch)) throw new ShellError(`${cmd}: invalid option -- '${ch}'`);
      if (takesValue.has(ch)) {
        let v = a.slice(j + 1);
        if (!v) {
          v = args[i] ?? "";
          if (args[i] === undefined) throw new ShellError(`${cmd}: option requires an argument -- '${ch}'`);
          i++;
        }
        addVal(ch, v);
        break;
      }
      flags.add(ch);
    }
  }
  return { flags, vals, rest };
}

function lastVal(o: Opts, k: string): string | undefined {
  const v = o.vals.get(k);
  return v ? v[v.length - 1] : undefined;
}

function parseIntArg(cmd: string, v: string, what = "number"): number {
  if (!/^[+-]?\d+$/.test(v)) throw new ShellError(`${cmd}: invalid ${what}: '${v}'`);
  return parseInt(v, 10);
}

/** Number of Unicode code points, without materializing an array of them. */
function codePointCount(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

/**
 * Rewrite `-5` → `-n 5` style numeric shorthands for head/tail/grep. Leaves alone a value of an option that
 * takes one (`head -n -5`, `grep -e -1`, `grep --regexp -1`) and everything after `--`.
 */
function expandNumericShorthand(args: string[], flag: string, shortValueFlags: string, longValueFlags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i));
      break;
    }
    const prev = i > 0 ? args[i - 1]! : "";
    const prevTakesValue =
      (/^-[A-Za-z]+$/.test(prev) && shortValueFlags.includes(prev[prev.length - 1]!)) ||
      (prev.startsWith("--") && !prev.includes("=") && longValueFlags.includes(prev.slice(2)));
    if (/^-\d+$/.test(a) && !prevTakesValue) out.push(`-${flag}`, a.slice(1));
    else out.push(a);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Execution context & virtual filesystem helpers
// ---------------------------------------------------------------------------

interface Ctx {
  fs: ShellFs;
  limits: ShellLimits;
  cwd: string; // "" = root, else "a/b"
  files: ShellFile[];
  fileMap: Map<string, ShellFile>;
  dirs: Set<string>; // every directory path ("" = root)
  textCache: Map<string, string | null>;
  /** Set when an intermediate pipe stage overflowed, so the final result is marked truncated. */
  pipeOverflow: boolean;
  bytesRead: number;
  deadline: number;
  commandsRun: number;
}

class Stream {
  private parts: string[] = [];
  private readonly cap: number;
  length = 0;
  overflow = false;
  constructor(cap: number) {
    this.cap = cap;
  }
  write(s: string): void {
    if (!s || this.overflow) return;
    if (this.length + s.length > this.cap) {
      this.parts.push(s.slice(0, Math.max(0, this.cap - this.length)));
      this.length = this.cap;
      this.overflow = true;
      return;
    }
    this.parts.push(s);
    this.length += s.length;
  }
  line(s: string): void {
    this.write(`${s}\n`);
  }
  get full(): boolean {
    return this.overflow;
  }
  toString(): string {
    return this.parts.join("");
  }
}

interface IO {
  stdin: string | null; // null = no piped input
  out: Stream;
  err: Stream;
}

function checkDeadline(ctx: Ctx): void {
  if (Date.now() > ctx.deadline) {
    throw new FatalShellError(`time limit exceeded (${ctx.limits.timeoutMs} ms); narrow the path or pattern`);
  }
}

/** Resolve a user path against cwd into a drive path ("" = root). Returns null if it escapes root. */
function resolvePath(ctx: Ctx, p: string): string {
  const parts = p.startsWith("/") ? [] : ctx.cwd ? ctx.cwd.split("/") : [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join("/");
}

function isDir(ctx: Ctx, path: string): boolean {
  return ctx.dirs.has(path);
}

function childPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

function baseName(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  if (!trimmed) return p ? "/" : "";
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

/** Display form of `full` (a descendant of `base`) when the user named `base` as `label`. */
function displayUnder(label: string, base: string, full: string): string {
  const rel = base ? full.slice(base.length + 1) : full;
  if (!rel) return label;
  if (label === "") return rel;
  return label.endsWith("/") ? `${label}${rel}` : `${label}/${rel}`;
}

/** Immediate children of a directory: names, with directories marked. */
function listDir(ctx: Ctx, dir: string): { name: string; dir: boolean }[] {
  const prefix = dir ? `${dir}/` : "";
  const seen = new Map<string, boolean>();
  for (const f of ctx.files) {
    if (!f.path.startsWith(prefix)) continue;
    const rest = f.path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash === -1) seen.set(rest, false);
    else seen.set(rest.slice(0, slash), true);
  }
  return [...seen.entries()].map(([name, d]) => ({ name, dir: d })).sort((a, b) => cmpStr(a.name, b.name));
}

/** All files under a directory (recursive), sorted by path. */
function filesUnder(ctx: Ctx, dir: string): ShellFile[] {
  if (!dir) return ctx.files;
  const prefix = `${dir}/`;
  return ctx.files.filter((f) => f.path.startsWith(prefix));
}

function dirStats(ctx: Ctx, dir: string): { size: number; updated_at: string; count: number } {
  let size = 0;
  let updated = "";
  let count = 0;
  for (const f of filesUnder(ctx, dir)) {
    size += f.size;
    count++;
    if (f.updated_at > updated) updated = f.updated_at;
  }
  return { size, updated_at: updated, count };
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function readFileText(ctx: Ctx, cmd: string, f: ShellFile): Promise<string | null> {
  if (ctx.textCache.has(f.path)) return ctx.textCache.get(f.path)!;
  checkDeadline(ctx);
  if (ctx.bytesRead + f.size > ctx.limits.maxReadBytes) {
    throw new FatalShellError(
      `${cmd}: read budget exceeded (${ctx.limits.maxReadBytes} bytes per call); narrow the path or pattern`,
    );
  }
  ctx.bytesRead += f.size;
  const text = await ctx.fs.readText(f);
  ctx.textCache.set(f.path, text);
  return text;
}

type Source = { name: string; text: string };

/**
 * Read operands (or stdin when none / '-'). Missing files, directories and binaries are reported
 * on stderr and skipped. Returns sources plus whether any error happened.
 */
async function readSources(ctx: Ctx, cmd: string, operands: string[], io: IO): Promise<{ sources: Source[]; failed: boolean }> {
  const sources: Source[] = [];
  let failed = false;
  if (operands.length === 0) {
    return { sources: [{ name: "(standard input)", text: io.stdin ?? "" }], failed };
  }
  for (const op of operands) {
    if (op === "-") {
      sources.push({ name: "(standard input)", text: io.stdin ?? "" });
      continue;
    }
    const p = resolvePath(ctx, op);
    const f = ctx.fileMap.get(p);
    if (!f) {
      io.err.line(isDir(ctx, p) ? `${cmd}: ${op}: Is a directory` : `${cmd}: ${op}: No such file or directory`);
      failed = true;
      continue;
    }
    const text = await readFileText(ctx, cmd, f);
    if (text === null) {
      io.err.line(`${cmd}: ${op}: binary or non-UTF-8 file (${f.size} bytes, ${f.content_type}); not shown`);
      failed = true;
      continue;
    }
    sources.push({ name: op, text });
  }
  return { sources, failed };
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function joinLines(lines: string[]): string {
  return lines.length ? `${lines.join("\n")}\n` : "";
}

function humanSize(n: number): string {
  const units = ["B", "K", "M", "G", "T"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  if (u === 0) return `${n}`;
  return `${v < 10 ? v.toFixed(1) : Math.round(v)}${units[u]}`;
}

function shortTime(iso: string): string {
  return iso ? iso.slice(0, 16).replace("T", " ") : "-";
}

// ---------------------------------------------------------------------------
// Glob expansion of words
// ---------------------------------------------------------------------------

function expandWord(ctx: Ctx, w: Word): string[] {
  if (w.glob === null) return [w.text];
  const absolute = w.glob.startsWith("/");
  const base = absolute ? "" : ctx.cwd;
  // Strip leading "./" (repeated) from the pattern for matching, remember for display.
  let pat = absolute ? w.glob.replace(/^\/+/, "") : w.glob;
  let dotPrefix = "";
  while (pat.startsWith("./")) {
    dotPrefix += "./";
    pat = pat.slice(2);
  }
  let re: RegExp;
  try {
    re = globToRegex(pat, { slash: false });
  } catch {
    return [w.text];
  }
  const showHidden = /(^|\/)\./.test(pat);
  const candidates = new Set<string>();
  for (const f of ctx.files) candidates.add(f.path);
  for (const d of ctx.dirs) if (d) candidates.add(d);
  const prefix = base ? `${base}/` : "";
  const matches: string[] = [];
  for (const c of candidates) {
    if (prefix && !c.startsWith(prefix)) continue;
    const rel = c.slice(prefix.length);
    if (!showHidden && rel.split("/").some((s) => s.startsWith("."))) continue;
    if (re.test(rel)) matches.push(absolute ? `/${rel}` : `${dotPrefix}${rel}`);
  }
  if (matches.length === 0) return [w.text];
  return matches.sort(cmpStr);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

type CommandFn = (ctx: Ctx, args: string[], io: IO) => Promise<number>;

const COMMANDS: Record<string, CommandFn> = {};
const COMMAND_HELP: [string, string][] = [];

function def(name: string, usage: string, fn: CommandFn): void {
  COMMANDS[name] = fn;
  COMMAND_HELP.push([name, usage]);
}

def("help", "help                         list commands", async (_ctx, _args, io) => {
  io.out.line("drive_sh: read-only shell over the drive. Paths are drive-relative; / is the drive root.");
  io.out.line("Supports pipes (|), &&, ||, ;, quotes, globs (*, ?, **, {a,b}), 2>/dev/null, 2>&1, < file.");
  io.out.line("");
  for (const [, usage] of COMMAND_HELP) io.out.line(`  ${usage}`);
  return 0;
});

def("echo", "echo [-n] [-e] ARGS...", async (_ctx, args, io) => {
  let newline = true;
  let escapes = false;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (!/^-[neE]+$/.test(a)) break;
    if (a.includes("n")) newline = false;
    if (a.includes("e")) escapes = true;
    if (a.includes("E")) escapes = false;
  }
  let text = args.slice(i).join(" ");
  if (escapes) text = unescapeC(text);
  io.out.write(newline ? `${text}\n` : text);
  return 0;
});

function unescapeC(s: string): string {
  return s.replace(/\\([ntr\\0abfv])/g, (_m, c: string) =>
    ({ n: "\n", t: "\t", r: "\r", "\\": "\\", "0": "\0", a: "\x07", b: "\b", f: "\f", v: "\v" })[c] ?? c,
  );
}

def("printf", "printf FORMAT [ARGS...]     %s %d and \\n escapes", async (_ctx, args, io) => {
  if (args.length === 0) throw new ShellError("printf: usage: printf FORMAT [ARGS...]");
  const fmt = args[0]!;
  const rest = args.slice(1);
  let k = 0;
  do {
    io.out.write(
      unescapeC(
        fmt.replace(/%([-0-9.]*)([sdq%])/g, (_m, _w: string, conv: string) => {
          if (conv === "%") return "%";
          const v = rest[k++] ?? "";
          if (conv === "d") return String(parseInt(v, 10) || 0);
          return v;
        }),
      ),
    );
  } while (k > 0 && k < rest.length);
  return 0;
});

def("pwd", "pwd", async (ctx, _args, io) => {
  io.out.line(`/${ctx.cwd}`);
  return 0;
});

def("cd", "cd DIR                       (within this command line)", async (ctx, args, io) => {
  const target = resolvePath(ctx, args[0] ?? "/");
  if (!isDir(ctx, target)) {
    io.err.line(`cd: ${args[0]}: No such directory`);
    return 1;
  }
  ctx.cwd = target;
  return 0;
});

def("true", "true / false", async () => 0);
COMMANDS["false"] = async () => 1;

def("basename", "basename PATH [SUFFIX]  /  dirname PATH", async (_ctx, args, io) => {
  if (!args[0]) throw new ShellError("basename: missing operand");
  let b = baseName(args[0]);
  if (args[1] && b.endsWith(args[1]) && b !== args[1]) b = b.slice(0, -args[1].length);
  io.out.line(b);
  return 0;
});

COMMANDS["dirname"] = async (_ctx, args, io) => {
  if (!args[0]) throw new ShellError("dirname: missing operand");
  const t = args[0].replace(/\/+$/, "");
  const idx = t.lastIndexOf("/");
  io.out.line(idx === -1 ? "." : idx === 0 ? "/" : t.slice(0, idx));
  return 0;
};

def("ls", "ls [-lahRtSrd1] [PATH...]     directories end with '/'", async (ctx, args, io) => {
  const o = getopt("ls", args, "lahRtSrd1AF", { all: "a", recursive: "R", "human-readable": "h", reverse: "r" });
  const long = o.flags.has("l");
  const all = o.flags.has("a") || o.flags.has("A");
  const human = o.flags.has("h");
  const operands = o.rest.length ? o.rest : ["."];
  let status = 0;

  type Entry = { name: string; path: string; dir: boolean; size: number; updated_at: string; count?: number };
  const entryFor = (name: string, path: string, dir: boolean): Entry => {
    if (dir) {
      const s = dirStats(ctx, path);
      return { name, path, dir, size: s.size, updated_at: s.updated_at, count: s.count };
    }
    const f = ctx.fileMap.get(path)!;
    return { name, path, dir, size: f.size, updated_at: f.updated_at };
  };
  const sortEntries = (es: Entry[]) => {
    if (o.flags.has("t")) es.sort((a, b) => cmpStr(b.updated_at, a.updated_at) || cmpStr(a.name, b.name));
    else if (o.flags.has("S")) es.sort((a, b) => b.size - a.size || cmpStr(a.name, b.name));
    else es.sort((a, b) => cmpStr(a.name, b.name));
    if (o.flags.has("r")) es.reverse();
    return es;
  };
  const fmt = (e: Entry): string => {
    const name = e.dir ? `${e.name}/` : e.name;
    if (!long) return name;
    const size = human ? humanSize(e.size) : String(e.size);
    const extra = e.dir ? `  (${e.count} file${e.count === 1 ? "" : "s"})` : "";
    return `${e.dir ? "d" : "-"} ${size.padStart(human ? 6 : 10)}  ${shortTime(e.updated_at)}  ${name}${extra}`;
  };

  const fileOps: Entry[] = [];
  const dirOps: { label: string; path: string }[] = [];
  for (const op of operands) {
    const p = resolvePath(ctx, op);
    if (ctx.fileMap.has(p)) fileOps.push(entryFor(op, p, false));
    else if (isDir(ctx, p)) {
      if (o.flags.has("d")) fileOps.push(entryFor(op.replace(/\/+$/, "") || op, p, true));
      else dirOps.push({ label: op, path: p });
    } else {
      io.err.line(`ls: cannot access '${op}': No such file or directory`);
      status = 2;
    }
  }
  for (const e of sortEntries(fileOps)) io.out.line(fmt(e));

  const showHeaders = operands.length > 1 || o.flags.has("R");
  let first = fileOps.length === 0;
  const listOne = (label: string, path: string) => {
    checkDeadline(ctx);
    if (!first) io.out.line("");
    first = false;
    if (showHeaders) io.out.line(`${label}:`);
    const children = listDir(ctx, path).filter((c) => all || !c.name.startsWith("."));
    const entries = sortEntries(children.map((c) => entryFor(c.name, childPath(path, c.name), c.dir)));
    for (const e of entries) io.out.line(fmt(e));
    if (o.flags.has("R")) {
      for (const e of entries.filter((x) => x.dir).sort((a, b) => cmpStr(a.name, b.name))) {
        if (io.out.full) return;
        const lbl = label === "." ? `./${e.name}` : `${label.replace(/\/+$/, "")}/${e.name}`;
        listOne(lbl, e.path);
      }
    }
  };
  for (const d of dirOps.sort((a, b) => cmpStr(a.label, b.label))) listOne(d.label, d.path);
  return status;
});

def("tree", "tree [-L DEPTH] [-d] [-a] [PATH]", async (ctx, args, io) => {
  const o = getopt("tree", args, "L:dah", {});
  const maxDepth = lastVal(o, "L") !== undefined ? parseIntArg("tree", lastVal(o, "L")!, "level") : Infinity;
  const dirsOnly = o.flags.has("d");
  const all = o.flags.has("a");
  let status = 0;
  for (const op of o.rest.length ? o.rest : ["."]) {
    const root = resolvePath(ctx, op);
    if (!isDir(ctx, root)) {
      io.err.line(`tree: ${op}: not a directory`);
      status = 2;
      continue;
    }
    io.out.line(op);
    let nd = 0;
    let nf = 0;
    const walk = (dir: string, indent: string, depth: number) => {
      if (depth > maxDepth || io.out.full) return;
      checkDeadline(ctx);
      const kids = listDir(ctx, dir).filter((c) => (all || !c.name.startsWith(".")) && (!dirsOnly || c.dir));
      kids.forEach((c, idx) => {
        const last = idx === kids.length - 1;
        const p = childPath(dir, c.name);
        let label = c.dir ? `${c.name}/` : c.name;
        if (o.flags.has("h")) label = `[${humanSize(c.dir ? dirStats(ctx, p).size : ctx.fileMap.get(p)!.size).padStart(5)}]  ${label}`;
        io.out.line(`${indent}${last ? "└── " : "├── "}${label}`);
        if (c.dir) {
          nd++;
          walk(p, `${indent}${last ? "    " : "│   "}`, depth + 1);
        } else nf++;
      });
    };
    walk(root, "", 1);
    io.out.line("");
    io.out.line(dirsOnly ? `${nd} director${nd === 1 ? "y" : "ies"}` : `${nd} director${nd === 1 ? "y" : "ies"}, ${nf} file${nf === 1 ? "" : "s"}`);
  }
  return status;
});

def("cat", "cat [-n] [FILE...]", async (ctx, args, io) => {
  const o = getopt("cat", args, "nAvetsb", { number: "n" });
  const { sources, failed } = await readSources(ctx, "cat", o.rest, io);
  let n = 0;
  for (const s of sources) {
    if (o.flags.has("n")) {
      for (const line of splitLines(s.text)) io.out.line(`${String(++n).padStart(6)}\t${line}`);
    } else io.out.write(s.text);
  }
  return failed ? 1 : 0;
});

async function headTail(ctx: Ctx, cmd: "head" | "tail", args: string[], io: IO): Promise<number> {
  const o = getopt(cmd, expandNumericShorthand(args, "n", "nc", ["lines", "bytes"]), "n:c:qvf", { lines: "n:", bytes: "c:", quiet: "q", silent: "q", verbose: "v" });
  const { sources, failed } = await readSources(ctx, cmd, o.rest, io);
  const nArg = lastVal(o, "n");
  const cArg = lastVal(o, "c");
  const headers = (sources.length > 1 && !o.flags.has("q")) || o.flags.has("v");
  sources.forEach((s, idx) => {
    if (headers) io.out.line(`${idx > 0 ? "\n" : ""}==> ${s.name} <==`);
    if (cArg !== undefined) {
      const fromStart = cmd === "tail" && cArg.startsWith("+");
      const k = Math.abs(parseIntArg(cmd, cArg, "byte count"));
      const chars = [...s.text];
      let slice: string[];
      if (cmd === "head") slice = cArg.startsWith("-") ? chars.slice(0, Math.max(0, chars.length - k)) : chars.slice(0, k);
      else slice = fromStart ? chars.slice(Math.max(0, k - 1)) : chars.slice(Math.max(0, chars.length - k));
      io.out.write(slice.join(""));
      return;
    }
    const raw = nArg ?? "10";
    const k = Math.abs(parseIntArg(cmd, raw, "number of lines"));
    const lines = splitLines(s.text);
    let out: string[];
    if (cmd === "head") out = raw.startsWith("-") ? lines.slice(0, Math.max(0, lines.length - k)) : lines.slice(0, k);
    else out = raw.startsWith("+") ? lines.slice(Math.max(0, k - 1)) : k === 0 ? [] : lines.slice(-k);
    io.out.write(joinLines(out));
  });
  return failed ? 1 : 0;
}

def("head", "head [-n N | -N] [-c N] [FILE...]", (ctx, args, io) => headTail(ctx, "head", args, io));
def("tail", "tail [-n N | -n +N | -N] [-c N] [FILE...]", (ctx, args, io) => headTail(ctx, "tail", args, io));

def("wc", "wc [-lwcm] [FILE...]", async (ctx, args, io) => {
  const o = getopt("wc", args, "lwcmL", { lines: "l", words: "w", bytes: "c", chars: "m" });
  const sel = ["l", "w", "m", "c"].filter((f) => o.flags.has(f));
  const show = sel.length ? sel : ["l", "w", "c"];
  const { sources, failed } = await readSources(ctx, "wc", o.rest, io);
  const enc = new TextEncoder();
  const totals: Record<string, number> = { l: 0, w: 0, c: 0, m: 0 };
  const rows: [Record<string, number>, string][] = [];
  for (const s of sources) {
    const c: Record<string, number> = {
      l: (s.text.match(/\n/g) ?? []).length,
      w: (s.text.match(/\S+/g) ?? []).length,
      c: enc.encode(s.text).length,
      m: codePointCount(s.text),
    };
    for (const k of Object.keys(totals)) totals[k]! += c[k]!;
    rows.push([c, o.rest.length ? s.name : ""]);
  }
  if (rows.length > 1) rows.push([totals, "total"]);
  const width = Math.max(1, ...rows.flatMap(([c]) => show.map((k) => String(c[k]).length)));
  for (const [c, name] of rows) {
    const nums = show.map((k) => (show.length === 1 && !name ? String(c[k]) : String(c[k]).padStart(width)));
    io.out.line(`${nums.join(" ")}${name ? ` ${name}` : ""}`);
  }
  return failed ? 1 : 0;
});

function parseHumanNumber(s: string): number {
  const m = /^\s*([-+]?\d*\.?\d+)\s*([KMGTPkmgtp]?)/.exec(s);
  if (!m) return 0;
  const mult = { "": 1, k: 1e3, m: 1e6, g: 1e9, t: 1e12, p: 1e15 }[m[2]!.toLowerCase()] ?? 1;
  return parseFloat(m[1]!) * mult;
}

def("sort", "sort [-rnhuf] [-k N[,M]] [-t SEP] [FILE...]", async (ctx, args, io) => {
  const o = getopt("sort", args, "rnhufVbk:t:s", {
    reverse: "r",
    "numeric-sort": "n",
    "human-numeric-sort": "h",
    unique: "u",
    "ignore-case": "f",
    key: "k:",
    "field-separator": "t:",
  });
  const { sources, failed } = await readSources(ctx, "sort", o.rest, io);
  const lines = sources.flatMap((s) => splitLines(s.text));
  const sep = lastVal(o, "t");
  const keySpec = lastVal(o, "k");
  let kStart = 0;
  let kEnd: number | undefined;
  if (keySpec) {
    const m = /^(\d+)(?:\.\d+)?[a-zA-Z]*(?:,(\d+)(?:\.\d+)?[a-zA-Z]*)?$/.exec(keySpec);
    if (!m) throw new ShellError(`sort: invalid key '${keySpec}'`);
    kStart = parseInt(m[1]!, 10) - 1;
    kEnd = m[2] ? parseInt(m[2], 10) : undefined;
  }
  const keyOf = (line: string): string => {
    if (!keySpec) return line;
    const fields = sep !== undefined ? line.split(sep) : line.trim().split(/\s+/);
    return fields.slice(kStart, kEnd).join(sep ?? " ");
  };
  const numeric = o.flags.has("n");
  const human = o.flags.has("h");
  const fold = o.flags.has("f");
  const cmp = (a: string, b: string): number => {
    const ka = keyOf(a);
    const kb = keyOf(b);
    if (numeric || human) {
      const na = human ? parseHumanNumber(ka) : parseFloat(ka) || 0;
      const nb = human ? parseHumanNumber(kb) : parseFloat(kb) || 0;
      if (na !== nb) return na - nb;
      return cmpStr(a, b);
    }
    if (o.flags.has("V")) return ka.localeCompare(kb, undefined, { numeric: true }) || cmpStr(a, b);
    const ca = fold ? ka.toLowerCase() : ka;
    const cb = fold ? kb.toLowerCase() : kb;
    return cmpStr(ca, cb) || (keySpec ? cmpStr(a, b) : 0);
  };
  let sorted = lines.slice().sort(cmp);
  if (o.flags.has("r")) sorted.reverse();
  if (o.flags.has("u")) {
    sorted = sorted.filter((l, i) => i === 0 || cmp(sorted[i - 1]!, l) !== 0 || (!keySpec && !numeric && !fold && sorted[i - 1] !== l));
  }
  io.out.write(joinLines(sorted));
  return failed ? 1 : 0;
});

def("uniq", "uniq [-cdui] [FILE]", async (ctx, args, io) => {
  const o = getopt("uniq", args, "cdui", { count: "c", repeated: "d", unique: "u", "ignore-case": "i" });
  const { sources, failed } = await readSources(ctx, "uniq", o.rest.slice(0, 1), io);
  const lines = sources.flatMap((s) => splitLines(s.text));
  const norm = (s: string) => (o.flags.has("i") ? s.toLowerCase() : s);
  const groups: [string, number][] = [];
  for (const l of lines) {
    const last = groups[groups.length - 1];
    if (last && norm(last[0]) === norm(l)) last[1]++;
    else groups.push([l, 1]);
  }
  for (const [l, c] of groups) {
    if (o.flags.has("d") && c < 2) continue;
    if (o.flags.has("u") && c > 1) continue;
    io.out.line(o.flags.has("c") ? `${String(c).padStart(7)} ${l}` : l);
  }
  return failed ? 1 : 0;
});

function parseRanges(cmd: string, spec: string): (i: number) => boolean {
  const ranges: [number, number][] = [];
  for (const part of spec.split(",")) {
    const m = /^(\d*)(-?)(\d*)$/.exec(part);
    if (!m || (!m[1] && !m[3])) throw new ShellError(`${cmd}: invalid list '${spec}'`);
    const a = m[1] ? parseInt(m[1], 10) : 1;
    const b = m[2] ? (m[3] ? parseInt(m[3], 10) : Infinity) : a;
    ranges.push([a, b]);
  }
  return (i: number) => ranges.some(([a, b]) => i >= a && i <= b);
}

def("cut", "cut -d DELIM -f LIST | -c LIST [FILE...]", async (ctx, args, io) => {
  const o = getopt("cut", args, "d:f:c:b:s", { delimiter: "d:", fields: "f:", characters: "c:", "only-delimited": "s" });
  const { sources, failed } = await readSources(ctx, "cut", o.rest, io);
  const lines = sources.flatMap((s) => splitLines(s.text));
  const f = lastVal(o, "f");
  const c = lastVal(o, "c") ?? lastVal(o, "b");
  if (f !== undefined) {
    const d = lastVal(o, "d") ?? "\t";
    if ([...d].length !== 1) throw new ShellError("cut: the delimiter must be a single character");
    const sel = parseRanges("cut", f);
    for (const l of lines) {
      if (!l.includes(d)) {
        if (!o.flags.has("s")) io.out.line(l);
        continue;
      }
      io.out.line(l.split(d).filter((_, i) => sel(i + 1)).join(d));
    }
  } else if (c !== undefined) {
    const sel = parseRanges("cut", c);
    for (const l of lines) io.out.line([...l].filter((_, i) => sel(i + 1)).join(""));
  } else {
    throw new ShellError("cut: you must specify a list of fields (-f) or characters (-c)");
  }
  return failed ? 1 : 0;
});

function expandTrSet(set: string): string[] {
  let s = unescapeC(set);
  s = s.replace(/\[:([a-z]+):\]/g, (m, name: string) => {
    const map: Record<string, string> = {
      lower: "abcdefghijklmnopqrstuvwxyz",
      upper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
      digit: "0123456789",
      space: " \t\n\r\f\v",
      blank: " \t",
      alpha: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
      alnum: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      punct: "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~",
    };
    return map[name] ?? m;
  });
  const chars = [...s];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i + 1] === "-" && chars[i + 2] !== undefined) {
      const a = chars[i]!.codePointAt(0)!;
      const b = chars[i + 2]!.codePointAt(0)!;
      for (let cp = a; cp <= b && out.length < 65536; cp++) out.push(String.fromCodePoint(cp));
      i += 2;
    } else out.push(chars[i]!);
  }
  return out;
}

def("tr", "tr [-cds] SET1 [SET2]", async (_ctx, args, io) => {
  const o = getopt("tr", args, "dsc", { delete: "d", "squeeze-repeats": "s", complement: "c" }, true);
  const [s1, s2] = o.rest;
  if (s1 === undefined) throw new ShellError("tr: missing operand");
  const complement = o.flags.has("c");
  const del = o.flags.has("d");
  const set1 = expandTrSet(s1);
  const set2 = s2 !== undefined ? expandTrSet(s2) : [];
  const inSet1 = new Set(set1);
  const selected = (ch: string) => inSet1.has(ch) !== complement;
  const map = new Map<string, string>();
  if (!complement) set1.forEach((ch, i) => map.set(ch, set2[Math.min(i, set2.length - 1)]!));
  // With -c, every character outside SET1 translates to the last character of SET2.
  const translate = (ch: string): string =>
    del || !set2.length || !selected(ch) ? ch : complement ? set2[set2.length - 1]! : (map.get(ch) ?? ch);
  // Squeeze applies to SET2 after translation/deletion, or to (complemented) SET1 when there is no SET2.
  const squeezeSet = new Set(set2);
  const squeezes = (ch: string) => (set2.length ? squeezeSet.has(ch) : selected(ch));
  const squeeze = o.flags.has("s");
  let out = "";
  let prev: string | undefined;
  for (const raw of io.stdin ?? "") {
    if (del && selected(raw)) continue;
    const ch = translate(raw);
    if (squeeze && ch === prev && squeezes(ch)) continue;
    out += ch;
    prev = ch;
  }
  io.out.write(out);
  return 0;
});

// --- sed (read-only subset) ---------------------------------------------------

type SedAddr = { kind: "line"; n: number } | { kind: "last" } | { kind: "re"; re: RegExp };
interface SedCmd {
  a1?: SedAddr;
  a2?: SedAddr;
  negate: boolean;
  op: "p" | "d" | "q" | "s" | "=" | "n";
  re?: RegExp;
  repl?: string;
  global?: boolean;
  nth?: number;
  printAfterSub?: boolean;
  active: boolean;
  quitCode?: number;
}

function parseSed(script: string, ere: boolean): SedCmd[] {
  const cmds: SedCmd[] = [];
  let i = 0;
  const n = script.length;
  const toRe = (src: string, flags: string) => compileRegex("sed", ere ? ereToJs(src) : breToJs(src), flags);
  const readDelimited = (delim: string): string => {
    let s = "";
    while (i < n && script[i] !== delim) {
      if (script[i] === "\\" && i + 1 < n) {
        if (script[i + 1] === delim) s += delim;
        else if (script[i + 1] === "n") s += "\\n";
        else s += script.slice(i, i + 2);
        i += 2;
        continue;
      }
      s += script[i];
      i++;
    }
    if (i >= n) throw new ShellError(`sed: unterminated address or command near '${script}'`);
    i++; // skip delimiter
    return s;
  };
  const readAddr = (): SedAddr | undefined => {
    const c = script[i];
    if (c === undefined) return undefined;
    if (/\d/.test(c)) {
      let s = "";
      while (i < n && /\d/.test(script[i]!)) s += script[i++];
      return { kind: "line", n: parseInt(s, 10) };
    }
    if (c === "$") {
      i++;
      return { kind: "last" };
    }
    if (c === "/" || c === "\\") {
      let delim = "/";
      if (c === "\\") {
        delim = script[i + 1] ?? "/";
        i++;
      }
      i++;
      const src = readDelimited(delim);
      let flags = "";
      if (script[i] === "I") {
        flags = "i";
        i++;
      }
      return { kind: "re", re: toRe(src, flags) };
    }
    return undefined;
  };
  while (i < n) {
    while (i < n && /[\s;]/.test(script[i]!)) i++;
    if (i >= n) break;
    const cmd: SedCmd = { negate: false, op: "p", active: false };
    cmd.a1 = readAddr();
    if (cmd.a1 && script[i] === ",") {
      i++;
      cmd.a2 = readAddr();
      if (!cmd.a2) throw new ShellError("sed: unexpected ','");
    }
    while (script[i] === " ") i++;
    if (script[i] === "!") {
      cmd.negate = true;
      i++;
    }
    while (script[i] === " ") i++;
    const op = script[i++];
    switch (op) {
      case "p":
      case "d":
      case "=":
      case "n":
        cmd.op = op;
        break;
      case "q":
      case "Q": {
        cmd.op = "q";
        let s = "";
        while (i < n && /\d/.test(script[i]!)) s += script[i++];
        if (s) cmd.quitCode = parseInt(s, 10);
        if (op === "Q") cmd.printAfterSub = false;
        else cmd.printAfterSub = true;
        break;
      }
      case "s": {
        const delim = script[i++];
        if (!delim) throw new ShellError("sed: unterminated `s' command");
        const pat = readDelimited(delim);
        const repl = readDelimited(delim);
        let flags = "";
        let global = false;
        let nth: number | undefined;
        let printAfter = false;
        while (i < n && /[gipIw0-9]/.test(script[i]!)) {
          const f = script[i++]!;
          if (f === "g") global = true;
          else if (f === "i" || f === "I") flags += "i";
          else if (f === "p") printAfter = true;
          else if (f === "w") throw new ShellError("drive_sh is read-only: sed 'w' is not allowed");
          else nth = (nth ?? 0) * 10 + parseInt(f, 10);
        }
        cmd.op = "s";
        cmd.re = toRe(pat, `${flags}g`);
        cmd.repl = repl;
        cmd.global = global;
        cmd.nth = nth;
        cmd.printAfterSub = printAfter;
        break;
      }
      case "i":
      case "a":
      case "c":
      case "y":
      case "w":
      case "r":
      case "{":
      case "}":
      case "h":
      case "H":
      case "g":
      case "G":
      case "x":
      case "N":
      case "D":
      case "P":
        throw new ShellError(`sed: command '${op}' is not supported (supported: p d q s = n with line/regex/$ addresses)`);
      default:
        throw new ShellError(`sed: unknown command '${op ?? ""}'`);
    }
    cmds.push(cmd);
  }
  return cmds;
}

function sedReplacement(repl: string, m: RegExpExecArray | string[]): string {
  let out = "";
  for (let i = 0; i < repl.length; i++) {
    const c = repl[i]!;
    if (c === "\\" && i + 1 < repl.length) {
      const d = repl[i + 1]!;
      if (/\d/.test(d)) out += m[parseInt(d, 10)] ?? "";
      else if (d === "n") out += "\n";
      else if (d === "t") out += "\t";
      else out += d;
      i++;
      continue;
    }
    if (c === "&") {
      out += m[0] ?? "";
      continue;
    }
    out += c;
  }
  return out;
}

def("sed", "sed [-nE] [-e] SCRIPT [FILE...]  read-only: p d q s/// = (no -i)", async (ctx, args, io) => {
  const o = getopt("sed", args, "nErse:si", { quiet: "n", silent: "n", "regexp-extended": "E", expression: "e:", "in-place": "i" });
  if (o.flags.has("i")) throw new ShellError("drive_sh is read-only: 'sed -i' is not allowed; use drive_edit");
  const ere = o.flags.has("E") || o.flags.has("r");
  let operands = o.rest;
  let script: string;
  if (o.vals.get("e")) script = o.vals.get("e")!.join("\n");
  else {
    if (operands.length === 0) throw new ShellError("sed: no script specified");
    script = operands[0]!;
    operands = operands.slice(1);
  }
  const cmds = parseSed(script, ere);
  const { sources, failed } = await readSources(ctx, "sed", operands, io);
  const lines = sources.flatMap((s) => splitLines(s.text));
  const quiet = o.flags.has("n");
  const total = lines.length;
  const matches = (a: SedAddr, ln: number, text: string): boolean =>
    a.kind === "line" ? ln === a.n : a.kind === "last" ? ln === total : a.re.test(text);

  let exit = failed ? 1 : 0;
  outer: for (let idx = 0; idx < total; idx++) {
    if (io.out.full) break;
    let ln = idx + 1;
    let ps = lines[idx]!;
    let deleted = false;
    for (const c of cmds) {
      let sel: boolean;
      if (!c.a1) sel = true;
      else if (!c.a2) sel = matches(c.a1, ln, ps);
      else if (c.active) {
        sel = true;
        if (c.a2.kind === "line" ? ln >= c.a2.n : matches(c.a2, ln, ps)) c.active = false;
      } else if (matches(c.a1, ln, ps)) {
        sel = true;
        // A line-number end address at or before the start closes the range immediately.
        c.active = !(c.a2.kind === "line" && c.a2.n <= ln) && !(c.a2.kind === "last" && ln === total);
      } else sel = false;
      if (c.negate) sel = !sel;
      if (!sel) continue;
      if (c.op === "p") io.out.line(ps);
      else if (c.op === "=") io.out.line(String(ln));
      else if (c.op === "d") {
        deleted = true;
        break;
      } else if (c.op === "n") {
        if (!quiet) io.out.line(ps);
        idx++;
        if (idx >= total) {
          deleted = true;
          break;
        }
        ps = lines[idx]!;
        ln = idx + 1;
      } else if (c.op === "q") {
        if (!quiet && c.printAfterSub !== false) io.out.line(ps);
        exit = c.quitCode ?? exit;
        break outer;
      } else if (c.op === "s") {
        const re = c.re!;
        re.lastIndex = 0;
        let count = 0;
        let changed = false;
        ps = ps.replace(re, (...m: unknown[]) => {
          count++;
          // replace() passes (match, ...groups, offset, input[, namedGroups])
          const groups = m.slice(0, typeof m[m.length - 1] === "object" ? -3 : -2) as string[];
          if (c.nth !== undefined ? count === c.nth || (c.global && count > c.nth) : c.global || count === 1) {
            changed = true;
            return sedReplacement(c.repl!, groups);
          }
          return m[0] as string;
        });
        if (changed && c.printAfterSub) io.out.line(ps);
      }
    }
    if (!deleted && !quiet) io.out.line(ps);
  }
  return exit;
});

// --- grep -------------------------------------------------------------------

interface GrepTarget {
  name: string;
  file?: ShellFile;
  text?: string;
}

async function grepCommand(ctx: Ctx, rawArgs: string[], io: IO, cmdName = "grep"): Promise<number> {
  const o = getopt(cmdName, expandNumericShorthand(rawArgs, "C", "eABCmf", [
    "regexp", "after-context", "before-context", "context", "max-count", "file",
    "include", "exclude", "exclude-dir", "binary-files",
  ]), "rRnilLcvwxohHEFPqsIaZe:A:B:C:m:f:", {
    recursive: "r",
    "dereference-recursive": "r",
    "line-number": "n",
    "ignore-case": "i",
    "files-with-matches": "l",
    "files-without-match": "L",
    count: "c",
    "invert-match": "v",
    "word-regexp": "w",
    "line-regexp": "x",
    "only-matching": "o",
    "no-filename": "h",
    "with-filename": "H",
    "extended-regexp": "E",
    "fixed-strings": "F",
    "perl-regexp": "P",
    quiet: "q",
    silent: "q",
    "no-messages": "s",
    regexp: "e:",
    "after-context": "A:",
    "before-context": "B:",
    context: "C:",
    "max-count": "m:",
    include: "include:",
    exclude: "exclude:",
    "exclude-dir": "exclude-dir:",
    color: "",
    colour: "",
    "binary-files": "binary-files:",
    "null-data": "",
    "smart-case": "S",
  });
  if (o.vals.get("f")) throw new ShellError(`${cmdName}: -f is not supported; use -e PATTERN`);
  let operands = o.rest;
  let patterns = o.vals.get("e") ?? [];
  if (patterns.length === 0) {
    if (operands.length === 0) throw new ShellError(`usage: ${cmdName} [OPTIONS] PATTERN [PATH...]`);
    patterns = [operands[0]!];
    operands = operands.slice(1);
  }
  const fixed = o.flags.has("F");
  const flavor = o.flags.has("P") || o.flags.has("E") ? ereToJs : breToJs;
  const parts = patterns.flatMap((p) => p.split("\n")).map((p) => (fixed ? escapeRegex(p) : o.flags.has("P") ? p : flavor(p)));
  let src = parts.length === 1 ? parts[0]! : parts.map((p) => `(?:${p})`).join("|");
  if (o.flags.has("w")) src = `(?<![A-Za-z0-9_])(?:${src})(?![A-Za-z0-9_])`;
  if (o.flags.has("x")) src = `^(?:${src})$`;
  let ci = o.flags.has("i");
  if (o.flags.has("S") && !ci) ci = !patterns.some((p) => /[A-Z]/.test(p));
  const re = compileRegex(cmdName, src, ci ? "i" : "");
  const reGlobal = compileRegex(cmdName, src, ci ? "gi" : "g");

  const ctxNum = (k: string) => {
    const v = lastVal(o, k);
    return v === undefined ? undefined : parseIntArg(cmdName, v, "context length");
  };
  const after = ctxNum("A") ?? ctxNum("C") ?? 0;
  const before = ctxNum("B") ?? ctxNum("C") ?? 0;
  const maxCount = lastVal(o, "m") !== undefined ? parseIntArg(cmdName, lastVal(o, "m")!, "max count") : Infinity;
  const includes = (o.vals.get("include") ?? []).map((g) => globToRegex(g, { slash: true }));
  const excludes = (o.vals.get("exclude") ?? []).map((g) => globToRegex(g, { slash: true }));
  const excludeDirs = (o.vals.get("exclude-dir") ?? []).map((g) => globToRegex(g.replace(/\/+$/, ""), { slash: true }));
  const quiet = o.flags.has("q");
  const silent = o.flags.has("s");

  // Resolve targets. With no operands: stdin if piped, else the current directory recursively.
  const targets: GrepTarget[] = [];
  let recursiveSeen = false;
  let failed = false;
  const fileAllowed = (relPath: string): boolean => {
    const name = baseName(relPath);
    if (includes.length && !includes.some((r) => r.test(name) || r.test(relPath))) return false;
    if (excludes.some((r) => r.test(name) || r.test(relPath))) return false;
    if (excludeDirs.length) {
      const segs = relPath.split("/").slice(0, -1);
      if (segs.some((s) => excludeDirs.some((r) => r.test(s)))) return false;
    }
    return true;
  };
  const addDir = (label: string, dir: string) => {
    recursiveSeen = true;
    for (const f of filesUnder(ctx, dir)) {
      const rel = dir ? f.path.slice(dir.length + 1) : f.path;
      if (!fileAllowed(rel)) continue;
      targets.push({ name: displayUnder(label, dir, f.path), file: f });
    }
  };
  if (operands.length === 0) {
    if (io.stdin !== null && !o.flags.has("r") && !o.flags.has("R")) targets.push({ name: "(standard input)", text: io.stdin });
    else addDir("", ctx.cwd);
  } else {
    for (const op of operands) {
      if (op === "-") {
        targets.push({ name: "(standard input)", text: io.stdin ?? "" });
        continue;
      }
      const p = resolvePath(ctx, op);
      const f = ctx.fileMap.get(p);
      if (f) {
        targets.push({ name: op, file: f });
      } else if (isDir(ctx, p)) {
        addDir(op, p);
      } else {
        if (!silent) io.err.line(`${cmdName}: ${op}: No such file or directory`);
        failed = true;
      }
    }
  }
  const showName = o.flags.has("H") || (!o.flags.has("h") && (targets.length > 1 || recursiveSeen));
  const showNum = o.flags.has("n");
  let anyMatch = false;
  let lastPrinted: { name: string; line: number } | null = null;
  const useContext = (after > 0 || before > 0) && !o.flags.has("l") && !o.flags.has("L") && !o.flags.has("c") && !o.flags.has("o");

  for (const t of targets) {
    if (io.out.full) break;
    checkDeadline(ctx);
    let text = t.text;
    if (text === undefined) {
      text = (await readFileText(ctx, cmdName, t.file!)) ?? undefined;
      if (text === undefined) continue; // binary: skip silently, like grep -I
    }
    const lines = splitLines(text);
    const prefix = (ln: number, sep: string) => `${showName ? `${t.name}${sep}` : ""}${showNum ? `${ln}${sep}` : ""}`;
    let count = 0;
    let lastOut = 0; // last line number printed (1-based) in this file
    let afterLeft = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const isMatch = re.test(line) !== o.flags.has("v");
      if (isMatch && count < maxCount) {
        count++;
        anyMatch = true;
        if (quiet) return 0;
        if (o.flags.has("l") || o.flags.has("L")) break;
        if (o.flags.has("c")) continue;
        if (useContext) {
          const from = Math.max(lastOut + 1, i + 1 - before);
          if (lastPrinted && (lastPrinted.name !== t.name || from > lastPrinted.line + 1)) io.out.line("--");
          for (let k = from; k <= i; k++) io.out.line(`${prefix(k, "-")}${lines[k - 1]}`);
        }
        if (o.flags.has("o") && !o.flags.has("v")) {
          reGlobal.lastIndex = 0;
          for (const m of line.matchAll(reGlobal)) if (m[0]) io.out.line(`${prefix(i + 1, ":")}${m[0]}`);
        } else io.out.line(`${prefix(i + 1, ":")}${line}`);
        lastOut = i + 1;
        lastPrinted = { name: t.name, line: lastOut };
        afterLeft = after;
        if (io.out.full) break;
        continue;
      }
      if (useContext && afterLeft > 0) {
        io.out.line(`${prefix(i + 1, "-")}${line}`);
        lastOut = i + 1;
        lastPrinted = { name: t.name, line: lastOut };
        afterLeft--;
      }
      if (count >= maxCount && afterLeft === 0) break;
    }
    if (o.flags.has("l") && count > 0) io.out.line(t.name);
    if (o.flags.has("L") && count === 0) io.out.line(t.name);
    if (o.flags.has("c")) io.out.line(`${showName ? `${t.name}:` : ""}${count}`);
  }
  if (o.flags.has("L")) return failed ? 2 : 0;
  if (anyMatch) return failed && !silent ? 2 : 0;
  return failed ? 2 : 1;
}

def("grep", "grep [-rnilLcvwxoEFP] [-A/-B/-C N] [-m N] [--include=GLOB] PATTERN [PATH...]  (dirs are searched recursively)", (ctx, args, io) =>
  grepCommand(ctx, args, io),
);
COMMANDS["egrep"] = (ctx, args, io) => grepCommand(ctx, ["-E", ...args], io);
COMMANDS["fgrep"] = (ctx, args, io) => grepCommand(ctx, ["-F", ...args], io);

def("rg", "rg [-ilcwFoS] [-g GLOB] [-A/-B/-C N] PATTERN [PATH...]  ripgrep-style alias of grep -rnE", async (ctx, args, io) => {
  const mapped: string[] = [];
  let showNum = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-g" || a === "--glob") {
      const g = args[++i];
      if (g === undefined) throw new ShellError("rg: -g requires a glob");
      mapped.push(g.startsWith("!") ? `--exclude=${g.slice(1)}` : `--include=${g}`);
    } else if (a.startsWith("--glob=")) {
      const g = a.slice(7);
      mapped.push(g.startsWith("!") ? `--exclude=${g.slice(1)}` : `--include=${g}`);
    } else if (a === "-N" || a === "--no-line-number") showNum = false;
    else if (a === "--files") {
      return COMMANDS["find"]!(ctx, [...args.filter((x) => !x.startsWith("-")), "-type", "f"], io);
    } else if (a === "-t" || a === "--type") {
      const t = args[++i];
      if (t) mapped.push(`--include=*.${t === "markdown" ? "md" : t}`);
    } else if (a === "--hidden" || a === "--no-ignore" || a === "-u" || a === "-uu" || a === "--no-heading") {
      // no-op: hidden files are always searched
    } else if (a === "-e" || a === "-A" || a === "-B" || a === "-C" || a === "-m") {
      mapped.push(a, args[++i] ?? "");
    } else mapped.push(a);
  }
  return grepCommand(ctx, ["-r", "-E", ...(showNum ? ["-n"] : []), ...mapped], io, "rg");
});

// --- find ---------------------------------------------------------------------

type FindNode =
  | { k: "and" | "or"; a: FindNode; b: FindNode }
  | { k: "not"; a: FindNode }
  | { k: "test"; fn: (e: FindEntry) => boolean }
  | { k: "true" };

interface FindEntry {
  display: string;
  path: string;
  name: string;
  dir: boolean;
  size: number;
  updated_at: string;
  depth: number;
  empty: boolean;
}

def(
  "find",
  "find [PATH...] [-name/-iname/-path GLOB] [-type f|d] [-maxdepth N] [-mindepth N] [-mtime/-mmin ±N] [-newer F] [-size ±N[kMG]] [-empty] [! -o ( )]",
  async (ctx, args, io) => {
    let i = 0;
    const starts: string[] = [];
    while (i < args.length && !args[i]!.startsWith("-") && args[i] !== "!" && args[i] !== "(") starts.push(args[i++]!);
    if (starts.length === 0) starts.push(".");
    let maxDepth = Infinity;
    let minDepth = 0;
    const now = Date.now();
    const expr = args.slice(i);
    let k = 0;

    const need = (flag: string): string => {
      const v = expr[k++];
      if (v === undefined) throw new ShellError(`find: missing argument to '${flag}'`);
      return v;
    };
    const cmpNum = (spec: string, actual: number, flag: string): boolean => {
      const m = /^([+-]?)(\d+)$/.exec(spec);
      if (!m) throw new ShellError(`find: invalid argument '${spec}' to '${flag}'`);
      const v = parseInt(m[2]!, 10);
      return m[1] === "+" ? actual > v : m[1] === "-" ? actual < v : actual === v;
    };

    const parsePrimary = (): FindNode => {
      const tok = expr[k++];
      if (tok === undefined) throw new ShellError("find: expected an expression");
      switch (tok) {
        case "(": {
          const n = parseOr();
          if (expr[k++] !== ")") throw new ShellError("find: missing ')'");
          return n;
        }
        case "!":
        case "-not":
          return { k: "not", a: parsePrimary() };
        case "-name":
        case "-iname": {
          const re = globToRegex(need(tok), { slash: true, ci: tok === "-iname" });
          return { k: "test", fn: (e) => re.test(e.name) };
        }
        case "-path":
        case "-wholename":
        case "-ipath": {
          const re = globToRegex(need(tok), { slash: true, ci: tok === "-ipath" });
          return { k: "test", fn: (e) => re.test(e.display) };
        }
        case "-regex":
        case "-iregex": {
          const re = compileRegex("find", `^(?:${ereToJs(need(tok))})$`, tok === "-iregex" ? "i" : "");
          return { k: "test", fn: (e) => re.test(e.display) };
        }
        case "-type": {
          const t = need(tok);
          if (t !== "f" && t !== "d") {
            if (t === "l") return { k: "test", fn: () => false };
            throw new ShellError(`find: unknown type '${t}' (use f or d)`);
          }
          return { k: "test", fn: (e) => e.dir === (t === "d") };
        }
        case "-maxdepth":
          maxDepth = parseIntArg("find", need(tok), "depth");
          return { k: "true" };
        case "-mindepth":
          minDepth = parseIntArg("find", need(tok), "depth");
          return { k: "true" };
        case "-mtime":
        case "-mmin": {
          const spec = need(tok);
          const unit = tok === "-mtime" ? 86_400_000 : 60_000;
          return {
            k: "test",
            fn: (e) => e.updated_at !== "" && cmpNum(spec, Math.floor((now - Date.parse(e.updated_at)) / unit), tok),
          };
        }
        case "-newer": {
          const ref = need(tok);
          const f = ctx.fileMap.get(resolvePath(ctx, ref));
          const refTime = f ? f.updated_at : isDir(ctx, resolvePath(ctx, ref)) ? dirStats(ctx, resolvePath(ctx, ref)).updated_at : null;
          if (refTime === null) throw new ShellError(`find: '${ref}': No such file or directory`);
          return { k: "test", fn: (e) => e.updated_at > refTime };
        }
        case "-size": {
          const spec = need(tok);
          const m = /^([+-]?)(\d+)([ckMGb]?)$/.exec(spec);
          if (!m) throw new ShellError(`find: invalid -size '${spec}'`);
          const unit = { c: 1, k: 1024, M: 1024 ** 2, G: 1024 ** 3, b: 512, "": 512 }[m[3]!]!;
          const v = parseInt(m[2]!, 10);
          return {
            k: "test",
            fn: (e) => {
              if (e.dir) return false;
              const units = Math.ceil(e.size / unit);
              return m[1] === "+" ? units > v : m[1] === "-" ? units < v : units === v;
            },
          };
        }
        case "-empty":
          return { k: "test", fn: (e) => e.empty };
        case "-print":
        case "-true":
          return { k: "true" };
        case "-false":
          return { k: "not", a: { k: "true" } };
        case "-exec":
        case "-execdir":
        case "-ok":
          throw new ShellError("find: -exec is not supported; pipe to xargs instead (e.g. find . -name '*.md' | xargs grep -l TODO)");
        case "-delete":
        case "-fprint":
          throw new ShellError(`drive_sh is read-only: find ${tok} is not allowed`);
        default:
          throw new ShellError(`find: unknown predicate '${tok}'`);
      }
    };
    const parseAnd = (): FindNode => {
      let left = parsePrimary();
      while (k < expr.length && expr[k] !== "-o" && expr[k] !== "-or" && expr[k] !== ")") {
        if (expr[k] === "-a" || expr[k] === "-and") k++;
        left = { k: "and", a: left, b: parsePrimary() };
      }
      return left;
    };
    const parseOr = (): FindNode => {
      let left = parseAnd();
      while (expr[k] === "-o" || expr[k] === "-or") {
        k++;
        left = { k: "or", a: left, b: parseAnd() };
      }
      return left;
    };
    const tree: FindNode = expr.length ? parseOr() : { k: "true" };
    if (k < expr.length) throw new ShellError(`find: unexpected '${expr[k]}'`);
    const evalNode = (n: FindNode, e: FindEntry): boolean => {
      switch (n.k) {
        case "true":
          return true;
        case "test":
          return n.fn(e);
        case "not":
          return !evalNode(n.a, e);
        case "and":
          return evalNode(n.a, e) && evalNode(n.b, e);
        case "or":
          return evalNode(n.a, e) || evalNode(n.b, e);
      }
    };

    let status = 0;
    for (const start of starts) {
      const root = resolvePath(ctx, start);
      const entries: FindEntry[] = [];
      const file = ctx.fileMap.get(root);
      if (file) {
        entries.push({ display: start, path: root, name: baseName(start), dir: false, size: file.size, updated_at: file.updated_at, depth: 0, empty: file.size === 0 });
      } else if (isDir(ctx, root)) {
        const s = dirStats(ctx, root);
        entries.push({ display: start, path: root, name: start === "." ? "." : baseName(start), dir: true, size: 0, updated_at: s.updated_at, depth: 0, empty: s.count === 0 });
        const prefix = root ? `${root}/` : "";
        const subdirs = [...ctx.dirs].filter((d) => d && d.startsWith(prefix));
        for (const d of subdirs) {
          const ds = dirStats(ctx, d);
          entries.push({ display: displayUnder(start, root, d), path: d, name: baseName(d), dir: true, size: 0, updated_at: ds.updated_at, depth: d.slice(prefix.length).split("/").length, empty: false });
        }
        for (const f of filesUnder(ctx, root)) {
          entries.push({ display: displayUnder(start, root, f.path), path: f.path, name: baseName(f.path), dir: false, size: f.size, updated_at: f.updated_at, depth: f.path.slice(prefix.length).split("/").length, empty: f.size === 0 });
        }
        entries.sort((a, b) => cmpStr(a.path, b.path));
      } else {
        io.err.line(`find: '${start}': No such file or directory`);
        status = 1;
        continue;
      }
      for (const e of entries) {
        if (io.out.full) break;
        if (e.depth > maxDepth || e.depth < minDepth) continue;
        if (evalNode(tree, e)) io.out.line(e.display);
      }
    }
    return status;
  },
);

// --- xargs ----------------------------------------------------------------------

def("xargs", "xargs [-I REPL] [-n N] [-0] [COMMAND [ARGS...]]  (default: echo)", async (ctx, args, io) => {
  const o = getopt("xargs", args, "I:n:0rtL:d:", { "null": "0", "no-run-if-empty": "r", "max-args": "n:", replace: "I:" }, true);
  const repl = lastVal(o, "I");
  const perCall = lastVal(o, "n") ?? lastVal(o, "L");
  const cmd = o.rest.length ? o.rest : ["echo"];
  const input = io.stdin ?? "";
  let items: string[];
  const delim = lastVal(o, "d");
  if (o.flags.has("0")) items = input.split("\0").filter((s) => s !== "");
  else if (delim !== undefined) items = input.split(unescapeC(delim)).filter((s) => s !== "");
  else if (repl !== undefined || lastVal(o, "L") !== undefined) items = splitLines(input).map((l) => l.trim()).filter(Boolean);
  else items = splitXargsWords(input);
  if (items.length === 0) return 0;

  let status = 0;
  const runOne = async (argv: string[]) => {
    const code = await runSimple(ctx, argv, { stdin: null, out: io.out, err: io.err });
    if (code !== 0) status = 123;
  };
  if (repl !== undefined) {
    for (const item of items) {
      if (io.out.full) break;
      await runOne(cmd.map((a) => a.split(repl).join(item)));
    }
  } else if (perCall !== undefined) {
    const n = Math.max(1, parseIntArg("xargs", perCall));
    for (let j = 0; j < items.length && !io.out.full; j += n) await runOne([...cmd, ...items.slice(j, j + n)]);
  } else {
    await runOne([...cmd, ...items]);
  }
  return status;
});

function splitXargsWords(input: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|((?:\\.|[^\s"'])+)/g;
  for (const m of input.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]!.replace(/\\(.)/g, "$1"));
  return out;
}

// --- drive-specific commands -----------------------------------------------------

def("stat", "stat PATH...                  seq (for base_seq), size, updated, author, type", async (ctx, args, io) => {
  const o = getopt("stat", args, "cL", {});
  if (o.rest.length === 0) throw new ShellError("stat: missing operand");
  let status = 0;
  o.rest.forEach((op, idx) => {
    const p = resolvePath(ctx, op);
    const f = ctx.fileMap.get(p);
    if (idx > 0) io.out.line("");
    if (f) {
      io.out.line(`path: ${f.path}`);
      io.out.line(`seq: ${f.seq}`);
      io.out.line(`size: ${f.size}`);
      io.out.line(`updated_at: ${f.updated_at}`);
      io.out.line(`updated_by: ${f.updated_by}`);
      io.out.line(`content_type: ${f.content_type}`);
      io.out.line(`storage: ${f.storage}`);
      io.out.line(`sha256: ${f.hash}`);
    } else if (isDir(ctx, p)) {
      const s = dirStats(ctx, p);
      io.out.line(`path: ${p ? `${p}/` : "/"}`);
      io.out.line("type: directory");
      io.out.line(`files: ${s.count}`);
      io.out.line(`size: ${s.size}`);
      io.out.line(`updated_at: ${s.updated_at || "-"}`);
    } else {
      io.err.line(`stat: cannot stat '${op}': No such file or directory`);
      status = 1;
    }
  });
  return status;
});

def("search", "search [-n LIMIT] QUERY... [--in DIR]  ranked full-text search (FTS5) with snippets", async (ctx, args, io) => {
  if (!ctx.fs.search) throw new ShellError("search: not available");
  const o = getopt("search", args, "n:p:", { limit: "n:", in: "p:", prefix: "p:" });
  const q = o.rest.join(" ").trim();
  if (!q) throw new ShellError("search: usage: search [-n LIMIT] QUERY... [--in DIR]");
  const limit = Math.min(100, Math.max(1, lastVal(o, "n") ? parseIntArg("search", lastVal(o, "n")!) : 20));
  const dirArg = lastVal(o, "p");
  let prefix: string | undefined;
  if (dirArg !== undefined) {
    const p = resolvePath(ctx, dirArg);
    prefix = p ? (ctx.fileMap.has(p) ? p : `${p}/`) : undefined;
  } else if (ctx.cwd) prefix = `${ctx.cwd}/`;
  const res = await ctx.fs.search(q, prefix, limit);
  if (typeof res === "string") {
    io.err.line(`search: ${res}`);
    return 2;
  }
  for (const h of res) io.out.line(`${h.path} (seq ${h.seq}): ${h.snippet.replace(/\s+/g, " ").trim()}`);
  return res.length ? 0 : 1;
});

def("history", "history PATH                  versions (seq, time, author, size); read one with drive_read version=N", async (ctx, args, io) => {
  if (!ctx.fs.history) throw new ShellError("history: not available");
  if (args.length !== 1) throw new ShellError("history: usage: history PATH");
  const p = resolvePath(ctx, args[0]!);
  const res = await ctx.fs.history(p);
  if (typeof res === "string") {
    io.err.line(`history: ${res}`);
    return 1;
  }
  io.out.line(`${"SEQ".padStart(8)}  ${"UPDATED".padEnd(16)}  ${"SIZE".padStart(9)}  AUTHOR`);
  for (const v of res) {
    io.out.line(`${String(v.seq).padStart(8)}  ${shortTime(v.updated_at).padEnd(16)}  ${(v.deleted ? "deleted" : String(v.size)).padStart(9)}  ${v.updated_by}`);
  }
  return 0;
});

def("df", "df                            drive usage, limits and capabilities", async (ctx, _args, io) => {
  if (!ctx.fs.info) throw new ShellError("df: not available");
  const info = await ctx.fs.info();
  for (const [k, v] of Object.entries(info)) io.out.line(`${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
  return 0;
});

const WRITE_COMMANDS = new Set(["rm", "mv", "cp", "touch", "mkdir", "rmdir", "tee", "chmod", "chown", "ln", "truncate", "dd", "install", "patch"]);

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function runSimple(ctx: Ctx, argv: string[], io: IO): Promise<number> {
  ctx.commandsRun++;
  if (ctx.commandsRun > ctx.limits.maxCommands) {
    throw new FatalShellError(`command limit exceeded (${ctx.limits.maxCommands} invocations)`);
  }
  checkDeadline(ctx);
  const [name, ...args] = argv;
  if (name === undefined) return 0;
  const fn = Object.prototype.hasOwnProperty.call(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!fn) {
    if (WRITE_COMMANDS.has(name)) {
      io.err.line(`${name}: drive_sh is read-only; use drive_write, drive_edit, drive_move or drive_delete`);
      return 126;
    }
    io.err.line(`${name}: command not found (run 'help' for the supported commands)`);
    return 127;
  }
  try {
    return await fn(ctx, args, io);
  } catch (err) {
    if (err instanceof FatalShellError) throw err;
    if (err instanceof ShellError) {
      io.err.line(err.message);
      return err.exitCode;
    }
    throw err;
  }
}

async function runPipeline(ctx: Ctx, p: Pipeline, finalOut: Stream, err: Stream): Promise<number> {
  let stdin: string | null = null;
  let code = 0;
  for (let idx = 0; idx < p.commands.length; idx++) {
    const c = p.commands[idx]!;
    const last = idx === p.commands.length - 1;
    const argv = c.argv.flatMap((w) => expandWord(ctx, w));
    const out = last ? finalOut : new Stream(ctx.limits.maxStreamChars);
    let cmdStdin = stdin;
    let discardOut = false;
    let discardErr = false;
    let merge = false;
    for (const r of c.redirects) {
      if (r.kind === "discard") {
        if (r.fd === 1) discardOut = true;
        else discardErr = true;
      } else if (r.kind === "merge") merge = true;
      else {
        const path = resolvePath(ctx, r.target.text);
        const f = ctx.fileMap.get(path);
        if (!f) {
          err.line(`sh: ${r.target.text}: No such file or directory`);
          return 1;
        }
        const text = await readFileText(ctx, "sh", f);
        if (text === null) {
          err.line(`sh: ${r.target.text}: binary file`);
          return 1;
        }
        cmdStdin = text;
      }
    }
    const cmdOut = discardOut ? new Stream(0) : out;
    const cmdErr = discardErr ? new Stream(0) : merge ? cmdOut : err;
    code = await runSimple(ctx, argv, { stdin: cmdStdin, out: cmdOut, err: cmdErr });
    if (!last) {
      if (out.full && !discardOut) {
        // Downstream commands see only the first part of this output, so their answer is incomplete: say so.
        ctx.pipeOverflow = true;
        err.line(
          `sh: ${argv[0] ?? "command"}: output passed down the pipe was cut at ${ctx.limits.maxStreamChars} characters; ` +
            "results downstream may be incomplete (give the file to the command directly, e.g. grep -c PATTERN FILE)",
        );
      }
      stdin = out.toString();
    }
  }
  return code;
}

/** Run a command line against the drive. Never throws for user errors; they land in stderr / exit_code. */
export async function runShell(command: string, fs: ShellFs, limits: Partial<ShellLimits> = {}): Promise<ShellResult> {
  const lim: ShellLimits = { ...DEFAULT_SHELL_LIMITS, ...limits };
  const out = new Stream(lim.maxStreamChars);
  const err = new Stream(64 * 1024);
  if (command.length > MAX_SHELL_COMMAND_CHARS) {
    return { stdout: "", stderr: `sh: command too long (max ${MAX_SHELL_COMMAND_CHARS} characters)\n`, exit_code: 2, truncated: false };
  }
  let pipelines: Pipeline[];
  try {
    pipelines = parse(command);
  } catch (e) {
    if (e instanceof ShellError) return { stdout: "", stderr: `sh: ${e.message}\n`, exit_code: 2, truncated: false };
    throw e;
  }

  const files = (await fs.files()).slice().sort((a, b) => cmpStr(a.path, b.path));
  const dirs = new Set<string>([""]);
  for (const f of files) {
    const segs = f.path.split("/");
    for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join("/"));
  }
  const ctx: Ctx = {
    fs,
    limits: lim,
    cwd: "",
    files,
    fileMap: new Map(files.map((f) => [f.path, f])),
    dirs,
    textCache: new Map(),
    pipeOverflow: false,
    bytesRead: 0,
    deadline: Date.now() + lim.timeoutMs,
    commandsRun: 0,
  };

  let code = 0;
  try {
    for (const p of pipelines) {
      if (p.connector === "&&" && code !== 0) continue;
      if (p.connector === "||" && code === 0) continue;
      code = await runPipeline(ctx, p, out, err);
    }
  } catch (e) {
    if (!(e instanceof FatalShellError)) throw e;
    err.line(`sh: ${e.message}`);
    code = e.exitCode;
  }

  let stdout = out.toString();
  let truncated = out.full || ctx.pipeOverflow;
  if (stdout.length > lim.maxOutputChars) {
    const omitted = stdout.length - lim.maxOutputChars;
    let cut = stdout.lastIndexOf("\n", lim.maxOutputChars);
    if (cut < lim.maxOutputChars / 2) cut = lim.maxOutputChars;
    stdout = stdout.slice(0, cut + 1);
    truncated = true;
    stdout += `\n[output truncated: ~${omitted} more characters; narrow with head, grep, or a more specific path]\n`;
  } else if (truncated) {
    stdout += `\n[output truncated; narrow with head, grep, or a more specific path]\n`;
  }
  return { stdout, stderr: err.toString(), exit_code: code, truncated };
}

/** Render a ShellResult as tool output text. */
export function formatShellResult(r: ShellResult): string {
  let text = r.stdout;
  if (r.stderr) text += `${text && !text.endsWith("\n") ? "\n" : ""}[stderr]\n${r.stderr}`;
  if (!text) text = "(no output)\n";
  if (r.exit_code !== 0) text += `${text.endsWith("\n") ? "" : "\n"}[exit code ${r.exit_code}]`;
  return text.replace(/\n$/, "");
}

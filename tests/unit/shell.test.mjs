import assert from "node:assert/strict";
import test from "node:test";
import { breToJs, formatShellResult, runShell } from "../../worker/src/shell.ts";

const DATA = {
  ".clankerignore": ".DS_Store\n",
  "notes/todo.md": "# Todo\n- buy milk\n- TODO: fix sync\n- call bob\n",
  "notes/ideas.md": "idea one\nTODO later\nidea three\n",
  "notes/archive/2025.md": "old stuff\n",
  "projects/alpha/README.md": "# Alpha\nstatus: active\n",
  "projects/alpha/log.txt": "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\n",
  "projects/beta notes.md": "spaces in name\n",
  "img/cat.png": null,
};

function makeFs(data = DATA, extra = {}) {
  const paths = Object.keys(data);
  return {
    files: async () =>
      paths.map((p, i) => ({
        path: p,
        size: data[p] === null ? 5000 : new TextEncoder().encode(data[p]).length,
        seq: i + 1,
        updated_at: `2026-12-${String(i + 1).padStart(2, "0")}T10:00:00.000Z`,
        updated_by: "agent",
        content_type: data[p] === null ? "image/png" : "text/markdown; charset=utf-8",
        storage: "inline",
        hash: "0".repeat(64),
      })),
    readText: async (f) => data[f.path] ?? null,
    search: async (q, prefix, limit) => [{ path: "notes/todo.md", seq: 2, snippet: `[${q}] in ${prefix ?? "/"} (${limit})` }],
    history: async (path) =>
      path === "missing.md"
        ? `no history found for '${path}'`
        : [
            { seq: 9, size: 0, deleted: true, updated_at: "2026-12-05T08:00:00.000Z", updated_by: "laptop" },
            { seq: 3, size: 42, deleted: false, updated_at: "2026-12-01T08:00:00.000Z", updated_by: "agent" },
          ],
    info: async () => ({ live_files: paths.length, blob_storage: false }),
    ...extra,
  };
}

async function sh(cmd, fs = makeFs(), limits) {
  return runShell(cmd, fs, limits);
}

async function out(cmd) {
  const r = await sh(cmd);
  assert.equal(r.stderr, "", `unexpected stderr for ${cmd}: ${r.stderr}`);
  return r.stdout;
}

test("ls lists directories with a trailing slash and hides dotfiles unless -a", async () => {
  assert.equal(await out("ls"), "img/\nnotes/\nprojects/\n");
  assert.equal(await out("ls -a"), ".clankerignore\nimg/\nnotes/\nprojects/\n");
  assert.equal(await out("ls notes"), "archive/\nideas.md\ntodo.md\n");
  assert.equal(await out("ls /notes/archive/"), "2025.md\n");
  assert.match(await out("ls -l notes"), /^d +10 +2026-12-04 10:00 +archive\/ +\(1 file\)\n- +31 +2026-12-03 10:00 +ideas\.md\n/);
  assert.equal(await out("ls -t notes"), "archive/\nideas.md\ntodo.md\n"); // dirs take their newest file's time
  assert.equal(await out("ls notes/todo.md"), "notes/todo.md\n");
  const missing = await sh("ls nope");
  assert.equal(missing.exit_code, 2);
  assert.match(missing.stderr, /cannot access 'nope'/);
});

test("tree, find and globs walk the virtual directory tree", async () => {
  const tree = await out("tree projects");
  assert.equal(tree, "projects\n├── alpha/\n│   ├── README.md\n│   └── log.txt\n└── beta notes.md\n\n1 directory, 3 files\n");
  assert.equal(await out("tree -L 1 -d"), ".\n├── img/\n├── notes/\n└── projects/\n\n3 directories\n");

  assert.equal(await out("find notes -name '*.md'"), "notes/archive/2025.md\nnotes/ideas.md\nnotes/todo.md\n");
  assert.equal(await out("find . -maxdepth 1 -type d"), ".\n./img\n./notes\n./projects\n");
  assert.equal(await out("find projects -type f ! -name '*.md'"), "projects/alpha/log.txt\n");
  assert.equal(await out("find . -name '*.txt' -o -name '*.png'"), "./img/cat.png\n./projects/alpha/log.txt\n");
  assert.equal(await out("find notes -path '*archive*' -type f"), "notes/archive/2025.md\n");
  assert.equal(await out("find . -newer projects/alpha/log.txt"), ".\n./img\n./img/cat.png\n./projects\n./projects/beta notes.md\n");
  assert.equal(await out("find . -size +1k"), "./img/cat.png\n");
  assert.match((await sh("find . -exec cat {} ;")).stderr, /-exec is not supported/);
  assert.match((await sh("find . -delete")).stderr, /read-only/);

  assert.equal(await out("echo notes/*.md"), "notes/ideas.md notes/todo.md\n");
  assert.equal(await out("ls **/*.txt"), "projects/alpha/log.txt\n");
  assert.equal(await out("echo projects/alpha/*.{md,txt}"), "projects/alpha/README.md projects/alpha/log.txt\n");
  assert.equal(await out("echo 'notes/*.md' nomatch*"), "notes/*.md nomatch*\n");
  assert.equal(await out("cat projects/beta\\ notes.md 'projects/beta notes.md'"), "spaces in name\nspaces in name\n");
});

test("cat, head, tail, wc, sed read files and stdin", async () => {
  assert.equal(await out("cat -n notes/ideas.md"), "     1\tidea one\n     2\tTODO later\n     3\tidea three\n");
  assert.equal(await out("head -3 projects/alpha/log.txt"), "a\nb\nc\n");
  assert.equal(await out("head -n 2 notes/ideas.md notes/todo.md"), "==> notes/ideas.md <==\nidea one\nTODO later\n\n==> notes/todo.md <==\n# Todo\n- buy milk\n");
  assert.equal(await out("tail -n 2 projects/alpha/log.txt"), "k\nl\n");
  assert.equal(await out("tail -n +11 projects/alpha/log.txt"), "k\nl\n");
  assert.equal(await out("wc -l projects/alpha/log.txt"), "12 projects/alpha/log.txt\n");
  assert.equal(await out("cat notes/ideas.md | wc -l"), "3\n");
  assert.equal(await out("sed -n '2,4p' projects/alpha/log.txt"), "b\nc\nd\n");
  assert.equal(await out("sed -n '/TODO/p' notes/todo.md"), "- TODO: fix sync\n");
  assert.equal(await out("sed 's/idea/IDEA/' notes/ideas.md"), "IDEA one\nTODO later\nIDEA three\n");
  assert.equal(await out("sed -E 's/(idea) (.*)/\\2 \\1/' notes/ideas.md"), "one idea\nTODO later\nthree idea\n");
  assert.equal(await out("sed '2q' notes/ideas.md"), "idea one\nTODO later\n");
  assert.equal(await out("sed '/TODO/d' notes/ideas.md"), "idea one\nidea three\n");
  assert.equal(await out("sed -n '$p' projects/alpha/log.txt"), "l\n");
  assert.match((await sh("sed -i 's/a/b/' notes/ideas.md")).stderr, /read-only/);

  const bin = await sh("cat img/cat.png");
  assert.equal(bin.exit_code, 1);
  assert.match(bin.stderr, /binary or non-UTF-8 file \(5000 bytes, image\/png\)/);
  const dir = await sh("cat notes");
  assert.match(dir.stderr, /notes: Is a directory/);
});

test("grep searches recursively with GNU-style output, context and filters", async () => {
  assert.equal(await out("grep -rn TODO"), "notes/ideas.md:2:TODO later\nnotes/todo.md:3:- TODO: fix sync\n");
  assert.equal(await out("grep -rn TODO ."), "./notes/ideas.md:2:TODO later\n./notes/todo.md:3:- TODO: fix sync\n");
  assert.equal(await out("grep TODO notes"), "notes/ideas.md:TODO later\nnotes/todo.md:- TODO: fix sync\n");
  assert.equal(await out("grep -n milk notes/todo.md"), "2:- buy milk\n");
  assert.equal(await out("grep -il 'todo' -r notes"), "notes/ideas.md\nnotes/todo.md\n");
  assert.equal(await out("grep -c idea notes/ideas.md"), "2\n");
  assert.equal(await out("grep -rL TODO notes"), "notes/archive/2025.md\n");
  assert.equal(await out("grep 'milk\\|bob' notes/todo.md"), "- buy milk\n- call bob\n");
  assert.equal(await out("grep -E 'milk|bob' notes/todo.md"), "- buy milk\n- call bob\n");
  assert.equal(await out("grep -o 'b[a-z]*' notes/todo.md"), "buy\nbob\n");
  assert.equal(await out("grep -w 'idea' notes/ideas.md | wc -l"), "2\n");
  assert.equal(await out("grep -v idea notes/ideas.md"), "TODO later\n");
  assert.equal(await out("grep -F '[' notes/todo.md || echo none"), "none\n");
  assert.equal(await out("grep -n -A1 milk notes/todo.md"), "2:- buy milk\n3-- TODO: fix sync\n");
  assert.equal(await out("grep -C1 e projects/alpha/log.txt"), "d\ne\nf\n");
  assert.equal(await out("grep -n -e b -e k projects/alpha/log.txt"), "2:b\n11:k\n");
  assert.equal(await out("grep -B1 -n '^[bk]$' projects/alpha/log.txt"), "1-a\n2:b\n--\n10-j\n11:k\n");
  assert.equal(await out("grep -rn TODO --include='*.md' --exclude-dir=archive ."), "./notes/ideas.md:2:TODO later\n./notes/todo.md:3:- TODO: fix sync\n");
  assert.equal(await out("grep -rh '^#' projects"), "# Alpha\n");
  assert.equal(await out("grep -m1 -r idea notes"), "notes/ideas.md:idea one\n");
  assert.equal(await out("grep -x 'idea one' notes/ideas.md"), "idea one\n");
  assert.equal(await out("printf 'v2025\\nv1\\n' | grep '[[:digit:]]\\{4\\}'"), "v2025\n");
});

test("grep exit codes follow GNU semantics", async () => {
  const none = await sh("grep zzz notes/todo.md");
  assert.equal(none.exit_code, 1);
  assert.equal(formatShellResult(none), "(no output)\n[exit code 1]");
  const missing = await sh("grep x nope.md");
  assert.equal(missing.exit_code, 2);
  assert.match(missing.stderr, /nope\.md: No such file or directory/);
  const quiet = await sh("grep -q milk notes/todo.md && echo yes");
  assert.equal(quiet.stdout, "yes\n");
  const badRe = await sh("grep -E '(' notes/todo.md");
  assert.equal(badRe.exit_code, 2);
  assert.match(badRe.stderr, /invalid regular expression/);
});

test("rg, egrep and fgrep aliases", async () => {
  assert.equal(await out("rg -i alpha"), "projects/alpha/README.md:1:# Alpha\n");
  assert.equal(await out("rg TODO -g '*.md' notes -l"), "notes/ideas.md\nnotes/todo.md\n");
  assert.equal(await out("egrep 'one|three' notes/ideas.md"), "idea one\nidea three\n");
  assert.equal(await out("fgrep '.' notes/archive/2025.md || echo none"), "none\n");
});

test("pipes, sort, uniq, cut, tr, xargs and control operators", async () => {
  assert.equal(await out("grep -rl TODO . | xargs head -1"), "==> ./notes/ideas.md <==\nidea one\n\n==> ./notes/todo.md <==\n# Todo\n");
  assert.equal(await out("find notes -name '*.md' | xargs -I{} echo file: {}"), "file: notes/archive/2025.md\nfile: notes/ideas.md\nfile: notes/todo.md\n");
  assert.equal(await out("printf 'b\\na\\nb\\nc\\n' | sort | uniq -c | sort -rn | head -1"), "      2 b\n");
  assert.equal(await out("printf '10\\n9\\n100\\n' | sort -n"), "9\n10\n100\n");
  assert.equal(await out("printf '10\\n9\\n100\\n' | sort -nr"), "100\n10\n9\n");
  assert.equal(await out("printf 'a:1\\nb:3\\nc:2\\n' | sort -t: -k2 -n | cut -d: -f1"), "a\nc\nb\n");
  assert.equal(await out("echo Hello | tr a-z A-Z"), "HELLO\n");
  assert.equal(await out("echo hello | tr -d l"), "heo\n");
  assert.equal(await out("grep -rc TODO notes | grep -v ':0' | cut -d: -f1"), "notes/ideas.md\nnotes/todo.md\n");
  assert.equal(await out("false && echo no; echo yes"), "yes\n");
  assert.equal(await out("false || echo fallback"), "fallback\n");
  assert.equal(await out("true && echo a && echo b"), "a\nb\n");
  assert.equal(await out("cd projects && ls && pwd"), "alpha/\nbeta notes.md\n/projects\n");
  assert.equal(await out("cat < notes/ideas.md | head -1"), "idea one\n");
  assert.equal(await out("basename notes/todo.md .md; dirname notes/todo.md"), "todo\nnotes\n");
  assert.equal(await out("ls notes # trailing comment"), "archive/\nideas.md\ntodo.md\n");
});

test("stderr redirection: 2>/dev/null discards, 2>&1 merges into the pipe", async () => {
  const discarded = await sh("cat nope.md notes/archive/2025.md 2>/dev/null");
  assert.equal(discarded.stdout, "old stuff\n");
  assert.equal(discarded.stderr, "");
  const merged = await sh("cat nope.md 2>&1 | wc -l");
  assert.equal(merged.stdout, "1\n");
  assert.equal(merged.stderr, "");
});

test("drive commands: stat, search, history, df", async () => {
  assert.match(await out("stat notes/todo.md"), /^path: notes\/todo\.md\nseq: 2\nsize: \d+\nupdated_at: 2026-12-02T10:00:00\.000Z\nupdated_by: agent\n/);
  assert.match(await out("stat notes"), /type: directory\nfiles: 3\n/);
  assert.equal(await out("search fix sync -n 5"), "notes/todo.md (seq 2): [fix sync] in / (5)\n");
  assert.equal(await out("cd notes && search milk"), "notes/todo.md (seq 2): [milk] in notes/ (20)\n");
  assert.equal(await out("search milk --in projects"), "notes/todo.md (seq 2): [milk] in projects/ (20)\n");
  assert.match(await out("history notes/todo.md"), /^ +SEQ +UPDATED +SIZE +AUTHOR\n +9 +2026-12-05 08:00 +deleted +laptop\n +3 +2026-12-01 08:00 +42 +agent\n$/);
  const h = await sh("history missing.md");
  assert.equal(h.exit_code, 1);
  assert.match(h.stderr, /no history found/);
  assert.equal(await out("df"), "live_files: 8\nblob_storage: false\n");
  assert.match(await out("help"), /read-only shell over the drive[\s\S]*grep /);
});

test("writes, substitutions and unsupported syntax are rejected without side effects", async () => {
  for (const [cmd, re] of [
    ["echo hi > notes/x.md", /read-only: output redirection/],
    ["echo hi >> notes/x.md", /read-only: output redirection/],
    ["cat notes/todo.md | tee copy.md", /tee: drive_sh is read-only/],
    ["rm notes/todo.md", /rm: drive_sh is read-only/],
    ["mv a b", /mv: drive_sh is read-only/],
    ["echo $(ls)", /substitution .* not supported/],
    ["echo $HOME", /variables .* not supported/],
    ["echo `ls`", /command substitution/],
    ["(ls)", /subshells/],
    ["sleep 1 &", /background jobs/],
    ["cat <<EOF", /here-documents/],
    ["awk '{print}' notes/todo.md", /awk: command not found/],
    ["echo 'unterminated", /unterminated single quote/],
    ["ls |", /syntax error/],
    ["&& ls", /syntax error/],
  ]) {
    const r = await sh(cmd);
    assert.notEqual(r.exit_code, 0, cmd);
    assert.match(r.stderr, re, cmd);
  }
  // `$` that is not a substitution stays literal
  assert.equal(await out("echo cost: 5$"), "cost: 5$\n");
  assert.equal(await out("grep 'sync$' notes/todo.md"), "- TODO: fix sync\n");
  assert.equal(await out("echo hi >/dev/null; echo shown"), "shown\n");
});

test("limits: output truncation, read budget and command fan-out", async () => {
  const big = { "big.md": "x".repeat(200) + "\n" };
  for (let i = 0; i < 400; i++) big[`many/f${i}.md`] = `line ${i}\n`;
  const fs = makeFs(big);

  const truncated = await runShell("cat big.md big.md big.md", fs, { maxOutputChars: 300 });
  assert.equal(truncated.truncated, true);
  assert.match(truncated.stdout, /\[output truncated: ~\d+ more characters/);

  const budget = await runShell("grep -r line many", fs, { maxReadBytes: 100 });
  assert.notEqual(budget.exit_code, 0);
  assert.match(budget.stderr, /read budget exceeded/);

  const fanout = await runShell("find many -type f | xargs -I{} cat {}", fs, { maxCommands: 50 });
  assert.match(fanout.stderr, /command limit exceeded/);

  const cutPipe = await runShell("cat big.md big.md | wc -c", fs, { maxStreamChars: 250 });
  assert.equal(cutPipe.stdout.split("\n")[0], "250");
  assert.equal(cutPipe.truncated, true);
  assert.match(cutPipe.stderr, /cat: output passed down the pipe was cut at 250 characters/);

  const tooLong = await runShell("echo " + "a".repeat(20_000), fs);
  assert.equal(tooLong.exit_code, 2);
  assert.match(tooLong.stderr, /command too long/);
});

test("path scoping: only files returned by ShellFs.files exist", async () => {
  const scoped = makeFs({ "team/a.md": "alpha\n" });
  const r = await runShell("cat ../../secret.md; ls /; grep -r alpha /", scoped);
  assert.match(r.stderr, /secret\.md: No such file or directory/);
  assert.equal(r.stdout, "team/\n/team/a.md:alpha\n");
});

test("review regressions: numeric shorthand, tr -c, sed n, bad globs, history hint", async () => {
  const data = { "a.md": "1\n2\n3\n4\n5\n6\n-1 here\n" };
  const run = (cmd) => sh(cmd, makeFs(data));
  assert.equal((await run("head -n -5 a.md")).stdout, "1\n2\n");
  assert.equal((await run("head -2 a.md")).stdout, "1\n2\n");
  assert.equal((await run("grep -e -1 a.md")).stdout, "-1 here\n");
  assert.equal((await run("grep -- -1 a.md")).stdout, "-1 here\n");
  assert.equal((await run("grep -1 here a.md")).stdout, "6\n-1 here\n");
  assert.equal((await run("echo abc123 | tr -cd '[:digit:]'")).stdout, "123");
  assert.equal((await run("echo 'a,,b  c' | tr -cs '[:alnum:]' '\\n'")).stdout, "a\nb\nc\n");
  assert.equal((await run("echo aabbcc | tr -s a-z A-Z")).stdout, "ABC\n");
  assert.equal((await run("echo héllo | wc -m")).stdout, "6\n");
  assert.equal((await run("sed -n '1n;=' a.md")).stdout, "2\n3\n4\n5\n6\n7\n");
  for (const cmd of ["grep --include='[z-a]' x .", "find . -name '[z-a]'"]) {
    const r = await run(cmd);
    assert.equal(r.exit_code, 2, cmd);
    assert.match(r.stderr, /invalid glob pattern '\[z-a\]'/);
  }
  assert.match((await run("help")).stdout, /drive_read version=N/);
});

test("breToJs translates POSIX basic regex to JS", () => {
  assert.equal(breToJs("a\\|b"), "a|b");
  assert.equal(breToJs("\\(ab\\)\\{2\\}"), "(ab){2}");
  assert.equal(breToJs("a+b?(c)"), "a\\+b\\?\\(c\\)");
  assert.equal(breToJs("[[:space:]]x"), "[\\s]x");
  assert.equal(breToJs("\\<word\\>"), "\\bword\\b");
});

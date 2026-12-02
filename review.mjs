#!/usr/bin/env node
// diff-review: shows the working tree's changes in a GitHub-like diff view in the browser,
// collects line comments, and prints them to stdout when the reviewer submits.
//
// Usage: node review.mjs [--base <rev>] [--reset] [--no-open] [--port <n>]
//   --base <rev>  compare against this revision instead of HEAD (kept across rounds)
//   --reset       forget earlier rounds and start a fresh review
//   --no-open     print the URL instead of opening a browser
//
// Exit: prints a REVIEW block to stdout. Status is one of
//   changes_requested  (comments were left)
//   approved           (submitted with no comments)
//   cancelled          (reviewer pressed Cancel)

import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));

function parseArgs(argv) {
  const out = { base: null, reset: false, open: true, port: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base") out.base = argv[++i];
    else if (a === "--reset") out.reset = true;
    else if (a === "--no-open") out.open = false;
    else if (a === "--port") out.port = Number(argv[++i]);
    else if (a === "-h" || a === "--help") {
      console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 15).join("\n"));
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return out;
}

function git(argv, opts = {}) {
  return execFileSync("git", argv, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

let repoRoot;
try {
  repoRoot = git(["rev-parse", "--show-toplevel"]).trim();
} catch {
  console.error("diff-review: not inside a git repository");
  process.exit(2);
}

const stateDir = resolve(repoRoot, git(["rev-parse", "--git-path", "diff-review"], { cwd: repoRoot }).trim());
const statePath = join(stateDir, "state.json");
mkdirSync(stateDir, { recursive: true });

let state = {};
if (!args.reset && existsSync(statePath)) {
  try {
    state = JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    state = {};
  }
}

const hasHead = (() => {
  try {
    git(["rev-parse", "--verify", "HEAD"], { cwd: repoRoot });
    return true;
  } catch {
    return false;
  }
})();
const EMPTY_TREE = git(["hash-object", "-t", "tree", "--stdin"], { cwd: repoRoot, input: "" }).trim();

// The base is the revision the whole review compares against. It sticks across rounds so the
// reviewer always sees everything the session changed, unless --base is given again.
const baseRev = args.base ?? state.baseRev ?? (hasHead ? "HEAD" : null);
const baseTree = baseRev ? git(["rev-parse", `${baseRev}^{tree}`], { cwd: repoRoot }).trim() : EMPTY_TREE;

// Snapshot the working tree (tracked + untracked, honouring .gitignore) as a tree object,
// using a throwaway index so the real index is never touched.
function snapshotWorktree() {
  const idx = join(tmpdir(), `diff-review-index-${process.pid}-${Date.now()}`);
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  try {
    if (hasHead) git(["read-tree", "HEAD"], { cwd: repoRoot, env });
    git(["add", "-A", "--", "."], { cwd: repoRoot, env });
    return git(["write-tree"], { cwd: repoRoot, env }).trim();
  } finally {
    rmSync(idx, { force: true });
  }
}

const workTree = snapshotWorktree();
const round = (state.round ?? 0) + 1;
const prevTree = state.lastTree && state.lastTree !== workTree ? state.lastTree : null;

function rawDiff(from, to, { paths = [], context = 3 } = {}) {
  return git(
    ["diff", "--no-color", "--no-ext-diff", "-M", `-U${context}`, from, to, "--", ...paths],
    { cwd: repoRoot },
  );
}

// ---- unified diff parser ----------------------------------------------------------------

function unquote(p) {
  if (!p.startsWith('"')) return p;
  try {
    return JSON.parse(p);
  } catch {
    return p.slice(1, -1);
  }
}

function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/);
      file = {
        oldPath: m ? unquote(m[1]) : null,
        newPath: m ? unquote(m[2]) : null,
        status: "modified",
        binary: false,
        hunks: [],
        additions: 0,
        deletions: 0,
      };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    // Hunk line counts tell where a hunk ends, so a removed line like "-- x" is never
    // mistaken for a "--- a/path" header.
    const inHunk = hunk && (oldLeft > 0 || newLeft > 0);
    if (line.startsWith("\\")) {
      const last = hunk?.lines[hunk.lines.length - 1];
      if (last) last.noNewline = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("new file mode")) { file.status = "added"; continue; }
      if (line.startsWith("deleted file mode")) { file.status = "deleted"; continue; }
      if (line.startsWith("rename from ")) { file.status = "renamed"; file.oldPath = unquote(line.slice(12)); continue; }
      if (line.startsWith("rename to ")) { file.newPath = unquote(line.slice(10)); continue; }
      if (line.startsWith("Binary files ")) { file.binary = true; continue; }
      if (line.startsWith("--- ")) {
        const p = line.slice(4);
        if (p !== "/dev/null") file.oldPath = unquote(p).replace(/^a\//, "");
        continue;
      }
      if (line.startsWith("+++ ")) {
        const p = line.slice(4);
        if (p !== "/dev/null") file.newPath = unquote(p).replace(/^b\//, "");
        continue;
      }
      const hm = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      if (hm) {
        oldNo = Number(hm[1]);
        newNo = Number(hm[3]);
        oldLeft = hm[2] === undefined ? 1 : Number(hm[2]);
        newLeft = hm[4] === undefined ? 1 : Number(hm[4]);
        hunk = { oldStart: oldNo, oldLines: oldLeft, newStart: newNo, newLines: newLeft, header: hm[5].trim(), lines: [] };
        file.hunks.push(hunk);
      }
      continue;
    }
    const tag = line[0];
    const content = line.slice(1).replace(/\r$/, "");
    if (tag === "+") {
      hunk.lines.push({ type: "add", newNo: newNo++, content });
      file.additions++;
      newLeft--;
    } else if (tag === "-") {
      hunk.lines.push({ type: "del", oldNo: oldNo++, content });
      file.deletions++;
      oldLeft--;
    } else {
      // A context line (" x", or "" when an editor stripped the trailing space).
      hunk.lines.push({ type: "ctx", oldNo: oldNo++, newNo: newNo++, content });
      oldLeft--;
      newLeft--;
    }
  }
  for (const f of files) {
    f.path = f.status === "deleted" ? f.oldPath : f.newPath;
  }
  return files;
}

function buildPayload(from, to) {
  return parseDiff(rawDiff(from, to));
}

// ---- result formatting ------------------------------------------------------------------

function formatResult(status, review) {
  const comments = review?.comments ?? [];
  const general = (review?.general ?? "").trim();
  const out = [];
  out.push("=== DIFF REVIEW RESULT ===");
  out.push(`status: ${status}`);
  out.push(`round: ${round}`);
  out.push(`repo: ${repoRoot}`);
  out.push(`base: ${baseRev ?? "(empty tree)"}`);
  out.push(`comments: ${comments.length}${general ? " + general note" : ""}`);
  if (general) {
    out.push("");
    out.push("## General");
    out.push(general);
  }
  const byFile = new Map();
  for (const c of comments) {
    if (!byFile.has(c.path)) byFile.set(c.path, []);
    byFile.get(c.path).push(c);
  }
  let n = 0;
  for (const [path, list] of byFile) {
    list.sort((a, b) => a.startLine - b.startLine);
    for (const c of list) {
      n++;
      const range = c.startLine === c.endLine ? `${c.startLine}` : `${c.startLine}-${c.endLine}`;
      const side =
        c.side === "new"
          ? "new (current file)"
          : c.mode === "since"
            ? "old (as of the previous review round)"
            : `old (as of ${baseRev ?? "the empty tree"})`;
      out.push("");
      out.push(`## [${n}] ${path}:${range}  — ${side} side`);
      if (c.snippet?.length) {
        out.push("```" + (langOf(path) ?? ""));
        for (const s of c.snippet) out.push(`${s.marker}${String(s.no).padStart(5)} | ${s.content}`);
        out.push("```");
      }
      out.push(c.body.trim());
    }
  }
  out.push("");
  if (status === "approved") {
    out.push("The reviewer approved the changes with no comments.");
  } else if (status === "changes_requested") {
    out.push("Questions first: before changing any code, answer the reviewer's questions and ask any of");
    out.push("your own in chat, then wait for their reply. Build only once every question is settled,");
    out.push("then run the review again.");
    out.push("Line numbers on the new side refer to the file as it was when reviewed.");
  } else {
    out.push("The reviewer cancelled the review without submitting.");
  }
  out.push("=== END DIFF REVIEW RESULT ===");
  return out.join("\n");
}

function langOf(path) {
  const ext = extname(path).slice(1).toLowerCase();
  return ext || null;
}

// ---- http server ------------------------------------------------------------------------

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

function send(res, code, body, type = "application/json; charset=utf-8") {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

let finished = false;

function finish(status, review) {
  if (finished) return;
  finished = true;
  const text = formatResult(status, review);
  writeFileSync(join(stateDir, `round-${round}.md`), text + "\n");
  if (status === "approved") {
    rmSync(statePath, { force: true });
  } else if (status === "changes_requested") {
    writeFileSync(
      statePath,
      JSON.stringify(
        { baseRev, lastTree: workTree, round, lastComments: review?.comments ?? [], lastGeneral: review?.general ?? "" },
        null,
        2,
      ),
    );
  }
  process.stdout.write(text + "\n");
  setTimeout(() => process.exit(0), 200);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/api/review") {
      const files = buildPayload(baseTree, workTree);
      const sinceFiles = prevTree ? buildPayload(prevTree, workTree) : null;
      return send(res, 200, {
        repo: repoRoot,
        repoName: repoRoot.split(/[\\/]/).pop(),
        base: baseRev ?? "(empty tree)",
        round,
        files,
        sinceLast: sinceFiles,
        lastComments: state.lastComments ?? [],
        lastGeneral: state.lastGeneral ?? "",
      });
    }
    if (req.method === "GET" && url.pathname === "/api/file") {
      // The full-context diff for one file, used for "expand all lines".
      const path = url.searchParams.get("path");
      const oldPath = url.searchParams.get("oldPath") || path;
      const mode = url.searchParams.get("mode");
      const from = mode === "since" && prevTree ? prevTree : baseTree;
      const paths = oldPath && oldPath !== path ? [oldPath, path] : [path];
      const files = parseDiff(rawDiff(from, workTree, { paths, context: 1_000_000 }));
      return send(res, 200, files.find((f) => f.path === path) ?? files[0] ?? null);
    }
    if (req.method === "POST" && url.pathname === "/api/submit") {
      const review = JSON.parse((await readBody(req)) || "{}");
      const hasAny = (review.comments?.length ?? 0) > 0 || (review.general ?? "").trim() !== "";
      send(res, 200, { ok: true, status: hasAny ? "changes_requested" : "approved" });
      return finish(hasAny ? "changes_requested" : "approved", review);
    }
    if (req.method === "POST" && url.pathname === "/api/cancel") {
      send(res, 200, { ok: true });
      return finish("cancelled", null);
    }
    if (req.method === "GET") {
      const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      if (!/^[\w.-]+$/.test(name)) return send(res, 404, "not found", "text/plain");
      const file = join(here, "ui", name);
      if (!existsSync(file)) return send(res, 404, "not found", "text/plain");
      return send(res, 200, readFileSync(file), MIME[extname(file)] ?? "application/octet-stream");
    }
    send(res, 404, { error: "not found" });
  } catch (err) {
    send(res, 500, { error: String(err?.stack ?? err) });
  }
});

server.listen(args.port, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.error(`diff-review round ${round}: ${url}`);
  if (args.open) openBrowser(url);
});

function openBrowser(url) {
  const platform = process.platform;
  const [cmd, argv] =
    platform === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, argv, { stdio: "ignore", detached: true }).unref();
  } catch {
    console.error(`open ${url} in a browser`);
  }
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (!finished) {
      process.stdout.write("=== DIFF REVIEW RESULT ===\nstatus: cancelled\n(review process was stopped)\n=== END DIFF REVIEW RESULT ===\n");
    }
    process.exit(130);
  });
}

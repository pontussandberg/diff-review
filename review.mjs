#!/usr/bin/env node
// diff-review: shows the working tree's changes in a GitHub-like diff view in the browser,
// collects line comments, and prints them to stdout when the reviewer submits. See USAGE.

import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync, rmSync, readdirSync } from "node:fs";
import { join, resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { text as readText } from "node:stream/consumers";

const USAGE = `Usage: node review.mjs [--base <rev>] [--reset] [--no-open] [--port <n>]
  --base <rev>  compare against this revision instead of HEAD (kept across rounds)
  --reset       forget earlier rounds and start a fresh review
  --no-open     print the URL instead of opening a browser
  --port <n>    listen on this port (default: the first free one from 7811)

Prints a DIFF REVIEW RESULT block to stdout. Its status is one of
  changes_requested  (comments were left)
  approved           (submitted with no comments)
  cancelled          (the reviewer pressed Cancel, or the process was stopped)`;

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 7811;
const PORT_TRIES = 20;

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      base: { type: "string" },
      reset: { type: "boolean", default: false },
      "no-open": { type: "boolean", default: false },
      port: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  }));
} catch (err) {
  console.error(`${err.message}\n\n${USAGE}`);
  process.exit(2);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

// core.quotePath=false keeps non-ASCII paths readable.
function git(argv, opts = {}) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...argv], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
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
const inRepo = (argv, opts = {}) => git(argv, { cwd: repoRoot, ...opts });
const gitPath = (name) => resolve(repoRoot, inRepo(["rev-parse", "--git-path", name]).trim());

const stateDir = gitPath("diff-review");
const statePath = join(stateDir, "state.json");
mkdirSync(stateDir, { recursive: true });

if (args.reset) {
  for (const f of readdirSync(stateDir)) {
    if (f === "state.json" || /^round-\d+\.md$/.test(f)) rmSync(join(stateDir, f), { force: true });
  }
}

let state = {};
try {
  if (existsSync(statePath)) state = JSON.parse(readFileSync(statePath, "utf8"));
} catch {}

const hasHead = (() => {
  try {
    inRepo(["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
})();

// The base is pinned to a tree when the review starts, so commits, pulls or rebases between
// rounds don't change what "all changes" means. --base picks a new one.
function resolveBase() {
  const rev = args.base ?? (state.baseTree ? null : hasHead ? "HEAD" : null);
  if (rev) {
    const [tree, sha] = inRepo(["rev-parse", `${rev}^{tree}`, "--short", `${rev}^{commit}`])
      .trim()
      .split("\n");
    return { tree, label: sha && sha !== rev ? `${rev} (${sha})` : rev };
  }
  if (state.baseTree) return { tree: state.baseTree, label: state.baseLabel ?? state.baseTree.slice(0, 9) };
  return { tree: inRepo(["hash-object", "-t", "tree", "--stdin"], { input: "" }).trim(), label: "(empty tree)" };
}
const { tree: baseTree, label: baseLabel } = resolveBase();

// Snapshot the working tree (tracked + untracked, honouring .gitignore) as a tree object,
// through a throwaway index so the real one is never touched. It starts as a copy of the real
// index, so git can trust its file stats and only hash what changed. It sits next to the real
// index, where a split index's shared part is found. Nested repositories that aren't in HEAD
// (agent worktrees, stray clones) are left out.
function snapshotWorktree() {
  const realIndex = gitPath("index");
  const idx = join(dirname(realIndex), `diff-review-index-${process.pid}`);
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  try {
    if (existsSync(realIndex)) copyFileSync(realIndex, idx);
    else if (hasHead) inRepo(["read-tree", "HEAD"], { env });
    inRepo(["add", "-A", "--", "."], { env });
    const newGitlinks = hasHead
      ? rawEntries(inRepo(["diff-index", "--cached", "--raw", "-z", "--no-renames", "--diff-filter=A", "HEAD"], { env }))
          .entries.filter((e) => e.newMode === "160000")
          .map((e) => e.newPath)
      : inRepo(["ls-files", "-s", "-z"], { env })
          .split("\0")
          .filter((l) => l.startsWith("160000 "))
          .map((l) => l.slice(l.indexOf("\t") + 1));
    if (newGitlinks.length) {
      inRepo(["update-index", "--force-remove", "-z", "--stdin"], { env, input: newGitlinks.join("\0") + "\0" });
    }
    return inRepo(["write-tree"], { env }).trim();
  } finally {
    rmSync(idx, { force: true });
  }
}

const workTree = snapshotWorktree();
const round = (state.round ?? 0) + 1;
const reviewId = state.reviewId ?? randomBytes(8).toString("hex");
const prevTree = state.lastTree && state.lastTree !== workTree ? state.lastTree : null;

// ---- diff parsing -----------------------------------------------------------------------

const STATUS = { A: "added", C: "added", D: "deleted", M: "modified", T: "modified", R: "renamed" };

// Entries of `--raw -z` output (NUL-separated, paths never quoted), and where they end.
function rawEntries(out) {
  const entries = [];
  let pos = 0;
  const take = () => {
    const end = out.indexOf("\0", pos);
    const tok = out.slice(pos, end);
    pos = end + 1;
    return tok;
  };
  while (out[pos] === ":") {
    const meta = take().split(" ");
    const letter = meta[4][0];
    const oldPath = take();
    const newPath = letter === "R" || letter === "C" ? take() : oldPath;
    entries.push({ letter, newMode: meta[1], oldPath, newPath });
  }
  // With -p, a NUL separates the raw entries from the patch.
  if (out[pos] === "\0") pos++;
  return { entries, end: pos };
}

function parsePatch(text) {
  const blocks = [];
  let block = null;
  let hunk = null;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      block = { binary: false, hunks: [], additions: 0, deletions: 0 };
      blocks.push(block);
      hunk = null;
      oldLeft = newLeft = 0;
      continue;
    }
    if (!block) continue;
    if (line.startsWith("\\")) {
      const last = hunk?.lines.at(-1);
      if (last) last.noNewline = true;
      continue;
    }
    // Hunk line counts tell where a hunk ends, so a removed line like "-- x" is never
    // mistaken for a "--- a/path" header.
    if (!(hunk && (oldLeft > 0 || newLeft > 0))) {
      if (line.startsWith("Binary files ")) block.binary = true;
      const hm = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      if (hm) {
        oldNo = Number(hm[1]);
        newNo = Number(hm[3]);
        oldLeft = hm[2] === undefined ? 1 : Number(hm[2]);
        newLeft = hm[4] === undefined ? 1 : Number(hm[4]);
        hunk = { oldStart: oldNo, oldLines: oldLeft, newStart: newNo, newLines: newLeft, header: hm[5].trim(), lines: [] };
        block.hunks.push(hunk);
      }
      continue;
    }
    const tag = line[0];
    const content = line.slice(1).replace(/\r$/, "");
    if (tag === "+") {
      hunk.lines.push({ type: "add", newNo: newNo++, content });
      block.additions++;
      newLeft--;
    } else if (tag === "-") {
      hunk.lines.push({ type: "del", oldNo: oldNo++, content });
      block.deletions++;
      oldLeft--;
    } else {
      // A context line (" x", or "" when an editor stripped the trailing space).
      hunk.lines.push({ type: "ctx", oldNo: oldNo++, newNo: newNo++, content });
      oldLeft--;
      newLeft--;
    }
  }
  return blocks;
}

// Explicit prefixes and --no-relative override user config that would change the output shape.
const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/", "-M"];

// One git run gives both: the raw entries (exact paths and status) and then the patch. Each
// entry owns the next patch block, and a type change owns two (its delete and its add).
function diffFiles(from, to, { paths = [], context = 3 } = {}) {
  const out = inRepo([...DIFF, "--raw", "-z", "-p", `-U${context}`, from, to, "--", ...paths]);
  const { entries, end } = rawEntries(out);
  const blocks = parsePatch(out.slice(end));
  let next = 0;
  const takeBlock = () => blocks[next++] ?? { binary: false, hunks: [], additions: 0, deletions: 0 };
  return entries.map((e) => {
    const b = takeBlock();
    if (e.letter === "T") {
      const add = takeBlock();
      b.binary ||= add.binary;
      b.hunks.push(...add.hunks);
      b.additions += add.additions;
      b.deletions += add.deletions;
    }
    return {
      ...b,
      status: STATUS[e.letter] ?? "modified",
      oldPath: e.oldPath,
      newPath: e.newPath,
      path: e.letter === "D" ? e.oldPath : e.newPath,
    };
  });
}

// ---- result formatting ------------------------------------------------------------------

function formatResult(status, review, note) {
  const comments = review?.comments ?? [];
  const general = (review?.general ?? "").trim();
  const out = [
    "=== DIFF REVIEW RESULT ===",
    `status: ${status}`,
    `round: ${round}`,
    `repo: ${repoRoot}`,
    `base: ${baseLabel}`,
    `comments: ${comments.length}${general ? " + general note" : ""}`,
  ];
  if (general) out.push("", "## General", general);
  // Grouped by file (in the order files were first commented on), then by line.
  const byFile = new Map();
  for (const c of comments) byFile.set(c.path, [...(byFile.get(c.path) ?? []), c]);
  const sorted = [...byFile.values()].flatMap((list) => list.sort((a, b) => a.startLine - b.startLine));
  sorted.forEach((c, i) => {
    const range = c.startLine === c.endLine ? `${c.startLine}` : `${c.startLine}-${c.endLine}`;
    const side =
      c.side === "new"
        ? "new (current file)"
        : c.mode === "since"
          ? "old (as of the previous review round)"
          : `old (as of ${baseLabel})`;
    out.push("", `## [${i + 1}] ${c.path}:${range}  — ${side} side`);
    if (c.snippet?.length) {
      out.push("```" + extname(c.path).slice(1).toLowerCase());
      for (const s of c.snippet) out.push(`${s.marker}${String(s.no).padStart(5)} | ${s.content}`);
      out.push("```");
    }
    out.push(String(c.body ?? "").trim());
  });
  out.push("");
  if (status === "approved") {
    out.push("The reviewer approved the changes with no comments.");
  } else if (status === "changes_requested") {
    out.push(
      "Questions first: before changing any code, answer the reviewer's questions and ask any of",
      "your own in chat, then wait for their reply. Build only once every question is settled,",
      "then run the review again.",
      "Line numbers on the new side refer to the file as it was when reviewed.",
    );
  } else {
    out.push(note ?? "The reviewer cancelled the review without submitting.");
  }
  out.push("=== END DIFF REVIEW RESULT ===");
  return out.join("\n");
}

// ---- http server ------------------------------------------------------------------------

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

// Every /api request must carry this, so no other page open in the browser can read the diff
// or submit a review. A custom header also forces a CORS preflight, which is never answered.
const token = randomBytes(16).toString("hex");

function send(res, code, body, type = "application/json; charset=utf-8") {
  if (res.headersSent) return;
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

let finished = false;

function finish(status, review, { note, exitCode = 0 } = {}) {
  if (finished) return;
  finished = true;
  const result = formatResult(status, review, note);
  // The result reaches the agent first; saving copies is best-effort (the disk may be full).
  process.stdout.write(result + "\n");
  try {
    writeFileSync(join(stateDir, `round-${round}.md`), result + "\n");
    if (status === "approved") {
      rmSync(statePath, { force: true });
    } else if (status === "changes_requested") {
      const next = {
        reviewId,
        baseTree,
        baseLabel,
        lastTree: workTree,
        round,
        lastComments: review?.comments ?? [],
        lastGeneral: review?.general ?? "",
      };
      writeFileSync(statePath, JSON.stringify(next, null, 2));
    }
  } catch (err) {
    console.error(`diff-review: couldn't save review state: ${err.message}`);
  }
  setTimeout(() => process.exit(exitCode), 200);
}

// The trees are fixed for this run, so the review payload is built once, on first request.
let reviewJson = null;
function reviewPayload() {
  reviewJson ??= JSON.stringify({
    repo: repoRoot,
    reviewId,
    base: baseLabel,
    round,
    files: diffFiles(baseTree, workTree),
    sinceLast: prevTree ? diffFiles(prevTree, workTree) : null,
    lastComments: state.lastComments ?? [],
    lastGeneral: state.lastGeneral ?? "",
  });
  return reviewJson;
}

let port = 0;

const server = createServer(async (req, res) => {
  try {
    // Only answer requests addressed to us by IP: a DNS-rebound name has another Host.
    if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 403, { error: "forbidden" });
    const url = new URL(req.url, "http://127.0.0.1");
    const isApi = url.pathname.startsWith("/api/");
    if (isApi && req.headers["x-review-token"] !== token) return send(res, 403, { error: "forbidden" });
    if (req.method === "GET" && url.pathname === "/api/review") {
      return send(res, 200, reviewPayload());
    }
    if (req.method === "GET" && url.pathname === "/api/file") {
      // The full-context diff for one file, used for "expand".
      const path = url.searchParams.get("path");
      const oldPath = url.searchParams.get("oldPath") || path;
      const from = url.searchParams.get("mode") === "since" && prevTree ? prevTree : baseTree;
      const paths = oldPath !== path ? [oldPath, path] : [path];
      const files = diffFiles(from, workTree, { paths, context: 1_000_000 });
      return send(res, 200, files.find((f) => f.path === path) ?? null);
    }
    if (req.method === "POST" && url.pathname === "/api/submit") {
      const review = JSON.parse((await readText(req)) || "{}");
      const hasAny = (review.comments?.length ?? 0) > 0 || (review.general ?? "").trim() !== "";
      const status = hasAny ? "changes_requested" : "approved";
      finish(status, review);
      return send(res, 200, { ok: true, status });
    }
    if (req.method === "POST" && url.pathname === "/api/cancel") {
      finish("cancelled", null);
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && !isApi) {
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

// A stable default port keeps the page's origin, and so its saved view settings, the same
// from round to round.
function listen(p, triesLeft) {
  server.once("error", (err) => {
    if (err.code === "EADDRINUSE" && triesLeft > 1) return listen(p + 1, triesLeft - 1);
    console.error(`diff-review: can't listen on port ${p}: ${err.message}`);
    process.exit(2);
  });
  server.listen(p, "127.0.0.1", () => {
    port = server.address().port;
    const url = `http://127.0.0.1:${port}/?t=${token}`;
    console.error(`diff-review round ${round}: ${url}`);
    if (!args["no-open"]) openBrowser(url);
  });
}
listen(args.port ? Number(args.port) : DEFAULT_PORT, args.port ? 1 : PORT_TRIES);

function openBrowser(url) {
  const [cmd, argv] =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  // A missing opener is reported through the 'error' event, not thrown.
  const child = spawn(cmd, argv, { stdio: "ignore", detached: true });
  child.on("error", () => console.error(`open ${url} in a browser`));
  child.unref();
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => finish("cancelled", null, { note: "The review process was stopped before the reviewer submitted.", exitCode: 130 }));
}

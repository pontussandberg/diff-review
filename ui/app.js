"use strict";

// ---- state ------------------------------------------------------------------------------

const S = {
  data: null,
  mode: "all", // "all" | "since"
  view: localStorage.getItem("diff-review:view") || "split",
  comments: [], // {id, path, side, startLine, endLine, body, mode, snippet}
  viewed: {}, // path -> true
  expanded: {}, // expandKey -> full-context file
  form: null, // the comment being written: {path, side, start, end, mode, editingId, text}
  nextId: 1,
};

const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const rangeLabel = (a, b) => (a === b ? `line ${a}` : `lines ${a}–${b}`);
const pendingText = () => (S.form?.text || "").trim();
const MARK = { add: "+", del: "-", ctx: " " };

// The server only answers API calls that carry the token from the URL it opened.
const TOKEN = new URLSearchParams(location.search).get("t") || "";
function api(path, opts = {}) {
  return fetch(path, { ...opts, headers: { ...(opts.headers || {}), "x-review-token": TOKEN } });
}

// Drafts belong to one review (a fresh id after --reset or approval) and one round of it.
const storeKey = () => `diff-review:${S.data.repo}:${S.data.reviewId}:round-${S.data.round}`;

function saveDraft() {
  const draft = { comments: S.comments, viewed: S.viewed, general: $("#general").value, nextId: S.nextId, form: S.form };
  localStorage.setItem(storeKey(), JSON.stringify(draft));
}

function loadDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(storeKey()) || "null");
    if (!d) return;
    S.comments = d.comments || [];
    S.viewed = d.viewed || {};
    S.nextId = d.nextId || S.comments.length + 1;
    S.form = d.form || null;
    $("#general").value = d.general || "";
  } catch {}
}

// ---- data helpers -----------------------------------------------------------------------

const filesOf = (mode) => (mode === "since" ? S.data.sinceLast : S.data.files) || [];
const currentFiles = () => filesOf(S.mode);
const expandKey = (path, mode = S.mode) => `${mode}:${path}`;

// A file's diff in a mode, with full context once it has been expanded.
function fileData(path, mode = S.mode) {
  return S.expanded[expandKey(path, mode)] || filesOf(mode).find((f) => f.path === path);
}

function canExpand(f) {
  return (f.status === "modified" || f.status === "renamed") && !f.binary && !S.expanded[expandKey(f.path)];
}

// New-side line numbers are the same in both modes; old-side ones belong to their mode.
const visibleHere = (x) => x.side === "new" || x.mode === S.mode;
const commentsFor = (path) => S.comments.filter((c) => c.path === path && visibleHere(c));
const lineNo = (line, side) => (side === "old" ? line.oldNo : line.newNo);

// The lines a file's diff shows, as "side:no".
function shownLines(f) {
  const shown = new Set();
  for (const h of f.hunks)
    for (const l of h.lines) {
      if (l.oldNo != null) shown.add(`old:${l.oldNo}`);
      if (l.newNo != null) shown.add(`new:${l.newNo}`);
    }
  return shown;
}

function snippetFor(f, side, start, end) {
  const out = [];
  for (const h of f.hunks)
    for (const l of h.lines) {
      const no = lineNo(l, side);
      if (no == null || no < start || no > end) continue;
      out.push({ no, marker: MARK[l.type], content: l.content });
    }
  return out;
}

// ---- syntax highlighting ----------------------------------------------------------------

const EXT_LANG = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript",
  rs: "rust", py: "python", rb: "ruby", go: "go", java: "java", kt: "kotlin", cs: "csharp", c: "c", h: "c",
  cpp: "cpp", hpp: "cpp", cc: "cpp", json: "json", md: "markdown", css: "css", scss: "scss", html: "xml",
  xml: "xml", svg: "xml", sh: "bash", bash: "bash", ps1: "powershell", toml: "ini", ini: "ini", yml: "yaml",
  yaml: "yaml", sql: "sql", swift: "swift", lua: "lua", wgsl: "rust", glsl: "glsl", php: "php",
};

function langFor(path) {
  const ext = path.split(".").pop().toLowerCase();
  const lang = EXT_LANG[ext] || ext;
  return window.hljs && hljs.getLanguage(lang) ? lang : null;
}

// Highlighted once per line object, then reused by every re-render.
function hl(line, lang) {
  if (line.hl !== undefined) return line.hl;
  let html = esc(line.content);
  if (lang && line.content.length <= 2000) {
    try {
      html = hljs.highlight(line.content, { language: lang, ignoreIllegals: true }).value;
    } catch {}
  }
  return (line.hl = html);
}

// ---- rendering --------------------------------------------------------------------------

const sections = new Map(); // path -> <section>
const STATUS_CHAR = { added: "A", deleted: "D", modified: "M", renamed: "R" };
const statusHtml = (s) => `<span class="status ${s}">${STATUS_CHAR[s]}</span>`;
const statsHtml = (a, d) => `<span class="a">+${a}</span> <span class="d">−${d}</span>`;

function renderAll() {
  renderTop();
  renderSidebar();
  const files = currentFiles();
  const main = $("#files");
  sections.clear();
  if (!files.length) {
    main.innerHTML = `<div class="empty">${S.mode === "since" ? "Nothing changed since the last review." : "No changes to review."}</div>`;
    return;
  }
  main.innerHTML = files.map((f) => `<section class="file" data-path="${esc(f.path)}"></section>`).join("");
  for (const sec of main.children) sections.set(sec.dataset.path, sec);
  for (const f of files) renderFile(f.path);
}

function renderTop() {
  const files = currentFiles();
  const a = files.reduce((n, f) => n + f.additions, 0);
  const d = files.reduce((n, f) => n + f.deletions, 0);
  $("#stats").innerHTML = `${plural(files.length, "file")} ${statsHtml(a, d)}`;
  for (const b of document.querySelectorAll("#mode-seg button")) b.classList.toggle("on", b.dataset.mode === S.mode);
  for (const b of document.querySelectorAll("#view-seg button")) b.classList.toggle("on", b.dataset.view === S.view);
  const n = S.comments.length;
  $("#submit-btn").textContent = n ? `Finish review (${n})` : "Finish review";
}

function renderSidebar() {
  const q = $("#filter").value.toLowerCase();
  $("#file-list").innerHTML = currentFiles()
    .filter((f) => f.path.toLowerCase().includes(q))
    .map((f) => {
      const cc = S.comments.filter((c) => c.path === f.path).length;
      return `<li data-path="${esc(f.path)}" class="${S.viewed[f.path] ? "viewed" : ""}" title="${esc(f.path)}">
        ${statusHtml(f.status)}<span class="fname">${esc(f.path)}</span>${cc ? `<span class="cc">${cc}</span>` : ""}
      </li>`;
    })
    .join("");
}

function renderLastRound() {
  const list = S.data.lastComments || [];
  const general = (S.data.lastGeneral || "").trim();
  if (!list.length && !general) return;
  $("#last-round").hidden = false;
  $("#last-round-body").innerHTML =
    (general ? `<div class="lc"><b>General</b><div>${esc(general)}</div></div>` : "") +
    list
      .map((c) => `<div class="lc"><code>${esc(c.path)} ${rangeLabel(c.startLine, c.endLine)}</code><div>${esc(c.body)}</div></div>`)
      .join("");
}

function renderFile(path) {
  const el = sections.get(path);
  if (!el) return;
  const f = fileData(path);
  const viewed = !!S.viewed[path];
  el.classList.toggle("collapsed", viewed);
  const rename = f.status === "renamed" ? `<span class="muted">${esc(f.oldPath)} →</span> ` : "";
  el.innerHTML = `
    <div class="file-head">
      <span class="toggle">${viewed ? "▸" : "▾"}</span>
      ${statusHtml(f.status)}
      <span class="path">${rename}${esc(path)}</span>
      <span class="stats">${statsHtml(f.additions, f.deletions)}</span>
      ${canExpand(f) ? `<button class="btn small expand-all">Expand all</button>` : ""}
      <label><input type="checkbox" class="viewed-box" ${viewed ? "checked" : ""}/> Viewed</label>
    </div>
    <div class="file-body">${viewed ? "" : fileBody(f)}</div>`;
  const ta = $(".form textarea", el);
  if (ta) {
    ta.value = S.form.text || "";
    ta.focus();
  }
}

function fileBody(f) {
  if (f.binary) return `<div class="file-note">Binary file not shown.</div>`;
  if (!f.hunks.length) return `<div class="file-note">${f.status === "renamed" ? "Renamed without changes." : "No content changes (mode change or empty file)."}</div>`;
  const ctx = {
    f,
    lang: langFor(f.path),
    list: commentsFor(f.path),
    form: S.form && S.form.path === f.path && visibleHere(S.form) ? S.form : null,
  };
  const table = S.view === "split" ? splitTable(ctx) : unifiedTable(ctx);
  return orphansHtml(ctx, shownLines(f)) + table;
}

// Comments (and an open form) whose last line this diff doesn't show — a line only seen after
// "expand", or outside this mode's hunks — are listed above it, to be seen, edited and deleted.
function orphansHtml({ list, form }, shown) {
  const lost = list.filter((c) => !shown.has(`${c.side}:${c.endLine}`));
  const formLost = form && !shown.has(`${form.side}:${form.end}`);
  if (!lost.length && !formLost) return "";
  const items = lost.map((c) => (form?.editingId === c.id ? formHtml() : commentHtml(c)));
  if (formLost && !form.editingId) items.push(formHtml());
  return `<div class="orphans"><div class="orphans-note">Comments on lines not shown here</div><div class="thread-box">${items.join("")}</div></div>`;
}

function hunkHeader(h, split, f) {
  const expand = canExpand(f) ? `<span class="expand" title="Show the whole file">⇕ expand</span> ` : "";
  const nums = split ? `<td class="num"></td>` : `<td class="num"></td><td class="num"></td>`;
  return `<tr class="hunk">${nums}<td class="code" colspan="${split ? 3 : 1}">${expand}@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@ ${esc(h.header)}</td></tr>`;
}

function isSelected({ form }, side, no) {
  return form && form.side === side && no >= form.start && no <= form.end;
}

function numCell(ctx, side, no, cls) {
  if (no == null) return `<td class="num blank"></td>`;
  const has = ctx.list.some((c) => c.side === side && no >= c.startLine && no <= c.endLine);
  const c = [cls, "can", has ? "has-comment" : "", isSelected(ctx, side, no) ? "sel" : ""].join(" ");
  return `<td class="num ${c}" data-side="${side}" data-no="${no}"><span class="add-btn">+</span>${no}</td>`;
}

function codeCell(ctx, line, side, cls) {
  if (!line) return `<td class="code blank"></td>`;
  const sel = isSelected(ctx, side, lineNo(line, side)) ? " sel" : "";
  const eol = line.noNewline ? ` <span class="muted" title="No newline at end of file">⊘</span>` : "";
  return `<td class="code ${cls}${sel}"><span class="mk">${MARK[line.type]}</span>${hl(line, ctx.lang)}${eol}</td>`;
}

// Comment threads, and the open form, that end on (side, no).
function threadsAt({ list, form }, side, no) {
  const items = list
    .filter((c) => c.side === side && c.endLine === no)
    .map((c) => (form?.editingId === c.id ? formHtml() : commentHtml(c)));
  if (form && !form.editingId && form.side === side && form.end === no) items.push(formHtml());
  return items.length ? `<div class="thread-box">${items.join("")}</div>` : "";
}

function commentHtml(c) {
  return `<div class="comment" data-id="${c.id}">
    <div class="meta"><span>${c.side === "old" ? "Old" : "New"} ${rangeLabel(c.startLine, c.endLine)}</span><span class="spacer"></span>
      <button class="btn link edit-c">Edit</button><button class="btn link del-c">Delete</button></div>
    <div class="body">${esc(c.body)}</div></div>`;
}

// The textarea's text is filled in by renderFile from S.form.text.
function formHtml() {
  const fm = S.form;
  return `<div class="form">
    <textarea placeholder="Leave a comment for the agent"></textarea>
    <div class="row"><span class="where">Commenting on ${fm.side} ${rangeLabel(fm.start, fm.end)}</span>
      <span><button class="btn small cancel-f">Cancel</button> <button class="btn small primary save-f">${fm.editingId ? "Update" : "Comment"}</button></span>
    </div></div>`;
}

function unifiedTable(ctx) {
  const { f } = ctx;
  let html = `<table class="diff unified"><colgroup><col class="numcol"><col class="numcol"><col></colgroup>`;
  for (const h of f.hunks) {
    html += hunkHeader(h, false, f);
    for (const l of h.lines) {
      const cls = l.type === "ctx" ? "" : l.type;
      const side = l.type === "del" ? "old" : "new";
      // Unchanged lines comment on the new side; their old number is shown but not clickable.
      const oldCell = l.type === "del" ? numCell(ctx, "old", l.oldNo, cls) : `<td class="num ${cls}">${l.oldNo ?? ""}</td>`;
      const newCell = l.newNo != null ? numCell(ctx, "new", l.newNo, cls) : `<td class="num ${cls}"></td>`;
      html += `<tr>${oldCell}${newCell}${codeCell(ctx, l, side, cls)}</tr>`;
      // An unchanged line also carries old-side threads (made on its left half in split view).
      const t = (l.type === "ctx" ? threadsAt(ctx, "old", l.oldNo) : "") + threadsAt(ctx, side, lineNo(l, side));
      if (t) html += `<tr class="thread"><td colspan="3">${t}</td></tr>`;
    }
  }
  return html + "</table>";
}

function splitRows(h) {
  const rows = [];
  const ls = h.lines;
  for (let i = 0; i < ls.length; ) {
    if (ls[i].type === "ctx") {
      rows.push([ls[i], ls[i]]);
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < ls.length && ls[i].type === "del") dels.push(ls[i++]);
    while (i < ls.length && ls[i].type === "add") adds.push(ls[i++]);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) rows.push([dels[k] || null, adds[k] || null]);
  }
  return rows;
}

function splitTable(ctx) {
  const { f } = ctx;
  let html = `<table class="diff split"><colgroup><col class="numcol"><col><col class="numcol"><col></colgroup>`;
  for (const h of f.hunks) {
    html += hunkHeader(h, true, f);
    for (const [l, r] of splitRows(h)) {
      const lc = l?.type === "del" ? "del" : "";
      const rc = r?.type === "add" ? "add" : "";
      html += `<tr>${numCell(ctx, "old", l?.oldNo, lc)}${codeCell(ctx, l, "old", lc)}${numCell(ctx, "new", r?.newNo, rc)}${codeCell(ctx, r, "new", rc)}</tr>`;
      const left = l ? threadsAt(ctx, "old", l.oldNo) : "";
      const right = r ? threadsAt(ctx, "new", r.newNo) : "";
      if (left || right) html += `<tr class="thread"><td colspan="2">${left}</td><td colspan="2">${right}</td></tr>`;
    }
  }
  return html + "</table>";
}

// ---- interaction ------------------------------------------------------------------------

// After the comment list changes: everything that shows comments, and the saved draft.
function commentsChanged(path) {
  saveDraft();
  renderFile(path);
  renderSidebar();
  renderTop();
}

function setViewed(path, viewed) {
  S.viewed[path] = viewed;
  saveDraft();
  renderFile(path);
  renderSidebar();
}

// keepText: the open form is being stretched to a new range (shift-click), not replaced.
// Otherwise a comment already being written is saved before the new form opens.
function openForm(path, side, a, b, { editingId = null, keepText = false } = {}) {
  const cur = S.form;
  let text = keepText ? cur?.text || "" : "";
  if (cur && !keepText && pendingText()) saveForm();
  if (editingId) text = S.comments.find((c) => c.id === editingId)?.body || "";
  S.form = { path, side, start: Math.min(a, b), end: Math.max(a, b), mode: S.mode, editingId, text };
  saveDraft();
  if (cur && cur.path !== path) renderFile(cur.path);
  renderFile(path);
}

function closeForm() {
  const path = S.form?.path;
  S.form = null;
  saveDraft();
  if (path) renderFile(path);
}

function saveForm() {
  const fm = S.form;
  if (!fm) return;
  const body = pendingText();
  if (!body) return closeForm();
  if (fm.editingId) {
    S.comments.find((x) => x.id === fm.editingId).body = body;
  } else {
    const snippet = snippetFor(fileData(fm.path, fm.mode), fm.side, fm.start, fm.end);
    S.comments.push({ id: S.nextId++, path: fm.path, side: fm.side, startLine: fm.start, endLine: fm.end, body, mode: fm.mode, snippet });
  }
  S.form = null;
  commentsChanged(fm.path);
}

const fileOf = (el) => el.closest("section.file")?.dataset.path ?? null;
const main = $("#files");
let drag = null; // {path, side, anchor, last}

main.addEventListener("mousedown", (e) => {
  const cell = e.target.closest("td.num.can");
  if (!cell || e.button !== 0) return;
  e.preventDefault();
  const path = fileOf(cell);
  const side = cell.dataset.side;
  const no = Number(cell.dataset.no);
  const fm = S.form;
  if (e.shiftKey && fm && fm.path === path && fm.side === side && !fm.editingId) {
    const anchor = fm.start === fm.end ? fm.start : no < fm.start ? fm.end : fm.start;
    return openForm(path, side, anchor, no, { keepText: true });
  }
  drag = { path, side, anchor: no, last: no };
  markDrag();
});

main.addEventListener("mouseover", (e) => {
  if (!drag) return;
  const cell = e.target.closest("td.num.can");
  if (!cell || cell.dataset.side !== drag.side || fileOf(cell) !== drag.path) return;
  drag.last = Number(cell.dataset.no);
  markDrag();
});

window.addEventListener("mouseup", () => {
  if (!drag) return;
  const d = drag;
  drag = null;
  openForm(d.path, d.side, d.anchor, d.last);
});

function markDrag() {
  const sec = sections.get(drag.path);
  const lo = Math.min(drag.anchor, drag.last);
  const hi = Math.max(drag.anchor, drag.last);
  for (const el of sec.querySelectorAll(".drag-sel")) el.classList.remove("drag-sel");
  for (const cell of sec.querySelectorAll(`td.num.can[data-side="${drag.side}"]`)) {
    const no = Number(cell.dataset.no);
    if (no < lo || no > hi) continue;
    const code = S.view === "split" ? cell.nextElementSibling : cell.parentElement.lastElementChild;
    cell.classList.add("drag-sel");
    code?.classList.add("drag-sel");
  }
}

main.addEventListener("click", (e) => {
  const t = e.target;
  const path = fileOf(t);
  if (!path) return;
  if (t.closest(".save-f")) return saveForm();
  if (t.closest(".cancel-f")) return closeForm();
  if (t.closest(".edit-c")) {
    const c = S.comments.find((x) => x.id === Number(t.closest(".comment").dataset.id));
    return openForm(c.path, c.side, c.startLine, c.endLine, { editingId: c.id });
  }
  if (t.closest(".del-c")) {
    const id = Number(t.closest(".comment").dataset.id);
    S.comments = S.comments.filter((x) => x.id !== id);
    return commentsChanged(path);
  }
  if (t.closest(".viewed-box")) return setViewed(path, t.checked);
  if (t.closest(".toggle")) return setViewed(path, !S.viewed[path]);
  if (t.closest(".expand-all, .expand")) return expandFile(path);
});

main.addEventListener("input", (e) => {
  if (e.target.matches(".form textarea") && S.form) {
    S.form.text = e.target.value;
    saveDraft();
  }
});

main.addEventListener("keydown", (e) => {
  if (!e.target.matches(".form textarea")) return;
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    saveForm();
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeForm();
  }
});

async function expandFile(path) {
  const f = fileData(path);
  const qs = new URLSearchParams({ path, oldPath: f.oldPath || path, mode: S.mode });
  let full = null;
  try {
    const res = await api(`/api/file?${qs}`);
    if (res.ok) full = await res.json();
  } catch {}
  if (!full?.hunks) return alert("Couldn't load the whole file (is the review still running?).");
  S.expanded[expandKey(path)] = full;
  renderFile(path);
}

$("#file-list").addEventListener("click", (e) => {
  const li = e.target.closest("li");
  if (!li) return;
  const path = li.dataset.path;
  if (S.viewed[path]) setViewed(path, false);
  sections.get(path)?.scrollIntoView({ block: "start" });
});

$("#filter").addEventListener("input", renderSidebar);

// The open form stays open across a switch; it's shown wherever its lines are.
$("#mode-seg").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || b.dataset.mode === S.mode) return;
  S.mode = b.dataset.mode;
  renderAll();
});

$("#view-seg").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || b.dataset.view === S.view) return;
  S.view = b.dataset.view;
  localStorage.setItem("diff-review:view", S.view);
  renderAll();
});

// ---- submit -----------------------------------------------------------------------------

const dialog = $("#submit-dialog");

$("#submit-btn").addEventListener("click", () => {
  const n = S.comments.length + (pendingText() ? 1 : 0);
  $("#submit-summary").textContent =
    (pendingText() ? "You have an unsaved comment open — it will be included. " : "") +
    (n ? `${plural(n, "comment")} will be sent back to the agent.` : "No line comments. Submitting with nothing written approves the changes.");
  updateConfirmLabel();
  // Escape closes the dialog with the last returnValue, which must not be a stale "submit".
  dialog.returnValue = "";
  dialog.showModal();
  $("#general").focus();
});

function updateConfirmLabel() {
  const any = S.comments.length || pendingText() || $("#general").value.trim();
  $("#confirm-submit").textContent = any ? "Submit comments" : "Approve";
}

$("#general").addEventListener("input", () => {
  updateConfirmLabel();
  saveDraft();
});

$("#general").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    submit();
  }
});

dialog.addEventListener("close", () => {
  if (dialog.returnValue === "submit") submit();
});

function showDone(title, text) {
  $("#done-title").textContent = title;
  $("#done-text").textContent = text;
  $("#done").hidden = false;
}

async function submit() {
  if (dialog.open) dialog.close();
  if (pendingText()) saveForm();
  const comments = S.comments.map(({ id, ...c }) => c);
  let out = null;
  try {
    const res = await api("/api/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ comments, general: $("#general").value }),
    });
    if (res.ok) out = await res.json();
  } catch {}
  if (!out?.ok) {
    // The draft stays saved, so nothing is lost.
    alert("Couldn't reach the review server, so nothing was sent. Your comments are kept: ask Claude to run the review again, then reload this page.");
    return;
  }
  localStorage.removeItem(storeKey());
  if (out.status === "approved") {
    showDone("Approved", "No comments — the Claude session was told the changes are approved. You can close this tab.");
  } else {
    showDone("Review submitted", `${plural(comments.length, "comment")} sent back to the Claude session. You can close this tab.`);
  }
}

$("#cancel-btn").addEventListener("click", async () => {
  if (!confirm("Cancel the review? The agent will be told you stopped without submitting.")) return;
  try {
    await api("/api/cancel", { method: "POST" });
  } catch {}
  localStorage.removeItem(storeKey());
  showDone("Review cancelled", "Nothing was submitted. You can close this tab.");
});

// ---- boot -------------------------------------------------------------------------------

(async function boot() {
  const res = await api("/api/review");
  S.data = await res.json();
  if (!res.ok) {
    $("#files").innerHTML = `<pre class="empty">${esc(S.data.error || res.statusText)}</pre>`;
    return;
  }
  const d = S.data;
  const repoName = d.repo.split(/[\\/]/).pop();
  document.title = `Review · ${repoName} · round ${d.round}`;
  $("#repo-name").textContent = repoName;
  $("#round").textContent = `Round ${d.round}`;
  $("#base").textContent = `vs ${d.base}`;
  $("#mode-seg").hidden = !d.sinceLast;
  loadDraft();
  renderLastRound();
  renderAll();
})();

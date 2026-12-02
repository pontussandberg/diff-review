"use strict";

// ---- state ------------------------------------------------------------------------------

const S = {
  data: null,
  mode: "all", // "all" | "since"
  view: localStorage.getItem("diff-review:view") || "split",
  comments: [], // {id, path, oldPath, side, startLine, endLine, body, mode, snippet}
  viewed: {}, // path -> true
  expanded: {}, // `${mode}:${path}` -> full-context file
  form: null, // {path, side, start, end, editingId}
  nextId: 1,
};

const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const storeKey = () => `diff-review:${S.data.repo}:round-${S.data.round}`;

function saveDraft() {
  localStorage.setItem(
    storeKey(),
    JSON.stringify({ comments: S.comments, viewed: S.viewed, general: $("#general").value, nextId: S.nextId }),
  );
}

function loadDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(storeKey()) || "null");
    if (!d) return;
    S.comments = d.comments || [];
    S.viewed = d.viewed || {};
    S.nextId = d.nextId || S.comments.length + 1;
    $("#general").value = d.general || "";
  } catch {}
}

// ---- data helpers -----------------------------------------------------------------------

function currentFiles() {
  return (S.mode === "since" ? S.data.sinceLast : S.data.files) || [];
}

function fileData(f) {
  return S.expanded[`${S.mode}:${f.path}`] || f;
}

function commentVisible(c) {
  // New-side line numbers are the same in both modes; old-side ones belong to their mode.
  return c.side === "new" || c.mode === S.mode;
}

function commentsFor(path) {
  return S.comments.filter((c) => c.path === path && commentVisible(c));
}

function lineNo(line, side) {
  return side === "old" ? line.oldNo : line.newNo;
}

function snippetFor(file, side, start, end) {
  const out = [];
  for (const h of file.hunks)
    for (const l of h.lines) {
      const no = lineNo(l, side);
      if (no == null || no < start || no > end) continue;
      if (side === "new" && l.type === "del") continue;
      if (side === "old" && l.type === "add") continue;
      out.push({ no, marker: l.type === "add" ? "+" : l.type === "del" ? "-" : " ", content: l.content });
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

function hl(content, lang) {
  if (!lang || content.length > 2000) return esc(content);
  try {
    return hljs.highlight(content, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return esc(content);
  }
}

// ---- rendering --------------------------------------------------------------------------

function renderAll() {
  renderTop();
  renderSidebar();
  const files = currentFiles();
  const main = $("#files");
  if (!files.length) {
    main.innerHTML = `<div class="empty">${S.mode === "since" ? "Nothing changed since the last review." : "No changes to review."}</div>`;
    return;
  }
  main.innerHTML = files.map((f) => `<section class="file" id="${fileId(f.path)}"></section>`).join("");
  for (const f of files) renderFile(f.path);
}

function fileId(path) {
  return "f-" + encodeURIComponent(path).replace(/[^\w-]/g, "_");
}

function renderTop() {
  const d = S.data;
  $("#repo-name").textContent = d.repoName;
  $("#round").textContent = `Round ${d.round}`;
  $("#base").textContent = `vs ${d.base}`;
  const files = currentFiles();
  const a = files.reduce((n, f) => n + f.additions, 0);
  const del = files.reduce((n, f) => n + f.deletions, 0);
  $("#stats").innerHTML = `${files.length} file${files.length === 1 ? "" : "s"} <span class="a">+${a}</span> <span class="d">−${del}</span>`;
  $("#mode-seg").hidden = !d.sinceLast;
  for (const b of document.querySelectorAll("#mode-seg button")) b.classList.toggle("on", b.dataset.mode === S.mode);
  for (const b of document.querySelectorAll("#view-seg button")) b.classList.toggle("on", b.dataset.view === S.view);
  const n = S.comments.length;
  $("#submit-btn").textContent = n ? `Finish review (${n})` : "Finish review";
}

const STATUS_CHAR = { added: "A", deleted: "D", modified: "M", renamed: "R" };

function renderSidebar() {
  const q = $("#filter").value.toLowerCase();
  $("#file-list").innerHTML = currentFiles()
    .filter((f) => f.path.toLowerCase().includes(q))
    .map((f) => {
      const cc = S.comments.filter((c) => c.path === f.path).length;
      return `<li data-path="${esc(f.path)}" class="${S.viewed[f.path] ? "viewed" : ""}" title="${esc(f.path)}">
        <span class="status ${f.status}">${STATUS_CHAR[f.status] || "M"}</span>
        <span class="fname">${esc(f.path)}</span>
        ${cc ? `<span class="cc">${cc}</span>` : ""}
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
      .map(
        (c) => `<div class="lc"><code>${esc(c.path)}:${c.startLine}${c.endLine !== c.startLine ? "-" + c.endLine : ""}</code>
        <div>${esc(c.body)}</div></div>`,
      )
      .join("");
}

function renderFile(path) {
  const el = document.getElementById(fileId(path));
  if (!el) return;
  const base = currentFiles().find((f) => f.path === path);
  const f = fileData(base);
  const viewed = !!S.viewed[path];
  el.classList.toggle("collapsed", viewed);
  const rename = f.status === "renamed" ? `<span class="muted">${esc(f.oldPath)} →</span> ` : "";
  const canExpand = !S.expanded[`${S.mode}:${path}`] && (f.status === "modified" || f.status === "renamed");
  el.innerHTML = `
    <div class="file-head">
      <span class="toggle">${viewed ? "▸" : "▾"}</span>
      <span class="status ${f.status}">${STATUS_CHAR[f.status] || "M"}</span>
      <span class="path">${rename}${esc(path)}</span>
      <span class="stats"><span class="a">+${f.additions}</span> <span class="d">−${f.deletions}</span></span>
      ${canExpand ? `<button class="btn small expand-all">Expand all</button>` : ""}
      <label><input type="checkbox" class="viewed-box" ${viewed ? "checked" : ""}/> Viewed</label>
    </div>
    <div class="file-body">${fileBody(f)}</div>`;
  if (S.form && S.form.path === path) {
    const ta = $(".form textarea", el);
    if (ta) {
      ta.value = S.form.text || "";
      ta.focus();
    }
  }
}

function fileBody(f) {
  if (f.binary) return `<div class="file-note">Binary file not shown.</div>`;
  if (!f.hunks.length) return `<div class="file-note">${f.status === "renamed" ? "Renamed without changes." : "No content changes (mode change or empty file)."}</div>`;
  const lang = langFor(f.path);
  return S.view === "split" ? splitTable(f, lang) : unifiedTable(f, lang);
}

function hunkHeader(h, cols, f) {
  const full = S.expanded[`${S.mode}:${f.path}`];
  const expand = !full && f.status !== "added" && f.status !== "deleted" ? `<span class="expand" title="Show the whole file">⇕ expand</span> ` : "";
  return `<tr class="hunk"><td class="num"></td>${cols === 4 ? "" : '<td class="num"></td>'}<td class="code" colspan="${cols === 4 ? 3 : 1}">${expand}@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@ ${esc(h.header)}</td></tr>`;
}

function selected(path, side, no) {
  const fm = S.form;
  return fm && fm.path === path && fm.side === side && no >= fm.start && no <= fm.end;
}

function hasComment(list, side, no) {
  return list.some((c) => c.side === side && no >= c.startLine && no <= c.endLine);
}

function numCell(f, side, no, cls, list) {
  if (no == null) return `<td class="num blank"></td>`;
  const c = [cls, "can", hasComment(list, side, no) ? "has-comment" : "", selected(f.path, side, no) ? "sel" : ""].join(" ");
  return `<td class="num ${c}" data-side="${side}" data-no="${no}"><span class="add-btn">+</span>${no}</td>`;
}

function codeCell(line, lang, cls, side, f) {
  if (!line) return `<td class="code blank"></td>`;
  const no = lineNo(line, side);
  const sel = selected(f.path, side, no) ? " sel" : "";
  const mk = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
  const eol = line.noNewline ? ` <span class="muted" title="No newline at end of file">⊘</span>` : "";
  return `<td class="code ${cls}${sel}"><span class="mk">${mk}</span>${hl(line.content, lang)}${eol}</td>`;
}

// Comment threads and the open form that end on (side, no).
function threadsAt(f, list, side, no) {
  const here = list.filter((c) => c.side === side && c.endLine === no && c.id !== S.form?.editingId);
  const editing = S.form?.editingId ? list.find((c) => c.id === S.form.editingId && c.side === side && c.endLine === no) : null;
  const formHere = S.form && S.form.path === f.path && S.form.side === side && S.form.end === no;
  if (!here.length && !formHere) return "";
  let html = here.map(commentHtml).join("");
  if (formHere) html += formHtml(editing);
  return `<div class="thread-box">${html}</div>`;
}

function commentHtml(c) {
  const range = c.startLine === c.endLine ? `line ${c.startLine}` : `lines ${c.startLine}–${c.endLine}`;
  return `<div class="comment" data-id="${c.id}">
    <div class="meta"><span>${c.side === "old" ? "Old" : "New"} ${range}</span><span class="spacer"></span>
      <button class="btn link edit-c">Edit</button><button class="btn link del-c">Delete</button></div>
    <div class="body">${esc(c.body)}</div></div>`;
}

function formHtml(editing) {
  const fm = S.form;
  const range = fm.start === fm.end ? `line ${fm.start}` : `lines ${fm.start}–${fm.end}`;
  return `<div class="form">
    <textarea placeholder="Leave a comment for the agent">${editing ? esc(editing.body) : ""}</textarea>
    <div class="row"><span class="where">Commenting on ${fm.side} ${range}</span>
      <span><button class="btn small cancel-f">Cancel</button> <button class="btn small primary save-f">${editing ? "Update" : "Comment"}</button></span>
    </div></div>`;
}

function unifiedTable(f, lang) {
  const list = commentsFor(f.path);
  let html = `<table class="diff unified"><colgroup><col style="width:52px"><col style="width:52px"><col></colgroup>`;
  for (const h of f.hunks) {
    html += hunkHeader(h, 3, f);
    for (const l of h.lines) {
      const cls = l.type === "add" ? "add" : l.type === "del" ? "del" : "";
      const side = l.type === "del" ? "old" : "new";
      const no = lineNo(l, side);
      // Context lines comment on the new side; their old number is shown but not clickable.
      const oldCell = l.oldNo != null ? (l.type === "del" ? numCell(f, "old", l.oldNo, cls, list) : `<td class="num">${l.oldNo}</td>`) : `<td class="num ${cls}"></td>`;
      const newCell = l.newNo != null ? numCell(f, "new", l.newNo, cls, list) : `<td class="num ${cls}"></td>`;
      const sel = selected(f.path, side, no) ? " sel" : "";
      html += `<tr class="${cls}${sel}" data-side="${side}" data-no="${no}">${oldCell}${newCell}${codeCell(l, lang, "", side, f)}</tr>`;
      const t = threadsAt(f, list, side, no);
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

function splitTable(f, lang) {
  const list = commentsFor(f.path);
  let html = `<table class="diff split"><colgroup><col style="width:52px"><col><col style="width:52px"><col></colgroup>`;
  for (const h of f.hunks) {
    html += hunkHeader(h, 4, f);
    for (const [l, r] of splitRows(h)) {
      const lc = l && l.type === "del" ? "del" : "";
      const rc = r && r.type === "add" ? "add" : "";
      html += `<tr>${numCell(f, "old", l ? l.oldNo : null, lc, list)}${codeCell(l, lang, lc, "old", f)}${numCell(f, "new", r ? r.newNo : null, rc, list)}${codeCell(r, lang, rc, "new", f)}</tr>`;
      const left = l ? threadsAt(f, list, "old", l.oldNo) : "";
      const tr = r ? threadsAt(f, list, "new", r.newNo) : "";
      if (left || tr) html += `<tr class="thread"><td colspan="2">${left}</td><td colspan="2">${tr}</td></tr>`;
    }
  }
  return html + "</table>";
}

// ---- interaction ------------------------------------------------------------------------

let drag = null; // {path, side, anchor, last}

function openForm(path, side, a, b, editingId = null) {
  const prev = S.form?.path;
  S.form = { path, side, start: Math.min(a, b), end: Math.max(a, b), editingId, text: "" };
  if (editingId) S.form.text = S.comments.find((c) => c.id === editingId)?.body || "";
  if (prev && prev !== path) renderFile(prev);
  renderFile(path);
}

function closeForm() {
  const path = S.form?.path;
  S.form = null;
  if (path) renderFile(path);
}

function saveForm() {
  const fm = S.form;
  if (!fm) return;
  const body = ($(`#${fileId(fm.path)} .form textarea`)?.value || "").trim();
  if (!body) return closeForm();
  const base = currentFiles().find((f) => f.path === fm.path);
  const f = fileData(base);
  const snippet = snippetFor(f, fm.side, fm.start, fm.end);
  if (fm.editingId) {
    const c = S.comments.find((x) => x.id === fm.editingId);
    Object.assign(c, { body });
  } else {
    S.comments.push({
      id: S.nextId++,
      path: fm.path,
      oldPath: f.oldPath,
      side: fm.side,
      startLine: fm.start,
      endLine: fm.end,
      body,
      mode: S.mode,
      snippet,
    });
  }
  S.form = null;
  saveDraft();
  renderFile(fm.path);
  renderSidebar();
  renderTop();
}

function fileOf(el) {
  const sec = el.closest("section.file");
  if (!sec) return null;
  return currentFiles().find((f) => fileId(f.path) === sec.id)?.path ?? null;
}

const main = $("#files");

main.addEventListener("mousedown", (e) => {
  const cell = e.target.closest("td.num.can");
  if (!cell || e.button !== 0) return;
  e.preventDefault();
  const path = fileOf(cell);
  const side = cell.dataset.side;
  const no = Number(cell.dataset.no);
  if (e.shiftKey && S.form && S.form.path === path && S.form.side === side && !S.form.editingId) {
    const anchor = S.form.start === S.form.end ? S.form.start : no < S.form.start ? S.form.end : S.form.start;
    return openForm(path, side, anchor, no);
  }
  drag = { path, side, anchor: no, last: no, cells: [] };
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
  const sec = document.getElementById(fileId(drag.path));
  const lo = Math.min(drag.anchor, drag.last);
  const hi = Math.max(drag.anchor, drag.last);
  for (const el of sec.querySelectorAll(".drag-sel")) el.classList.remove("drag-sel", "sel");
  for (const cell of sec.querySelectorAll(`td.num.can[data-side="${drag.side}"]`)) {
    const no = Number(cell.dataset.no);
    if (no < lo || no > hi) continue;
    cell.classList.add("drag-sel", "sel");
    const code = S.view === "split" ? cell.nextElementSibling : cell.parentElement.lastElementChild;
    code?.classList.add("drag-sel", "sel");
  }
}

main.addEventListener("click", async (e) => {
  const t = e.target;
  const path = fileOf(t);
  if (!path) return;
  if (t.closest(".save-f")) return saveForm();
  if (t.closest(".cancel-f")) return closeForm();
  if (t.closest(".edit-c")) {
    const c = S.comments.find((x) => x.id === Number(t.closest(".comment").dataset.id));
    return openForm(c.path, c.side, c.startLine, c.endLine, c.id);
  }
  if (t.closest(".del-c")) {
    const id = Number(t.closest(".comment").dataset.id);
    S.comments = S.comments.filter((x) => x.id !== id);
    saveDraft();
    renderFile(path);
    renderSidebar();
    return renderTop();
  }
  if (t.closest(".viewed-box")) {
    S.viewed[path] = t.checked;
    saveDraft();
    renderFile(path);
    return renderSidebar();
  }
  if (t.closest(".toggle")) {
    S.viewed[path] = !S.viewed[path];
    saveDraft();
    renderFile(path);
    return renderSidebar();
  }
  if (t.closest(".expand-all") || t.closest(".expand")) return expandFile(path);
});

main.addEventListener("input", (e) => {
  if (e.target.matches(".form textarea") && S.form) S.form.text = e.target.value;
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
  const f = currentFiles().find((x) => x.path === path);
  const qs = new URLSearchParams({ path, oldPath: f.oldPath || path, mode: S.mode });
  const res = await fetch(`/api/file?${qs}`);
  const full = await res.json();
  if (full && full.hunks) {
    S.expanded[`${S.mode}:${path}`] = full;
    renderFile(path);
  }
}

$("#file-list").addEventListener("click", (e) => {
  const li = e.target.closest("li");
  if (!li) return;
  const path = li.dataset.path;
  if (S.viewed[path]) {
    S.viewed[path] = false;
    saveDraft();
    renderFile(path);
    renderSidebar();
  }
  document.getElementById(fileId(path))?.scrollIntoView({ block: "start" });
});

$("#filter").addEventListener("input", renderSidebar);

$("#mode-seg").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || b.dataset.mode === S.mode) return;
  // An open comment belongs to this mode's lines: keep what was written rather than drop it.
  if (S.form && (S.form.text || "").trim()) saveForm();
  S.mode = b.dataset.mode;
  S.form = null;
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
  const n = S.comments.length;
  const pending = S.form && ($(`#${fileId(S.form.path)} .form textarea`)?.value || "").trim();
  $("#submit-summary").textContent =
    (pending ? "You have an unsaved comment open — it will be included. " : "") +
    (n || pending
      ? `${n + (pending ? 1 : 0)} comment${n + (pending ? 1 : 0) === 1 ? "" : "s"} will be sent back to the agent.`
      : "No line comments. Submitting with nothing written approves the changes.");
  updateConfirmLabel();
  dialog.showModal();
  $("#general").focus();
});

function updateConfirmLabel() {
  const pending = S.form && ($(`#${fileId(S.form.path)} .form textarea`)?.value || "").trim();
  const any = S.comments.length || pending || $("#general").value.trim();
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

async function submit() {
  if (dialog.open) dialog.close();
  if (S.form && ($(`#${fileId(S.form.path)} .form textarea`)?.value || "").trim()) saveForm();
  const comments = S.comments.map(({ path, oldPath, side, startLine, endLine, body, mode, snippet }) => ({
    path, oldPath, side, startLine, endLine, body, mode, snippet,
  }));
  const res = await fetch("/api/submit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ comments, general: $("#general").value }),
  });
  const out = await res.json();
  localStorage.removeItem(storeKey());
  $("#done-title").textContent = out.status === "approved" ? "Approved" : "Review submitted";
  $("#done-text").textContent =
    out.status === "approved"
      ? "No comments — the Claude session was told the changes are approved. You can close this tab."
      : `${comments.length} comment${comments.length === 1 ? "" : "s"} sent back to the Claude session. You can close this tab.`;
  $("#done").hidden = false;
}

$("#cancel-btn").addEventListener("click", async () => {
  if (!confirm("Cancel the review? The agent will be told you stopped without submitting.")) return;
  await fetch("/api/cancel", { method: "POST" });
  $("#done-title").textContent = "Review cancelled";
  $("#done-text").textContent = "Nothing was submitted. You can close this tab.";
  $("#done").hidden = false;
});

// ---- boot -------------------------------------------------------------------------------

(async function boot() {
  const res = await fetch("/api/review");
  S.data = await res.json();
  if (S.data.error) {
    $("#files").innerHTML = `<pre class="empty">${esc(S.data.error)}</pre>`;
    return;
  }
  document.title = `Review · ${S.data.repoName} · round ${S.data.round}`;
  loadDraft();
  renderLastRound();
  renderAll();
})();

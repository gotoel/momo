import { openEditor, closeEditor } from "./editor.js";

// ── API ───────────────────────────────────────────────────

export const api = {
  async list() {
    return (await check(await fetch("/api/stickers"))).json();
  },
  async patch(key, body) {
    return (await check(await fetch(`/api/stickers/${key}`, json("PATCH", body)))).json();
  },
  async bulk(body) {
    await check(await fetch("/api/bulk", json("POST", body)));
  },
  async saveMask(key, blob) {
    return (await check(await fetch(`/api/stickers/${key}/mask`, { method: "PUT", body: blob }))).json();
  },
  async revert(key) {
    return (await check(await fetch(`/api/stickers/${key}/edit`, { method: "DELETE" }))).json();
  },
  async upload(form) {
    return (await check(await fetch("/api/upload", { method: "POST", body: form }))).json();
  },
  async cut(key) {
    return (await check(await fetch(`/api/stickers/${key}/cut`, { method: "POST" }))).json();
  },
  async remove(key) {
    await check(await fetch(`/api/stickers/${key}`, { method: "DELETE" }));
  },
};

const PENDING = new Set(["queued", "cutting"]);

function json(method, body) {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

async function check(res) {
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res;
}

export const img = (st, kind) => `/img/${st.key}/${kind}?v=${st.rev}`;

// ── State ─────────────────────────────────────────────────

export const state = {
  stickers: [],
  byKey: new Map(),
  search: "",
  stateFilter: "all", // all | on | off | edited
  tagFilter: new Set(),
  selected: new Set(),
  lastClicked: null,
};

/** Stickers matching the current filters, in grid order. */
export function visible() {
  const q = state.search.trim().toLowerCase();
  return state.stickers.filter((s) => {
    if (state.stateFilter === "on" && !s.enabled) return false;
    if (state.stateFilter === "off" && s.enabled) return false;
    if (state.stateFilter === "edited" && !s.edited) return false;
    for (const t of state.tagFilter) if (!s.tags.includes(t)) return false;
    if (q && !`${s.key} ${s.label} ${s.tags.join(" ")}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

export function upsert(st) {
  const i = state.stickers.findIndex((s) => s.key === st.key);
  if (i >= 0) state.stickers[i] = st;
  state.byKey.set(st.key, st);
}

async function load() {
  state.stickers = await api.list();
  state.byKey = new Map(state.stickers.map((s) => [s.key, s]));
}

// While anything is being cut, refresh every 2s; re-render only on change so
// a half-typed tag isn't wiped out.
let pollTimer = 0;
function pollWhileCutting() {
  clearTimeout(pollTimer);
  if (!state.stickers.some((s) => PENDING.has(s.status))) return;
  pollTimer = setTimeout(async () => {
    const before = signature();
    await load();
    if (signature() !== before && !document.querySelector(".tag-input:focus")) render();
    pollWhileCutting();
  }, 2000);
}
const signature = () => state.stickers.map((s) => `${s.key}:${s.status}:${s.rev}`).join(",");

// ── Rendering ─────────────────────────────────────────────

const $ = (s) => document.querySelector(s);
const grid = $("#grid");

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...kids.filter((k) => k != null));
  return e;
}

function tagCounts() {
  const m = new Map();
  for (const s of state.stickers) for (const t of s.tags) m.set(t, (m.get(t) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]);
}

export function render() {
  const on = state.stickers.filter((s) => s.enabled).length;
  const vis = visible();
  $("#counts").textContent = `${on} on of ${state.stickers.length} · showing ${vis.length}`;

  // tag filter chips + datalist for tag inputs
  const counts = tagCounts();
  $("#tag-filter").replaceChildren(
    ...counts.map(([t, n]) =>
      el(
        "button",
        {
          class: `chip${state.tagFilter.has(t) ? " on" : ""}`,
          onclick: () => {
            state.tagFilter.has(t) ? state.tagFilter.delete(t) : state.tagFilter.add(t);
            render();
          },
        },
        t,
        el("span", { class: "n" }, String(n)),
      ),
    ),
  );
  $("#tag-list").replaceChildren(...counts.map(([t]) => el("option", { value: t })));

  grid.classList.toggle("selecting", state.selected.size > 0);
  grid.replaceChildren(...vis.map(card));

  $("#bulk").hidden = state.selected.size === 0;
  $("#bulk-count").textContent = `${state.selected.size} selected`;
}

function preview(s) {
  if (PENDING.has(s.status)) {
    return el(
      "div",
      { class: "pending" },
      el("span", { class: "spin" }),
      s.status === "cutting" ? "Cutting out…" : "Waiting to cut…",
    );
  }
  if (s.status === "failed") {
    return el(
      "div",
      { class: "pending failed" },
      el("strong", {}, "Cut failed"),
      el("span", {}, s.error || "unknown error"),
      el(
        "button",
        {
          onclick: async () => {
            upsert(await api.cut(s.key));
            render();
            pollWhileCutting();
          },
        },
        "Try again",
      ),
    );
  }
  return el("img", {
    class: "thumb",
    src: img(s, "thumb"),
    loading: "lazy",
    alt: s.label,
    title: "Open in editor",
    onclick: (e) => (e.shiftKey || state.selected.size ? select(s.key, e.shiftKey) : go(`#/edit/${s.key}`)),
  });
}

function card(s) {
  const sel = state.selected.has(s.key);
  const toggle = el("input", {
    type: "checkbox",
    checked: s.enabled,
    disabled: s.status !== "" && s.status !== undefined,
    title: s.enabled ? "Shown in the app" : "Hidden from the app",
    onchange: async (e) => {
      upsert(await api.patch(s.key, { enabled: e.target.checked }));
      render();
    },
  });

  const tags = el(
    "div",
    { class: "tags" },
    ...s.tags.map((t) =>
      el(
        "span",
        { class: `tag${t === "momo" ? " momo" : ""}` },
        t,
        el("button", { title: `Remove ${t}`, onclick: () => setTags(s, s.tags.filter((x) => x !== t)) }, "×"),
      ),
    ),
    el("button", { class: "add-tag", onclick: (e) => addTagInput(s, e.currentTarget) }, "+ tag"),
    s.source === "upload"
      ? el(
          "button",
          {
            class: "add-tag delete",
            title: "Delete this upload and its photo",
            onclick: async () => {
              if (!confirm("Delete this upload? The photo is removed too.")) return;
              await api.remove(s.key);
              state.selected.delete(s.key);
              await load();
              render();
            },
          },
          "Delete",
        )
      : null,
  );

  return el(
    "article",
    { class: `card${s.enabled ? "" : " disabled"}${sel ? " selected" : ""}`, "data-key": s.key },
    el("input", {
      type: "checkbox",
      class: "sel",
      checked: sel,
      title: "Select (Shift-click for a range)",
      onclick: (e) => select(s.key, e.shiftKey),
    }),
    s.edited ? el("span", { class: "edited" }, "edited") : null,
    preview(s),
    el(
      "div",
      { class: "meta" },
      el(
        "div",
        { class: "line1" },
        el("label", { class: "switch" }, toggle, el("span")),
        el("span", { class: "label", title: s.label }, s.label || "untitled"),
        el("span", { class: "key muted" }, s.key),
      ),
      tags,
    ),
  );
}

async function setTags(s, tags) {
  upsert(await api.patch(s.key, { tags }));
  render();
}

function addTagInput(s, button) {
  const input = el("input", { class: "tag-input", list: "tag-list", placeholder: "tag" });
  const done = async (commit) => {
    const t = input.value.trim().toLowerCase();
    if (commit && t && !s.tags.includes(t)) await setTags(s, [...s.tags, t]);
    else render();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") done(true);
    if (e.key === "Escape") done(false);
  });
  input.addEventListener("blur", () => done(true));
  button.replaceWith(input);
  input.focus();
}

function select(key, range) {
  const vis = visible().map((s) => s.key);
  if (range && state.lastClicked && vis.includes(state.lastClicked)) {
    const [a, b] = [vis.indexOf(state.lastClicked), vis.indexOf(key)].sort((x, y) => x - y);
    for (const k of vis.slice(a, b + 1)) state.selected.add(k);
  } else if (state.selected.has(key)) {
    state.selected.delete(key);
  } else {
    state.selected.add(key);
  }
  state.lastClicked = key;
  render();
}

// ── Controls ──────────────────────────────────────────────

$("#search").addEventListener("input", (e) => {
  state.search = e.target.value;
  render();
});

$("#state-filter").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  state.stateFilter = b.dataset.state;
  for (const x of e.currentTarget.children) x.classList.toggle("on", x === b);
  render();
});

$("#bulk").addEventListener("click", async (e) => {
  const action = e.target.closest("button")?.dataset.bulk;
  if (!action) return;
  const keys = [...state.selected];
  const tag = $("#bulk-tag").value.trim().toLowerCase();
  if (action === "clear") {
    state.selected.clear();
    render();
    return;
  }
  if ((action === "add" || action === "remove") && !tag) {
    $("#bulk-tag").focus();
    return;
  }
  const body = { keys };
  if (action === "on") body.enabled = true;
  if (action === "off") body.enabled = false;
  if (action === "add") body.add = [tag];
  if (action === "remove") body.remove = [tag];
  await api.bulk(body);
  await load();
  render();
});

document.addEventListener("keydown", (e) => {
  if (!$("#editor").hidden) return;
  if (e.key === "Escape" && state.selected.size) {
    state.selected.clear();
    render();
  }
});

// ── Adding photos: button, drag and drop, paste ──────────

const MAX_SIDE = 3000; // plenty for a sticker; keeps uploads and cuts quick

/** Apply EXIF rotation and shrink huge photos before upload. */
async function normalize(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  // Keep PNG for images that may have transparency; photos go as JPEG.
  const png = file.type === "image/png" || file.type === "image/webp";
  const blob = await new Promise((r) => c.toBlob(r, png ? "image/png" : "image/jpeg", 0.92));
  const name = (file.name || "pasted").replace(/\.[^.]+$/, "") + (png ? ".png" : ".jpg");
  return new File([blob], name, { type: blob.type });
}

async function addPhotos(files) {
  const images = [...files].filter((f) => f.type.startsWith("image/"));
  if (!images.length) return;
  const status = $("#upload-status");
  status.textContent = `Preparing ${images.length} photo${images.length > 1 ? "s" : ""}…`;
  try {
    const form = new FormData();
    for (const f of images) {
      try {
        form.append("files", await normalize(f));
      } catch {
        form.append("files", f); // let the server try, it'll report if it can't
      }
    }
    status.textContent = "Uploading…";
    const res = await api.upload(form);
    status.textContent = res.problems?.length
      ? `Added ${res.created.length}; skipped: ${res.problems.join("; ")}`
      : `Added ${res.created.length}, cutting out now`;
    await load();
    state.stateFilter = "all";
    for (const b of $("#state-filter").children) b.classList.toggle("on", b.dataset.state === "all");
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
    pollWhileCutting();
  } catch (e) {
    status.textContent = `Upload failed: ${e.message}`;
  }
}

$("#add-photos").addEventListener("click", () => $("#file-input").click());
$("#file-input").addEventListener("change", (e) => {
  addPhotos(e.target.files);
  e.target.value = "";
});

let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
window.addEventListener("dragenter", (e) => {
  if (!hasFiles(e) || !$("#editor").hidden) return;
  dragDepth++;
  $("#drop-overlay").hidden = false;
});
window.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    $("#drop-overlay").hidden = true;
  }
});
window.addEventListener("dragover", (e) => hasFiles(e) && e.preventDefault());
window.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $("#drop-overlay").hidden = true;
  if ($("#editor").hidden) addPhotos(e.dataTransfer.files);
});

window.addEventListener("paste", (e) => {
  if (!$("#editor").hidden || e.target.matches?.("input")) return;
  const files = [...(e.clipboardData?.items ?? [])]
    .filter((i) => i.kind === "file" && i.type.startsWith("image/"))
    .map((i) => i.getAsFile());
  if (files.length) addPhotos(files);
});

// ── Publishing ────────────────────────────────────────────

function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

let publishTimer = 0;
async function refreshPublish() {
  clearTimeout(publishTimer);
  const p = await (await fetch("/api/publish")).json();
  const status = $("#publish-status");
  const btn = $("#publish");
  status.className = "muted";
  btn.disabled = p.running || !p.enabled;
  if (!p.enabled) {
    status.textContent = "Publishing isn't set up";
  } else if (p.running) {
    status.textContent = p.total ? `${p.step} ${p.done}/${p.total}` : `${p.step}…`;
    publishTimer = setTimeout(refreshPublish, 1000);
  } else if (p.error) {
    status.className = "error";
    status.textContent = `Publish failed: ${p.error}`;
  } else if (!p.lastAt) {
    status.className = "warn";
    status.textContent = "Never published";
  } else {
    status.textContent = `${p.lastCount} live, published ${ago(p.lastAt)}`;
    if (p.pending) {
      status.className = "warn";
      status.textContent += ` · ${p.pending} change${p.pending > 1 ? "s" : ""} not published`;
    }
  }
  btn.title = p.publicUrl ? `Upload the ${p.publicUrl} snapshot` : "";
}

$("#publish").addEventListener("click", async () => {
  $("#publish").disabled = true;
  const res = await fetch("/api/publish", { method: "POST" });
  if (!res.ok) $("#publish-status").textContent = await res.text();
  refreshPublish();
});

// Keep the "changes not published" count honest after edits elsewhere.
setInterval(() => document.visibilityState === "visible" && refreshPublish(), 15000);

// ── Routing: #/ = library, #/edit/<key> = editor ─────────

export function go(hash) {
  location.hash = hash;
}

async function route() {
  const m = location.hash.match(/^#\/edit\/(.+)$/);
  if (m && state.byKey.has(m[1]) && !state.byKey.get(m[1]).status) {
    $("#library").hidden = true;
    $("#editor").hidden = false;
    await openEditor(state.byKey.get(m[1]));
  } else {
    closeEditor();
    $("#editor").hidden = true;
    $("#library").hidden = false;
    render();
  }
}

window.addEventListener("hashchange", route);
await load();
route();
pollWhileCutting();
refreshPublish();

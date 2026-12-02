// Mask editor. The sticker is source photo × mask, both in the source frame.
// Erase paints transparency into the mask, Restore paints it back; the edge
// tools work on the mask's alpha. Saving uploads the mask and the server
// renders and trims the final sticker.
import { api, img, upsert, visible, go } from "./app.js";

const $ = (s) => document.querySelector(s);
const stage = $("#stage");
const view = $("#view");
const vctx = view.getContext("2d");

const MAX_UNDO = 15;

let active = false;
let st = null;
let src = null; // HTMLImageElement, full photo (or cutout when no original)
let W = 0;
let H = 0;
const mask = document.createElement("canvas");
const mctx = mask.getContext("2d", { willReadFrequently: true });
const masked = document.createElement("canvas"); // src clipped by mask, for display
const kctx = masked.getContext("2d");

let tool = "erase";
let undoStack = [];
let redoStack = [];
let dirty = false;
let cam = { scale: 1, x: 0, y: 0 }; // screen = image * scale + (x, y)
let cursor = null; // screen px
let painting = false;
let last = null; // image px
let panning = null;
let spaceDown = false;
let frame = 0;
let maskStale = true;

// ── Loading ───────────────────────────────────────────────

function loadImg(url) {
  return new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error(`load failed: ${url}`));
    i.src = url;
  });
}

export async function openEditor(sticker) {
  if (active && st?.key === sticker.key) return;
  active = true;
  st = sticker;
  $("#ed-key").textContent = `${st.key} · ${st.label || "untitled"}`;
  $("#no-source-hint").hidden = st.hasOriginal;
  status("Loading…");
  const [s, m] = await Promise.all([loadImg(img(st, "source")), loadImg(img(st, "mask"))]);
  src = s;
  W = s.naturalWidth;
  H = s.naturalHeight;
  for (const c of [mask, masked]) {
    c.width = W;
    c.height = H;
  }
  mctx.clearRect(0, 0, W, H);
  mctx.drawImage(m, 0, 0);
  undoStack = [];
  redoStack = [];
  setDirty(false);
  status(st.edited ? "Edited version" : "Automatic cut");
  resize();
  fit();
  touch();
}

export function closeEditor() {
  active = false;
}

// ── Drawing ───────────────────────────────────────────────

function touch(maskChanged = true) {
  if (maskChanged) maskStale = true;
  if (!frame) frame = requestAnimationFrame(draw);
}

function draw() {
  frame = 0;
  if (!active || !src) return;
  if (maskStale) {
    kctx.globalCompositeOperation = "source-over";
    kctx.clearRect(0, 0, W, H);
    kctx.drawImage(src, 0, 0);
    kctx.globalCompositeOperation = "destination-in";
    kctx.drawImage(mask, 0, 0);
    kctx.globalCompositeOperation = "source-over";
    maskStale = false;
  }
  const dpr = devicePixelRatio || 1;
  vctx.setTransform(1, 0, 0, 1, 0, 0);
  vctx.clearRect(0, 0, view.width, view.height);
  vctx.setTransform(dpr * cam.scale, 0, 0, dpr * cam.scale, dpr * cam.x, dpr * cam.y);
  vctx.imageSmoothingQuality = "high";
  if ($("#show-source").checked) {
    vctx.globalAlpha = 0.28;
    vctx.drawImage(src, 0, 0);
    vctx.globalAlpha = 1;
  }
  vctx.drawImage(masked, 0, 0);

  // brush outline in screen space
  if (cursor && !panning && !spaceDown) {
    vctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const r = brushSize() / 2;
    vctx.beginPath();
    vctx.arc(cursor.x, cursor.y, r, 0, Math.PI * 2);
    vctx.lineWidth = 3;
    vctx.strokeStyle = "rgba(0,0,0,.55)";
    vctx.stroke();
    vctx.lineWidth = 1.5;
    vctx.strokeStyle = tool === "erase" ? "#fff" : "#7fb0ff";
    vctx.stroke();
  }
}

function resize() {
  const dpr = devicePixelRatio || 1;
  view.width = Math.round(stage.clientWidth * dpr);
  view.height = Math.round(stage.clientHeight * dpr);
  touch(false);
}

function fit() {
  const pad = 40;
  const s = Math.min((stage.clientWidth - pad * 2) / W, (stage.clientHeight - pad * 2) / H);
  cam = { scale: s, x: (stage.clientWidth - W * s) / 2, y: (stage.clientHeight - H * s) / 2 };
}

new ResizeObserver(() => active && resize()).observe(stage);

// ── Brush ─────────────────────────────────────────────────

const sizeInput = $("#brush-size");
const softInput = $("#brush-soft");
const brushSize = () => +sizeInput.value; // screen px diameter
const softness = () => +softInput.value / 100;

function toImage(sx, sy) {
  return { x: (sx - cam.x) / cam.scale, y: (sy - cam.y) / cam.scale };
}

function dab(x, y) {
  const r = brushSize() / 2 / cam.scale;
  const g = mctx.createRadialGradient(x, y, r * (1 - softness()), x, y, r);
  const color = tool === "erase" ? "0,0,0" : "255,255,255";
  g.addColorStop(0, `rgba(${color},1)`);
  g.addColorStop(1, `rgba(${color},0)`);
  mctx.globalCompositeOperation = tool === "erase" ? "destination-out" : "source-over";
  mctx.fillStyle = g;
  mctx.beginPath();
  mctx.arc(x, y, r, 0, Math.PI * 2);
  mctx.fill();
  mctx.globalCompositeOperation = "source-over";
}

function strokeTo(p) {
  const step = Math.max(1, (brushSize() / 2 / cam.scale) * 0.25);
  const dx = p.x - last.x;
  const dy = p.y - last.y;
  const n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / step));
  for (let i = 1; i <= n; i++) dab(last.x + (dx * i) / n, last.y + (dy * i) / n);
  last = p;
  touch();
}

// ── Undo ──────────────────────────────────────────────────

function snapshot() {
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  c.getContext("2d").drawImage(mask, 0, 0);
  return c;
}

function pushUndo() {
  undoStack.push(snapshot());
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack = [];
  setDirty(true);
}

function restoreFrom(c) {
  mctx.clearRect(0, 0, W, H);
  mctx.drawImage(c, 0, 0);
  touch();
}

function undo() {
  if (!undoStack.length) return;
  redoStack.push(snapshot());
  restoreFrom(undoStack.pop());
  setDirty(true);
}

function redo() {
  if (!redoStack.length) return;
  undoStack.push(snapshot());
  restoreFrom(redoStack.pop());
  setDirty(true);
}

// ── Edge tools (operate on mask alpha) ───────────────────

function withAlpha(fn) {
  pushUndo();
  const d = mctx.getImageData(0, 0, W, H);
  const a = new Uint8ClampedArray(W * H);
  for (let i = 0; i < a.length; i++) a[i] = d.data[i * 4 + 3];
  const out = fn(a);
  for (let i = 0; i < out.length; i++) {
    d.data[i * 4] = d.data[i * 4 + 1] = d.data[i * 4 + 2] = 255;
    d.data[i * 4 + 3] = out[i];
  }
  mctx.putImageData(d, 0, 0);
  touch();
}

function dropFaint(t) {
  withAlpha((a) => a.map((v) => (v < t ? 0 : v)));
}

/** Keep only the biggest connected blob (plus a little soft edge around it). */
function keepMain() {
  withAlpha((a) => {
    const solid = 32;
    const label = new Int32Array(W * H);
    const stack = new Int32Array(W * H);
    let best = 0;
    let bestSize = 0;
    let next = 1;
    for (let start = 0; start < a.length; start++) {
      if (a[start] <= solid || label[start]) continue;
      const id = next++;
      let size = 0;
      let sp = 0;
      stack[sp++] = start;
      label[start] = id;
      while (sp) {
        const i = stack[--sp];
        size++;
        const x = i % W;
        const nbrs = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, i - W, i + W];
        for (const j of nbrs) {
          if (j >= 0 && j < a.length && !label[j] && a[j] > solid) {
            label[j] = id;
            stack[sp++] = j;
          }
        }
      }
      if (size > bestSize) {
        bestSize = size;
        best = id;
      }
    }
    let keep = new Uint8Array(W * H);
    for (let i = 0; i < keep.length; i++) keep[i] = label[i] === best ? 1 : 0;
    for (let k = 0; k < 3; k++) keep = morph(keep, Math.max); // keep the soft rim
    return a.map((v, i) => (keep[i] ? v : 0));
  });
}

/** 3×3 min (shrink) or max (grow) filter. */
function morph(a, pick) {
  const out = new (a.constructor)(a.length);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let v = a[y * W + x];
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          v = pick(v, a[yy * W + xx]);
        }
      }
      out[y * W + x] = v;
    }
  }
  return out;
}

// ── Save / reset / navigate ──────────────────────────────

function status(t) {
  $("#ed-status").textContent = t;
}

function setDirty(d) {
  dirty = d;
  $("#ed-save").disabled = !d;
  if (d) status("Unsaved changes");
}

async function save() {
  if (!dirty) return;
  $("#ed-save").disabled = true;
  status("Saving…");
  try {
    const blob = await new Promise((r) => mask.toBlob(r, "image/png"));
    st = await api.saveMask(st.key, blob);
    upsert(st);
    setDirty(false);
    status("Saved");
  } catch (e) {
    status(`Save failed: ${e.message}`);
    $("#ed-save").disabled = false;
  }
}

async function resetToAuto() {
  if (!confirm("Throw away all edits to this sticker and go back to the automatic cut?")) return;
  if (st.edited) {
    st = await api.revert(st.key);
    upsert(st);
  }
  const m = await loadImg(img(st, "mask"));
  mctx.clearRect(0, 0, W, H);
  mctx.drawImage(m, 0, 0);
  undoStack = [];
  redoStack = [];
  setDirty(false);
  status("Automatic cut");
  touch();
}

function leave(hash) {
  if (dirty && !confirm("You have unsaved changes. Leave anyway?")) return;
  setDirty(false);
  go(hash);
}

function step(dir) {
  const list = visible();
  const i = list.findIndex((s) => s.key === st.key);
  const n = list[(i + dir + list.length) % list.length];
  if (n) leave(`#/edit/${n.key}`);
}

// ── Input ─────────────────────────────────────────────────

stage.addEventListener("pointerdown", (e) => {
  if (!active) return;
  stage.setPointerCapture(e.pointerId);
  if (e.button === 1 || spaceDown) {
    panning = { x: e.clientX - cam.x, y: e.clientY - cam.y };
    stage.classList.add("panning");
    return;
  }
  if (e.button !== 0) return;
  pushUndo();
  painting = true;
  const r = stage.getBoundingClientRect();
  last = toImage(e.clientX - r.left, e.clientY - r.top);
  dab(last.x, last.y);
  touch();
});

stage.addEventListener("pointermove", (e) => {
  if (!active) return;
  const r = stage.getBoundingClientRect();
  cursor = { x: e.clientX - r.left, y: e.clientY - r.top };
  if (panning) {
    cam.x = e.clientX - panning.x;
    cam.y = e.clientY - panning.y;
  } else if (painting) {
    strokeTo(toImage(cursor.x, cursor.y));
  }
  touch(false);
});

function endPointer() {
  painting = false;
  panning = null;
  stage.classList.remove("panning");
}
stage.addEventListener("pointerup", endPointer);
stage.addEventListener("pointercancel", endPointer);
stage.addEventListener("pointerleave", () => {
  cursor = null;
  touch(false);
});

stage.addEventListener(
  "wheel",
  (e) => {
    if (!active) return;
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    const sx = e.clientX - r.left;
    const sy = e.clientY - r.top;
    const f = Math.exp(-e.deltaY * 0.0015);
    const s = Math.min(32, Math.max(0.05, cam.scale * f));
    cam.x = sx - ((sx - cam.x) * s) / cam.scale;
    cam.y = sy - ((sy - cam.y) * s) / cam.scale;
    cam.scale = s;
    touch(false);
  },
  { passive: false },
);

function setTool(t) {
  tool = t;
  for (const b of $("#tool").children) b.classList.toggle("on", b.dataset.tool === t);
  touch(false);
}

$("#tool").addEventListener("click", (e) => {
  const t = e.target.closest("button")?.dataset.tool;
  if (t) setTool(t);
});

for (const [input, out, fmt] of [
  [sizeInput, "#brush-size-out", (v) => v],
  [softInput, "#brush-soft-out", (v) => `${v}%`],
  [$("#faint"), "#faint-out", (v) => `${Math.round((v / 255) * 100)}%`],
]) {
  const show = () => ($(out).textContent = fmt(input.value));
  input.addEventListener("input", () => {
    show();
    touch(false);
  });
  show();
}

$("#show-source").addEventListener("change", () => touch(false));
$("#op-faint").addEventListener("click", () => dropFaint(+$("#faint").value));
$("#op-main").addEventListener("click", keepMain);
$("#op-shrink").addEventListener("click", () => withAlpha((a) => morph(a, Math.min)));
$("#op-grow").addEventListener("click", () => withAlpha((a) => morph(a, Math.max)));
$("#ed-undo").addEventListener("click", undo);
$("#ed-redo").addEventListener("click", redo);
$("#ed-reset").addEventListener("click", resetToAuto);
$("#ed-save").addEventListener("click", save);
$("#ed-back").addEventListener("click", () => leave("#/"));
$("#ed-prev").addEventListener("click", () => step(-1));
$("#ed-next").addEventListener("click", () => step(1));

document.addEventListener("keydown", (e) => {
  if (!active || e.target.matches("input:not([type=range]):not([type=checkbox])")) return;
  const k = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if (mod && k === "z") {
    e.preventDefault();
    e.shiftKey ? redo() : undo();
  } else if (mod && k === "y") {
    e.preventDefault();
    redo();
  } else if (mod && k === "s") {
    e.preventDefault();
    save();
  } else if (k === " ") {
    e.preventDefault();
    spaceDown = true;
    stage.classList.add("panning");
  } else if (mod) {
    return;
  } else if (k === "e") setTool("erase");
  else if (k === "r") setTool("restore");
  else if (k === "o") {
    $("#show-source").checked = !$("#show-source").checked;
    touch(false);
  } else if (k === "[" || k === "]") {
    sizeInput.value = Math.round(+sizeInput.value * (k === "]" ? 1.2 : 1 / 1.2));
    sizeInput.dispatchEvent(new Event("input"));
  } else if (k === "escape") leave("#/");
  else if (k === ",") step(-1);
  else if (k === ".") step(1);
});

document.addEventListener("keyup", (e) => {
  if (e.key === " ") {
    spaceDown = false;
    if (!panning) stage.classList.remove("panning");
    touch(false);
  }
});

window.addEventListener("beforeunload", (e) => {
  if (active && dirty) e.preventDefault();
});

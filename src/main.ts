import { invoke } from "@tauri-apps/api/core";
import { defaultWindowIcon } from "@tauri-apps/api/app";
import {
  getCurrentWindow,
  availableMonitors,
  LogicalSize,
  PhysicalPosition,
} from "@tauri-apps/api/window";
import { TrayIcon } from "@tauri-apps/api/tray";
import {
  Menu,
  MenuItem,
  CheckMenuItem,
  Submenu,
  PredefinedMenuItem,
} from "@tauri-apps/api/menu";
import { Sticker, bundledPack, downloadedPack, type PackSource } from "./sticker";
import { DEFAULT_SIZE, loadSettings, saveSettings, type Settings } from "./settings";

const MIN_SIZE = 80;
const MAX_SIZE = 1600;
const SIZES: [number, string][] = [
  [160, "Small"],
  [DEFAULT_SIZE, "Medium"],
  [450, "Large"],
  [700, "Huge"],
];
const INTERVALS: [number, string][] = [
  [10, "10 seconds"],
  [30, "30 seconds"],
  [60, "1 minute"],
  [300, "5 minutes"],
  [0, "Never"],
];

const win = getCurrentWindow();
const sticker = new Sticker(document.getElementById("sticker") as HTMLCanvasElement);
let settings: Settings;

// ---------- window placement ----------

async function restorePlacement() {
  await win.setSize(new LogicalSize(settings.size, settings.size));
  const { x, y } = settings;
  if (x !== undefined && y !== undefined && (await isOnScreen(x, y))) {
    await win.setPosition(new PhysicalPosition(x, y));
  } else {
    await win.center();
  }
}

async function isOnScreen(x: number, y: number) {
  const sf = await win.scaleFactor();
  const cx = x + (settings.size * sf) / 2;
  const cy = y + (settings.size * sf) / 2;
  return (await availableMonitors()).some(
    (m) =>
      cx >= m.position.x &&
      cy >= m.position.y &&
      cx < m.position.x + m.size.width &&
      cy < m.position.y + m.size.height,
  );
}

// ---------- resize ----------
// Requests are coalesced: while one native resize is in flight, newer targets
// just overwrite `target`, and the loop applies the latest when it's free.

const CENTER = { x: 0.5, y: 0.5 };
const TOP_LEFT = { x: 0, y: 0 };
let target: { size: number; anchor: { x: number; y: number } } | null = null;
let resizing = false;

function clampSize(n: number) {
  return Math.round(Math.min(MAX_SIZE, Math.max(MIN_SIZE, n)));
}

/** The size the window is heading to (pending target, else current). */
function intendedSize() {
  return target?.size ?? settings.size;
}

async function resizeTo(size: number, anchor = CENTER) {
  target = { size: clampSize(size), anchor };
  if (resizing) return;
  resizing = true;
  try {
    while (target) {
      const { size: next, anchor: a } = target;
      target = null;
      if (next === settings.size) continue;
      await invoke("resize_window", { size: next, ax: a.x, ay: a.y });
      settings.size = next;
    }
  } finally {
    resizing = false;
  }
  saveSettings(settings);
}

// Scroll wheel: zoom proportional to scroll distance, so trackpads are smooth
// and a mouse notch is ~6%. Hold Shift for fine steps.
window.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    let dy = e.deltaY || e.deltaX; // some mice report Shift+wheel as horizontal
    if (e.deltaMode === 1) dy *= 33; // lines -> pixels
    const k = e.shiftKey ? 0.00015 : 0.0006;
    resizeTo(intendedSize() * Math.exp(-dy * k));
  },
  { passive: false },
);

window.addEventListener("resize", () => {
  sticker.draw();
  placeGrip();
});

// Corner grip: appears on hover at the sticker's bottom-right; drag to resize
// with the window's top-left fixed so the grip tracks the cursor.

const grip = document.getElementById("grip") as HTMLDivElement;
let gripDrag: { x: number; y: number; size: number; ratio: number } | null = null;

function placeGrip() {
  const r = sticker.bounds;
  const g = grip.offsetWidth || 18;
  const x = Math.min(window.innerWidth - g, r.x + r.w - g * 0.6);
  const y = Math.min(window.innerHeight - g, r.y + r.h - g * 0.6);
  grip.style.transform = `translate(${x}px, ${y}px)`;
}

function overGrip(x: number, y: number) {
  const b = grip.getBoundingClientRect();
  const pad = 4;
  return x >= b.left - pad && x <= b.right + pad && y >= b.top - pad && y <= b.bottom + pad;
}

grip.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  e.stopPropagation();
  grip.setPointerCapture(e.pointerId);
  const r = sticker.bounds;
  // How far the grip moves per px of window growth (it sits inside the window).
  const ratio = (r.x + r.w) / window.innerWidth;
  gripDrag = { x: e.screenX, y: e.screenY, size: settings.size, ratio };
  document.body.classList.add("resizing");
});

grip.addEventListener("pointermove", (e) => {
  if (!gripDrag) return;
  const d = Math.max(e.screenX - gripDrag.x, e.screenY - gripDrag.y);
  resizeTo(gripDrag.size + d / gripDrag.ratio, TOP_LEFT);
});

function endGripDrag() {
  gripDrag = null;
  document.body.classList.remove("resizing");
}
grip.addEventListener("pointerup", endGripDrag);
grip.addEventListener("pointercancel", endGripDrag);

// ---------- click to swap, drag to move ----------
// A press only becomes a window drag once the pointer moves a few pixels;
// a press and release in place counts as a click and swaps the sticker.

const DRAG_THRESHOLD = 4;
let press: { x: number; y: number } | null = null;

sticker.el.addEventListener("mousedown", (e) => {
  if (e.button === 0) press = { x: e.screenX, y: e.screenY };
});

window.addEventListener("mousemove", (e) => {
  if (carrying && !(e.buttons & 1)) return stickDown(); // released outside a native drag
  if (!press || !(e.buttons & 1)) return;
  if (Math.hypot(e.screenX - press.x, e.screenY - press.y) >= DRAG_THRESHOLD) {
    press = null;
    pickUp();
    const t0 = performance.now();
    win.startDragging().then(() => {
      // Where the drag runs inside this call, returning late means it dropped.
      // Otherwise watchRelease (below) notices the button coming up.
      if (performance.now() - t0 > 120) stickDown();
    });
  }
});

window.addEventListener("mouseup", (e) => {
  if (e.button !== 0) return;
  if (carrying) return stickDown();
  if (!press) return;
  press = null;
  pop().then(schedulePop); // restart the timer so an auto-pop doesn't follow right after
});

win.onMoved(({ payload }) => {
  settings.x = payload.x;
  settings.y = payload.y;
  saveSettings(settings);
  if (carrying) carryMoved(payload.x);
});

// ---------- pick up, carry, stick down ----------
// Grabbing peels the sticker off the screen: it lifts toward you, curls back a
// little and its shadow drops away. While carried it sways with your motion,
// like paper held near its top edge. Letting go slaps it down with a squash.

const liftEl = document.getElementById("lift") as HTMLDivElement;
let carrying = false;
/** Set when the OS can't report the mouse button (Linux): stillness ends a carry. */
let releaseUnknown = false;
let tilt = 0; // degrees, shown
let tiltTarget = 0; // degrees, from recent motion
let lastMove: { x: number; t: number } | null = null;
let carryFrame = 0;
let idleDrop: ReturnType<typeof setTimeout> | undefined;

/** amount: 0 = stuck flat, 1 = fully lifted. */
function liftTransform(amount: number, tiltDeg: number) {
  return (
    `perspective(700px) translateY(${-7 * amount}%) rotateX(${16 * amount}deg) ` +
    `rotate(${tiltDeg}deg) scale(${1 + 0.13 * amount})`
  );
}

function pickUp() {
  if (carrying) return;
  carrying = true;
  releaseUnknown = false;
  watchRelease();
  tilt = tiltTarget = 0;
  lastMove = null;
  liftEl.getAnimations().forEach((a) => a.cancel());
  liftEl.classList.add("lifted");
  liftEl
    .animate([{ transform: liftTransform(0, 0) }, { transform: liftTransform(1, 0) }], {
      duration: 200,
      easing: "cubic-bezier(.2,.9,.3,1.4)", // overshoot: the peel
    })
    .finished.then(() => carrying && (carryFrame = requestAnimationFrame(sway)))
    .catch(() => {});
}

/** Window moved while carried: tilt toward the motion, scaled by speed. */
function carryMoved(x: number) {
  const now = performance.now();
  if (lastMove) {
    const dt = Math.max(8, now - lastMove.t);
    const speed = (x - lastMove.x) / dt / devicePixelRatio; // logical px per ms
    tiltTarget = Math.max(-20, Math.min(20, speed * 6));
  }
  lastMove = { x, t: now };
  if (releaseUnknown) {
    clearTimeout(idleDrop);
    idleDrop = setTimeout(stickDown, 1200);
  }
}

/** The OS runs window drags and swallows the release, so ask about the button. */
async function watchRelease() {
  while (carrying) {
    const down = await invoke<boolean | null>("mouse_down").catch(() => null);
    if (down === null) {
      releaseUnknown = true; // fall back to stillness (carryMoved) and mouse events
      idleDrop = setTimeout(stickDown, 1200);
      return;
    }
    if (!down) return stickDown();
    await new Promise((r) => setTimeout(r, 40));
  }
}

function sway() {
  if (!carrying) return;
  tiltTarget *= 0.86; // settle upright when the motion stops
  tilt += (tiltTarget - tilt) * 0.22;
  liftEl.style.transform = liftTransform(1, tilt);
  carryFrame = requestAnimationFrame(sway);
}

function stickDown() {
  if (!carrying) return;
  carrying = false;
  clearTimeout(idleDrop);
  cancelAnimationFrame(carryFrame);
  liftEl.getAnimations().forEach((a) => a.cancel());
  const from = liftTransform(1, tilt);
  liftEl.style.transform = "";
  liftEl.classList.remove("lifted");
  liftEl.animate(
    [
      { transform: from },
      // slapped flat: squashed wider than tall, then a springy recovery
      { transform: "perspective(700px) scale(1.09, 0.87)", offset: 0.38 },
      { transform: "perspective(700px) scale(0.95, 1.05)", offset: 0.62 },
      { transform: "perspective(700px) scale(1.02, 0.985)", offset: 0.82 },
      { transform: "none" },
    ],
    { duration: 380, easing: "cubic-bezier(.3,.7,.4,1)" },
  );
}

// ---------- click-through on transparent pixels ----------
// The window is a rectangle; let clicks on see-through areas reach whatever
// is behind it. While ignoring, the webview gets no mouse events, so we poll
// the global cursor position from Rust instead.

let ignoring = false;

async function setIgnore(v: boolean) {
  if (v === ignoring) return;
  ignoring = v;
  await win.setIgnoreCursorEvents(v);
}

async function hitTestLoop() {
  try {
    const p = await invoke<[number, number] | null>("cursor_local");
    // If the platform can't report the cursor, stay clickable.
    const over = !p || gripDrag !== null || sticker.hit(p[0], p[1]) || overGrip(p[0], p[1]);
    await setIgnore(!over);
  } catch {
    /* window may be hidden or mid-move */
  }
  setTimeout(hitTestLoop, 50);
}

// ---------- pop + swap ----------
// Pops are queued. A lone pop (timer or a single click) plays the full rise,
// swap and settle. When more clicks are waiting, the running animation is
// hurried to its end and the rest play as quick bumps, so spam-clicking flips
// through stickers as fast as you click.

let queuedPops = 0;
let popWorker: Promise<void> | null = null;
let running: Animation[] = []; // the current pop's animations, for hurrying

const rand = (a: number, b: number) => a + Math.random() * (b - a);

function pop(): Promise<void> {
  if (sticker.count < 2) return Promise.resolve();
  queuedPops++;
  if (popWorker) {
    running.forEach((a) => a.finish()); // jump to the end; the worker moves on
    return popWorker;
  }
  popWorker = (async () => {
    while (queuedPops > 0) {
      queuedPops--;
      try {
        await (queuedPops > 0 ? quickPop() : fullPop());
      } catch (e) {
        console.error("pop failed", e);
      }
    }
    popWorker = null;
  })();
  return popWorker;
}

/** Wait for an animation to finish or be hurried; ignore cancellation. */
const settled = (a: Animation) => a.finished.then(() => {}, () => {});

function remember() {
  settings.last = sticker.currentFile;
  saveSettings(settings);
}

async function fullPop() {
  const el = sticker.el;
  // Every pop is a little different: tilt direction, angle, height and wobble.
  const dir = Math.random() < 0.5 ? -1 : 1;
  const tilt = dir * rand(3, 10);
  const peak = rand(1.2, 1.32);
  const lift = rand(-4, -1); // % upward drift at the peak
  const dip = rand(0.9, 0.95);
  const wobble = -dir * rand(1.5, 4);
  const peakT = `translateY(${lift}%) scale(${peak}) rotate(${tilt}deg)`;

  // Decode the next sticker while the current one rises.
  const swap = sticker.loadNext();
  const grow = el.animate(
    [{ transform: "translateY(0) scale(1) rotate(0deg)" }, { transform: peakT }],
    { duration: rand(240, 320), easing: "cubic-bezier(.2,.8,.3,1.15)", fill: "forwards" },
  );
  running = [grow];
  await settled(grow);
  (await swap)();
  remember();
  if (queuedPops > 0) {
    // More clicks are waiting: skip the settle, the quick bumps take over.
    grow.cancel();
    running = [];
    return;
  }

  const settle = el.animate(
    [
      { transform: peakT },
      { transform: `translateY(0) scale(${dip}) rotate(${wobble}deg)`, offset: 0.45 },
      { transform: `translateY(0) scale(1.04) rotate(${-wobble / 3}deg)`, offset: 0.75 },
      { transform: "translateY(0) scale(1) rotate(0deg)" },
    ],
    { duration: rand(560, 720), easing: "ease-out", fill: "forwards" },
  );
  grow.cancel();
  running = [settle];
  await settled(settle);
  settle.cancel();
  running = [];
}

/** Swap right away with a short bump: used while clicks are piling up. */
async function quickPop() {
  const el = sticker.el;
  (await sticker.loadNext())();
  remember();
  el.getAnimations().forEach((a) => a.cancel());
  const t = (Math.random() < 0.5 ? -1 : 1) * rand(3, 8);
  const bump = el.animate(
    [
      { transform: `scale(${rand(1.12, 1.18)}) rotate(${t}deg)` },
      { transform: `scale(0.96) rotate(${-t / 3}deg)`, offset: 0.55 },
      { transform: "scale(1) rotate(0deg)" },
    ],
    { duration: 220, easing: "ease-out" },
  );
  running = [bump];
  await settled(bump);
  running = [];
}

let popTimer: ReturnType<typeof setTimeout> | undefined;

function schedulePop() {
  clearTimeout(popTimer);
  if (!settings.intervalSec) return;
  // ±20% jitter so it feels alive rather than metronomic.
  const ms = settings.intervalSec * 1000 * (0.8 + Math.random() * 0.4);
  popTimer = setTimeout(async () => {
    await pop();
    schedulePop();
  }, ms);
}

// ---------- menu (shared by tray + right-click) ----------

let tray: TrayIcon | undefined; // keep a reference so it lives

async function buildMenu() {
  const pinItem = await CheckMenuItem.new({
    text: "Pin on top",
    checked: settings.pinned,
    action: async () => {
      settings.pinned = !settings.pinned;
      await pinItem.setChecked(settings.pinned);
      await win.setAlwaysOnTop(settings.pinned);
      saveSettings(settings);
    },
  });

  const intervalItems: CheckMenuItem[] = [];
  for (const [sec, label] of INTERVALS) {
    intervalItems.push(
      await CheckMenuItem.new({
        text: label,
        checked: settings.intervalSec === sec,
        action: async () => {
          settings.intervalSec = sec;
          for (let i = 0; i < INTERVALS.length; i++) {
            await intervalItems[i].setChecked(INTERVALS[i][0] === sec);
          }
          saveSettings(settings);
          schedulePop();
        },
      }),
    );
  }

  const filterItems: CheckMenuItem[] = [];
  for (const f of sticker.filters) {
    filterItems.push(
      await CheckMenuItem.new({
        text: f.label,
        checked: settings.filter === f.id,
        action: async () => {
          settings.filter = sticker.setFilter(f.id);
          for (let i = 0; i < sticker.filters.length; i++) {
            await filterItems[i].setChecked(sticker.filters[i].id === settings.filter);
          }
          // Show something from the new selection right away.
          if (sticker.count < 2) await sticker.showCurrent();
          else await pop();
          saveSettings(settings);
        },
      }),
    );
  }

  let hidden = false;
  const visItem = await MenuItem.new({
    text: "Hide Momo",
    action: async () => {
      hidden = !hidden;
      await (hidden ? win.hide() : win.show());
      await visItem.setText(hidden ? "Show Momo" : "Hide Momo");
    },
  });

  return Menu.new({
    items: [
      await MenuItem.new({ text: "Swap now", action: () => pop() }),
      await Submenu.new({ text: "Show", items: filterItems }),
      pinItem,
      await Submenu.new({ text: "Swap every", items: intervalItems }),
      await Submenu.new({
        text: "Size",
        items: await Promise.all(
          SIZES.map(([px, label]) =>
            MenuItem.new({ text: label, action: () => resizeTo(px) }),
          ),
        ),
      }),
      await PredefinedMenuItem.new({ item: "Separator" }),
      visItem,
      await MenuItem.new({ text: "Quit", action: () => invoke("quit") }),
    ],
  });
}

// ---------- sticker pack: downloaded, with a built-in fallback ----------

// Which pack to follow is decided in Rust: stickers.kingsland.dev unless the
// installer was given MOMO_PACK (saved in config.json next to the app data).
const SYNC_EVERY_MS = 3 * 60 * 60 * 1000;

const downloaded = downloadedPack((path) => invoke<ArrayBuffer>("read_pack_file", { path }));

async function usePack(source: PackSource): Promise<boolean> {
  try {
    await sticker.loadPack(source);
    return true;
  } catch (e) {
    console.warn(`can't use sticker pack ${source.name}:`, e);
    return false;
  }
}

/**
 * Fetch new stickers in the background. When the pack changes, switch to it;
 * the sticker on screen stays until the next pop, so nothing jumps.
 */
async function syncPack() {
  try {
    const r = await invoke<{ changed: boolean; images: number; downloaded: number }>("sync_pack");
    if (r.changed || sticker.sourceName !== "downloaded") {
      const firstDownload = sticker.sourceName !== "downloaded";
      if (await usePack(downloaded)) {
        settings.filter = sticker.setFilter(settings.filter);
        sticker.startAt(settings.last);
        // Replacing the placeholder cats: show Momo now rather than at the next pop.
        if (firstDownload) await sticker.showCurrent();
        const from = await invoke<string>("pack_url").catch(() => "?");
        console.info(`sticker pack from ${from}: ${r.images} stickers (${r.downloaded} new)`);
      }
    }
  } catch (e) {
    console.warn("sticker pack sync failed; keeping the current pack", e);
  }
  setTimeout(syncPack, SYNC_EVERY_MS);
}

// ---------- boot ----------

async function main() {
  sticker.onDraw = placeGrip;
  settings = await loadSettings();

  // The downloaded pack if we have one. On first launch (or offline before the
  // first download) the placeholder cats show until syncPack brings Momo in.
  if (!(await usePack(downloaded))) await usePack(bundledPack("placeholder"));
  settings.filter = sticker.setFilter(settings.filter);
  sticker.startAt(settings.last);
  await sticker.showCurrent();

  const menu = await buildMenu();
  tray = await TrayIcon.new({
    icon: (await defaultWindowIcon()) ?? undefined,
    tooltip: "Momo",
    menu,
    showMenuOnLeftClick: true,
  });

  window.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    menu.popup();
  });

  await restorePlacement();
  await win.setAlwaysOnTop(settings.pinned);
  await win.show();
  sticker.draw();

  hitTestLoop();
  schedulePop();
  syncPack(); // check for newly published stickers now, then every few hours
}

main().catch((e) => console.error("momo failed to start", e));

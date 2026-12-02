// Turns a cutout image into a die-cut sticker (white border) and draws it
// centered in the window, leaving headroom for the pop animation.

/** Share of the window the sticker occupies at rest; the rest is pop headroom. */
export const STICKER_FRACTION = 0.72;

const WORK_SIZE = 600; // processing resolution for outline + hit mask
const BORDER = 0.035; // border thickness relative to WORK_SIZE
const CACHE_SIZE = 6; // prepared stickers kept in memory

/** pack.json: images are plain filenames or { file, tags }. */
export interface PackFile {
  name: string;
  images: (string | { file: string; tags?: string[] })[];
  filters?: PackFilter[];
}

/** A menu choice; matches images carrying any of `tags` (empty = everything). */
export interface PackFilter {
  id: string;
  label: string;
  tags: string[];
}

interface Entry {
  /** Path inside the pack, e.g. "images/ab12….webp"; also the sticker's id. */
  file: string;
  tags: string[];
}

/** Where a pack's files come from. */
export interface PackSource {
  readonly name: string;
  text(path: string): Promise<string>;
  image(path: string): Promise<HTMLImageElement>;
}

/** A pack shipped inside the app (public/packs/<name>/). */
export function bundledPack(name: string): PackSource {
  const base = `/packs/${name}/`;
  return {
    name: `bundled:${name}`,
    async text(path) {
      const r = await fetch(base + path);
      if (!r.ok) throw new Error(`${base + path}: ${r.status}`);
      return r.text();
    },
    image: (path) => loadImage(base + path),
  };
}

/**
 * The downloaded pack, read through Rust as raw bytes. Images become
 * same-origin blob URLs so the canvas can read their pixels (hit testing).
 */
export function downloadedPack(read: (path: string) => Promise<ArrayBuffer>): PackSource {
  return {
    name: "downloaded",
    async text(path) {
      return new TextDecoder().decode(await read(path));
    },
    async image(path) {
      const url = URL.createObjectURL(new Blob([await read(path)], { type: "image/webp" }));
      try {
        return await loadImage(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    },
  };
}

interface Prepared {
  canvas: HTMLCanvasElement;
  alpha: Uint8ClampedArray;
}

function makeCanvas(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`failed to load ${url}`));
    img.src = url;
  });
}

function prepare(img: HTMLImageElement): Prepared {
  const scale = WORK_SIZE / Math.max(img.naturalWidth, img.naturalHeight);
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);
  const border = Math.round(WORK_SIZE * BORDER);
  const pad = border + 2;

  // White silhouette of the cutout.
  const sil = makeCanvas(w, h);
  const sctx = sil.getContext("2d")!;
  sctx.drawImage(img, 0, 0, w, h);
  sctx.globalCompositeOperation = "source-in";
  sctx.fillStyle = "#fff";
  sctx.fillRect(0, 0, w, h);

  // Stamp the silhouette in a ring to grow it, then put the image on top.
  const out = makeCanvas(w + pad * 2, h + pad * 2);
  const ctx = out.getContext("2d", { willReadFrequently: true })!;
  const steps = 36;
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    ctx.drawImage(sil, pad + Math.cos(a) * border, pad + Math.sin(a) * border);
  }
  ctx.drawImage(sil, pad, pad);
  ctx.drawImage(img, pad, pad, w, h);

  const alpha = ctx.getImageData(0, 0, out.width, out.height).data;
  return { canvas: out, alpha };
}

function shuffle<T>(a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export class Sticker {
  private ctx: CanvasRenderingContext2D;
  private entries: Entry[] = [];
  /** Shuffled play order: indexes into `entries` that pass the filter. */
  private order: number[] = [];
  private pos = 0;
  private cache = new Map<string, Prepared>();
  private img: Prepared | undefined;
  filters: PackFilter[] = [];
  /** Called after every redraw (the sticker's bounds may have changed). */
  onDraw?: () => void;
  /** Where the sticker sits, in CSS pixels. */
  private rect = { x: 0, y: 0, w: 0, h: 0 };

  constructor(readonly el: HTMLCanvasElement) {
    this.ctx = el.getContext("2d")!;
  }

  private source: PackSource | undefined;

  /** Which pack is loaded, e.g. "downloaded" or "bundled:discord". */
  get sourceName() {
    return this.source?.name;
  }

  async loadPack(source: PackSource) {
    const pack: PackFile = JSON.parse(await source.text("pack.json"));
    if (!Array.isArray(pack.images) || !pack.images.length) throw new Error("pack has no images");
    this.entries = pack.images.map((i) =>
      typeof i === "string" ? { file: i, tags: [] } : { file: i.file, tags: i.tags ?? [] },
    );
    this.filters = pack.filters?.length
      ? pack.filters
      : [{ id: "all", label: "Everything", tags: [] }];
    this.source = source;
    this.cache.clear();
  }

  /** Choose which images play. Unknown ids fall back to the first filter. */
  setFilter(id: string): string {
    const f = this.filters.find((x) => x.id === id) ?? this.filters[0];
    const want = new Set(f.tags);
    const idx = this.entries
      .map((e, i) => (want.size === 0 || e.tags.some((t) => want.has(t)) ? i : -1))
      .filter((i) => i >= 0);
    this.order = shuffle(idx);
    this.pos = 0;
    return f.id;
  }

  get count() {
    return this.order.length;
  }

  /** Id of the sticker on screen, for remembering it between launches. */
  get currentFile() {
    return this.entries[this.order[this.pos]]?.file;
  }

  /** Move a given sticker to the front of the play order, if it's in it. */
  startAt(file: string | undefined) {
    const i = this.order.findIndex((n) => this.entries[n].file === file);
    if (i > 0) [this.order[0], this.order[i]] = [this.order[i], this.order[0]];
  }

  private async get(pos: number): Promise<Prepared> {
    const file = this.entries[this.order[pos]].file;
    const key = `${this.source!.name}:${file}`;
    let p = this.cache.get(key);
    if (!p) {
      p = prepare(await this.source!.image(file));
      this.cache.set(key, p);
      while (this.cache.size > CACHE_SIZE) {
        this.cache.delete(this.cache.keys().next().value!);
      }
    } else {
      // refresh LRU position
      this.cache.delete(key);
      this.cache.set(key, p);
    }
    return p;
  }

  /** Show the current sticker and warm up the next one. */
  async showCurrent() {
    if (!this.order.length) return;
    this.img = await this.get(this.pos);
    this.draw();
    this.preloadNext();
  }

  private preloadNext() {
    if (this.order.length < 2) return;
    const next = (this.pos + 1) % this.order.length;
    // Idle-time warmup so the swap at the top of a pop is instant.
    setTimeout(() => this.get(next).catch(() => {}), 50);
  }

  /** Load the next sticker (without drawing it yet). */
  async loadNext(): Promise<() => void> {
    const next = (this.pos + 1) % this.order.length;
    if (next === 0) this.order = shuffle(this.order); // new lap, new order
    const img = await this.get(next);
    return () => {
      this.pos = next;
      this.img = img;
      this.draw();
      this.preloadNext();
    };
  }

  draw() {
    const img = this.img;
    if (!img) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = window.innerWidth;
    const ch = window.innerHeight;
    this.el.width = Math.round(cw * dpr);
    this.el.height = Math.round(ch * dpr);

    const box = Math.min(cw, ch) * STICKER_FRACTION;
    const s = box / Math.max(img.canvas.width, img.canvas.height);
    const w = img.canvas.width * s;
    const h = img.canvas.height * s;
    this.rect = { x: (cw - w) / 2, y: (ch - h) / 2, w, h };

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img.canvas, this.rect.x, this.rect.y, w, h);
    this.onDraw?.();
  }

  /** Where the sticker sits at rest, in CSS pixels. */
  get bounds() {
    return { ...this.rect };
  }

  /** True if the point (CSS px) is on a non-transparent part of the sticker. */
  hit(x: number, y: number): boolean {
    const img = this.img;
    const r = this.rect;
    if (!img || x < r.x || y < r.y || x >= r.x + r.w || y >= r.y + r.h) return false;
    const ix = Math.floor(((x - r.x) / r.w) * img.canvas.width);
    const iy = Math.floor(((y - r.y) / r.h) * img.canvas.height);
    return img.alpha[(iy * img.canvas.width + ix) * 4 + 3] > 20;
  }
}

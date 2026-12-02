import { load, type Store } from "@tauri-apps/plugin-store";

/** Bump when defaults change in a way old saved settings should not override. */
const VERSION = 2;

export interface Settings {
  version: number;
  /** Window edge length, logical px. */
  size: number;
  /** Last window position, physical px (safer across mixed-DPI monitors). */
  x?: number;
  y?: number;
  pinned: boolean;
  /** Seconds between pops; 0 = never. */
  intervalSec: number;
  /** Pack filter id: "momo" or "friends". */
  filter: string;
  /** Pack path of the last sticker shown, so a restart resumes on it. */
  last?: string;
}

export const DEFAULT_SIZE = 280;

const DEFAULTS: Settings = {
  version: VERSION,
  size: DEFAULT_SIZE,
  pinned: true,
  intervalSec: 30,
  filter: "momo",
};

let store: Store;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

export async function loadSettings(): Promise<Settings> {
  store = await load("settings.json", { defaults: {}, autoSave: false });
  const saved = (await store.get<Partial<Settings>>("settings")) ?? {};
  return { ...DEFAULTS, ...saved, version: VERSION };
}

/** Debounced save so dragging/scrolling doesn't hammer the disk. */
export function saveSettings(s: Settings) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    await store.set("settings", s);
    await store.save();
  }, 400);
}

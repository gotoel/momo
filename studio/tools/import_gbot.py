"""Import gBot's sticker gallery into a Sticker Studio data directory.

gBot stores each sticker as a cropped cutout plus the original photo, but not
where the crop came from. This script finds that offset by matching the
cutout's opaque pixels against the original, so the studio editor can work in
the original photo's frame (and restore parts the first cut chopped off).

usage:
  python -I import_gbot.py --meta stickers.json --cutouts DIR --originals DIR \
      --out DATA_DIR [--momo 56_1,104_6,...]
then:
  studio -data DATA_DIR -import DATA_DIR/seed.json

stickers.json is a list of {id, index, animal, is_animal, hidden, label, created}.
"""
import argparse
import json
import os

import numpy as np
from PIL import Image, ImageOps

# gBot's cutouts went through extra processing (sharpening), so pixels never
# match exactly. A placement is accepted when its error is reasonable AND
# clearly lower than the error a few pixels away, i.e. it's a real lock.
EXACT_ERR = 8.0
MAX_ERR = 40.0
MIN_CONTRAST = 0.7  # best error must be < 70% of the nearby error


def find_offset(orig: np.ndarray, cut: np.ndarray, rng: np.random.Generator):
    """Return (x, y, err) placing `cut` inside `orig`, or None if it can't fit."""
    H, W = orig.shape[:2]
    h, w = cut.shape[:2]
    if h > H or w > W:
        return None
    ys, xs = np.nonzero(cut[:, :, 3] > 250)
    if len(ys) < 50:
        return None
    pick = rng.choice(len(ys), size=min(400, len(ys)), replace=False)
    ys, xs = ys[pick], xs[pick]
    colors = cut[ys, xs, :3].astype(np.float32)

    def score(dys, dxs):
        # (A, B, n, 3) gather of original pixels at each candidate offset
        oy = dys[:, None, None] + ys[None, None, :]
        ox = dxs[None, :, None] + xs[None, None, :]
        got = orig[oy, ox, :3].astype(np.float32)
        return np.abs(got - colors).mean(axis=(2, 3))

    def search(dy_range, dx_range):
        best = (1e9, 0, 0)
        dys, dxs = np.asarray(dy_range), np.asarray(dx_range)
        for i in range(0, len(dys), 64):  # chunk rows to bound memory
            s = score(dys[i : i + 64], dxs)
            j = np.unravel_index(np.argmin(s), s.shape)
            if s[j] < best[0]:
                best = (float(s[j]), int(dys[i + j[0]]), int(dxs[j[1]]))
        return best

    step = 4 if (H - h) * (W - w) > 4000 else 1
    err, y, x = search(range(0, H - h + 1, step), range(0, W - w + 1, step))
    if step > 1:
        err, y, x = search(
            range(max(0, y - step), min(H - h, y + step) + 1),
            range(max(0, x - step), min(W - w, x + step) + 1),
        )

    # Error a few pixels off the best spot, for the distinctiveness check.
    near = []
    for dy, dx in ((-6, 0), (6, 0), (0, -6), (0, 6)):
        yy, xx = y + dy, x + dx
        if 0 <= yy <= H - h and 0 <= xx <= W - w:
            near.append(float(score(np.array([yy]), np.array([xx]))[0, 0]))
    contrast = err / min(near) if near else 0.0
    return x, y, err, contrast


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--meta", required=True)
    ap.add_argument("--cutouts", required=True)
    ap.add_argument("--originals", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--momo", default="")
    a = ap.parse_args()

    momo = set(filter(None, a.momo.split(",")))
    for d in ("originals", "cutouts"):
        os.makedirs(os.path.join(a.out, d), exist_ok=True)
    originals = {os.path.splitext(f)[0]: f for f in os.listdir(a.originals)}
    rng = np.random.default_rng(1)

    seed, aligned, unaligned = [], 0, []
    for m in json.load(open(a.meta)):
        key = f"{m['id']}_{m['index']}"
        cut_src = os.path.join(a.cutouts, key + ".png")
        if not os.path.exists(cut_src):
            print("skip (no cutout):", key)
            continue
        cut_img = Image.open(cut_src).convert("RGBA")
        cut_img.save(os.path.join(a.out, "cutouts", key + ".png"))

        original, cx, cy = "", 0, 0
        if key in originals:
            o = ImageOps.exif_transpose(Image.open(os.path.join(a.originals, originals[key])))
            has_alpha = o.mode in ("RGBA", "LA", "P")
            o = o.convert("RGBA")
            found = find_offset(np.asarray(o), np.asarray(cut_img), rng)
            # Near-identical pixels lock on their own (smooth, dark photos can
            # look similar a few px away); otherwise require a distinct match.
            if found and (found[2] <= EXACT_ERR or (found[2] <= MAX_ERR and found[3] <= MIN_CONTRAST)):
                cx, cy = found[0], found[1]
                # Re-encode without EXIF so every viewer agrees on orientation.
                if has_alpha:
                    original = key + ".png"
                    o.save(os.path.join(a.out, "originals", original))
                else:
                    original = key + ".jpg"
                    o.convert("RGB").save(os.path.join(a.out, "originals", original), quality=95)
                aligned += 1
            else:
                unaligned.append((key, None if not found else (round(found[2], 1), round(found[3], 2))))

        animal = m["animal"] or "cat"
        if animal == "not_animal":
            animal = "other"
        tags = [animal] + (["momo"] if key in momo else [])
        seed.append(
            {
                "key": key,
                "source": "gbot",
                "label": m.get("label", ""),
                "enabled": not m["hidden"] and animal != "other",
                "original": original,
                "crop_x": cx,
                "crop_y": cy,
                "tags": tags,
                "created_at": m.get("created", ""),
            }
        )

    json.dump(seed, open(os.path.join(a.out, "seed.json"), "w"), indent=1)
    print(f"{len(seed)} stickers, {aligned} aligned to originals")
    if unaligned:
        print("not aligned (editor will use the cutout only):", unaligned)


if __name__ == "__main__":
    main()

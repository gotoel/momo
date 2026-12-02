# Sticker Studio

Private web app for curating Momo's sticker packs: turn stickers on or off, tag
them, and clean up cutouts in a brush editor. It runs on the NAS and is only
reachable over Tailscale.

## Run on a home server

```sh
cp .env.example .env   # set STUDIO_BIND to the host's Tailscale IP, etc.
docker compose up -d --build
```

The port is published only on the host's Tailscale address, so the studio
opens at `http://<host>:8787` from devices on your tailnet and nowhere else
(your Tailscale ACLs must allow port 8787 to that host). Data lives in
`./data` (set `STUDIO_DATA_DIR` to move it).

## Adding stickers

Use **Add photos**, drop photos anywhere on the library, or paste an image.
The browser applies phone rotation and shrinks huge photos, then the server
saves the original and queues an automatic cut with rembg (`u2net`, the same
model gBot's `.sticker` uses; set `REMBG_MODEL` to change it). New stickers
arrive off and tagged `new`, so nothing reaches the app until it's reviewed.
Uploads can be deleted; gBot stickers can only be turned off.

`POST /api/stickers/{key}/cut` redoes the automatic cut from the original photo
(retry for failed cuts). For a gBot sticker, gBot's cut is kept once as
`cutouts/<key>.gbot.png`.

## Publishing to the Momo app

**Publish** builds a snapshot of every sticker that is on and finished cutting,
and uploads it to the VPS, which serves it at `https://stickers.kingsland.dev`:

```
pack.json              stickers, tags and the Momo / Friends of Momo filters
images/<sha256>.webp   max 640 px, named by content (cached forever)
```

Only new images are uploaded; `pack.json` goes last, so the app never sees a
half-finished publish. Images used by neither the new pack nor the previous
one are removed. The app checks for a new pack at launch and every 3 hours,
downloads only new images, and keeps working offline with its last copy.

Uploads go over SFTP via Tailscale to a `stickers` user on the VPS that is
jailed to `/srv/stickers` and can do nothing but SFTP. The key and the pinned
host key are in `data/publish/` on the NAS. One-time setup on the web host (see the header of `deploy/vps-setup.sh`):

```sh
scp deploy/vps-setup.sh <vps>:/tmp/
ssh <vps> "bash /tmp/vps-setup.sh '$(cat data/publish/id_ed25519.pub)'"
```

## Run locally

```sh
go build -buildvcs=false -o studio.exe .
./studio.exe -addr 127.0.0.1:8787 -data data
```

## Data

```
data/
  studio.db          sticker list, on/off, tags, edit state (SQLite)
  originals/<key>    full source photos (orientation already applied)
  cutouts/<key>.png  the first automatic cut, never modified
  edits/<key>.png    current image after editing
  masks/<key>.png    the editor's mask, in the original photo's frame
  thumbs/<key>.png   previews
```

Editing never touches `cutouts/` or `originals/`, so "Reset to auto cut" always
works.

## Importing from gBot

`tools/import_gbot.py` copies gBot's cutouts and originals into a data
directory and works out where each cutout sits in its photo, so the editor's
Restore brush can paint back from the full original. Then load the result:

```sh
python -I tools/import_gbot.py --meta stickers.json --cutouts CUTS --originals ORIGS --out data --momo 56_1,104_6,...
./studio.exe -data data -import data/seed.json
```

Importing only adds stickers that aren't in the database yet; it never
overwrites tags, toggles or edits.

## Editor keys

| Key | Action |
| --- | --- |
| E / R | Erase / Restore brush |
| [ / ] | Brush size |
| O | Show the full photo underneath |
| Scroll | Zoom |
| Space or middle-drag | Pan |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo |
| Ctrl+S | Save |
| , / . | Previous / next sticker |
| Esc | Back to the library |

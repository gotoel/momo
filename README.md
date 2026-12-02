# Momo

Momo the cat, as a sticker on your desktop. No window, just her: drag her
anywhere, keep her on top of everything, and every so often she pops toward you
and turns into a different photo.

## Install

**Windows** (PowerShell):

```powershell
irm momo.kingsland.dev/install.ps1 | iex
```

**macOS / Linux** (Terminal):

```sh
curl -fsSL momo.kingsland.dev/install.sh | sh
```

Both install for your user only (no admin or sudo) and start Momo right away.
Run the same line again to update. The scripts are in [`install/`](install/) if
you'd like to read them first.

| | Installed to | Uninstall |
|---|---|---|
| Windows | `%LOCALAPPDATA%\Momo`, Start menu | Settings > Apps > Momo |
| macOS | `~/Applications/Momo.app` | drag it to the Bin |
| Linux | `~/.local/share/momo`, app menu | `rm -rf ~/.local/share/momo ~/.local/share/applications/momo.desktop` |

## Using Momo

- **Drag** to pick her up and stick her somewhere else.
- **Click** to swap to the next photo (click fast to flip through them).
- **Scroll** over her to resize, or drag the corner grip that appears on hover.
- **Right-click** her, or use the tray / menu-bar icon, for: Momo or Friends of
  Momo, pin on top, how often she swaps, size presets, hide, and quit.

Stickers download on first launch and are kept on your computer, so she works
offline. New stickers arrive automatically (Momo checks at launch and every
few hours).

## Your own stickers

Momo follows the pack at `stickers.kingsland.dev` unless you point her at
another one when installing:

```powershell
$env:MOMO_PACK = "https://stickers.example.com"; irm momo.kingsland.dev/install.ps1 | iex
```

```sh
curl -fsSL momo.kingsland.dev/install.sh | MOMO_PACK=https://stickers.example.com sh
```

The choice is saved in `config.json` in Momo's data folder and kept when you
update. `MOMO_PACK=default` switches back. Each pack gets its own download
folder, so switching never mixes stickers.

A pack is just static files on any HTTPS host:

```
pack.json
images/<16-64 hex chars>.webp     (transparent cutouts, up to ~640 px)
```

```json
{
  "name": "My cats",
  "filters": [
    { "id": "momo", "label": "Momo", "tags": ["momo"] },
    { "id": "friends", "label": "Friends of Momo", "tags": [] }
  ],
  "images": [
    { "file": "images/3f9a1c0b7e2d4a51.webp", "tags": ["momo"] },
    { "file": "images/c41d22e8a09b7f63.webp", "tags": ["cat"] }
  ]
}
```

A filter shows images carrying any of its `tags` (an empty list means all).
Name images by their content hash so they can be cached forever; Momo
re-downloads `pack.json` at launch and every 3 hours and fetches only new
images. Sticker Studio's Publish produces exactly this.

## How it fits together

```
 Sticker Studio (private)  ──Publish──►  stickers.kingsland.dev  ◄──download──  Momo app
 curate, cut out, edit                   pack.json + images                    (this repo)
```

- **`src/`, `src-tauri/`**: the desktop app ([Tauri 2](https://tauri.app),
  TypeScript + Rust). A transparent, frameless, always-on-top window; clicks on
  see-through pixels pass to whatever is underneath.
- **`studio/`**: Sticker Studio, a small private web app (Go) for curating the
  sticker pack: toggle and tag stickers, upload photos (cut out automatically
  with rembg), clean up edges in a brush editor, and publish. See
  [studio/README.md](studio/README.md).
- **`install/`**: the one-line installers.
- **`.github/workflows/release.yml`**: builds Windows, macOS (universal) and
  Linux on every `v*` tag and attaches them to the GitHub Release.

The sticker photos themselves aren't in this repo; the app downloads whatever
is published.

## Development

Needs Node 22+ and Rust (stable).

```sh
npm install
npm run tauri dev
```

On Linux you'll also need the [Tauri system packages](https://tauri.app/start/prerequisites/#linux).

To release: bump `version` in `src-tauri/tauri.conf.json`, commit, and push a
matching tag (`v0.2.0`). The workflow refuses to build if they don't match.

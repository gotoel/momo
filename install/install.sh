#!/bin/sh
# Momo installer for macOS and Linux.
#
#   curl -fsSL momo.kingsland.dev/install.sh | sh
#
# Downloads the latest release, installs it for the current user (no sudo),
# and starts Momo. Running it again updates Momo in place.
#   macOS: ~/Applications/Momo.app
#   Linux: ~/.local/share/momo/Momo.AppImage, plus an app-menu entry
#
# Use a different sticker pack (anyone can publish one: a pack.json plus
# images, see the README):
#
#   curl -fsSL momo.kingsland.dev/install.sh | MOMO_PACK=https://stickers.example.com sh
#
# MOMO_PACK=default goes back to Momo's own stickers. Without MOMO_PACK the
# current choice is kept, so updating never changes it.
set -eu

REPO=gotoel/momo
BASE="https://github.com/$REPO/releases/latest/download"

say() { printf '%s\n' "$*"; }
fail() {
	printf 'momo: %s\n' "$*" >&2
	exit 1
}
need() { command -v "$1" >/dev/null 2>&1 || fail "this installer needs '$1'"; }

# Sticker pack choice, saved where the app reads it (its data folder).
set_pack() {
	conf_dir=$1
	pack=$(printf '%s' "${MOMO_PACK:-}" | tr -d '[:space:]')
	[ -n "$pack" ] || return 0
	if [ "$pack" = default ]; then
		rm -f "$conf_dir/config.json"
		say "Using Momo's own stickers."
		return 0
	fi
	case "$pack" in *://*) ;; *) pack="https://$pack" ;; esac
	pack=${pack%/}
	# https, or http to this machine for testing; no quotes or backslashes.
	printf '%s' "$pack" | grep -Eq '^(https://[^"\\]+|http://(localhost|127\.0\.0\.1)([:/][^"\\]*)?)$' ||
		fail "MOMO_PACK must be an https:// address (got '$pack')"
	mkdir -p "$conf_dir"
	printf '{ "packUrl": "%s" }\n' "$pack" >"$conf_dir/config.json"
	say "Using stickers from $pack"
}

need curl
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

case "$(uname -s)" in
Darwin)
	need tar
	set_pack "$HOME/Library/Application Support/dev.kingsland.momo"
	say "Downloading Momo for macOS..."
	curl -fSL --progress-bar "$BASE/momo-macos-universal.tar.gz" -o "$tmp/momo.tar.gz"
	tar -xzf "$tmp/momo.tar.gz" -C "$tmp"
	[ -d "$tmp/Momo.app" ] || fail "the download didn't contain Momo.app"

	dest="$HOME/Applications"
	mkdir -p "$dest"
	pkill -x momo 2>/dev/null || pkill -x Momo 2>/dev/null || true
	rm -rf "$dest/Momo.app"
	mv "$tmp/Momo.app" "$dest/"
	# Downloads made with curl aren't quarantined, but clear it in case.
	xattr -dr com.apple.quarantine "$dest/Momo.app" 2>/dev/null || true
	open "$dest/Momo.app"

	say ""
	say "Momo is installed in ~/Applications and on your screen."
	say "Drag her anywhere, scroll to resize, click to swap. Options are in the menu bar icon."
	;;

Linux)
	arch=$(uname -m)
	[ "$arch" = x86_64 ] || fail "only x86_64 Linux builds exist so far (this machine is $arch)"
	data="${XDG_DATA_HOME:-$HOME/.local/share}"
	dir="$data/momo"
	mkdir -p "$dir" "$data/applications"
	set_pack "$data/dev.kingsland.momo"

	say "Downloading Momo for Linux..."
	curl -fSL --progress-bar "$BASE/momo-linux-x86_64.AppImage" -o "$tmp/Momo.AppImage"
	chmod +x "$tmp/Momo.AppImage"
	pkill -f "$dir/Momo.AppImage" 2>/dev/null || true
	mv "$tmp/Momo.AppImage" "$dir/Momo.AppImage"
	curl -fsSL "https://raw.githubusercontent.com/$REPO/main/src-tauri/icons/128x128.png" -o "$dir/momo.png" || true

	# AppImages normally need FUSE 2. Without it, run them by extracting first.
	run="$dir/Momo.AppImage"
	if ! (ldconfig -p 2>/dev/null | grep -q 'libfuse.so.2'); then
		run="env APPIMAGE_EXTRACT_AND_RUN=1 $run"
		say "(libfuse2 isn't installed, so Momo starts in extract mode; installing libfuse2 makes it start faster)"
	fi

	cat >"$data/applications/momo.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Momo
Comment=Momo the cat, as a sticker on your desktop
Exec=$run
Icon=$dir/momo.png
Terminal=false
Categories=Game;
EOF

	nohup sh -c "$run" >/dev/null 2>&1 &

	say ""
	say "Momo is installed (look for her in your app menu) and on your screen."
	say "Drag her anywhere, scroll to resize, click to swap. Right-click for options."
	say "To uninstall: rm -rf \"$dir\" \"$data/applications/momo.desktop\""
	;;

*)
	fail "unsupported system: $(uname -s). On Windows run: irm momo.kingsland.dev/install.ps1 | iex"
	;;
esac

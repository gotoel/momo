#!/usr/bin/env bash
# One-time VPS setup so Sticker Studio (on the NAS) can publish the Momo sticker
# pack to https://stickers.kingsland.dev. Run as `deploy` on the VPS:
#
#   scp studio/deploy/vps-setup.sh <vps>:/tmp/ && ssh <vps> "bash /tmp/vps-setup.sh '<publish public key>'"
#
# What it does (each step is safe to repeat):
#   1. A `stickers` system user, no password, no shell.
#   2. SSH for that user is SFTP-only, jailed to /srv/stickers (uploads land in
#      /srv/stickers/public). Its only key is the studio's publish key.
#      If sshd has an AllowUsers line, `stickers` is appended to it (after a
#      backup of that file). sshd is reloaded only if
#      `sshd -t` passes, and reload keeps existing sessions.
#   3. A read-only nginx container (~/stickers) serving /srv/stickers/public on
#      the edge network as stickers-web:8080.
#   4. Tunnel routes + proxied DNS records for the sticker host and the
#      install host (momo.kingsland.dev, redirects to the scripts), via ROUTE_CMD
#      (a script taking `route <hostname> <service-url>`).
set -euo pipefail

PUB="${1:?usage: vps-setup.sh \"ssh-ed25519 AAAA... sticker-studio-publish\"}"
case "$PUB" in ssh-ed25519\ *) ;; *) echo "expected an ssh-ed25519 public key" >&2; exit 1 ;; esac
HOST="${STICKERS_HOST:-stickers.kingsland.dev}"
ROUTE_CMD="${ROUTE_CMD:-$HOME/ops/scripts/vps/cloudflare.sh}"
HERE="$HOME/stickers"

echo "==> 1. user"
id stickers >/dev/null 2>&1 ||
  sudo useradd --system --home-dir /srv/stickers --no-create-home --shell /usr/sbin/nologin stickers

echo "==> 2. jailed SFTP"
sudo install -d -o root -g root -m 755 /srv/stickers # chroot root: root-owned
sudo install -d -o stickers -g stickers -m 755 /srv/stickers/public /srv/stickers/public/images
sudo install -d -o stickers -g stickers -m 700 /srv/stickers/.ssh
echo "restrict $PUB" | sudo tee /srv/stickers/.ssh/authorized_keys >/dev/null
sudo chown stickers:stickers /srv/stickers/.ssh/authorized_keys
sudo chmod 600 /srv/stickers/.ssh/authorized_keys

# If logins are limited with AllowUsers, add `stickers` to that line.
conf=$(sudo grep -lE '^AllowUsers' /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null | head -1 || true)
if [ -n "$conf" ]; then
  sudo cp -n "$conf" "/etc/ssh/$(basename "$conf").bak-before-stickers"
  sudo grep -qE '^AllowUsers.*\bstickers\b' "$conf" || sudo sed -i 's/^AllowUsers .*/& stickers/' "$conf"
fi

sudo tee /etc/ssh/sshd_config.d/50-stickers.conf >/dev/null <<'EOF'
# Sticker Studio (on the NAS) publishes the Momo sticker pack here over SFTP.
# Upload-only: jailed to /srv/stickers, no shell, no forwarding.
Match User stickers
    ChrootDirectory /srv/stickers
    ForceCommand internal-sftp -d /public -u 022
    AllowTcpForwarding no
    AllowStreamLocalForwarding no
    PermitTTY no
    X11Forwarding no
EOF
sudo sshd -t
sudo systemctl reload ssh
sudo sshd -T | grep -i '^allowusers'

echo "==> 3. static site container"
mkdir -p "$HERE"
cat >"$HERE/compose.yml" <<'EOF'
# Serves the published Momo sticker pack at stickers.kingsland.dev.
# Read-only static files from /srv/stickers/public, reached only through the
# host's Cloudflare tunnel (edge network); no ports are published.
name: stickers

services:
  web:
    image: nginxinc/nginx-unprivileged:1.31.7-alpine
    restart: unless-stopped
    read_only: true
    cap_drop: [ALL]
    security_opt: ['no-new-privileges:true']
    mem_limit: 32m
    cpus: 0.25
    tmpfs: [/tmp]
    volumes:
      - /srv/stickers/public:/usr/share/nginx/html:ro
      - ./nginx.conf:/etc/nginx/conf.d/default.conf:ro
    logging:
      driver: json-file
      options: { max-size: '5m', max-file: '2' }
    healthcheck:
      test: ['CMD', 'wget', '-q', '--spider', 'http://127.0.0.1:8080/pack.json']
      interval: 60s
      timeout: 5s
      retries: 3
    networks:
      edge:
        aliases: [stickers-web]

networks:
  edge:
    external: true
EOF
cat >"$HERE/nginx.conf" <<'EOF'
# momo.kingsland.dev: the install one-liners. The scripts live in the public
# repo, so anyone can read exactly what they run; this just points at them.
server {
    listen 8080;
    server_name momo.kingsland.dev;
    server_tokens off;

    location = /install.ps1 { return 302 https://raw.githubusercontent.com/gotoel/momo/main/install/install.ps1; }
    location = /install.sh  { return 302 https://raw.githubusercontent.com/gotoel/momo/main/install/install.sh; }
    location / { return 302 https://github.com/gotoel/momo#readme; }
}

# stickers.kingsland.dev (and anything else routed here): the published pack.
server {
    listen 8080 default_server;
    server_name _;
    server_tokens off;
    root /usr/share/nginx/html;
    autoindex off;

    # Anyone may read the pack (the app fetches it; CORS lets web pages too).
    add_header Access-Control-Allow-Origin "*" always;

    # The list of stickers: short cache so a publish shows up within minutes.
    location = /pack.json {
        add_header Cache-Control "public, max-age=120" always;
        add_header Access-Control-Allow-Origin "*" always;
        default_type application/json;
    }

    # Images are named by their content, so they never change: cache forever.
    location /images/ {
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        add_header Access-Control-Allow-Origin "*" always;
        types { image/webp webp; }
    }

    # Nothing else is served (temp upload files start with a dot).
    location ~ /\. { return 404; }
    location / { return 404; }
}
EOF
(cd "$HERE" && docker compose up -d)

echo "==> 4. tunnel route + DNS"
"$ROUTE_CMD" route "$HOST" http://stickers-web:8080
"$ROUTE_CMD" route "${INSTALL_HOST:-momo.kingsland.dev}" http://stickers-web:8080

echo "Done. The studio publishes as stickers@<this host's Tailscale IP>."

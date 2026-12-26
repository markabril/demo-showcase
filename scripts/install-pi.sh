#!/usr/bin/env bash
# Runs Demo Showcase with pm2 behind nginx. Safe to run again after an update.
# Run as the user that owns your pm2 apps, not with sudo:
#   bash scripts/install-pi.sh showcase.example.com
set -eo pipefail

if [ "$(id -u)" -eq 0 ]; then
  echo "Run this as your normal user, without sudo. It asks for sudo when needed." >&2
  exit 1
fi

DOMAIN="${1:-}"
if ! [[ "$DOMAIN" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]]; then
  echo "Add the address visitors will use, for example: bash scripts/install-pi.sh showcase.example.com" >&2
  exit 1
fi

cd "$(dirname "$0")/.."

# Over ssh, node and pm2 installed with nvm or npm are often missing from PATH.
export PATH="$PATH:$HOME/.npm-global/bin:$HOME/.local/bin:/usr/local/bin:/usr/sbin"
if ! command -v pm2 >/dev/null && [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh"; fi
for tool in node pm2 nginx; do
  if ! command -v "$tool" >/dev/null; then
    echo "Could not find $tool. Is it installed for the user $(id -un)?" >&2
    exit 1
  fi
done
if [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  echo "Node 18 or newer is needed, but this machine has $(node -v)." >&2
  exit 1
fi

mkdir -p data
chmod 700 data
has_password() { [ -f data/config.json ] && grep -q "\"$1\": {" data/config.json; }
for role in admin visitor; do
  until has_password "$role"; do node scripts/set-password.mjs "$role" || [ $? -ne 130 ] || exit 130; done
done

pm2 startOrRestart ecosystem.config.cjs --update-env
# Only this app answers /api/showcase this way, so another program on the port is noticed.
if ! node -e '
  (async () => {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const res = await fetch("http://127.0.0.1:3343/api/showcase");
        if (res.status === 401 && (await res.json()).error) process.exit(0);
      } catch {}
    }
    process.exit(1);
  })()'; then
  echo "The app did not answer on port 3343. See why with: pm2 logs demo-showcase --lines 30" >&2
  exit 1
fi
pm2 save

# An existing site file is left alone, so your own changes to it survive updates.
if [ -d /etc/nginx/sites-available ]; then
  SITE=/etc/nginx/sites-available/demo-showcase
  LINK=/etc/nginx/sites-enabled/demo-showcase
else
  SITE=/etc/nginx/conf.d/demo-showcase.conf
  LINK=
fi
if [ -e "$SITE" ]; then
  echo "Keeping your existing $SITE"
else
  if sudo grep -rqsE "^[^#]*server_name[^;]*[[:space:]]${DOMAIN//./\\.}[[:space:];]" /etc/nginx/sites-enabled /etc/nginx/conf.d /etc/nginx/nginx.conf; then
    echo "nginx already has a site for $DOMAIN. Remove it or choose another address." >&2
    exit 1
  fi
  sed "s/__DOMAIN__/$DOMAIN/" deploy/nginx.conf | sudo tee "$SITE" >/dev/null
  if [ -n "$LINK" ]; then sudo ln -sfn "$SITE" "$LINK"; fi
  if ! sudo nginx -t; then
    sudo rm -f "$SITE" ${LINK:+"$LINK"}
    echo "nginx did not accept the new site, so it was removed. Your other sites are unchanged." >&2
    exit 1
  fi
  sudo systemctl reload nginx
fi

if ! systemctl is-enabled --quiet "pm2-$(id -un)" 2>/dev/null; then
  echo
  echo "pm2 may not start after a reboot. If you have not set that up, run: pm2 startup"
fi
echo
echo "Demo Showcase is running behind nginx."
echo "  Showcase: https://$DOMAIN"
echo "  Admin:    https://$DOMAIN/admin"
echo "These open once $DOMAIN points here in Cloudflare."

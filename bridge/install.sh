#!/bin/bash
# Shagbark Govee bridge install for the EliteDesk. Idempotent. Run: sudo bash install.sh
# Adds only new files; changes nothing that exists. Undo: sudo bash install.sh --remove
set -euo pipefail
cd "$(dirname "$0")"
if [ "${1:-}" = "--remove" ]; then
  systemctl disable --now shagbark-govee 2>/dev/null || true
  rm -rf /opt/shagbark-govee /var/lib/shagbark-govee /etc/systemd/system/shagbark-govee.service \
         /usr/local/sbin/govee-login /usr/local/sbin/govee-check /etc/shagbark/govee-login.json /etc/shagbark/govee-bridge.token
  systemctl daemon-reload; userdel goveebr 2>/dev/null || true; echo removed; exit 0
fi
apt-get install -y -q python3-paho-mqtt openssl >/dev/null
id goveebr >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin goveebr
install -d -m 755 /opt/shagbark-govee
install -m 644 goveeapp.py govee-bridge.py /opt/shagbark-govee/
install -m 750 govee-login govee-check /usr/local/sbin/
install -d -m 755 /etc/shagbark
if [ ! -s /etc/shagbark/govee-bridge.token ]; then
  (umask 027; openssl rand -hex 32 > /etc/shagbark/govee-bridge.token)
fi
chown root:goveebr /etc/shagbark/govee-bridge.token; chmod 640 /etc/shagbark/govee-bridge.token
install -d -m 700 -o goveebr -g goveebr /var/lib/shagbark-govee
install -m 644 shagbark-govee.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable shagbark-govee >/dev/null 2>&1
[ -s /var/lib/shagbark-govee/account.json ] && systemctl restart shagbark-govee || true
echo "installed. Next: sudo govee-login"

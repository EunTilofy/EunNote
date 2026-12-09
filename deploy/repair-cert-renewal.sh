#!/usr/bin/env bash
# Repair an existing HTTPS deployment and renew its certificate immediately.
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run this repair with sudo; certificate files and system services require root.' >&2; exit 1; }
SERVER_ADDRESS=${1:-123.59.6.243}
python3 - "$SERVER_ADDRESS" <<'PY'
import ipaddress, sys
ipaddress.ip_address(sys.argv[1])
PY
DEPLOY_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
[[ -x /opt/eunnote-certbot/bin/certbot ]] || { echo 'Existing /opt/eunnote-certbot installation is required.' >&2; exit 1; }
[[ -f "/etc/letsencrypt/renewal/$SERVER_ADDRESS.conf" ]] || { echo 'No existing certificate renewal configuration for this IP.' >&2; exit 1; }
/usr/sbin/nginx -t

BACKUP_DIR=$(mktemp -d /etc/eunnote-cert-renew-backup.XXXXXXXX)
for unit in eunnote-cert-renew.service eunnote-cert-renew.timer; do
    if [[ -f "/etc/systemd/system/$unit" ]]; then
        cp -a "/etc/systemd/system/$unit" "$BACKUP_DIR/$unit"
    fi
done
if [[ -f /usr/local/lib/eunnote/check-certificate.py ]]; then
    cp -a /usr/local/lib/eunnote/check-certificate.py "$BACKUP_DIR/"
fi
install -d -m 0755 /usr/local/lib/eunnote
install -m 0755 "$DEPLOY_ROOT/check-certificate.py" /usr/local/lib/eunnote/check-certificate.py
install -m 0755 "$DEPLOY_ROOT/reload-nginx.sh" /usr/local/lib/eunnote/reload-nginx
sed "s/SERVER_ADDRESS/$SERVER_ADDRESS/g" "$DEPLOY_ROOT/systemd/eunnote-cert-renew.service" > "$BACKUP_DIR/new.service"
install -m 0644 "$BACKUP_DIR/new.service" /etc/systemd/system/eunnote-cert-renew.service
install -m 0644 "$DEPLOY_ROOT/systemd/eunnote-cert-renew.timer" /etc/systemd/system/eunnote-cert-renew.timer
systemctl daemon-reload
systemctl reset-failed eunnote-cert-renew.service
systemctl enable eunnote-cert-renew.timer
systemctl restart eunnote-cert-renew.timer
echo "Previous renewal units saved in $BACKUP_DIR"
if ! systemctl restart eunnote-cert-renew.service; then
    journalctl -u eunnote-cert-renew.service -n 50 --no-pager
    echo 'Renewal failed; the installed service will retry automatically. See the error above.' >&2
    exit 1
fi
systemctl show eunnote-cert-renew.service -p Result -p ExecMainExitTimestamp
systemctl list-timers eunnote-cert-renew.timer --no-pager
echo 'HTTPS certificate verified. GPU reporters can reconnect on their next scheduled attempt.'

#!/usr/bin/env bash
# Cài / nâng cấp OpenDuet Dots thành dịch vụ systemd. Chạy lại để nâng cấp, dữ liệu và cấu hình được giữ.
#   sudo OPENDUET_PIN=<chỉ chữ số> ./deploy/install-systemd.sh
set -euo pipefail

APP=/opt/openduet-dots
HOME_DIR=/var/lib/openduet
ENV_FILE=/etc/openduet-dots.env
UNIT=/etc/systemd/system/openduet-dots.service
SRC="$(cd "$(dirname "$0")/.." && pwd)"
die() { echo "[LOI] $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "Can chay bang sudo."
[ "$SRC" != "$APP" ] || die "Hay chay tu thu muc vua giai nen, khong phai $APP."
for c in git bwrap systemctl runuser; do command -v "$c" >/dev/null || die "Thieu '$c'. Debian/Ubuntu: apt install git bubblewrap"; done
NODE="$(command -v node)" || die "Chua cai Node.js 18+."
NODE="$(readlink -f "$NODE")"
"$NODE" -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' || die "Node.js phai tu 18 tro len."
if [ ! -f "$ENV_FILE" ]; then
  [[ "${OPENDUET_PIN:-}" =~ ^[0-9]+$ ]] || die "Dat PIN (chi chu so): sudo OPENDUET_PIN=... $0"
fi

id openduet >/dev/null 2>&1 || useradd --system --create-home --home-dir "$HOME_DIR" --shell /usr/sbin/nologin openduet
runuser -u openduet -- "$NODE" --version >/dev/null || die "User openduet khong chay duoc $NODE (node nam trong thu muc home?). Hay cai Node toan he thong."
runuser -u openduet -- bwrap --unshare-pid --dev-bind / / --proc /proc true \
  || die "User thuong khong chay duoc bubblewrap. Ubuntu 24.04+: can AppArmor profile cho phep bwrap tao user namespace."

systemctl stop openduet-dots 2>/dev/null || true
mkdir -p "$APP"
# Ma nguon thuoc root de agent khong sua duoc; chi data/ la ghi duoc.
find "$APP" -mindepth 1 -maxdepth 1 ! -name data ! -name node_modules -exec rm -rf {} +
tar -C "$SRC" --exclude=./data --exclude=./node_modules --exclude=./.git -cf - . | tar -C "$APP" --no-same-owner -xf -
chown -R root:root "$APP"
chmod -R u=rwX,go=rX "$APP"
mkdir -p "$APP/data"
chown -R openduet:openduet "$APP/data"
chmod 700 "$APP/data"

if [ ! -f "$ENV_FILE" ]; then
  (umask 077; cat > "$ENV_FILE" <<ENV
HOST=127.0.0.1
PORT=3456
OPENDUET_PIN=$OPENDUET_PIN
OPENDUET_SANDBOX=required
# Cau hinh VPS da chot (v4.8, chu he thong chap nhan):
OPENDUET_EDIT_MAX_FILE_BYTES=4194304
OPENDUET_STEP_TIMEOUT_SEC=3600
OPENDUET_SEARCH_MAX_FILE_BYTES=8388608
# PROPOSED - bo dau # khi ban da chot gia tri:
#OPENDUET_LOGIN_MAX_FAILS=5
#OPENDUET_LOGIN_LOCK_SEC=900
# Chua dat: do RAM moi worker truoc (xem README, muc "Cau hinh VPS khuyen nghi").
#OPENDUET_MAX_CONCURRENT=
ENV
  )
fi
# File cau hinh co san tu ban cu: khong tu sua, chi nhac cac gia tri da chot con thieu.
for kv in OPENDUET_EDIT_MAX_FILE_BYTES=4194304 OPENDUET_STEP_TIMEOUT_SEC=3600 OPENDUET_SEARCH_MAX_FILE_BYTES=8388608; do
  grep -qxF "$kv" "$ENV_FILE" || echo "[!] $ENV_FILE thieu hoac sai ${kv%%=*}. Gia tri VPS da chot: $kv"
done

cat > "$UNIT" <<UNITFILE
[Unit]
Description=OpenDuet Dots
After=network-online.target
Wants=network-online.target

[Service]
User=openduet
WorkingDirectory=$APP
Environment=HOME=$HOME_DIR NODE_ENV=production PATH=$(dirname "$NODE"):$HOME_DIR/.local/bin:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=$ENV_FILE
ExecStart=$NODE $APP/server.js
Restart=on-failure
RestartSec=5
KillMode=mixed
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
UNITFILE

systemctl daemon-reload
systemctl enable openduet-dots
systemctl restart openduet-dots
systemctl --no-pager --lines=5 status openduet-dots
echo
echo "Repo dat trong $HOME_DIR, vd: sudo -u openduet -H git clone <url> $HOME_DIR/ten-repo"
echo "Mo tu dien thoai: tailscale serve --bg 3456"

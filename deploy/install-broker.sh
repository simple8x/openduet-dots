#!/bin/sh
# v5.5: dựng effect broker (UID riêng, không root) cho OpenDuet. TRẠNG THÁI: PROPOSED, CHƯA CHẠY TRÊN VPS NÀO.
# Admin chạy bằng root, một lần, sau khi chủ hệ thống duyệt. Script KHÔNG tự sudo, KHÔNG deploy, KHÔNG khởi động dịch vụ,
# KHÔNG xoá/ghi đè gì đã có (đã tồn tại thì giữ nguyên và báo). Cần chạy deploy/setup-layout.sh trước (tài khoản openduet).
#   Tài khoản  : openduet-broker (system, không shell, không home thật ngoài /var/lib/openduet-broker/home)
#   /etc/openduet-broker/config.json   root 0644  (broker chỉ đọc; agent/controller không sửa được)
#   /etc/openduet-broker/permit.key    openduet-broker:openduet 0640 (controller đọc để ký; agent không thấy)
#   /var/lib/openduet-broker/state     openduet-broker 0700 (sổ hiệu ứng)
#   /var/lib/openduet-broker/home      openduet-broker 0700 (HOME thật của broker; credential GitHub nếu có, chỉ ở đây)
#   /var/lib/openduet-broker/run       openduet-broker:openduet 2750 (socket; nhóm controller kết nối được)
#   /srv/openduet-broker/targets/<repo> openduet-broker:openduet 0750, không ai khác ghi (đích merge)
# Dùng: install-broker.sh [<tên repo> ...]  — mỗi tên tạo đích từ /srv/openduet/runtime/repos/<tên> (bản clone của dịch vụ).
set -eu
[ "$(id -u)" = 0 ] || { echo "Cần chạy bằng root (admin)." >&2; exit 1; }
id openduet >/dev/null 2>&1 || { echo "Chưa có tài khoản openduet: chạy deploy/setup-layout.sh trước." >&2; exit 1; }
NODE=${OPENDUET_NODE:-/usr/bin/node}; GIT=/usr/bin/git; SETPRIV=/usr/bin/setpriv  # node ở nơi khác: OPENDUET_NODE=... và sửa ExecStart của unit
for b in "$NODE" "$GIT" "$SETPRIV" /usr/bin/flock /bin/sh; do [ -x "$b" ] || { echo "Thiếu $b (đường dẫn tuyệt đối, root sở hữu)." >&2; exit 1; }; done
if ! getent group openduet-broker >/dev/null; then groupadd --system openduet-broker; fi
if ! id openduet-broker >/dev/null 2>&1; then useradd --system --gid openduet-broker --home-dir /var/lib/openduet-broker/home --no-create-home --shell /usr/sbin/nologin openduet-broker; fi
CU=$(id -u openduet); BU=$(id -u openduet-broker)
[ "$CU" != "$BU" ] && [ "$BU" != 0 ] || { echo "UID broker phải khác controller và khác root." >&2; exit 1; }
mk() { if [ -e "$1" ]; then echo "giữ nguyên: $1"; return; fi; install -d -o "$2" -g "$3" -m "$4" "$1"; echo "tạo: $1"; }
mk /etc/openduet-broker root root 0755
mk /var/lib/openduet-broker root root 0755
mk /var/lib/openduet-broker/state openduet-broker openduet-broker 0700
mk /var/lib/openduet-broker/home openduet-broker openduet-broker 0700
mk /var/lib/openduet-broker/run openduet-broker openduet 2750
mk /srv/openduet-broker root root 0755
mk /srv/openduet-broker/targets root root 0755
if [ ! -e /etc/openduet-broker/permit.key ]; then
  ( umask 077; head -c 32 /dev/urandom > /etc/openduet-broker/permit.key ); chown openduet-broker:openduet /etc/openduet-broker/permit.key; chmod 0640 /etc/openduet-broker/permit.key; echo "tạo: permit.key"
else echo "giữ nguyên: /etc/openduet-broker/permit.key"; fi
TARGETS=""
for R in "$@"; do
  case "$R" in */*|.*|"") echo "Tên repo không hợp lệ: $R" >&2; exit 1;; esac
  SRC=/srv/openduet/runtime/repos/$R; DST=/srv/openduet-broker/targets/$R
  [ -d "$SRC/.git" ] || { echo "Không có bản clone của dịch vụ: $SRC" >&2; exit 1; }
  if [ -e "$DST" ]; then echo "giữ nguyên: $DST"; else
    CFG=$(mktemp); printf '[safe]\n\tdirectory = %s\n\tdirectory = %s/.git\n' "$SRC" "$SRC" > "$CFG"
    GIT_CONFIG_GLOBAL="$CFG" GIT_CONFIG_NOSYSTEM=1 "$GIT" clone -q --no-hardlinks "$SRC" "$DST"; rm -f "$CFG"
    GIT_CONFIG_GLOBAL=/dev/null "$GIT" -C "$DST" remote remove origin
    chown -R openduet-broker:openduet "$DST"; chmod -R g-w,o-rwx,g+rX "$DST"; chmod 0750 "$DST"; echo "tạo đích: $DST"
  fi
  TARGETS="$TARGETS${TARGETS:+,}{\"kind\":\"local\",\"path\":\"$DST\"}"
done
if [ ! -e /etc/openduet-broker/config.json ]; then
  # Chỉ https GitHub cho push/PR được phép ở production (v5.5): admin thêm {"kind":"https","url":"https://github.com/<chủ>/<repo>.git"}.
  # agentUids: UID mà agent chạy (OPENDUET_SANDBOX_UID khi server hạ quyền; hồ sơ strict: chính UID dịch vụ, tách bằng sandbox).
  cat > /etc/openduet-broker/config.json <<JSON
{"mode":"production","controllerUid":$CU,"agentUids":[$CU],"stateDir":"/var/lib/openduet-broker/state","home":"/var/lib/openduet-broker/home","socketPath":"/var/lib/openduet-broker/run/broker.sock","keyFile":"/etc/openduet-broker/permit.key","bin":{"git":"$GIT","setpriv":"$SETPRIV"},"targets":[$TARGETS]}
JSON
  chown root:root /etc/openduet-broker/config.json; chmod 0644 /etc/openduet-broker/config.json; echo "tạo: config.json (kiểm lại trước khi bật dịch vụ)"
else echo "giữ nguyên: /etc/openduet-broker/config.json (thêm đích mới bằng tay)"; fi
cat <<MSG
Xong phần dựng. Việc còn lại của admin (script không làm):
  1. Kiểm /etc/openduet-broker/config.json; thêm đích https nếu cần push/PR; gh (nếu dùng) phải root sở hữu, đường dẫn tuyệt đối.
  2. Thêm vào /etc/openduet/openduet.env:
       OPENDUET_BROKER_SOCKET=/var/lib/openduet-broker/run/broker.sock
       OPENDUET_BROKER_KEY_FILE=/etc/openduet-broker/permit.key
       OPENDUET_BROKER_TARGETS={"/srv/openduet/runtime/repos/<repo>":"/srv/openduet-broker/targets/<repo>"}
       OPENDUET_PERMIT_TTL_MS=<UNKNOWN: chủ hệ thống quyết định, không có mặc định>
  3. Cài deploy/openduet-broker.service, systemctl daemon-reload, bật broker TRƯỚC openduet.service (thủ công, sau khi duyệt).
MSG

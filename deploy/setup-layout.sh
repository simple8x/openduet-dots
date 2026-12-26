#!/bin/sh
# Dựng bố cục thư mục đã được duyệt cho OpenDuet (v5.3.1). TRẠNG THÁI: PROPOSED, CHƯA CHẠY TRÊN VPS NÀO.
# Chạy bằng root, một lần, sau khi chủ hệ thống duyệt. Không xoá, không ghi đè gì đã có: thư mục/tài khoản đã tồn tại thì giữ.
#   /srv/openduet/repositories/<repo>   repo gốc, CHỈ ĐỌC với dịch vụ (root sở hữu, nhóm openduet đọc được)
#   /srv/openduet/runtime/repos/<repo>      bản clone của dịch vụ (engine tạo worktree/merge ở đây)
#   /srv/openduet/runtime/workspaces/<id>   workspace ghi được riêng cho từng run
#   /var/lib/openduet/state, journal    trạng thái, journal (sandbox: Deny)
#   /var/log/openduet                   log (sandbox: Deny)
#   /etc/openduet                       cấu hình (sandbox: Deny)
set -eu
[ "$(id -u)" = 0 ] || { echo "Cần chạy bằng root." >&2; exit 1; }
if ! getent group openduet >/dev/null; then groupadd --system openduet; fi
if ! id openduet >/dev/null 2>&1; then useradd --system --gid openduet --home-dir /var/lib/openduet --no-create-home --shell /usr/sbin/nologin openduet; fi
mk() { # mk <đường dẫn> <chủ> <nhóm> <quyền>; không đổi thư mục đã có
  if [ -e "$1" ]; then echo "giữ nguyên: $1"; return; fi
  install -d -o "$2" -g "$3" -m "$4" "$1"; echo "tạo: $1"
}
mk /srv/openduet root root 0755
mk /srv/openduet/repositories root openduet 0750
mk /srv/openduet/runtime root openduet 0750
mk /var/lib/openduet root openduet 0750
mk /srv/openduet/runtime/repos openduet openduet 0700
mk /srv/openduet/runtime/workspaces openduet openduet 0700
mk /var/lib/openduet/state openduet openduet 0700
mk /var/lib/openduet/journal openduet openduet 0700
mk /var/lib/openduet/tmp openduet openduet 0700
mk /var/log/openduet openduet openduet 0750
mk /etc/openduet root openduet 0750
if [ ! -e /etc/openduet/openduet.env ]; then install -o root -g openduet -m 0640 "$(dirname "$0")/openduet.env.example" /etc/openduet/openduet.env; echo "tạo: /etc/openduet/openduet.env (điền các giá trị UNKNOWN)"; fi
# Read-only probe fixtures; never overwrite existing paths. Install app first.
[ -d /opt/openduet ] || { echo "Cài mã OpenDuet tại /opt/openduet trước, rồi chạy lại bước này để tạo tệp tự kiểm." >&2; exit 1; }
sentinel() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then
    ( umask 022; set -C; printf 'openduet-strict-probe-v1\n' > "$1" )
    chown root:root "$1"; chmod 0444 "$1"
  fi
}
sentinel /opt/.openduet-strict-probe-host
sentinel /opt/openduet/.openduet-strict-probe-app
sentinel /var/lib/openduet/.openduet-strict-probe-home
echo "Xong. Chưa bật dịch vụ: chủ hệ thống kiểm deploy/openduet.service rồi tự chạy systemctl."

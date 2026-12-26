#!/bin/sh
# Tạo bản clone của dịch vụ từ một repo đã duyệt (v5.3.2, B3). TRẠNG THÁI: PROPOSED, CHƯA CHẠY TRÊN VPS.
# Dùng: sudo deploy/clone-approved-repo.sh <tên-repo>
#   nguồn: /srv/openduet/repositories/<tên-repo>   (root sở hữu, chỉ đọc với dịch vụ)
#   đích : /srv/openduet/runtime/repos/<tên-repo>      (openduet sở hữu)
# Không ghi đè: đích đã có thì dừng. Không sửa cấu hình git toàn cục của ai: ngoại lệ safe.directory chỉ nằm trong một
# file tạm dùng cho riêng lệnh clone này (git chỉ nhận safe.directory từ cấu hình toàn cục/hệ thống).
set -eu
[ "$(id -u)" = 0 ] || { echo "Cần chạy bằng root." >&2; exit 1; }
name=${1:?tên repo}
case "$name" in *[!A-Za-z0-9._-]*|.*) echo "Tên repo không hợp lệ." >&2; exit 1;; esac
src=/srv/openduet/repositories/$name; dst=/srv/openduet/runtime/repos/$name
[ -d "$src/.git" ] || { echo "Không thấy repo $src (cần thư mục .git)." >&2; exit 1; }
[ ! -e "$dst" ] || { echo "Đã có $dst: giữ nguyên." >&2; exit 1; }
cfg=$(mktemp); trap 'rm -f "$cfg"' EXIT
printf '[safe]\n\tdirectory = %s\n' "$src/.git" > "$cfg"; chmod 0644 "$cfg"
setpriv --reuid openduet --regid openduet --init-groups env HOME=/var/lib/openduet GIT_CONFIG_GLOBAL="$cfg" git clone --no-hardlinks -q "$src" "$dst"
# Danh tính commit cho merge của engine (PROPOSED: chủ hệ thống đổi nếu cần).
setpriv --reuid openduet --regid openduet --init-groups git -C "$dst" config user.name openduet
setpriv --reuid openduet --regid openduet --init-groups git -C "$dst" config user.email openduet@localhost
echo "Đã tạo $dst. Đăng ký repo trong OpenDuet với thư mục này (không dùng $src)."

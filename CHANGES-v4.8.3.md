# OpenDuet Dots v4.8.3 (3.5.11)

Nền: `release/v4.8.2` (`d5e3c13`). Xử lý review độc lập v4.8.2. Chưa deploy.

| Finding | Kết quả | Thay đổi |
|---|---|---|
| F6 `write_file` mất dữ liệu khi hết đĩa (BLOCKER) | Tái hiện được, đã sửa | `replaceContent()`: sao lưu có fsync ở gốc repo, ghi phần dài thêm, ghi đè phần cũ, cắt đuôi, fsync, rồi mới bỏ bản sao lưu |
| F5 `edit_file` khi phục hồi cũng lỗi | Tái hiện được, đã sửa | Dùng chung `replaceContent()`. Phục hồi không được thì giữ bản sao lưu và báo tên |
| F4 `delete_file` ABA | Tái hiện được trên v4.8.2 (file ngoài repo bị xoá), đã đóng | Ghim file bằng fd `O_PATH`, hỏi kernel đường dẫn của chính file đó |

## Vì sao không dùng "ghi file tạm rồi rename đè"

Rename làm theo tên. Nếu thư mục cha bị chuyển ra ngoài repo ngay trước rename, nó đè mất file ngoài repo: mở lại O5. Ghi qua fd luôn vào đúng file đã kiểm tra, và giữ inode, quyền, hardlink, symlink.

## Test

- Lỗi ghi một lần; lỗi mãi kể cả lúc phục hồi; ENOSPC thật trên tmpfs 256 KB (cần bubblewrap).
- `delete_file`: 1024 lịch xen kẽ thư mục cha ra/vào ở từng lời gọi fs; file ngoài repo luôn còn đúng một bản.
- Test ABA của v4.8.2 đổi cách móc (lần nhìn đầu nay là `open(O_PATH)`); yêu cầu giữ nguyên. Test ghi lỗi một lần của v4.8.2 được thay bằng nhóm test ghi lỗi mới.

## Đổi hành vi

- Ghi đè file có nội dung cần chỗ trống bằng kích thước file cũ. Không đủ thì từ chối, file không đổi (kể cả khi nội dung mới ngắn hơn).
- Ghi đè cần cả quyền đọc file.

## Residual

- Không nguyên tử với người đọc đồng thời: tiến trình khác đọc đúng lúc ghi có thể thấy nội dung lẫn cũ/mới.
- Mất điện hoặc bị kill giữa chừng: file có thể dở dang, bản cũ nằm ở `.openduet-bak-*` tại gốc repo, phải khôi phục tay.
- Hardlink: file ngoài repo có hardlink trong repo vẫn được coi là file của repo (như v4.8).
- Ngoài Linux: `delete_file` vẫn như v4.6.

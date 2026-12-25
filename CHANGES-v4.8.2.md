# OpenDuet Dots v4.8.2 (3.5.10)

Nền: `5f1fe28` + v4.8.1. Chưa commit, chưa push, chưa deploy.

## Lỗi đã sửa (mỗi lỗi có test FAIL trên v4.8.1, PASS sau sửa)

| # | Mức | Lỗi trên v4.8.1 | Sửa |
|---|---|---|---|
| 1 | Cao | Symlink trong repo vượt `.gitignore`: `notes.txt -> creds.json` đọc/ghi được file bị ignore, nội dung đi tới provider | `resolve()` và `openChecked()` xét cả đường dẫn thật; git không trả lời được thì từ chối; submodule được hỏi riêng |
| 2 | Cao | `edit_file` trên file không phải UTF-8 làm hỏng mọi byte lạ trong file | Từ chối, không đổi byte nào |
| 3 | Cao | Regex lọc bí mật chạy bậc hai: chuỗi 200.000 ký tự khoá server 9–18 giây | Regex tuyến tính (≤ 12 ms trên các mẫu đã đo) |
| 4 | Vừa | `delete_file` xoá được file ngoài repo khi thư mục cha ra/vào/ra (ABA) | Kiểm tra thư mục cha trước lần nhìn đầu và sau khi chuyển; so thêm kiểu, mtime |
| 5 | Vừa | Entry bị thay bằng thư mục thì thư mục kẹt ở tên tạm; lỗi không nói file kẹt ở đâu | Trả thư mục về; không trả được thì báo tên tạm |
| 6 | Vừa | `edit_file` gặp hết đĩa thì mất nội dung | Ghi đè trước, cắt sau, lỗi thì trả nội dung cũ |
| 7 | Vừa | `OPENDUET_SANDBOX=require` (gõ sai) chạy như `auto`; `LOGIN_MAX_FAILS`/`LOGIN_LOCK_SEC` sai thì tắt chống dò PIN; `STEP_TIMEOUT_SEC` > 2147483 dừng mọi bước sau 1 ms | Không khởi động, báo tên biến. `LOGIN_*` bằng 0 hoặc trống vẫn là tắt; đặt một trong hai thì cảnh báo |
| 8 | Thấp | Dừng run đang chờ suất để lại stopper, shutdown chờ đủ 3 giây | Gỡ stopper |

Tối ưu: không lọc và đóng gói `run`/`step_output` khi không có trình duyệt nào kết nối.

## Đổi hành vi cần biết khi nâng cấp

- Server không khởi động nếu các biến ở mục 7 sai. Kiểm tra `/etc/openduet-dots.env` trước.
- Agent API không đọc/ghi được file bị ignore qua symlink nữa.

## Test

- Gate 1 (Chromium thật + bubblewrap thật, máy test, chạy bằng root): xem `v4.8.2_gate1_node*.log`. Dùng Playwright 1.61.1 đã pin.
- Lần chạy Node 18 đầu có 1 FAIL ở test trình duyệt vì `NODE_PATH` của máy test trỏ tới Playwright global khác bản pin; v4.8.1 cũng FAIL y hệt. Trỏ về bản pin thì hết.
- Race O5: 3 kịch bản × 3 × 3000 lượt, đọc lộ 0; parent/intermediate sửa/xoá ngoài 0. Entry vẫn chưa đo độc lập việc sửa/xoá.

## Residual

- ABA của mục 4 thu hẹp, không loại hết: vẫn hở nếu tiến trình khác đổi thư mục đúng vào nhiều khe liên tiếp.
- `write_file` gặp hết đĩa vẫn có thể mất nội dung cũ (không đọc file cũ trước khi ghi).
- Các residual khác của v4.8/v4.8.1 giữ nguyên. GitHub CI chưa chạy.

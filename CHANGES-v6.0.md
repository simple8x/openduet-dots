# v6.0 (WIP, chưa phát hành) — thiết kế lại theo triết lý Dots / Claude Duet / Skydive

- Một luồng chat, Dot tự chọn cách làm. Tab mới: Việc, Máy tính, Hoạt động.
- `gate.js`: cổng hành động ngoài model. `dot.js`: điều phối, tự xem định kỳ, vòng điều khiển trình duyệt.
- Đổi hành vi: trang mở bằng trình duyệt của Dot không còn gọi được mạng nội bộ, trừ host bạn tự mở hoặc duyệt. Không tải file xuống.
- API cũ: gửi tin không kèm `mode` vẫn chạy pipeline như trước.

Thiết kế, nguồn và giới hạn: `docs/ORCHESTRATION.md`.

# OpenDuet v5.4: goal orchestration (Dots/Duet cho điều phối AI thực tế)

Nền: `dot/fix-openduet-v532-audit` @ 2ef0883. Nhánh riêng `fix/v5.4-goal-orchestration`. **HOLD**: không PR, merge, release, deploy.
Không clone UI, không viết lại engine, không thêm email/Slack/voice. Số vận hành chưa có quyết định của chủ hệ thống: không đặt.

## 1. Hiểu ý định + TaskSpec (`core/taskspec.js`, `core/coordinator.js`)
- Ý định tất định (không gọi model): đọc / sửa nhanh / sửa có kế hoạch / nghiên cứu / theo dõi / mục tiêu nhiều việc. Cú pháp rõ: `?`, `/ask`, `/fix`, `/work`, `/research`, `/watch`, `/goal`.
- **Ý định mơ hồ không bao giờ mặc định sửa code**: thành câu hỏi (đọc / sửa / nghiên cứu), không agent nào chạy trước khi bạn chọn. (Trước đây "làm X" = sửa code.)
- TaskSpec: mục tiêu, phạm vi (đường dẫn), ràng buộc, tiêu chí nghiệm thu, artifact. Không mang quyền; Gate quyết quyền.

## 2. Điều phối bền (`core/goals.js`)
- Mục tiêu → việc con (mỗi dòng liệt kê), phụ thuộc `(sau N)`, trạng thái `queued`; attempt ghi theo từng lần chạy; ngân sách chỉ khi bạn ghi ("ngân sách N lần").
- Kết cục tách khỏi trạng thái: `done | failed | cancelled | blocked | unknown`. Phụ thuộc chỉ thoả khi việc kia `done`; việc cha không bao giờ `done` khi còn kết cục khác.
- Việc chờ duyệt không chặn việc độc lập. Khởi động lại: chỉ đánh giá lại việc `queued`; việc đang chạy bị dừng (không chạy lại), việc không rõ kết quả không được coi là xong.

## 3. Hợp đồng bằng chứng (`orchestrator.js`, `core/tasks.js`, `core/worker.js`)
- Test ghi `{lệnh, exit, tree, commit gốc}`; reviewer chạy ngữ cảnh riêng (không thấy hội thoại/ghi chú của writer), bắt buộc dòng `VERDICT: ACCEPT|REJECT|UNKNOWN`; thiếu/mâu thuẫn = UNKNOWN; tree đổi trong lúc review = UNKNOWN.
- REJECT hoặc bằng chứng lệch tree/commit gốc: không có Merge/PR, chọn ép hay tự merge đều bị từ chối (`review_rejected`, `stale_evidence`).
- Tự merge chỉ khi: test thật thoát 0 trên đúng tree được review + ACCEPT + không mô phỏng. Bằng chứng cũ (trước v5.4) không bao giờ đủ để tự merge.
- Không tự chuyển agent hay mô phỏng khi agent bạn chọn không có (trước đây âm thầm chuyển sang agent khác hoặc `mock`).
- `snapshotTree` dựng index từ HEAD (không chép index thật), vì vân tay tree là nền của bằng chứng.

## 4. Adapter + định tuyến (`core/adapters.js`, `core/broker.js`)
- Hợp đồng backend `{kind cli|api|mock, capabilities plan/write/review/read, network}`; vai trỏ tới backend thiếu → việc bị chặn rõ. `GET /api/backends`. UI cấu hình backend thật cho planner/coder/reviewer (CLI đã cài, agent API, mock khi chọn rõ).
- Broker GitHub chỉ đọc chạy trong tiến trình server (có mạng), tách khỏi sandbox chạy code (không mạng): chỉ `gh api -X GET` với đường dẫn tự dựng, slug/sha/job được kiểm, log được lọc bí mật. Ghi ra ngoài vẫn chỉ qua Gate.

## 5. Trách nhiệm chủ động (`core/watch.js`, `core/memory.js`)
- Theo dõi CI theo SHA: tín hiệu `repo|sha|check` (dedup), SHA mới đóng tín hiệu cũ, xanh lại thì đóng. Chu kỳ quét chỉ khi bạn đặt `OPENDUET_CI_WATCH_SEC` (không mặc định); `POST /api/watch/poll`.
- Chỉ khi bạn bật `ciAutofix` cho repo: mở một việc sửa (origin `ci`) trong nhánh riêng, chạy test; log CI là dữ liệu trích dẫn; merge/PR luôn chờ bạn (luật cứng ở Gate).
- Trí nhớ theo project: ghi chú decision/blocker/evidence/resolved có nguồn, thời điểm, link. Gate không đọc ghi chú (không thành quyền).

## Đổi đầu vào test cũ (không đổi assertion trừ hai chỗ ghi dưới)
- Tin nhắn "Việc X" trong test cũ giờ là ý định mơ hồ → đổi đầu vào thành `/work Việc X` (18 chỗ).
- `v5-core`: bằng chứng cũ `{tested, reviewOk}` trước đây đủ để tự merge, nay **không** (bất biến mới); thêm bảng phủ định REJECT/UNKNOWN/mock/tree/commit gốc/lệnh. `parse('làm X')` nay là `ambiguous`.
- `v51-unit`: dữ liệu bằng chứng của world đổi sang dạng đủ hợp đồng để luật tự merge áp dụng.

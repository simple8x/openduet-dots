# OpenDuet v5.3.3: sửa F1–F5 sau audit trực tiếp ddc9b8b

Nền: ddc9b8b (audit: BLOCKED/HOLD). Chỉ sửa F1–F5. **Release v5.3 vẫn HOLD.** Không PR, merge, release, deploy, không đụng VPS.
Số chủ hệ thống chưa chọn vẫn **UNKNOWN**; số trong test/CI là **số thử nghiệm**. `api-agent.js`, `redact.js`, `batch.js` không đổi.

## F1: layout deploy thật và chính sách mount strict
- Test end-to-end trên **layout deploy thật** (`OD_DEPLOY_E2E=1`, root, CI bước root): chạy đúng `deploy/setup-layout.sh`, `deploy/clone-approved-repo.sh`, đọc `openduet.service` (User, WorkingDirectory, ReadWritePaths, ProtectSystem/Home, PrivateTmp) và file env do script cài; production + strict + mạng none; repo **không tin cậy** với agent API (model giả cục bộ); merge vào bản clone; repo đã duyệt không đổi.
- Test đó tìm ra 3 lỗi thật, đã sửa:
  1. Kiểm toán mount (`auditMounts`) chặn mọi bind ghi trong `/var/lib` dù `checkWritable` đã nhận: hai nơi giờ dùng chung `ownStateDir` (`/var/lib/<tên>` thuộc root hoặc dịch vụ, `/var/lib/<tên>/<con>` thuộc dịch vụ, không ai khác ghi được).
  2. Tự kiểm cách ly không bao giờ đạt trên layout thật (dịch vụ không tạo được file mốc ở thư mục cha của app, app, HOME): vùng không ghi được kiểm bằng thử ghi từ sandbox + liệt kê thư mục (không cần file mốc); lệnh thử lỗi thì báo stderr.
  3. Workspace symlink ra ngoài repo (`.openduet-worktrees` → `/var/lib/openduet/workspaces/<id>`): git của engine không ghi được đích. Shim bind đích (chỉ cho git do engine gọi; đích phải trong root và qua cùng kiểm tra).
- Test gọi route không có (`/api/security`) và assert dự phòng (`?? true`, `?? '65534'`) đã bỏ; test mới quét cả bộ test để không tái phạm.

## F2: worktree chưa xác minh
- `snapshotTree` không chép index thật (dựng index tạm từ HEAD, băm lại mọi file).
- Còn file bị `.gitignore`/chưa theo dõi, hoặc file `.git` của worktree mất: không coi là "không đổi", không tự xoá; dọn sau merge/PR thì giữ worktree và ghi chú.
- Xoá worktree thất bại: không xoá nhánh và ref điểm khôi phục (cả khi bạn chọn huỷ).

## F3: dùng một lần bền qua sập/khởi động lại
- "Đã dùng" và "đã bắt đầu" (`effectPending`) ghi xuống đĩa (fsync) trước tác dụng. Khởi động lại: đối chiếu bằng chứng trên repo (đã xong / chưa bắt đầu) hoặc **chặn** (`effect_outcome_unknown`); chỉ hỏi lại bằng câu mới khi bạn xác nhận đã kiểm tra (`ackUnknown`). PR luôn chặn nếu chưa có URL.
- Số hiệu chính sách (`policyRev`, lưu trong memory.json) nằm trong dấu bối cảnh: đổi luật rồi khôi phục không hồi sinh lần duyệt cũ.

## F4: TMPDIR
- Agent/lệnh test/connector: TMPDIR là tmpfs riêng mỗi lần chạy; chỉ git do engine gọi thấy vùng tạm của engine.
- Production bắt buộc hồ sơ strict, sandbox chạy thật và tự kiểm đạt trước khi mở cổng. Hồ sơ engine (legacy) chỉ cho development.

## F5: hạn mức cứng cả vòng đời
- Tài nguyên đăng ký sau khi hết hạn bị diệt ngay lúc đăng ký; server đăng ký lúc sinh tiến trình (`boot({ onChild })`).
- Lỗi cũ: `Browser` của Playwright không có `process()`, hàm diệt ném lỗi bị nuốt nên hết hạn không diệt được Chromium. Giờ mở bằng `launchServer` và diệt tiến trình thật; test trên Chromium thật.

## Thử phá
Mỗi fix được tắt lần lượt (11 đột biến): test tương ứng đều FAIL.

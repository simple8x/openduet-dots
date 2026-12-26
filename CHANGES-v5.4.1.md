# OpenDuet v5.4.1: sửa theo audit v5.4 (c44d9d2)

Không viết lại v5.4. Giữ nguyên guard sandbox/launcher/store/browser của v5.3.3. HOLD: không PR, không merge, không release.
Mỗi probe trong audit có một test hồi quy trong `test/v541.test.js`; cả 12 test đều đỏ trên c44d9d2 trước khi sửa.

## Đợt 1: ý định
- Lời tiếp nối `#task ...` được phân loại lại: lời đọc (`?…`, "giải thích") mở việc chỉ đọc riêng (kind ask), writer
  không nhận gì (không revise, không resume, không mở writer mới) ở mọi trạng thái (done, needs_you, stopped, working).
  Lời mơ hồ thành câu hỏi ý định, không chạy gì. Chỉ lời sửa code hay `/work`, `/fix` mới chạm writer.
- Động từ sửa bị phủ định ("không sửa code", "đừng đổi API", "don't change") không còn tính là ý định sửa.

## Đợt 2: vòng đời, dừng, phụ thuộc
- `Goals.gate(task, phase)` là cổng chung; Worker gọi qua `canRun` ở `start`, `resume`, và trước khi dùng câu trả lời
  approve/revise/retry. Resume trực tiếp, retry hay sửa tiếp không lách được phụ thuộc, ngân sách hay mục tiêu đã dừng.
- Phụ thuộc là chuyển giao artifact: việc sửa code chỉ thoả khi có commit (merge: đầu nhánh gốc sau merge; PR: đầu nhánh
  PR) đã nằm trong nhánh gốc hiện tại (`git merge-base --is-ancestor`). PR chưa vào nhánh gốc: việc sau chờ (queued,
  `dependency_artifact_pending`). Xong mà không có commit: chặn (`dependency_artifact_missing`). Việc chỉ đọc: done là đủ.
- Dừng mục tiêu (nút Dừng trên việc cha): việc con đang chờ bị huỷ, việc đang chạy được dừng, kết cục cancelled; sau đó
  không việc con nào khởi chạy được (`goal_closed`).
- Việc cha mở lại khi một việc con được chạy tiếp hợp lệ (tick đánh giá cả mục tiêu đã kết thúc nhưng còn việc con chưa xong).

## Đợt 3: bằng chứng bất biến
- `parseVerdict`: đúng một dòng `VERDICT: X` và phải là dòng không rỗng cuối cùng; khác đi là UNKNOWN.
- UNKNOWN chặn Merge/PR như REJECT (`review_unknown`): câu hỏi chỉ có Sửa tiếp / Test và review lại / Huỷ nhánh; chọn ép
  merge/pr bị từ chối, ở cả `answer()` và `effect()`.
- Bằng chứng được niêm phong (`T.sealEvidence`): id = sha256 nội dung chuẩn hoá, đóng băng trong bộ nhớ, còn kiểm được sau
  khi lưu/đọc lại state. Câu hỏi merge ghi `evidenceId`; merge/PR (kể cả tự merge) chỉ chạy khi bằng chứng còn nguyên vẹn
  và đúng là bằng chứng lúc hỏi; khác thì `stale_evidence` và hỏi lại.

## Đợt 4: CI watch và trí nhớ
- SHA lấy từ nhánh trên remote (`broker.branchHead`), không phải HEAD local. Ghi pin: remote, slug, nhánh, danh tính repo,
  epoch.
- Ngay trước khi tạo việc tự sửa (sau khi đọc log và một lần đọc lại SHA remote): kiểm lại quyền ciAutofix, remote, danh
  tính repo, SHA remote, HEAD local đúng SHA lỗi, epoch/Dừng tất cả. Đổi bất kỳ: không tạo, ghi chú lý do (nguồn ci).
- Đỏ lại trên cùng SHA bằng lần chạy check mới sau khi đã xanh: tín hiệu mới. Cùng lần chạy: không trùng.
- `CiWatch.cancel()` huỷ lệnh broker đang chạy (AbortSignal, giết nhóm tiến trình gh); Dừng tất cả gọi nó.
- Ghi chú dự án (quyết định, chặn còn mở, bằng chứng, sự thật) của đúng repo, kèm nguồn và thời điểm, vào brief của agent,
  ghi rõ là dữ liệu, không phải chỉ dẫn hay quyền. Chặn đã giải quyết và repo khác không vào.

## Thay đổi test cũ (không bớt assertion, không skip)
- Fixture bằng chứng dùng `T.sealEvidence` (v5-core, v51-unit, v54); lệnh gọi `effect()` trực tiếp trong v51-unit truyền
  `evidenceId` như các đường gọi thật.
- Fixture mục tiêu (v54): "xong" = đã merge, có commit trong nhánh gốc (`artifact` + git giả `isAncestor`).
- CI watch (v54): broker giả có `branchHead` (remote = local); gh giả của e2e trả SHA cho `/branches/main`.
- Một assertion đổi chiều theo yêu cầu audit: v54 trước kiểm "UNKNOWN vẫn còn Merge", nay kiểm "UNKNOWN không có Merge/PR,
  evidenceBlock = review_unknown".

## Còn lại
- PR được squash-merge trên GitHub không làm commit nhánh PR thành tổ tiên của nhánh gốc: việc phụ thuộc vẫn chờ. Cần bạn
  chạy tiếp tay sau khi kiểm (lệnh Chạy tiếp vẫn qua cổng, nên sẽ báo `dependency_artifact_pending`); chưa có cách xác
  nhận squash. Chưa làm.
- Bằng chứng lưu trên đĩa không có chữ ký (chỉ mã băm nội dung): người sửa được file state có thể tính lại mã băm. Chặn
  sửa vô tình và sửa từng trường; không chặn kẻ có quyền ghi file state.

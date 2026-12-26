# OpenDuet v5.4.2: sửa gốc 5 cổng sau audit 1a8a0da

Phạm vi kiến trúc giữ nguyên; guard sandbox/launcher/store/browser v5.3.3 giữ nguyên; api-agent.js, redact.js, batch.js
không đổi. HOLD: không PR, không merge, không release, không deploy. systemd/VPS chưa kiểm chứng: UNKNOWN.

Test hồi quy: `test/v542.test.js` (12 test). Cả 12 đều FAIL trên 1a8a0da (log: chạy file test này trên `git archive 1a8a0da`).
Mỗi cổng có bất biến, gốc lỗi, điểm cưỡng chế chung và test sinh biến thể (không chỉ probe của audit).

## 1. Quyền sửa (Authority)
- **Gốc lỗi:** quyền sửa code được SUY từ lời tự do bằng từ khoá. Danh sách "câu này là đọc" không bao giờ đủ, nên mỗi câu
  như "Giải thích vì sao chức năng sửa file bị lỗi" là một lỗ mới; và quyền chỉ được kiểm ở nơi tạo việc, không ở nơi chạy.
- **Bất biến:** chỉ một hành động rõ của bạn cấp quyền sửa (lệnh `/work`, `/fix`; bấm Nhận gợi ý, bấm chọn sửa code; lịch
  bạn đặt; quyền tự sửa CI bạn bật). Quyền là thuộc tính của việc (`task.grant`), được kiểm ở MỌI đường khởi chạy agent và
  gắn vào run để engine kiểm lại ở từng bước ghi. Mọi lời khác chỉ ra việc chỉ đọc.
- **Vì sao cả lớp lỗi không còn:** bộ phân loại không còn đường nào trả về sửa code cho lời tự do (taskspec chỉ chọn giữa
  read/research/watch), nên câu nào cũng không thể "lọt" thành sửa; và kể cả có việc sửa nào được dựng sai, Worker
  (`authority`) và engine (`editGranted`) từ chối chạy.
- **Chỗ cưỡng chế:** `core/taskspec.js:21` (classify), `core/worker.js:124` (authority), `:142` (start), `:375` (answer
  approve/revise/retry), `:492` (resume), `:170`/`:432` (gắn quyền vào run), `orchestrator.js:793` (từ chối bước ghi khi
  run không mang quyền), `core/goals.js:33`/`:38` (việc con: chỉ kế thừa quyền của việc cha /work hoặc lệnh rõ trên dòng),
  `core/coordinator.js:107` (lời tiếp nối dùng cùng cổng), `server.js:370`/`:564` (lịch, nút Nhận).
- `/goal` là mục tiêu nhiều phần CHỈ ĐỌC; mục tiêu sửa là `/work` kèm danh sách. Việc cha của mục tiêu không bao giờ tự chạy
  agent (`core/worker.js:136`, `:491`).
- **Test:** biến thể sinh tự động (18 động từ × 10 khung câu = 180 câu, có/không phủ định, câu hỏi, danh sách, Việt/Anh)
  qua classify và qua Coordinator; lời tiếp nối ở 5 trạng thái × 3 câu; bypass ở start/Chạy tiếp/retry/sửa tiếp với 5 dạng
  grant hỏng; engine từ chối bước ghi.

## 2. Dừng tất cả (Cancellation)
- **Gốc lỗi:** xác nhận dừng đo trạng thái hiển thị (`state === 'working'`) thay vì tác dụng còn sống. Việc cha của mục tiêu và
  việc theo dõi CI "working" nhưng không sở hữu tiến trình nào, nên xác nhận không bao giờ xong; ngược lại lần quét CI đang
  chạy không được chờ.
- **Bất biến:** xác nhận thành công khi và chỉ khi không còn tác dụng sống: run ở trạng thái chạy (hoặc việc working với run
  trạng thái lạ: fail closed), hiệu ứng (push/PR) đang chạy, tự merge đang chờ, lần quét CI đang chạy. Khi đang dừng: không
  việc con, việc sửa CI hay lịch nào được khởi chạy; lần quét cũ không sinh việc kể cả khi Bật lại ngay (epoch).
- **Chỗ cưỡng chế:** `core/worker.js:479` (confirmStopped), `core/watch.js:30` (idle) + `server.js:682` (chờ quét CI),
  `core/watch.js` recheck (epoch, Dừng tất cả), `core/worker.js:124` (việc sửa CI mang epoch lúc tạo).
- **Test:** mọi tổ hợp 4 kiểu việc × 5 trạng thái × 8 trạng thái run × 4 cờ (640 ca); race: Dừng (rồi Bật lại ngay) giữa
  lúc đọc check, đọc log, đọc lại SHA: không sinh việc; mục tiêu không khởi chạy việc con khi đang dừng.

## 3. Bằng chứng: cây đã test (Evidence)
- **Gốc lỗi:** bằng chứng được dựng SAU sự việc từ trạng thái hiện tại (băm cây sau test), nên nó mô tả "cây bây giờ" chứ
  không phải "cây đã được test". Niêm phong một con số đo sau không chứng minh tính chất.
- **Bất biến:** đối tượng được test được cố định TRƯỚC khi test (ảnh chụp cây), xác nhận y hệt sau test; chỉ khi đó
  `test.tree` = ảnh chụp đó, ngược lại `test.tree = null` (bằng chứng không cho merge). Review đã theo cùng mẫu trước/sau.
  Chuỗi: cây test == cây review == cây câu hỏi duyệt (evidenceId) == cây commit nhánh lúc merge (engine kiểm ngay trước
  `git merge`).
- **Chỗ cưỡng chế:** `orchestrator.js:1217`–`:1225` (testAndFix), `core/tasks.js` evidenceBlock (test.tree phải == cây
  review), `orchestrator.js:375` (mergeRun: `HEAD^{tree}` của nhánh == cây đã review).
- **Test:** 6 kiểu thay đổi trong lúc test (không đổi, sửa, ghi đè cùng độ dài, thêm file, xoá file, chỉ file bị ignore):
  chỉ "không đổi" và "chỉ file ignore" được ghi là đã test; bằng chứng từ các ca còn lại bị chặn (stale_evidence).

## 4. Danh tính commit gốc (Base identity)
- **Gốc lỗi:** merge so đầu nhánh đích với giá trị chụp LÚC HỎI, tức "không đổi từ lúc hỏi", không phải "đúng commit đã
  test". Nhánh đích đi tiếp trước khi hỏi thì vẫn merge một tổ hợp chưa test.
- **Bất biến:** merge chỉ khi đầu nhánh đích == commit gốc đã test (evidence.test.base) == commit gốc của run; khi đó merge
  --no-ff cho đúng cây đã test. Commit gốc và đầu nhánh đích nằm trong dấu bối cảnh của mọi lần duyệt: nhánh đích đi tiếp
  thì duyệt cũ hết hiệu lực và câu hỏi được dựng lại từ trạng thái hiện tại (không còn Merge). "Test và review lại" đưa đầu
  nhánh mới vào nhánh của run trước khi test (refreshBase), nên lần test mới là trên đúng commit merge sẽ dựa vào.
- **Chỗ cưỡng chế:** `core/worker.js:56` (dấu bối cảnh), `:234` (câu hỏi), `:294` (effect, kể cả tự merge), `:351` (dựng lại
  câu hỏi khi vô hiệu), `orchestrator.js:372` (mergeRun), `orchestrator.js:283` + `:1039` (refreshBase khi chạy lại).
- **Test:** mọi tổ hợp đầu nhánh lúc hỏi × lúc trả lời (6 ca), tự merge, bằng chứng gắn commit gốc khác; git thật:
  mergeRun từ chối khi nhánh đích đi tiếp, refreshBase rồi merge cho cây == cây đã review.

## 5. CI watch (pin)
- **Gốc lỗi:** baseline của việc tự sửa được suy NGẦM từ nhánh đang checkout (createTask và createWorktree lấy HEAD), không
  từ tín hiệu đã pin.
- **Bất biến:** việc sửa CI mang pin {slug, nhánh, SHA, epoch} từ lúc tạo; chỉ tạo khi checkout == nhánh pin, đầu nhánh pin
  trên máy == SHA lỗi == đầu nhánh trên remote, cùng repo/remote, cùng epoch; worktree tách từ đúng SHA pin và engine kiểm
  lại checkout + SHA lúc tạo worktree. Lệch bất kỳ: không tạo (fail closed), ghi lý do.
- **Chỗ cưỡng chế:** `core/watch.js:120` (recheck checkout), `:143`–`:144` (pin + grant), `core/worker.js:166` (run.pin),
  `core/worker.js:124` (epoch, quyền tự sửa còn bật), `orchestrator.js:161`–`:170` (createWorktree theo pin).
- **Test:** ma trận checkout × đầu nhánh pin trên máy × đầu nhánh remote (8 ca), chỉ 1 ca tạo việc; git thật: checkout
  nhánh khác hay SHA lệch thì engine không tạo worktree.

## Thay đổi test cũ (không bớt assertion, không skip)
- Hợp đồng ý định đổi theo quyết định của bạn (mặc định chỉ đọc): bảng ý định trong v5-core và v54 giờ kiểm "động từ sửa
  không có /work, /fix là đọc"; e2e ý định mơ hồ kiểm "chỉ trả lời, không tạo nhánh" thay cho câu hỏi đọc/sửa.
- Đầu vào e2e sửa code thêm `/work` (v5-e2e 2 chỗ, v532 1 chỗ; nghiệm thu v54 `/goal` -> `/work`).
- Fixture việc sửa có `grant` (v532), run có `editGranted` (hardening R1), nhánh đích ở commit gốc đã test (v54, v541).
- Hai assertion đổi theo cổng 4: nhánh đích đi tiếp sau lúc hỏi trả `approval_invalidated` (trước: `stale_base`) ở v51-e2e;
  nghiệm thu v54: lần duyệt Huỷ của việc 2 hết hiệu lực sau khi việc 1 merge, trả lời lại bằng câu mới.
- v541: lời mơ hồ tiếp nối giờ là việc chỉ đọc (không còn câu hỏi); bảng phủ định kiểm `edit === false` + `/work` -> sửa.

## Rủi ro còn lại
- PR: commit gốc của PR do GitHub quyết khi merge trên remote; chỉ kiểm cây (assertFresh), không kiểm commit gốc remote.
- Squash merge trên GitHub không được nhận ra là đã vào nhánh gốc (phụ thuộc vẫn chờ) — như v5.4.1.
- Mã băm bằng chứng không có chữ ký (người ghi được file state tính lại được) — như v5.4.1.
- Bật lại sau Dừng tất cả: việc con còn chờ của mục tiêu tiếp tục khởi chạy (Bật lại là quyết định của bạn); việc đang chạy
  lúc Dừng ở trạng thái đã dừng, không tự chạy lại.
- Việc sửa tạo trước bản này (chưa có `grant`) không chạy tiếp được: cần giao lại bằng `/work` (fail closed).
- systemd/VPS và bubblewrap trên runner GitHub: chưa kiểm chứng ở đây (UNKNOWN); test cần bwrap được skip trên runner.

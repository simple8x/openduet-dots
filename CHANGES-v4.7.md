# OpenDuet Dots v4.7 (3.5.7): vòng hardening cuối có mục tiêu

Nguồn đối chiếu: review độc lập của `REVIEW_FULL-v4.6.md` và work order v4.7. Chưa push, chưa tạo PR, chưa merge, chưa deploy. Test và bằng chứng v4.1–v4.6 giữ nguyên; không làm lại F3, N1, 5.2 (read_file/read_files).

**Kết luận: CONDITIONAL PASS** (điều kiện ở mục E).

Quy tắc giá trị: mọi giới hạn/timeout mới đều **tắt mặc định**. Giá trị trong mục F là **PROPOSED**, chỉ có hiệu lực khi chủ hệ thống đặt biến môi trường.

## A. Ma trận finding

| Finding | Trước (review v4.6) | Sau v4.7 | Đổi code | Test | Residual |
|---|---|---|---|---|---|
| F1 log label động | Cần sửa | **FIXED** | `redact.js`: `logSafe` lọc cả label | unit (child process): label có API key, Bearer, password, label không phải chuỗi; unit Orchestrator thật: tiêu đề nhánh có secret + nhánh ném lỗi → log, output bước, thông báo, summary | — |
| F1 (phát hiện thêm khi rà) tiêu đề bước do agent đặt | Không có trong review | **FIXED** | `server.js` `publicRun`: lọc `step.title` (tiêu đề nhánh research, task của Planner) trước khi gửi /api/state và SSE | e2e `/research` với tiêu đề có secret: /api/state, SSE, log server. **v4.6 FAIL** (lộ ở /api/state) | Mục tiêu (`goal`/`title`/`notes` của run) là chữ người dùng tự gõ, không lọc (có chủ đích, như v4.6) |
| F1 audit call site `logSafe` | — | Đã rà 6 call site | `server.js`: thêm 1 chỗ `console.error(err.message)` khi tắt server → `logSafe` | — | Các `console.error/log` còn lại in chuỗi tĩnh, cổng, đường dẫn backup, mã PIN lúc khởi động (như trước) |
| F2 YAML ca biên | Chấp nhận có điều kiện | **CLOSED trong phạm vi công bố**, không đổi code | — | 19 ca: sequence lồng nhiều cấp, key có nháy đơn/kép (cả `"k" :`), block scalar có comment + chỉ số thụt, anchor, tag, anchor+tag, tag ở dòng sau, nhiều khối liền nhau, giữ trường bên cạnh, CRLF, cắt cụt | Lọc theo mẫu: bí mật không nhãn/không tiền tố có thể lọt |
| 5.2 `edit_file` đọc cả file | Mở | **FIXED (cơ chế)**, mặc định tắt | `api-agent.js`: `OPENDUET_EDIT_MAX_FILE_BYTES`; `fstat` trước khi đọc; đọc tối đa giới hạn + 1 byte (file lớn lên giữa chừng vẫn bị từ chối); đếm khớp không tạo mảng | file 40 MB với heap 64 MB: từ chối, file không đổi, heap < 32 MB; đúng bằng giới hạn vẫn sửa; giá trị sai thì không khởi động; lỗi rõ ràng qua agent; mặc định tắt vẫn sửa file lớn | Khi không đặt biến: như v4.6 (đọc cả file) |
| Timeout bước | Không có mặc định | **Giữ không có mặc định** (chờ chủ hệ thống), thêm test | — (cơ chế có từ trước) | e2e: CLI agent treo có tiến trình cháu → dừng sau 2 s, tiến trình cháu bị dọn, bước xếp hàng nhận suất; API agent treo (provider không trả lời) → dừng, suất được trả | Không đặt biến = bước có thể chạy vô hạn (vẫn Dừng tay được). Giá trị PROPOSED ở mục F |
| O5 TOCTOU symlink | Chưa đóng | **FIXED trên Linux** cho mọi công cụ file của agent API; residual ở mục D | `api-agent.js`: `openChecked` (mở rồi kiểm tra đường dẫn thật qua `/proc/self/fd`, chỉ nhận file thường), `openParentDir` (đi từng thành phần qua fd, tương đương `openat`/`mkdirat`), ghi không `O_TRUNC` trước khi kiểm tra, tạo file mới bằng `O_EXCL` trong thư mục cha đã kiểm tra, xoá qua fd thư mục cha (tương đương `unlinkat`), `search` cũng mở qua fd | race thật với tiến trình khác đổi symlink liên tục, 1500 lượt mỗi công cụ; FIFO không treo; symlink hợp lệ trong repo vẫn đọc/ghi/sửa/xoá; thư mục cha trỏ ra ngoài bị chặn, không tạo gì bên ngoài | Xem mục D |
| F3, N1, 5.1, 5.3, 5.4 | Chấp nhận | Giữ nguyên | — | Test cũ vẫn PASS | Như v4.6 |
| O4 Anthropic thật | Defer | DEFERRED | — | — | Chưa gọi API thật |
| O6 SSE nhiều dòng `data:` | Defer | DEFERRED | — | — | Chưa có provider cần |
| O7 giới hạn file search | Tắt | Giữ tắt; đề xuất ở mục F | — | Test v4.3 vẫn PASS | — |
| O8 search quét lại repo | Defer có kiểm soát | Giữ nguyên, không refactor | — | Benchmark v4.6 | 263 MB repo ≈ 1,4 s/trang |

## B. Tóm tắt thay đổi

- `redact.js`: `logSafe(label, err)` lọc cả `label` (chuyển sang chuỗi trước) và `err`. Sửa chú thích đầu file cho khớp hành vi.
- `server.js`: `publicRun` lọc `step.title`; một chỗ log khi tắt server dùng `logSafe`.
- `api-agent.js`:
  - `byteLimitEnv(name)` dùng chung cho `OPENDUET_SEARCH_MAX_FILE_BYTES` và biến mới `OPENDUET_EDIT_MAX_FILE_BYTES` (số nguyên ≥ 1, bỏ trống = không giới hạn, sai thì không khởi động).
  - `FileTools.checkReal`: tách luật kiểm tra đường dẫn thật khỏi `resolve()`, dùng lại sau khi mở.
  - `FileTools.openChecked`: mở với `O_NONBLOCK` (đường dẫn đổi sang FIFO thì không treo), `fstat` chỉ nhận file thường (hoặc thư mục khi cần), rồi đọc `/proc/self/fd/<fd>` và kiểm tra lại. File vừa tạo bằng `O_EXCL` ở chỗ sai thì xoá lại nếu còn đúng inode và rỗng.
  - `FileTools.openParentDir`: mở thư mục cha từng thành phần từ gốc qua `/proc/self/fd/<fd>/<tên>`, tạo thư mục còn thiếu theo cùng cách. Không có `/proc` thì giữ cách cũ.
  - `read_file`, `read_files`, `search` đọc qua fd đã kiểm tra (`streamLines`, `searchFile` nhận fd). `write_file` mở không cắt rồi mới `ftruncate`. `edit_file` giữ một fd `O_RDWR` từ lúc kiểm tra tới lúc ghi. `delete_file` xoá trong fd thư mục cha.
  - Export thêm `FileTools` (cho test).
- `package.json`, `package-lock.json`: 3.5.7. README: thêm `OPENDUET_EDIT_MAX_FILE_BYTES`.
- Test mới: 9 (hardening 6, batch 1, e2e 2). Test cũ giữ nguyên, không sửa; FAKE CLI trong e2e chỉ thêm chế độ `TITLESECRET`.

Thay đổi hành vi dễ thấy: `read_file`/`write_file` vào FIFO, socket, thiết bị hay thư mục trong repo giờ báo "Không phải file thường." (trước: FIFO làm treo cả server vì đọc đồng bộ, xem bằng chứng).

## C. Bằng chứng test

Ma trận (log đầy đủ trong `v4.7-evidence/`):

| Node | Tests | PASS | FAIL | SKIP |
|---|---|---|---|---|
| 18.20.8 (npm ci, playwright 1.61.1, giữ NODE_PATH có playwright 1.63 toàn cục) | 95 | 93 | 0 | 2 |
| 20.20.2 | 95 | 93 | 0 | 2 |
| 22.24.0 | 95 | 93 | 0 | 2 |

2 SKIP như v4.6: trình duyệt thật (không có Chromium) và sandbox (không có bubblewrap). Không tính là PASS.

Test v4.7 chạy trên mã v4.6 (`v4.6_with_v4.7_tests_summary.log`):
- FAIL 6: F1 label (unit), F1 Orchestrator, F1 tiêu đề bước (e2e), edit_file 40 MB, biến môi trường edit, race O5.
- Test FIFO **treo vô hạn** trên v4.6 (bị giết sau 300 s); probe riêng: `read_file('pipe')` treo, bị `timeout 10` giết (exit 124).
- PASS 2 (đúng dự kiến): F2 ca biên (v4.6 đã đúng, đây là test hồi quy), timeout (cơ chế có từ trước).

Race O5 độc lập, 3000 lượt (`o5_race_v4.6_vs_v4.7.log`, script `race.js`):

| | v4.6 | v4.7 |
|---|---|---|
| read_file đọc được file ngoài | 853 | 0 |
| write_file ghi đè file ngoài | có (`PWNED`) | không |
| edit_file sửa file ngoài | có | không |
| file mới tạo ngoài thư mục (trên 1000 lượt) | 334 (có nội dung) | 0 |
| delete_file xoá file ngoài (trên 1000 lượt) | 311 | 0 |

F2 ca biên độc lập: `f2_edge_cases.log`, 19 ca, 0 lộ, 0 mất trường bên cạnh.

## D. Rủi ro còn lại

- **O5 ngoài Linux**: không có `/proc/self/fd` (macOS, Windows) thì vẫn kiểm tra trước rồi mới mở như v4.6. Node không có `openat`/`unlinkat` để làm khác.
- **O5 phạm vi**: chỉ công cụ file của agent API. Agent CLI (Claude Code, Codex…), lệnh test/setup và các lệnh git của server truy cập file trực tiếp; với repo không đáng tin, lớp bảo vệ của chúng là sandbox bubblewrap (`OPENDUET_SANDBOX=required`), hiện chưa test được ở môi trường này.
- **O5 hardlink**: hardlink trong repo tới file ngoài (người tạo phải có quyền với file đó, cùng filesystem) vẫn đọc được, vì đường dẫn thật nằm trong repo. Có từ trước, không thuộc TOCTOU.
- **O5 file tạm**: khi race, file rỗng có thể tồn tại ngoài thư mục trong khoảnh khắc trước khi bị xoá lại; không bao giờ có nội dung.
- **edit_file / timeout / search**: giới hạn chỉ có hiệu lực khi đặt biến. Không đặt: edit đọc cả file, bước có thể chạy vô hạn, search không bỏ qua file lớn.
- **F2**: lọc theo mẫu; bí mật không nhãn/không tiền tố có thể lọt. Diff và chữ người dùng tự gõ không lọc (có chủ đích).
- **O4, O6, O8**: DEFERRED như mục A.
- CI GitHub chưa chạy; ma trận Node ở trên chạy cục bộ.

## E. Kết luận

**CONDITIONAL PASS.** Không còn FAIL, các finding của review v4.6 đã được sửa hoặc có cơ chế. Điều kiện trước release:
1. Chạy 2 test SKIP (Chromium, bubblewrap) ở máy test riêng, không phải VPS production.
2. Chạy CI GitHub (ma trận 18/20/22 đã có trong `.github/workflows/ci.yml`).
3. Chủ hệ thống quyết định giá trị ở mục F (hoặc chấp nhận để tắt) và chấp nhận residual mục D.
4. Nếu sẽ chạy agent trên repo của người khác: bật `OPENDUET_SANDBOX=required` và chỉ dùng agent API cho thao tác file, hoặc chấp nhận residual O5 cho agent CLI.

## F. Cấu hình production đề xuất (PROPOSED, chưa áp dụng)

Không giá trị nào dưới đây là mặc định. Mỗi giá trị chỉ là điểm bắt đầu để chủ hệ thống quyết định.

| Biến | PROPOSED | Lý do | Tác động | Bằng chứng chủ hệ thống cần cung cấp |
|---|---|---|---|---|
| `OPENDUET_EDIT_MAX_FILE_BYTES` | 4194304 (4 MiB) | Mỗi lần sửa giữ khoảng 4–6 lần kích thước file (Buffer + chuỗi + chuỗi sau thay + Buffer ghi) → tối đa ~24 MB mỗi lần sửa | File > 4 MiB (minified, dữ liệu sinh ra, lockfile rất lớn) phải ghi lại bằng `write_file` hoặc bị bỏ qua | Kích thước file lớn nhất cần sửa trong các repo thật (vd `git ls-files -z \| xargs -0 du -b \| sort -n \| tail`), RAM VPS, `OPENDUET_MAX_CONCURRENT` |
| `OPENDUET_STEP_TIMEOUT_SEC` | 3600 (1 giờ) | Chặn bước treo giữ suất chạy mãi; đủ dài cho đa số bước coder/test | Bước hợp lệ dài hơn 1 giờ bị dừng, run báo lỗi (Fixer có thể chạy lại). Áp dụng cho mọi loại bước: planner, coder, tester, nhánh research, agent API | Phân bố thời gian bước thật từ `data/state.json` (`steps[].startedAt/finishedAt`), thời gian chạy test dài nhất |
| `OPENDUET_SEARCH_MAX_FILE_BYTES` (O7) | 8388608 (8 MiB) | Giảm thời gian quét (O8) ở repo có log/dữ liệu lớn | Agent không tìm được trong file > 8 MiB (được báo tên file, có thể đọc bằng `read_file`) | Kích thước file văn bản lớn nhất cần tìm, thời gian search chấp nhận được |
| `OPENDUET_SANDBOX` | `required` khi chạy repo không đáng tin | Lớp bảo vệ duy nhất cho agent CLI và lệnh test | Cần bubblewrap; không có thì server không khởi động | Kết quả 2 test SKIP trên máy test |
| `OPENDUET_MAX_CONCURRENT` | theo RAM | Như v4.6 | — | RAM VPS |

Nếu sau này chọn một timeout mặc định, cần thêm cách tắt rõ ràng (hiện bỏ trống = tắt); chưa thêm vì chưa có quyết định.

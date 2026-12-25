# OpenDuet Dots v4.1 (3.5.1): xử lý review độc lập của v4

Phạm vi: chỉ sửa các điểm review nêu, không viết lại kiến trúc. Mỗi điểm được đối chiếu với code trước khi sửa. Chưa push hay deploy ở đâu.

Trạng thái: **CONFIRMED-FIXED** = review đúng, đã sửa và có test · **REJECTED** = không sửa, kèm lý do · **DEFERRED** = để lại, kèm lý do · **COVERAGE** = thêm test cho hành vi vốn đã đúng.

## Theo từng phát hiện
| # | Phát hiện của review | Trạng thái | Chi tiết |
|---|---|---|---|
| R1 | F3: bước `mock`/`shell` return trước try/catch, exception làm bước treo ở `running` (`failRun` không đụng tới step) | CONFIRMED-FIXED | `runStep` đưa mọi loại bước vào cùng try/catch/finally. Chỉ bước agent lấy/trả suất. Test: exception ở `mock`, `shell`, `api:` → `failed`, có `[Lỗi]`, `finishedAt`, không rò suất; Dừng rồi ném lỗi → `stopped`. |
| R2 | `startResearch` không đọc kết quả của `runBatch`, exception ngoài `runStep` bị nuốt | CONFIRMED-FIXED | Đọc kết quả lỗi, lưu `t.error`, ghi log server, đưa lý do vào prompt tổng hợp ("B (key bị xoá)"). Nhánh chạy lại thành công thì xoá `t.error`. |
| R3 | `OPENDUET_MAX_CONCURRENT=-1` làm hàng đợi treo mãi; số thập phân không chuẩn hoá | CONFIRMED-FIXED | Phải là số nguyên ≥ 1. Sai (âm, 0, `1.5`, `abc`, `1e3`, vượt safe integer) thì server **không khởi động**, báo rõ lý do. Áp dụng cả cho `OPENDUET_STEP_TIMEOUT_SEC` (trước đây `-5` lặng lẽ thành "không giới hạn"). Bỏ trống thì giữ như cũ (không giới hạn). |
| R4 | `mock`/`shell` bỏ qua slot, giới hạn toàn cục không áp dụng cho mọi bước | REJECTED | README định nghĩa biến này là "số **agent** chạy cùng lúc". `shell` là lệnh test do pipeline tự chạy, `mock` là agent giả dùng để thử. Cho chúng xếp hàng sẽ bắt lệnh test chờ sau agent, thay đổi hành vi mà không có yêu cầu. README đã ghi rõ "lệnh test và agent mock không tính"; có test khẳng định hành vi này. Nếu bạn muốn tính cả hai thì cần quyết định đó từ bạn. |
| R5 | CSRF: tin `X-Forwarded-Host` từ bất kỳ ai | CONFIRMED-FIXED | Chỉ xét `X-Forwarded-Host` khi đặt `OPENDUET_TRUST_PROXY=1` (mặc định tắt). Test: chưa bật → 403; bật → 201; bật nhưng `X-Forwarded-Host` lệch → 403. |
| R6 | CSRF: `Sec-Fetch-Site: same-origin/none` được cho qua mà không kiểm tra lại Origin | REJECTED | `Sec-Fetch-Site` là header bị cấm (forbidden header): trang web không tự đặt được, trình duyệt tự gắn. So lại với `Host` sẽ chặn nhầm cấu hình proxy đổi Host, mà không tăng bảo vệ. |
| R7 | CSRF: request không có Origin lẫn Fetch Metadata được cho qua | REJECTED (có chủ đích) | Đây là client không phải trình duyệt (curl, script). Trình duyệt luôn gửi `Origin` với POST khác origin, nên đường CSRF bằng trình duyệt vẫn bị chặn. Đã ghi trong code và CHANGES. |
| R8 | CSRF: chưa test bằng trình duyệt thật | DEFERRED | Môi trường này không có Playwright/Chromium (test trình duyệt vẫn SKIP). Test hiện tại kiểm tra middleware bằng HTTP client. |
| R9 | `.gitignore` không được chặn, trái README | REJECTED, sửa README | README v4 viết "file bị `.gitignore`", nghĩa là **file mà `.gitignore` loại trừ** (vẫn bị chặn bằng `git check-ignore`). Sửa `.gitignore` là việc lập trình bình thường. README v4.1 ghi rõ điều này, và có test khẳng định `.gitignore` đọc được. |
| R10 | `.envrc` và các biến thể `.env*` không bị chặn | CONFIRMED-FIXED | `isSecretFile` chặn mọi tên bắt đầu `.env` (không phân biệt hoa thường), trừ `.env.example/.sample/.template`. Test đọc/ghi/xoá: `.envrc`, `.ENVRC`, `.env.local`, `.env.production`. |
| R11 | Thiếu test symlink cho read_files | COVERAGE | Test symlink ra ngoài repo, vào `.git`, tới `.env`, symlink hỏng (đều bị chặn); symlink tới file hợp lệ trong repo vẫn đọc được; ghi qua symlink ra ngoài bị chặn. |
| R12 | Symlink tới file trong repo vẫn được phép | REJECTED (có chủ đích) | Chính sách là chặn symlink **dẫn ra ngoài** hoặc tới file được bảo vệ, không cấm mọi symlink (repo thật dùng symlink nội bộ). |
| R13 | TOCTOU khi symlink bị đổi giữa lúc kiểm tra và lúc mở | DEFERRED | Agent API không có shell. Để khai thác cần một tiến trình khác đang ghi vào repo cùng lúc. Sửa triệt để cần mở theo từng thành phần đường dẫn (`openat` + `O_NOFOLLOW`), Node không có sẵn. Nên làm riêng nếu bạn chạy agent CLI và agent API song song trên cùng thư mục. |
| R14 | read_files: header và thông báo lỗi không nằm trong trần tổng; schema thiếu `maxItems`/`maxLength` | CONFIRMED-FIXED | Trần cứng `PAGE` (30 000 ký tự) cho **toàn bộ** chuỗi trả về. Tiêu đề cắt ở 200 ký tự. Lỗi file ngắn gọn, không kèm đường dẫn tuyệt đối của máy chủ (trước đây `ENOENT` lặp lại cả đường dẫn). Schema: `minItems 1`, `maxItems 20`, `items.maxLength 4096`. Đường dẫn dài hơn 4096 ký tự bị từ chối ở mọi công cụ file, không lặp lại nguyên văn. |
| R15 | Body 413: test chưa chứng minh socket thật sự đóng | COVERAGE | Test kiểm tra socket bị server đóng và client không ghi hết 16 MB. Test này cũng PASS trên v4, khớp với việc review xác nhận F6. |
| R16 | `readJsonBody` không xử lý client ngắt giữa chừng | CONFIRMED-FIXED (phòng thủ) | Thêm handler `close` khi `!req.complete` để promise không treo. Test 20 lần ngắt giữa body rồi server vẫn phục vụ. Test này cũng PASS trên v4 vì không quan sát được promise treo từ bên ngoài; giá trị chủ yếu là phòng thủ. |
| R17 | SSE: chưa test event lỗi, ngắt giữa stream | COVERAGE | Event `overloaded_error` → thử lại rồi xong. Lỗi không thử lại được → dừng, chỉ gửi 1 request, không lộ key. Server ngắt socket giữa stream → thử lại, không treo. Cả ba PASS trên v4. |
| R18 | SSE: nhiều dòng `data:` trong một event theo đầy đủ spec | DEFERRED | Các provider ở đây gửi mỗi event một dòng JSON. Chưa cần, chưa làm. |
| R19 | Tương thích Node 18–22 cần CI ma trận | DEFERRED | Chỉ chạy trên Node 22.24.0. Không có CI ở đây. |
| R20 | Con số −51% token là mock, không phải benchmark model thật | CONFIRMED, sửa câu chữ | CHANGES.md ghi rõ đây là kịch bản mock lập trình sẵn, chưa chứng minh model thật tự chọn `read_files`. |
| R21 | `anthropic-version: 2026-10-21`, `cache_control` cấp request | Theo review: CONFIRMED theo tài liệu | Mình không tự đối chiếu tài liệu trong vòng này; chưa có test API thật. |
| R22 | Bedrock không nhận `cache_control` cấp request | REJECTED (không áp dụng) | App không có provider Bedrock. Provider `anthropic` gửi `x-api-key` tới Messages API, Bedrock Runtime không dùng giao thức này. Không thêm guard. |
| R23 | Integration test với key Anthropic thật | DEFERRED, chờ bạn quyết | Cần key thật và tốn tiền. Mình không tự chạy. |
| R24 | Kiểm tra ngược v3 thiếu log | CONFIRMED, bổ sung | Vòng này có log thô trong `v4.1-evidence/` (xem dưới). |

## Giá trị mới cần bạn quyết định (PROPOSED)
- `MAX_PATH_CHARS = 4096` (bằng `PATH_MAX` của Linux): độ dài tối đa một đường dẫn cho công cụ file.
- `MAX_BATCH_FILES = 20` (giữ từ v4): số file tối đa mỗi lần `read_files`.
- `OPENDUET_TRUST_PROXY`: mặc định tắt (chặt hơn). Chỉ bật khi proxy tự ghi đè `X-Forwarded-Host`.

Không có giá trị timeout, TTL hay giới hạn bảo mật nào được tự đặt thành mặc định mới.

## Test (log thô trong `v4.1-evidence/`)
| Chạy | Kết quả | Log |
|---|---|---|
| v4 nguyên bản, bộ test của v4 | 46 test, 44 pass, 2 skip, 0 fail | `v4_full_suite.log` |
| v4.1, toàn bộ (`node --test`) | 58 test, 56 pass, 2 skip, 0 fail | `v4.1_full_suite.log` |
| Test unit mới trên code v4 | 22 test, 14 pass, **8 fail** (R1 ×3 gồm cả Dừng, R2, R3, R10 ×2, R14) | `v4_with_v4.1_unit_tests.log` |
| Test e2e mới trên code v4 | 3 test, 2 pass, **1 fail** (R5 CSRF/X-Forwarded-Host). 413 và ngắt body PASS trên v4 (COVERAGE) | `v4_with_v4.1_e2e_new_tests.log` |

2 test vẫn SKIP: trình duyệt Dot (cần Playwright) và sandbox (cần bubblewrap). Chỉ chạy trên Node 22.24.0.

## File đã đổi
`api-agent.js`, `orchestrator.js`, `server.js`, `README.md`, `package.json` (3.5.1), `CHANGES.md` (sửa câu chữ), `test/batch.test.js`, `test/e2e.test.js`, `test/hardening.test.js` (mới). Diff đầy đủ: `v4-to-v4.1.diff`.

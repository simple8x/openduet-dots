# OpenDuet Dots v4.6 (3.5.6): rà soát toàn bộ trước khi quyết định release

Nguồn đối chiếu: `REVIEW_FULL-v4.5.md`, `CHANGES-v4.5.md` và mã nguồn v4.5. Chưa push, chưa tạo PR, chưa deploy. Test và bằng chứng v4.1–v4.5 giữ nguyên.

**Kết luận: CONDITIONAL PASS** (điều kiện ở mục E).

## A. Ma trận finding
| Finding | Trước | Sau | Đổi code | Test | Residual |
|---|---|---|---|---|---|
| F1 lọc secret ở đường xuất công khai | Chấp nhận có điều kiện | **FIXED** (audit thấy 2 đường lọt: log server và trạng thái trình duyệt Dot) | `redact.js` (`logSafe`), `server.js` (`publicBrowserMeta`, log), `orchestrator.js` (log) | e2e: Dừng, quá hạn, trình duyệt, 25 client SSE, log server; unit: đường retry API | Diff và chữ người dùng tự gõ không lọc (có chủ đích); ảnh chụp trình duyệt không lọc được |
| F2 nhận diện secret | Chưa đóng (YAML nhiều dòng) | **FIXED** trong phạm vi định dạng đã nêu | `redact.js` (`yamlMultiline`) | ma trận 11 khoá × 11 định dạng, PEM 5 loại, block scalar 10 dạng, nhiều khối, cắt giữa khối, CRLF, nháy nhiều dòng, stress 8 ca | Lọc theo mẫu: bí mật không nhãn/không tiền tố có thể lọt |
| F3 phân trang search, bộ nhớ | Đóng về RAM | **Giữ nguyên** (không đổi code) | — | Các test v4.3/v4.4 vẫn PASS; đo quét lại repo lớn | Thời gian/I/O mỗi trang = O(repo), xem O8 |
| N1 Node 18 / Playwright | FIXED (ghim 1.61.1) | **Giữ nguyên**, có thêm bằng chứng | — | Test mới: bản cục bộ thắng `NODE_PATH`; ma trận 3 Node với `node_modules` ghim | Chạy Chromium thật chưa kiểm |
| O4 test Anthropic thật | DEFERRED | **DEFERRED** | — | — | Cần key thật (tốn tiền) |
| O5 TOCTOU symlink | DEFERRED | **DEFERRED** (vẫn tái hiện được về lý thuyết) | — | Test symlink tĩnh vẫn PASS | Chỉ rủi ro khi tiến trình khác đổi symlink giữa lúc kiểm tra và lúc mở |
| O6 SSE nhiều dòng `data:` trong một event | DEFERRED | **DEFERRED**; xác nhận không ảnh hưởng provider hiện có | — | Test mới: event bị cắt từng byte vẫn ghép đúng | Provider gửi event nhiều dòng sẽ lỗi |
| O7 giá trị `OPENDUET_SEARCH_MAX_FILE_BYTES` | PROPOSED | **PROPOSED**, vẫn tắt | — | Test v4.3 vẫn PASS | Cần bạn chọn số |
| O8 search quét lại cả repo mỗi trang | DEFERRED | **DEFERRED**, có số đo | — | `bench_search_rescan.log` | ~5,3 ms/MB mỗi trang (đọc từ cache) |
| 5.2 `read_file`/`read_files` nạp cả file vào RAM | (mới) | **FIXED** | `api-agent.js` (`streamLines`, `readHead`, `PageCollector.addLine`) | So khớp từng ký tự với cách cũ; file 60 MB chạy với heap 64 MB | `edit_file` vẫn đọc cả file (cần nội dung đầy đủ để sửa) |
| 5.1 bảo vệ file, đường dẫn | Đã sửa các vòng trước | **Giữ nguyên**, thêm test search/list_files | — | search không lộ `.env`/`.envrc`/symlink/`.git` | O5 |
| 5.3 song song, giải phóng suất | Đã sửa (v4.1/v4.2) | **Giữ nguyên** | — | Test v4.1/v4.2 vẫn PASS | — |
| 5.4 SSE/HTTP | Đã sửa (v4.1) | **Giữ nguyên**, thêm test | — | event cắt nhỏ, provider treo bị dừng đúng hạn, 25 client SSE ngắt | Không có timeout mặc định khi `OPENDUET_STEP_TIMEOUT_SEC` không đặt (cần bạn chọn số) |
| Lỗi test harness (UTF-8 trong mock) | (mới, chỉ ở test) | **FIXED** | `test/hardening.test.js`, `test/batch.test.js` | Node 18 hết lỗi giả | — |

## B. Tóm tắt thay đổi
| File | Lý do | Trước → sau |
|---|---|---|
| `redact.js` | F2 YAML nhiều dòng; F1 log | Block scalar `\| \|- \|+ > >- >+` (kèm chỉ số thụt) chỉ che dòng khai báo, **lộ nội dung khối** → che cả dòng khai báo và mọi dòng thụt sâu hơn cột của nhãn, ghi `[REDACTED]`. Nháy mở đóng ở dòng sau → che cả đoạn. Nháy không đóng, hoặc giá trị thường có dòng nối tiếp → che dòng đó và các dòng nối tiếp thụt sâu hơn (an toàn hơn). Dòng trống cuối khối được giữ. Thêm `logSafe()`. |
| `server.js` | F1 audit | Log server (`console.error`) ghi **nguyên văn** lỗi, có thể chứa secret → ghi bản đã lọc kèm stack. Trạng thái trình duyệt Dot (URL/tiêu đề/lỗi) gửi **nguyên văn** qua SSE `browser_updated` và API → lọc (`publicBrowserMeta`). |
| `orchestrator.js` | F1 audit | Log lỗi của bước và nhánh research ghi nguyên văn → ghi bản đã lọc. |
| `api-agent.js` | 5.2 | `read_file` / `read_files` đọc cả file bằng `readFileSync` (file 1 GB thì tốn 1 GB RAM) → đọc theo luồng 64 KB. Chỉ giữ các dòng của trang (hoặc phần đầu tối đa ngân sách) và đếm phần còn lại. Kết quả giống hệt cách cũ. |
| `test/*.js` | test mới; sửa harness | Mock server ghép chuỗi theo từng chunk làm hỏng ký tự UTF-8 bị cắt giữa chunk (gây FAIL giả trên Node 18) → gom Buffer rồi mới giải mã. Test v4.3 "log server giữ bản gốc" đổi thành "log server chỉ giữ bản đã lọc", **theo yêu cầu F1 AC3**. |
| `package.json`, `package-lock.json`, `README.md` | phiên bản | 3.5.6 |

**Quyết định giữ nguyên:**
- **F1, F3, N1:** cơ chế lọc ở ranh giới hiển thị (F1), `PageCollector` (F3), Playwright 1.61.1 (N1).
- **Giới hạn và cấu hình:** đường dẫn 4096 byte UTF-8, 20 file mỗi lần `read_files`, shell/mock không chiếm suất chạy song song, `OPENDUET_TRUST_PROXY` mặc định tắt, không tin `X-Forwarded-Host` nếu chưa bật.
- **Phạm vi:** không cài Chromium hay bubblewrap; không mở lại finding đã bác bỏ; không làm các mục DEFERRED.

## C. Bằng chứng test
**Ma trận (lệnh: `cd <app> && node --test`, log TAP đầy đủ trong `v4.6-evidence/`):**

| Node | Tổng | PASS | FAIL | SKIP | exit | Log |
|---|---|---|---|---|---|---|
| 18.20.8 (đã `npm ci`, playwright 1.61.1 cục bộ; giữ `NODE_PATH` toàn cục có 1.63) | 86 | 84 | 0 | 2 | 0 | `v4.6_full_suite_node18.log` |
| 20.20.2 | 86 | 84 | 0 | 2 | 0 | `v4.6_full_suite_node20.log` |
| 22.24.0 | 86 | 84 | 0 | 2 | 0 | `v4.6_full_suite_node22.log` |

**SKIP (không tính là PASS):**
- **Trình duyệt Dot:** cần Chromium và `OPENDUET_BROWSER_PATH`.
- **Sandbox:** cần bubblewrap.
- **Kế hoạch:** chạy ở máy test riêng, không phải VPS production, với `npm run install:browser` (tải Chromium khớp 1.61.1) và `apt install bubblewrap`. Ubuntu 24.04 cần cho phép user namespace không đặc quyền.

**Log đã thay:** lần chạy đầu trên Node 18 FAIL 1 test, do lỗi UTF-8 của mock server (lỗi harness, không phải code app). Log đó vẫn giữ ở `superseded/`.

**Test v4.6 chạy trên code v4.5:**
- Unit: 37 test, 31 PASS, **6 FAIL**: YAML ×3, stress, đọc 60 MB, log server.
- e2e F1 (Dừng/quá hạn/trình duyệt/SSE): **FAIL**.
- Log: `v4.5_with_v4.6_*.log`.

**Trước/sau khi lọc (ví dụ):**
```
TRƯỚC (v4.5)                         SAU (v4.6)
database:                            database:
  password: ***                        password: [REDACTED]
    secret-line-one      ← lộ          username: appuser
    secret-line-two      ← lộ          host: db.internal
  username: appuser
  host: db.internal
```
```
browser_updated (v4.5): {"url":"https://login.example.com/cb?access_token=tok-BROWSER-1&state=ok"}
browser_updated (v4.6): {"url":"https://login.example.com/cb?access_token=***&state=ok"}
```

**Stress F2** (`f2_stress_and_read_memory.json`, Node 22, 4 CPU): không thấy catastrophic backtracking, không lộ secret.

| Ca | Kích thước | Thời gian | Δheap |
|---|---|---|---|
| Rất dài, không secret | 5 MB | 47 ms | 5 MB |
| Nháy không đóng + escape lặp | 400 KB | 4 ms | 0 |
| Nháy kép lặp | 200 KB | 2 ms | 0 |
| Nhiều khoảng trắng và `#` | 400 KB | 4 ms | 1 MB |
| JSON mã hoá hai lần bị cắt | 400 KB | 5 ms | 0 |
| YAML block scalar 200k dòng | 12,2 MB | 62 ms | 21 MB |
| 50k cặp secret liên tiếp | 1,2 MB | 61 ms | 27 MB |
| 100k dòng YAML nhạy cảm | 627 KB | 41 ms | 11 MB |

**Search quét lại** (`bench_search_rescan.log`, cache đã ấm):

| Repo | Kết quả khớp | Mỗi trang (offset đầu / giữa / cuối) | heapUsed |
|---|---|---|---|
| 200 file, 26 MB | 100 000 | ≈ 150 ms / 150 ms / 155 ms | 6 MB |
| 2 000 file, 263 MB | 1 000 000 | ≈ 1,40 s / 1,39 s / 1,38 s | 6 MB |

RAM không đổi theo số kết quả, đúng như F3. Thời gian tăng tuyến tính theo kích thước repo và không phụ thuộc offset. Đọc hết 1 triệu kết quả (khoảng 2 300 trang) mất khoảng 54 phút. **I/O và thời gian chưa được giải quyết** (O8).

**Đọc file lớn:** `read_file` và `read_files` trên file 60 MB một dòng chạy trong tiến trình con `--max-old-space-size=64`, heapUsed 6 MB.

**Bảo mật đã có test cũ, vẫn PASS:** path traversal, symlink, `.env*`, 4096 byte UTF-8, 20 file, trần 30 000 ký tự, cấu hình song song sai thì dừng khởi động, giải phóng suất ở mọi đường lỗi, 413 đóng socket, client ngắt body, SSE lỗi và ngắt giữa stream, CSRF.

**Mock và thật:**
- **Thật:**
  - server HTTP, SSE, git, lệnh test shell, Node 18/20/22;
  - `npm ci` và khởi động server với playwright 1.61.1 (v4.5 `verify-n1.sh`).
- **Mock:**
  - provider LLM (OpenAI/Anthropic/Gemini/OpenRouter/Ollama), agent CLI giả;
  - trình duyệt ở chế độ Preview.
- **Chưa có test thật:**
  - Anthropic API thật (O4);
  - Chromium thật;
  - bubblewrap;
  - CI GitHub.

## D. Rủi ro còn lại
| Mục | Trạng thái | Điều kiện để đóng |
|---|---|---|
| 2 test SKIP (trình duyệt, sandbox) | Chưa chạy | Chạy ở máy test riêng như mục C |
| CI GitHub | Chưa chạy (chưa push) | Push nhánh và chạy `.github/workflows/ci.yml` |
| O4 Anthropic thật | DEFERRED | Một request thật: models, messages, stream, cache usage |
| O5 TOCTOU symlink | DEFERRED | Mở file theo từng thành phần đường dẫn (`O_NOFOLLOW`), hoặc chấp nhận rủi ro |
| O6 SSE nhiều dòng `data:` | DEFERRED | Chỉ cần khi thêm provider gửi kiểu đó |
| O7 trần search theo file | PROPOSED, tắt | Bạn chọn số (theo kích thước file văn bản lớn nhất hợp lệ trong repo của bạn) |
| O8 thời gian/I/O search | DEFERRED, có số đo | Chấp nhận, hoặc làm bất đồng bộ / cache |
| Lọc secret theo mẫu | Giới hạn đã biết | Không đóng được bằng regex |
| `edit_file` đọc cả file | Residual | Đặt trần kích thước file khi sửa (cần bạn chọn số) |
| Không có timeout mặc định khi chưa đặt `OPENDUET_STEP_TIMEOUT_SEC` | Residual (thiết kế cũ) | Bạn chọn số |
| Chromium thật với playwright 1.61.1 | Chưa kiểm | Như dòng 1 |

## E. Kết luận
**CONDITIONAL PASS.**
- **Vì sao không FAIL:**
  - không test nào FAIL;
  - F2 không lộ secret trong phạm vi khoá và định dạng đã nêu;
  - không còn finding bảo mật CONFIRMED nào thuộc phạm vi release mà chưa xử lý.
- **Vì sao không PASS:** điều kiện trước khi release:
  1. Chạy 2 test SKIP ở máy test riêng.
  2. Chạy CI GitHub trên Node 18/20/22.
  3. Bạn chấp nhận rõ các residual O4–O8, lọc theo mẫu và `edit_file`, hoặc giao sửa.

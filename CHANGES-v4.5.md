# OpenDuet Dots v4.5 (3.5.5): F2 (secret có dấu cách) và N1 (ghim Playwright)

Phạm vi đúng 2 mục bạn chọn sau review v4.4. F1, F3 giữ nguyên. Không cài Chromium hay bubblewrap, chưa push hay deploy. Test và bằng chứng v4.1–v4.4 giữ nguyên.

## F2: giá trị secret trong nháy có dấu cách: CONFIRMED-FIXED
- Review đúng: v4.4 dừng ở khoảng trắng đầu tiên, nên `CLIENT_SECRET="my secret phrase 123"` chỉ bị che phần đầu.
- **Cách sửa:** sau nhãn (`LABELED`, `ENV_NAME`), giá trị được nhận theo 4 dạng, và **chỉ phần giá trị** bị thay; nhãn, dấu nháy và phần sau giữ nguyên:
  - **Nháy kép `"…"`:** che trọn, kể cả dấu cách, `\"` và `'` bên trong. Thiếu nháy đóng (log bị cắt) thì che tới cuối dòng.
  - **Nháy đơn `'…'`:** tương tự, kể cả `\'`.
  - **JSON bị mã hoá hai lần `\"…\"`:** vd chuỗi JSON nằm trong một chuỗi JSON khác.
  - **Không nháy:** một từ, như cũ.
- **Dòng YAML `key: giá trị nhiều từ` không nháy** (nhãn ở đầu dòng): che tới cuối dòng, giữ phần `# chú thích`.
  - Hệ quả đã biết: một dòng log bắt đầu bằng `password: abc for user bob` cũng bị che cả phần sau giá trị.
  - Giữa câu (`login failed, password: hunter2 for user bob`) chỉ che một từ.
- **Test (16 mẫu, so chuỗi chính xác):** nháy đơn và nháy kép nhiều từ; JSON và YAML có dấu cách; escape `\"` và `\'`; nháy đơn nằm trong nháy kép; JSON mã hoá hai lần; nháy không đóng; phần không liên quan cùng dòng (`next=1`, `user=bob`, `"name": "app one"`) được giữ nguyên.
- **Giới hạn:** vẫn là lọc theo mẫu. Bí mật không nhãn và không có tiền tố quen thuộc có thể lọt.

## N1: ghim Playwright tương thích Node 18, phương án (c): CONFIRMED-FIXED
- **Chọn phiên bản bằng test thật, không đoán:** trên Node 18.20.8, `require('playwright')` với 1.61.1 chạy được, còn 1.62.0 in "Playwright requires Node.js 20 or higher" rồi thoát. Khai báo `engines` trên npm khớp: 1.61.1 là `>=18`, 1.62.0 là `>=20`. → **1.61.1 là bản cuối còn chạy Node 18.**
- **Ghim:**
  - `package.json` có `"optionalDependencies": { "playwright": "1.61.1" }` (chính xác, không `^`).
  - `package-lock.json` mới ghim `playwright` và `playwright-core` 1.61.1, có `integrity` sha512 và URL registry.npmjs.org.
  - `install:browser` đổi thành `npm ci --no-audit --no-fund && playwright install chromium`: cài đúng theo lockfile rồi dùng `playwright` cục bộ đã ghim. Không còn kéo bản mới nhất (`npm install playwright` cũ luôn lấy bản mới, mà bản mới không chạy Node 18).
- **Ảnh hưởng tới người không dùng trình duyệt:** không có. App vẫn chạy bằng `node server.js`, không cần `npm install`.
- **Kiểm chứng thật** (`verify-n1.sh`, log `n1_playwright_pin_node18-20-22.log`). Trên mỗi Node 18.20.8 / 20.20.2 / 22.24.0, script:
  - chạy `npm ci` (cài 1.61.1 + core 1.61.1);
  - chạy `playwright --version` (ra 1.61.1);
  - chạy `playwright install --dry-run chromium`, ra Chromium v1228 (149.0.7827.55). Không tải thật, theo yêu cầu;
  - khởi động server: `/api/status` trả 200 và `hasPlaywright=true`.
- **Đối chứng:** cùng app với playwright 1.62.0 trên Node 18 → server không lên (exit 1, "Playwright requires Node.js 20 or higher").
- **Chưa kiểm:** chạy Chromium thật với 1.61.1, vì không tải Chromium theo yêu cầu. Test trình duyệt vẫn SKIP.

## Kết quả test (log thô trong `v4.5-evidence/`, chép nguyên văn trong REVIEW_FULL-v4.5)
| Chạy | Tổng | PASS | FAIL | SKIP | Log |
|---|---|---|---|---|---|
| v4.5 · Node 22.24.0 | 74 | 72 | 0 | 2 | `v4.5_full_suite_node22.log` |
| v4.5 · Node 20.20.2 | 74 | 72 | 0 | 2 | `v4.5_full_suite_node20.log` |
| v4.5 · Node 18.20.8, **giữ** `NODE_PATH` có Playwright 1.63 toàn cục, đã `npm ci` (1.61.1 cục bộ) | 74 | 72 | 0 | 2 | `v4.5_full_suite_node18_with-pinned-node_modules.log` |
| Test unit v4.5 trên code v4.4 | 26 | 24 | **2** (F2, N1) | 0 | `v4.4_with_v4.5_tests.log` |
| Kiểm chứng N1 (cài + khởi động server, 3 Node + đối chứng) | — | 3/3 lên | đối chứng thoát đúng | — | `n1_playwright_pin_node18-20-22.log` |

- Trên v4.4, cùng môi trường Node 18 đó làm file e2e dừng hẳn. Với bản ghim ở v4.5, file chạy đủ.
- 2 test SKIP ở mọi phiên bản (trình duyệt: không có Chromium/`OPENDUET_BROWSER_PATH`; sandbox: không có bubblewrap). Không tính là PASS.
- Node 18/20/22 chạy cục bộ bằng binary chính thức (đã kiểm SHA256), **không phải CI GitHub** (chưa push).

## Giới hạn đã biết khi phát hành
- **O8, search:** RAM đã bị chặn theo trang (F3), nhưng **thời gian và I/O mỗi lần gọi vẫn là O(kích thước repo)**. Mỗi offset mới phải quét lại từ đầu, và search vẫn chạy đồng bộ. DEFERRED.
- **O7:** `OPENDUET_SEARCH_MAX_FILE_BYTES` vẫn tắt mặc định (PROPOSED).

## Finding còn mở
| # | Nội dung | Trạng thái |
|---|---|---|
| O1/O2 | Test trình duyệt và sandbox | SKIP (không cài Chromium / bubblewrap theo quyết định của bạn) |
| O3 | CI GitHub | Chưa chạy (chưa push) |
| O4 | Test Anthropic thật | DEFERRED |
| O5 | TOCTOU symlink | DEFERRED |
| O6 | SSE nhiều dòng `data:` | DEFERRED |
| O7 | Giá trị `OPENDUET_SEARCH_MAX_FILE_BYTES` | PROPOSED, chưa đặt |
| O8 | Search: thời gian/I/O O(repo) mỗi offset, đồng bộ | DEFERRED |
| O9 | Lọc bí mật theo mẫu | Giới hạn đã biết |
| O10 | Chạy Chromium thật với playwright 1.61.1 | Chưa kiểm (không tải Chromium) |

## File đã đổi
`redact.js`, `package.json` (3.5.5, `optionalDependencies`, `install:browser`), `package-lock.json` (mới), `README.md`, `test/hardening.test.js`. Diff: `v4.4-to-v4.5.diff`. Script kiểm chứng N1 (không nằm trong app): `v4.5-evidence/verify-n1.sh`.

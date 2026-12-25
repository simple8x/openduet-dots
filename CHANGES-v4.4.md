# OpenDuet Dots v4.4 (3.5.4): 3 finding từ review GPT của v4.3

Phạm vi: chỉ F1, F2, F3 như yêu cầu. Không đổi kiến trúc, chưa push hay deploy. Test và bằng chứng v4.1–v4.3 giữ nguyên.

## F1: output agent CLI và log test trên UI và thông báo: CONFIRMED-FIXED
Lọc ở **ranh giới hiển thị**, không lọc chỗ lưu, nên bản gốc vẫn còn phía server:
| Đường ra trình duyệt | v4.4 |
|---|---|
| SSE `step_output` (log trực tiếp của agent CLI, agent API, lệnh test) | `scrubSecrets` |
| `GET /api/runs/:id/steps/:id` (xem log bước) | `scrubSecrets` |
| `run.summary` trong `/api/state` và SSE `run` (vd lấy từ output của Reviewer) | `scrubSecrets` trong `publicRun` |
| Tin nhắn không phải của người dùng (câu trả lời agent, báo lỗi, điểm danh repo…) trong `/api/state` và SSE `message`; **thông báo Android lấy từ đây** | `scrubSecrets` trong `publicMessage` |

- **Bản gốc ở đâu:** `data/state.json` (quyền 0600, bị che khỏi agent trong sandbox), không API nào trả về nguyên văn. Prompt Fixer vẫn nhận bản đã lọc (từ v4.3).
- **Không lọc, có chủ đích:**
  - Chữ người dùng tự gõ: tin nhắn của họ, `goal`/`title` của run, `testCmd`/`setupCmd`, cấu hình Dot.
  - Diff (là chính mã nguồn của repo; che sẽ làm review Merge sai lệch).
- **Test tích hợp (e2e, server thật):** Planner giả in lại prompt có `OPENAI_API_KEY=sk-…`; lệnh test in `GITHUB_TOKEN=ghp_…`, `Authorization: Bearer …`, `password: …`. Kết quả:
  - Log bước, `/api/state` và SSE không còn secret, nhưng vẫn thấy `OPENAI_API_KEY=***` và `FAIL a.test.js:12`.
  - `data/state.json` giữ bản gốc với quyền 0600.

## F2: mở rộng mẫu bí mật: CONFIRMED-FIXED
`scrubSecrets` (và `safeReason`, vốn gọi nó) nhận thêm:
- **Nhãn** (không phân biệt hoa thường, các dạng `a_b`, `a-b`, `aB`): `client_secret`, `refresh_token`, `id_token`, `access_token`, `session_token`, `auth_token`, `x-auth-token`, `private_key`, `secret_key`, `access_key_secret`, cạnh `password`, `passwd`, `secret`, `token`, `api_key`, `authorization`, `x-api-key` sẵn có.
- **Dạng xuất hiện:** `key: v`, `key=v`, JSON `"key": "v"`, YAML; query `?key=v` (thêm `code`, `sig`, `auth`, `pwd`); header `Cookie:`/`Set-Cookie:`; `Authorization: Basic …`.
- **Biến môi trường viết HOA** chứa SECRET/TOKEN/PASSWORD/API_KEY/PRIVATE_KEY/ACCESS_KEY (vd `AWS_SECRET_ACCESS_KEY=`). Có thể che nhầm biến vô hại như `MAX_TOKENS=1000`; mình chấp nhận để thiên về an toàn.
- **Khối PEM `-----BEGIN … PRIVATE KEY-----`,** kể cả khi bị cắt mất dòng END.

Không che nhầm (có test): `Duplicate key: name`, `max_tokens: 1000`, `auth: failed…`, `pwd: /home/…`, đường dẫn, số dòng, commit SHA.

**Giới hạn:** lọc theo mẫu. Bí mật không nhãn và không có tiền tố quen thuộc (vd mật khẩu in trần) vẫn có thể lọt. Đây không phải bảo vệ tuyệt đối.

## F3: bộ nhớ kết quả search: CONFIRMED-FIXED
- Bỏ `found[]` và `hits[]`. `PageCollector` phân trang ngay trong lúc quét: chỉ giữ các dòng của trang đang xem (≤ `PAGE` = 30 000 ký tự) và một bộ đếm. Kết quả của file nhị phân được huỷ bằng mark/rollback.
- Danh sách file bị bỏ qua chỉ giữ tổng số và 10 tên đầu (trước đây giữ mọi tên).
- **Semantics, offset, phân trang:** giống hệt `page()` cũ. Test so từng ký tự với `page()` của v4.3 ở 12 offset trên 200 000 kết quả từ nhiều file, kể cả file nhị phân bị huỷ, offset vượt tổng và dòng dài. Test so toàn bộ của v4.3 (hơn 5 000 kết quả) vẫn PASS.
- **Test bộ nhớ:** file 2 000 000 dòng khớp, chạy trong tiến trình con với `--max-old-space-size=64`:

| Trang | Dòng đầu | Dòng cuối | heapUsed |
|---|---|---|---|
| offset 1 | `big.txt:1: KIM` | `[Còn 1998272 kết quả; gọi lại với offset=1729]` | 9 MB |
| offset 1 500 000 | `big.txt:1500000: KIM` | `[Còn 498573 kết quả; …]` | 10 MB |
| offset 1 999 999 | `big.txt:1999999: KIM` | `big.txt:2000000: KIM` | 10 MB |

  Cùng test đó trên code v4.3 thì V8 **hết bộ nhớ** (log: `v4.3_with_v4.4_unit_tests.log`).
- Không thêm giới hạn số mới. `OPENDUET_SEARCH_MAX_FILE_BYTES` vẫn tắt mặc định (PROPOSED, chờ bạn quyết).

## Kết quả test (log thô trong `v4.4-evidence/`, chép nguyên văn trong REVIEW_FULL-v4.4)
| Chạy | Tổng | PASS | FAIL | SKIP | Log |
|---|---|---|---|---|---|
| v4.4 · Node 22.24.0 | 72 | 70 | 0 | 2 | `v4.4_full_suite_node22.log` |
| v4.4 · Node 20.20.2 (bản chính thức nodejs.org, đã kiểm SHA256) | 72 | 70 | 0 | 2 | `v4.4_full_suite_node20.log` |
| v4.4 · Node 18.20.8, môi trường có sẵn | 36 | 35 | **1** | 0 | `v4.4_full_suite_node18.log` |
| v4.4 · Node 18.20.8, bỏ `NODE_PATH` (giống runner CI sạch) | 72 | 70 | 0 | 2 | `v4.4_full_suite_node18_clean-NODE_PATH.log` |
| Test unit v4.4 trên code v4.3 | 24 | 22 | **2** (F2, F3 hết bộ nhớ) | 0 | `v4.3_with_v4.4_unit_tests.log` |
| Test e2e F1 trên code v4.3 | 1 | 0 | **1** | 0 | `v4.3_with_v4.4_e2e_F1.log` |

- 2 test SKIP ở mọi phiên bản: trình duyệt Dot (thiếu Chromium) và sandbox (thiếu bubblewrap). Không tính là PASS.
- Test so phân trang và test giới hạn 10 tên PASS cả trên v4.3. Đúng thiết kế: semantics không đổi.
- CI "Node 18/20/22": chạy cục bộ bằng binary Node chính thức, **không chạy trên GitHub** (chưa push).

## Phát hiện mới, ngoài phạm vi, chưa sửa
**N1: Node 18 + Playwright mới làm server thoát ngay khi khởi động.**
- **Hiện tượng:** Playwright 1.63 (có sẵn toàn cục ở môi trường này qua `NODE_PATH`) gọi `process.exit(1)` ngay khi `require` trên Node < 20. `try/catch` trong `browser.js` không bắt được lời gọi này, nên server cũng thoát.
- **Bằng chứng:** cùng cơ chế làm file `e2e.test.js` dừng trên Node 18 (`v4.4_full_suite_node18.log`: "Playwright requires Node.js 20 or higher").
- **Ảnh hưởng:** người dùng Node 18 chạy `npm run install:browser` (luôn cài Playwright mới nhất) rồi khởi động server.
- **Lựa chọn, cần bạn quyết:**
  - (a) Chặn `process.exit` trong lúc nạp Playwright và chuyển sang chế độ Preview.
  - (b) Nâng `engines` lên `>=20`.
  - (c) Ghim phiên bản Playwright còn hỗ trợ Node 18.

## Finding còn mở
| # | Nội dung | Trạng thái |
|---|---|---|
| N1 | Node 18 + Playwright mới làm server thoát | MỚI, chờ bạn chọn (a), (b) hoặc (c) |
| O1/O2 | Test trình duyệt và sandbox | SKIP, cần cài Chromium / bubblewrap (bạn chưa đồng ý) |
| O3 | CI trên GitHub | Chưa chạy (chưa push); đã chạy cục bộ Node 18/20/22 như bảng trên |
| O4 | Test Anthropic thật | DEFERRED |
| O5 | TOCTOU symlink | DEFERRED |
| O6 | SSE nhiều dòng `data:` | DEFERRED |
| O7 | Giá trị `OPENDUET_SEARCH_MAX_FILE_BYTES` | PROPOSED, chưa đặt |
| O8 | Search đồng bộ, tổng I/O theo kích thước repo | DEFERRED |
| O9 | Lọc bí mật theo mẫu | Giới hạn đã biết |

## File đã đổi
`redact.js`, `server.js`, `api-agent.js`, `test/hardening.test.js`, `test/e2e.test.js`, `package.json` (3.5.4), `README.md` (tiêu đề). Diff: `v4.3-to-v4.4.diff`.

# OpenDuet Dots v4 (3.5.0) — thay đổi so với v3 (3.4.0)

Giả định: "tiết kiệm token, batch" = (a) ứng dụng gọi LLM tốn ít token hơn và gom việc độc lập thành lô, (b) không đổi hành vi người dùng đang dựa vào. Mọi provider trong test đều là mock, không gọi mạng thật.

## Lỗi đã sửa
| # | Mức | Lỗi | Sửa | Test hồi quy |
|---|---|---|---|---|
| F1 | CAO | CSRF: cookie `SameSite=Lax` vẫn được gửi từ trang same-site (vd cổng khác trên cùng IP/host Tailscale). Form POST `text/plain` hoặc `fetch` no-cors không cần preflight → tạo Dot với `testCmd` tuỳ ý / approve / merge / discard. Có thể chạy lệnh trên máy. | Chặn yêu cầu ghi (`POST/PUT/PATCH/DELETE` dưới `/api/`) khi `Sec-Fetch-Site` khác `same-origin`/`none`; trình duyệt không gửi header đó thì so `Origin` với `Host` hoặc `X-Forwarded-Host`. Client không phải trình duyệt (không có Origin) không đổi. GET không đổi. | `CSRF: ...` (e2e) |
| F2 | TRUNG BÌNH | Research: một nhánh ném lỗi (key bị xoá, lỗi thư mục) làm `Promise.all` reject → cả run "failed" trong khi các nhánh khác vẫn chạy ngầm, tốn token, kết quả bị bỏ. | Chạy nhánh bằng `runBatch` (batch.js): lỗi cô lập từng nhánh, chờ đủ các nhánh, nhánh lỗi được báo trong bản tổng hợp. | `research: nhánh ném lỗi bị cô lập...` |
| F3 | TRUNG BÌNH | Bước gặp lỗi bất ngờ (exception trong `performStep`) treo mãi ở trạng thái `running` trên UI. | `runStep` bắt lỗi, đặt `failed` (hoặc `stopped`), ghi lỗi vào log bước rồi ném tiếp. | như trên (`stepB.status === 'failed'`) |
| F4 | TRUNG BÌNH | `npm test` (`node --test test/`) hỏng trên Node ≥ 21 (thư mục bị hiểu là file → MODULE_NOT_FOUND, báo 1 fail). | `node --test` (tự tìm `test/**`, chạy được Node 18–22). | chạy `npm test` |
| F5 | THẤP | SSE: dòng `data:` cuối không có xuống dòng bị bỏ → mất `stop_reason` → "Stream kết thúc sớm" → gửi lại request (tốn token). | Xử lý nốt phần đệm khi stream kết thúc. | `stream SSE: dòng data cuối...` |
| F6 | THẤP | Body > 2 MB: trả 413 nhưng vẫn đọc tiếp phần còn lại (có thể vô hạn, tốn băng thông). | Ngừng đọc, trả 413 kèm `Connection: close`, đóng socket sau khi gửi. | `body quá lớn: trả 413...` (e2e) |

## Tối ưu token và batch
| # | Thay đổi | Mặc định |
|---|---|---|
| O1 | Công cụ `read_files` cho agent API: đọc nhiều file trong 1 lượt. Mỗi file kiểm tra quyền riêng (ngoài repo, `.git`, `.env`, `.gitignore`, symlink) như `read_file`; file lỗi chỉ trả lỗi ở mục đó; giữ thứ tự; trùng đường dẫn bị gộp; tổng nội dung chặn bởi `PAGE` (30 000 ký tự, chia đều). | Bật. Tối đa 20 file/lần (**PROPOSED**, chưa có số liệu thực tế; chỉ là trần cho một lần gọi, không phải giới hạn bảo mật). |
| O2 | System prompt nhắc gọi các thao tác độc lập cùng một lượt (nhiều tool call song song / `read_files`). | Bật. |
| O3 | Research: phát hiện được sắp theo (vòng, thứ tự nhánh) thay vì thứ tự xong → prompt tổng hợp ổn định, cache prompt phía provider dùng lại được khi chạy tiếp. | Bật. |
| O4 | Rút gọn kết quả công cụ cũ khi lịch sử vượt `OPENDUET_API_HISTORY_CHARS` (không bao giờ chạm lượt mới nhất hay nội dung/chữ ký của model). | **Tắt** (hành vi cũ). Ngưỡng do chủ hệ thống chọn: đổi lại sẽ mất cache prompt ở đoạn bị rút gọn. |
| O5 | `batch.js` `runBatch(items, worker, {limit, signal})`: thứ tự đầu vào, lỗi cô lập, giới hạn song song, huỷ thì không nhận việc mới. | Dùng cho research (giới hạn toàn cục vẫn là `OPENDUET_MAX_CONCURRENT`). |

## Kết quả test batch (mock provider)
- Đúng kết quả từng phần tử, lỗi cô lập (`../outside.txt`, file thiếu, `.env` → lỗi riêng; `a`, `b` vẫn đọc được; không lộ `SECRET`), giữ thứ tự: PASS.
- Giới hạn song song: `runBatch` limit 3 → đỉnh đúng 3; research 4 nhánh với `OPENDUET_MAX_CONCURRENT=2` → đỉnh đúng 2, trả hết suất: PASS.
- Nhiều tool call độc lập trong 1 lượt: đúng `tool_call_id`, đúng thứ tự, call JSON hỏng không kéo call khác: PASS.
- Tiết kiệm token, đọc 3 file (~3 KB mỗi file):

| Cách | Request | Token vào (mock ≈ byte/4) | Byte gửi |
|---|---|---|---|
| 3 lượt `read_file` | 4 | 6 872 | 27 482 |
| 1 lượt `read_files` | 2 | 3 358 | 13 428 |
| **Chênh lệch (kịch bản mock)** | −50% | −51% | −51% |

- Rút gọn lịch sử (O4, ngưỡng thử 4 000 ký tự, chỉ trong test): token vào 6 872 → 4 689 (−32%).
- Đây là kịch bản mock lập trình sẵn (model giả chọn read_files), **không phải benchmark model thật**: chưa chứng minh model thật sẽ tự chọn read_files, và token ở mock ước lượng theo byte.

## Test
- Trước (v3): `npm test` trên Node 22 → 1 test, 1 fail (lỗi F4). Chạy thẳng `test/e2e.test.js`: 33 test, 31 pass, 2 skip, 0 fail.
- Sau (v4): `npm test` → 46 test, 44 pass, 2 skip, 0 fail (thêm 11 test batch/API + 2 test e2e).
- Kiểm tra ngược: chạy test mới trên code v3 → 8/8 test hồi quy FAIL (read_files ×3, rút gọn, research, SSE, CSRF, 413), xác nhận test bắt được lỗi.
- 2 test vẫn SKIP như v3: trình duyệt Dot (cần Playwright) và sandbox (cần bubblewrap) — chưa kiểm được ở môi trường này.

## Còn UNKNOWN / chưa làm
- `anthropic-version: 2026-10-21` và `cache_control` cấp request: review độc lập xác nhận đúng theo tài liệu Anthropic; vẫn chưa test với API thật (xem CHANGES-v4.1.md).
- CSRF sau reverse proxy: nếu proxy đổi `Host` mà không gửi `X-Forwarded-Host` VÀ trình duyệt không gửi `Sec-Fetch-Site` (trình duyệt rất cũ), yêu cầu ghi hợp lệ sẽ bị 403. Chrome Android/desktop hiện đại đều gửi `Sec-Fetch-Site`.
- Không đổi: sandbox, browser.js, UI (public/). Chưa rà soát sâu browser.js và app.js.

# CHANGES v5.0.0 (bản mới, đặt cạnh v4.8.1 và v4.9)

**Kết luận: CONDITIONAL PASS.** 81 test trên Node 18.20.8, 20.20.2 và 22.24.0: mỗi bản 78 pass, 0 fail, 3 skip. Điều kiện còn lại:
- Test sandbox cần cài bubblewrap. Theo chỉ thị, không cài trên VPS hiện tại.
- Giao diện chưa được thử bằng trình duyệt thật. Đã có kiểm tra cú pháp; chỉ API được test hộp đen.
- 6 quyết định của chủ hệ thống đang để PROPOSED/UNKNOWN (cuối file).

Không commit, không push, không PR, không deploy. v4.8.1 (working tree trong clone) và v4.9 (`/tmp/od/v49`) giữ nguyên.

## Vì sao làm bản mới
Bạn yêu cầu áp dụng triết lý thiết kế, không phải gắn thêm tính năng. v4.9 đã thử gắn vào v4 và cho thấy vấn đề nằm ở khung sản phẩm:

| | v4 | Dots / Claude Duet / DeskDive |
|---|---|---|
| Trung tâm | Kênh chat (Dot) + run | Việc (task) + một người điều phối |
| Ai lái | Bạn bấm từng run trong từng kênh | Bạn giao mục tiêu; agent tự đi tới chỗ cần bạn |
| Chỗ cần bạn | Rải rác theo kênh, nhiều nút | Một danh sách; mỗi việc một câu hỏi kèm đề xuất |

Chi tiết: `ARCHITECTURE-v5.md`, gồm 12 nguyên lý, mỗi nguyên lý một cơ chế và một file.

## Giữ lại và bỏ đi
**Giữ nguyên byte** (sha256 trùng `/tmp/od/v49`): `orchestrator.js`, `api-agent.js`, `redact.js`, `sandbox.js`, `batch.js`.
- So với v4.8.1, chỉ `orchestrator.js` khác. Phần khác là phần engine của v4.9: vân tay nhánh `worktreeTree`, `assertFresh`, `run.evidence`, `idle()`.
- Phần xác thực của server được port nguyên: PIN, phiên HMAC, CSRF, 413, chống dò PIN.

**Bỏ:**
- `browser.js` và Playwright: trình duyệt preview không phải công cụ của agent. Hai test về Playwright bị skip kèm lý do.
- `scheduler.js`: thay bằng `core/proactive.js`.
- `duet.js`: các ý được dựng lại trong `core/`.
- Kênh Dot.
- `OPENDUET_TRUST_LOCAL`: agent chạy cùng máy, nên tin mọi tiến trình cục bộ thì agent tự trả lời câu hỏi hoặc tự viết luật được. Có test.

## File mới
| File | Vai trò |
|---|---|
| `core/tasks.js` | Task 5 trạng thái. Câu hỏi kèm đề xuất tính từ sự thật đo được (test có chạy, review có lỗi, có phải mô phỏng). Brief |
| `core/gate.js` | 5 loại hành động. Luật Chặn > Hỏi > Cho phép. Luật cứng: outbound không tự làm; việc theo lịch chỉ `local`; gợi ý check-in chỉ đọc. Kiểm phạm vi (repo, thư mục, nhánh gốc) |
| `core/worker.js` | Nối task với engine. Mọi hiệu ứng qua Gate. Câu hỏi gắn `questionId` và vân tay nhánh: trả lời câu cũ thì `stale_question`, nhánh đổi thì `stale_target` kèm câu hỏi mới. Tự merge chỉ khi luật cho phép và đủ bằng chứng. Bỏ khỏi câu hỏi lựa chọn bị luật chặn |
| `core/memory.js` | Mục tiêu và luật chỉ từ lời bạn. 👍/👎 thành giả thuyết, không vào brief của agent và không đổi luật cho tới khi bạn xác nhận. Agent không ghi bộ nhớ (`appendMemory` thành no-op) |
| `core/journal.js` | Nhật ký append-only, chỉ trường cố định, seq liên tục qua khởi động lại. Idempotency |
| `core/coordinator.js` | Một chat. Cú pháp rõ ràng (`?`, `/research`, `/fix`, `@repo`, `#task`). Tiếp nối việc theo trạng thái |
| `core/proactive.js` | Check-in, brief, việc theo lịch, theo giờ bạn đặt. Không đặt = không chạy. Đổi giờ không kích hoạt ngay mốc đã qua |
| `core/connectors.js` | Connector `git` và `github` (`gh`), chỉ đọc, chạy trong sandbox |
| `server.js` | API mới (`/api/chat`, `/api/tasks/:id/{answer,stop,resume,accept,dismiss,feedback,diff,log}`, `/api/memory/*`, `/api/journal`, `/api/stop_all`, `/api/checkin`, `/api/brief`, `/api/repos`, `/api/settings`). Chat chỉ nhận một dòng khi việc tới chỗ cần bạn hoặc xong. Tắt server thì việc dở thành "đã dừng", chạy tiếp được |
| `public/*` | Giao diện mới: chat bên trái; bảng Việc (Cần bạn, Đang làm, Gợi ý, Đã dừng, Xong); các tab Bộ nhớ, Nhật ký, Cài đặt. Dữ liệu chỉ gán bằng textContent; có CSP |
| `test/v5-core.test.js` | 11 test đơn vị |
| `test/v5-e2e.test.js` | 10 test hộp đen: server thật, agent giả, `gh` giả, repo git thật |
| `scripts/check.sh` | Lệnh kiểm tra gộp, chỉ in lỗi |

## Bằng chứng (`v5-evidence/`)
- `test-v18.20.8.tap`, `test-v20.20.2.tap`, `test-v22.24.0.tap`: mỗi bản 81 test, 78 pass, 0 fail, 3 skip. Ba skip:
  - sandbox: cần bubblewrap;
  - hai test Playwright: v5 bỏ trình duyệt.
- `engine-sha256.txt`: engine trùng byte với v4.9.
- `v4.8.1-to-v5-orchestrator.diff`: phần engine khác v4.8.1.

Các test e2e chứng minh từng nguyên lý:
- Việc trong nhánh cô lập không hỏi duyệt kế hoạch. Thư mục không phải git thì hỏi trước khi sửa.
- Câu hỏi cũ bị từ chối. Nhánh bị sửa tay sau review thì không merge được; nhận câu hỏi mới chỉ còn Sửa tiếp / Huỷ.
- Luật `shared=allow` cho tự merge khi test xanh. Luật Chặn thắng Cho phép. Lựa chọn bị chặn không xuất hiện trong câu hỏi.
- `outbound=allow` bị từ chối. PR chỉ chạy khi bạn chọn; trước đó `gh` không được gọi.
- Check-in không ghi gì vào repo. Không gợi trùng. Gợi ý đã bỏ không quay lại khi tín hiệu chưa đổi; tín hiệu đổi thì gợi lại.
- Nhận gợi ý thì việc chuyển thành việc bạn giao.
- Phản hồi không tạo luật.
- Idempotency: phát lại, xung đột, khoá sai.
- Dừng tất cả chặn việc mới và check-in.
- Khởi động lại: journal giữ seq; việc dở chạy tiếp được.
- Journal không chứa nội dung tin nhắn.
- Không truyền `OPENDUET_*` xuống tiến trình con.
- `OPENDUET_TRUST_LOCAL` không mở được API.

## Chưa kiểm hoặc chưa làm (lý do)
- **Kiểm phạm vi trong Gate:** đã test ở mức đơn vị. Trong luồng bình thường, engine đã gắn run với repo, thư mục và nhánh từ lúc tạo, nên đây là lớp phòng thủ thêm. Chưa có kịch bản e2e tự nhiên làm nó bật.
- **Việc theo lịch chạy thật theo giờ:** chưa có e2e vì nhịp kiểm lịch là 30 giây (kế thừa v4). Đã test đơn vị `Proactive.tick` và luật cứng `unattended`.
- **Email, lịch, Slack; model trong coordinator; nút xác nhận cục bộ kiểu DeskDive:** lý do trong `ARCHITECTURE-v5.md`, mục "Không làm".
- **Chuyển dữ liệu từ v4 (Dot, run cũ):** chưa có công cụ. v5 dùng `data/` riêng của thư mục mình.

## Quyết định chờ chủ hệ thống (không tự đặt mặc định)
1. **Điều kiện tự merge** (PROPOSED): luật `shared=allow`, và cả bốn điều sau: test thật xanh, review chạy xong, không phải mô phỏng, có vân tay nhánh.
2. **Việc theo lịch** (PROPOSED, luật cứng): chỉ làm `local`; merge, sửa thẳng thư mục và PR luôn chờ bạn.
3. **Định dạng Idempotency-Key** (PROPOSED): `[A-Za-z0-9_-]{8,128}`.
4. **Giữ lại bao lâu** (UNKNOWN, hiện tại giữ vô hạn): journal, chat, bảng idempotency.
5. **Múi giờ cho check-in, brief, lịch** (UNKNOWN): hiện theo giờ hệ thống của VPS. Cần bạn xác nhận VPS chạy giờ Asia/Saigon hay cần thêm cài đặt múi giờ.
6. **Timeout cho lệnh `gh` của connector** (UNKNOWN): hiện không có. Check-in không chạy chồng và dừng được bằng Dừng tất cả.

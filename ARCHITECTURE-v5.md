# OpenDuet v5: kiến trúc thiết kế từ triết lý Dots / Claude Duet / DeskDive

## Vì sao làm bản mới
v4 lấy **chat theo kênh (Dot) + run** làm trung tâm: mỗi tin nhắn sinh một run, người dùng phải lái từng run trong từng kênh, trạng thái chờ duyệt rải rác theo kênh. Ba sản phẩm tham chiếu lấy **việc (task) + một người điều phối + luật + bộ nhớ** làm trung tâm:

- Người dùng giao **mục tiêu**, không giao từng bước.
- Một danh sách việc chung cho biết việc nào đang chạy, việc nào cần mình.
- Agent hỏi ít, nhưng hỏi thì kèm đề xuất.
- Luật nằm ngoài model.
- Việc nền chỉ đọc và chỉ gợi ý.
- Hành động có hậu quả cần bằng chứng mới.

Gắn thêm các thứ đó vào v4 (đã thử ở v4.9) vẫn để chat/run làm khung, nên v5 dựng lại lớp sản phẩm.

**Giữ lại từ v4.8.1** (đã kiểm chứng qua 8 vòng review), không sửa:
- `orchestrator.js`: pipeline Planner → Coder → Tester/Fixer → Reviewer, worktree cô lập, vân tay nhánh `worktreeTree`.
- `api-agent.js`: công cụ file có chống race O5, giới hạn đọc và tìm.
- `redact.js`, `sandbox.js` (bubblewrap), `batch.js`.
- Phần xác thực của server: PIN, phiên ký HMAC, chống CSRF, giới hạn body, chống dò PIN.

Phần thực thi trở thành **một worker** do lớp task điều khiển.

## Mô hình
```
Bạn ──chat──▶ Coordinator ──tạo/điều phối──▶ Task (một danh sách chung)
                 │                              │
                 │                         Worker (engine v4: worktree, agent, test, review)
                 │                              │ mọi hành động có hậu quả
                 ▼                              ▼
              Memory ◀── chỉ lời của bạn ──   Gate (luật + luật cứng + phạm vi + bằng chứng mới)
                                                │
Proactive (check-in, brief) ── chỉ đọc ──▶ Gợi ý (task "proposed")      Journal (sự kiện, không nội dung)
```

## Nguyên lý → cơ chế

| # | Nguyên lý (nguồn) | Cơ chế trong v5 | File |
|---|---|---|---|
| 1 | Một agent bền bỉ, giao mục tiêu, nó tự làm nhiều bước (Dots "take a project and run with it"; Duet "hand it objectives") | Một **Coordinator** cho toàn hệ thống (không có kênh riêng): tin nhắn → task có `objective`; worker tự lập kế hoạch, code, test, review trong worktree, không hỏi từng bước | `core/coordinator.js`, `core/worker.js` |
| 2 | Chat để bàn, Tasks để theo dõi; trạng thái rõ (Duet Tasks) | **Task** 5 trạng thái: `proposed` (gợi ý), `working`, `needs_you`, `stopped`, `done`; có checklist bước, cập nhật, kết quả; chat chỉ có một dòng xác nhận và một báo cáo ngắn | `core/tasks.js` |
| 3 | Hỏi ít, hỏi thì kèm đề xuất (Duet) | Mỗi `needs_you` có **một câu hỏi**: lựa chọn, đề xuất, lý do, tính từ sự thật đo được. Việc đảo ngược được trong phạm vi bạn giao (code trong worktree, test trong sandbox) không hỏi | `core/tasks.js`, `core/worker.js` |
| 4 | Luật ngoài model: Cho phép/Hỏi/Chặn, luật an toàn có sẵn luôn thắng (Dots Custom Rules; Duet standing rules; DeskDive PolicyGate `Deny > Review > Pass`) | **Gate** phân loại hành động: `read`, `local` (đảo ngược được), `shared` (merge vào nhánh gốc, sửa thẳng thư mục), `outbound` (push/PR), `destructive` (huỷ nhánh còn code). Luật của bạn theo từng loại; luật cứng: outbound không bao giờ tự làm, việc không người giám sát không bao giờ tự làm gì ngoài read/local, mọi hiệu ứng phải nằm trong phạm vi task | `core/gate.js` |
| 5 | Bằng chứng mới cho mỗi hiệu ứng; xác nhận gắn với đúng lần review (DeskDive fresh evidence, `stale_target`, review_id) | Câu hỏi duyệt mang `questionId` + vân tay nhánh lúc hỏi. Trả lời câu hỏi cũ hoặc nhánh đã đổi bị từ chối (`stale_question` / `stale_target`) và hỏi lại. Merge/PR luôn kiểm vân tay | `core/worker.js` |
| 6 | Kiểm tra hành động khớp yêu cầu (Duet classifier; Dots automated review) | **Kiểm tra phạm vi** cục bộ: mỗi task ghi repo và nhánh gốc lúc tạo; Gate từ chối hiệu ứng ngoài phạm vi (`out_of_scope`). Không dùng model: quyết định đoán trước được, test được | `core/gate.js` |
| 7 | Chủ động nhưng việc nền chỉ đọc (Dots proactive research read-only; Duet check-ins, morning brief) | **Proactive**: check-in theo giờ bạn đặt, chỉ đọc qua connector (git cục bộ, GitHub qua `gh`), mỗi phát hiện thành **gợi ý** (`proposed`), không tự chạy. Brief theo giờ bạn đặt. Không đặt giờ = không chạy | `core/proactive.js`, `core/connectors.js` |
| 8 | Bộ nhớ: mục tiêu và luật chỉ từ lời bạn; suy luận là giả thuyết; bộ nhớ không phải quyền (Duet memory; Dots learn from feedback) | **Memory** có kiểu: `goals`, `rules` (chỉ tạo qua API với lời của bạn), `facts` có `source` `user`/`inferred`. Phản ứng 👍/👎 ghi thành `inferred`, không bao giờ đổi Gate; bạn xác nhận thì mới thành fact. Brief của worker chỉ mang goals, rules, facts đã xác nhận | `core/memory.js` |
| 9 | Thấy được agent làm gì, kể cả việc nền (Dots Activity View; DeskDive SessionEventStream, privacy exclusions) | **Journal** append-only, `seq` liên tục qua khởi động lại, đọc tiếp bằng con trỏ, chỉ trường cố định (không prompt, output, tin nhắn, đường dẫn) | `core/journal.js` |
| 10 | Người dùng chen ngang / dừng khẩn (DeskDive emergency stop; Duet take over) | **Dừng tất cả**: dừng mọi worker, task `working` → `stopped`, tạm dừng proactive (giữ qua khởi động lại). Mỗi task có Dừng / Chạy tiếp / Huỷ | `server.js`, `core/worker.js` |
| 11 | Thao tác lặp lại không gây hậu quả lặp lại (DeskDive idempotency) | `Idempotency-Key` cho mọi lệnh ghi; cùng khoá + cùng lệnh trả kết quả cũ | `core/journal.js`, `server.js` |
| 12 | Cục bộ trước, model chỉ để quyết định (DeskDive local-first) | Coordinator, Gate, đề xuất, brief, check-in đều là kiểm tra cục bộ, không gọi model. Model chỉ chạy trong worker | toàn bộ `core/` |

## Không làm trong v5 (lý do cụ thể)
- **Email, lịch, Slack/Teams** (Dots, Duet): sản phẩm này là orchestrator code trên VPS. Đã có interface `Connector` (đọc mặc định, ghi phải qua Gate dạng `outbound`); connector đi kèm là git và GitHub.
- **Coordinator dùng model để hiểu tin nhắn**: v5 dùng cú pháp rõ ràng (`#task`, `?`, `/research`, `@repo`) để quyết định đoán trước được và không tốn token; có thể thêm sau mà không đổi Task/Gate.
- **Trình duyệt agent** (v4 có tab preview): không phải công cụ của agent, bỏ khỏi v5. Agent CLI (Claude Code, Codex) tự có công cụ web.
- **Nút xác nhận chỉ trên máy cục bộ** (DeskDive): v5 điều khiển qua mạng. Thay bằng câu hỏi gắn `questionId` + vân tay nhánh, nên không thể tái dùng lần xác nhận cũ.

## Giá trị số
v5 không thêm mặc định số nào. Giờ check-in, giờ brief, giới hạn và timeout đều do bạn đặt; không đặt = tắt. Giới hạn kế thừa từ v4.8.1 (4096 byte đường dẫn, 20 file mỗi lần đọc, các biến `OPENDUET_*_MAX_FILE_BYTES`, `OPENDUET_STEP_TIMEOUT_SEC`) giữ nguyên như đã chốt.

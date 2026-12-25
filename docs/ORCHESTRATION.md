# Orchestration: gap analysis và thiết kế (2026-12-25)

Nhãn: CONFIRMED = đã chạy/đọc source để kiểm. PROPOSED = chờ chủ hệ thống. UNKNOWN / BLOCKED = chưa có bằng chứng.

## 1. Triết lý lấy từ Dots, Claude Duet, Skydive
Chỉ dùng tài liệu công khai và báo chí. Không biết và không đoán cách chúng cài đặt bên trong.

| Triết lý | Nguồn công khai | Trong bản này |
|---|---|---|
| Nhắn như nhắn cho người, một luồng, không chọn chế độ | Duet (claude.com/duet) | Bỏ ô chọn chế độ. `dot.js` DotMind tự chọn trả lời, mở việc, lái việc hay hỏi lại. Lệnh `/` vẫn dùng được |
| Tab Việc; nhắn khi xong hoặc cần quyết; chỉ người dùng đóng việc | Duet (9to5mac dẫn trang hỗ trợ) | Tab **Việc**: Cần bạn / Đang chạy / Chờ bạn đóng |
| Cho phép / hỏi / chặn, có phần không hạ được | Dots Custom Rules | `gate.js`: `base` và `floor` cho từng loại hành động, luật riêng mỗi Dot |
| Kiểm tra hành động nằm ngoài model | Duet, Dots Auto-review | Loại hành động do code suy từ trang. Auto-review là lượt agent riêng, không thấy nội dung trang, chỉ siết được |
| Hiện đúng hành động, nơi đến, toàn bộ nội dung rồi mới hỏi | Duet | Thẻ duyệt kèm giá trị form, gắn digest, dùng một lần. Form đổi sau khi duyệt thì không bấm |
| Mật khẩu người tự nhập, model không thấy | Dots, Duet | Mức `takeover`: Dot dừng và ngừng nhìn, người gõ, giá trị bị ẩn |
| Trình duyệt chỉ nhận lệnh cố định, không đọc cookie | Duet | `open click type select press scroll back`, không có lệnh chạy script |
| Bị chặn thì báo phần còn dở, không đi vòng | Dots | Lý do chặn được trả lại cho Dot đúng một lần để nói với người dùng |
| Chủ động nhưng chỉ đọc | Dots | Lịch `checkin`: im lặng nếu không cần, chỉ đề xuất, bấm mới chạy |
| Xem được cả việc chạy nền và lái giữa chừng | Dots Activity View, Duet | Tab **Hoạt động** đọc từ sổ bền; nút **Lái** |
| Nhìn liên tục, người luôn được ưu tiên | Skydive | Hình trực tiếp cho người xem; chạm vào hình là giành quyền; tin nhắn mới huỷ lượt nghĩ cũ |

**Khác Skydive một cách có chủ ý:** model ở đây nhận danh sách phần tử của trang mỗi lượt, không nhận video. CLI và API đang nối không nhận luồng video. Bù lại, ngay trước khi thao tác, code nhìn lại phần tử và form; đổi thì bỏ thao tác. Tốc độ thời gian thực: không có.

### Mức mặc định, PROPOSED, chờ chủ hệ thống chốt
Xem `KINDS` trong `gate.js`. Đáng xem nhất: mở việc sửa repo là `allow` (vì còn bước duyệt kế hoạch và merge); bấm nút là `review`; gửi/trả tiền/xoá là `ask`; mật khẩu là `takeover`. Vòng lặp trình duyệt chưa có trần số bước: chỉ dừng khi xong, kẹt, hết ngân sách token hoặc bạn bấm Dừng. Cần số liệu số bước thật của vài việc điển hình để chốt trần.

### Giới hạn của phần này
- Danh sách chữ rủi ro (gửi, xoá, mua…) không thể đủ. Nút lạ dựa vào Auto-review, mà Auto-review là LLM nên có thể sai. Nhãn nút do trang đặt nên trang có thể nói dối.
- Tên miền công khai trỏ DNS về mạng nội bộ không bị nhận ra. Redirect vào mạng nội bộ bị phát hiện sau khi request đầu đã đi. WebSocket không bị lọc.
- Chỉ nhìn khung chính của trang, không nhìn iframe.
- Trình duyệt và agent chạy cùng máy với server, chưa có máy ảo riêng như Duet/Dots.
- Agent CLI có công cụ riêng (Claude Code, Codex…) không đi qua Gate cho từng lệnh bên trong nó; ranh giới của chúng là quyền chỉ đọc/ghi của CLI, worktree và sandbox.

## 2. Audit AIOS (chỉ đọc, không sửa file nào)
Bản xem: `main` e0eabdd và nhánh mới nhất `handoff/aios-cbc1659`.
Test chạy lại tại chỗ: main 1236 passed / 24 skipped; cbc1659 2131 passed / 25 skipped / 2 xfailed. Đây là bằng chứng hồi quy, không phải bằng chứng an toàn.

| # | Gap | Bằng chứng | Trạng thái | Đề xuất |
|---|---|---|---|---|
| G1 | L4 chưa có graph engine | `docs/SIX_LAYER_ARCHITECTURE.md` ghi NOT IMPLEMENTED; `core/orchestrator.py` ở cbc1659 không có DAG | CONFIRMED | Giữ quyết định đã duyệt: L4 là substrate ngoài. Dots v5 là ứng viên |
| G2 | Đường governed không có ai gọi | `run_governed_execution` chỉ được import trong `tests/` ở cả hai bản | CONFIRMED | Ưu tiên cao nhất sau trust model: nối một workload thật đi qua nó |
| G3 | `core/delegation.py`, `worker_lifecycle`, `advisory_gate`, `adversarial_verification`, `skill_router` không có module chạy thật nào dùng | Dò import trên cả hai bản; `tests/` là nơi dùng duy nhất | CONFIRMED (import tĩnh) | Nối vào G2 hoặc ghi rõ là chưa dùng |
| G4 | Logic domain nằm trong lõi | `core/pcb_eda.py` | CONFIRMED | Chuyển sang `adapters/pcb_eda`, giữ test |
| G5 | L2 giữ khoá ký receipt ở 3 file | `contracts/ARCHITECTURE_BASELINE.json` | BLOCKED (F-03/F-04) | Chờ bạn chọn trust model. Strict gate xanh chỉ vì 3 mục này nằm trong baseline |
| G6 | Resume chạy lại provider | `core/runtime.py::resume_attempt` trên main nay chỉ gọi `reconcile` | Đã sửa trên main | `docs/SIX_LAYER_BOUNDARY_AUDIT.md` còn ghi PR #167 chưa merge: tài liệu STALE |
| G7 | Bằng chứng OS-level (cgroup, cô lập UID) | Test tương ứng bị skip | BLOCKED | Cần VM Linux riêng |

Thứ tự đề xuất: G5 (bạn quyết) → G2 → G4 → G6 (tài liệu) → G3. Không cần rewrite.

## 3. Graph (v5)
Trước v5: planner → danh sách phẳng tối đa 5 task → chạy tuần tự trong một worktree; "xong" dựa vào một lệnh test; không có lịch sử bền.

| Lớp | File | Trách nhiệm |
|---|---|---|
| L1/L2 | `orchestrator.js`, `api-agent.js`, `sandbox.js` (có sẵn) | Model, CLI, tiến trình, sandbox |
| L3 | `graph-engine.js` `attempt`, `accept` | Thử → kiểm tra → phản hồi → thử lại có giới hạn |
| L4 | `graph.js` `normalizeGraph`, `derive`, `ready` | DAG, phụ thuộc, song song, gate |
| L5 | `ledger.js` | Sổ chỉ ghi thêm, fsync, chuỗi băm |
| L6 | `graph.js` `authorize`, `outOfScope`, `decide` | Cấp quyền, phán quyết |

Bất biến, mỗi mục có test trong `test/graph.test.js`:
1. Không có phê duyệt khớp digest thì không node nào chạy. Lập lại graph làm mất phê duyệt cũ.
2. Planner không tạo được node chạy lệnh trực tiếp, không tự cấp quyền, và không có loại quyền "external".
3. Coder sửa ngoài phạm vi: bỏ cả lần thử. Node đọc: bỏ mọi thay đổi.
4. Check chạy trên checkout sạch của commit, không tin lời agent. Reviewer chỉ hạ được kết quả.
5. UNKNOWN không thành CONFIRMED. Thiếu công cụ (mã 126/127) là UNKNOWN, không phải lỗi để agent "sửa".
6. Merge/PR chỉ nhận đúng commit đã kiểm tra.
7. Sau crash, hỏi git trước khi ghép; node đã xong không chạy lại.
8. Nhánh của run bị dời ngoài luồng thì dừng.

## 4. Giới hạn đã biết
- Chuỗi băm không có khoá: không chống được kẻ ghi được `data/`. Khoá hoặc neo ngoài: PROPOSED, cùng quyết định với F-03/F-04.
- Worktree tách việc, không phải ranh giới bảo mật. Sandbox không chặn mạng và không che phần còn lại của ổ đĩa. Bất biến 8 phát hiện chứ không ngăn.
- Tác dụng phụ ra mạng của agent không được theo dõi. Node bị ngắt có thể lặp lại phần đó. Không nhận là exactly-once.
- Merge vào nhánh gốc đã đi tiếp: bản ghép cuối đó chưa được kiểm tra lại.
- Một server, một tiến trình.
- Máy tính là một loại việc riêng, chưa dùng được như một node trong graph.
- Chưa chạy với model thật trong đợt này: chất lượng graph do LLM lập là UNKNOWN.

## 5. Dots → AIOS (PROPOSED, chưa viết)
AIOS cấp contract/permit; Dots nhận như một provider qua `SubprocessAdapter`; `effect_id`/`attempt_id` gắn vào sổ của Dots; `reconcile` đọc `/evidence`. Verdict của Dots chỉ là quan sát, AIOS L6 tự phán quyết. BLOCKED bởi G5 vì receipt cần nơi giữ khoá.

## 6. PDF–KiCad
Gói `domains/pdf-kicad`: hai agent trích netlist độc lập → đối chiếu tất định → người chốt → viết schematic → ERC và so netlist xuất từ KiCad.
- CONFIRMED: validator phân biệt đúng/sai trên netlist do `kicad-cli` 7.0.11 thật xuất ra (1 mạch 2 điện trở).
- UNKNOWN: chạy trọn quy trình với PDF thật, và bước ERC (cần KiCad 8+). Chưa có kiểm tra PCB/DRC.
- Hai agent cùng model có thể sai giống nhau. Bộ ECCI ở `simple8x/temp` nên thay một trong hai khi sẵn sàng.

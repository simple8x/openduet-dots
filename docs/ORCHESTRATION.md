# Orchestration: gap analysis và thiết kế (2026-12-25)

Nhãn: CONFIRMED = đã chạy/đọc source để kiểm. PROPOSED = chờ chủ hệ thống. UNKNOWN / BLOCKED = chưa có bằng chứng.

## 1. Danh tính hệ tham chiếu
| Tên trong yêu cầu | Thực tế | Trạng thái |
|---|---|---|
| OpenDuet Dots | Repo của chính bạn (`simple8x/openduet-dots`). Sản phẩm công khai gần tên: OpenAI **Dots**; CopilotKit **OpenDuet** (đã gộp vào OpenBot) và **OpenDots** (bản mẫu) | CONFIRMED |
| Duet | Hiểu là **Claude Duet** của Anthropic (research preview, 21/10/2026). Decagon cũng có sản phẩm tên Duet | Cách hiểu: PROPOSED |
| Skydive | OpenAI, 14/12/2026: giao diện computer-use trong ChatGPT trên macOS | CONFIRMED |

Nguyên lý rút từ tài liệu công khai và báo chí (không suy đoán nội bộ):
| Nguyên lý | Nguồn | Áp dụng ở đây |
|---|---|---|
| Luật cho phép / hỏi / chặn, người xem và lái được việc nền | OpenAI Dots | Duyệt graph theo digest, node `gate`, thẻ graph |
| Phê duyệt và ranh giới credential nằm **ngoài** model | Claude Duet (theo báo chí) | `authorize()` là code thuần, agent không gọi được |
| Người luôn giành lại quyền ngay, có kiểm tra trước hành động nhạy cảm | Skydive | Nút Dừng, chặn Merge khi nhánh đã đổi |
| Phối hợp nhiều dot | OpenAI mới nêu là định hướng, không công bố cơ chế | Tự thiết kế, không gán cho OpenAI |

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

## 3. Dots v5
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
- Computer-use chưa nối vào graph: chưa có ranh giới bảo mật cho nó.
- Chưa chạy với model thật trong đợt này: chất lượng graph do LLM lập là UNKNOWN.

## 5. Dots → AIOS (PROPOSED, chưa viết)
AIOS cấp contract/permit; Dots nhận như một provider qua `SubprocessAdapter`; `effect_id`/`attempt_id` gắn vào sổ của Dots; `reconcile` đọc `/evidence`. Verdict của Dots chỉ là quan sát, AIOS L6 tự phán quyết. BLOCKED bởi G5 vì receipt cần nơi giữ khoá.

## 6. PDF–KiCad
Gói `domains/pdf-kicad`: hai agent trích netlist độc lập → đối chiếu tất định → người chốt → viết schematic → ERC và so netlist xuất từ KiCad.
- CONFIRMED: validator phân biệt đúng/sai trên netlist do `kicad-cli` 7.0.11 thật xuất ra (1 mạch 2 điện trở).
- UNKNOWN: chạy trọn quy trình với PDF thật, và bước ERC (cần KiCad 8+). Chưa có kiểm tra PCB/DRC.
- Hai agent cùng model có thể sai giống nhau. Bộ ECCI ở `simple8x/temp` nên thay một trong hai khi sẵn sàng.

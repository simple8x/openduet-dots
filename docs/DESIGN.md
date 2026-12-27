# Thiết kế: Orchestra

Tài liệu này ánh xạ từng nguyên lý của Dots/Duet (và bản mã nguồn mở của DeepSeek)
thành quyết định cụ thể trong mã. Mỗi mục: nguyên lý -> nơi hiện thực -> hệ quả.

## 0. Nguồn

- OpenNash, "Always-On AI Agents: The Router and Worker Architecture Behind Muse, Dots,
  Duet, and DeepSeek" (2026-11-02):
  https://opennash.com/blog/always-on-ai-agents-router-worker-architecture/
- OpenAI Dots Architecture Blueprint:
  https://codewithnishant.dev/free/openai-devday-2026/
- DeepSeek Super-agent prototype (MIT):
  https://github.com/deepseek-ai/dsh-superagent-prototype
  (tài liệu triết lý docs/000-philosophy.md, prompt admission, mã nguồn src/)

## 1. Triết lý

    Dùng càng ít chú ý của người, và tạo càng nhiều giá trị.

Hệ quả trực tiếp:

1. Agent chỉ hành động khi được yêu cầu, hoặc khi một rule đã viết cho phép.
2. Xác nhận một lần, sau đó im lặng trong lúc làm việc.
3. Chỉ viết lại khi có kết quả, một câu hỏi, hoặc một lỗi.
4. Một câu hỏi mỗi lần. Giới hạn số từ cứng cho mỗi kênh.
5. Mọi quyết định hành động đều kèm ba trích dẫn từ nguồn.
6. Mặc định record-only (observe), chỉ mở auto sau khi con người xem log.

Nơi hiện thực: orchestra/prompts/philosophy.md, orchestra/core/policy.py.

## 2. Hai tầng: router và worker

Nguyên lý: một phiên sống lâu nhận mọi sự kiện và nói chuyện với con người; mỗi
task chạy trong một phiên riêng; chỉ router được trả lời con người.

    +-------------------+   event    +---------------------------+
    | source (chat/mail | ----------> | router (long lived)       |
    | webhook / api)    |             |  - admission              |
    +-------------------+             |  - global memory (Space)  |
                                      |  - dispatch               |
                                      |  - reply to human         |
                                      +-------------+-------------+
                                                    | ticket + mandate (1 txn)
                                                    v
                                      +---------------------------+
                                      | worker (one per task)     |
                                      |  - agent loop + tools     |
                                      |  - own workspace/repo     |
                                      |  - reports to router      |
                                      +-------------+-------------+
                                                    | core actions (không phải agent)
                                                    v
                                      commit -> push -> pull request -> báo người

Quyết định cốt lõi: router KHÔNG có công cụ thực thi. Không phải bằng prompt, mà
bằng cấu trúc: đối tượng RouterTools không có run_command / read_file / write_file
(orchestra/core/tools.py). WorkerTools không có reply_to_human.

Kiểm chứng: tests/test_core.py::TestToolSurfaces.

Hệ quả: tách được mô hình rẻ (router) và mô hình mạnh (worker), không cần cùng nhà
cung cấp — orchestra/core/models.py.

## 3. Admission hai tầng

Nguyên lý: mọi sản phẩm always-on đều phải quyết định cái gì đáng để hành động từ
một luồng tin nhắn nhiễu; DeepSeek dành nhiều prompt nhất cho quyết định này.

Tầng 1 — fast table (không tốn model): phân loại theo người gửi (có trong danh sách
không) và cách nhắc (có nhắc agent không). Sự kiện từ người ngoài danh sách bị loại
ngay, không gọi model. Nơi hiện thực: admission.py::stage1_fast_table.

Tầng 2 — judgement: chỉ phần ứng viên mới tới model. Kết quả phải có ba trích dẫn:

    discussion        - chuyện này là về dự án của chúng ta
    specific_change  - có ai đó muốn một thay đổi cụ thể
    settled_direction - hướng đi đã chốt

Thiếu một trích dẫn -> quyết định bị hạ xuống ignore/defer. Trích dẫn không xuất hiện
trong tin nhắn gốc -> cũng bị hạ. Nơi hiện thực: admission.py::validate.

Trùng yêu cầu trên cùng thread -> bị bỏ qua như trùng (dedupe), không mở task thứ hai.

Chính sách "khi nào KHÔNG hành động" và các ví dụ đã xử lý: docs/ADMISSION-POLICY.md,
orchestra/prompts/admission.md.

## 4. Observe trước, auto sau

Nguyên lý: mọi hành vi chủ động bắt đầu ở chế độ chỉ ghi; xem log "đã thể làm" rồi
mới mở quyền hành động.

Cơ chế: mode = observe | auto. Ở observe, sự kiện được ghi quyết định "observed" và
một mục trong Space/review, không có ticket nào được tạo. Khi người dùng chuyển sang
auto, các sự kiện "observed" được mở lại để hành động — đó là cách người duyệt log.

Nơi hiện thực: router.py::_admit, system.py::set_mode.

## 5. Engine giao dịch + outbox

Nguyên lý: lõi không làm I/O; mỗi lệnh chạy trong một transaction; tác dụng phụ
(tạo worker, push branch, gửi tin nhắn) đi qua outbox bền vững và chỉ chạy sau khi
commit. Một quyết định bị rollback không bao giờ tới tay con người hay remote.

Nơi hiện thực: store.py::Engine.write (BEGIN IMMEDIATE ... COMMIT, rồi flush_outbox),
store.py::flush_outbox (đánh dấu 'sending' trước khi gọi handler để tránh chạy hai
lần khi handler ghi lại; một RLock cho phép worker chạy ở thread riêng).
Kiểm chứng: tests/test_core.py::TestOutbox.

## 6. Pass-through và batching

Nguyên lý: sự kiện đến sau trên một thread đã có chủ sở hữu đi thẳng cho worker,
không đi qua router (giảm ~37% token theo đo của DeepSeek). Nhiều sự kiện đến trong
lúc một lần quyết định đang chạy được gộp vào lượt sau, mỗi thread một lần đánh giá.

Nơi hiện thực: router.py::_pass_through (đưa event vào context của worker, đánh
dấu decision=pass), router.py::_admit (một lượt đánh giá cho mỗi thread).

## 7. Giám sát tiến độ, không chỉ sống

Nguyên lý: Watchdog kiểm tra worker có tiến triển không, không chỉ "còn sống hay
không"; phải phát hiện trôi (drift); leo thang cho con người thay vì lặp vô hạn.

Nơi hiện thực: watchdog.py::sweep — timeout không tiến độ -> retry có backoff ->
khi vượt max_attempts hoặc phát hiện drift -> escalate lên router -> router báo con
người. Kill switch: chuyển auto -> observe dừng mọi việc do auto sinh ra.

## 8. Ranh giới phê duyệt

Nguyên lý: Duet hỏi trước khi gửi tin nhắn, trả tiền, ký, xóa; Dots có hệ thống
giám sát có thể dừng tác vụ.

Nơi hiện thực: approvals.py — yêu cầu phê duyệt là một bản ghi riêng, ticket dừng ở
awaiting_approval, worker chỉ chạy lại sau khi quyết định được ghi. Mặc định cổng
phê duyệt trước khi push branch: git.require_approval_before_push. Rủi ro cao:
merge, delete, payment, send_email, publish, close_issue.

## 9. Ngữ cảnh dùng chung (Space)

Nguyên lý (Dots blueprint): accepted decisions có một nơi ở; đề xuất phải tách bạch
khỏi quyết định đã chấp nhận; mỗi task nêu rõ trang và đầu vào liên quan.

Nơi hiện thực: space.py với 4 mục goal / decisions / wip / review. "Đã thể làm" của
observe mode nằm ở review, không nằm ở decisions.

## 10. Trả lời con người

Nguyên lý: giới hạn số từ cứng mỗi kênh, một câu hỏi mỗi lần, im lặng khi đang làm.

Nơi hiện thực: router.py::_apply_reply_limits (cắt theo channel_reply_limits, giữ
tối đa một dấu hỏi), settings reply_word_limit / max_questions_per_reply.

## 11. Định tuyến model

Nguyên lý: router thường đủ với model nhỏ, worker cần model mạnh nhất; không bắt
buộc cùng nhà cung cấp.

Nơi hiện thực: policy.py model_routing {router: small/low, worker: large/high},
models.py::build_adapter chọn adapter theo môi trường (openai_compat | anthropic |
mock). Cùng một interface: admit / reply / complete(turn có tool call).

## 12. Agent loop bền vững

Nguyên lý: tác vụ dài phải sống sót qua pause, retry và restart.

Cơ chế: sau MỖI lượt, hội thoại được ghi vào context của worker. Khi task dừng chờ
phê duyệt, context giữ nguyên; khi được duyệt, worker.resume tiếp tục từ đúng chỗ
(commit/push được thực hiện bởi core, không phải agent). Nơi hiện thực:
worker.py::run / worker.py::resume.

## 13. Git: agent không commit, không merge

Nguyên lý: agent làm việc trong workspace riêng; đẩy lên remote là hành động có tác
dụng phụ, phải kiểm soát được; không bao giờ merge.

Cơ chế:
* agent chỉ có tool đọc/ghi/chạy lệnh trong workspace (tools.py).
* core thực hiện commit -> push -> mở pull request (git.py) sau khi agent kết thúc.
* token git không bao giờ vào môi trường của agent (worker.py::scrubbed_env).
* DB chỉ lưu TÊN biến môi trường chứa token (repos.py).
* mỗi task một workspace riêng: /data/repos/<repo>/<ticket>/ nên hai task không
  đụng nhau.
* provider: github (REST API) | gitlab (MR) | git thuần (chỉ push).

Kiểm chứng: tests/test_git.py dùng một remote bare thật.

## 14. Nghiên cứu

Cơ chế: web_search / web_fetch với provider đổi được (Tavily, Serper, Brave), cache
đĩa để không trả tiền hai lần cho cùng một truy vấn, và quy tắc: không có URL thì
không phải nguồn. Báo cáo được ghi thành file trong workspace và đăng ký là artifact.

## 15. Lịch chạy, ngân sách, giới hạn song song

Cơ chế: scheduler.py — cron 5 trường, mỗi lần chạy tạo task qua router (nên đi qua
đúng đường mandate/audit). can_start() chặn khi vượt max_tasks_per_hour,
budget_per_hour_usd hoặc max_workers. Vượt ngân sách thì bỏ qua và ghi log
schedule.skipped, không xếp hàng vô hạn.

## 16. API và webhook

Cơ chế: api.py dùng stdlib (không cần FastAPI). Ghi cần token; đọc mở theo cấu
hình. Endpoint và ví dụ: docs/API.md. Đây là cửa vào để giao nhiệm vụ từ hệ thống
khác (Cronjob, Slack bot, CI) mà không cần viết code trong core.

## 17. Bảo mật

Xem docs/SECURITY.md. Tóm tắt: token stripping trong môi trường worker, sandbox
riêng mỗi worker, lệnh nền chuyển sang job sau 5 giây, cấm merge/auto-merge/close
issue, admission chỉ nhận việc từ người có tên trong danh sách, token git không
lọt vào agent.

## 17b. Ranh giới thực thi (v3)

Bốn invariant được đóng ở ranh giới thực thi, không đổi kiến trúc ở mục 2-16.
Chi tiết: docs/EXECUTION-BOUNDARY.md.

* **ISOLATION** (isolation.py, sandbox_init.py, broker.py): worker là một cây tiến
  trình trong user/mount/net/pid namespace; chỉ workspace + bundle được mount;
  network default-deny; model/web đi qua broker unix socket với capability và
  budget theo run, thu hồi khi run kết thúc; strict mode không có fallback local;
  timeout/stop giết toàn bộ process tree.
* **VERIFICATION** (verification.py): lệnh test đến từ harness, chạy trên snapshot
  `git archive` của tree SHA; verdict PASS/FAIL/SKIP/TIMEOUT/UNKNOWN; evidence bind
  candidate/tree/base/branch/lệnh/exit code/log/policy revision/epoch. Chỉ PASS mới
  được tạo commit.
* **STATE** (state.py): máy trạng thái task với claim và transition compare-and-set;
  `done` chỉ khi có effect receipt đã verify; `unknown` sau crash không tự replay;
  recover() chạy ở đầu mỗi tick.
* **APPROVAL** (approvals.py): duyệt mặc định cho mọi push/PR, không có policy bypass;
  approval bind 8 trường; consume CAS đúng một lần tại dispatch; push exact SHA đã
  test rồi đọc lại remote.

Nơi hiện thực: worker.py::_stage_verify_dispatch và worker.py::dispatch là hai
chặng duy nhất có thể tạo commit và tạo effect.

Vòng 3 (2026-12-26) đóng năm lỗi còn sót: symlink bị dereference khi copy về
repo, `auto` fallback chạy ngoài sandbox, snapshot test không bất biến, worker
exit code khác 0 vẫn được nhận, và cancel đúng lúc push. Chi tiết và test:
docs/EXECUTION-BOUNDARY.md mục 6b, tests/test_round3.py (đỏ trên commit trước,
xanh trên commit này).

Vòng 4 (2026-12-27) đóng ba lỗi còn sót: copy bỏ sót thư mục thường (mất cây
repo), harness sửa được source đang test ngay trong một lệnh, và PR lỗi nhưng
ticket vẫn DONE. Chi tiết: docs/EXECUTION-BOUNDARY.md mục 6c,
tests/test_round4.py (đỏ trên commit trước, xanh trên commit này).

## 18. Khi nào kiến trúc này KHÔNG phù hợp

- Một người làm một việc: một phiên đủ, rẻ hơn nhiều.
- Các bước gắn chặt với nhau: cần planner hiểu sâu, đó là agent team, không phải router.
- Sự kiện hiếm và luôn là lệnh tường minh: tầng lọc không đáng giá.
- Không chấp nhận hành động không được yêu cầu: giữ observe, hoặc không nối kênh chung.

## 19. Chưa làm trong bản này

- Watchdog độc lập như một agent riêng (mới là giám sát tiến độ trong tiến trình).
- Worker chạy trong sandbox kernel của chính máy chủ (user/mount/net/pid namespace);
  chưa có backend chạy worker trên máy/container từ xa.
- Nguồn sự kiện thật: CLI, HTTP webhook và lịch; chưa có adapter Slack/Telegram/GitHub
  poll kiểu plugin.
- Song song hoá nhiều worker: giới hạn max_workers có hiệu lực nhưng vẫn chạy trong
  một tiến trình.
- Ngân sách theo giờ mới chỉ là cấu hình; chưa có bộ đếm chi phí theo model thật
  (cost_usd hiện là 0).
- Chưa có giao diện web; API là đủ để dựng dashboard riêng.

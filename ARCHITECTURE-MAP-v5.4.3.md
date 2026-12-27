# Bảng ánh xạ nguyên lý nguồn → OpenDuet-Dots (v5.4.3)

Phạm vi: đối chiếu 6 nguồn bạn chỉ định với **source thật** của nhánh `fix/v5.4-goal-orchestration` (không chỉ README).
Mục tiêu: học contract và cơ chế đã chứng minh, giữ runtime nhẹ. Không thêm dependency, không mở rộng tính năng.
Trạng thái: **HOLD** tới khi Dot audit độc lập. Bảng này không tự tuyên bố APPROVED.

Ký hiệu cột "Trạng thái": **ĐÃ CÓ** (code + test nghiệm thu), **v5.4.3** (làm trong đợt này), **GAP** (chưa có, đề xuất), **NGOÀI PHẠM VI** (cố ý không làm).

Nguồn đã đọc (bản trang tại thời điểm đọc, 2026-12-26):
- S1 OpenAI Symphony `SPEC.md` (đọc tới §17.5; phần cuối ~10k ký tự chưa đọc) và bài giới thiệu.
- S2 OpenAI "Inside the Codex sandbox" và Agents SDK "Guardrails and approvals".
- S3 Bazel sandboxing.
- S4 SLSA v1.2 build provenance.
- S5 `git update-ref` (CAS, `--stdin` transaction) và GitHub merge queue.
- S6 Anthropic "Harness design for long-running apps" (generator–evaluator).

## Mô hình 3 lớp (bạn chốt) đối chiếu code

| Lớp | Yêu cầu | Code hiện có | Gap |
|---|---|---|---|
| A. Coordinator | Điều phối Goal/TaskSpec, dependency, state, budget, retry/reconcile; không giữ credentials của executor | `core/coordinator.js` (Coordinator), `core/goals.js` (Goals: dependency, gate()), `core/worker.js` `recover()` | Coordinator chạy cùng tiến trình server với engine Git (lớp C), nên cùng giữ quyền ghi repo của tiến trình. Tách tiến trình là GAP-C1. |
| B. Worker cô lập theo run | Quyền do control plane cấp, không nâng qua child; planner/reviewer/research chỉ đọc; writer chỉ ghi workspace; verifier dùng snapshot đã pin | `core/worker.js` `authority()`; `orchestrator.js` `executeStep` (run.editGranted), worktree riêng từng run (`createWorktree`), sandbox `sandbox.js` + `core/strict-launcher.js` | v5.4.3: trần quyền theo chuỗi tổ tiên; verifier chạy trên snapshot chỉ đọc (`makeTestSnapshot`). Reviewer vẫn đọc worktree của writer (chỉ đọc qua sandbox ở hồ sơ strict); hồ sơ engine chưa gắn chỉ đọc cho reviewer: GAP-B2. |
| C. Effect broker | Giữ quyền Git; chỉ thực thi approval ràng buộc (repo, base SHA, candidate SHA, tree, evidence ID, policy revision, epoch); consume một lần; crash thì reconcile; UNKNOWN không replay | `core/worker.js` `effect()`, `approvalContext()`/`targetOf()`, `answer()` (consumed), `recover()` (approvalInDoubt → UNKNOWN); `orchestrator.js` `mergeRun`, `openPr`, `verifyPinned` | v5.4.3: pin SHA, merge/push theo SHA, kiểm lại sau merge, merge_unknown → UNKNOWN không hỏi lại. Broker vẫn là hàm trong cùng tiến trình (GAP-C1); cập nhật ref nhánh đích chưa dùng CAS nguyên tử (GAP-C2). |

## Trạng thái vòng đời (bạn chốt) đối chiếu code

Code hiện lưu trạng thái ở 3 trường (`task.state`, `run.status`, `task.outcome`) và cờ `effectInFlight`/`question.consumed`. Chưa có một enum duy nhất; ánh xạ:

| Trạng thái bạn chốt | Cách code biểu diễn hôm nay | Điều kiện chuyển (đo bởi harness) | Gap |
|---|---|---|---|
| WORKING | `task.state='working'`, `run.status ∈ {pending_start, planning, running}` (`LIVE_RUN`, worker.js) | start/resume qua `authority()` + `gate()` | — |
| VERIFIED | `run.evidence` niêm phong và `T.evidenceBlock(run) === null` (core/tasks.js) | test exit 0 trên snapshot chỉ đọc + reviewer ACCEPT + tree/base/commit khớp | Không lưu thành trạng thái riêng; suy ra mỗi lần. GAP-S1 |
| AWAITING_APPROVAL | `run.status='await_merge'` + `task.question.kind='merge'` (state `needs_you`) | `askMerge()` chỉ đưa Merge/PR khi VERIFIED | — |
| DISPATCHED | `question.consumed=true` + `consumedChoice`; `effectInFlight=true` (PR) | `answer()` tiêu thụ duyệt một lần trước khi gọi effect | Merge (đồng bộ) không đặt `effectInFlight`; crash giữa chừng được `recover()` bắt qua `consumed` + chưa `merged` |
| CONFIRMED | `run.status='merged'` (sau kiểm cha 1/cha 2 của commit merge, v5.4.3) / `'done'` + PR đã xác minh ref remote | `mergeRun` kiểm lại sau tác động; `openPr` kiểm `ls-remote` | — |
| UNKNOWN | `task.outcome='unknown'`, `run.status='unknown'` (v5.4.3), `approvalInDoubt` | `merge_unknown`; crash khi đã consume (`recover()`) | — |
| PAUSED | `isPaused()` (Tạm dừng) + `run.status='pending_start'` chờ | Tạm dừng không huỷ duyệt; Chạy tiếp qua `authority()` | Chưa tách khỏi WORKING trong `task.state`. GAP-S1 |
| CANCELLED | `task.state='stopped'` + `blocked.code='stopped'` (Dừng tất cả, epoch) | `confirmStopped()` đo tiến trình sống | Dùng chung `stopped` với FAILED/blocked; phân biệt qua `outcome`/`blocked.code`. GAP-S1 |
| FAILED | `run.status='failed'`, `task.outcome='blocked'` | test đỏ hết lượt, lỗi engine | như trên |

GAP-S1 (đề xuất, chưa làm vì bạn chốt "không mở rộng tính năng"): thêm hàm thuần `lifecycleOf(task)` trả đúng một trạng thái trên từ các trường sẵn có, dùng cho UI/journal/audit, kèm test bảng chuyển; sau khi audit, cân nhắc lưu thành trường và kiểm chuyển hợp lệ tại một chỗ.

## Bảng ánh xạ nguyên lý → file/hàm → gap → test nghiệm thu

| # | Nguyên lý (nguồn) | File / hàm hiện có | Trạng thái và gap | Test nghiệm thu |
|---|---|---|---|---|
| 1 | Orchestrator là thành phần duy nhất đổi trạng thái lập lịch (S1 §7) | `core/worker.js` (mọi đổi `task.state` qua Worker), `core/goals.js` `gate()` | ĐÃ CÓ. Agent không tự đổi trạng thái việc (không có tool đổi state cho agent). | v54/v541 (gate, dependency) |
| 2 | Agent dừng ≠ việc xong; kết thúc ở trạng thái bàn giao (Human Review) (S1 §1, §7.1) | `orchestrator.js` `testAndFix` + review → `await_merge`; `T.evidenceBlock` | ĐÃ CÓ + v5.4.3: "xong" chỉ khi bằng chứng do harness đo đạt (test trên snapshot, commit đã pin). Lời agent ("coded", "xong") không chuyển trạng thái. | v5-core "đề xuất chỉ từ sự thật đo được"; v543 #3, #4 |
| 3 | Lý do kết thúc tách biệt vì retry khác nhau (Succeeded/Failed/TimedOut/Stalled/Canceled) (S1 §7.2) | `run.status`, `task.outcome`, `blocked.code` | Một phần. CANCELLED/FAILED/UNKNOWN phân biệt qua `outcome`+`code`, chưa là enum. GAP-S1. | v52-unit (Dừng tất cả), v543 #8 (UNKNOWN) |
| 4 | Reconcile mỗi vòng trước dispatch; restart không khôi phục timer, đọc lại trạng thái thật (S1 §8.5, §14.3) | `core/worker.js` `recover()`, `confirmStopped()` (đo tiến trình sống), `refreshBase()` khi resume | ĐÃ CÓ cho crash/restart: duyệt đã consume mà chưa có kết quả → UNKNOWN, không replay. Không có vòng reconcile định kỳ với tracker ngoài (không có tracker ngoài): NGOÀI PHẠM VI. | v52-unit recover, v542 stop/effect |
| 5 | Retry theo thời gian lùi có trần; khi tới hạn đọc lại trạng thái theo ID rồi mới chạy (S1 §8.4) | Retry do người bấm (`answer` retry) qua `authority()`; CI watch pin (`core/watch.js`) | Không có retry tự động có backoff (cố ý: retry là quyết định của bạn). Số backoff nếu thêm: UNKNOWN, cần bạn chốt. | v543 #2 (retry cũng qua trần quyền) |
| 6 | Dependency gộp thành cờ `dispatchable` tường minh (S1 §4.1.1) | `core/goals.js` `gate()` (phụ thuộc phải CONFIRMED: `artifact.kind='merge'`) | ĐÃ CÓ. PR chưa merge không mở khoá việc phụ thuộc (v5.4.1). | v541 dep handoff |
| 7 | Workspace riêng từng issue, cwd của agent = workspace, đường dẫn trong root, key được làm sạch (S1 §9) | `orchestrator.js` `createWorktree`, `core/strict-launcher.js` `locate()`/`verifyWorktree()` | ĐÃ CÓ (v5.3.1). | v531/v532/v533 |
| 8 | Model sinh lệnh, harness thực thi, sandbox ràng buộc; kiểm quyền ngoài model (S2) | `sandbox.js` `wrap()`, `core/strict-launcher.js` `buildStrict()`/`auditMounts()`, `core/worker.js` `authority()` | ĐÃ CÓ + v5.4.3: quyền sửa là thuộc tính của việc do control plane cấp (`task.grant`), kiểm ở start/resume/retry/revise/approve và ở engine (`run.editGranted`). Model không xin nâng quyền được. | v542, v543 #1, #2 |
| 9 | Quyền con không vượt quyền cha (trần quyền) | `core/worker.js` `authority()` (đi ngược chuỗi tổ tiên), `core/goals.js` (grant con chỉ từ grant thật của cha), `core/coordinator.js` (`/goal` → `denyWrite`) | **v5.4.3** (lỗi gốc ở df1fd74: grant con lấy từ dòng `/work` trong `/goal`). Xung đột quyền → fail closed `authority_ceiling`. | v543 #1, #2 (ma trận bypass × start/resume/retry/revise/approve) |
| 10 | `.git` và thư mục nhạy cảm chỉ đọc với agent (S2) | `core/strict-launcher.js` (engineGit chỉ cho git do server gọi) | ĐÃ CÓ (v5.3.2 B1). | v532 B1, audit B1/B3 |
| 11 | Duyệt của người là "interruption" có state tiếp tục được, xử lý trước tác dụng phụ (S2 guardrails) | `core/worker.js` `askMerge()`/`answer()`/`effect()`, `persistApproval` | ĐÃ CÓ. Duyệt gắn dấu bối cảnh (repo, nhánh, base SHA, đầu nhánh đích, commit đã pin, ref nhánh, tree, evidence ID, policy revision, epoch); lệch → `approval_invalidated`. | v541, v542, v543 #5 |
| 12 | Hành động chỉ thấy input khai báo; input chỉ đọc; chỉ thư mục output ghi được (S3) | `orchestrator.js` `makeTestSnapshot()` (dựng từ object git của commit đã pin), `OD_BUILD_DIR`/`TMPDIR` riêng, `sandbox.js` `--ro-bind` | **v5.4.3**. Lệnh test chạy trên bản xuất của đúng cây đã pin, gắn chỉ đọc; chỉ `$OD_BUILD_DIR` ghi được. Thư mục bị ignore (vd `node_modules`) nối symlink tới worktree: input KHÔNG khai báo, xem rủi ro R2. | v543 #3 (sửa rồi khôi phục, append/unlink/rename/chmod), v53-e2e #24 (`write:src` = EROFS) |
| 13 | Sandbox không giấu host (Bazel `processwrapper`) → cần namespace thật | `sandbox.js` (bwrap), `core/strict-launcher.js` | ĐÃ CÓ. Không có sandbox thì không bao giờ có bằng chứng `readOnly:true` → không merge (fail closed). | v543 #3 (skip có lý do khi không có bwrap), #4 |
| 14 | Provenance do nền tảng tin cậy sinh, không do tenant khai; gắn digest subject + input (S4) | `orchestrator.js` testAndFix (`run.testEvidence`), `T.sealEvidence`, `T.evidenceBlock` | **v5.4.3**: bằng chứng do engine đo: `command`, `exit`, `tree` (= `commit^{tree}`), `commit`, `base`, `readOnly`, `at`. Agent không ghi được trường này. Thiếu bất kỳ trường → chặn merge/PR. Chưa ký (niêm phong là hash, không phải chữ ký): rủi ro R4. | v543 #4 (11 biến thể thiếu/lệch) |
| 15 | `externalParameters` (input do người dùng điều khiển) phải ghi lại và kiểm downstream (S4) | `run.testCmd` ghi vào `evidence.test.command` | Một phần: lệnh test có trong bằng chứng; cấu hình repo khác (env cho phép, profile sandbox) chưa vào bằng chứng. GAP-P1. | — |
| 16 | Cập nhật ref có điều kiện (CAS `<new> <old>`), transaction tất cả-hoặc-không (S5) | `orchestrator.js` `mergeRun` (kiểm `HEAD == baseSha` → `merge --no-ff <sha>` → kiểm cha 1/cha 2), `openPr` (`ls-remote` base trước push, push `<sha>:refs/heads/<branch>`, `ls-remote` sau) | **v5.4.3** một phần: merge/push theo SHA đã pin, kiểm trước và kiểm lại sau tác động; lệch sau tác động → UNKNOWN, không báo DONE. Chưa nguyên tử: giữa kiểm và merge vẫn có cửa sổ (phát hiện được, không chặn được). GAP-C2: dựng commit merge bằng `merge-tree --write-tree` (git ≥ 2.38) rồi `update-ref refs/heads/<base> <M> <baseSha>`; push dùng `--force-with-lease=<branch>:<expected>`. Phiên bản git trên VPS: UNKNOWN. | v543 #5, #6, #7, #8 |
| 17 | Merge queue: test tổ hợp (base mới nhất + thay đổi) trước khi merge; base đổi thì dựng lại (S5) | `refreshBase()` khi resume (merge base mới vào nhánh run, test + review lại), `askMerge` stale target | ĐÃ CÓ cho một việc: base đi tiếp → duyệt cũ hết hiệu lực → Test và review lại trên base mới. Hàng đợi nhiều việc: NGOÀI PHẠM VI (một người dùng, ít việc song song). | v542 merge base |
| 18 | Generator và evaluator tách biệt; evaluator hoài nghi, có công cụ kiểm thật (S6) | `orchestrator.js` vai coder/reviewer riêng; reviewer có verdict ACCEPT/REJECT/UNKNOWN; test do harness chạy | ĐÃ CÓ một phần: reviewer là agent riêng, kết luận UNKNOWN không đủ để merge. Reviewer không chạy app (chỉ đọc diff); test thật do harness chạy, không do reviewer khai. | v54 verdict, v5-core |
| 19 | Thống nhất acceptance contract trước khi code (S6 sprint contract) | Kế hoạch planner + duyệt kế hoạch (`pending_plan_approval`), `testCmd` của repo | GAP-A1: chưa có "hợp đồng nghiệm thu" riêng từng việc (tiêu chí + cách kiểm) được writer và evaluator chốt trước. Đề xuất sau audit: planner sinh tiêu chí kiểm được, reviewer chấm theo đúng tiêu chí đó. | — |
| 20 | Bàn giao giữa agent qua file/artifact có cấu trúc (S6) | `task.artifact` (merge/pr + sha), `run.notes`, bằng chứng niêm phong | ĐÃ CÓ cho dependency (artifact gắn SHA). | v541 |
| 21 | Effect broker tách tiến trình, giữ credentials; coordinator không giữ (3 lớp, bạn chốt) | Engine Git chạy trong tiến trình server | GAP-C1: chưa tách. Đề xuất: tiến trình broker riêng (cùng máy, uid riêng) nhận yêu cầu đã ràng buộc (repo, base SHA, candidate SHA, tree, evidence ID, policy revision, epoch), tự kiểm lại tất cả rồi mới thao tác; server chính không có quyền ghi repo gốc. Cần thiết kế + duyệt của bạn; liên quan systemd/VPS (UNKNOWN). | — |

## Gap còn mở (đề xuất, chưa làm)

| Mã | Gap | Vì sao chưa làm | Bằng chứng/quyết định cần |
|---|---|---|---|
| GAP-S1 | Một enum vòng đời duy nhất + kiểm chuyển hợp lệ tại một chỗ | Bạn chốt không mở rộng tính năng đợt này | Bạn duyệt sau audit |
| GAP-C1 | Effect broker tách tiến trình/uid | Đụng cách triển khai (systemd/VPS chưa kiểm chứng) | Thiết kế + quyết định triển khai của bạn |
| GAP-C2 | CAS nguyên tử cho ref nhánh đích (merge-tree + update-ref), push `--force-with-lease` | Cần git ≥ 2.38 trên VPS (UNKNOWN) | Phiên bản git trên VPS |
| GAP-B2 | Reviewer ở hồ sơ engine đọc worktree có quyền ghi | Hồ sơ strict đã chặn; hồ sơ engine là chế độ dev | Bạn chốt hồ sơ chạy thật |
| GAP-P1 | Cấu hình sandbox/env vào bằng chứng | Mở rộng contract bằng chứng | Bạn duyệt sau audit |
| GAP-A1 | Hợp đồng nghiệm thu từng việc trước khi code | Tính năng mới | Bạn duyệt sau audit |

## Cập nhật v5.4.4 (sau Dot audit 54cee33)

| Mã | Trạng thái sau v5.4.4 |
|---|---|
| GAP-S1 | Đã làm: `T.lifecycleOf()` (14 trạng thái), API trả `lifecycle`. Vẫn suy ra (không lưu riêng), nên không có hai nguồn lệch nhau. |
| GAP-C1 | Đã làm một phần: `core/effect-broker.js` là cửa duy nhất cho tác động Git, giữ sổ hiệu ứng bền (DISPATCHED → CONFIRMED / NOT_APPLIED / UNKNOWN), đối soát. **Chưa** tách tiến trình/uid: PROPOSED, cần quyết định triển khai. |
| GAP-C2 | Đã làm: `casMerge()` (merge-tree + commit-tree + `update-ref <new> <old>`). Cần git ≥ 2.38; cũ hơn thì từ chối. |
| GAP-B2 | Đã làm: reviewer chạy trên snapshot chỉ đọc của commit đã pin. |
| GAP-P1 | Đã làm: bằng chứng test có `sandbox` + `config`; cấu hình đổi thì không merge/PR. |
| GAP-A1 | Đã làm: hợp đồng nghiệm thu chốt lúc tạo run; reviewer chấm từng tiêu chí; bằng chứng gắn mã băm hợp đồng. |

Nguyên lý S1 §7.2 (lý do kết thúc tách biệt) và S5 (CAS ref) chuyển từ "Một phần" sang "Đã có"; nguyên lý 21 (broker tách tiến trình) vẫn GAP-C1. Chi tiết: `CHANGES-v5.4.4.md`.

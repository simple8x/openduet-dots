# OpenDuet-Dots v5.4.4: sổ hiệu ứng bền + 4 blocker của Dot audit 54cee33 + 6 gap của bảng ánh xạ

Trạng thái: **HOLD**. Commit local trên `fix/v5.4-goal-orchestration`, CHƯA push (chờ phiên reviewer riêng chạy lại 5 probe và tự phá thêm; chỉ push khi reviewer ACCEPT). Không PR, không merge, không deploy, không tự APPROVE. systemd/VPS/provider thật: UNKNOWN.
`api-agent.js`, `redact.js`, `batch.js` giữ nguyên từng byte.

## Gốc chung của 4 blocker

Không có một sổ ghi tác động (merge, PR = push + gh, huỷ nhánh) dùng chung. Mỗi đường (duyệt tay, tự merge, Dừng mục tiêu, khởi động lại) tự đoán trạng thái từ cờ tạm (`effectInFlight`, `autoPending`, `question.consumed`), nên:
- tác động làm dở bị coi là lỗi thử lại được;
- UNKNOWN chạy lại được;
- dừng báo xong khi tác động còn chạy;
- lần duyệt không gắn remote.

**Bất biến mới (một chỗ):** mọi tác động Git đi qua `core/effect-broker.js`. Broker ghi bền `DISPATCHED` TRƯỚC khi chạm Git. Kết quả là đúng một trong ba trạng thái:
- `CONFIRMED`: tác động đo được là đã xảy ra.
- `NOT_APPLIED`: engine báo chắc chắn chưa có tác dụng (`applied === false`).
- `UNKNOWN`: mọi trường hợp khác.

Có `DISPATCHED` hay `UNKNOWN` thì việc bị khoá (không duyệt, không tự merge, không Chạy tiếp, không tác động mới) cho tới khi **Đối soát** đo được kết quả thật. Đối soát chỉ đo, không chạy lại tác động.

## Tái hiện trước khi sửa

`test/v544.test.js` dùng git thật: repo, bare remote cục bộ, và gh giả điều khiển bằng file. Không gọi GitHub. 8 test đầu (5 probe của Dot + CAS) chạy trên 54cee33 (`git archive 54cee33` + file test, Node 22, bwrap thật):

| # | Probe | Lỗi trên 54cee33 |
|---|---|---|
| 1 | P1 PR sai remote: duyệt với origin A, đổi origin sang B cùng commit gốc | duyệt cũ được dùng, **push thật sang B**, trả 200 |
| 2 | P1 biên dispatch: remote đổi giữa duyệt và push | không có binding remote |
| 3 | P2a + P5: tự merge, merge thật đã vào main nhưng kết quả mất | không phải UNKNOWN; hỏi Merge/PR lại |
| 4 | P2b: merge thủ công kết quả không rõ, rồi Chạy tiếp | Chạy tiếp xoá UNKNOWN |
| 5 | P3: push thật thành công, gh lỗi | `effect_failed`, hỏi PR lại |
| 6 | P4: Dừng mục tiêu khi PR đang chạy (gh chờ ở barrier) | báo `cancelled` khi PR còn chạy, rồi PR vẫn xong 200 |
| 7 | P5: crash khi tự merge đang DISPATCHED, khởi động lại | không có sổ, hỏi Merge lại |
| 8 | CAS: nhánh đích đi tiếp giữa lúc kiểm và lúc đổi ref | không có `casMerge` (merge không nguyên tử) |

8/8 FAIL đúng nguyên nhân (log: `/tmp/od/v541/repro-v544-on-54cee33.tap`, ngoài repo). Sau khi sửa: 8/8 PASS.

## Blocker 1: PR sai remote (bind remote vào lần duyệt, kiểm lại ở biên dispatch)

- `orchestrator.js:513` `effectBinding()`: đích của tác động gồm:
  - realpath repo;
  - remote (mã băm URL fetch và URL push, cộng dạng hiển thị đã che thông tin đăng nhập, không lưu URL thô);
  - nhánh đích và commit gốc đã test;
  - commit và cây đã review;
  - ID bằng chứng.
- `core/worker.js:260`: câu hỏi Merge/PR mang `binding`. `core/worker.js:65`: dấu bối cảnh duyệt có thêm remote, nên đổi remote thì lần duyệt cũ bị vô hiệu (`approval_invalidated`). `core/worker.js:319`: binding đo lại phải bằng binding lúc duyệt.
- `orchestrator.js:518` `assertBinding()` và `openPr` (`:1208`): ở biên dispatch, engine kiểm lại binding. URL push thật được đọc lại từ cấu hình và chỉ được dùng khi mã băm khớp (`:1220`). `ls-remote` và `push` đi theo URL đã duyệt, không theo tên `origin`. Ngay trước push kiểm remote lần nữa.

## Blocker 2: UNKNOWN chạy lại được (sổ bền chung cho tay và tự động)

- `core/effect-broker.js:40` `dispatch()`: ghi bền DISPATCHED trước (ghi lỗi thì không chạm Git). Lỗi không mang `applied:false` thì thành UNKNOWN, không đoán là lỗi thử lại được.
- Khoá UNKNOWN ở mọi đường:
  - `answer` (đầu hàm);
  - `askMerge` (`:253`);
  - `onReviewed` (tự merge, kể cả nhánh `.then`, `:281`);
  - `effect`;
  - `resume` và `resumeRun`;
  - `recover` (`:600`: DISPATCHED khi khởi động lại thành UNKNOWN, bền, `core/effect-broker.js:66`).
- `core/worker.js:580` `reconcile()` và `core/effect-broker.js:74`:
  - merge: commit đã duyệt có trong nhánh đích → CONFIRMED; không có → NOT_APPLIED, hỏi lại bằng câu hỏi MỚI.
  - PR: `ls-remote` URL đã duyệt + `gh pr list` (chỉ đọc).
  - Không bao giờ chạy lại tác động.
- API: `POST /api/tasks/:id/reconcile` (`server.js:553`).

## Blocker 3: tác động một phần bị coi là lỗi thử lại được

- `openPr` báo từng bước qua `onPhase`, và broker ghi bền `phase` (`push`, rồi `pushed`) trước bước kế.
  - Push lỗi: đối soát ngay bằng `ls-remote` (ref trên remote đổi nguyên tử). Ref không đổi → `push_failed`, applied:false. Không đọc được remote → UNKNOWN.
  - gh lỗi sau khi push: `pr_unknown`, applied:'unknown', phase `pushed` (`:1251`). Việc dừng ở UNKNOWN, không hỏi PR lại; đối soát thấy PR thì CONFIRMED mà không tạo PR thứ hai.

## Blocker 4: Dừng mục tiêu báo CANCELLED khi tác động còn chạy

- `core/goals.js:100`: việc con có tác động đang chạy hay UNKNOWN chỉ nhận `cancel = 'CANCEL_REQUESTED'`. Kết quả cuối theo sổ:
  - NOT_APPLIED → `CANCELLED` (`core/worker.js:366` `afterEffect`);
  - CONFIRMED → giữ kết quả thật, ghi `CANCEL_TOO_LATE` (`:346` `applyConfirmed`);
  - UNKNOWN → chờ đối soát.
- Tự merge chưa dispatch (`autoPending`) vẫn huỷ được ngay.

## CAS ref nguyên tử (Dot yêu cầu; gộp GAP-C2)

- `orchestrator.js:530` `casMerge()` chạy theo thứ tự:
  1. `merge-tree --write-tree` dựng cây, không đụng repo gốc. Xung đột thì `merge_conflict`, applied:false.
  2. `commit-tree` với cha 1 = commit gốc, cha 2 = SHA đã pin.
  3. `read-tree -n` thử trước, không đổi gì.
  4. `update-ref <ref> <new> <old>` (`:545`): ref chỉ đổi khi còn đúng commit gốc; lệch thì `cas_failed`, applied:false.
  5. `read-tree -m -u` đồng bộ cây làm việc. Lỗi ở bước này không làm sai ref (vẫn CONFIRMED, kèm cảnh báo).
- Repo gốc có thay đổi đã track chưa commit thì từ chối trước (`repo_dirty`).
- Cần git ≥ 2.38. Git cũ hơn thì từ chối (`cas_unavailable`), không quay về merge không nguyên tử. Git trên VPS: UNKNOWN.
- `mergeRun` (`:553`) kiểm sớm `stale_base` để báo lỗi rõ ràng; CAS mới là chốt nguyên tử thật.

## 6 gap của ARCHITECTURE-MAP-v5.4.3.md

| Gap | Làm gì | File | Test |
|---|---|---|---|
| GAP-S1 enum vòng đời | `lifecycleOf()`: đúng một trong 14 trạng thái (QUEUED, WORKING, PAUSED, NEEDS_INPUT, VERIFIED, AWAITING_APPROVAL, DISPATCHED, CONFIRMED, UNKNOWN, CANCEL_REQUESTED, CANCELLED, FAILED, BLOCKED, DONE), suy ra từ bằng chứng và sổ hiệu ứng (không lưu riêng nên không lệch). API trả `lifecycle`, `effect` rút gọn (không có binding/URL). | `core/tasks.js:175` | v544 "GAP-S1" (15 trường hợp; "agent nói xong nhưng thiếu bằng chứng" → NEEDS_INPUT, không VERIFIED) |
| GAP-C1 effect broker | Mọi tác động Git đi qua `EffectBroker`; Worker không gọi `mergeRun`/`openPr`/`cleanupWorktree` trực tiếp nữa. **Chưa tách tiến trình/uid riêng** (PROPOSED: cần quyết định triển khai systemd/VPS; ranh giới module là chỗ cắt). | `core/effect-broker.js` | v544 P1–P5, đối soát |
| GAP-C2 CAS merge | như mục CAS ở trên | `orchestrator.js:530` | v544 "CAS" |
| GAP-B2 reviewer chỉ đọc | Reviewer chạy trên snapshot chỉ đọc của commit đã pin (`--ro-bind` ở hồ sơ engine; hồ sơ strict tự chỉ đọc). Snapshot hay HEAD đổi trong lúc review → không có commit đã review → UNKNOWN. | `orchestrator.js:1430` | v544 "GAP-B2" (e2e, reviewer thử ghi → EROFS, worktree không đổi) |
| GAP-P1 cấu hình vào bằng chứng | Bằng chứng test có `sandbox` (active, hồ sơ, failClosed, hạ uid) và `config` (mã băm lệnh test, lệnh chuẩn bị, hồ sơ). Thiếu thì chặn; cấu hình đổi sau khi test thì `stale_evidence` lúc merge/PR. | `orchestrator.js:780`, `core/tasks.js:75`, `core/worker.js:309` | v544 "GAP-P1", v543 #4 (thêm 3 biến thể) |
| GAP-A1 hợp đồng nghiệm thu | `contractOf()`: tiêu chí do bạn viết + ràng buộc, mã băm, chốt lúc tạo run (trước khi viết code). Reviewer chấm từng tiêu chí ("TIÊU CHÍ n: PASS/FAIL/UNKNOWN"); ACCEPT chỉ khi đủ n PASS, không trùng. Bằng chứng review gắn mã băm hợp đồng; hợp đồng đổi hay bị sửa thì `stale_evidence`. | `core/tasks.js:197`, `orchestrator.js:243`, `core/taskspec.js` (`criteria`) | v544 "GAP-A1" |

Không có tham số vận hành mới nào được chọn số mặc định.

## Thay đổi hợp đồng (test cũ được cập nhật, không bỏ, không nới)

- Lỗi tác động không mang `applied:false` thì thành UNKNOWN (trước đây là "lỗi, hỏi lại"). Stub engine ở v532 (`merge_conflict`) khai `applied:false` như engine thật.
- Sổ hiệu ứng khoá trước `approval_in_doubt` khi khởi động lại: v532 B4 chấp nhận mã `effect_unknown` hoặc `approval_in_doubt`. Bất biến không chạy lại vẫn được kiểm.
- `openPr(run, binding)` bắt buộc có binding: v543 #7 truyền `E.effectBinding(run)` và kiểm `applied === false`.
- Fixture bằng chứng ở v5-core, v51-unit, v531, v532, v54, v541, v542, v543 thêm `sandbox` + `config`.
- Journal: tác động CONFIRMED vẫn ghi `decision: 'done'` (tương thích); có thêm `dispatched`, `not_applied`, `unknown`, và `reconcile`.
- `testlib/e2e.js`: agent giả có thêm REVIEWWRITE (reviewer thử ghi).

## Test lớp phòng thủ và đột biến

`test/v544.test.js` có 19 test:
- 8 probe/CAS;
- 2 đối soát (merge và PR, NOT_APPLIED);
- 1 ghi bền trước khi chạm Git (kể cả khi ghi lỗi);
- 4 test lớp: khoá UNKNOWN ở từng hàm, bind remote trước dispatch, phase "pushed" ghi bền lúc gh đang chạy, huỷ khi chưa rõ;
- 4 gap (S1, A1, P1, B2 e2e).

Đột biến (mỗi lần chỉ hỏng một chỗ, script `/tmp/od/v54/mut5.py` ngoài repo). Lượt đầu bắt 12/24, lọt 12. Tôi thêm test lớp và sửa thêm một lỗi thật: Dừng mục tiêu bỏ qua việc con đang UNKNOWN vì coi là "đã kết thúc". Lượt sau:

| Kết quả | Số lượng | Đột biến |
|---|---|---|
| Bị bắt | 19/24 | broker-lock-off, persist-before-dispatch-off, unflagged-error-not-applied, recover-dispatched-off, reconcile-merge-blind, resumerun-lock-off, askmerge-lock-off, target-remote-off, effect-binding-compare-off, config-check-off, goals-cancel-requested-off, pr-gh-fail-not-applied, pr-phase-not-recorded, cas-no-old, reviewer-snapshot-off, contract-check-off, criteria-parse-off, sandbox-evidence-check-off, cancel-not-applied-not-cancelled |
| Tương đương ở kết quả | 5/24 | resume-lock-off (resumeRun tự khoá), auto-then-reask (askMerge tự khoá), onreviewed-lock-off (autoTried + effect tự khoá), pr-binding-remote-off và pr-cur0-check-off (hai lớp kiểm remote dự phòng cho nhau ở biên dispatch) |

## Kết quả cục bộ

Chạy với bwrap 0.9.0 và user thường `odtest`:

| Lượt | Kết quả |
|---|---|
| Node 18.20.8 | 247 test, 238 PASS, 0 FAIL, 9 SKIP |
| Node 20.20.2 | 247 test, 239 PASS, 0 FAIL, 8 SKIP |
| Node 22.24.0 | 247 test, 239 PASS, 0 FAIL, 8 SKIP |
| Root (v531+v532) × Node 18/20/22 | 27 test, 20 PASS, 0 FAIL, 7 SKIP mỗi lượt |
| Lặp e2e × 2 (gồm v541–v544) | 136 test, 130 PASS, 0 FAIL, 6 SKIP, không sót tiến trình |

SKIP không tính là PASS; lý do SKIP như v5.4.3. CI GitHub chưa chạy vì chưa push (chờ reviewer ACCEPT).

## Rủi ro còn lại (không tự tuyên bố đã đóng)

- **R1.** Broker cùng tiến trình và cùng uid với server (GAP-C1 chưa tách). Code bị chiếm quyền trong tiến trình server vẫn ghi được repo gốc.
- **R2.** CAS cần git ≥ 2.38. Git cũ hơn thì merge bị từ chối (fail closed). Git trên VPS: UNKNOWN.
- **R3.** Đối soát PR dựa vào `gh pr list` (chỉ đọc). gh lỗi thì vẫn UNKNOWN. Chưa kiểm với GitHub thật.
- **R4.** Đối soát merge: commit đã duyệt không có trong nhánh đích thì kết luận NOT_APPLIED. Nếu ai đó đã merge rồi force-reset nhánh đích, kết luận đó đúng với hiện trạng nhưng không với lịch sử; lần duyệt mới vẫn cần bạn bấm.
- **R5.** Thư mục bị ignore (`node_modules`) nối symlink vào snapshot test/review: input chưa khai báo (từ v5.4.3).
- **R6.** Niêm phong bằng chứng và mã băm hợp đồng không phải chữ ký. Ai ghi được `data/` thì giả được.
- **R7.** Chấm tiêu chí là lời reviewer (agent); harness chỉ bắt buộc đủ và đúng định dạng, không kiểm tiêu chí thật.
- **R8.** systemd/VPS/provider thật: UNKNOWN.

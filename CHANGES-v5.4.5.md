# OpenDuet-Dots v5.4.5: đóng bất biến vòng đời tác động trong broker + định danh PR

Nền: v5.4.4 `0b0ff5c` (audit Dot: HOLD, 4 P1 vòng đời + lỗ định danh PR; reviewer riêng: REJECT, RV-1..RV-7).
Trạng thái: **HOLD**. Chưa merge, chưa deploy, chưa release. Không tự tuyên bố APPROVED; chờ audit độc lập.

## 1. Tái hiện trước khi sửa

- `test/v545.test.js` (9 test, L1..L6): chạy trên `git archive 0b0ff5c` → 8/8 test đầu FAIL đúng lý do (L6 viết sau, xem bảng).
- 30 test của reviewer (`test/reviewer/probes.test.js`, `test/reviewer/attacks.test.js`, harness `testlib/reviewer/`) đưa vào
  regression của repo. Trên 0b0ff5c (harness gốc của reviewer): 24 PASS, 6 FAIL (RV-1..RV-5).

| Mã | Lỗi (0b0ff5c) | Test tái hiện | 0b0ff5c | v5.4.5 |
|---|---|---|---|---|
| P1-1 | Đối soát chạy khi dispatch còn sống, có thể kết luận NOT_APPLIED rồi hỏi duyệt lại | v545 L1, L1 fencing | FAIL | PASS |
| P1-2 | Push xong, gh lỗi, đối soát hạ thành NOT_APPLIED (mất receipt push) | v545 L2, ATK-CRASH-3, ATK-RACE-3 | FAIL | PASS |
| P1-3 | Crash giữa ghi sổ (CONFIRMED) và cập nhật việc: khởi động lại thành UNKNOWN/stopped | v545 L3 (merge, pr: crash sau MỌI lần ghi bền) | FAIL | PASS |
| P1-4 / RV-4 | Mục tiêu cha báo CANCELLED khi con UNKNOWN | v545 L4, ATK-CANCEL-1 | FAIL | PASS |
| PR identity / RV-1 / RV-2 | gh tự chọn repo đích (remote upstream, origin đổi giữa push và gh); URL/exit 0 coi là đủ | v545 L5, ATK-PR-1, ATK-PR-2 | FAIL | PASS |
| RV-3 | Đối soát merge đọc lỗi git thành "chưa merge" → NOT_APPLIED / CANCELLED | ATK-REC-1, ATK-REC-2 | FAIL | PASS |
| RV-5 | Mục tiêu đã dừng kẹt "working" sau khi con xong | ATK-CANCEL-2 | FAIL | PASS |
| RV-6 (LOW) | URL remote (có thể chứa token) nằm trên argv của push/ls-remote | v545 L6 | FAIL | PASS |
| P1-4b | Cha đã dừng che tác động đã xảy ra của con | v545 L4b | FAIL | PASS |

## 2. Gốc lỗi và cách sửa (ở broker và vòng đời, không vá từng probe)

### Broker (`core/effect-broker.js`)
- **Fencing theo effect ID**: `live` (Map effectId → token sở hữu) + `owner {boot, token}` trong mục sổ. `reconcile` từ chối
  (`effect_in_flight`, không đổi gì) khi dispatch của effect đó còn sống hoặc mục còn DISPATCHED trong lần chạy này. DISPATCHED
  chỉ thành UNKNOWN khi khởi động lại (`recover`). Quyền sở hữu được thả SAU khi kết quả đã ghi bền (try/finally).
- **CAS theo effect ID + trạng thái mong đợi**: mọi ghi kết quả qua `settle(task, entry, expected, patch)`; ghi cũ (effect ID
  khác hoặc trạng thái đã đổi) bị từ chối, ghi journal `stale_write`.
- **Receipt từng bước**: `receipts.push` (remote, repo, nhánh, sha) ghi bền khi bước push xong, `receipts.pr` (repo, số PR, URL,
  base, head, headSha) khi PR đúng định danh.
- **PARTIAL**: đã push, chưa có PR. Không bao giờ hạ thành NOT_APPLIED. Từ dispatch: lỗi có cờ `applied: 'partial'` (vd remote
  đổi giữa push và gh) → PARTIAL; lần tạo PR tiếp từ PARTIAL mà không tạo được PR → vẫn PARTIAL. Từ đối soát: gh nói không có PR
  + có receipt push (hoặc ls-remote thấy đã push) + remote đã duyệt đo được lúc này → PARTIAL; remote không đo được → giữ UNKNOWN.
- **Dùng lại receipt push** (`carriedPush`): duyệt mới sau PARTIAL chỉ tạo PR; remote đã đúng commit thì không push lại
  (`receipts.push.reused = true`).
- **Đối soát merge ba trạng thái** (RV-3): `core/git.js ancestry()` trả true / false (exit 1) / null (mọi lỗi khác). Chỉ false
  rõ ràng mới là NOT_APPLIED; lỗi đọc giữ UNKNOWN. `isAncestor` cũ vẫn fail closed cho kiểm TRƯỚC tác động.

### Vòng đời (`core/worker.js`, `core/tasks.js`)
- **Chiếu trạng thái từ receipt cuối** (`project`): một đường duy nhất cho đường sống, đối soát và khởi động lại; idempotent;
  chỉ đọc sổ, không bao giờ chạy lại tác động. Sổ ghi kết quả cuối kèm `projected: false`; chiếu xong → `projected: true` (ghi bền).
- **Khởi động lại**: mục sổ có kết quả cuối mà chưa chiếu → chiếu lại TRƯỚC nhánh "duyệt chưa rõ" (`approvalInDoubt`), có liên kết
  `questionId`. DISPATCHED → UNKNOWN như cũ.
- **PARTIAL trong vòng đời**: câu hỏi chỉ có Tạo PR (và Huỷ nhánh cục bộ, nêu rõ nhánh trên remote vẫn còn); `effect()` từ chối
  merge (`partial_effect`). `lifecycleOf` có trạng thái `PARTIAL`; kết cục `partial`.
- Đối soát khi effect đang chạy: worker không mở khoá, không hỏi lại; server trả 409 `effect_in_flight`.

### Mục tiêu (`core/goals.js`)
- `aggregate` theo trạng thái tác động thật của con: còn con CANCEL_REQUESTED / DISPATCHED / UNKNOWN → cha `CANCEL_REQUESTED`
  (kết cục `unknown` nếu có con không rõ), không CANCELLED. Cha đã dừng mà có con đã CONFIRMED / PARTIAL → kết cục không che tác
  động đó (`done` hoặc `partial`, `cancel: CANCEL_TOO_LATE`), kết quả nêu tên việc và tác động đã xảy ra.
- `tick` tính lại cả mục tiêu đã dừng khi kết quả chưa cuối (RV-5).
- Dừng mục tiêu khi con PARTIAL (chờ duyệt PR): con kết thúc `partial`, không `cancelled`.

### Định danh PR (`orchestrator.js`)
- `effectBinding.remote` thêm `rawHash` (URL ghi trong cấu hình) và `repo` (owner/name, hoặc host/owner/name cho GHE) suy từ
  URL đó (`repoSlug`: https, ssh://, scp-like). Không suy được (đường dẫn cục bộ, file://) → PR bị từ chối TRƯỚC push
  (`pr_base_unverified`, applied false). Dấu bối cảnh duyệt (`core/git.js remoteOf`) cũng gồm URL cấu hình.
- `gh pr create --repo <repo>` (+ `GH_REPO`): gh không còn tự chọn đích theo remote của worktree.
- Kiểm lại remote đã duyệt trước push và **ngay trước gh** (RV-2); đổi sau push → PARTIAL, gh không chạy.
- PR trả về: URL phải thuộc đúng repo, rồi `gh pr view <số> --repo <repo> --json ...` phải khớp repo, số PR, nhánh đích, nhánh head,
  `headRefOid == commit đã review`, `isCrossRepository == false`, chủ repo head. Sai → UNKNOWN `pr_identity_mismatch`. Đọc lại
  lỗi → UNKNOWN `pr_unknown`. URL hay exit 0 không đủ để CONFIRMED.
- Đối soát PR: `gh pr list --repo <repo> --head <nhánh> --state all --json ...`, chỉ nhận PR đúng định danh; có PR từ nhánh này nhưng
  sai định danh → giữ UNKNOWN (`pr_identity_mismatch`).
- RV-6: push/ls-remote theo remote tạm `odpush` có URL ghim qua `GIT_CONFIG_COUNT/KEY/VALUE` (biến môi trường, chỉ cùng uid đọc
  được), không đặt URL trên argv.

## 3. Test đã đổi và lý do (không làm yếu)

- **Reviewer ATK-CRASH-3 và ATK-RACE-3**: bản gốc kỳ vọng `NOT_APPLIED` sau "đã push, chưa có PR". Đó đúng là lỗi P1-2 mà audit
  Dot yêu cầu sửa (không được mô tả là chưa có tác dụng). Đổi thành `PARTIAL` và thêm kiểm receipt push (chặt hơn). Đây là chỗ
  test reviewer và quyết định audit mâu thuẫn; cần reviewer/Dot xác nhận.
- **Harness reviewer**: gh giả trả JSON cho `pr view/list` như gh thật (bản gốc chỉ in URL); remote là URL dạng GitHub chuyển hướng
  sang bare cục bộ bằng `url.insteadOf`. Mọi assert khác giữ nguyên.
- **v544, v5-e2e, v532 B4**: chuyển remote sang URL dạng GitHub + gh giả chung (`testlib/ghfake.js`). Trước đây các test PR
  "không push sang B" của v544 dùng remote đường dẫn cục bộ; với hợp đồng mới chúng sẽ pass vì lý do khác (không suy được repo),
  nay đo đúng đường push thật. v544 P1 (biên dispatch) kiểm thêm `binding.remote.repo`.

## 4. Kiểm chứng (máy writer)

- Test mới trên 0b0ff5c (v545 12 test + reviewer 30 test, harness đã chuyển): 17 FAIL (bản v545 lúc đó 9 test). Trên v5.4.5: 0 FAIL.
- Toàn bộ, user thường + bwrap: Node 18.20.8: 290 test, 281 PASS, 0 FAIL, 9 SKIP; Node 20.20.2 và 22.24.0: 290 / 282 / 0 / 8.
  SKIP (trình duyệt/playwright, test chỉ chạy bằng root) không tính là PASS.
- Root v531+v532 trên Node 18/20/22: 27 test, 20 PASS, 0 FAIL, 7 SKIP mỗi bản.
- Lặp e2e (gồm v544, v545, reviewer): 3 lượt, 0 FAIL.
- Đột biến (`mut6.py`, 25 đột biến cho bất biến mới, chạy v545 + reviewer + v544): 24 bị bắt. 1 tương đương:
  `worker-reconcile-inflight-unlock` (worker mở khoá khi broker báo effect đang chạy) không đổi gì vì askMerge tự từ chối khi
  sổ còn DISPATCHED (lớp khoá thứ hai). Lần chạy đột biến đầu bị lẫn (hai tiến trình dùng chung thư mục), đã bỏ và chạy lại sạch.
- api-agent.js, redact.js, batch.js: không đổi (byte-identical so với 0b0ff5c).

## 5. Còn mở (không đóng ở bản này)

- Broker vẫn cùng tiến trình và cùng uid với server/agent (R1); fencing là trong tiến trình. Tách uid/process: cần quyết định triển khai.
- Input dependency không bất biến (symlink node_modules vào snapshot, ATK-EV-1: vẫn merge được; rủi ro R5 đã khai).
- Sandbox hồ sơ engine: reviewer ghi được `.git/config` repo gốc (ATK-SBX-1). Bản này làm cho việc thêm remote không đổi được đích
  PR (gh ghim `--repo`, đích suy từ URL đã duyệt), nhưng năng lực ghi vẫn còn.
- `insteadOf` / `pushInsteadOf` trong cấu hình repo vẫn đổi được đích push thật; binding gắn URL push thật SAU khi áp insteadOf nên
  đổi sau khi duyệt sẽ bị từ chối, nhưng người duyệt chỉ thấy dạng che của URL đó.
- RV-7 (suy luận, chưa tái hiện): dừng tất cả giết `git push` trên mạng; server có thể vẫn cập nhật ref. Push lại cùng SHA idempotent.
- GitHub thật và gh có mạng: chưa kiểm (chỉ gh giả). Kết quả `gh pr view --json` trên GHE: UNKNOWN.
- git trên VPS (CAS cần ≥ 2.38), systemd/VPS/provider thật: UNKNOWN.
- Tham số vận hành (thời gian chờ đối soát, số lần thử): không chọn số nào; PROPOSED/UNKNOWN, cần chủ hệ thống quyết.

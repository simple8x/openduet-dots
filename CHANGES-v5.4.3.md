# OpenDuet-Dots v5.4.3: 3 bất biến ở ranh giới thực thi (từ df1fd74)

Trạng thái: **HOLD**. Không merge, không deploy, không release. Không tự APPROVE; chờ Dot audit độc lập.
systemd/VPS: chưa kiểm chứng, UNKNOWN.
Không rewrite. `api-agent.js`, `redact.js`, `batch.js` giữ nguyên từng byte.

Đối chiếu nguồn bạn chỉ định (Symphony, Codex sandbox, Bazel, SLSA, git update-ref, merge queue, Anthropic harness) nằm ở `ARCHITECTURE-MAP-v5.4.3.md`.

## Tái hiện trước khi sửa

`test/v543.test.js` có 13 test. Cả 13 FAIL trên df1fd74 (`git archive df1fd74` + file test, chạy bằng Node 22, bwrap thật):

| # | Test | Lỗi trên df1fd74 |
|---|---|---|
| 1 | `/goal` có dòng `/work`, `/fix` | `/goal 1. /work sửa A`: writer chạy |
| 2 | Ma trận bypass quyền cha × grant con giả × start/resume/retry/revise/approve | `start undefined/user_command/work`: chạy được |
| 3 | Test sửa nguồn rồi khôi phục (sửa, append, unlink, rename, chmod) | "sửa nguồn trong lúc test (dù khôi phục) không thành bằng chứng": vẫn PASS |
| 4 | evidenceBlock với 11 biến thể thiếu hay hỏng | "không có bằng chứng: phải chặn": không chặn |
| 5 | Nhánh đổi sau review (commit thêm rồi revert, amend, update-ref) | merge vẫn chạy |
| 6 | Commit đã pin không có commit gốc, hoặc worktree còn thay đổi | không ném `base_not_ancestor`/`stale_target` |
| 7 | PR khi base trên remote ≠ commit gốc đã test | không HOLD |
| 8 | Merge không xác nhận được | task `needs_you` (hỏi lại), không phải UNKNOWN |
| 9 | Việc con mồ côi mang grant "via" | "mồ côi: không sửa được": vẫn sửa được |
| 10 | Lớp 2: mọi kiểu đổi trong snapshot (nội dung, thêm, xoá, bit thực thi, symlink, thư mục) | không có hàm kiểm (`makeTestSnapshot is not a function`) |
| 11 | Lớp 1: test tự mở quyền ghi, sửa rồi khôi phục y hệt cả nội dung và quyền | vẫn PASS |
| 12 | Không có sandbox | bằng chứng vẫn có tree, dùng được để merge |
| 13 | verifyPinned: cây khác, thiếu cây, thiếu commit gốc | không có hàm (`pinReviewed is not a function`) |

Sau khi sửa: 13/13 PASS.

## 1. AUTHORITY: quyền của việc cha là trần của việc con

**Nguyên nhân gốc.** Trên df1fd74, grant của việc con được tạo từ chính dòng `/work` hoặc `/fix` trong nội dung `/goal` (`goals.js`: `cls.explicit && cls.edit ? {edit:true}`). Quyền vì thế đến từ văn bản của việc, không từ quyền thật của việc cha. Worker chỉ kiểm grant của chính việc, không kiểm chuỗi tổ tiên.

**Bất biến.** Một việc chỉ sửa code được khi nó có grant và mọi mục tiêu tổ tiên đều có quyền sửa và không đánh dấu deny-write. Thiếu việc cha mà con mang grant "via" thì fail closed.

**Sửa.**
- `core/goals.js:40`: grant con = `{...parent.grant, via}` khi và chỉ khi cha có `grant.edit === true` và không `denyWrite`; ngược lại `null`.
- `core/coordinator.js:73`: `/goal` không sửa thì cha mang `denyWrite: true`.
- `core/worker.js:134-136` `authority()`: đi ngược chuỗi tổ tiên (chặn vòng). Gặp mục tiêu không có quyền hoặc deny-write, hay mồ côi, thì trả `authority_ceiling`.
- Vẫn kiểm ở start, resume, answer (approve/revise/retry) và ở engine (`run.editGranted`, như v5.4.2).

**Test.** v543 #1, #2, #9.

## 2. EVIDENCE: test trên snapshot chỉ đọc, bằng chứng gắn đúng cây

**Nguyên nhân gốc.** Lệnh test chạy ngay trong worktree mà nó có quyền ghi. Bằng chứng chỉ so cây trước và sau, nên test có thể sửa nguồn, chạy, rồi khôi phục (A→B→A) và vẫn PASS. Bằng chứng không gắn commit. Bằng chứng cũ hay thiếu trường không chặn merge.

**Bất biến.** PASS chỉ khi lệnh test chạy trên bản xuất của đúng commit đã pin, gắn chỉ đọc do sandbox cưỡng chế, và sau khi chạy snapshot y hệt cây. Bằng chứng gồm `command`, `exit`, `tree`, `commit`, `base`, `readOnly`, `at`, do engine đo, agent không ghi được. Thiếu hoặc lệch bất kỳ trường nào thì không có Merge/PR.

**Sửa.**
- `orchestrator.js:301` `pinCommit()`.
- `orchestrator.js:366` `makeTestSnapshot()`: server đọc object git (`ls-tree`, `cat-file --batch`) của commit đã pin và tự ghi ra thư mục cạnh worktree. Git chỉ đọc nên chạy được ở mọi hồ sơ sandbox.
- `orchestrator.js:396` `snapshotUnchanged()`: so từng đường dẫn, kiểu file, bit thực thi và hash blob với cây.
- `orchestrator.js:1363`: lệnh test có `cwd` là snapshot.
  - Hồ sơ engine gắn thêm `--ro-bind` (`sandbox.js:26`).
  - Hồ sơ strict tự gắn chỉ đọc mọi thư mục không phải worktree đã xác minh; ghi nguồn trả EROFS (v53-e2e #24 `write:src`).
- `OD_BUILD_DIR` và `TMPDIR` trỏ vùng ghi riêng. Ở hồ sơ strict, env này bị lọc và output đi vào `/tmp` riêng (tmpfs) của sandbox.
- `orchestrator.js:1377`: `readOnly` chỉ true khi sandbox chạy.
- `sandbox.js:65`: không có sandbox mà cần chỉ đọc thì ném `ro_unavailable`, không chạy giả.
- `core/tasks.js:70-76` `evidenceBlock()`: chặn khi chưa test, mock, thiếu lệnh, exit≠0, không chỉ đọc, thiếu tree/base/commit, tree/base lệch, hoặc commit đã test ≠ commit đã review ≠ commit đã pin. Bằng chứng cũ (trước v5.4) cũng chặn.

**Test.** v543 #3, #4, #10, #11, #12; v53-e2e #24.

## 3. GIT EFFECT: tác động theo SHA đã pin, kiểm lại tại ranh giới

**Nguyên nhân gốc.** Merge dùng tên nhánh (ref đổi được), `commitWork` lúc merge commit cả thay đổi sau review, và chỉ so cây. Nhánh bị đổi lịch sử nhưng cây giống hệt vẫn merge. PR push nhánh mà không xác minh base trên remote.

**Bất biến.** Tác động chỉ chạy trên đúng commit đã review và pin. Trước tác động phải kiểm cả 5 điều:
- worktree sạch;
- HEAD của worktree = ref nhánh = SHA đã pin;
- cây của SHA = cây đã review;
- commit gốc là tổ tiên;
- đầu nhánh đích = commit gốc đã test.

Merge hay push đúng SHA, không dùng tên nhánh. Sau tác động kiểm lại. Lệch thì không báo xong: vô hiệu duyệt, hoặc UNKNOWN nếu tác động có thể đã xảy ra. Base trên remote chưa xác minh thì HOLD, không push.

**Sửa.**
- `orchestrator.js:1322`: reviewedCommit chỉ được đặt khi HEAD không đổi trong lúc review và worktree sạch.
- `orchestrator.js:314` `verifyPinned()`: mã lỗi `pin_mismatch`, `stale_target`, `base_not_ancestor`. Thiếu cây đã review hoặc commit gốc thì fail closed.
- `orchestrator.js:501`: `git merge --no-ff <sha>`, không commit thêm lúc merge.
- `orchestrator.js:508-510`: kiểm lại sau merge (cha 1 = commit gốc, cha 2 = SHA đã pin). Lệch thì ném `merge_unknown`.
- `core/worker.js:326-328`: `merge_unknown` → task dừng, outcome UNKNOWN, `run.status='unknown'`. Không hỏi Merge lại, không tự chạy lại.
- `orchestrator.js:1151` `openPr`:
  - `ls-remote` base phải = commit gốc đã test, nếu không thì `pr_base_unverified` (HOLD, trước khi push);
  - push `<sha>:refs/heads/<branch>`;
  - `ls-remote` sau push phải = SHA.
- `core/worker.js:58`: dấu duyệt gồm thêm commit đã pin và ref nhánh. `core/worker.js:294`: effect đòi `evidence.commit === reviewedCommit`.

**Test.** v543 #5, #6, #7, #8, #13; v542 merge base.

## Thay đổi hợp đồng (test cũ được cập nhật, không bỏ, không nới)

- Merge/PR giờ đòi bằng chứng đủ.
  - Fixture của v531, v532, v51-unit, v54, v541, v542 thêm `commit`, `readOnly`, `reviewedCommit`, `baseSha`.
  - v5-core "đề xuất": bằng chứng thiếu, mock hoặc cũ thì không có Merge/PR (trước đây vẫn có Merge khi bạn chọn).
- `testlib/e2e.js`: repo e2e mặc định có `testCmd: 'true'`. Lý do: không có lệnh test thì không có bằng chứng, nên không merge. Truyền `''` để bỏ.
- v5-e2e PR: fixture push `main` lên remote trước (PR chỉ khi base trên remote đã xác minh).
- v53-e2e #24, #25: probe in kết quả ra stdout thay vì ghi `res.json`/`net.txt` vào nguồn (nguồn chỉ đọc khi test). Thêm kiểm `write:src = EROFS`.
- v532 B4 e2e: bật sandbox (bằng chứng cần nguồn chỉ đọc được cưỡng chế).

## Kết quả cục bộ

Chạy với bwrap 0.9.0 và user thường `odtest`:

| Lượt | Kết quả |
|---|---|
| Node 18.20.8 | 228 test, 219 PASS, 0 FAIL, 9 SKIP |
| Node 20.20.2 | 228 test, 220 PASS, 0 FAIL, 8 SKIP |
| Node 22.24.0 | 228 test, 220 PASS, 0 FAIL, 8 SKIP |
| Root (v531+v532) × Node 18/20/22 | 27 test, 20 PASS, 0 FAIL, 7 SKIP mỗi lượt |
| Lặp e2e × 2 (gồm v541–v543) | 117 test, 111 PASS, 0 FAIL, 6 SKIP, không sót tiến trình |

SKIP không tính là PASS. Lý do SKIP giữ như v5.4.2: browser trên Node 18; các test chỉ chạy khi là root hoặc không phải root.

## Đột biến (mutation): mỗi chỗ kiểm phải được test bắt

Mỗi lần chỉ hỏng một chỗ trong code. Chạy v543, v542, v541, v54, v5-core với bwrap thật. Script: `/tmp/od/v54/mut4.py` (ngoài repo).

| Kết quả | Số lượng | Các đột biến |
|---|---|---|
| Bị bắt | 14/18 | ceiling-walk-off, ceiling-ignores-denywrite, orphan-child-ok, child-grant-from-line, ev-readonly-off, ev-commit-off, ev-fields-off, snapshot-ro-off, test-in-worktree, evidence-readonly-claimed, pin-ref-off, pin-ancestor-off, pin-tree-off, pr-base-check-off |
| Tương đương ở kết quả | 4/18 | xem dưới |

Lượt đầu bắt 10/18. Tám đột biến lọt; tôi thêm test #9–#13 cho từng lớp và chạy lại. Còn 4 đột biến không bắt được qua hành vi, vì một lớp khác chặn cùng kết quả. Tôi ghi rõ thay vì gọi là PASS:
- `snapshot-unchanged-off` (bỏ lời gọi so snapshot sau test): khi lớp chỉ đọc còn, test không đổi được snapshot nên lời gọi này không bao giờ quyết định kết quả. Bản thân hàm `snapshotUnchanged` được test trực tiếp (#10).
- `merge-by-branch` (merge theo tên nhánh): ngay trước đó `verifyPinned` đã kiểm ref nhánh = SHA, nên chỉ khác khi có tiến trình đổi ref đồng thời (R3).
- `review-pin-keeps-stale` (giữ commit sau review): khi đó `evidence.commit` ≠ `test.commit`, nên `evidenceBlock` chặn với `stale_evidence`.
- `worker-commit-gate-off` (bỏ kiểm commit ở Worker.effect): `evidenceBlock` kiểm cùng điều kiện ngay trước đó.

## Rủi ro còn lại (không tự tuyên bố đã đóng)

- **R1.** Không có sandbox (bwrap) thì không bao giờ có bằng chứng `readOnly:true`, nên không bao giờ Merge/PR (fail closed). Đây là cố ý; nếu VPS không có bwrap, merge bị chặn.
- **R2.** Thư mục bị ignore (vd `node_modules`) được nối symlink từ snapshot tới worktree. Chúng là input KHÔNG khai báo; test ghi được vào đó ở hồ sơ engine (không đổi cây đã commit). Cách đóng: khai báo phụ thuộc. Chưa làm.
- **R3.** Merge chưa nguyên tử. Giữa lúc kiểm đầu nhánh đích và `git merge` có cửa sổ race. Kiểm lại sau merge phát hiện được và chuyển UNKNOWN, nhưng không chặn được. Đường dẫn tới `merge_unknown` ở engine không tái hiện được trong test khi không có tiến trình ghi đồng thời; test #8 kiểm phía Worker bằng engine giả. Cách đóng: `merge-tree --write-tree` + `update-ref <new> <old>` (cần git ≥ 2.38; git trên VPS UNKNOWN).
- **R4.** Niêm phong bằng chứng là hash, không phải chữ ký. Ai ghi được `data/` thì giả được.
- **R5.** PR đã tạo có thể bị merge trên GitHub ngoài OpenDuet; OpenDuet không xác nhận việc đó.
- **R6.** Reviewer ở hồ sơ engine đọc worktree mà writer ghi được (GAP-B2 trong bảng ánh xạ).
- **R7.** systemd và VPS chưa kiểm chứng: UNKNOWN.

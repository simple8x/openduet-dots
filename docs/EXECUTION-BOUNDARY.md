# Ranh giới thực thi (execution boundary)

Tài liệu này mô tả đúng bốn invariant mà bản vá này đóng, và cách chứng minh
chúng bằng test. Bốn invariant này nằm **đúng ở ranh giới thực thi**; kiến trúc
router / admission / ticket+mandate / outbox / scheduler không bị đổi, và không
thêm tính năng mới.

    invariant 1  ISOLATION     worker và shell/test chạy trong sandbox kernel thật
    invariant 2  VERIFICATION  không commit/push khi chưa có test thật của harness
    invariant 3  STATE         lỗi không bao giờ thành DONE, không tự replay
    invariant 4  APPROVAL      push/PR luôn cần duyệt, duyệt bị bind và consume một lần

Mã: `orchestra/core/{isolation,sandbox_init,broker,state,verification,approvals,worker}.py`.

---

## 1. ISOLATION — sandbox kernel thật

### 1.1 Cấu trúc lần chạy

Mỗi lần chạy (agent phase hoặc verify phase) là **một cây tiến trình riêng**,
mở bốn namespace của kernel:

| namespace | công dụng |
|---|---|
| user | uid riêng cho lần chạy; khi có `newuidmap` thì map một dải uid thật, không thì `--map-root-user` (uid 0 *bên trong* namespace) |
| mount | chỉ những gì được cấp: không có DB, không có token, không có source core, không có `.git`, không có socket Docker |
| net | không có interface nào: **network default-deny** |
| pid | giết sandbox = giết mọi hậu duệ |

Lệnh thực thi:

    unshare --user [--map-users=0,0,65536 | --map-root-user] --mount --net --pid --fork \
            python3 orchestra/core/sandbox_init.py <plan.json>

### 1.2 Cây thư mục bên trong sandbox

    /work     workspace của task          (rw)  <- bản copy của repo, KHÔNG có .git
    /out      thư mục run của core        (rw)  <- spec.json và kết quả
    /worker   bundle runtime của worker   (ro)  <- chỉ tool_types/sandbox/tools/gitread/worker_main
    /run/broker.sock                      (rw)  <- cổng unix tới broker của core
    /usr /bin /sbin /lib /lib64           (ro)
    /etc/ld.so.cache, passwd, group, ...  (ro)

Không có: đường dẫn database, `ORCHESTRA_GITHUB_TOKEN`, API key, search key,
mã nguồn core (`orchestra/core`), `.git` (metadata và history), socket Docker.

Mọi bind được khai báo tường minh trong `isolation.py::SYSTEM_BINDS` và
`sandbox_init.py`; không có bind động theo đường dẫn tuyệt đối.

### 1.3 Broker thay cho proxy trong core

Worker **không** có mạng. Nó gọi model / search / fetch qua một unix socket do
core mở trong chính tiến trình core (`core/broker.py`). Broker giữ credential,
và cấp **capability theo lần chạy**:

* token bí mật phải trình mỗi lời gọi;
* capability: `model` / `search` / `fetch` (search+fetch chỉ cho task research);
* budget: max model calls, max tokens, max search calls, max fetch calls, deadline;
* **thu hồi** capability khi run kết thúc (`close_run`), kể cả khi run lỗi.

Hết budget thì broker từ chối và nói rõ lý do. Worker chỉ có thể đi qua một
cánh cửa duy nhất, và cánh cửa đó tính tiền và đếm.

### 1.4 Không có fallback local ở production

`isolation.mode`:

* `auto` — dùng sandbox kernel nếu kernel cho phép, nếu không thì báo lỗi
  (không tự chạy không cô lập);
* `strict` — **bắt buộc** sandbox kernel; kernel không có khả năng thì run fail
  ngay, không degrade;
* `local` — không dùng namespace; chỉ dành cho phát triển, không dùng ở production.

Chế độ `local` (chạy không cô lập) là **đường lối chỉ dành cho test và phát
triển**: nó cần biến môi trường `ORCHESTRA_ALLOW_UNSANDBOXED=1`, nên setting
trong database không đủ để tắt ranh giới trên máy chủ. Hành vi cũ (bản vá
vòng 1) được tái hiện trong `tests/legacy.py`, chỉ dùng bởi test, để chứng
minh 4 regression test thực sự bắt được hành vi cũ.

### 1.5 Kill toàn bộ process tree

`SandboxRunner._kill_tree` dùng `killpg` trên process group của lần chạy rồi
`proc.kill()`, và luôn được gọi khi timeout hoặc khi tiến trình còn sống sau
`wait()`. Worker có thể spawn tiến trình con (nền, shell lồng nhau) — chúng
cùng nằm trong pid namespace và cùng process group nên đều bị giết.

Kiểm chứng: `tests/test_isolation.py::test_a_timeout_kills_the_whole_process_tree`
(spawn 2 tiến trình con, timeout, cả hai cùng chết) và
`::test_the_run_uses_the_kernel_sandbox`, `::test_only_the_workspace_and_the_bundle_are_visible`,
`::test_the_core_source_is_not_visible`, `::test_the_sandbox_has_no_network`,
`::test_the_strict_mode_refuses_to_run_without_the_kernel`.

---

## 2. VERIFICATION — bằng chứng thật, trên snapshot bất biến

### 2.1 Lệnh test đến từ harness, không phải từ agent

    "verification": {
      "commands": ["python3 -m pytest -q"],       // toàn cục
      "per_repo": {"myapp": ["make test"]},        // theo repo
      "timeout_s": 900,
      "required": true,
      "skip_exit_codes": [77]
    }

Agent có thể chạy bất cứ lệnh nào trong lúc làm việc; **chỉ lệnh của harness mới
tính là bằng chứng**. Vì vậy `exit 0` của một lệnh tùy ý, hay
`failed_commands=[]`, **không phải** bằng chứng.

### 2.2 Snapshot bất biến

Test chạy trên snapshot trích từ **tree SHA** của candidate, không chạy trên
working tree:

    git archive --format=tar <tree-sha> | tar -x -C <snapshot>

Snapshot không có `.git`, không có history, không có nhánh khác. Test thấy đúng
những gì commit sẽ chứa. Sandbox verify chạy trong cùng kiểu cách ly (mount +
net + pid namespace riêng), với uid của worker.

### 2.3 Verdict

    PASS      exit 0 của tất cả lệnh harness      -> mới được commit
    FAIL      exit khác 0                          -> chặn
    SKIP      exit trong skip_exit_codes (77)      -> chặn
    TIMEOUT   hết thời gian                        -> chặn
    UNKNOWN   không có lệnh / snapshot lỗi         -> chặn

Chỉ PASS mở đường. Bảy trạng thái khác chặn commit, push và pull request.

### 2.4 Evidence bind đủ thứ

Bảng `evidence`:

    id, ticket_id, verdict,
    candidate_sha, tree_sha, base_sha, branch, repo,
    test_commands, exit_codes, logs_path,
    policy_revision, epoch, reviewer_verdict, created_at

Sau khi commit được tạo từ tree đã verify, `bind_commit()` ghi `candidate_sha`
vào evidence — nối chuỗi:

    tree -> evidence(PASS) -> commit -> approval -> push exact sha

Kiểm chứng: `tests/test_regressions.py::TestRegressionSkipIsNotEvidence`
(test bị SKIP vẫn không push), `::TestRegressionExtraCommit`
(commit thêm sau khi verify bị từ chối), `tests/test_git.py` (stage -> evidence ->
approval -> push exact sha).

---

## 3. STATE — lỗi không bao giờ thành DONE

### 3.1 Máy trạng thái

    queued -> claimed -> running -> verifying -> awaiting_approval -> dispatching -> done
               |          |          |              |                   |
               +----------+----------+--------------+-------------------+--> failed
               +----------+----------+--------------+--------------------> cancelled
               +----------+----------+--------------+--------------------> unknown

* `done` chỉ đạt được khi có **effect receipt đã verify**: sau khi push, core
  đọc lại SHA trên remote (`git ls-remote`) và chỉ ghi `done` khi remote đúng
  bằng candidate SHA đã test.
* `failed`: worker fail, hết lượt (max-turn), timeout, tiến trình lỗi, result
  thiếu/hỏng, verification không PASS, dispatch bị từ chối. Tất cả đều **không**
  dispatch effect.
* `unknown`: kết quả không xác định. **Không bao giờ tự replay** — chỉ người mới
  xử lý được (`resume()` từ chối với lý do rõ ràng).

### 3.2 Claim và transition là atomic

`state.py::TaskState.claim` là một `UPDATE ... WHERE id=? AND status='queued'`
có kiểm tra `rowcount`: chỉ một worker thắng. `transition` là compare-and-set
theo danh sách trạng thái nguồn được phép; nếu trạng thái đổi dưới chân thì
thao tác thất bại thay vì ghi đè.

### 3.3 Crash recovery

`state.py::TaskState.recover()`, chạy ở đầu mỗi `tick()`: task đang
`claimed/running/verifying/dispatching` mà lease đã hết hạn (tiến trình chết)
chuyển sang `unknown`, kèm log. Không tự chạy lại, vì không thể biết effect
đã được áp dụng hay chưa.

### 3.4 Cancel

`cancel()` giết process tree của run đang chạy, chuyển task sang `cancelled`,
và task ở `cancelled không thể đi tiếp. `stop()` dọn pending action của worker.

Kiểm chứng: `tests/test_regressions.py::TestRaceAndCancellation`
(timeout -> không push gì), `tests/test_state.py` (claim race, transition CAS,
recover, cancel).

---

## 4. APPROVAL — duyệt bị bind, consume một lần, push đúng SHA

### 4.1 Mặc định: luôn cần duyệt

`approval.require_for_push=true` và `require_for_pull_request=true`.
Trong `_check_dispatch()`, nếu cấu hình bị tắt thì **chặn** (trả về lý do
"pushing without an approval is not allowed") — không có policy bypass.

### 4.2 Approval bind 8 trường

    repo, branch, base_sha, candidate_sha, evidence_id, action,
    policy_revision, epoch

Cộng thêm approver và thời hạn (TTL). Người duyệt duyệt **đúng commit đó**,
đúng base đó, đúng evidence đó, đúng revision chính sách và đúng epoch.

### 4.3 Kiểm lại toàn bộ điều kiện tại điểm dispatch

Ngay trước khi push, core đọc lại:

1. ticket đang ở `dispatching`;
2. approval status = `approved`, chưa hết hạn;
3. epoch khớp;
4. policy_revision khớp (chính sách đổi sau khi duyệt -> chặn);
5. candidate SHA của approval khớp ticket;
6. evidence khớp ticket, verdict = PASS, evidence trỏ đúng commit và đúng tree;
7. HEAD của nhánh local = candidate SHA (nhánh không bị dời sau khi verify);
8. base trên remote không đổi;
9. nhánh remote chưa tồn tại với SHA khác.

### 4.4 Consume đúng một lần (CAS)

`approvals.consume()`:

    UPDATE approvals SET status='consumed'
     WHERE id=? AND status='approved' AND epoch=? AND candidate_sha=?

`rowcount != 1` -> từ chối. Hai dispatch chạy đua chỉ một thắng; một approval
cũ bị replay không thắng; approval bị deny/expire/consume rồi đều bị chặn.

### 4.5 Push đúng SHA, không push tên nhánh

`git.push_exact(ticket_id, candidate_sha, branch)` chạy:

    git push origin <sha>:refs/heads/<branch>

Tức là push **đúng commit đã test**, không phải tên nhánh có thể bị dời giữa
lúc verify và lúc push. Sau đó core đọc lại remote và so sánh.

Kiểm chứng: `tests/test_security.py` (deny/expire/replay/epoch/policy-change/
branch-moved/base-moved đều chặn), `tests/test_git.py`
(`test_the_push_sends_the_exact_sha`), `tests/test_regressions.py`
(đã từ chối approval rồi resume vẫn không push).

---

## 6c. Vòng 4: ba lỗi còn sót

| # | Lỗi | Sửa | Test |
|---|---|---|---|
| 1 | copy bỏ sót **thư mục** thường (`isfile` trên thư mục là false) → cây repo mất thư mục con, và copy-back xoá file gốc | `_copy_out` giữ **mọi thư mục thường**, chỉ bỏ `.git`, symlink (giữ nguyên dạng symlink) và special file; phía đích, mọi thành phần đường dẫn là symlink thì **từ chối** (`_safe_destination`), không ghi file xuyên qua symlink | `test_a_nested_directory_survives_the_copy_in_and_out` |
| 2 | trong *một* lệnh harness, source đang test vẫn sửa được rồi tự kiểm → evidence PASS cho tree đã bị sửa | source được mount **read-only thật** (`/work` bind `ro` trong kernel sandbox); output riêng ở `/out` (`TMPDIR`/`HOME` → `/out/tmp`); **nghiệm thu không chỉ exit 0**: sau mỗi lệnh, digest của cây được so lại với digest lúc trích → cây bị sửa thì verdict FAIL | `test_a_command_cannot_rewrite_the_source_and_then_pass` |
| 3 | PR lỗi nhưng ticket vẫn DONE, receipt `verified=true`, `pr_url` rỗng | tách **hai effect**: `receipt.push` và `receipt.pull_request`; push xong nhưng PR lỗi → trạng thái **`partial`** (không phải DONE) với receipt đầy đủ; push "thành công" mà remote không hiện SHA → **`unknown`** (không tự replay) | `test_a_failed_pull_request_leaves_the_task_partial` |

Thêm: **file result của worker được đọc không theo symlink** (`O_NOFOLLOW` + phải là
file thường trong thư mục run), vì worker ghi được vào thư mục output.

Trạng thái mới `partial`: effect một phần đã áp dụng (đã push) nhưng effect thứ
hai chưa (chưa có PR). Người dùng phải xử lý, không tự động chạy lại.

## 5. Chuỗi đầy đủ của một task code

    core                 worker (sandbox)              harness            remote
      |                        |                         |                  |
      | claim (CAS)            |                         |                  |
      | copy repo -> /work     |                         |                  |
      |----------------------->| agent loop (no net, no creds)                  |
      |                        |---- model/search/fetch -> broker (cap+budget)|
      | copy back, stage tree  |                         |                  |
      | git archive tree -> snapshot                      |                  |
      |---------------------------------> run test in sandbox                    |
      |                        |                  verdict PASS                |
      | commit tree (chỉ khi PASS)                                              |
      | evidence.bind_commit(candidate)                                        |
      | approval.request(bind 8 trường)     |                  |             |
      |---------------- con người duyệt ---->|                  |             |
      | consume approval (CAS, 1 lần)       |                  |             |
      |---------------- push exact sha ------------------------------------->|
      | read back remote sha == candidate                                  |
      | ticket = done + effect receipt                                      |

---

## 6. Test và bằng chứng

    python3 -m unittest discover -s tests          # 80 test, OK
    ORCHESTRA_LEGACY=1 python3 -m unittest tests.test_regressions
                                                    # đúng 4 FAIL (đỏ trước khi sửa)
    python3 -m unittest tests.test_round3          # 6 test của vòng 3

4 lỗi được tái hiện (đỏ trước fix, xanh sau fix):

| lỗi báo cáo | test hồi quy |
|---|---|
| worker đọc file tuyệt đối ngoài workspace | `test_shell_cannot_read_a_file_outside_the_workspace` |
| sửa xong bỏ qua test vẫn push | `test_a_skipped_harness_test_blocks_the_push` |
| worker max-turn/failed vẫn push | `test_a_timeout_kills_the_run_and_pushes_nothing` |
| thêm commit sau gate vẫn push | `test_a_commit_after_the_verification_is_refused` |

Thêm: race/cancel/crash (`tests/test_state.py`, `tests/test_regressions.py`),
và test sandbox kernel thật (`tests/test_isolation.py`).

## 6b. Vòng 3: năm lỗi còn sót, và cách chứng minh chúng

Vòng review thứ ba tìm ra năm lỗi còn sống trong bản vá vòng 2. Tất cả đã
đóng. Mỗi lỗi có một test riêng trong `tests/test_round3.py`, và test đó **đỏ
trên commit trước, xanh trên commit này** — CI tự kiểm bằng `git worktree` tại
`HEAD~1`.

| # | Lỗi | Sửa | Test |
|---|---|---|---|
| 1 | copy-back dereference symlink: symlink trỏ ra ngoài bị host đọc và copy thật vào repo | `_copy_back` không bao giờ dereference: symlink và special file bị **từ chối và ghi log** (`artifact.refused`); `_copy_out` copy symlink bằng chính nó | `test_a_symlink_to_a_host_file_is_not_copied_into_the_repository` |
| 2 | `isolation.mode=auto` tự fallback chạy ngoài sandbox khi kernel không có namespace | **fail closed**: auto và strict đều ném `IsolationError` khi không có kernel sandbox; chế độ `local` (chạy không cô lập) cần thêm biến môi trường `ORCHESTRA_ALLOW_UNSANDBOXED=1`, setting trong database không đủ | `test_auto_refuses_to_run_when_the_kernel_sandbox_is_missing` |
| 3 | snapshot test không bất biến: lệnh harness thứ nhất sửa cây, lệnh sau PASS, evidence lại PASS cho tree gốc | mỗi lệnh harness nhận **một bản trích mới** của cùng tree SHA; cây candidate được mount **read-only** tại `/candidate` và đóng băng trên host; evidence lưu `snapshot_digest` | `test_a_command_cannot_make_the_next_one_pass` |
| 4 | worker exit code khác 0 vẫn được chấp nhận nếu file result ghi `status=done` | `_agent_phase` bắt buộc `exit_code == 0`; file result không phải bằng chứng | `test_a_worker_that_exits_with_an_error_is_refused` |
| 5 | cancel đúng trước push: ticket bị báo `cancelled` trong khi effect vẫn chạy, receipt rỗng, ticket treo `dispatching` | `cancel()` từ chối khi task đang `dispatching` và **không** đổi trạng thái; `stop()` chỉ hủy được task chưa chạy effect; `_fail` không chặn `dispatching` nữa (task treo không còn); receipt + chuyển `done` là **một transaction** | `test_a_cancel_during_the_dispatch_does_not_fake_a_cancelled_ticket`, `test_a_refused_dispatch_does_not_stay_dispatching` |

Ngoài ra: **không còn bypass `legacy_execution` trong production**. Hành vi cũ
bị chuyển sang `tests/legacy.py` (chỉ dùng trong test), nên database của
máy chủ không thể bật lại đường tắt. Chế độ `local` cũng cần biến môi trường
để bật.

CI: `.github/workflows/ci.yml`

* job `unit` — chạy toàn bộ test, cài `uidmap` và `bubblewrap`;
* job `regressions-are-red-before-the-fix` — chạy `ORCHESTRA_LEGACY=1` và **assert
  đúng 4 dòng FAIL** xuất hiện, để bằng chứng "đỏ trước fix" không bị mất;
* job `in-docker` — chạy lại trong container.

---

## 7. Còn thiếu (đã biết, chưa đóng)

- **Prompt injection**: sự kiện không tin cậy vẫn điều khiển agent. Đã giảm bề
  mặt bằng admission + cô lập kernel, nhưng chưa loại bỏ.
- **Bản đồ uid đầy đủ**: cần `newuidmap` (gói `uidmap`). Ở môi trường không
  có helper, worker chạy với uid 0 *bên trong* namespace (vẫn bị chặn bởi
  mount/net/pid + drop capability). CI cài `uidmap` để kiểm tra đường đầy đủ.
- **AF_UNIX**: broker giữa core và worker dùng unix socket. Host chặn AF_UNIX
  không chạy được đường worker (và test tương ứng bị skip kèm lý do). Đây là
  giới hạn của nền tảng, không phải của thiết kế.
- **`/proc`**: không mount được procfs mới bên trong user namespace trên host
  ghi `/proc` bị khoá; sandbox chạy không có `/proc`. Một số công cụ cần
  `/proc` sẽ không chạy.
- **Sandbox không có seccomp cứng**: mới có namespace + drop capability.
- **Cây ứng viên được mount read-only nhưng lệnh harness chạy trên một bản
  copy ghi được**: bản copy được trích lại từ tree SHA cho từng lệnh nên nó
  luôn giống tree, nhưng một lệnh harness vẫn có thể sửa bản copy của nó
  (ví dụ tạo file cache). Điều này không ảnh hưởng verdict vì lệnh sau
  luôn nhận bản trích mới; muốn siết thêm thì phải chạy test với cây
  read-only thật, đánh đổi với các test cần ghi vào thư mục nguồn.
- **Docker socket**: không được bind vào sandbox, nhưng nếu chạy Orchestra trong
  container có `/var/run/docker.sock`, socket đó nằm trong mount namespace của
  core — cần `ProtectSystem`/cắm volume riêng ở tầng deploy.
- **Chưa có ký bằng chứng**: evidence lưu trong DB, chưa ký số.

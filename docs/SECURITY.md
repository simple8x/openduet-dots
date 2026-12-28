# Bảo mật

Bản này ghi lại từng phát hiện của đợt review, cách sửa, và phần còn lại chưa đóng.

Ranh giới thực thi (isolation, verification, state, approval) được mô tả chi tiết
ở [docs/EXECUTION-BOUNDARY.md](EXECUTION-BOUNDARY.md). Tài liệu này giữ phần tổng
quan và danh sách phần còn thiếu.

## 1. Các phát hiện đã sửa

| # | Phát hiện | Cách sửa | Test hồi quy |
|---|---|---|---|
| 1 | Worker đọc file tuyệt đối ngoài workspace | sandbox chỉ nhận đường dẫn tương đối; resolve bằng realpath; chặn symlink ra ngoài | test_security.py::TestSandboxEscape |
| 2 | Worker ghi sang thư mục bên cạnh | so sánh theo thành phần đường dẫn (không phải tiền tố chuỗi), nên "ws-evil" cạnh "ws" bị chặn | ::test_sibling_directory_is_refused |
| 3 | Token lọt vào shell của worker | môi trường worker dựng lại từ allowlist, không kế thừa; tên biến chứa token/secret/key/password/credential bị loại | ::TestTokenLeak |
| 4 | Task nghiên cứu được cấp tool ghi file và chạy shell | tool surface theo loại task: code / research / ops; research chỉ đọc, search, fetch, ghi report | ::TestToolSurfaceByKind |
| 5 | Lệnh test exit 1 nhưng vẫn commit/push và báo DONE | **sửa ở tận gốc**: lệnh test do harness chỉ định, chạy trên snapshot bất biến của tree, verdict FAIL/SKIP/TIMEOUT/UNKNOWN đều chặn commit và push | ::test_a_skipped_harness_test_blocks_the_push |
| 6 | Approval bị từ chối nhưng resume vẫn push | approval bind 8 trường, consume CAS đúng một lần ngay tại dispatch; deny/expire/replay/epoch đổi đều chặn | ::test_denied_approval_cannot_be_resumed_into_a_push |
| 7 | Token clone nằm trong remote URL và .git/config | URL sạch; credential đi qua GIT_ASKPASS (file 700 ngoài workspace); scrub .git/config sau clone | ::TestGitCredentialHygiene |
| 8 | API mặc định cho đọc dữ liệu không auth | mọi endpoint (kể cả đọc) cần token; so sánh constant-time; bind mặc định 127.0.0.1 | ::TestApiAuth, test_api.py |
| 9 | Worker không cách ly khỏi DB và credentials | **sửa ở tận gốc**: worker chạy trong sandbox kernel (user/mount/net/pid namespace), chỉ thấy workspace + bundle; không có DB, không có credential, không có `.git`, không có core source | ::test_the_core_source_is_not_visible, ::test_only_the_workspace_and_the_bundle_are_visible |
| 10 | Worker dùng chung OS user với core, đi vòng để dò đường dẫn DB | uid riêng trong user namespace; capability token theo từng run; network default-deny | ::test_the_run_uses_the_kernel_sandbox, ::test_the_sandbox_has_no_network |
| 11 | Task research cũng có tool ghi file và chạy shell | tool surface theo loại task + capability của broker theo loại task (research chỉ search/fetch) | ::TestToolSurfaceByKind |
| 12 | Worker.status=failed / max-turn / cancel / timeout vẫn có thể thành DONE | máy trạng thái với transition CAS; `done` chỉ khi có effect receipt đã verify (đọc lại SHA remote); `unknown` không tự replay | ::test_a_timeout_kills_the_run_and_pushes_nothing |
| 13 | Push theo tên nhánh mutable | push đúng SHA đã test (`git push origin <sha>:refs/heads/<branch>`), rồi đọc lại remote để xác nhận | ::test_the_push_sends_the_exact_sha |
| 14 | Timeout/stop chỉ giết tiến trình trực tiếp | kill toàn bộ process tree (killpg + kill, trong pid namespace) | ::test_a_timeout_kills_the_whole_process_tree |
| 15 | copy-back dereference symlink trỏ ra ngoài, host đọc file bí mật và copy vào repo | `_copy_back` không bao giờ dereference: symlink và special file bị từ chối, ghi log `artifact.refused`; `_copy_out` giữ symlink là symlink | ::test_a_symlink_to_a_host_file_is_not_copied_into_the_repository |
| 16 | `isolation.mode=auto` tự fallback chạy ngoài sandbox khi kernel không có namespace | fail closed: auto và strict ném `IsolationError`; chế độ `local` cần `ORCHESTRA_ALLOW_UNSANDBOXED=1` | ::test_auto_refuses_to_run_when_the_kernel_sandbox_is_missing |
| 17 | Snapshot test không bất biến: lệnh harness sửa cây, lệnh sau PASS, evidence PASS cho tree gốc | cây ứng viên được mount **read-only** vào sandbox (vòng 4 siết lại: không còn bản copy ghi được); evidence lưu `snapshot_digest`, `source_unchanged`, `source_read_only` | ::test_a_command_cannot_make_the_next_one_pass, ::test_a_command_cannot_rewrite_the_source_and_then_pass |
| 18 | Worker exit code khác 0 vẫn được chấp nhận khi file result ghi `status=done` | `_agent_phase` bắt buộc `exit_code == 0` | ::test_a_worker_that_exits_with_an_error_is_refused |
| 19 | Cancel đúng trước push: ticket báo `cancelled` trong khi effect vẫn chạy, receipt rỗng, ticket treo `dispatching` | `cancel()` từ chối ở trạng thái `dispatching` và không đổi trạng thái; `stop()` chỉ hủy task chưa chạy effect; `_fail` không chặn `dispatching`; receipt + `done` là một transaction | ::test_a_cancel_during_the_dispatch_does_not_fake_a_cancelled_ticket, ::test_a_refused_dispatch_does_not_stay_dispatching |
| 20 | Copy bỏ sót thư mục thường → cây repo mất thư mục con, file gốc bị xoá khi copy-back | `_copy_out` giữ mọi thư mục thường; phía đích chặn ghi xuyên qua symlink; file result của worker đọc bằng `O_NOFOLLOW` | ::test_a_nested_directory_survives_the_copy_in_and_out |
| 21 | Trong một lệnh harness, source đang test sửa được rồi tự kiểm → evidence PASS cho tree đã bị sửa | source mount read-only thật; output riêng `/out`; digest của cây so lại sau mỗi lệnh (nghiệm thu không chỉ exit 0) | ::test_a_command_cannot_rewrite_the_source_and_then_pass |
| 22 | PR lỗi nhưng ticket vẫn DONE, receipt `verified=true`, `pr_url` rỗng | tách receipt `push` và `pull_request`; PR lỗi → trạng thái `partial`; push không xác minh được → `unknown` | ::test_a_failed_pull_request_leaves_the_task_partial |
| 23 | `git archive` làm bằng chứng của cây: attributes có thể loại/biến đổi file | manifest đọc thẳng từ Git object tree (path, mode, hash blob); cây được test và cây được commit là cùng một object | ::test_an_archive_is_not_the_tree |
| 24 | `git add` đi qua clean filter: nội dung trong index khác nội dung trên đĩa | index dựng bằng `update-index --index-info` từ manifest, không dùng `git add` | ::test_the_materialised_directory_is_the_tree |
| 25 | Copy-in rồi copy-back không sửa gì phải cho lại đúng tree SHA | copy-in dựng từ tree; copy-back dựng index từ manifest; bất biến: `stage(manifest(materialize(T))) == T` | ::test_a_task_without_a_change_keeps_the_tree_of_the_base |
| 26 | Đối tượng không hỗ trợ (submodule, special file, symlink ra ngoài) bị âm thầm xoá | HOLD toàn bộ kết quả, không stage một nửa; validate hết rồi mới ghi index | ::test_a_submodule_is_refused, ::test_a_special_file_is_refused, ::test_a_symlink_out_of_the_tree_is_refused |
| 27 | Exit 0 của lệnh tuỳ ý được coi là bằng chứng | harness phải khai báo số test, số fail, số skip; không có báo cáo thì HOLD; 0 test, skip, báo cáo của cây khác → HOLD | ::test_exit_zero_without_a_report_holds, ::test_zero_tests_is_not_a_pass |
| 28 | Timeout / mất response / crash bị coi là FAIL có thể retry | effect ledger bốn trạng thái: confirmed / not_applied / unknown / partial; timeout và crash là `unknown`, không tự replay | ::test_the_effect_is_unknown_and_not_failed, ::test_the_effect_stays_dispatched_and_becomes_unknown |
| 29 | Approval bị tiêu rồi nhưng chưa có intent nào trên sổ | consume approval và ghi intent trong MỘT transaction (core/effects.py::begin) | ::test_the_approval_and_the_intent_appear_together |
| 30 | Recovery đánh dấu tiến trình còn sống là crash | effect có owner + lease + fencing token; recovery chỉ chạm effect lease hết hạn mà owner không còn heartbeat | ::test_an_effect_of_a_live_owner_is_left_alone, ::test_a_late_attempt_may_not_settle_a_settled_effect |
| 31 | Image deploy không mở được sandbox: thiếu `unshare`/`newuidmap`, và compose drop hết capability nên kernel từ chối user namespace | image cài `util-linux` + `uidmap`; R7: compose mặc định non-root, cap_drop ALL, strict; CI privileged chỉ lab, không chứng minh production | job `in-docker` của workflow |
| 32 | Vùng output thuộc root: khi có uid range mapping thật, worker không phải root nên không ghi được report → mọi run kết thúc ở HOLD | vùng output được chuyển sang uid mà worker chạy (`_chown_to_worker`); test hồi quy đỏ-trước/xanh-sau | ::test_the_worker_can_write_in_the_output_area |
| 33 | Worker ghi được vào control plane: `/out` là cả thư mục của task nên worker (kể cả tiến trình sống sót) ghi đè được `verdict.json` của harness → evidence có thể bị giả mạo | `/out` chỉ là **một** thư mục port của lệnh (`<phase>/port`); log, report, plan nằm ngoài `/out`; plan bind read-only ở `/run/spec.json` | ::test_the_worker_cannot_write_the_report_of_the_control_plane |
| 34 | Capability drop là no-op: `drop_capabilities()` chạy **sau** `setuid` nên `PR_CAPBSET_DROP` fail (EPERM), bounding set giữ nguyên 41 capability; vòng lặp bắt đầu từ 1 nên `CAP_CHOWN` không bị bỏ | bỏ capability **trước** khi đổi uid (lúc còn CAP_SETPCAP), vòng lặp từ 0, kiểm tra mã lỗi của `prctl`, và `capset` xoá effective set | ::test_no_capability_survives_in_the_sandbox |
| 35 | Bit thực thi của file bị mất khi freeze (`chmod 0444`) → mọi repo có file 100755 luôn HOLD, vì lần quét sau thấy mode khác | freeze theo mode của manifest (0555 cho file chạy được) và quét lại theo manifest | ::test_the_manifest_of_the_candidate_is_the_manifest_of_the_tree |
| 36 | Path chứa newline làm hỏng manifest và **xoá sạch index** của workspace (`read-tree --empty` chạy trước khi `update-index` thất bại) | record index tách bằng NUL (`update-index -z`), index dựng trong file riêng và chỉ thay thế khi thành công; path có newline hash riêng | ::test_the_manifest_holds_the_path_the_mode_and_the_blob |
| 37 | Timeout / remote im lặng bị ghi là NOT_APPLIED → task failed → push bị phát lại | remote trả lời hay không là hai trạng thái khác nhau (`git.remote_ref`); timeout và remote im lặng là UNKNOWN | ::test_a_silent_remote_leaves_the_effect_unknown |
| 38 | Mở PR khi ledger **chưa** có PUSH_CONFIRMED (kết quả của `confirm()` bị bỏ qua) | chỉ mở PR khi `confirm()` trả về đúng; task được duyệt push+PR không bao giờ done khi thiếu PR xác nhận | ::test_a_task_that_needs_a_pull_request_is_not_done_without_one |
| 39 | Attempt cũ vẫn được owner cũ chốt lại sau khi attempt mới đã thay thế | attempt mới **thu hồi** attempt cũ thành unknown trong cùng transaction; token của attempt phải khớp khi chốt | ::test_a_new_attempt_takes_the_old_one_over |
| 40 | CI có thể **xanh khi không chạy test nào**: `tee \| tail` nuốt mất mã lỗi của docker, và kiểm tra suite chỉ in số liệu | `set -o pipefail` + `PIPESTATUS`, bắt buộc có `Ran N tests` với N>0, fail khi `skipped>0`, và vòng lặp nhóm lấy danh sách từ `tests/test_*.py` | job `suite` của workflow |
| 41 | `cap_add: SYS_ADMIN` trong compose dựa trên lý do sai (user namespace không cần capability) → service cầm quyền mount được | bỏ `cap_add`, dùng `seccomp=unconfined` + `cap_drop: ALL` + `no-new-privileges`; job `in-docker` chạy đúng posture của compose | job `in-docker` của workflow |
| 42 | **Còn mở**: candidate tự chấm điểm — `conftest.py` của cây ứng viên ghi thẳng `verdict.json` và ép exit code 0 → verdict PASS cho một cây có test đang fail | report phải do harness **ngoài cây ứng viên** sinh ra, và test của cây phải chạy trong tiến trình con để report không thể bị giả mạo | chưa có test |

## 2. Mô hình cách ly hiện tại

    +----------------------- core process (giữ mọi credential) ------------------+
    |  DB (SQLite)   token git   API key   search key   token API                |
    |       |             |            |           |           |                       |
    |       |        broker unix socket (per-run capability + budget)               |
    +-------+-------------+------------+-----------+---------------------------+
            |  spec.json (chỉ goal + đường dẫn workspace, không secret)
            v
    +------------- worker process (kernel sandbox, không credential nào) ---------+
    |  unshare --user --mount --net --pid --fork                               |
    |  user namespace  : uid riêng của lần chạy                                |
    |  mount namespace : /work (rw) /out (rw) /worker (ro) + /usr,/bin,/lib     |
    |                    không có DB, token, core source, .git, docker socket    |
    |  net namespace   : không có interface -> network default-deny              |
    |  pid namespace   : giết sandbox = giết mọi hậu duệ                        |
    |  env allowlist   : PATH, LANG, HOME=/work, TMPDIR=/work/.tmp               |
    |  tool theo loại task; không có git push, không có DB                       |
    +-----------------------------------------------------------------------------+

Sau khi worker kết thúc, **core** (không phải agent) thực hiện:

    stage tree -> verify (harness, snapshot bất biến) -> commit -> approval
              -> dispatch (consume approval 1 lần) -> push exact sha
              -> đọc lại remote -> effect receipt -> done

Chỉ thực hiện khi **tất cả** điều sau đúng tại điểm dispatch:

* verdict của harness = PASS (FAIL/SKIP/TIMEOUT/UNKNOWN đều chặn),
* approval còn hiệu lực, đúng epoch, đúng policy revision, đúng candidate SHA,
* evidence trỏ đúng commit và đúng tree,
* HEAD nhánh local và base trên remote không đổi,
* approval được consume bằng compare-and-set, đúng một lần.

## 3. Điều đã làm khác

- Token API: lấy từ biến môi trường, nếu không có thì sinh và ghi vào data/api.token
  (chmod 600), không lưu trong database.
- Token git: database chỉ lưu *tên* biến môi trường.
- Thư mục data/specs (700) chứa spec của worker, xoá ngay sau khi dùng.
- Lệnh shell của worker: timeout cứng, bị kill **cùng cả process tree**, không
  kế thừa biến môi trường.
- Agent không bao giờ merge; token agent không cần quyền merge.
- Agent làm việc trên bản copy của repo **không có `.git`**; core giữ toàn bộ
  git metadata và tự stage/commit/push.
- Lệnh test của harness chạy trong snapshot tách rời, không chạy trong workspace
  đang sửa.

## 4. Lỗ hổng còn lại (đã biết, chưa đóng)

- **Prompt injection**: sự kiện không tin cậy điều khiển agent. Admission (3 trích dẫn,
  người gửi phải trong danh sách) + cô lập kernel giảm bề mặt tấn công nhưng không
  loại bỏ. Agent vẫn có thể viết nội dung tùy ý trong workspace; cổng kiểm chứng
  và phê duyệt là lớp phòng thủ cuối.
- **Bản đồ uid đầy đủ**: cần `newuidmap`/`newgidmap` (gói `uidmap`). Ở môi
  trường không có helper, worker chạy với uid 0 *bên trong* user namespace (vẫn bị
  giới hạn bởi mount/net/pid namespace và đã drop capability). CI cài `uidmap`.
- **`/proc` trong sandbox**: không mount được procfs mới bên trong user namespace
  khi host ghi `/proc` bị khoá. Sandbox chạy không có `/proc`.
- **Seccomp**: chưa có filter seccomp cứng; mới có namespace + drop capability +
  `PR_SET_NO_NEW_PRIVS`.
- **Docker socket**: không được bind vào sandbox. Nhưng nếu Orchestra chạy trong
  container có `/var/run/docker.sock`, socket nằm trong mount namespace của core —
  cần cắm volume riêng / `ProtectSystem` ở tầng deploy.
- **Bypass `legacy_execution`**: đã bỏ khỏi production. Hành vi cũ nằm trong
  `tests/legacy.py` và chỉ được bật bởi test; setting trong database không còn
  đường tắt nào.
- **Proxy/broker**: đã có capability theo run, budget và thu hồi khi run kết thúc,
  nhưng chưa có quota cứng theo *người dùng* hay theo giờ ngoài budget của run.
- **Chưa có CLI shim**: chưa gắn gh/git vào tài khoản deployment và chặn CLI khác.
- **Chưa có kiểm tra credential helper** (git credential.*, http.*extraheader).
- **Chi phí**: cost_usd chưa nối bảng giá thật.
- **Không có giao diện web**: API là đủ, nhưng chưa có dashboard.

## 5. Lớp phòng thủ cuối cùng ở tầng deploy

Bật branch protection trên nhánh chính, không cấp quyền merge cho token của
agent, và chạy daemon dưới user riêng:

    [Service]
    User=orchestra
    ProtectSystem=strict
    ReadWritePaths=/var/lib/orchestra
    InaccessiblePaths=/var/lib/orchestra/orchestra.db
    PrivateTmp=true
    NoNewPrivileges=true
    RestrictAddressFamilies=AF_UNIX

Nếu chạy bằng Docker, worker chạy trong container riêng không mount thư mục data:

    docker compose exec orchestra \
        su -s /bin/sh orchestra-worker -c "python -m orchestra.cli --data /data/sandboxes run-worker"

Cấu hình mặc định của bản này: `isolation.mode = strict` khi triển khai thật,
`auto` khi thử nghiệm. Cả hai đều **fail closed**: không có kernel sandbox thì
run không chạy, không bao giờ chạy không cô lập.

Biến môi trường `ORCHESTRA_ALLOW_UNSANDBOXED=1` là cửa duy nhất để chạy
không cô lập; nó chỉ dùng cho việc phát triển và test.

### R7 Dot candidate: trusted observable oracle and conservative ledger

The control-plane oracle executes each trusted argv case in a fresh sandbox and
compares bounded complete stdout with a pinned operator-controlled expectation.
No trusted runner process or verdict FD is inside the candidate's namespace.
The candidate still controls its observable output: a finite suite is not a proof
of arbitrary semantics. The suite must test actual contract behavior, and the
operator/control plane remains trusted. Full sandbox/effect evidence is required
before release; no default-to-privileged fallback.

The default compose runs as 10001:10001, cap_drop ALL, read_only and strict.
The privileged lab compose is ONLY for a dedicated disposable VM. Its CI success
cannot qualify default posture. If default sandbox setup is unavailable, jobs fail
closed; the separate default-posture CI records BLOCKED rather than GO.

GitHub/GitLab identity is checked conservatively. Missing diff_refs or any other
identity cannot confirm PR creation. An ambiguous PR is held; there is no
automatic remote lookup/retry that could create a duplicate. Reconciliation of
an ambiguous PR requires independent operator evidence; this is a remaining
availability limitation, not affirmative evidence of non-application.

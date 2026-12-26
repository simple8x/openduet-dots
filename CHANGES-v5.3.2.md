# OpenDuet v5.3.2: sửa B1–B6 sau review độc lập của v5.3.1

Nền: v5.3.1 (review độc lập: BLOCKED, mục chặn B1–B6 và hợp đồng dùng một lần). Chỉ sửa các mục đó. **Release v5.3 vẫn HOLD.** Chưa commit, chưa push, chưa PR, chưa merge, chưa deploy, không đụng VPS.

Quy ước: số chủ hệ thống chưa chọn là **UNKNOWN**. Số dùng trong test là **số thử nghiệm, không phải mặc định**.

## Nguyên nhân gốc chung của B1/B2/B3

v5.3.1 cấp quyền ghi `.git` bên trong sandbox theo **đoán** (tên lệnh `git`, tên thư mục `run_*`). Sửa tận gốc:
1. Sandbox của agent và lệnh test **không bao giờ** được ghi repo gốc hay thư mục `.git` chung, ở mọi loại workspace.
2. Quyền ghi `.git` chỉ dành cho lệnh git **do chính tiến trình server gọi**. Điều kiện kiểm được, không dựa vào tên:
   - shim được chính tiến trình server khởi chạy (`ppid` = `serverPid` ghi trong chính sách lúc khởi động);
   - code trong sandbox không khởi chạy được shim (shim nằm trong `data/`, bị che) và không tạo được sandbox lồng (`--disable-userns`). Tự kiểm lúc khởi động có mục `noNestedSandbox` chứng minh điều này.
3. Worktree xác minh bằng **metadata git**: file `.git` → thư mục quản trị → `commondir` → `<repo>/.git` (thư mục thật) → **liên kết ngược** `gitdir` trỏ đúng về worktree → nằm trực tiếp trong `<repo>/.openduet-worktrees`.

Không cần sửa engine ngoài phạm vi đã duyệt: engine vẫn gọi `git` qua `wrap`, phân quyền nằm ở bộ khởi chạy strict.

## Năm file engine (sha256 đầy đủ)

| File | v5.3 | v5.3.2 | Ghi chú |
|---|---|---|---|
| orchestrator.js | 1a4e4decd50124dddca78e9d0590d5cf60a3960b3b75a29a8fefcaa1cf6c1636 | 826899e84ea63bc6f0120d82ba73d69612e0375b9c0091a56efb9d2e59d3b042 | E1 (+ hàng rào B6, cùng phạm vi E1: "race condition") |
| sandbox.js | 841a2999aef30d82a15cb57dbb712d0652b6e5e4794e3c73c199736a080c3b73 | b7cbacaf33142aae848e58806e2ffe1280ff229dca80096bbb9abea425087370 | E2 (không đổi so với v5.3.1) |
| api-agent.js | cd8e51a266c7b6a688a521df917bb346b36782c390b5b017a65aff59ae1e2038 | giống hệt | không đổi |
| redact.js | e498780ca3f4a7b740b076d2ec2e793f0b18483b96433e49b391b813bb414b33 | giống hệt | không đổi |
| batch.js | ba0145c49b7bae8c0e8792bd5770eaf0f1d9ac5315e9177c2d456fd237c8c426 | giống hệt | không đổi |

## B1. Git của agent không được quyền ghi (core/strict-launcher.js)

| Workspace | Agent / lệnh test / lệnh khác | Git do server gọi |
|---|---|---|
| Worktree đã xác minh | ghi file trong worktree; file `.git` của worktree **chỉ đọc**; `.git` chung **chỉ đọc** | ghi worktree + `.git` chung |
| Repo gốc | **chỉ đọc** | ghi |
| Thư mục khác | chỉ đọc | chỉ đọc |

- "Git do server gọi" = `ppid` khớp **và** lệnh đúng `git` như engine truyền. `/usr/bin/git`, `sh -c "git ..."` hay git không do server gọi đều bị coi như agent.
- Gốc sandbox (tmpfs bwrap dựng) giờ **chỉ đọc** (`--remount-ro /`): không tạo được file ở chỗ trống của cây thư mục.
- Mọi lệnh trong sandbox: hook và fsmonitor của repo tắt (từ v5.3.1).
- Tự kiểm lúc khởi động thêm `sharedGitReadOnly` (từ worktree không sửa được config/refs của `.git` chung và file `.git`) và `noNestedSandbox`. Thiếu một mục thì không `verified`.

Test âm (bubblewrap thật, theo đúng tham số bộ khởi chạy dựng): từ worktree **và** từ repo gốc, 16 kiểu tấn công (sửa file đã commit, `git commit`, `update-ref`, sửa config, tạo ref, sửa HEAD quản trị worktree, `git add`, `git branch`, `git config`, ghi/xoá file `.git`, `worktree add`, bwrap lồng, gọi shim) đều thất bại; snapshot repo gốc + `.git` không đổi. Trường hợp dương: agent ghi file trong worktree được; git của server ghi được.

## B2. Worktree xác minh bằng metadata git

Từ chối (không hạ xuống "chỉ đọc"): thư mục `run_*` có `.git` trỏ về thư mục quản trị của worktree khác (liên kết ngược không khớp); `.git` trỏ thẳng `.git` chung; worktree thật nhưng nằm ngoài `<repo>/.openduet-worktrees`; `.git` là symlink; đường dẫn tương đối; nhiều dòng; repo lồng trong repo (trừ worktree đã xác minh nằm trong chính repo gốc của nó); `.openduet-worktrees` là symlink ra ngoài root. Mỗi trường hợp có test. Bonus: thư mục làm việc là thư mục con của repo/worktree giờ được nhận đúng (đi ngược lên tìm `.git`, không vượt root).

## B3. Mô hình quyền systemd/repo

- Repo đã duyệt (`/srv/openduet/repositories/<repo>`, root sở hữu) **chỉ đọc** với dịch vụ và **không** nằm trong workspace root.
- Dịch vụ làm việc trên **bản clone riêng** `/var/lib/openduet/repos/<repo>` (`deploy/clone-approved-repo.sh`): engine tạo worktree, commit, merge ở đó. Đưa kết quả về repo đã duyệt là việc của chủ hệ thống.
- `ReadWritePaths=/var/lib/openduet /var/log/openduet /opt/openduet/data`; `/srv` chỉ đọc.
- Danh tính commit của bản clone (`openduet` / `openduet@localhost`): PROPOSED.
- Tạo PR (`git push origin`): origin của bản clone là repo đã duyệt, chỉ đọc, nên push thất bại (fail-closed). Muốn tạo PR, chủ hệ thống tự cấu hình remote.

**Kiểm chứng (giả lập, không phải systemd thật):** test root dựng môi trường giống unit: `/` chỉ đọc trừ thư mục trạng thái/data/home (ProtectSystem=strict + ReadWritePaths), `/tmp` riêng (PrivateTmp), `/home` `/root` trống (ProtectHome), `/dev` tối thiểu (PrivateDevices), tài khoản thường + `NoNewPrivs=1` + bounding set rỗng. Trong đó: không ghi được repo đã duyệt và `/usr`; dịch vụ chạy **cả vòng việc** (worktree → agent → commit → merge) trên bản clone, file merge do tài khoản dịch vụ ghi; repo đã duyệt không đổi. systemd thật: **NOT RUN**.

## B4. Duyệt gắn với đích

Dấu bối cảnh thêm `target` = đường dẫn repo + danh tính repo (git) + nhánh hiện tại + nhánh đích + nhánh của run; hợp đồng thêm `rev` (tăng mỗi lần sửa repo qua API). Test: đổi đường dẫn, đổi danh tính (repo khác cùng đường dẫn), đổi nhánh → `approval_invalidated`, không merge, câu hỏi mới; khôi phục trạng thái cũ thì câu cũ vẫn không dùng lại được (`stale_question`); sửa repo rồi sửa lại qua API → vô hiệu (rev). Ngay trước effect vẫn kiểm lại đích (`out_of_scope`, `stale_base`, `stale_target`) như trước.

**Giới hạn còn lại (PARTIAL):** đổi danh tính/nhánh **ngoài OpenDuet** rồi khôi phục y hệt **trước khi** bạn trả lời thì không phát hiện được (không có tiến trình theo dõi). Khi đó effect chạy trên đúng đích bạn đã duyệt.

## Hợp đồng dùng một lần

- Áp dụng cho **mọi** câu trả lời, không chỉ merge/pr/discard: đánh dấu đã dùng trước khi làm.
- Chỉ mở lại khi bị từ chối **trước khi bắt đầu** (bận, chính sách, sandbox, nhánh/đích lệch).
- Đã bắt đầu mà lỗi (`started: true`, có thể đã có tác dụng một phần) → **giữ đã dùng**, hỏi lại bằng câu hỏi mới (id mới, bối cảnh mới). Muốn làm lại phải duyệt lại. Test: merge ném lỗi giữa chừng → engine chỉ được gọi 1 lần; câu trả lời đồng thời cho câu hỏi không phải effect → một 200, một 409.

## B5. Hạn mức thời gian cứng cho test trình duyệt

`hardDeadline` bao cả vòng đời: khởi động server, mở trình duyệt, các bước, dọn dẹp. Hết hạn: diệt ngay (SIGKILL, đồng bộ) mọi tài nguyên đã đăng ký (server, tiến trình trình duyệt) rồi **FAIL**. Test: thao tác treo vĩnh viễn ở lúc khởi động, ở một bước, ở lúc dọn dẹp → FAIL trong khoảng hạn mức (dưới 1,5 s với hạn 300 ms) và tài nguyên bị SIGKILL. Số bước vẫn giới hạn như v5.3.1. Số thật: UNKNOWN.

## B6. Không còn tiến trình ghi trước khi kiểm và xoá worktree

- Hàng rào: lệnh agent/test chạy trong pid namespace riêng của bwrap. Khi lệnh chính thoát, kernel diệt và chờ mọi tiến trình trong namespace **trước khi** server nhận sự kiện thoát. `unchangedVerified` chỉ trả `true` khi sandbox đang chạy **và** run không còn tiến trình con đăng ký; còn lại `null` → giữ worktree và nhánh.
- Test (e2e): agent không sửa gì nhưng để lại tiến trình nền (`setsid`) định ghi sau 1,5 s → tiến trình bị diệt, worktree xoá sau khi xác minh, không có gì được ghi sau đó, không sót tiến trình. Đối chứng: tắt sandbox → engine **không** xoá worktree/nhánh, và tiến trình nền đúng là còn sống ghi được (lý do phải giữ).
- Người dùng tự sửa worktree từ ngoài OpenDuet: ngoài phạm vi hàng rào (ghi chú).

## E2: mọi đường chạy lệnh fail-closed

Rà toàn bộ chỗ chạy lệnh: engine (`runGit`, `spawnCommand`), git của server (`core/git.js`), git của agent API (`FileTools`), connector đều qua `wrap`; `wrap` ném lỗi khi fail-closed. Test root: chưa đặt UID, gọi snapshot, isGitRepo, diff, merge, dọn worktree, inspect, FileTools, connector với `git`/`gh`/`bwrap`/`setpriv` giả ghi dấu nếu bị gọi → **không lệnh nào chạy**.

## API và mã lỗi thay đổi (để đối chiếu "không đổi API ngoài phạm vi")

- Export mới: `orchestrator.getWorkDiff`, `orchestrator.unchangedVerified` (v5.3.1, cho test); `strict-launcher.locate`, `strict-launcher.verifyWorktree` (v5.3.2). `buildStrict(argv, policy, env, ctx)` thêm tham số `ctx` (mặc định `{}` = không tin cậy, chặt hơn).
- Trường mới chỉ đọc: `sandbox.failClosed`, `sandbox.dropUid`; `/api/security` thêm `engineFailClosed`, `engineDropUid`, `perRunWorkspace`, `workspacesDir`, `approvals`, `idempotency`, `deployment`.
- Mã lỗi mới: `approval_consumed`, `approval_invalidated`, `approval_expired`, `idempotency_compacted`, `per_run_workspace_required`, `effect_failed` (+ `started`), `sandbox_fail_closed`.
- Route HTTP: không thêm, không bớt.

## Giới hạn và mục chưa đóng

- systemd thật, CI GitHub, VPS: NOT RUN.
- Hồ sơ `engine` (không strict): không có cô lập workspace (bwrap `--dev-bind /`), như từ v5.3. Production nên dùng strict.
- Chế độ root + strict: fail-closed (shim không đọc được chính sách sau khi hạ UID). Production từ chối root.
- B4: thay đổi ngoài OpenDuet được khôi phục trước khi trả lời: không phát hiện (xem trên).
- Số timeout, retry, retention, giới hạn tài nguyên: UNKNOWN.

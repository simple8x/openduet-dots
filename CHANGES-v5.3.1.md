# OpenDuet v5.3.1: sửa có giới hạn theo quyết định của chủ hệ thống

Nền: v5.3 (HOLD). Phạm vi: đúng các mục chủ hệ thống duyệt ngày 2026-12-26. **Release v5.3 vẫn HOLD.** Chưa commit, chưa push, chưa tạo PR, chưa merge, chưa deploy. Không cài gì trên VPS.

Quy ước: mọi con số chủ hệ thống chưa chọn được ghi **UNKNOWN**; số dùng trong test/CI ghi **thử nghiệm, không phải mặc định**. Không lấy cấu hình máy thử làm mặc định cho VPS.

## Năm file engine

Được duyệt sửa đúng 2 file. 3 file còn lại không đổi một byte.

| File | v5.3 (sha256, 12 ký tự đầu) | v5.3.1 | Ghi chú |
|---|---|---|---|
| orchestrator.js | 1a4e4decd501 | 84e2459b77c5 | E1 (được duyệt) |
| sandbox.js | 841a2999aef3 | b7cbacaf3314 | E2 (được duyệt) |
| api-agent.js | cd8e51a266c7 | cd8e51a266c7 | không đổi |
| redact.js | e498780ca3f4 | e498780ca3f4 | không đổi |
| batch.js | ba0145c49b7b | ba0145c49b7b | không đổi |

Không đổi API engine: `wrap`, `childEnv`, `isProtected`, `sandbox` giữ nguyên chữ ký; `sandbox` thêm 2 trường chỉ đọc (`failClosed`, `dropUid`). orchestrator.js chỉ thêm 2 export (`getWorkDiff`, `unchangedVerified`) để test hồi quy.

## E1. orchestrator.js: diff bỏ sót ghi đè cùng độ dài, xoá worktree khi chưa xác minh

**Nguyên nhân gốc (đã tái hiện ở v5.3, `racy-git-repro.sh`, 1–2/40 lần).** `getWorkDiff` chép index thật sang index tạm (`copyFileSync`). Bản chép có mtime mới, nên mọi entry không còn "racy" với git: file bị ghi đè cùng độ dài trong cùng nhịp đồng hồ filesystem ngay sau `git worktree add` bị coi là không đổi (stat khớp). Diff rỗng, pipeline đi nhánh "không thay đổi file nào" và **xoá worktree + nhánh**: mất việc của agent.

**Sửa.**
1. `getWorkDiff` không chép index nữa: dựng index tạm bằng `git read-tree <base>` (index không có thông tin stat), rồi `git add -A` phải băm lại mọi file. Không còn phụ thuộc mtime. Race giữa nhiều lần đọc cũng hết vì mỗi lần dựng index mới từ cây gốc.
2. Nhánh "không đổi gì" chỉ xoá worktree khi **đã xác minh**: `unchangedVerified(run)` so cây của worktree (`worktreeTree`, cũng dựng từ index không stat) với cây của `baseSha`.
   - `true`: đúng là không đổi → xoá như cũ.
   - `false`: có thay đổi → đọc diff lại; vẫn không đọc được thì giữ worktree, báo "có thay đổi; diff không đọc được".
   - `null` (không đọc được git, base không tồn tại...) → **fail run, giữ nguyên worktree và nhánh** (đúng điều kiện "không xoá branch/workspace khi trạng thái chưa xác minh").

**Test hồi quy.**
- Đơn vị: 60 lần `worktree add` + ghi đè cùng độ dài ngay lập tức → `getWorkDiff` thấy cả 60.
- Đơn vị: `unchangedVerified` true / false / null (thư mục không có, base sai); worktree còn nguyên.
- E2E qua pipeline thật: agent giả chế độ `SAMESIZE` ghi đè `a.txt` cùng độ dài, 10 lần liên tiếp: lần nào cũng có diff, câu hỏi merge, worktree còn và giữ thay đổi.
- Harness v5.3 né lỗi bằng nội dung khác độ dài (LAN-1/LAN-2); giữ nguyên, thêm `SAMESIZE` để kiểm trực tiếp.

## E2. sandbox.js: bỏ root trong sandbox

**Nguyên nhân gốc.** Server chạy bằng root thì bwrap không đặc quyền vẫn giữ uid 0 và toàn bộ capability cho code trong sandbox. `--unshare-user --uid 65534` khi gọi bằng root vẫn là uid 0 với kernel (quyền chủ sở hữu trên file của root vẫn áp dụng), nên không đủ.

**Sửa.** Chỉ khi `process.getuid() === 0`:
- Bắt buộc `OPENDUET_SANDBOX_UID` / `OPENDUET_SANDBOX_GID`, số nguyên khác 0, **không có mặc định** (chủ hệ thống chọn).
- Mọi lệnh bọc chạy `setpriv --reuid U --regid G --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs bwrap ...`: hạ quyền thật **trước** bwrap.
- Lúc nạp, kiểm **bên trong sandbox**: `id -u`, `id -g` khớp và `CapEff` = 0.
- Fail-closed: thiếu/sai cấu hình, thiếu setpriv/bwrap, kiểm không khớp, hoặc `OPENDUET_SANDBOX=off` khi là root → `failClosed`; `wrap` ném lỗi `sandbox_fail_closed`, **không chạy lệnh nào bằng root**; server từ chối khởi động.
- Không phải root: hành vi như v5.3 (không đổi).

**Hệ quả cần biết.** Ở chế độ root (chỉ để phát triển), git của engine chạy bằng tài khoản sandbox, nên repo và `.openduet-worktrees` phải thuộc tài khoản đó. Production không dùng chế độ này: server từ chối root ở production (xem dưới).

**Test hồi quy (chạy bằng root; tài khoản thường thì SKIP có lý do; CI có bước `sudo` riêng).**
- 5 cấu hình sai (không đặt, UID 0, UID chữ, `off`, `off` + UID hợp lệ) → fail-closed, `wrap` từ chối.
- UID/GID 65534: trong sandbox uid/gid 65534, `CapEff` 0, không ghi được file của root, không đọc được `/etc/shadow`; file gốc không đổi.
- Server root không đặt UID → không khởi động; production bằng root → không khởi động.
- E2E root + UID 65534: việc chạy qua pipeline trong sandbox đã hạ quyền; merge xong, file mới do uid 65534 ghi (không phải root).

## Quyết định 1: workspace ghi được riêng cho từng run

Thực hiện ở bộ khởi chạy strict (`core/strict-launcher.js`, không phải engine):
- Chỉ worktree của một run (thư mục tên `run_*` có file `.git` trỏ về thư mục git chung) được mount **ghi**, kèm thư mục git chung.
- Thư mục khác (repo gốc, việc chỉ đọc) được mount **chỉ đọc** với lệnh không phải git, và **không** bind thư mục git chung.
- Lệnh git của engine (tạo/xoá worktree, merge) vẫn ghi được repo gốc (giới hạn engine, xem bảng BLOCKED).
- Mọi lệnh trong sandbox: `GIT_CONFIG_COUNT` đặt `core.hooksPath=/dev/null`, `core.fsmonitor=false` (hook/fsmonitor của repo không chạy).
- Tự kiểm lúc khởi động dùng một worktree git thật `run_probe<token>` và thêm mục `canonicalReadOnly`: ghi vào repo gốc từ sandbox phải thất bại. Thiếu mục này thì không `verified`.
- Hồ sơ strict từ chối `work_in_place` (repo không phải git hoặc tắt worktree) với mã `per_run_workspace_required`.
- Tuỳ chọn `OPENDUET_WORKSPACES_DIR`: `<repo>/.openduet-worktrees` là symlink tới `<dir>/<id repo>` (đưa thư mục worktree ra ngoài repo gốc). Đã có thư mục thật ở đó thì từ chối, không xoá gì.

## Quyết định 2: tài khoản riêng không phải root, systemd riêng

- Production (`OPENDUET_ENV` mặc định production) từ chối chạy bằng root, kiểm ngay đầu chương trình.
- `deploy/openduet.service`: `User=openduet`, `Group=openduet`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `PrivateDevices=yes`, `RestrictSUIDSGID=yes`, `CapabilityBoundingSet=` (rỗng), `AmbientCapabilities=` (rỗng), `UMask=0077`. Không bật PrivateUsers, RestrictNamespaces, SystemCallFilter và các tuỳ chọn có thể phá bubblewrap/user namespace (chưa kiểm). Giới hạn tài nguyên, RestartSec, TimeoutStopSec: UNKNOWN.
- `deploy/openduet.env.example`: mọi số là UNKNOWN.
- `deploy/setup-layout.sh`: dựng tài khoản và bố cục đã duyệt; không xoá/ghi đè gì đã có. **Chưa chạy trên VPS nào.**
- Sandbox vẫn tự kiểm UID/GID (E2 khi root; non-root thì bwrap `--unshare-user` + `--cap-drop ALL` như v5.3).

**Kiểm chứng.** systemd thật: **NOT RUN** (máy thử không có systemd). Giả lập phần cứng hoá ảnh hưởng tới bwrap: chạy bằng tài khoản thường qua `setpriv --no-new-privs --bounding-set=-all --inh-caps=-all` (đã xác nhận `NoNewPrivs 1`, `CapBnd 0`, `CapEff 0`): bộ test sandbox thật (v53-e2e, v52-e2e, v531) **27 đạt, 0 lỗi, 4 SKIP (chỉ chạy bằng root)**. Nghĩa là `NoNewPrivileges` + bounding set rỗng không chặn bwrap trên máy thử. ProtectSystem/ProtectHome/PrivateTmp/PrivateDevices: chưa kiểm.

## Quyết định 3: duyệt (approval)

- **Dùng một lần:** câu trả lời thứ hai cho cùng câu hỏi (kể cả đồng thời) → 409 `approval_consumed`. Effect lỗi thì câu hỏi được mở lại.
- **Vô hiệu khi bối cảnh đổi:** câu hỏi mang dấu bối cảnh lúc hỏi: hợp đồng repo (trust, testCmd, setupCmd, agent, roles, models, useWorktree, connectors), chính sách (luật), mục tiêu (objective, kind), thế hệ Dừng tất cả (owner epoch). Đổi bất kỳ mục nào → 409 `approval_invalidated` + danh sách mục đổi + **câu hỏi mới** (id mới, thời điểm mới).
- **Đích (target):** như v5.3: nhánh đích có commit mới → `stale_base`/`stale_target`, hỏi lại; repo đổi đường dẫn/nhánh/danh tính → `out_of_scope`, từ chối cho tới khi khớp lại. **Lưu ý (PARTIAL):** đổi đường dẫn repo rồi đổi lại thì câu hỏi cũ dùng lại được (từ chối chứ không vô hiệu). Chọn vậy để không đổi hành vi đã nghiệm thu ở v5.1; nếu chủ hệ thống muốn "đổi đích = vô hiệu vĩnh viễn" thì thêm đường dẫn vào dấu bối cảnh (một dòng).
- **TTL theo effect:** `OPENDUET_APPROVAL_TTL_{MERGE,PR,DISCARD}_SEC`, tuỳ chọn, UNKNOWN. Không đặt = không hết hạn. Không có TTL chung. Quá hạn → 409 `approval_expired` + câu hỏi mới.
- Dừng tất cả rồi Bật lại: câu hỏi trước đó bị vô hiệu (epoch đổi), phải trả lời câu hỏi mới. Test v5.1 tương ứng đã cập nhật theo quyết định này.

## Quyết định 4: tombstone và journal

- `IdemStore.prune` không xoá bản ghi nữa: bản đã xong cũ hơn mốc giữ lại bị **thu gọn thành tombstone** (giữ khoá, lệnh, mã trạng thái, thời điểm; bỏ thân kết quả). Giữ vô thời hạn.
- Gửi lại khoá đã thu gọn → 409 `idempotency_compacted`, lệnh **không chạy lại**.
- Journal: lưu trữ theo segment như v5.3 (chuyển, không xoá; manifest + sha256). Danh tính chống trùng nằm ở idempotency store và được giữ.

## Quyết định 5: giới hạn trình duyệt

- Runtime v5 không có tự động hoá trình duyệt: giới hạn runtime **N/A**.
- Smoke test trình duyệt: bắt buộc `OD_BROWSER_MAX_STEPS` và `OD_BROWSER_WALL_MS`, không có số mặc định trong mã. Thiếu → SKIP; `OD_REQUIRE_BROWSER=1` mà thiếu → FAIL. Hết số bước hoặc hết thời gian → FAIL, không bao giờ coi là thành công (có test riêng).
- Số dùng khi chạy thử và trong CI (50 bước, 60000 ms) là **thử nghiệm, không phải mặc định**.
- Ngân sách model/tool độc lập: runtime có `apiMaxTurns` theo repo (từ trước). Hành vi khi hết ngân sách trình duyệt: UNKNOWN, cần người quyết.

## BLOCKED BY PROTECTED ENGINE INTERFACE

| Mục | Vì sao | Giảm thiểu hiện có |
|---|---|---|
| Thư mục git chung dùng chung giữa các run | engine dùng `git worktree` (object store chung trong `.git` của repo gốc) | chỉ worktree `run_*` mới bind `.git` chung; repo gốc chỉ đọc với lệnh không phải git; tắt hook/fsmonitor |
| Worktree nằm trong repo (`.openduet-worktrees`) | `createWorktree` của engine cố định đường dẫn | `OPENDUET_WORKSPACES_DIR` (symlink ra ngoài) |
| Merge ghi vào repo gốc | `mergeRun` của engine | merge chỉ sau duyệt (dùng một lần, vô hiệu khi bối cảnh đổi); `ProtectSystem=strict` cần chủ hệ thống thêm repo vào ReadWritePaths nếu cho merge |
| `data/` nằm trong thư mục app | `DATA_DIR` cố định trong sandbox.js | ReadWritePaths gồm `/opt/openduet/data`; bố cục `/var/lib/openduet/state` chưa dùng được trực tiếp |

## Kết quả test (máy cloud riêng của Claude, không phải VPS)

Môi trường: Ubuntu 24.04.5, kernel 6.18.44, bubblewrap 0.9.0, util-linux setpriv, Chromium 158 (npm @sparticuz), Playwright 1.63. Bộ test chạy bằng **tài khoản thường odtest (uid 30033)**; test root chạy riêng bằng root.

Xem `v5.3.1-evidence/` (TAP đầy đủ). Số liệu điền ở mục "Kết quả" trong REVIEW_FULL-v5.3.1.

## Không làm (đúng phạm vi)

- Không sửa api-agent.js, redact.js, batch.js.
- Không mở lại finding đã bác bỏ; không làm mục DEFERRED.
- Không commit, push, PR, merge, deploy. Push lên nhánh `fix/v5.3-engine-integrity-sandbox` chỉ sau review độc lập không có blocker và chủ hệ thống cho phép.

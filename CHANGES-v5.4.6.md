# OpenDuet-Dots v5.4.6: đóng ranh giới thực thi (contract REMEDIATION v5.4.6)

Nền: v5.4.5 `e30f2ff89bb5d055837b2e23eada1f262c19ed7a`. Verdict: **HOLD**. Không merge, không deploy, không release.
Commit local; chỉ push khi chủ hệ thống duyệt. Không tự tuyên bố APPROVED.

## 1. Ba contract và cách đóng

### C1. Một đích duy nhất đã duyệt (P0)
Gốc lỗi: tác động push/gh chạy bằng git trong worktree không tin cậy, nên đọc cấu hình repo. v5.4.5 ghim URL bằng
`GIT_CONFIG_COUNT`, nhưng biến này CỘNG thêm giá trị cho khoá đa trị: `remote.odpush.pushurl=B` có sẵn trong repo vẫn được
push. Sửa ở ranh giới, không vá tên alias:
- `core/git-broker.js` (mới): ngữ cảnh Git SẠCH của control plane, mỗi tác động một repo bare mới trong `data/broker/`
  (`data/` là tmpfs trong mọi sandbox agent/reviewer/test: cùng uid vẫn không thấy, không ghi được).
  - git chạy không qua sandbox, môi trường dựng lại từ đầu (allowlist): `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL` = file của
    broker hoặc `/dev/null`, hook tắt, `protocol.allow=never` + danh sách giao thức cho phép (`GIT_ALLOW_PROTOCOL`).
    Mặc định chỉ https và ssh; `file` chỉ khi chủ hệ thống đặt `OPENDUET_REMOTE_TRANSPORTS`. Biến `GIT_*` / proxy / credential
    helper của repo hay agent không tới được.
  - Cấu hình ngữ cảnh do broker tự ghi: đúng một `remote "dest"` với một url, không pushurl, file 0600. URL không nằm trên
    argv hay log; lỗi git được che thông tin đăng nhập.
  - Object đã review được nhập: `pack-objects` đọc kho object của repo -> `index-pack` trong ngữ cảnh (tự tính lại hash), rồi
    kiểm commit, tree khớp lần duyệt và commit gốc là tổ tiên. Lịch sử cũ đọc qua alternates; remote tự kiểm hash khi nhận.
  - gh chạy trong thư mục rỗng của ngữ cảnh (không phải repo), môi trường allowlist (chỉ token/cấu hình gh của chủ hệ thống),
    `--repo` + `GH_REPO` + `GH_HOST` ghim theo lần duyệt. PR trả về phải khớp repo, số, base, head, head SHA, không cross-repo.
- `resolveDestination`: đọc cấu hình repo như DỮ LIỆU (`git config --file`, không xử lý include) và từ chối:
  nhiều url / nhiều pushurl (`remote_ambiguous`), `url.*.insteadOf` / `pushInsteadOf` khớp (`remote_redirect`), pushurl trỏ
  repo khác (`remote_redirect`), `include.path` / `includeIf` (`config_include`), remote helper `x::`, URL có ký tự điều khiển,
  giao thức chưa cấp (`transport_denied`). Kết quả vào binding: mã băm url + đích, repo, host, giao thức, dạng che, ranh giới.
  Lúc dispatch đọc lại và phải khớp mã băm, sau đó URL chỉ còn nằm trong ngữ cảnh broker (đổi cấu hình repo lúc tác động chạy
  không còn ảnh hưởng).
- Câu hỏi duyệt nêu đích push và repo PR, hoặc lý do không có đích.
- Merge trên repo gốc: thêm `core.hooksPath=/dev/null`, `core.fsmonitor=false` cho mọi lệnh tác động (merge-tree, commit-tree,
  read-tree, update-ref); vẫn chạy trong sandbox như trước.

### C2. Quyền + tác động đúng một lần, bền (P1)
- Một state machine cho duyệt và tác động: `APPROVED` (ghi bền CÙNG lần ghi "câu hỏi đã dùng": effect ID, mã băm payload đã
  duyệt, ngữ cảnh chính sách, epoch) -> `REFUSED` (kiểm trước dispatch từ chối) | `DISPATCHED` (ghi trước khi chạm Git, owner:
  boot, pid, thời điểm khởi động tiến trình, token) -> `CONFIRMED` | `PARTIAL` | `NOT_APPLIED` | `UNKNOWN`.
- Mọi chuyển trạng thái: CAS theo effect ID + trạng thái mong đợi, chỉ có hiệu lực khi ghi bền thành công (ghi lỗi: hoàn lại
  trong bộ nhớ). Kết quả cuối chỉ báo sau khi ghi bền; ghi kết quả cuối lỗi -> `UNKNOWN` (`ledger_write_failed`) trong bộ nhớ
  (đĩa vẫn DISPATCHED -> khởi động lại cũng UNKNOWN -> đối soát).
- Phân biệt lỗi: trước dispatch (ghi lần duyệt lỗi -> không ghi gì, câu hỏi vẫn mở; ghi DISPATCHED lỗi -> chưa có gì xảy ra),
  sau dispatch (UNKNOWN), ghi receipt (push xong mà không ghi được -> dừng trước gh, UNKNOWN), ghi bản chiếu (không ném; bản
  chiếu dựng lại khi khởi động). Mở lại câu hỏi chỉ khi chắc chắn chưa có gì xảy ra VÀ ghi bền được; ghi lỗi -> giữ "đã dùng".
- Khởi động lại: `APPROVED` (chưa từng DISPATCHED) -> `REFUSED`, hỏi lại bằng câu hỏi MỚI; `DISPATCHED` -> `UNKNOWN` chỉ khi
  chứng minh được owner đã chết (pid không còn, hoặc thời điểm khởi động khác: pid cấp lại); không chứng minh được -> giữ
  DISPATCHED, đối soát bị chặn (`effect_in_flight`).
- Đối soát chỉ đo, theo binding lúc duyệt (repo, nhánh đích, nhánh, commit), không theo payload run có thể đã đổi; dùng lại
  ngữ cảnh broker còn giữ đích đã duyệt; không đo được đích -> giữ UNKNOWN.

### C3. Bản chiếu trung thực (P1)
- `T.effectHistory(task)`: lịch sử receipt của MỌI mục sổ (đã push, PR, merge, đã dọn nhánh). PARTIAL, vòng đời, câu hỏi,
  huỷ nhánh và tổng hợp mục tiêu dựa vào lịch sử, không nhìn mục sổ cuối.
- Tiếp tục từ PARTIAL: chỉ tạo PR, bind đúng receipt (SHA + mã băm đích); ref trên remote biến mất / khác SHA / không đọc được
  -> HOLD (`partial_ref_changed`), KHÔNG push lại; vẫn PARTIAL. Push lại là tác động mới cần duyệt riêng (chưa làm: HOLD).
- Huỷ nhánh cục bộ sau PARTIAL: kết cục `partial`, kết quả nêu nhánh đã push vẫn còn trên remote, chưa có PR.
- Mục tiêu: đã có tác động (theo lịch sử) thì không báo CANCELLED; còn con DISPATCHED/UNKNOWN/CANCEL_REQUESTED -> cha
  CANCEL_REQUESTED; kết quả cha liệt kê tác động đã xảy ra.

### Gate evidence
- Input ngoài cây đã review mà test dùng (đường dẫn bị .gitignore, nối vào snapshot bằng symlink, vd node_modules) được băm
  NỘI DUNG vào cấu hình test (`dependencyDigest` trong `testConfigDigest`). Đổi trước/sau test -> bằng chứng không ghi cấu hình
  hợp lệ; đổi sau khi có bằng chứng -> `stale_evidence`, không merge/PR. Không đọc được -> giá trị không bao giờ khớp.
- Reviewer: ngoài snapshot, thư mục git chung của repo và worktree cũng gắn chỉ đọc trong sandbox (`reviewerRoBinds`).

## 2. Test đã đổi kỳ vọng (không làm yếu)
- Reviewer ATK-EV-1: bản gốc ghi nhận "vẫn merge được (R5)". Contract yêu cầu đóng R5 -> kỳ vọng đổi thành bị từ chối
  (`stale_evidence`, merge = 0).
- Reviewer ATK-REC-3: bản gốc "đổi remote -> phải UNKNOWN". Giờ đích đã duyệt được giữ trong ngữ cảnh broker nên đo được.
  Giữ ý của phá thử: bỏ cả ngữ cảnh rồi đổi remote -> vẫn UNKNOWN; đặt lại đúng đích -> PARTIAL giữ receipt, B không đổi.
- v5.4.5 L7: trước đây "remote đổi giữa push và gh -> PARTIAL, gh không chạy". Giờ tác động không đọc lại cấu hình repo:
  push chỉ tới A, PR trên repo đã duyệt, ref của B không đổi (kiểm ref thật).
- v5.4.5 L3: bản chụp đầu tiên giờ là "đã dùng + APPROVED" -> REFUSED, hỏi lại bằng câu hỏi mới (không dùng lại duyệt cũ).
- Remote của test: URL `file://` tới bare thật (bỏ `url.insteadOf`, vì broker giờ từ chối chuyển hướng); test bật giao thức
  file bằng `OPENDUET_REMOTE_TRANSPORTS` của tiến trình test/server test.
- v5.3.2 audit B4: lỗi ghi bền lần duyệt trước đây ném ra ngoài `answer`; giờ trả 503 `ledger_write_failed`, không ghi gì
  và không bắt đầu tác động (kiểm vẫn giữ: merge = 0, không replay sau khôi phục).
- v5 e2e sandbox: trước đây kỳ vọng hook pre-commit của repo chạy (trong sandbox) 1 lần; giờ lệnh git của server tắt
  hook -> kỳ vọng hook 0 lần, test 1 lần, loot vẫn không có PIN/secret.
- v5.4.3 "PR khi commit gốc trên remote chưa xác minh": remote dạng đường dẫn trần giờ bị từ chối sớm (`transport_denied`);
  test chuyển sang `file://` để vẫn kiểm đúng ý: gốc remote khác -> `pr_base_unverified`, không push nhánh nào.

## 2b. Lỗi thật lộ ra khi chạy đột biến (đã sửa gốc)
- Hook của repo (`reference-transaction`) CHẠY khi server dọn nhánh cục bộ sau merge: mọi lệnh git của server trên repo
  người dùng (runGit) giờ tắt `core.hooksPath`/`core.fsmonitor`, không chỉ update-ref.
- Agent/test/git trong sandbox nhận nguyên env của server, gồm `GH_TOKEN`/`GITHUB_TOKEN`/`SSH_AUTH_SOCK`/askpass: agent có
  thể tự push tới đích khác, bỏ qua broker. `childEnv` giờ bỏ các biến xác thực; chỉ broker (env allowlist riêng) dùng.
- Ranh giới báo trung thực: `boundary` = `none` (sandbox tắt) | `sandbox-creds-exposed` (khoá xác thực ở HOME server:
  `~/.config/gh/hosts.yml`, `~/.git-credentials`, `~/.netrc`, `~/.ssh/id_*`, hoặc HOME/GH_CONFIG_DIR của broker ngoài data/)
  | `sandbox`. Câu hỏi duyệt PR nêu cảnh báo khi khác `sandbox`. Chỉ phát hiện, KHÔNG tự di chuyển file của chủ hệ thống.

## 3. Ranh giới triển khai BẮT BUỘC (không tuyên bố an toàn khi chỉ có JS guard)
Broker vẫn chạy cùng tiến trình/uid với server. Các bất biến trên chỉ cưỡng chế được khi agent/reviewer/test LUÔN chạy trong
sandbox bwrap (data/ là tmpfs, app chỉ đọc, PID namespace riêng) hoặc hồ sơ strict (uid khác). Với `OPENDUET_SANDBOX=off`
hoặc không có bwrap, code cùng uid đọc/ghi được `data/` (sổ hiệu ứng, ngữ cảnh broker, URL đích): binding ghi
`boundary: 'none'`. Server chạy root: git/gh của broker chạy root (môi trường sạch). Tách broker sang uid/tiến trình riêng vẫn là
bước tiếp theo được đề xuất.

Điều kiện triển khai bắt buộc để coi 3 contract là cưỡng chế được (chủ hệ thống phải cung cấp/kiểm, hiện UNKNOWN trên VPS):
1. `OPENDUET_SANDBOX=required` (hoặc strict) và bwrap hoạt động; root thì `OPENDUET_SANDBOX_UID/GID` khác 0.
2. Khoá xác thực gh/git CHỈ nằm trong `data/` (`OPENDUET_BROKER_HOME` dưới data/, hoặc `GH_TOKEN` trong env của server —
   env xác thực không còn xuống sandbox). Không để `~/.config/gh/hosts.yml`, `~/.git-credentials`, `~/.netrc`, khoá `~/.ssh/id_*`
   đọc được bởi uid chạy agent; `boundary` phải là `sandbox`.
3. SSH: socket ssh-agent ở đường dẫn agent không đoán/đọc được, hoặc chỉ dùng https + token trong data/ (giới hạn còn lại: cùng uid
   vẫn kết nối được socket nếu biết đường dẫn).
4. Mạng ra của agent: không chặn ở v5.4.6. Agent không có khoá thì không push được tới đích có xác thực, nhưng vẫn gửi được dữ liệu
   ra mạng nếu engine cho mạng (ngoài phạm vi contract P0 về đích push của broker; ghi là residual).

## 4. Kiểm chứng (local, cây cuối; CI chưa chạy vì chưa push)
- Node 18.20.8: 319 test, 309 pass, 1 fail, 9 skip. Fail: hardening "v4.8 O5 rename race" (harness `tools/o5-rename-race.js`
  không in kết quả, nghi quá thời gian khi máy tải nặng; tools/ và file test không đổi so với e30f2ff). Chạy lại riêng 3 lần: 3/3 pass.
- Node 20.20.2 và 22.24.0: 319 test, 311 pass, 0 fail, 8 skip (mỗi bản).
- Root (v531 + v532, gồm giả lập dịch vụ strict): Node 18/20/22 mỗi bản 27 test, 20 pass, 0 fail, 7 skip.
- Lặp e2e (v5-e2e, v545, v546, reviewer…): 208 test, 202 pass, 0 fail, 6 skip.
- SKIP = không chạy, không tính PASS (bwrap/kernel strict/odtest theo môi trường; số skip như v5.4.5).
- Đối chứng: test v5.4.6 chạy trên cây e30f2ff: 52 test, 16 pass, 36 fail. Phân loại từng test trong INVARIANTS-v5.4.6.md
  (đúng nguyên nhân vs harness `file://`).
- Đột biến: 26, bắt 25; 1 tương đương (kiểm đích lặp với assertBinding).
- api-agent.js, redact.js, batch.js: giữ nguyên byte so với e30f2ff.

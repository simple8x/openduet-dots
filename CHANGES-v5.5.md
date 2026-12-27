# OpenDuet v5.5 — tách quyền thực thi tác động Git khỏi agent (V5.5 REMEDIATION CONTRACT)

Nền: c391c463dbbc41a8505bf5b2a7e35304e6d17441 (v5.4.6). Trạng thái: **HOLD**. Không merge, không deploy, không release.
Không tuyên bố GO. systemd/VPS: **UNKNOWN** (chưa kiểm trên máy có systemd).

## Gốc lỗi (F1–F4 của review c391c46)
v5.4.6 chạy "broker" trong cùng tiến trình và cùng UID với server/agent. Mọi thứ broker đọc lúc tác động (HOME → `~/.ssh/config`,
PATH → git/gh/ssh/bwrap, sổ hiệu ứng trong data/) đều nằm trong vùng UID đó ghi được, nên agent điều khiển được broker
(F1, F2). Sổ hiệu ứng lại dựa vào PID của controller làm bằng chứng tác động đã kết thúc, và coi "ref không có trên remote"
là chưa push (F3). So remote bằng hậu tố đường dẫn (F4). Vá từng probe không đủ: v5.5 tách thành 3 principal.

## A. Ranh giới cưỡng chế
- `broker/service.js`: tiến trình riêng, UID riêng, **không root** (từ chối khởi động khi root, khi trùng UID controller hoặc
  UID agent, khi file cấu hình/thư mục/binary không tin cậy, khi state/home không riêng 0700, khi socket dir cho nhóm ghi).
  Chạy một bản duy nhất (broker.pid + thời điểm khởi động).
- IPC: Unix socket, quyền file (chủ broker, nhóm controller, 0660, thư mục 2750). Mỗi yêu cầu ký HMAC (khoá chỉ broker và
  controller đọc được); schema chặt, không có shell/argv tự do.
- Permit (`broker/permit.js`): bind `effectId, action ∈ {merge, push_pr, pr_only}, target (đúng tập khoá), repo, host,
  baseBranch, baseSha, branch, head, tree, evidenceId, epoch, exp, carriedFrom`; dùng một lần (consume ghi bền trước mọi việc);
  replay / effectId lặp / hết hạn / epoch đã thu hồi / đích ngoài danh sách / đang có tác động cùng đích → từ chối.
- Broker là đường duy nhất thực hiện Git effect (merge = update-ref CAS trong đích của broker; push; gh pr create).
  Pack từ agent được nhận như dữ liệu: `index-pack --strict` vào kho riêng từng effect, kiểm commit/tree/base/tổ tiên.
  Không đọc alternates/config/hooks/helper của repo agent; không chạy file agent ghi được.
- Binary tuyệt đối, root sở hữu, mọi thư mục cha không ai khác ghi (git, gh, setpriv; phía controller cả bwrap). Binary
  chỉ định mà không tin cậy → từ chối, không rơi về bản khác. Env của git/gh dựng từ đầu (PATH cố định, HOME = home của broker,
  GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL của broker hoặc /dev/null, GIT_ALLOW_PROTOCOL, ssh/askpass = /bin/false); không kế thừa
  PATH, SSH_AUTH_SOCK, proxy (trừ khoá admin khai), credential helper, LD_*, GIT_*.
- Production: chỉ https; ssh/file/remote helper bị chặn (file chỉ ở mode "test"). F4: so danh tính đầy đủ (realpath / URL chuẩn).
- Controller: thiếu broker, broker sai UID, phép thử ranh giới không đạt → **BLOCKED**, không fallback cùng UID.
  Phép thử ranh giới chạy THẬT trong sandbox của agent: đọc khoá, ghi socket, đọc sổ → bất kỳ quyền nào = BLOCKED.
- Hồ sơ strict: git của engine (tên "git" do server truyền) chạy bằng git đã ghim; đường dẫn tuyệt đối do agent đưa vào không
  được quyền của engine. Shim strict trong data/ được kiểm chủ sở hữu/quyền. Đích broker chỉ hiện (chỉ đọc) cho git của engine
  để đồng bộ bản clone sau merge; agent/lệnh test không thấy.
- Cài đặt: `deploy/install-broker.sh` (admin chạy bằng root, không tự sudo, không ghi đè), `deploy/openduet-broker.service`
  (PROPOSED), `OPENDUET_BROKER_TARGETS` ánh xạ repo làm việc → đích broker.

## B. Sổ hiệu ứng và crash recovery
- Broker sở hữu state machine bền: INTENT (consume) → DISPATCHED (phase push / pr / merge, pid + start của tiến trình con ghi
  trước khi chờ) → receipt riêng cho push, PR, merge → CONFIRMED / PARTIAL / NOT_APPLIED / UNKNOWN.
- Tiến trình con: `setpriv --pdeathsig KILL`, nhóm tiến trình riêng. Broker khởi động lại: INTENT → NOT_APPLIED (chưa tác động);
  DISPATCHED → diệt CẢ nhóm tiến trình (kể cả tiến trình cháu khi tiến trình chính đã chết; lỗi này do mutation tìm ra và đã sửa)
  → UNKNOWN (khoá thử lại). Không phát lại.
- Controller không dùng PID làm bằng chứng: DISPATCHED giữ nguyên tới khi broker trả lời. Controller chết trước khi gửi:
  huỷ permit ở broker = NOT_APPLIED có bằng chứng (permit sau đó là replay).
- Sau khi đã gửi push: không receipt và ref không khớp → **UNKNOWN push_unproven** (không bao giờ NOT_APPLIED). Có receipt →
  PARTIAL dù ref bị xoá. gh pr create lỗi → UNKNOWN (danh sách PR có thể trễ), đối soát sau.

## C. Hai invariant của Dot
- `pr_only` chỉ dùng receipt trong sổ broker của effect trước (đích + sha + branch + repo khớp) và ref remote phải còn đúng sha;
  sai → NOT_APPLIED `partial_receipt_mismatch` / `partial_ref_changed`, không push lại.
- Input bất biến: kiểm kê lỗi → `unreadable:` (evidence không hợp lệ, fail closed); symlink ra ngoài worktree: ghim nội dung đích
  (đệ quy, chống vòng/độ sâu); symlink hỏng, FIFO, socket → unreadable; symlink đã track (120000) trỏ ra ngoài cũng ghim.

## Kỳ vọng test đã đổi (lý do)
- Khởi động lại controller: DISPATCHED giữ nguyên thay vì UNKNOWN (không dùng PID; broker quyết định).
- gh lỗi khi tạo PR: UNKNOWN thay vì PARTIAL ngay (đối soát sau).
- Test CAS merge và v546 test 27 chuyển sang broker (pack_mismatch, không còn kho tạm).
- reviewer RV-P1-3 thành kiểm chặt (CONFIRMED qua reflog, không NOT_APPLIED).
- v5.1 "bwrap hỏng": mô phỏng bằng OPENDUET_BWRAP_BIN không tin cậy (bwrap không còn tìm theo PATH).
- v5.3.1 E2 / v5.3.2 B3 (root): chạy với broker thật UID riêng; merge vào đích broker. E2 (root-dev, agent 65534 không đọc
  được đích) không tự đồng bộ repo làm việc; B3 đồng bộ bản clone qua git của engine.
- v5.3.2 E2 (root chưa đặt UID): wrapper bắt promise của mergeRun (giờ là async), vẫn kiểm không lệnh nào chạy bằng root.

## Tham số PROPOSED / UNKNOWN (chủ hệ thống quyết định)
- `OPENDUET_PERMIT_TTL_MS`: **không có mặc định**; thiếu → không phát hành permit. 600000 trong test là giá trị của test.
- Timeout git/gh trong broker: không đặt (treo → DISPATCHED giữ khoá). Giới hạn kích thước pack: không đặt.
- Tài nguyên/restart của unit systemd: UNKNOWN.

## Residual risk
- Chế độ dev `OPENDUET_BROKER_INSECURE_DEV=1` (cùng UID) tồn tại cho test; từ chối khi root hoặc production.
- Xác thực peer dựa vào quyền file + HMAC (Node không có SO_PEERCRED).
- Hồ sơ strict: agent cùng UID dịch vụ, tách bằng sandbox (phép thử ranh giới kiểm lúc tác động); không phải UID riêng.
- Broker không tự kiểm vị trí mã nguồn/node của chính nó (unit dùng /opt/openduet, /usr/bin/node do admin sở hữu).
- Root-dev (E2): repo làm việc không tự đồng bộ sau merge.
- Mạng ra của agent không bị chặn ở hồ sơ engine. connectors gh đọc mất GH_TOKEN (credential chỉ ở home broker).
- GitHub thật chưa thử (chỉ gh giả, bare repo cục bộ). systemd/VPS chưa kiểm. Test 3 UID không dùng bwrap.

## Bằng chứng
Xem INVARIANTS-v5.5.md (bảng đã/chưa chứng minh, mutation) và LOGS-v5.5.md (số liệu chạy, baseline c391c46).

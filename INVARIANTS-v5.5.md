# v5.5 — invariant đã chứng minh / chưa chứng minh

"Chứng minh" ở đây = có test chạy thật (không skip) + mutation tắt kiểm đó làm test fail. SKIP ≠ PASS.
Môi trường: container Linux (kernel thật, bwrap 0.9.0, util-linux setpriv 2.39.3), Node 18/20/22. Không gọi dịch vụ thật
(gh giả, bare repo cục bộ, token giả). systemd/VPS/GitHub thật: chưa kiểm.

## Đã chứng minh (test + mutation bị bắt)
| # | Invariant | Test | Mutation |
|---|---|---|---|
| A1 | Broker chạy UID riêng, không root; từ chối khởi động khi root / trùng UID controller / binary chỉ định không tin cậy | v55-multiuid (root, 3 UID thật), v55 "controller-dev không chạy ở root…" | — (kiểm khởi động, test trực tiếp) |
| A2 | Agent (UID riêng) không đọc khoá/sổ/home broker, không ghi đích/home/cấu hình, không kết nối socket (EACCES) | v55-multiuid | — (kernel) |
| A3 | IPC không ký / ký sai khoá → unauthenticated | v55 "IPC…", v55-multiuid (khoá giả) | hmac-verify-off, ipc-auth-off: KILLED |
| A4 | Permit một lần: replay, effectId lặp, permit đã huỷ, hết hạn, epoch thu hồi → từ chối | v55 "permit…", "permit đã huỷ…", "epoch…", v55-multiuid (replay) | replay-off, effectid-reuse-off, expiry-off, epoch-off: KILLED |
| A5 | Schema chặt: argv/shell/ssh/trường lạ/sha sai → permit_invalid | v55 "permit…" | — |
| A6 | Chỉ đích được cấp, danh tính đầy đủ (F4: không so hậu tố) | v55 "đích…", "PARTIAL…" (cùng 2 đoạn cuối, repo khác) | target-deny-off, receipt-identity-off: KILLED |
| A7 | Pack là dữ liệu: thiếu commit / cây khác / base không là tổ tiên / rác → NOT_APPLIED pack_mismatch, đích không đổi | v55 "pack giả…" ×2, v546 test 27 | pack-tree-check-off, pack-base-ancestor-off: KILLED |
| A8 | F1/F2: PATH, HOME (~/.ssh/config ProxyCommand), GIT_SSH_COMMAND của tiến trình broker không được dùng; ssh không lọt permit | v55 "F1/F2…", reviewer546 RV-P0-1/2 | ssh-env-off: SURVIVED (lớp dư, xem dưới) |
| A9 | Controller: phép thử ranh giới thật trong sandbox của agent; agent truy cập khoá/socket/sổ → BLOCKED, không gửi gì | v55 "phép thử ranh giới…", "brokerReady…" | sandbox-probe-off: KILLED |
| A10 | bwrap/setpriv/git/gh của controller là binary ghim; git trong sandbox strict là git ghim; đường dẫn tuyệt đối của agent không được quyền engine | reviewer546 RV-P0-2, v532 B1 (root), v51 "bwrap hỏng" | — |
| B1 | Sau khi gửi push: không receipt + ref không khớp → UNKNOWN push_unproven, không bao giờ NOT_APPLIED (F3) | reviewer546 RV-P1-1/2, v55 crash/ENOSPC matrix | push-unproven-as-not-applied: KILLED |
| B2 | Broker chết khi gh chạy: con chết theo broker; khởi động lại diệt CẢ nhóm tiến trình (kể cả cháu) → UNKNOWN, không chạy lại; đối soát → PARTIAL | v55 "broker chết khi gh…" ×2 | quarantine-off, recover-dispatched-not-applied: KILLED |
| B3 | UNKNOWN/DISPATCHED khoá đích: không mở tác động mới cùng đích/nhánh | v55 "UNKNOWN khoá đích…" | inflight-lock-off: KILLED |
| B4 | Crash trước/sau mỗi lần ghi bền + ENOSPC từng lần ghi: tác động ≤ 1, không NOT_APPLIED khi đã có tác động, khởi động lại không chạy lại | v55 matrix (merge 4 điểm, PR 6 điểm; khẳng định fault đã bắn) | recover-dispatched-not-applied: KILLED |
| B5 | Merge đã vào rồi base bị reset → CONFIRMED qua reflog, không NOT_APPLIED | reviewer546 RV-P1-3 (chặt) | — |
| B6 | Controller chết trước khi gửi: cancel ở broker = NOT_APPLIED có bằng chứng; permit sau đó là replay | v546, v55 "permit đã huỷ…" | replay-off: KILLED |
| C1 | PARTIAL chỉ tiếp tục PR theo receipt trong sổ broker (đích + sha + branch + repo); remote A→B không push B | v55 "PARTIAL…", attacks REC-3 | receipt-identity-off: KILLED |
| C2 | PARTIAL mà ref remote đã đổi → không push lại, không tạo PR | v55 "UNKNOWN khoá đích…" | partial-ref-check-off: KILLED |
| C3 | Symlink dependency ra ngoài worktree: ghim nội dung đích (đổi bytes → digest khác); hỏng/FIFO/kiểm kê lỗi → unreadable (fail closed) | v55 "gate: symlink…", probe Dot trên baseline (lọt) / bản mới (chặn) | symlink-pin-off: KILLED |

## Sống sót (lớp phòng thủ dư, không phải lỗ)
- `ssh-env-off` (bỏ GIT_SSH_COMMAND=/bin/false): ssh đã bị chặn bởi GIT_ALLOW_PROTOCOL + protocol.allow + schema permit.
- `strict-index-off` (bỏ `--strict`): pack rác/thiếu vẫn bị bắt bởi kiểm commit/tree/base sau đó.
- `pr-only-needs-receipt-off` (kiểm lúc nhận permit): kiểm receipt lúc thực thi vẫn từ chối cùng mã.

## Chưa chứng minh
- systemd unit (KillMode=control-group, ProtectSystem), install script trên VPS thật: chỉ chạy thử trong container (dựng xong,
  chạy lại không ghi đè, broker production khởi động). UNKNOWN.
- GitHub/gh thật, mạng thật, redirect https: chưa thử.
- Test 3 UID không có bwrap; hồ sơ strict (agent cùng UID dịch vụ) chỉ tách bằng sandbox + phép thử ranh giới (B3 root).
- Xác thực peer bằng SO_PEERCRED: không có (Node); dựa vào quyền file + HMAC.
- Treo vô hạn git/gh: không timeout (tham số UNKNOWN) → DISPATCHED giữ khoá.

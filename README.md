# OpenDuet v5.3

Chief of staff cho việc code, tự host trên VPS. Bạn giao mục tiêu, một người điều phối làm việc trong nhánh cô lập, chỉ hỏi bạn khi có hậu quả, và hỏi thì kèm đề xuất.

Kiến trúc và lý do: `ARCHITECTURE-v5.md`.

## Chạy
```
OPENDUET_ENV=development node server.js  # chỉ chạy thử; đặt OPENDUET_PIN để cố định
```
Mở trình duyệt, nhập PIN, thêm repo ở **Cài đặt**, giao việc ở khung chat.

## Giao việc
| Gõ | Việc |
|---|---|
| `Thêm trang đăng nhập` | lập kế hoạch, code trong nhánh cô lập, test, review, rồi hỏi Merge / PR |
| `?vì sao test X lỗi` | hỏi đáp, chỉ đọc |
| `/research ...` | nghiên cứu, chỉ đọc |
| `/fix ...` | sửa nhanh, bỏ bước kế hoạch |
| `@tên-repo ...` | chọn repo |
| nút **Nhắn thêm** trên một việc | tiếp nối đúng việc đó |

## Luật (Bộ nhớ → Luật)
Loại hành động: `local` (code trong nhánh cô lập, mặc định làm luôn), `shared` (merge, sửa thẳng thư mục: mặc định hỏi), `outbound` (push, PR: luôn hỏi, không cho phép tự làm), `destructive` (huỷ nhánh: mặc định hỏi). Chặn > Hỏi > Cho phép. Việc theo lịch chỉ làm `local`; gợi ý từ check-in chỉ đọc cho tới khi bạn nhận.

## Chủ động
Đặt giờ check-in, giờ brief, việc theo lịch ở **Cài đặt**. Không đặt = không chạy.

## Bảo mật khi triển khai (v5.3)
- **Chế độ:** `OPENDUET_ENV` = `production` (mặc định khi không đặt) hoặc `development` (chỉ để chạy thử/test, phải đặt rõ). Production không khởi động nếu thiếu: `OPENDUET_LOGIN_MAX_FAILS` + `OPENDUET_LOGIN_LOCK_SEC`, `OPENDUET_CONNECTOR_TIMEOUT_SEC`, `OPENDUET_STOP_CONFIRM_SEC`, `OPENDUET_RETENTION_DAYS` (số ngày hoặc `unbounded`). Mọi giá trị do bạn chọn; giá trị sai thì không khởi động.
- **Sandbox:** mỗi repo phải chọn `trusted` hoặc `untrusted`.
  - `OPENDUET_SANDBOX_PROFILE=engine` (mặc định trong development; production từ chối): hành vi engine như cũ; repo `untrusted` không bao giờ chạy. Không chạy server bằng root ở hồ sơ này: bwrap của engine giữ nguyên quyền root cho code trong sandbox.
  - `OPENDUET_SANDBOX_PROFILE=strict`: OpenDuet bọc bubblewrap bằng bộ khởi chạy riêng (`core/strict-launcher.js`):
    - bắt buộc `OPENDUET_STRICT_WORKSPACE_ROOTS` (thư mục cha chứa repo, đường dẫn tuyệt đối, cách nhau bằng dấu phẩy); thư mục làm việc và thư mục git chung (sau realpath) phải nằm trong root;
    - hệ thống file theo danh sách cho phép: `/usr`, `/bin`, `/sbin`, `/lib*`, vài file `/etc`, thư mục cài Node, và `OPENDUET_STRICT_RO_PATHS` (chỉ đọc, vd thư mục chứa công cụ); không mount app, `data/`, `/run`, `/var`; HOME, `/tmp`, `/var/tmp`, `/dev/shm` là tmpfs;
    - bind ghi thêm: `OPENDUET_STRICT_WRITABLE_BINDS` dạng `đường_dẫn=mục đích` (từ chối `/`, vùng hệ thống, thư mục cha của app/HOME/data, kho chứng thực như `~/.ssh`, `~/.aws`, `~/.claude`);
    - không quyền (`--cap-drop ALL`, tách user; server chạy root thì trong sandbox là uid 65534), tách pid/ipc/uts, phiên mới;
    - môi trường: danh sách chặn bí mật xét trước, rồi danh sách cho phép (`OPENDUET_STRICT_ENV_ALLOW` không được chứa tên giống bí mật);
    - mạng `OPENDUET_STRICT_NETWORK=none` (mặc định) hoặc `host`.
    Lúc khởi động server tự kiểm từng mục (đọc/ghi file host, HOME, app, data; Unix socket; socket trừu tượng; TCP; môi trường), mỗi mục passed/failed/not_tested. Production bắt buộc strict và mọi mục đạt; dùng bố cục và tệp tự kiểm từ deploy/setup-layout.sh.
  - Repo `untrusted` chỉ chạy khi: hồ sơ strict + mạng `none` + tự kiểm đạt hết + mọi vai dùng **agent API** + thư mục repo trong workspace root. Agent API gọi model từ tiến trình server; code của repo (lệnh test, git hook) chạy trong sandbox không mạng. Agent CLI chạy chung sandbox với code nó sinh ra nên không tách được mạng (giới hạn của engine): repo không tin cậy với agent CLI bị từ chối.
  - Ở strict + mạng `none`, `git push`/`gh` (tạo PR, connector GitHub) không có mạng nên không chạy được.
  - `OPENDUET_SANDBOX=required` khiến server không khởi động khi thiếu bubblewrap.
- **Chống dò PIN:** khoá theo IP khách. Sau reverse proxy, đặt `OPENDUET_TRUSTED_PROXIES` (IP của proxy).
- **Dừng tất cả:** chỉ trả 200 khi sổ sách engine trống VÀ kiểm độc lập không còn tiến trình nào: cgroup v2 riêng của server (khuyên dùng: chạy server trong một systemd service/scope riêng), pid namespace của sandbox (strict), hoặc nhãn môi trường `OD_RUN_TAG`. Tiến trình còn sót bị SIGKILL. Quá `OPENDUET_STOP_CONFIRM_SEC` thì trả 504 `stop_unconfirmed`. Phản hồi có `guarantee.level` và `guarantee.limits` (mức nhãn môi trường không thấy được tiến trình tự xoá môi trường).
- **Trạng thái hỏng:** `state.json`, `memory.json`, `config.json`, `api-keys.json` sai JSON hoặc sai schema thì server vào chế độ phục hồi (mọi API trả 503, `/api/status` nói file nào, lỗi gì, bản sao lưu ở `data/recovery/`), không ghi đè file. Bản cài đã có dữ liệu mà thiếu `config.json` cũng vào phục hồi (không tự sinh PIN mới).
- **Một tiến trình:** `data/server.lock`; tiến trình thứ hai trên cùng `data/` bị từ chối.
- **Lưu giữ:** `OPENDUET_RETENTION_DAYS`: khoá idempotency đã xong cũ hơn số ngày này bị bỏ; sự kiện journal cũ được chuyển nguyên văn sang `data/journal.archive/seg-*.jsonl` có `manifest.json` (sha256, dải seq, bất thường). Lưu trữ hỏng thì không lưu trữ và không cắt file chính.
- **PIN:** không in ra log. Lấy từ `OPENDUET_PIN` hoặc `data/config.json` (0600).
- **Idempotency:** mọi lệnh ghi cần header `Idempotency-Key` (`[A-Za-z0-9_-]{8,128}`); giao diện tự gửi.

## Biến môi trường khác
Như v4.8.1 (`OPENDUET_PIN`, `OPENDUET_TRUST_PROXY`, giới hạn `OPENDUET_*_MAX_FILE_BYTES`, `OPENDUET_STEP_TIMEOUT_SEC`). `OPENDUET_TRUST_LOCAL` không còn tác dụng.

## Kiểm tra
`scripts/check.sh`

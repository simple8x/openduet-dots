# Bảo mật

Bản này ghi lại từng phát hiện của đợt review, cách sửa, và phần còn lại chưa đóng.

## 1. Các phát hiện đã sửa

| # | Phát hiện | Cách sửa | Test hồi quy |
|---|---|---|---|
| 1 | Worker đọc file tuyệt đối ngoài workspace | sandbox chỉ nhận đường dẫn tương đối; resolve bằng realpath; chặn symlink ra ngoài | test_security.py::TestSandboxEscape |
| 2 | Worker ghi sang thư mục bên cạnh | so sánh theo thành phần đường dẫn (không phải tiền tố chuỗi), nên "ws-evil" cạnh "ws" bị chặn | ::test_sibling_directory_is_refused |
| 3 | Token lọt vào shell của worker | môi trường worker dựng lại từ allowlist, không kế thừa; tên biến chứa token/secret/key/password/credential bị loại | ::TestTokenLeak |
| 4 | Task nghiên cứu được cấp tool ghi file và chạy shell | tool surface theo loại task: code / research / ops; research chỉ đọc, search, fetch, ghi report | ::TestToolSurfaceByKind |
| 5 | Lệnh test exit 1 nhưng vẫn commit/push và báo DONE | executor ghi lại mọi lệnh fail; core chặn commit/push, ticket fail kèm lý do | ::test_failing_command_blocks_commit_and_push |
| 6 | Approval bị từ chối nhưng resume vẫn push | resume kiểm tra lại quyết định của người tại đúng điểm thực thi; trạng thái "denied" chặn vĩnh viễn, ghi log resume.refused | ::test_denied_approval_cannot_be_resumed_into_a_push |
| 7 | Token clone nằm trong remote URL và .git/config | URL sạch; credential đi qua GIT_ASKPASS (file 700 ngoài workspace); scrub .git/config sau clone | ::TestGitCredentialHygiene |
| 8 | API mặc định cho đọc dữ liệu không auth | mọi endpoint (kể cả đọc) cần token; so sánh constant-time; bind mặc định 127.0.0.1 | ::TestApiAuth, test_api.py |
| 9 | Worker không cách ly khỏi DB và credentials | worker chạy ở **tiến trình riêng**, môi trường allowlist, không có đường dẫn DB, không có key; gọi model và web qua proxy của core (localhost + token ngẫu nhiên) | ::test_worker_process_sees_no_credentials_and_no_database |

## 2. Mô hình cách ly hiện tại

    +--------------------------- core process (giữ mọi credential) ----------------+
    |  DB (SQLite)   token git   API key   search key   token API                    |
    |       |             |            |           |           |                        |
    |       |        proxy localhost (127.0.0.1, token ngẫu nhiên)                     |
    +-------+-------------+------------+-----------+-----------------------------+
            |  spec.json (chỉ goal + đường dẫn workspace, không secret)
            v
    +------------------- worker process (không credential nào) ---------------------+
    |  env allowlist: PATH, LANG, HOME=workspace, TMPDIR=workspace                 |
    |  cwd = workspace của task                                                   |
    |  sandbox: chỉ đọc/ghi trong workspace, không đường dẫn tuyệt đối            |
    |  tool theo loại task; không có git push, không có DB                         |
    +------------------------------------------------------------------------------+

Sau khi worker kết thúc, **core** (không phải agent) thực hiện commit → push → mở
pull request, và chỉ thực hiện khi:
* không có lệnh nào fail (cổng kiểm chứng),
* phê duyệt của người vẫn còn hiệu lực (đọc lại ở điểm thực thi),
* task chưa kết thúc.

## 3. Điều đã làm khác

- Token API: lấy từ biến môi trường, nếu không có thì sinh và ghi vào data/api.token
  (chmod 600), không lưu trong database.
- Token git: database chỉ lưu *tên* biến môi trường.
- Thư mục data/specs (700) chứa spec của worker, xoá ngay sau khi dùng.
- Lệnh shell của worker: timeout cứng, bị kill, không kế thừa biến môi trường.
- Agent không bao giờ merge; token agent không cần quyền merge.

## 4. Lỗ hổng còn lại (đã biết, chưa đóng)

- **Prompt injection**: sự kiện không tin cậy điều khiển agent. Admission (3 trích dẫn,
  người gửi phải trong danh sách) giảm bề mặt tấn công nhưng không loại bỏ. Cần cách ly
  ở tầng công cụ: agent chỉ được sửa file trong workspace, không được chạm hệ thống thật.
- **Cùng OS user**: worker và core vẫn chạy cùng user, nên worker có thể dò đường dẫn DB
  bằng cách đi quanh hệ thống file. Cần user riêng cho worker, hoặc chạy worker trong
  container không có volume DB. Xem bước cụ thể ở mục 5.
- **Proxy token**: worker biết token của proxy localhost, nên nó có thể dùng model tự do
  (tiền). Core đếm token và kiểm tra ngân sách, nhưng chưa có quota cứng theo worker.
- **Chưa có CLI shim**: chưa gắn gh/git vào tài khoản deployment và chặn CLI khác.
- **Chưa có kiểm tra credential helper** (git credential.*, http.*extraheader).
- **Chưa có container stateless** cho worker: hiện chạy trong workspace thư mục.
- **Chi phí**: cost_usd chưa nối bảng giá thật.
- **Không có giao diện web**: API là đủ, nhưng chưa có dashboard.

## 5. Đóng nốt lỗ hổng "cùng OS user" (khuyến nghị)

Docker (đơn giản nhất): chạy worker trong container riêng không mount thư mục data:

    docker compose exec orchestra \
        su -s /bin/sh orchestra-worker -c "python -m orchestra.cli --data /data/sandboxes run-worker"

systemd: tạo user riêng và giới hạn bằng systemd sandbox:

    [Service]
    User=orchestra-worker
    ProtectSystem=strict
    ReadWritePaths=/var/lib/orchestra/sandboxes
    InaccessiblePaths=/var/lib/orchestra/orchestra.db

Kèm bảo vệ ở tầng git: bật branch protection trên nhánh chính, không cấp quyền merge
cho token của agent. Đó là lớp phòng thủ cuối cùng nếu token bị lộ.

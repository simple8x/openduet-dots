# OpenDuet Dots v4.8.1 (3.5.9): bỏ đường dọn file mới tạo khi kiểm tra O5 thất bại

Nền: `simple8x/openduet-dots`, nhánh `release/v4.8`, commit `5f1fe28`. Thay đổi để trong working tree: chưa commit, chưa push, chưa deploy.

**Kết luận: CONDITIONAL PASS** (điều kiện như v4.8: gate Chromium/bubblewrap, GitHub CI, chấp nhận residual).

## A. Finding

| Finding | Trên 5f1fe28 | Sau v4.8.1 |
|---|---|---|
| O5: `openChecked()` gọi `unlinkAtIfSame(..., false)` khi kiểm tra fd của file vừa tạo (O_EXCL) thất bại. Với `needInside=false`, hàm không kiểm tra thư mục cha còn trong repo, nên khi thư mục cha vừa bị chuyển ra ngoài repo, file (đang nằm ngoài repo) bị kéo vào tên tạm rồi xoá. | **Tái hiện được**: test mới FAIL ("không được xoá file đang nằm ngoài repo") | **FIXED**: không dọn nữa; test mới PASS |

## B. Thay đổi

- `api-agent.js`
  - `openChecked`: bỏ hẳn bước dọn file vừa tạo khi kiểm tra thất bại (bỏ tuỳ chọn `created`). Kiểm tra thất bại thì chỉ đóng fd và báo lỗi; chưa ghi byte nào.
  - `openForWrite`: không truyền `created` nữa.
  - `unlinkAtIfSame(dfd, name)`: bỏ tham số `expect`, `needInside`; luôn bắt buộc thư mục cha còn trong repo. Giờ chỉ `delete_file` dùng hàm này. Khôi phục bằng `link()` của 5f1fe28 giữ nguyên.
- `test/hardening.test.js`
  - Thêm test `v4.8.1 O5: thư mục cha bị chuyển ra ngoài repo ngay sau khi write_file tạo file mới…` (dòng 1122): móc `readlinkSync` để chuyển thư mục cha ra ngoài đúng lúc kiểm tra; đòi hỏi file ngoài repo không bị xoá, rỗng, không có tên tạm trong repo.
  - **Đổi kỳ vọng** của test có sẵn ở 5f1fe28 "cleanup file mới tạo khi readlinkSync lỗi sau open": trước đòi hỏi file bị dọn, nay đòi hỏi file còn lại và rỗng (không xác minh được vị trí thì không xoá). Đổi tên test cho khớp. Đây là hệ quả trực tiếp của hướng sửa "không cleanup khi xác minh FD thất bại".
- `package.json`, `package-lock.json`: 3.5.9.

## C. Bằng chứng

- Trên 5f1fe28 + test mới (`base_5f1fe28_with_new_test.log`): test mới **FAIL** đúng nguyên nhân (file ngoài repo bị xoá); test readlink cũ PASS.
- Sau sửa, `npm test` (có `--test-concurrency=1` của 5f1fe28):

| Node | Tests | PASS | FAIL | SKIP |
|---|---|---|---|---|
| 18.20.8 (npm ci, playwright 1.61.1) | 100 | 98 | 0 | 2 |
| 20.20.2 | 100 | 98 | 0 | 2 |
| 22.24.0 | 100 | 98 | 0 | 2 |

2 SKIP như trước: trình duyệt thật (không có Chromium), sandbox (không có bubblewrap). Không tính là PASS.

- Race O5 chạy lại sau sửa (`o5_races_v4.8.1.log`): đổi tên thư mục cha, thư mục trung gian 3×3000 lượt mỗi kịch bản: đọc lộ 0, sửa file ngoài 0, `unresolvedOutside` 0; entry 3×3000: đọc lộ 0; race symlink 3000 lượt: 0 lộ, 0 tạo/sửa/xoá ngoài repo.

## D. Residual mới (đánh đổi của hướng sửa)

- **File rác rỗng**: khi kiểm tra file vừa tạo thất bại, file rỗng đó ở lại nơi thư mục cha đang nằm:
  - trong repo, nếu kiểm tra lỗi vì lý do khác (vd đọc `/proc/self/fd` lỗi): agent hoặc người dùng thấy một file rỗng, có thể xoá tay;
  - ngoài repo, nếu thư mục cha vừa bị chuyển ra: file rỗng nằm trong thư mục đã bị chuyển đi (do tiến trình khác chuyển), không có nội dung.
  Không bao giờ có nội dung, vì kiểm tra xong mới ghi. Lần gọi `write_file` sau với cùng đường dẫn mở file có sẵn (không O_EXCL) và kiểm tra lại như thường.
- Các residual của v4.8 giữ nguyên: chỉ công cụ file của agent API; ngoài Linux như v4.6; hardlink; tên tạm `.openduet-del-*` có thể ở lại khi khôi phục không an toàn (5f1fe28 cố ý giữ, không ghi đè entry mới).
- Ghi chú đo lường của 5f1fe28 giữ nguyên: `deletedOutside` của harness chưa đo độc lập; entry chưa đo độc lập việc sửa/xoá.

## E. Việc còn lại

1. Gate 1, gate 2: các bước ở mục F của CHANGES-v4.8.md.
2. Commit và push thay đổi này: chờ bạn.

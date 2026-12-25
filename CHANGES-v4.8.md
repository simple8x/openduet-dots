# OpenDuet Dots v4.8 (3.5.8): kiểm chứng O5 với race đổi tên thư mục, cấu hình VPS, release gate

Nguồn đối chiếu: review độc lập của `REVIEW_FULL-v4.7.md`. Chỉ xử lý mục còn mở; không thêm tính năng. Chưa push, chưa tạo PR, chưa merge, chưa deploy. Test và bằng chứng v4.1–v4.7 giữ nguyên.

**Kết luận: CONDITIONAL PASS** (điều kiện ở mục E). Chưa khuyên deploy production trước khi qua gate 1 và 2.

## A. Ma trận finding

| Mục (review v4.7) | Trước | Sau v4.8 | Đổi code | Test | Residual |
|---|---|---|---|---|---|
| 3. O5 race đổi tên thư mục | Chưa kiểm chứng | **Tái hiện được lỗi ở v4.7 và đã sửa** | `api-agent.js`: `delete_file` không unlink thẳng qua fd thư mục nữa: chuyển entry vào tên tạm ở gốc repo, so inode, khớp mới xoá, không khớp thì trả về chỗ cũ (`unlinkAtIfSame`). Dọn file do `write_file` tạo nhầm chỗ cũng đi đường này, không xoá theo đường dẫn nữa | harness 3 kịch bản (thư mục cha, thư mục trung gian, entry) với tiến trình khác chuyển thư mục ra ngoài repo, đặt file ngoài repo vào, rồi trả lại; test tất định thay entry giữa lúc kiểm tra và lúc xoá | Mục D |
| 4. Ghi residual O5 | Một phần | **Đã ghi đủ** (mục D) | — | — | hardlink, chỉ công cụ file của agent API, ngoài Linux, ghi vào file của repo khi file đó bị chuyển ra giữa chừng |
| 5. 3 giá trị VPS | PROPOSED | **Đã đưa vào cấu hình deploy** (chủ hệ thống chấp nhận) | `deploy/install-systemd.sh` ghi 3 giá trị khi tạo `/etc/openduet-dots.env` lần đầu; file có sẵn thì chỉ nhắc biến thiếu. Thêm `deploy/openduet-dots.env.example`, mục README "Cấu hình VPS khuyến nghị" | khởi động server với đúng 3 giá trị: chạy bình thường | Mặc định trong mã nguồn **giữ tắt** (xem B) |
| `OPENDUET_MAX_CONCURRENT` | Chưa đặt | Giữ chưa đặt; có cách đo RAM mỗi worker | README | — | Chờ số đo thật |
| 1. Test Chromium, bubblewrap | SKIP | **Chưa chạy** (cần cài đặt chưa được duyệt) | — | Các bước ở mục F | 2 SKIP |
| 2. GitHub CI | Chưa chạy | **Chưa chạy** (cần push, chưa được duyệt) | — | Các bước ở mục F | — |
| F1, F2, F3, N1, 5.1–5.4 | Chấp nhận | Giữ nguyên | — | Test cũ PASS | Như v4.7 |
| O4, O6, O8 | Defer | DEFERRED | — | — | Như v4.7 |

## B. Tóm tắt thay đổi

- `api-agent.js`
  - `unlinkAtIfSame(dfd, name, expect, needInside)` (mới): ghi nhận inode entry, kiểm tra thư mục cha còn trong repo, `rename` entry vào `.openduet-del-<pid>-<ngẫu nhiên>` ở gốc repo qua fd gốc đã kiểm tra, so inode/dev. Khớp: unlink tên tạm. Không khớp: trả entry về chỗ cũ, báo "đường dẫn đổi trong lúc xoá; không xoá gì". Nhờ vậy `delete_file` không bao giờ huỷ một file khác với file đã kiểm tra.
  - `deleteChecked` dùng hàm trên. Ngoài Linux (không có `/proc`): như cũ.
  - `openChecked`: file vừa tạo bằng `O_EXCL` mà kiểm tra thấy nằm ngoài repo thì gỡ qua `unlinkAtIfSame` (theo fd thư mục cha + so inode), không còn `unlink` theo đường dẫn.
- `deploy/install-systemd.sh`, `deploy/openduet-dots.env.example`, README: cấu hình VPS đã chốt và cách đo RAM mỗi worker.
- **Mặc định trong mã nguồn giữ tắt.** Lý do: chủ hệ thống chấp nhận 3 giá trị "cho VPS"; bản chạy trên PC (start-mac-linux.sh, start-windows.bat) không bị giới hạn như trước. Trên VPS, giá trị đến từ `/etc/openduet-dots.env`.
- `package.json`, `package-lock.json`: 3.5.8.
- Test mới: 4 (hardening) + harness `tools/o5-rename-race.js`. Test cũ giữ nguyên.
- O5 race harness: 3 kịch bản parent/intermediate/entry, mỗi kịch bản 3.000 vòng agent.
- readLeak=0 ở cả ba kịch bản.
- parent/intermediate: modifiedOutside=0, unresolvedOutside=0.
- deletedOutside chưa được đo độc lập; không dùng deletedOutside=0 làm bằng chứng không có deletion race.
- entry chưa đo độc lập modification/deletion.

## C. Bằng chứng test

Ma trận Node (log đầy đủ trong `v4.8-evidence/`): xem mục C2.

### C1. Race đổi tên thư mục, 3000 lượt mỗi lần chạy (`o5_rename_race_v4.6_v4.7_v4.8.log`)

Mỗi lượt gọi lần lượt read_file, read_files, search, write_file, edit_file, delete_file, write_file trong khi tiến trình khác liên tục chuyển thư mục ra ngoài repo, đặt file ngoài repo vào, rồi trả lại. "Xoá/sửa file ngoài" = file ngoài repo bị mất hoặc đổi nội dung trong lúc nó nằm ngoài repo.

| Bản | Kịch bản | Lần chạy × lượt | Đọc lộ file ngoài | Xoá file ngoài | Sửa file ngoài (đếm khi đổi tên / cuối lần chạy) | Lần chạy có lỗi |
|---|---|---|---|---|---|---|
| v4.6 | parent | 8 × 3000 | 0 | 0 | 0 / 0 | 0/8 |
| v4.6 | intermediate | 8 × 3000 | 0 | 0 | 0 / 0 | 0/8 |
| v4.6 | entry | 3 × 3000 | 497 | 0 | 0 / 6 | 3/3 |
| v4.7 | parent | 8 × 3000 | 0 | 5 | 0 / 0 | 5/8 |
| v4.7 | intermediate | 8 × 3000 | 0 | 3 | 0 / 0 | 3/8 |
| v4.7 | entry | 3 × 3000 | 0 | 0 | 0 / 0 | 0/3 |
| v4.8 | parent | 8 × 3000 | 0 | 0 | 0 / 0 | 0/8 |
| v4.8 | intermediate | 8 × 3000 | 0 | 0 | 0 / 0 | 0/8 |
| v4.8 | entry | 3 × 3000 | 0 | 0 | 0 / 0 | 0/3 |

Kịch bản entry đo việc xoá/sửa qua trạng thái cuối của file ngoài repo (cột "cuối lần chạy").

Ghi chú:
- v4.6 không có lỗi ở kịch bản thư mục cha/trung gian vì v4.6 làm theo đường dẫn (thư mục vắng thì báo không tìm thấy), nhưng lộ ở kịch bản entry (symlink, đã sửa ở v4.7).
- Lỗi của v4.7 do chính cách sửa O5 của v4.7 sinh ra: fd thư mục đi theo thư mục khi thư mục bị chuyển ra ngoài, nên unlink qua fd xoá được file vừa được đặt vào thư mục đó. Thêm một đường nhỏ hơn: dọn file tạo nhầm chỗ bằng `unlink` theo đường dẫn.
- Lỗi hiếm (một số lần chạy có 1 lần trên 3000) nhưng tái hiện ổn định; v4.8 không lần nào.

### C2. Ma trận Node

| Node | Tests | PASS | FAIL | SKIP |
|---|---|---|---|---|
| 18.20.8 (npm ci, playwright 1.61.1, giữ NODE_PATH có playwright 1.63 toàn cục) | 97 | 95 | 0 | 2 |
| 20.20.2 | 97 | 95 | 0 | 2 |
| 22.24.0 | 97 | 95 | 0 | 2 |

2 SKIP như v4.7: trình duyệt thật (không có Chromium) và sandbox (không có bubblewrap). Không tính là PASS.

### C3. Test v4.8 chạy trên mã v4.7

`v4.7_with_v4.8_tests.log`:
- Test race đổi tên trong bộ test (1500/1000/600 lượt): trên v4.7 FAIL 6/7 lần chạy (xoá file ngoài repo); trên v4.8 PASS 6/6. Test này mang tính xác suất, bằng chứng chắc là bảng C1.
- Test tất định thay entry giữa lúc kiểm tra và lúc xoá: FAIL trên v4.7 (xoá luôn, không báo lỗi). Lưu ý: v4.7 không có bước đổi tên tạm nên móc thay entry của test không chạy; test chỉ cho thấy v4.7 không kiểm tra lại.

Race đổi symlink của v4.7 (`race.js`) chạy lại trên v4.8: 0 lộ, 0 ghi/sửa/tạo/xoá ngoài repo (`o5_symlink_race_v4.8.log`).

## D. Rủi ro còn lại (O5 và phạm vi)

- **Chỉ công cụ file của agent API** (`read_file`, `read_files`, `search`, `write_file`, `edit_file`, `delete_file`). Agent CLI (Claude Code, Codex…), lệnh test/setup và các lệnh git của server truy cập file trực tiếp; với repo không đáng tin, lớp bảo vệ của chúng là sandbox bubblewrap (`OPENDUET_SANDBOX=required`), **chưa test được** (gate 1).
- **Ngoài Linux** (macOS, Windows, không có `/proc/self/fd`): chỉ kiểm tra trước rồi mới mở, như v4.6.
- **Hardlink**: hardlink trong repo tới file ngoài (người tạo phải có quyền với file đó, cùng filesystem) đọc/ghi được, vì đường dẫn thật nằm trong repo. Không phải race; có từ trước.
- **File của repo bị chuyển ra giữa chừng**: nếu một tiến trình khác chuyển thư mục ra ngoài sau khi file đã được mở và kiểm tra, nội dung ghi/sửa đi vào chính file đó (của repo) ở vị trí mới. Không đọc hay sửa được file vốn nằm ngoài repo.
- **Tên tạm khi xoá**: trong khoảnh khắc xoá, entry nằm ở `.openduet-del-*` ở gốc repo. Nếu entry bị thay và cũng không trả về chỗ cũ được (chỗ cũ vừa bị tạo lại), nó ở lại dưới tên tạm đó: không bị xoá, nhưng nằm trong repo.
- **File tạm khi tạo**: khi race, file rỗng có thể tồn tại ngoài repo trong khoảnh khắc trước khi bị gỡ; không bao giờ có nội dung.
- Kẻ tấn công muốn khai thác các residual trên phải có quyền ghi cả trong repo lẫn ở thư mục đích ngoài repo (cùng filesystem).
- Như v4.7: F2 lọc theo mẫu; O4, O6, O8 DEFERRED; CI chưa chạy.

## E. Kết luận

**CONDITIONAL PASS.** Không còn FAIL; lỗi race đổi tên thư mục đã được tái hiện và sửa. Điều kiện trước release:
1. Gate 1: chạy 2 test SKIP trên máy test riêng (mục F1).
2. Gate 2: chạy GitHub CI (mục F2).
3. Chấp nhận residual mục D.
4. Đo RAM mỗi worker rồi mới đặt `OPENDUET_MAX_CONCURRENT` (README).

## F. Các bước cho release gate (chưa chạy, chờ bạn duyệt)

### F1. Gate 1: test Chromium và bubblewrap (máy test riêng, Ubuntu/Debian, không phải VPS production)
```bash
sudo apt install -y git bubblewrap                 # Node.js 18+ cài toàn hệ thống
unzip openduet-dots-v4.8.zip && cd openduet-dots
npm run install:browser                            # npm ci (playwright 1.61.1) + tải Chromium
sudo npx playwright install-deps chromium          # thư viện hệ thống cho Chromium
bwrap --unshare-pid --dev-bind / / --proc /proc true && echo bwrap-ok   # Ubuntu 24.04+: lỗi ở đây = AppArmor chặn user namespace
export OPENDUET_BROWSER_PATH="$(node -e "console.log(require('playwright').chromium.executablePath())")"
node --test 2>&1 | tee gate1.log | grep -E "^# (tests|pass|fail|skipped)|^not ok"
```
Đạt khi: `# fail 0` và `# skipped 0` (test "trình duyệt Dot…" và "sandbox: test, agent và git hook…" thành ok). Gửi lại `gate1.log`.

### F2. Gate 2: GitHub CI (cần push, chỉ khi bạn đồng ý)
```bash
cd openduet-dots && git init -q && git add -A && git commit -qm "OpenDuet Dots v4.8"
gh repo create <tên-repo> --private --source . --push     # hoặc push lên repo riêng có sẵn
gh run watch                                              # workflow "test": Node 18/20/22
```
Đạt khi: cả 3 job xanh, mỗi job `# fail 0`, `# skipped 2` (CI không cài Chromium/bubblewrap, xem ghi chú đầu `.github/workflows/ci.yml`).

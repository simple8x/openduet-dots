# CHANGES v5.2.0: sửa theo REVIEW_FINDINGS_v5.1, trên chính v5.1

**Kết luận: HOLD.** Hai P0 chưa được đánh dấu "đã sửa", vì phần bảo đảm cốt lõi vẫn bị chặn.
- **P0 sandbox:** cơ chế đã có và chặn đúng, nhưng chưa kiểm được trên bubblewrap thật. Theo chỉ thị, không cài bubblewrap trên VPS, nên test cách ly thật vẫn SKIP. Ngoài ra còn hai giới hạn kỹ thuật (mục 1).
- **P0 Dừng tất cả:** đã là rào chắn có xác nhận, theo đúng tín hiệu engine cung cấp. Riêng tiến trình tự tách khỏi nhóm thì engine không cho theo dõi: BLOCKED BY PROTECTED ENGINE INTERFACE.
- **P1/P2:** các phần làm được đã sửa và có test.

Không commit, push, PR, merge hay deploy. v5.2 nằm ở thư mục riêng, chép từ v5.1; v5.1 giữ nguyên.

## Engine được bảo vệ: không đổi một byte
SHA-256 trước (v5.1) bằng sau (v5.2); `diff engine-before.sha256 engine-after.sha256` không in gì.
```
1a4e4decd50124dddca78e9d0590d5cf60a3960b3b75a29a8fefcaa1cf6c1636  orchestrator.js
cd8e51a266c7b6a688a521df917bb346b36782c390b5b017a65aff59ae1e2038  api-agent.js
e498780ca3f4a7b740b076d2ec2e793f0b18483b96433e49b391b813bb414b33  redact.js
841a2999aef30d82a15cb57dbb712d0652b6e5e4794e3c73c199736a080c3b73  sandbox.js
ba0145c49b7bae8c0e8792bd5770eaf0f1d9ac5315e9177c2d456fd237c8c426  batch.js
```
Thư mục không phải git nên dùng so SHA thay cho `git diff --exit-code`. Diff `v5.1-to-v5.2.diff` không có file nào trong 5 file trên. Test cũ của v4.x giữ nguyên.

## Kết quả test
Lệnh: `node --test --test-concurrency=1` (= `npm test`), chạy riêng từng bản Node.

| Node | Mã thoát | Thời gian | Tests | Pass | Fail | Skip |
|---|---:|---:|---:|---:|---:|---:|
| 18.20.8 | 0 | 71 s | 123 | 118 | 0 | 5 |
| 20.20.2 | 0 | 70 s | 123 | 118 | 0 | 5 |
| 22.24.0 | 0 | 69 s | 123 | 118 | 0 | 5 |

- Bộ test tự thoát, không dùng `process.exit`.
- Các file e2e (v5, v5.1, v5.2) chạy liền 3 lần trên Node 22: mã 0, mỗi lần 29 test (27 pass, 2 skip), không sót tiến trình nào.
- 123 = 102 test của v5.1 + 21 test mới:
  - `test/v52-unit.test.js`: 9 test;
  - `test/v52-e2e.test.js`: 11 test;
  - `test/v52-browser.test.js`: 1 test.

**5 skip (không phải pass):**
1. v4.5 N1 (Playwright): v5 bỏ trình duyệt preview.
2. v4.6 N1 (Playwright): như trên.
3. `v5 e2e sandbox`: cần bubblewrap.
4. `v5.2 P0 sandbox thật`: cần bubblewrap thật.
5. `v5.2 P2 trình duyệt thật`: Playwright 1.63.0 có trên máy nhưng chưa có Chromium.

## 1. P0 Sandbox: CHƯA ĐÓNG (cơ chế xong; cách ly thật chưa kiểm; 2 giới hạn)
**Nguyên nhân đã xác nhận.** `sandbox.js` (không được sửa) dựng `--dev-bind / /`, không có `--unshare-net`, chỉ bind app chỉ đọc khi cwd nằm ngoài app, và môi trường con chỉ bỏ `OPENDUET_*`. Hệ quả: `sandbox.active` (bwrap chạy được) không phải bằng chứng cách ly.

**Đã làm ở lớp sản phẩm:** `core/launcher.js`, `core/strict-launcher.js` (mới), `server.js`, `public/app.js`, README.
- **Hồ sơ `engine`** (mặc định): engine giữ nguyên; repo `untrusted` không bao giờ chạy.
- **Hồ sơ `strict`:** server đặt một shim tên `bwrap` trước bwrap thật trong PATH, *trước khi* nạp engine. Engine gọi `bwrap` theo tên, nên mọi lệnh engine bọc đều đi qua shim. Đây là "wrapper riêng" mà brief cho phép; không sửa `sandbox.js`. Shim:
  - chỉ nhận đúng dạng tham số của `sandbox.js`; lạ thì từ chối (mã 125);
  - dựng lại tham số:
    - gốc host **chỉ đọc**;
    - `/tmp`, `/var/tmp`, `/dev/shm`, HOME, `data/` là tmpfs;
    - mã app chỉ đọc **luôn luôn**, kể cả khi repo nằm trong app: workspace trong app hoặc chứa app thì bị từ chối;
    - chỉ thư mục làm việc, thư mục git chung của nó và TMPDIR riêng ghi được;
    - tách pid/ipc/uts, phiên mới;
    - `--unshare-net` khi mạng là `none` (mặc định của strict);
  - môi trường con theo **danh sách cho phép**: PATH, HOME, USER, LOGNAME, SHELL, LANG, LANGUAGE, TERM, TZ, TMPDIR, LC_\*, GIT_\* trừ tên giống bí mật, cộng tên bạn thêm.
- **Tự kiểm lúc khởi động** (chỉ ở strict khi bwrap chạy). Đi qua đúng đường engine dùng (`sandbox.wrap` → shim → bwrap), đo trên host từng mục:
  - workspace ghi được;
  - tệp canh gác ở HOME, thư mục cha của app và trong app **không đổi**;
  - tên biến môi trường đều nằm trong danh sách cho phép;
  - mạng đúng chính sách (kết nối thử tới cổng TCP cục bộ).
- Repo `untrusted` chỉ chạy khi `profile=strict` + bwrap chạy + **tự kiểm đạt hết**. API, giao diện và màn hình khởi động báo `verified` riêng với `engineActive`; không bao giờ báo "đã cách ly" chỉ vì bwrap chạy được.

**Test (khớp tiêu chí 1–9):**
- (1) `strict + thiếu bwrap` (e2e): từ chối, không tiến trình nào chạy.
- (2) `strict + bwrap cấu hình sai` (e2e, bwrap giả bỏ qua cách ly): tự kiểm phát hiện tệp host bị ghi, repo không tin cậy bị từ chối.
- (3) Môi trường: biến giả bí mật (AWS, GH_TOKEN, ANTHROPIC_API_KEY, MY_HOST_SECRET, DATABASE_URL) không tới lệnh test; kiểm cả ở test unit.
- (4)(5)(6) `v5.2 P0 sandbox thật`: **SKIP**, cần bubblewrap thật.
- (7) Tin cậy và không tin cậy tách biệt (e2e, cùng test với (2)).
- (8) Không báo cách ly giả (unit, e2e).
- (9) SHA engine.

**Còn lại:**
1. **Chưa kiểm cách ly thật.** Ghi ra ngoài workspace, ghi vào mã app và mạng mới được kiểm qua cách dựng tham số và qua tự kiểm với bwrap giả; chưa kiểm trên bubblewrap thật. Cần môi trường có bubblewrap (không phải VPS production) để chạy `test/v52-e2e.test.js`.
2. **Giới hạn: agent CLI và mạng.** Agent CLI cần mạng để gọi model. Với `network=none`, agent không làm được việc; với `host`, mã do agent chạy có mạng. Không phân biệt được "agent gọi model" với "lệnh agent chạy" mà không sửa engine. Bạn chọn chính sách; trạng thái báo đúng chính sách đã chọn.
3. **Giới hạn: workspace của worktree.** Thư mục git chung của repo ghi được (engine commit trong worktree). Mã trong sandbox sửa được `.git` của repo gốc, kể cả hook. Hook vẫn chạy trong sandbox của engine.

## 2. P0 Dừng tất cả: rào chắn có xác nhận; một phần BLOCKED BY PROTECTED ENGINE INTERFACE
**Nguyên nhân đã xác nhận.** v5.1 trả 200 ngay sau khi gửi tín hiệu.

**Đã làm:** `server.js` (`doStopAll`, `stopping`), `core/worker.js` (`confirmStopped`), `core/proactive.js` (`abort` trả promise).
- Thứ tự dừng: đặt `paused`, tăng thế hệ, ghi đĩa; dừng/huỷ; rồi **chờ** tới khi:
  - mọi run không còn mục trong `orchestrator.stoppers`. Engine chỉ gỡ mục này khi tiến trình đóng hết stdio, tức mọi tiến trình con và cháu giữ pipe đã chết, hoặc 1 giây sau khi thoát kèm SIGKILL cả nhóm;
  - mọi run không còn trong `orchestrator.busy`;
  - check-in đang chạy đã đóng;
  - không còn việc ở trạng thái `working`.
- Quá `OPENDUET_STOP_CONFIRM_SEC` (bạn đặt) thì trả **504 `stop_unconfirmed`**, không trả 200, và vẫn ở trạng thái dừng. Không đặt (chỉ ở development) thì chờ tới khi xác nhận.
- Yêu cầu dừng đồng thời đi chung một lần dừng. Đang dừng: không nhận việc mới (`paused`), không Bật lại (`stopping`).

**Test:**
- Thường và có tiến trình cháu (DESCENDANT): lúc trả 200 mọi pid đã chết.
- Tiến trình bỏ qua SIGTERM (IGNORETERM): 200 chỉ sau khi engine SIGKILL, ≥ 2,5 s; mọi pid đã chết.
- Đồng thời: hai yêu cầu cùng kết quả, chỉ một sự kiện dừng.
- Tranh chấp lúc dừng: chat 409 `paused`, Bật lại 409 `stopping`.
- Quá hạn: 504; sau khi tiến trình chết, dừng lại được 200.
- Điều kiện sau: không còn việc `working`.
- Unit: rào chắn có xác nhận.

**Blocked:** engine không đưa ra pid hay sự kiện thoát của tiến trình con cháu. Tiến trình tự tách nhóm (setsid) **và** đóng stdio thì không theo dõi được. "Đã xác nhận" có nghĩa là xác nhận theo mục dừng của engine; không thể hơn mà không sửa `orchestrator.js`.

## 3. P1 Trạng thái hỏng: ĐÃ SỬA
**Nguyên nhân đã xác nhận.** `loadJson` đổi tên file hỏng rồi chạy với trạng thái rỗng.

**Đã làm:** `core/store.js` (`loadCritical`, `StateCorruptError`), `server.js` (`startRecovery`).
- Bốn file quan trọng: `state.json`, `memory.json`, `config.json`, `api-keys.json`.
  - Thiếu file: coi là cài mới.
  - Có mà hỏng, không đọc được, hoặc sai kiểu: vào **chế độ phục hồi**. Không nạp engine. Mọi API trả 503 `recovery_required`. `/api/status` trả `ready:false` kèm tên kho, đường dẫn file và bước làm tiếp.
  - File gốc giữ nguyên byte. Không có quyết định idempotency nào được đưa ra.
- Journal là nhật ký nối tiếp: dòng hỏng bị bỏ qua từng dòng, có test từ v5. Đây là ngoại lệ có chủ đích, đã ghi rõ.

**Test:** `v5.2 P1 trạng thái hỏng` (e2e, từng file một); unit `loadCritical`.

## 4. P2 Bộ test không tự thoát: ĐÃ XỬ LÝ, nguyên nhân gốc chưa tái hiện được
- **Trên máy này,** v5.1 vẫn tự thoát (Node 22.24.0). Reviewer quan sát treo trên 22.16.0. Hai nghi vấn: socket keep-alive (agent HTTP mặc định của Node ≥ 19), hoặc dọn không chờ (`child.kill` không chờ thoát).
- **Đã sửa ở `testlib/e2e.js`:**
  - mọi yêu cầu dùng `agent:false`;
  - bước dọn chờ server thoát hẳn (SIGTERM, quá hạn thì SIGKILL, chờ `close`) rồi đóng luồng stdio;
  - `after` chờ từng bước dọn.
- **Test:** `v5.2 P2 dọn test` chạy một file test **cố ý lỗi** bằng `node --test` độc lập, rồi kiểm: tiến trình tự thoát mã 1 và server của nó đã thoát. Không có `process.exit`.

## 5. P1 Chống dò PIN trong production: ĐÃ SỬA
**Đã làm:** `server.js`.
- `OPENDUET_ENV`: không đặt thì coi là production. Production thiếu giới hạn thì không khởi động. `development` phải đặt rõ.
- `OPENDUET_TRUSTED_PROXIES`: chỉ tin `X-Forwarded-For` khi kết nối đến từ proxy trong danh sách. Lấy IP không tin cậy ở phía phải nhất, nên khách không giả được.
- Xác thực, CSRF và giới hạn body không đổi; test cũ vẫn pass.

**Test:** `v5.2 P1 production`, `v5.2 P1 chống dò PIN sau proxy`, `v5.1 P1 chống dò PIN`.

## 6. P1 Timeout connector: ĐÃ SỬA (giá trị: bạn chọn)
- Production bắt buộc đặt `OPENDUET_CONNECTOR_TIMEOUT_SEC`.
- Giá trị 0, âm, không phải số, hay vượt trần kỹ thuật của hẹn giờ Node (2147483 s) bị từ chối.
- Huỷ và hết giờ diệt cả nhóm tiến trình. Lỗi tách rõ `gh_timeout` và `gh_aborted`. Kế thừa test từ v5.1.

## 7. P1 Lưu giữ và một tiến trình: ĐÃ SỬA (giá trị: bạn chọn)
- **`OPENDUET_RETENTION_DAYS`** (số ngày hoặc `unbounded`; production bắt buộc đặt):
  - bỏ khoá idempotency **đã xong** cũ hơn mốc; bản đang dở và đang chạy không bao giờ bị bỏ;
  - chuyển sự kiện journal cũ sang `journal.archive.jsonl`, đúng thứ tự, chạy lại không trùng, seq không quay về 0.
- **Journal:** mở file chỉ đọc phần đuôi (≤ 64 KiB); đọc tiếp bằng tìm nhị phân. Test với 100.000 dòng: số byte đọc không tỉ lệ với kích thước file.
- **Một tiến trình:** dùng `data/server.lock`. Tiến trình thứ hai bị từ chối; khoá của tiến trình đã chết được lấy lại.

**Test:** unit journal và lưu giữ; e2e `v5.2 P1 lưu giữ`, `v5.2 P1 một tiến trình`.

## 8. P2 Trình duyệt thật: CÓ TEST, CHƯA CHẠY ĐƯỢC Ở ĐÂY
- `test/v52-browser.test.js`:
  - đăng nhập, mở giao diện, giao việc hỏi đáp, thấy việc xong, mở Cài đặt;
  - lỗi console hoặc lỗi trang làm test fail;
  - đóng trình duyệt và context.
- Thiếu Playwright hoặc Chromium thì SKIP kèm lý do. Đặt `OD_REQUIRE_BROWSER=1` (CI) thì thiếu là FAIL.
- `.github/workflows/ci.yml` có job `browser`: cài Playwright ghim 1.61.1 và Chromium. Chưa chạy, vì không push.

## File đã đổi (không có file engine nào)
- **Mới:** `core/launcher.js`, `core/strict-launcher.js`, `test/v52-unit.test.js`, `test/v52-e2e.test.js`, `test/v52-browser.test.js`, `CHANGES-v5.2.md`.
- **Sửa:**
  - `server.js`: chế độ, cấu hình bắt buộc, khoá một tiến trình, nạp trạng thái quan trọng và chế độ phục hồi, shim trước khi nạp engine, tự kiểm, `trustOk` theo `verified`, rào chắn Dừng tất cả, IP khách, lưu giữ, trạng thái bảo mật;
  - `core/store.js`, `core/journal.js`, `core/worker.js` (`confirmStopped`), `core/proactive.js` (`abort`);
  - `public/app.js` (mục Bảo mật, chế độ phục hồi);
  - `testlib/e2e.js` (dọn có chờ, `agent:false`, development, agent giả IGNORETERM/DESCENDANT);
  - `test/v51-e2e.test.js` (đổi tên trường `security.sandbox.active` thành `engineActive`, thêm `verified`);
  - `.github/workflows/ci.yml`, `README.md`, `package.json` (5.2.0).

## Quyết định của chủ hệ thống (không tự đặt giá trị)
| # | Quyết định | Hiện trạng |
|---|---|---|
| 1 | Điều kiện tự merge | PROPOSED (như v5.1) |
| 2 | Việc theo lịch chỉ làm việc đảo ngược được | Luật cứng, giữ nguyên |
| 3 | Định dạng Idempotency-Key | PROPOSED `[A-Za-z0-9_-]{8,128}` |
| 4 | Số ngày giữ lại | UNKNOWN: `OPENDUET_RETENTION_DAYS`, production bắt buộc đặt |
| 5 | Múi giờ check-in, brief, lịch | UNKNOWN: giờ VPS |
| 6 | Timeout gh | UNKNOWN: `OPENDUET_CONNECTOR_TIMEOUT_SEC`, production bắt buộc đặt |
| 7 | Repo cũ chưa khai trust | PROPOSED: coi là không tin cậy |
| 8 (mới) | Hồ sơ sandbox và chính sách mạng cho repo không tin cậy | Mặc định `engine` (untrusted không chạy); strict mặc định `network=none` |
| 9 (mới) | Thời hạn xác nhận Dừng tất cả | UNKNOWN: `OPENDUET_STOP_CONFIRM_SEC`, production bắt buộc đặt |
| 10 (mới) | Danh sách proxy tin cậy | Theo hạ tầng của bạn: `OPENDUET_TRUSTED_PROXIES` |

## Rủi ro còn lại khi triển khai
1. Chưa kiểm cách ly thật (mục 1). Trên VPS không có bubblewrap: repo `trusted` chạy không cách ly; repo `untrusted` bị từ chối.
2. Agent CLI và mạng ở hồ sơ strict (mục 1, giới hạn 2).
3. Tiến trình tự tách nhóm và đóng stdio thoát được rào chắn dừng (mục 2, blocked).
4. Giao diện chưa chạy trên trình duyệt thật (mục 8).
5. Dừng tất cả lúc đang tạo PR: nếu push đã xong thì nhánh có thể đã lên remote mà chưa có PR (như v5.1).

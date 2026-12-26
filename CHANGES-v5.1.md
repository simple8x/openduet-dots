# CHANGES v5.1.0: sửa theo REVIEW_FINDINGS_v5

**Kết luận: CONDITIONAL PASS.**
- Cả 2 P0 đã sửa, test hồi quy pass.
- Cả 7 P1 đã sửa, test hồi quy pass.
- Lý do vẫn chỉ là "có điều kiện": sandbox chưa được kiểm thật (thiếu bubblewrap, theo chỉ thị không cài), và còn các quyết định cho chủ hệ thống (mục cuối).

Không commit, push, PR, merge hay deploy. v4.8.1, v4.9 và v5 giữ nguyên. v5.1 nằm ở thư mục riêng, chép từ v5.

## Engine được bảo vệ: không đổi một byte
| File | SHA-256 trước (v5) = sau (v5.1) |
|---|---|
| orchestrator.js | `1a4e4decd50124dddca78e9d0590d5cf60a3960b3b75a29a8fefcaa1cf6c1636` |
| api-agent.js | `cd8e51a266c7b6a688a521df917bb346b36782c390b5b017a65aff59ae1e2038` |
| redact.js | `e498780ca3f4a7b740b076d2ec2e793f0b18483b96433e49b391b813bb414b33` |
| sandbox.js | `841a2999aef30d82a15cb57dbb712d0652b6e5e4794e3c73c199736a080c3b73` |
| batch.js | `ba0145c49b7bae8c0e8792bd5770eaf0f1d9ac5315e9177c2d456fd237c8c426` |

Bằng chứng: `engine-before.sha256` và `engine-after.sha256` khớp nhau. Lệnh `diff` không in gì.

## Kết quả test
| Node | Tests | Pass | Fail | Skip |
|---|---:|---:|---:|---:|
| 18.20.8 | 102 | 99 | 0 | 3 |
| 20.20.2 | 102 | 99 | 0 | 3 |
| 22.24.0 | 102 | 99 | 0 | 3 |

- Test mới: 13 unit (`test/v51-unit.test.js`) và 8 e2e (`test/v51-e2e.test.js`). Hai file này chạy lặp 5 lần trên Node 22: cả 5 lần 21/21 pass.
- **3 skip (không phải pass):**
  - `v5 e2e sandbox`: cần bubblewrap.
  - Hai test Playwright: v5 bỏ trình duyệt.
- Test `v5.1 P1 sandbox` tự skip ở máy *có* bubblewrap, vì ở đó không giả lập được tình huống "thiếu sandbox". Máy này không có bubblewrap nên test đã chạy.
- Kiểm cú pháp (`node --check`) toàn bộ file JS: không lỗi.

## Từng phát hiện

### P0-A: Dừng tất cả trong lúc check-in, brief hoặc lịch đang chờ: ĐÃ SỬA
**File:** `core/proactive.js`, `server.js`
- Server có `stopGen` (thế hệ dừng, lưu đĩa). Dừng tất cả làm theo thứ tự: đặt `paused`, tăng `stopGen`, ghi đĩa, rồi mới huỷ.
- Check-in mang theo thế hệ lúc bắt đầu. Ba chỗ kiểm lại "đang dừng hay đã đổi thế hệ" ngay trước khi làm, kể cả sau mỗi `await`:
  - mỗi gợi ý (`Proactive.checkIn`, rồi `propose()` ở server);
  - brief (`postBrief(gen)`);
  - mỗi lần chạy lịch (`tick`, rồi `startScheduled(job, gen)` ở server, rồi `worker.start` từ chối khi đang dừng).
- `tick` không còn chờ check-in xong, nên connector treo không làm chậm brief hay lịch.

**Test:**
- `v5.1 P0-A: Dừng tất cả trong lúc connector đang chờ: không gợi ý, không brief, không chạy lịch sau đó`
- `v5.1 P0-A: lịch bắt đầu việc khi đang dừng: worker từ chối, engine không được gọi`
- `v5.1 P0 Dừng tất cả: … giữ qua khởi động lại …` (e2e)

### P0-B: Tự merge chạy đua với Dừng tất cả: ĐÃ SỬA
**File:** `core/worker.js`, `server.js`
- Tự merge ghi `autoPending` và mang thế hệ lúc lên lịch.
- `worker.stopAll()` làm ba việc:
  - huỷ tự merge đang chờ `idle()` và chuyển việc thành câu hỏi;
  - dừng run đang chạy;
  - diệt tiến trình của PR đang chạy (push/gh) qua bộ dừng của engine.
- `effect()` kiểm "đang dừng / khác thế hệ" hai lần: lúc vào, và ngay trước `mergeRun`/`cleanupWorktree`/`openPr`. Giữa lần kiểm cuối và lệnh merge/huỷ không có `await` xen giữa.
- Trả lời câu hỏi khi đang dừng: 409 `paused`.
- Khởi động lại: tự merge đang chờ không chạy lại mà thành câu hỏi. Trạng thái dừng giữ qua khởi động lại.

**Test:**
- `v5.1 P0-B: Dừng tất cả khi tự merge đang chờ idle()…` (idle được giữ bằng Promise điều khiển được)
- `… hiệu ứng mang thế hệ cũ (callback trễ) bị từ chối kể cả sau khi Bật lại…`
- `… việc đang chờ merge (await_merge) khi Dừng tất cả…`
- `… PR đang chạy (push/gh) khi Dừng tất cả: tiến trình của nó bị dừng`
- `v5.1 P0 Dừng tất cả: việc đang chờ merge không merge được khi dừng; giữ qua khởi động lại; Bật lại thì làm tiếp` (e2e)

### P0: Idempotency cho mọi lệnh ghi: ĐÃ SỬA
**File:** `core/journal.js` (`IdemStore`), `server.js`, `public/app.js`
- Mọi POST/PUT/PATCH/DELETE dưới `/api/` phải có khoá; thiếu khoá trả 400 `idempotency_required` và không làm gì.
  - Danh mục lệnh ghi ở `WRITE_ROUTES`, xem được qua `GET /api/routes`.
  - Ngoại lệ có chủ đích: `/api/login` và `/api/logout` (xác thực, không đổi trạng thái nghiệp vụ).
- Khoá được giữ chỗ đồng bộ, trước mọi `await`, và ghi đĩa trước khi lệnh chạy.
  - Cùng khoá, cùng lệnh, đang chạy: chờ và nhận đúng kết quả lần đầu.
  - Cùng khoá, khác nội dung: 409 `idempotency_conflict`, kể cả khi lần đầu chưa xong.
- Sau khởi động lại:
  - khoá đã xong: phát lại kết quả;
  - khoá đang dở khi server dừng: 409 `idempotency_unknown`, không chạy lại vì không biết lệnh đã làm tới đâu.
- Nội dung lệnh được băm bằng HMAC (nội dung có thể chứa API key).
- Giao diện: một hành động (cùng phương thức, URL, nội dung) giữ cùng khoá cho tới khi server trả lời. Bấm đúp hay gửi lại sau lỗi mạng dùng lại khoá đó; hành động mới lấy khoá mới.

**Test:**
- `v5.1 P0 idempotency: mọi lệnh ghi thiếu khoá bị từ chối và không đổi gì; danh mục lệnh ghi được phủ đủ`
- `… đồng thời cùng khoá chạy một lần; khác nội dung xung đột; sau khởi động lại vẫn phát lại`
- Hai test unit `IdemStore` (đồng thời, xung đột khi đang chạy, khoá dở dang sau khởi động lại)

### P1: Kiểm lại mục tiêu thật trước hiệu ứng: ĐÃ SỬA
**File:** `core/git.js` (mới), `core/gate.js`, `core/worker.js`, `core/coordinator.js`
- Lúc tạo việc, ghi lại: đường dẫn thật (realpath), danh tính repo (thư mục git chung + inode), nhánh gốc.
- Ngay trước merge, PR hay huỷ nhánh, worker đo lại repo thật và Gate so từng mục: đường dẫn, danh tính, nhánh hiện tại (khi merge), nhánh đích của run. Đo không được thì coi là không khớp.
- Câu hỏi merge mang đầu nhánh đích lúc review. Nhánh đích có commit mới thì trả `stale_base` và hỏi lại với "Test và review lại". Không tự đổi sang nhánh khác.

**Test:**
- `v5.1 P1: đo mục tiêu thật…` (unit)
- `v5.1 P1 mục tiêu thật: đổi nhánh, đổi đường dẫn, đổi repo ở cùng đường dẫn -> từ chối; nhánh đích có commit mới -> test lại rồi mới merge` (e2e)

### P1: Lưu gợi ý trọn vẹn: ĐÃ SỬA
**File:** `core/coordinator.js`, `server.js`
- `createTask` nhận thêm `extra` (`proposalSig`) và cập nhật đầu tiên. Việc được dựng trọn rồi mới lưu và phát đi một lần.

**Test:** `v5.1 P1 gợi ý: siêu dữ liệu còn nguyên sau khởi động lại; đã bỏ thì không gợi lại khi tín hiệu chưa đổi; đổi nội dung thì gợi lại`

### P1: Thiếu sandbox là ranh giới bảo mật rõ ràng: ĐÃ SỬA
**File:** `server.js`, `core/worker.js`, `core/proactive.js`, `public/app.js`, README
- Repo phải khai báo `trust: trusted | untrusted`, không có mặc định. Repo cũ chưa khai báo được coi là không tin cậy.
- Repo không tin cậy khi thiếu sandbox:
  - không bắt đầu, không chạy tiếp, không merge;
  - không chạy git của connector trong repo đó (journal ghi `sandbox_required`);
  - không tiến trình nào được tạo, nên không có gì nhận biến môi trường.
- `OPENDUET_SANDBOX=required` vẫn làm server không khởi động.
- Lúc khởi động, màn hình và mục Bảo mật trong giao diện ghi rõ trạng thái sandbox, kèm danh sách repo bị chặn. README có mục "Bảo mật khi triển khai".

**Test:** `v5.1 P1 sandbox: repo phải khai báo tin cậy; repo không tin cậy không chạy khi thiếu sandbox; chế độ bắt buộc thì không khởi động`, và test unit tương ứng. Test cách ly thật (bubblewrap) vẫn **skip**.

### P1: Vân tay tín hiệu theo nội dung: ĐÃ SỬA
**File:** `core/connectors.js`
- File bẩn: sha256 của `status -z` + diff so với HEAD (băm dạng luồng, tắt diff ngoài/textconv) + hash các file chưa theo dõi (`hash-object --no-filters`, không `-w`).
- Commit chưa push: vân tay là commit đầu nhánh.
- PR: `headRefOid` + tên các check lỗi.
- Chỉ lưu sha256; journal không có nội dung. Lệnh git của connector chạy với `core.fsmonitor=false`.

**Test:** `v5.1 P1: vân tay tín hiệu git theo nội dung…` (kèm kiểm check-in không ghi gì vào repo)

### P1: Lệnh gh có giới hạn: ĐÃ SỬA
**File:** `core/connectors.js`, `core/proactive.js`, `server.js`
- Mỗi lệnh chạy trong nhóm tiến trình riêng. Hết giờ hoặc bị huỷ thì diệt cả nhóm, trả lỗi có cấu trúc (`gh_timeout`, `gh_aborted`) và không lưu output.
- Timeout: `OPENDUET_CONNECTOR_TIMEOUT_SEC` do bạn đặt (UNKNOWN, không có mặc định).
  - Không đặt: check-in treo bị chặn trên bởi mốc check-in kế tiếp (lần cũ bị huỷ) và bởi Dừng tất cả.
  - Mỗi repo x connector chạy độc lập, nên một lệnh treo không chặn repo khác.
  - Không thử lại; lỗi không tự tạo việc.

**Test:**
- `v5.1 P1: gh treo có giới hạn…` (unit; kiểm cả tiến trình cháu đã chết)
- `v5.1 P1: một connector treo không chặn connector/repo khác; mốc check-in mới huỷ lần cũ`
- `v5.1 P1 gh treo: …` (e2e, có và không có timeout)

### P1: Chống dò PIN hiển thị rõ: ĐÃ SỬA
**File:** `server.js`
- Kiểm cấu hình lúc khởi động. Không khởi động (thoát với mã 1, báo `[LOI]`) khi:
  - giá trị không phải số nguyên dương;
  - chỉ đặt một trong hai biến;
  - `OPENDUET_CONNECTOR_TIMEOUT_SEC` sai.
- Màn hình khởi động và giao diện ghi BẬT/TẮT.
- Trong lúc bị khoá, PIN đúng và Bearer cũng bị từ chối.
- PIN và session secret không còn in ra log (v5 in PIN lúc khởi động).

**Test:** `v5.1 P1 chống dò PIN: tắt thì báo rõ; bật thì khoá cả PIN đúng; giá trị sai không khởi động; không in PIN ra log`

## Thay đổi hành vi so với v5 (test cũ được sửa theo)
1. Câu hỏi "nhánh đã đổi" có thêm "Test và review lại". Vẫn không có Merge/PR. Sửa: `v5-core` (đề xuất) và `v5-e2e` (giao việc).
2. Chọn lựa chọn bị luật chặn: trả 409 `rule_block` thay vì 400 `bad_choice`, để đúng lý do. Sửa: `v5-e2e` (luật).
3. Test e2e dùng chung `testlib/e2e.js`:
   - tự gửi khoá idempotency;
   - repo khai báo `trusted`;
   - agent giả ghi nhật ký lần chạy;
   - `gh` giả có `headRefOid`.

## File đã đổi
- **Lõi mới hoặc sửa:**
  - `core/git.js` (mới): đo repo thật.
  - `core/worker.js`: mục tiêu thật, ranh giới dừng, `stopAll`, `stale_base`, trust.
  - `core/gate.js`: so khoá có mặt; null là không khớp.
  - `core/tasks.js`: câu hỏi "nhánh đích đổi"; ẩn `targetHead`.
  - `core/journal.js`: `IdemStore`.
  - `core/proactive.js`: thế hệ dừng, chạy độc lập, mốc mới huỷ lần cũ.
  - `core/connectors.js`: nhóm tiến trình, timeout, vân tay nội dung.
  - `core/coordinator.js`: ghi danh tính và đường dẫn thật, tạo việc trọn vẹn.
- **Server và giao diện:**
  - `server.js`: idempotency bắt buộc, `stopGen`, trust, kiểm cấu hình, không in PIN.
  - `public/app.js`: khoá theo hành động, chọn trust, mục Bảo mật.
- **Test:** `test/v51-unit.test.js` (mới), `test/v51-e2e.test.js` (mới), `testlib/e2e.js` (mới); `test/v5-e2e.test.js` và `test/v5-core.test.js` sửa theo mục trên.
- **Tài liệu:** `README.md`, `package.json` (5.1.0), file này.

## Rủi ro còn lại khi triển khai
1. **Chưa kiểm sandbox thật.** Repo `trusted` trên VPS không có bubblewrap chạy không cách ly: code agent đọc được `data/` (API key, cấu hình PIN).
2. **PR đang chạy khi Dừng tất cả:** tiến trình bị diệt, nhưng nếu push đã xong trước đó thì nhánh có thể đã lên remote mà chưa có PR. Engine không có điểm huỷ giữa push và gh, và không được sửa engine.
3. **Merge đã bắt đầu** (lệnh git đồng bộ) không ngắt được giữa chừng. Ranh giới là lần kiểm ngay trước lệnh.
4. **Khoá idempotency đang dở khi server sập** trả `idempotency_unknown`; bạn kiểm trạng thái rồi gửi lệnh mới với khoá mới. Bảng khoá giữ vô hạn (UNKNOWN).
5. **Chống dò PIN khoá theo IP kết nối:** sau reverse proxy mọi người dùng chung một IP, nên một người sai PIN có thể khoá tất cả.
6. **`/api/checkin` gọi tay** khi gh treo và không đặt timeout: yêu cầu chờ tới khi Dừng tất cả (repo khác vẫn ra gợi ý trong lúc đó).
7. **Giao diện chưa thử trên trình duyệt thật**; mới kiểm cú pháp và test qua API.
8. **Idempotency chỉ đúng với một tiến trình server.** Chạy nhiều tiến trình chung `data/` là không hỗ trợ.

## Quyết định của chủ hệ thống (giữ nguyên, không biến thành mặc định)
| # | Quyết định | Hiện trạng |
|---|---|---|
| 1 | Điều kiện tự merge | PROPOSED: test thật xanh + review xong + không mô phỏng + có vân tay; v5.1 thêm "đầu nhánh đích không đổi" (bằng chứng, không nới) |
| 2 | Việc theo lịch chỉ làm việc đảo ngược được | Luật cứng, giữ nguyên |
| 3 | Định dạng Idempotency-Key | PROPOSED `[A-Za-z0-9_-]{8,128}`; nay bắt buộc trên mọi lệnh ghi |
| 4 | Giữ journal, chat, bảng idempotency bao lâu | UNKNOWN, hiện giữ vô hạn |
| 5 | Múi giờ check-in, brief, lịch | UNKNOWN, hiện theo giờ VPS |
| 6 | Timeout gh | UNKNOWN: biến `OPENDUET_CONNECTOR_TIMEOUT_SEC`, không có mặc định |
| 7 (mới) | Repo cũ chưa khai báo trust | PROPOSED: coi là không tin cậy (an toàn trước) |

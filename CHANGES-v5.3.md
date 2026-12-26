# CHANGES v5.3.0: sửa theo REVIEW_FINDINGS_v5.2, trên chính v5.2

**Kết luận: HOLD.** Mọi P0/P1 trong REVIEW_FINDINGS_v5.2 đã sửa ở lớp sản phẩm và có test chạy thật (bubblewrap thật, Chromium thật, test P0 không SKIP). HOLD vì ba điểm cần chủ hệ thống quyết:
1. **CI chưa chạy.** Không push theo chỉ thị, nên job CI (gồm trình duyệt) là NOT RUN. Mục 5 của review yêu cầu "browser test thật chạy pass trên CI". Ở máy kiểm thử đã PASS bằng Chromium thật.
2. **Lỗi engine mới phát hiện, không sửa được ở lớp sản phẩm (BLOCKED BY PROTECTED ENGINE INTERFACE):**
   - `getWorkDiff` (orchestrator.js) có thể bỏ sót thay đổi cùng độ dài, ghi ngay sau khi tạo worktree. Hệ quả: việc báo "không thay đổi file nào" rồi xoá worktree. Tái hiện bằng git thuần: 1–2/40 lần.
   - `sandbox.js` khi server chạy root: code trong bwrap của engine giữ toàn bộ capability.
3. **Giá trị vận hành do bạn chọn:** workspace root, đường dẫn chỉ-đọc, bind ghi, chạy server không phải root và trong cgroup riêng, các giá trị thời gian/lưu giữ (như v5.2).

Không commit, push, PR, merge hay deploy. v5.3 nằm ở thư mục riêng, chép từ v5.2; v5.2 giữ nguyên.

## Năm file engine: không đổi một byte
SHA-256 tính trực tiếp từ cây nguồn, trước (v5.2) bằng sau (v5.3), và bằng v5.1. `diff engine-before.sha256 engine-after.sha256` không in gì. Diff `v5.2-to-v5.3.diff` không có file nào trong 5 file này.
```
1a4e4decd50124dddca78e9d0590d5cf60a3960b3b75a29a8fefcaa1cf6c1636  orchestrator.js
cd8e51a266c7b6a688a521df917bb346b36782c390b5b017a65aff59ae1e2038  api-agent.js
e498780ca3f4a7b740b076d2ec2e793f0b18483b96433e49b391b813bb414b33  redact.js
841a2999aef30d82a15cb57dbb712d0652b6e5e4794e3c73c199736a080c3b73  sandbox.js
ba0145c49b7bae8c0e8792bd5770eaf0f1d9ac5315e9177c2d456fd237c8c426  batch.js
```

## Môi trường nghiệm thu (máy cloud riêng của Claude, không phải VPS)
Theo ghi chú của coordinator, bubblewrap và Chromium chỉ cài ở đây, không cài lên VPS.
- Hệ điều hành: Ubuntu 24.04.5, kernel 6.18.44.
- bubblewrap 0.9.0 (apt). User namespace bật (`max_user_namespaces` = 64266). bwrap chạy được bằng root và bằng user thường (odtest, uid 30033).
- Chromium 158.0.8127.0 từ npm `@sparticuz/chromium` 158.0.1. Lý do: tải Chromium của Playwright bị môi trường chặn (`PLAYWRIGHT_DOWNLOAD_HOST` trỏ cổng đóng), còn gói apt `chromium-browser` là snap, không chạy trong container. Playwright 1.63.0.
- git 2.43.0. Node 18.20.8, 20.20.2, 22.24.0.
- cgroup v2 hybrid tại `/sys/fs/cgroup/unified`; chỉ root tạo được cgroup con.

## Kết quả test
Lệnh: `node --test --test-concurrency=1` (= `npm test`), mỗi bản Node một lệnh, `OD_REQUIRE_BWRAP=1`. Thêm `OD_REQUIRE_BROWSER=1` cho Node 20/22.

| Node | Mã thoát | Thời gian | Tests | Pass | Fail | Skip |
|---|---:|---:|---:|---:|---:|---:|
| 18.20.8 | 0 | 143 s | 146 | 143 | 0 | 3 |
| 20.20.2 | 0 | 150 s | 146 | 144 | 0 | 2 |
| 22.24.0 | 0 | 145 s | 146 | 144 | 0 | 2 |

- **SKIP:**
  - Hai test cũ v4.5/v4.6 về Playwright cho trình duyệt preview, phần đã bỏ từ v5 (theo thiết kế, không phải P0).
  - Node 18 thêm test trình duyệt: Playwright 1.63 cần Node ≥ 20. CI dùng Node 20.
  - Không test P0 nào SKIP. Test "thiếu sandbox" của v5.1 trước đây SKIP khi máy có bwrap, nay chạy được bằng một `bwrap` hỏng đặt trước trong PATH.
- **E2E lặp 3 lần** (v5, v5.1, v5.2, v5.3; Node 22; bwrap thật): mỗi lần 37/37 pass, mã 0, khoảng 110 s, không sót tiến trình.
- **Chạy bằng user thường** (không phải root), các file sandbox v5.2/v5.3 (unit + e2e): 43/43 pass. Phần cgroup NOT RUN vì user thường không tạo được cgroup.
- **Cũ → mới:** 146 = 123 (v5.2) + 15 (`test/v53-unit.test.js`) + 8 (`test/v53-e2e.test.js`).

## Bảng findings

| Finding (REVIEW_FINDINGS_v5.2) | Trạng thái | Bằng chứng |
|---|---|---|
| P0 3.1 workspace tuỳ ý | **CLOSED** | nghiệm thu 1, 2 (unit) |
| P0 3.2 git common dir | **CLOSED** | nghiệm thu 3 (unit) |
| P0 3.3 đọc file host, Unix socket | **CLOSED** | nghiệm thu 4, 5, 6 (e2e, bwrap thật, root và user thường) |
| P0 3.4 homeBinds | **CLOSED** | unit 3.4 |
| P0 3.5 env extra vượt denylist | **CLOSED** | nghiệm thu 7 (unit + khởi động) |
| P0 3.6 probe báo đạt nhờ mảng rỗng | **CLOSED** | nghiệm thu 8 (unit), nghiệm thu 9 (e2e) |
| P0 3.7 chưa có bwrap thật | **CLOSED** | nghiệm thu 9 (bwrap 0.9.0 thật, không skip) |
| P0 3.8 mạng của agent và code | **CLOSED với giới hạn** | nghiệm thu 10: agent API gọi được model, code repo không có mạng. Agent CLI + repo không tin cậy: từ chối (BLOCKED BY PROTECTED ENGINE INTERFACE) |
| P0 Dừng tất cả (setsid + đóng stdio) | **CLOSED** (strict, cgroup riêng); **giới hạn đã nêu** (hồ sơ engine không cgroup) | nghiệm thu 12–15 |
| P1 schema recovery | **CLOSED** | nghiệm thu 16–21 |
| P1 journal archive | **CLOSED** | nghiệm thu 22–25 |
| P2 trình duyệt thật | **PASS ở máy kiểm thử; CI NOT RUN** | v5.2 browser test, Chromium 158 |
| P2 dọn E2E | **CLOSED** | E2E lặp 3 lần, chạy lặp có mục tiêu 40 lần |
| MỚI: getWorkDiff bỏ sót thay đổi (engine) | **OPEN, BLOCKED BY PROTECTED ENGINE INTERFACE** | `racy-git-repro.sh` |
| MỚI: engine + root giữ capability | **OPEN (engine); đã giảm nhẹ** | cảnh báo khi khởi động; strict dùng `--cap-drop ALL` |
| MỚI: lỗi 401 trên console trước đăng nhập | **CLOSED** | phát hiện nhờ trình duyệt thật |

## 1. P0 Sandbox
**Đã làm:** viết lại `core/strict-launcher.js` (shim `bwrap` của hồ sơ strict); sửa `core/launcher.js`, `server.js`, `core/worker.js`.

**3.1 Workspace root.**
- `OPENDUET_STRICT_WORKSPACE_ROOTS` bắt buộc ở strict; thiếu thì không khởi động.
- Mọi đường dẫn đều qua realpath.
- Root bị từ chối nếu:
  - là `/`, hoặc là chính `/tmp`, `/home`, `/opt`, `/srv`, `/var`, `/mnt`, `/media`;
  - nằm trong hay chứa `/etc`, `/usr`, `/bin`, `/sbin`, `/lib*`, `/boot`, `/dev`, `/proc`, `/sys`, `/run`, `/var/lib`, `/var/log`, …, `/root`;
  - chứa app, data hay HOME; nằm trong app hay data;
  - trùng TMPDIR riêng;
  - trông như kho chứng thực.
- Thư mục làm việc phải nằm trong một root sau realpath. Symlink ra ngoài root bị từ chối.
- Kiểm cả ở server (thư mục repo, `trustWhy`) lẫn ở shim (mỗi lệnh). Shim đọc lại và chuẩn hoá chính sách mỗi lần chạy, không tin file policy.

**3.2 Git metadata.**
- Đường dẫn trong `.git` và `commondir` là dữ liệu không tin cậy.
- `gitdir` và thư mục git chung phải nằm trong workspace root, qua cùng kiểm tra như workspace; `gitdir` phải nằm trong thư mục git chung.
- Sai thì từ chối (exit 126) trước khi dựng tham số mount.

**3.3 Hệ thống file theo danh sách cho phép.**
- Không còn `--ro-bind / /`.
- Chỉ đọc:
  - `/usr`, `/bin`, `/sbin`, `/lib*` (symlink thì dựng lại symlink);
  - 15 file/thư mục cụ thể trong `/etc` (passwd, group, hosts, resolv.conf, ssl, alternatives, …);
  - thư mục cài Node;
  - `OPENDUET_STRICT_RO_PATHS`: không nhận socket, FIFO hay thiết bị; không nhận đường dẫn chứa `/run`, `/proc`, `/sys`, `/dev`, `/tmp`, app, data, HOME.
- **Không mount** app, data, `/run`, `/var`, `/srv`, `/root`, `/home`. Socket quản trị như docker.sock không hiện ra.
- `/tmp`, `/var/tmp`, `/dev/shm`, HOME là tmpfs.
- Ghi được: TMPDIR riêng, thư mục làm việc, thư mục git chung, và các bind ghi bạn khai.
- `--unshare-user --disable-userns --cap-drop ALL`; server chạy root thì trong sandbox là uid 65534. Kèm `--unshare-pid/ipc/uts`, `--new-session`, và `--unshare-net` khi mạng là none (chặn cả TCP lẫn Unix socket trừu tượng).
- **Kiểm toán mount** (`auditMounts`) trước khi chạy. Mỗi bind ghi phải:
  - có nguồn = đích = đường dẫn thật;
  - không chồng vùng hệ thống; không che HOME, đường dẫn chỉ-đọc hay `/usr`…;
  - không mount gì lên `/`, không làm lộ app hay data.
  Thiếu `--cap-drop`, `--unshare-user`, `--unshare-net` (khi mạng none), … thì cũng từ chối.

**3.4 Bind ghi.**
- `OPENDUET_STRICT_WRITABLE_BINDS="đường_dẫn=mục đích,…"`: bắt buộc kèm mục đích.
- Từ chối:
  - `/`, vùng hệ thống, thư mục cha của app/HOME/data;
  - kho chứng thực: `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `.config/gh`, `.config/gcloud`, keyrings, `.claude`, `.codex`, `.gemini`, …;
  - tên chứa secret/credential/token/keyring;
  - bind chồng workspace root.
- Màn hình khởi động và `/api/state` (security.sandbox) hiện từng bind kèm mục đích. Biến cũ `OPENDUET_STRICT_HOME_BINDS` bị từ chối, kèm hướng dẫn đổi tên.

**3.5 Môi trường.**
- `envAllowed`: danh sách chặn (TOKEN|SECRET|PASS|KEY|CRED|AUTH|COOKIE|SESSION|PRIVATE|CERT) xét **trước**.
- `OPENDUET_STRICT_ENV_ALLOW` chứa tên giống bí mật thì không khởi động.

**3.6 Tự kiểm.**
- Mỗi mục là `passed`, `failed` hoặc `not_tested`. `verified` chỉ khi mọi mục `passed`.
- Các mục:
  - workspaceWritable;
  - write/read cho Host (thư mục cha của app), Home, App, Data: tệp canh gác **phải** tạo được, không thì `not_tested`;
  - unixSocket (socket probe mở trên host);
  - abstractSocket, tcp (theo chính sách mạng);
  - envClean.
- Toàn vẹn đo trên host (file không đổi). Ghi "thành công" vào tmpfs che đường dẫn không chạm host.
- Thư mục thử nằm trong workspace root đầu tiên, nên tự kiểm đi qua đúng chính sách thật.

**3.7 bwrap thật.** `test/v53-e2e.test.js` chạy với bubblewrap 0.9.0, ghi lại kernel, phiên bản bwrap, userns và uid. Thiếu bwrap thì SKIP có lý do; `OD_REQUIRE_BWRAP=1` (CI) thì FAIL.

**3.8 Mạng: tách tiến trình.** Repo `untrusted` chỉ chạy khi đủ cả 5 điều kiện:
- strict;
- `OPENDUET_STRICT_NETWORK=none`;
- tự kiểm đạt;
- **mọi vai dùng agent API**;
- repo nằm trong root.

Agent API (engine `api-agent.js`) gọi model từ tiến trình server; code của repo (lệnh test, git hook, git) chạy trong sandbox không mạng. Tách tiến trình này có sẵn trong engine, nên không cần sửa engine.

Agent CLI chạy **chung** sandbox với code nó sinh ra (engine bọc cả lệnh agent), nên không tách được mạng của agent khỏi code mà không sửa engine: BLOCKED BY PROTECTED ENGINE INTERFACE. Vì vậy repo không tin cậy dùng agent CLI bị từ chối, kèm lý do rõ.

**Test:**
- Unit `v53-unit` nghiệm thu 1, 2, 3, 4, 3.4, 7, 8; `v52-unit` (cập nhật).
- E2E `v53-e2e` nghiệm thu 9, nghiệm thu 4–6 (đọc file `/srv`, `/etc`, HOME, app, `data/config.json`, `policy.json`; ghi `/usr`, app, ngoài; Unix socket kiểu docker.sock trong `/run`, socket trong HOME, socket trừu tượng, TCP; `/run` trống; `/var` chỉ có tmp; `/opt` chỉ có thư mục Node; CapEff = 0; uid 65534), nghiệm thu 10 (model giả cục bộ), 3.8.

**Còn lại:**
1. Thư mục git chung ghi được, nên code trong sandbox sửa được hook của repo. Hook đó chỉ chạy trong sandbox (mọi lệnh git của engine và sản phẩm đều qua shim).
2. Ở strict + mạng none, `git push` và `gh` (tạo PR, connector GitHub) không chạy được: dừng an toàn, không lách.
3. Lệnh đọc/ghi file của agent API chạy trong tiến trình server, dựa vào kiểm tra đường dẫn và symlink của engine (v4.8.1 O5, test cũ vẫn pass). v5.3 không đổi phần này.

## 2. P0 Dừng tất cả
**Đã làm:** `core/proctrack.js` (mới), `server.js` (`doStopAll`), `core/strict-launcher.js` (ghi sổ pid namespace).

**Cách kiểm độc lập với sổ sách engine:** sau khi `orchestrator.stoppers/busy` trống, quét `/proc` tìm tiến trình thuộc lần chạy này theo một trong ba cách:
1. Cùng **cgroup v2 riêng** của server. Lúc khởi động cgroup chỉ có chính server; khuyên dùng systemd service hoặc scope riêng. Cách này bắt cả tiến trình đã setsid, đóng stdio và xoá môi trường.
2. Trong **pid namespace** của sandbox strict. Shim ghi sổ `data/launcher/run/<pid>.json` từ `--info-fd`; init chết thì kernel diệt cả namespace.
3. Mang **nhãn** `OD_RUN_TAG` (ngẫu nhiên mỗi lần chạy) trong `/proc/<pid>/environ`.

Còn sót thì SIGKILL, có kiểm thời điểm khởi động để không diệt nhầm pid đã được tái dùng. Chỉ trả 200 khi quét lại sạch. Quá `OPENDUET_STOP_CONFIRM_SEC` thì 504 `stop_unconfirmed` (`why: stray_processes`).

Phản hồi, `/api/state` và chat ghi `guarantee.level` (`cgroup` | `pid_namespace` | `env_tag`) kèm `limits`.

**Test (nghiệm thu 12–15):**
- strict + bwrap thật: tiến trình cháu thường, bỏ qua SIGTERM, setsid + đóng stdio → 200, mức `pid_namespace`, không còn tiến trình nào (tìm theo dòng lệnh trên host).
- engine, không bwrap: setsid + đóng stdio thoát khỏi sổ sách engine, bị nhãn bắt và diệt → 200, `strayKilled ≥ 1`.
- Đang dừng thì chat, check-in, brief trả 409 `paused`.
- cgroup v2 riêng (root): tiến trình **xoá môi trường** + setsid + đóng stdio vẫn bị tìm và diệt → mức `cgroup`.
- Không có cgroup riêng: API ghi mức `env_tag` và giới hạn "tự xoá môi trường".

**Giới hạn đã nêu (không lách):** hồ sơ engine, không có cgroup riêng, tiến trình tự xoá môi trường VÀ tách nhóm thì không theo dõi được. API mô tả đúng giới hạn này, không tuyên bố tuyệt đối. Ở strict hoặc cgroup riêng thì không còn giới hạn này.

## 3. P1 Recovery
**Đã làm:** `core/schema.js` (mới), `core/store.js`, `server.js`.
- Schema từng file:
  - config: `pin` là chuỗi chữ số; `sessionSecret` là chuỗi hex;
  - state: tasks (id, state, kind, origin, objective, steps, updates, createdAt), repos (id, cwd, trust), settings, paused, stopGen, idem, dismissed, usage;
  - memory: goals/rules/facts (id, source, text);
  - api-keys: id, provider, key, baseUrl.
- Sai thì vào phục hồi với `reason: schema` và danh sách lỗi.
- **Không tự sinh config.** `{}` hay thiếu PIN/sessionSecret là phục hồi. Bản cài đã có state/memory/khoá mà thiếu `config.json` cũng phục hồi (`reason: missing`).
- Cài mới (không có file nào) khởi tạo bình thường.
- Trước mọi thao tác, chép file hỏng vào `data/recovery/<file>.<thời điểm>.bak`; file gốc giữ nguyên byte. `writeFileAtomic` nay có fsync.

**Test:** nghiệm thu 16–19 (unit, mọi trường hợp review nêu), 16–21 (e2e: 12 file hỏng kiểu schema, thiếu config, cài mới).

## 4. P1 Journal
**Đã làm:** `core/journal.js` (lưu trữ viết lại), `server.js` (`applyRetention`, trạng thái lưu trữ).
- **Chép nguyên văn** phần đầu liên tục (mọi byte trước sự kiện đầu tiên còn trong hạn) sang `data/journal.archive/seg-NNNNNN.jsonl`, kể cả dòng hỏng, seq trùng, seq lùi. Không dòng nào bị bỏ.
- Bất thường ghi vào `manifest.json`: corrupt, gaps, duplicates, outOfOrder.
- **Theo khối 64 KiB, đồng bộ.** Không xen với append; bộ nhớ giữ có chặn.
- Thứ tự commit:
  1. ghi segment, fsync, **đọc lại kiểm sha256**;
  2. ghi manifest kèm `pending` (số byte + sha256 phần sẽ cắt);
  3. ghi file chính mới, fsync, rename;
  4. xoá `pending`.
- Sau crash:
  - segment mồ côi: đổi tên `.orphan-*` (giữ, không tính);
  - `pending` còn và phần đầu file chính khớp sha256: cắt nốt;
  - không khớp: file chính đã được cắt, chỉ xoá `pending`.
- Lưu trữ hỏng thì **không lưu trữ, không cắt file chính**, trả mã lý do: segment thiếu, sai kích thước, sai sha256, manifest hỏng, hay còn file kiểu v5.2. Kiểm toàn bộ sha256 lúc khởi động. `/api/state` có `journalArchive`.

**Test:**
- nghiệm thu 22: 120.000 sự kiện; bộ nhớ giữ ≤ 2×64 KiB + 4 KiB; byte đọc tuyến tính; segment + file chính = đúng từng byte ban đầu.
- 22b: file khoảng 40 MB, heap V8 giới hạn 24 MB vẫn xong. Đối chứng: bản v5.2 cùng file **hết bộ nhớ** (`control-v52.txt`, mã 134).
- 23: gap, trùng, dòng hỏng, seq lùi.
- 24: crash ở 4 bước, không mất, không trùng.
- 25: 5 chu kỳ, seq liên tục, sha256 khớp.
- Lưu trữ hỏng: 5 trường hợp.

## 5. P2 Trình duyệt thật
- `test/v52-browser.test.js` chạy thật với Chromium 158 (biến `OD_CHROMIUM_PATH`): **PASS** trên Node 20/22.
- Lần chạy thật đầu tiên tìm ra **lỗi giao diện**: mở trang khi chưa đăng nhập thì gọi `/api/state` và console báo lỗi 401. Đã sửa `public/app.js`: hỏi `/api/status` trước, chưa đăng nhập thì hiện form; đang phục hồi thì hiện thông báo.
- CI: job `browser` (Playwright 1.61.1 + Chromium, `OD_REQUIRE_BROWSER=1`), NOT RUN vì không push.

## 6. P2 Dọn E2E, và lỗi engine tìm được khi chạy lặp
- Chạy lặp tìm ra test v5.1 "mục tiêu thật" chập chờn. Cách điều tra:
  - đổi chéo code server và bộ test giữa v5.2 và v5.3: lỗi xuất hiện mỗi khi thời gian thay đổi chút ít;
  - ghi vết agent giả;
  - tái hiện bằng git thuần.
- **Nguyên nhân (engine):**
  - `getWorkDiff` chép index của worktree sang file tạm bằng `fs.copyFileSync`. Việc chép làm mới mtime của index, nên git mất bảo vệ "racy git".
  - Một file bị ghi đè **cùng độ dài** trong cùng nhịp đồng hồ filesystem với lúc tạo worktree trông như chưa đổi. Engine báo "không thay đổi file nào" rồi xoá worktree, tức **mất thay đổi của agent**.
  - Tái hiện: `racy-git-repro.sh`, 1–2/40 lần.
  - Sửa cần đổi `orchestrator.js`: giữ mtime khi chép, hoặc `update-index --really-refresh`: BLOCKED BY PROTECTED ENGINE INTERFACE.
  - Với agent thật (thường ghi sau nhiều giây) xác suất rất thấp, nhưng có thể xảy ra.
- **Sửa ở bộ test** (không sửa engine): agent giả ghi nội dung lần 2 khác độ dài, kèm chú thích lỗi engine. Kết quả 0/40 lần lặp có mục tiêu; E2E lặp 3 lần đều sạch.
- Agent giả chỉ dùng mốc 700 ms khi chưa nhận byte stdin nào. `s.wait` báo trạng thái hiện tại khi hết giờ.
- Test tìm tiến trình theo dòng lệnh trên host (`procsMatching`): pid ghi từ trong bwrap là pid của namespace.

## Test đã sửa (đều chặt hơn hoặc đúng môi trường hơn; không xoá test nào)
| Test | Sửa | Lý do |
|---|---|---|
| v5.1 gh treo (unit, e2e) | tìm tiến trình theo dòng lệnh thay vì pid ghi ra | có bwrap của engine thì pid ghi ra là pid trong namespace (v5.2 lỗi 2 test này khi có bwrap thật) |
| v5.1 thiếu sandbox | dùng `bwrap` hỏng trước PATH thay vì SKIP | nay chạy được cả trên máy có bwrap |
| v5.2 Dừng tất cả (2 test) | đặt `OPENDUET_SANDBOX=off` | đường không bọc là nơi tiến trình bỏ qua SIGTERM có tác dụng; đường có bwrap/strict test ở v53-e2e |
| v5.2 sandbox (unit, e2e) | theo chính sách v5.3: root bắt buộc, không `--ro-bind /`, không mount app/data, kết quả từng mục | yêu cầu mới của review chặt hơn; khẳng định cũ "app được bind chỉ đọc", "danh sách thêm cho DATABASE_URL" nay chặt hơn |
| v5.2 lưu giữ | đọc segment + manifest | định dạng lưu trữ mới |
| v5.2 browser | nhận `OD_CHROMIUM_PATH` | dùng Chromium từ npm khi không tải được bản của Playwright |

## File đã đổi (không có file engine)
- **Mới:** `core/proctrack.js`, `core/schema.js`, `test/v53-unit.test.js`, `test/v53-e2e.test.js`, `CHANGES-v5.3.md`.
- **Sửa:** `core/strict-launcher.js` (viết lại), `core/launcher.js`, `core/journal.js`, `core/store.js`, `core/worker.js` (`trustWhy`), `server.js`, `public/app.js`, `testlib/e2e.js`, `test/v51-unit.test.js`, `test/v51-e2e.test.js`, `test/v52-unit.test.js`, `test/v52-e2e.test.js`, `test/v52-browser.test.js`, `.github/workflows/ci.yml`, `README.md`, `package.json` (5.3.0).

## Quyết định của chủ hệ thống (không tự đặt giá trị)
| # | Quyết định | Hiện trạng |
|---|---|---|
| 1 | Workspace root (`OPENDUET_STRICT_WORKSPACE_ROOTS`) | UNKNOWN: bắt buộc ở strict, không có mặc định |
| 2 | Đường dẫn chỉ-đọc cho công cụ (`OPENDUET_STRICT_RO_PATHS`), bind ghi (`OPENDUET_STRICT_WRITABLE_BINDS`) | UNKNOWN: mặc định không có |
| 3 | Dùng repo không tin cậy (cần strict + mạng none + agent API; không PR/gh trong strict-none) | Mặc định hồ sơ engine: repo không tin cậy không chạy |
| 4 | Triển khai: không chạy root; systemd service/scope riêng để Dừng tất cả xác nhận theo cgroup | PROPOSED |
| 5 | Cho phép sửa engine: `getWorkDiff` (giữ mtime index) và `sandbox.js` khi root (`--cap-drop ALL`) | Cần bạn quyết (engine được bảo vệ) |
| 6 | Runner CI: ubuntu-24.04 có thể chặn userns không đặc quyền (AppArmor) | Workflow không tự nới; test sandbox sẽ FAIL nếu bị chặn |
| 7 | Push để chạy CI | Theo chỉ thị: chưa push |
| 8 | `OPENDUET_STOP_CONFIRM_SEC`, `OPENDUET_RETENTION_DAYS`, `OPENDUET_CONNECTOR_TIMEOUT_SEC`, giới hạn đăng nhập, proxy tin cậy | UNKNOWN (như v5.2) |

## Rủi ro còn lại
1. Lỗi engine `getWorkDiff` (mục 6): có thể mất thay đổi của agent, xác suất thấp.
2. Hồ sơ engine + server chạy root: code trong sandbox có toàn bộ capability. Màn hình khởi động có cảnh báo; repo không tin cậy không bao giờ chạy ở hồ sơ này.
3. Hồ sơ engine không có cgroup riêng: tiến trình tự xoá môi trường và tách nhóm thoát được Dừng tất cả (đã nêu trong API).
4. CI (sandbox, trình duyệt) chưa chạy lần nào.
5. Dừng tất cả lúc đang tạo PR: nhánh có thể đã lên remote mà chưa có PR (như v5.1, v5.2).

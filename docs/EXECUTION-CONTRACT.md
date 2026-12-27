# Contract thực thi (A / B / C)

Tài liệu này là hợp đồng của ranh giới thực thi. Nó được viết **trước khi
code** và là chuẩn nghiệm thu: mỗi điều khoản dưới đây có một điểm cưỡng chế
trong mã và một test nghiệm thu tương ứng.

Ba ranh giới:

    A  Git tree là nguồn sự thật duy nhất
    B  Evidence gắn đúng candidate được test
    C  Một effect ledger bền vững là nguồn sự thật của lifecycle

Nguyên tắc chung: **một câu hỏi phải có một câu trả lời duy nhất, và câu trả lời
đó phải đọc ra được từ dữ liệu bền vững**, không phải từ trạng thái trong RAM,
không phải từ exit code của một lệnh, không phải từ tên nhánh.

---

## A. Git tree là nguồn sự thật duy nhất

### A1. Manifest là cách nói duy nhất về "nội dung cây"

Manifest của một tree = {path: {mode, type, hash blob}}, đọc thẳng từ **Git
object tree** (`git ls-tree -r -z`), không phải từ `git archive`.

Lý do: `git archive` đi qua attributes, nên `export-ignore` có thể loại
file, `export-subst` có thể biến đổi nội dung, filter có thể đổi bytes. Cây
được test và cây được commit phải là **cùng một đối tượng Git**.

    Điểm cưỡng chế: core/tree.py::read_manifest
    Nghiệm thu:      tests/test_tree.py::TestManifest

### A2. Export và verify là hai việc khác nhau

* **Export** (copy-in): dựng lại workspace của agent từ manifest: đúng bytes
  blob, đúng mode (100755 giữ quyền chạy), symlink là symlink thật, thư mục là
  thư mục thật. Không dùng `copytree` của working tree.
* **Verify** (materialize): dựng lại cây ứng viên từ Git object để test, rồi
  **đối chiếu manifest** của thư mục dựng với manifest của Git.

    Điểm cưỡng chế: core/tree.py::materialize + core/verification.py
    Nghiệm thu:      tests/test_tree.py::TestRoundTrip

### A3. Copy-in rồi copy-back không sửa gì phải cho lại đúng tree SHA ban đầu

Bất biến: `stage(manifest(materialize(T))) == T`.

Cơ chế: index được dựng bằng `git update-index --index-info` từ manifest
(`read-tree --empty` trước), **không** dùng `git add -A`. Nhờ vậy
.gitattributes/filter không thể biến đổi nội dung, và mode của file được giữ
đúng.

    Điểm cưỡng chế: core/git.py::stage_manifest
    Nghiệm thu:      tests/test_tree.py::TestRoundTrip (property)

### A4. Đối tượng không hỗ trợ thì HOLD, không âm thầm xoá

| đối tượng | hành vi |
|---|---|
| file thường | copy, giữ mode |
| thư mục | copy |
| symlink **ở trong** cây | giữ nguyên dạng symlink, không bao giờ dereference |
| symlink **trỏ ra ngoài** cây | **HOLD** (từ chối toàn bộ kết quả) |
| special file (fifo/socket/device) | **HOLD** |
| submodule (gitlink 160000) | **HOLD** |

HOLD = task fail với lý do rõ ràng, **không** stage một nửa kết quả.

    Điểm cưỡng chế: core/tree.py::scan (raise UnsupportedObject) + worker::_copy_back
    Nghiệm thu:      tests/test_tree.py::TestUnsupported + tests/test_round4.py

### A5. Validate toàn bộ trước, rồi mới cập nhật repo

Hai pha: (1) quét và kiểm tra **mọi** artifact, (2) chỉ khi tất cả hợp lệ mới
ghi vào index. Không follow symlink, không đụng `.git`, không ghi ngoài root.

    Điểm cưỡng chế: worker::_copy_back (validate rồi mới stage)
    Nghiệm thu:      tests/test_tree.py::TestUnsupported +
                    tests/test_variants.py::TestARefusedResultIsNotStagedAtAll

---

## B. Evidence gắn đúng candidate được test

### B1. Test chạy trên cây được materialize từ Git object, đã đối chiếu

Trước khi chạy lệnh đầu tiên: materialize candidate tree, quét lại thư mục,
so manifest với manifest của Git. Lệch → HOLD, không test.

    Điểm cưỡng chế: verification.py::snapshot + verification.py::verify
                    (đối chiếu manifest trước lệnh đầu tiên)
    Nghiệm thu:      tests/test_verification.py::TestManifestBeforeTest

### B2. Source read-only thật, output riêng

* source: bind `ro` trong kernel namespace (không phải "chạy trong thư mục
  khác") — kiểm chứng bằng cách thử ghi vào source từ trong sandbox;
* vùng build/output: `/out` riêng, `TMPDIR`/`HOME` trỏ vào đó;
* **`/out` là đúng MỘT thư mục port của lệnh đó** (`<phase>/port`), không phải cả
  thư mục của task. Như vậy worker chỉ thấy đúng nơi nó được phép ghi, và không
  thấy log, report hay plan của task;
* **vùng output thuộc uid mà worker chạy**. Khi có uid range mapping
  thật, worker không phải root trong namespace; nếu port thuộc root thì
  harness không ghi được report → mọi run kết thúc ở HOLD. Vùng output là
  nơi ghi, không phải nơi giữ bí mật, nên nó được chuyển sang uid của worker;
* log, plan, receipt thuộc **control plane**: chúng nằm NGOÀI `/out` nên worker
  không thấy và không ghi đè được; plan của worker được bind **read-only** ở
  `/run/spec.json`; file result đọc bằng `O_NOFOLLOW` và phải nằm trong port.

    Điểm cưỡng chế: core/isolation.py (workspace_mode="ro", port_dir) + worker::_read_result
    Nghiệm thu:      tests/test_round4.py::TestTheSourceUnderTestIsReadOnly +
                    tests/test_isolation.py::TestKernelSandbox +
                    tests/test_verification.py::TestTheOutputArea
                    tests/test_verification.py::TestTheOutputArea

### B3. Nghiệm thu không chỉ là exit 0

PASS chỉ khi **tất cả** đúng:

1. lệnh đến từ harness đã khai báo trong cấu hình (không phải lệnh tuỳ ý);
2. exit code = 0;
3. harness viết báo cáo test vào vùng output (`verdict.json`): số test > 0,
   failed = 0, skipped = 0;
4. sau lệnh, manifest của source **vẫn y hệt** và identity của source không
   đổi.

Exit 0 của một lệnh không khai báo, hoặc 0 test, hoặc skip, hoặc lệch manifest
→ **HOLD** (không phải FAIL đơn thuần: evidence không đủ).

**Còn mở (finding 42):** report do chính cây ứng viên ghi ra được — `conftest.py` của cây
ghi thẳng `verdict.json` và ép exit code 0 nên verdict là PASS cho một cây có test đang
fail. Muốn đóng được thì report phải do harness **ngoài cây ứng viên** sinh ra và test của
cây phải chạy trong tiến trình con, để cây không chạm được kênh báo cáo. Chưa làm trong
vòng này; đã ghi vào `docs/SECURITY.md`.

    Điểm cưỡng chế: verification.py::verify (báo cáo + manifest re-check)
    Nghiệm thu:      tests/test_verification.py::TestAcceptance

### B4. Commit đúng tree đã test

Commit được tạo từ **tree SHA đã verify**, không phải từ HEAD hay từ một cây
mutable lấy lại ở bước sau. Kiểm tra bằng assertion: tree lúc commit == tree
đã verify, và evidence trỏ đúng tree đó.

    Điểm cưỡng chế: worker.py::_stage_verify_dispatch (assert tree bất biến)
    Nghiệm thu:      tests/test_verification.py::TestCommitExactTree

---

## C. Effect ledger bền vững là nguồn sự thật của lifecycle

### C1. Mỗi effect có định danh và intent ràng buộc

Bảng `effects`, mỗi dòng là một effect:

    id, ticket_id, kind (push|pr), status, intent, receipt, error,
    owner, lease_expires, fencing, attempt, approval_id, created_at, updated_at

`intent` bind đủ: repo, **remote identity** (url + provider + project),
branch, base_sha, head_sha, tree_sha, evidence_id, policy_revision, epoch.

### C2. Consume approval và ghi intent là MỘT transaction

Trước mọi effect: một transaction duy nhất (a) CAS-consume approval
(`approved` → `consumed`, đúng một lần), (b) insert effect `DISPATCHED`.
Không có trạng thái "đã consume nhưng chưa có intent" và ngược lại.

    Điểm cưỡng chế: core/effects.py::begin (consume + insert trong 1 txn)
    Nghiệm thu:      tests/test_effects.py::TestAtomicConsumeIntent

### C3. Push và PR là hai effect riêng, xác nhận bền trước khi gọi effect sau

    PUSH:  ghi PUSH_DISPATCHED  -> gọi push  -> đọc lại remote -> ghi PUSH_CONFIRMED (bền)
    PR:    ghi PR_DISPATCHED    -> gọi API   -> xác minh PR đúng repo/base/head -> ghi PR_CONFIRMED

Không gọi PR trước khi PUSH_CONFIRMED đã nằm trong ledger.

### C4. Bốn trạng thái effect, phân biệt rõ

| trạng thái | nghĩa | hậu quả |
|---|---|---|
| CONFIRMED | effect đã áp dụng và đã xác minh | đi tiếp |
| NOT_APPLIED | chắc chắn **không** xảy ra (remote không có SHA, lỗi tường minh) | FAIL, được retry |
| UNKNOWN | không biết (timeout, mất response, crash, mâu thuẫn) | **không** FAIL, không tự replay |
| PARTIAL | một phần effect đã xác nhận, phần còn lại chưa | chỉ reconcile, không replay toàn bộ |

Timeout / thiếu remote response / crash **không phải** FAIL có thể retry: chúng
là UNKNOWN.

### C5. Recovery có ownership, lease, fencing, CAS theo effect ID

* effect có `owner` (worker), `lease_expires`, `fencing` (token tăng đơn
  điệu);
* owner gia hạn lease khi còn sống;
* recovery chỉ chạm effect có lease hết hạn **và** owner không còn sống (heartbeat
  cũ) — **không** đánh dấu tiến trình còn sống là crash;
* mọi cập nhật trạng thái effect là CAS theo `id` + `status` + `fencing`.

### C6. Cancel khi effect đang chạy chỉ là CANCEL_REQUESTED

Cancel trong lúc effect đang chạy: ghi `cancel_requested`, **không** đổi
trạng thái task thành `cancelled`. Trạng thái cuối do ledger quyết định.

### C7. DONE chỉ khi mọi receipt bắt buộc đều CONFIRMED

Task, worker và parent goal đều phản ánh ledger:

    mọi effect CONFIRMED            -> done
    có CONFIRMED và có cái khác      -> partial
    có UNKNOWN                      -> unknown
    chỉ NOT_APPLIED                 -> failed

### C8. Chỉ resume phần chưa thực hiện, và phải có duyệt đúng phạm vi

Resume task `partial`/`unknown`: chỉ effect còn thiếu được thực hiện lại, với
approval mới bind đúng phạm vi (cùng candidate SHA, cùng evidence, action =
loại effect còn thiếu). Không replay toàn bộ.

    Điểm cưỡng chế: worker.py::resume_effects + effects.py
    Nghiệm thu:      tests/test_effects.py::TestResumeScope

---

## Bảng trạng thái

### Task

    queued            chấp nhận, chưa ai làm
    claimed           một worker giữ việc (claim atomic, có lease)
    running           agent đang làm trong sandbox
    verifying         harness chạy test trên cây bất biến
    awaiting_approval có bằng chứng, chờ người quyết định
    dispatching       effect đang chạy
    done              CONFIRMED: mọi receipt bắt buộc đã xác nhận
    failed            thất bại rõ ràng: không có gì được áp dụng
    cancelled         con người đã dừng, không có effect nào đang chạy
    unknown           không ai biết kết quả: không tự replay
    partial           một effect đã xác nhận, effect còn lại thì không

Chuyển trạng thái hợp lệ (state.py::ALLOWED):

    queued        -> claimed | cancelled | failed
    claimed       -> running | failed | cancelled | unknown
    running       -> verifying | awaiting_approval | failed | cancelled | unknown
    verifying     -> awaiting_approval | failed | cancelled | unknown
    awaiting_approval -> dispatching | failed | cancelled | unknown
    dispatching   -> done | failed | unknown | partial
    failed        -> queued | awaiting_approval
    unknown       -> queued | awaiting_approval
    partial       -> queued | awaiting_approval
    done          -> (nothing)
    cancelled     -> (nothing)

### Effect

    dispatched    intent đã ghi, effect đang đi
    confirmed     effect đã áp dụng và đã xác minh
    not_applied   chắc chắn không xảy ra
    unknown       không ai biết: timeout, mất response, crash, mâu thuẫn
    partial       một effect confirmed, một effect chưa

Quy tắc:

* timeout, mất response của remote, crash -> unknown, KHÔNG phải failed;
* unknown và partial chỉ được reconcile (đọc lại thế giới) hoặc xin duyệt lại
  đúng phạm vi, không replay toàn bộ;
* done chỉ khi mọi effect bắt buộc confirmed;
* trạng thái của task là hàm của ledger, không phải ngược lại.


---

## D. Gate bàn giao

1. Chạy lại toàn bộ probe R3-R5 trên baseline và trên candidate; thêm biến thể
   độc lập.
2. Property test round-trip tree: nested dir, mode, symlink tương đối,
   rename/delete, attributes.
3. Fault injection tại từng checkpoint: trước/sau consume, push, receipt, PR,
   terminal commit; mất response; remote ref đổi; stop và restart. Kiểm **số
   lần thực thi thật** và **receipt thật**, không chỉ status.
4. CI: kernel sandbox + AF_UNIX đủ quyền, không skip nhóm test quan trọng; báo
   riêng pass/fail/skip; Docker/VPS chưa chạy = UNKNOWN.
5. Báo cáo: full SHA, diff, matrix invariant/probe old-new, test log, residual
   risk. Không tự tuyên bố GO, không merge/deploy.

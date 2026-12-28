# Orchestra

Hệ AI orchestration kiểu always-on cho VPS: một router sống lâu nói chuyện với con
người, một worker cô lập cho mỗi task. Worker sửa repo thật (clone → branch → commit →
push → mở pull request) và chạy nhiệm vụ nghiên cứu (search → fetch → báo cáo có
nguồn).

Thiết kế theo các nguyên lý chung của Dots (OpenAI), Duet (Anthropic), Muse (Meta),
Spark (Gemini) và prototype Super-agent của DeepSeek.

    Nguồn:
    - https://opennash.com/blog/always-on-ai-agents-router-worker-architecture/
    - https://codewithnishant.dev/free/openai-devday-2026/
    - https://github.com/deepseek-ai/dsh-superagent-prototype

## Triết lý (một câu)

Dùng càng ít chú ý của người, và tạo càng nhiều giá trị.

Mọi thứ khác đi từ đó: agent chỉ hành động khi được hỏi hoặc khi một rule đã viết cho
phép; xác nhận một lần rồi im lặng; chỉ hỏi một câu mỗi lần; có giới hạn số từ cứng
mỗi kênh; mọi quyết định hành động đều phải kèm ba trích dẫn từ nguồn.

## Cấu hình (không dependency ngoài, chỉ Python 3.11)

    LLM:      openai_compat (MiniMax, vLLM...) hoặc anthropic
    Git:      GitHub (PR qua REST API) | GitLab (MR) | git thuần (push thôi)
    Search:   Tavily | Serper | Brave | không có key thì chỉ fetch URL được chỉ định
    Storage:  SQLite WAL (một file), outbox giao dịch
    API:      HTTP API viết bằng stdlib (không cần FastAPI)

Yêu cầu máy chủ cho đường chạy thật: `git`, kernel namespace (user/mount/net/pid),
và **AF_UNIX** (broker giữa core và worker nói chuyện qua unix socket). Host
chặn AF_UNIX không chạy được đường worker; test tương ứng được **skip** kèm lý
do, không phải fail.

## Cài trên VPS

Docker (khuyến nghị):

    cd orchestra/deploy
    cp .env.example .env      # sửa API key + token
    docker compose up -d
    docker compose logs -f orchestra

systemd (không Docker):

    sudo ./deploy/install.sh  # tạo user, /opt/orchestra, /var/lib/orchestra, unit, token
    sudo nano /etc/orchestra/env    # điền OPENAI_API_KEY
    sudo systemctl restart orchestra

Xem docs/OPERATIONS.md cho: sao lưu, nâng version, cấu hình token git, cron, giới hạn
ngân sách, xử lý sự cố.

## Dùng thử ngay

    cd orchestra
    python3 -m orchestra.cli init
    python3 -m orchestra.cli demo            # 5 tin nhắn: 3 cái rác bị bỏ qua, 1 việc thật
    python3 -m unittest discover -s tests    # 139 test

    # 4 regression test phải ĐỎ trước khi sửa (chứng minh test bắt đúng lỗi)
    ORCHESTRA_LEGACY=1 python3 -m unittest tests.test_regressions
    python3 -m unittest tests.test_round3      # 6 lỗi của vòng review 3
    python3 -m unittest tests.test_round4      # 3 lỗi của vòng review 4

## Giao việc thật

    # đăng ký repo (token nằm trong biến môi trường, không lưu trong DB)
    python3 -m orchestra.cli repo add myapp git@github.com:me/myapp.git --branch main
    export ORCHESTRA_GITHUB_TOKEN=ghp_xxx

    # giao nhiệm vụ sửa code
    python3 -m orchestra.cli task add "sửa lỗi test đỏ trong test_auth.py" --repo myapp --kind code

    # giao nhiệm vụ nghiên cứu
    python3 -m orchestra.cli task add "so sánh 3 thư viện JWT phổ biến 2026" --kind research

    # chạy daemon
    python3 -m orchestra.cli --data /var/lib/orchestra serve

## Vòng đời một sự kiện

    nguồn (chat / webhook / API / lịch)
        |
        v
    event --> fast table (người gửi có trong danh sách? có nhắc agent?)
        |            |
        |            +-- không đủ điều kiện --> IGNORE (không tốn model call)
        v
    router (judgement + 3 trích dẫn) --> ACCEPT?
        |                                   |
        |                        observe: ghi log "đã thể làm"      auto: tạo ticket
        v                                   v
    Space (review)                 ticket + mandate + worker (1 transaction)
                                            |
                                            v
                       agent loop trong sandbox kernel (đọc → sửa → chạy test → báo cáo)
                                            |
              core (không phải agent): stage tree → harness test trên snapshot bất biến
                                            |
                        PASS? --no--> chặn, ticket failed, không commit, không push
                        |
                        yes
                        v
                    commit → xin duyệt (bind SHA + evidence) → dừng, chờ người duyệt
                                            |
              consume approval (1 lần) → push exact SHA → đọc lại remote → báo người

## Lệnh

    init | doctor | serve | serve --once
    ingest --author a --body "..." [--mentions] [--not-listed]
    tick | watchdog | mode observe|auto
    task add|list|show        repo add|list        schedule add|list|rm|enable|disable
    approve <id> | deny <id>  space | tickets | audit | replies

## Hợp đồng thực thi

Bốn ranh giới được viết thành hợp đồng trước khi code, mỗi điều khoản có một
điểm cưỡng chế trong mã và một test nghiệm thu: [docs/EXECUTION-CONTRACT.md](docs/EXECUTION-CONTRACT.md).

    A  Git tree là nguồn sự thật duy nhất   (core/tree.py, core/git.py::stage_manifest)
    B  Evidence gắn đúng candidate        (core/verification.py)
    C  Effect ledger là nguồn sự thật      (core/effects.py)

Test nghiệm thu: `tests/test_tree.py` (A), `tests/test_verification.py` (B),
`tests/test_effects.py` (C), `tests/test_faults.py` (fault injection),
`tests/test_variants.py` (biến thể độc lập của các lỗi đã báo).

## Cách ly thực thi

Bốn invariant ở ranh giới thực thi, chi tiết ở
[docs/EXECUTION-BOUNDARY.md](docs/EXECUTION-BOUNDARY.md):

* **ISOLATION** — worker và cả lệnh test của harness chạy trong **sandbox kernel
  thật** (`unshare --user --mount --net --pid`): uid riêng, chỉ workspace được cấp,
  không DB/token/core source/`.git`/docker socket, **network default-deny**. Worker gọi
  model/web qua **broker unix socket của core** với capability + budget theo từng run,
  được thu hồi khi run kết thúc. **Fail closed**: `auto` và `strict` đều dừng run khi
  kernel không cấp namespace; chạy không cô lập (`local`) cần
  `ORCHESTRA_ALLOW_UNSANDBOXED=1`. Stop/timeout giết **toàn bộ process tree**.
  Artifact đi từ sandbox về repo **không bao giờ dereference symlink**.
* **VERIFICATION** — lệnh test do **harness** chỉ định (`verification.commands`),
  chạy trên **snapshot bất biến** (`git archive` của tree SHA) được mount **read-only**;
  output riêng ở `/out`. Không phải trên lệnh tùy ý của agent. Verdict PASS mới được
  commit; FAIL/SKIP/TIMEOUT/UNKNOWN đều chặn. **Nghiệm thu không chỉ exit 0**: digest của
  cây được so lại sau mỗi lệnh, cây bị sửa thì FAIL.
  Evidence bind candidate SHA, tree, base, branch, lệnh, exit code, log, policy rev,
  epoch, snapshot digest. Worker phải **exit 0** mới được tin.
* **STATE** — claim và transition là compare-and-set. Worker fail, hết lượt, cancel,
  timeout, lỗi tiến trình, result thiếu/hỏng **không bao giờ** thành DONE và không
  dispatch effect. `done` chỉ khi có effect receipt đã verify (đọc lại SHA remote),
  ghi cùng transaction với chuyển trạng thái. `unknown` (sau crash) không tự replay.
  Cancel đúng lúc effect đang chạy bị **từ chối** (không báo `cancelled` cho task
  đang push) và ticket không bị treo ở `dispatching`.
* **APPROVAL** — mọi push/PR cần duyệt, không có policy bypass. Approval bind
  repo/branch/base SHA/candidate SHA/evidence ID/action/policy revision/epoch, được
  **consume bằng CAS đúng một lần ngay tại dispatch**. Push **đúng SHA đã test**, không
  push tên nhánh mutable. Head/base đổi, deny, expired, cancel, replay đều chặn.

Các điểm khác:

* Agent làm việc trên bản copy của repo **không có `.git`**; core giữ git metadata.
* Tool surface và capability theo loại task: task nghiên cứu không có ghi file,
  không có shell, không có search/fetch cho task code.
* Token git đi qua GIT_ASKPASS, không nằm trong URL và không nằm trong .git/config.

## API

    GET  /health  /metrics  /tasks  /tasks/<id>  /approvals  /repos  /space  /schedules
    POST /tasks  /approvals/<id>  /mode  /webhooks/<source>

**Mọi endpoint (kể cả đọc) đều cần header X-Orchestra-Token.** Token lấy từ biến môi
trường ORCHESTRA_API_TOKEN, nếu không có thì hệ thống sinh và ghi vào data/api.token
(chmod 600). API mặc định bind 127.0.0.1. Xem docs/API.md.

## Mã nguồn

    orchestra/core/store.py       schema, Engine (single writer), outbox giao dịch
    orchestra/core/admission.py   fast table + judgement + kiểm tra 3 trích dẫn
    orchestra/core/router.py      router: intake, admission, dispatch, trả lời
    orchestra/core/worker.py      RANH GIỚI THỰC THI: claim → agent → verify → commit → duyệt → push
    orchestra/core/isolation.py   sandbox kernel (user/mount/net/pid namespace), kill tree
    orchestra/core/sandbox_init.py init bên trong namespace: mount, chroot, drop caps
    orchestra/core/broker.py      unix-socket broker: capability + budget theo run
    orchestra/core/state.py       máy trạng thái task: claim/transition CAS, recovery
    orchestra/core/verification.py harness test trên snapshot bất biến + evidence
    orchestra/core/approvals.py   phê duyệt bị bind, consume CAS một lần
    orchestra/core/tools.py       bề mặt tool: router KHÔNG có tool thực thi
    orchestra/core/git.py         clone / branch / stage / commit / push exact sha / PR
    orchestra/core/repos.py       sổ đăng ký repo (token chỉ lưu tên biến môi trường)
    orchestra/core/research.py    search provider + fetch + cache
    orchestra/core/scheduler.py   cron, ngân sách, giới hạn song song
    orchestra/core/api.py         HTTP API + webhook (stdlib)
    orchestra/core/daemon.py      vòng lặp always-on
    orchestra/core/watchdog.py    giám sát tiến độ, drift, kill switch
    orchestra/core/space.py       ngữ cảnh dùng chung (goal/decisions/wip/review)
    orchestra/core/models.py      adapter: mock, Anthropic, OpenAI-compatible
    orchestra/workerpkg/          runtime của worker (không core, không credential)
    orchestra/prompts/            prompt cho router/worker/admission/reply/nghiên cứu
    deploy/                       Dockerfile, compose, systemd, install.sh
    docs/                         thiết kế, vận hành, git provider, API, bảo mật,
                                  ranh giới thực thi

### Verification and production posture (R7)

Configure a per-repo operator-owned JSON suite and its SHA-256 in
verification.trusted_suites before authorizing changes. See
docs/EXECUTION-CONTRACT.md (B3) for schema and examples. Candidate self-reports
alone cannot produce a PASS. Existing PASS evidence without a trusted suite
must be reverified before dispatch. The default Docker Compose is unprivileged
and strict; a host that cannot open the kernel sandbox is BLOCKED, not silently
downgraded. The privileged lab manifest is for a dedicated disposable VM only.

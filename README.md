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
    python3 -m unittest discover -s tests    # 40 test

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
                              agent loop: đọc → sửa → chạy test → báo cáo
                                            |
                        core (không phải agent): commit → push → mở PR → báo người
                                            |
                              có hành động rủi ro? --> dừng, chờ người duyệt

## Lệnh

    init | doctor | serve | serve --once
    ingest --author a --body "..." [--mentions] [--not-listed]
    tick | watchdog | mode observe|auto
    task add|list|show        repo add|list        schedule add|list|rm|enable|disable
    approve <id> | deny <id>  space | tickets | audit | replies

## Cách ly thực thi

* Worker chạy ở **tiến trình riêng**: môi trường allowlist (không có token, key, secret
  nào), không có đường dẫn database, chỉ đọc/ghi trong workspace của task.
* Worker gọi model và web qua **proxy của core** (localhost + token ngẫu nhiên), nên
  API key không tồn tại trong tiến trình worker.
* Agent **không** commit/push. Core thực hiện commit → push → mở pull request, và chỉ khi
  không có lệnh nào fail và phê duyệt vẫn còn hiệu lực.
* Tool surface theo loại task: task nghiên cứu không có ghi file, không có shell.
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
    orchestra/core/worker.py      worker: agent loop bền vững, git side effects
    orchestra/core/tools.py       bề mặt tool: router KHÔNG có tool thực thi
    orchestra/core/git.py         clone / branch / commit / push / PR
    orchestra/core/repos.py       sổ đăng ký repo (token chỉ lưu tên biến môi trường)
    orchestra/core/research.py    search provider + fetch + cache
    orchestra/core/scheduler.py   cron, ngân sách, giới hạn song song
    orchestra/core/api.py         HTTP API + webhook (stdlib)
    orchestra/core/daemon.py      vòng lặp always-on
    orchestra/core/watchdog.py    giám sát tiến độ, drift, kill switch
    orchestra/core/approvals.py   ranh giới phê duyệt
    orchestra/core/space.py       ngữ cảnh dùng chung (goal/decisions/wip/review)
    orchestra/core/models.py      adapter: mock, Anthropic, OpenAI-compatible
    orchestra/prompts/            prompt cho router/worker/admission/reply/nghiên cứu
    deploy/                       Dockerfile, compose, systemd, install.sh
    docs/                         thiết kế, vận hành, git provider, API, bảo mật

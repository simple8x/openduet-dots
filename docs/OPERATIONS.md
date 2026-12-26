# Vận hành trên VPS

## 1. Yêu cầu

* Ubuntu 22.04+ hoặc Debian 12, Python 3.11+, git 2.30+
* 1 vCPU / 1 GB RAM cho worker không cần build nặng; 2 vCPU / 4 GB nếu chạy test suite
  cả repo (Node, Java...). Khuyến nghị 2 vCPU / 4 GB / 20 GB disk.
* Một token API của provider (MiniMax hoặc Anthropic)
* Một token git nếu muốn mở pull request: ORCHESTRA_GITHUB_TOKEN hoặc ORCHESTRA_GITLAB_TOKEN
* (tuỳ chọn) một key search: TAVILY_API_KEY / SERPER_API_KEY / BRAVE_API_KEY

## 2. Cài

    git clone <repo> orchestra && cd orchestra/deploy
    cp .env.example .env
    # sửa .env: OPENAI_API_KEY, ORCHESTRA_API_TOKEN (chuỗi ngẫu nhiên >= 32 ký tự)
    docker compose up -d --build

Hoặc không Docker:

    sudo ./install.sh
    sudo nano /etc/orchestra/env
    sudo systemctl restart orchestra

## 3. Kiểm tra sống

    curl -s http://127.0.0.1:8787/health | jq
    docker compose logs -f orchestra
    python3 -m orchestra.cli --data /var/lib/orchestra doctor

/health trả về: mode, provider đang dùng, search provider, số worker đang chạy, số task
mở. /metrics trả về: bộ đếm, task theo trạng thái, trạng thái ngân sách giờ.

## 4. Bảo mật API

* API mặc định bind 0.0.0.0 trong container nhưng compose publish ra 127.0.0.1.
  Đặt nginx/caddy trước, hoặc đổi thành "127.0.0.1:8787:8787" nếu chỉ dùng nội bộ.
* Mọi lệnh ghi cần header X-Orchestra-Token. Đọc được mở nếu
  server.allow_unauthenticated_reads=true (mặc định).
* Token nằm trong .env (compose) hoặc /etc/orchestra/env (systemd, chmod 640).

## 5. Đăng ký repo

    export ORCHESTRA_GITHUB_TOKEN=ghp_xxx
    python3 -m orchestra.cli --data /var/lib/orchestra repo add myapp \
        git@github.com:me/myapp.git --branch main --token-env ORCHESTRA_GITHUB_TOKEN

Token không bao giờ được lưu trong database: DB chỉ giữ TÊN biến môi trường.
Với SSH: mount key read-only vào /keys, dùng --ssh-key /keys/id_ed25519.

## 6. Chạy thử một task

    python3 -m orchestra.cli --data /var/lib/orchestra task add "sửa lỗi test đỏ" --repo myapp
    python3 -m orchestra.cli --data /var/lib/orchestra task list
    python3 -m orchestra.cli --data /var/lib/orchestra audit -n 30

Worker sẽ: clone vào /var/lib/orchestra/repos/myapp/<ticket>/, tạo branch agent/...,
sửa file, chạy test, commit, push, mở pull request, rồi router báo lại trong kênh chat.
Agent KHÔNG BAO GIỜ merge.

## 7. Phê duyệt

Bật cổng phê duyệt trước khi push (khuyến nghị cho repo nhạy cảm):

    git config: settings.git.require_approval_before_push = true

Khi đó task dừng ở awaiting_approval. Duyệt qua:

    curl -X POST -H "X-Orchestra-Token: $TOKEN" -d '{"decision":"approve"}' \
        http://127.0.0.1:8787/approvals/<id>
    # hoặc: python3 -m orchestra.cli --data /var/lib/orchestra approve <id>

## 8. Lịch chạy tự động

    python3 -m orchestra.cli --data /var/lib/orchestra schedule add nightly "0 2 * * *" \
        --goal "kiểm tra release mới của dependency" --kind research --repo myapp

Cron 5 trường (phút giờ ngày tháng thứ), hỗ trợ */n, a-b, a,b và @daily/@hourly.

## 9. Ngân sách và giới hạn

Trong settings: max_tasks_per_hour, budget_per_hour_usd, max_workers. Scheduler bỏ qua
lịch chạy khi vượt ngân sách và ghi log schedule.skipped. Giảm max_workers nếu repo
nặng.

## 10. Sao lưu

    tar czf orchestra-backup.tar.gz /var/lib/orchestra

Cần nhất: orchestra.db (SQLite), repos/ (workspace git), replies.jsonl (log tin nhắn),
research-cache/. KHÔNG cần sao lưu sandboxes/ (tạo lại được).

Sao lưu DB khi daemon đang chạy: dùng sqlite3 .backup hoặc dừng service 1 giây.

## 11. Nâng version

    cd orchestra && git pull
    cd deploy && docker compose up -d --build     # hoặc: sudo systemctl restart orchestra

Có migration tự động: schema_version trong settings.

## 12. Xử lý sự cố

| Triệu chứng | Kiểm tra |
|---|---|
| task đứng ở running | /api/health xem worker; audit xem worker.progress; xem log daemon |
| task đứng ở awaiting_approval | duyệt qua API/CLI |
| không có pull request | repo thiếu token, hoặc provider=git, hoặc policy open_pr=false |
| worker không tìm thấy nhánh | kiểm tra default_branch đúng với nhánh thật của repo |
| search trả về rỗng | chưa cấu hình key search: export TAVILY_API_KEY=... |
| clone thất bại | kiểm tra SSH key/quyền, hoặc dùng https + token |
| hết ngân sách | tăng budget_per_hour_usd, hoặc giảm lịch chạy |

## 13. Vận hành an toàn

* Chạy container với no-new-privileges, cap_drop ALL, mem_limit.
* Không mount docker.sock. Không cho container quyền root.
* Token git chỉ nằm trong .env, không mount vào container nếu không cần push PR.
* Agent không được merge: cấu hình branch protection phía GitHub/GitLab là lớp phòng
  thủ cuối cùng, nhớ bật.

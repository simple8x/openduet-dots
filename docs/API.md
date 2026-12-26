# HTTP API

Base: http://<host>:8787 (mặc định 127.0.0.1:8787)

Mọi endpoint, kể cả GET, đều cần header:

    X-Orchestra-Token: <ORCHESTRA_API_TOKEN>

Token lấy từ biến môi trường ORCHESTRA_API_TOKEN. Nếu biến này chưa có, hệ thống sinh
một token và ghi vào data/api.token (chmod 600) in lúc khởi động.

Để mở đọc không cần token (không khuyến nghị trên VPS):
settings.server.allow_unauthenticated_reads = true

## GET

/health
    status, mode, provider, search_provider, workers_running, open_tasks

/metrics
    counters, tickets_by_status, budget (tasks_last_hour, cost_last_hour,
    max_tasks_per_hour, budget_per_hour_usd, running_workers, max_workers)

/tasks?status=&kind=
    danh sách task (tối đa 100), kèm mandate

/tasks/<id>
    task + artifacts + approvals + audit

/approvals
    các phê duyệt đang chờ

/repos
    các repo đã đăng ký (không có token trong kết quả)

/space?section=goal|decisions|wip|review
    ngữ cảnh dùng chung

/schedules
    lịch chạy

/audit
    nhật ký quyết định

## POST

/tasks
    {"goal": "...", "kind": "code|research|ops", "repo": "myapp",
     "source": "api", "thread": "", "author": "human", "quoted": ""}
    trả {"ticket_id","thread_id","event_id"}

/approvals/<id>
    {"decision": "approve|deny", "note": ""}

/mode
    {"mode": "observe|auto"}

/webhooks/<source>
    {"author":"ana","body":"...","thread":"general","listed":true,"mentions":false}
    tạo event để router xử lý ở vòng kế tiếp

## Ví dụ

    curl -s -H "X-Orchestra-Token: $TOKEN" -H "Content-Type: application/json" \
        -d '{"goal":"sửa lỗi test đỏ trong test_auth.py","kind":"code","repo":"myapp"}' \
        http://127.0.0.1:8787/tasks

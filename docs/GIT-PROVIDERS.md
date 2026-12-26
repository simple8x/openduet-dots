# Nền tảng git

## GitHub

    export ORCHESTRA_GITHUB_TOKEN=ghp_xxx        # scope: repo, pull_request
    python3 -m orchestra.cli repo add myapp https://github.com/me/myapp.git \
        --provider github --branch main --token-env ORCHESTRA_GITHUB_TOKEN

Worker: clone qua SSH key (khuyến nghị) hoặc HTTPS. Push dùng token (biến môi
trường, không lưu trong DB). Pull request mở qua REST API api.github.com với
Authorization: Bearer.

Cần quyền: contents:write (push), pull_requests:write (mở PR). Không cần
merge nên không cần pull_requests:merge — và đó là chủ ý: agent không bao giờ merge.

Bật branch protection trên nhánh chính: Required pull request + không allow
force push. Đó là lớp phòng thủ cuối cùng nếu token bị lộ.

## GitLab

    export ORCHESTRA_GITLAB_TOKEN=glpat-xxx
    python3 -m orchestra.cli repo add myapp https://gitlab.com/me/myapp.git \
        --provider gitlab --branch main --token-env ORCHESTRA_GITLAB_TOKEN

Merge request mở qua POST /projects/:id/merge_requests với header PRIVATE-TOKEN.

## Git thuần (git tự host)

    python3 -m orchestra.cli repo add myapp git@code.internal:team/myapp.git \
        --provider git --branch main --ssh-key /keys/id_ed25519

Không có UI review: agent push branch và báo đường dẫn branch. Người review tự merge.

SSH key: mount read-only, file private key phải có quyền 600, và host key phải được
thêm vào known_hosts trước (biến GIT_SSH_COMMAND dùng StrictHostKeyChecking=
accept-new).

## Duyệt kèm (khuyến nghị)

1. Bật branch protection: không merge trực tiếp, cần 1 review.
2. Bật required status checks: test của repo phải xanh trước khi merge.
3. Không cấp quyền merge cho token của agent.
4. Bật require_approval_before_push khi repo nhạy cảm.

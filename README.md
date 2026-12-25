# OpenDuet Dots v4 (PC + Android PWA)

Bản nâng cấp kết hợp **OpenDuet Orchestrator v2** và mô hình **Multi-Dot (kiểu ChatGPT Dots)** chạy local trên PC, điều khiển từ Android:

1. **Multi-Dot song song**: mỗi Dot có tên, màu riêng, vai trò (`Planner` / `Coder` / `Reviewer`), thư mục repo (`cwd`), lệnh `testCmd`, sổ tay `MEMORY.md` riêng và lịch sử riêng.
2. **Trình duyệt riêng cho từng Dot (`browser.js`)**:
   - Chạy ngay ở chế độ **Preview** mà không cần cài thêm gì.
   - Muốn **Chromium thật** (mở web, click, chụp PNG live, nhập mật khẩu qua hộp che không lưu vào chat): chạy 1 lệnh `npm run install:browser`.
3. **Lịch chạy nền chủ động (`scheduler.js`)**: đặt tác vụ định kỳ theo phút cho từng Dot (kiểm tra repo, chạy test, mở URL kiểm tra sức khoẻ trang...) và tự đẩy báo cáo về chat + thông báo Android.
4. **Orchestration Pipeline tự sửa repo**: `Planner → Coder (git worktree) → Tester → Auto-Fix Loop → Reviewer → Merge / Huỷ nhánh`.

## Chạy trên PC
1. Cài Node.js 18+ (https://nodejs.org).
2. Chạy `start-windows.bat` (Windows) hoặc `./start-mac-linux.sh` (macOS/Linux).
3. *(Tuỳ chọn — bật trình duyệt Chromium thật)*: `npm run install:browser`. Lệnh này cài đúng `playwright@1.61.1` theo `package-lock.json` (bản cuối còn chạy được Node 18; từ 1.62 Playwright tự thoát trên Node < 20) rồi tải Chromium tương ứng.
4. Mở `http://127.0.0.1:3456` trên PC và nhập **mã PIN** in trên cửa sổ dòng lệnh (phiên giữ 30 ngày, đổi PIN thì mọi phiên bị thu hồi).

## Kết nối Android
1. Cùng mạng Wi-Fi hoặc bật **Tailscale** trên cả PC và Android.
2. Mở địa chỉ in trên terminal bằng **Chrome Android** → nhập **mã PIN 6 số** → **Thêm vào Màn hình chính**.
3. Dùng các tab ngay trên thanh tiêu đề:
   - **Chat & Pipeline**: giao việc, xem luồng chạy, duyệt Plan/Merge, xem Diff.
   - **Trình duyệt Dot**: mở URL, xem ảnh live, click selector, điền form/mật khẩu (không lưu vào chat).
   - **Lịch nền**: thêm routine tự chạy định kỳ, bật/tắt, bấm **Chạy ngay**.
   - **Cấu hình**: repo `cwd`, `testCmd`, `git worktree`, chọn CLI theo vai trò, sửa `MEMORY.md`.

## Gọi thẳng API (không cần CLI)
1. ⚙ Cấu hình → **API Provider & Key** → chọn OpenAI, Anthropic, Gemini, OpenRouter hoặc Ollama, dán key, bấm **Kiểm tra**.
2. Chọn key đó cho Planner / Coder / Reviewer, chọn model, nhập **số lượt gọi API tối đa mỗi bước** (bắt buộc, tính cả lần thử lại), rồi **Lưu cấu hình Dot**.

- Key lưu dạng văn bản thường trong `data/api-keys.json` (quyền `0600` trên Linux/macOS), không bao giờ gửi lại trình duyệt. Đổi Base URL phải tạo key mới.
- Agent API có `read_files` để đọc nhiều file trong một lượt (ít lượt hơn = ít token hơn).
- Agent API chỉ đọc/ghi file trong thư mục làm việc: không có shell, không chạm được `.git`, các file `.env*` (kể cả `.envrc`; trừ `.env.example/.sample/.template`) và các file mà `.gitignore` loại trừ. Bản thân file `.gitignore` vẫn đọc/sửa được như mã nguồn bình thường. Nội dung file agent đọc sẽ được gửi tới provider bạn chọn.
- Ollama: model phải hỗ trợ tool calling, và nên tăng context (`num_ctx` trong Modelfile hoặc `OLLAMA_CONTEXT_LENGTH`) vì mặc định thường quá nhỏ cho việc sửa repo.

## Chế độ gửi
- **🛠 Làm**: pipeline đầy đủ. **⚡ Sửa nhanh** (`/fix`): bỏ qua Planner. **💬 Hỏi** (`/ask`): chỉ đọc, nhớ một lượt hỏi đáp ngay trước.
- Run lỗi hoặc đã dừng có nút **▶ Chạy tiếp**: giữ kế hoạch, nhánh và bước đã xong, dùng cấu hình mới nhất của Dot.

- **🔎 Nghiên cứu** (`/research`): trưởng nhóm (agent Planner) chia nhánh, nhiều agent (agent Coder) tìm web song song, rồi tổng hợp kèm nguồn. Có tìm web: Claude Code, Codex, API OpenAI / Anthropic / OpenRouter. Tốn token hơn hỏi thường nhiều lần, nên đặt ngân sách ngày. Nhánh tìm web không được cấp công cụ đọc repo.
- **💬 Góp ý** trên run chờ Merge: agent sửa tiếp trong cùng nhánh. **↩** ở mỗi bước Coder/Fixer: quay code về ngay sau bước đó. **🔗 Tạo PR**: cần `gh` đã đăng nhập và remote `origin`.
- **Lệnh chuẩn bị nhánh** (`setupCmd`) chạy một lần khi tạo worktree, lỗi thì run dừng. Agent API đọc `AGENTS.md` (hoặc `CLAUDE.md`) ở gốc thư mục làm việc.

## Cơ chế tham khảo từ hệ khác
| Cơ chế | Tham khảo |
|---|---|
| Điểm khôi phục, lịch theo giờ | Hermes Agent |
| Setup script cho worktree, góp ý trên diff, tạo PR | Vibe Kanban, Cline Kanban |
| Hook `after_create` lỗi thì dừng, giới hạn agent chạy cùng lúc | OpenAI Symphony |
| Phát hiện agent kẹt, `AGENTS.md` | OpenHands |
| Trưởng nhóm + nhánh song song, brief đủ 4 phần | Anthropic multi-agent research |

## Cài trên VPS (systemd)
```bash
sudo apt install git bubblewrap        # và Node.js 18+ cài toàn hệ thống
sudo OPENDUET_PIN=<chỉ chữ số> ./deploy/install-systemd.sh
tailscale serve --bg 3456
```
Log: `journalctl -u openduet-dots -f`. Cấu hình: `/etc/openduet-dots.env`. Đăng nhập CLI bằng user dịch vụ, vd `sudo -u openduet -H claude`.

### Cấu hình VPS khuyến nghị (đã chốt ở v4.8)
`deploy/install-systemd.sh` ghi sẵn các giá trị này khi tạo `/etc/openduet-dots.env` lần đầu; file có sẵn thì không bị sửa, script chỉ nhắc biến còn thiếu. Mẫu đầy đủ: `deploy/openduet-dots.env.example`. Mặc định trong mã nguồn vẫn là tắt (chạy trên PC không bị giới hạn).
```env
OPENDUET_SANDBOX=required
OPENDUET_EDIT_MAX_FILE_BYTES=4194304
OPENDUET_STEP_TIMEOUT_SEC=3600
OPENDUET_SEARCH_MAX_FILE_BYTES=8388608
```
- `edit_file` từ chối file lớn hơn 4 MiB; file lớn hơn phải ghi lại bằng `write_file` hoặc chia nhỏ.
- Mọi bước (planner, coder, tester, nhánh research, agent API) bị dừng sau 1 giờ, kể cả bước hợp lệ.
- `search` bỏ qua file lớn hơn 8 MiB (có báo tên file).
- systemd `EnvironmentFile` không hiểu chú thích ở cuối dòng: mỗi dòng chỉ `TÊN=giá_trị`.
`OPENDUET_MAX_CONCURRENT` chưa đặt. Đo RAM mỗi worker trước (cgroup v2, systemd):
```bash
S=/sys/fs/cgroup/system.slice/openduet-dots.service
sudo systemctl restart openduet-dots; sleep 5; cat $S/memory.current      # nền khi rảnh (byte)
# chạy đúng 1 việc điển hình (1 Dot, agent CLI hoặc API bạn hay dùng) tới khi xong, rồi:
cat $S/memory.peak                                                         # đỉnh khi có 1 worker (kernel >= 5.19)
# kernel cũ không có memory.peak: lấy mẫu mỗi giây trong lúc chạy
while sleep 1; do cat $S/memory.current; done | sort -n | tail -1
```
RAM mỗi worker ≈ đỉnh − nền. Lặp với 2–3 việc khác nhau, lấy giá trị lớn nhất. Gợi ý: `OPENDUET_MAX_CONCURRENT = floor((RAM trống của VPS − nền − dự phòng) / RAM mỗi worker)`; con số cuối do bạn chọn.

## Dùng Dot
Nhắn bình thường. Dot tự trả lời, mở việc, lái việc đang chạy hoặc hỏi lại.
- **Việc**: thứ cần bạn, thứ đang chạy, thứ chờ bạn đóng. **Hoạt động**: mọi quyết định của cổng, kể cả lúc chạy nền.
- **Máy tính**: xem Dot dùng trình duyệt; chạm vào hình để giành quyền, xong bấm **Trả lại cho Dot**. Mật khẩu luôn do bạn gõ.
- **Luật riêng** (⚙ Cấu hình), mỗi dòng `mức | loại | chứa chữ`, vd `block | browser.* | facebook.com`. Mức chặt nhất thắng; mức sàn không hạ được.
- **Lịch → Tự xem**: Dot chỉ đọc, chỉ nhắn khi cần, chỉ đề xuất.
- Cần agent thật cho vai Planner; chưa có thì tin nhắn chạy pipeline demo như trước.

## Graph nhiều agent
`/graph <mục tiêu>` (hoặc chọn 🕸 Graph): Planner đề xuất đồ thị, bạn duyệt đúng bản đó, các node không phụ thuộc nhau chạy song song.
- Mỗi node một git worktree. Sửa file ngoài phạm vi `writes` thì cả lần thử bị từ chối. Node chỉ đọc bị bỏ mọi thay đổi.
- Lệnh kiểm tra chạy trên checkout sạch của đúng commit. Kết quả: `CONFIRMED`, `UNKNOWN`, `CONFLICT`, `BLOCKED`. Khác `CONFIRMED` thì phải xác nhận rõ mới Merge / tạo PR được.
- **Đặt "Lệnh test" cho Dot**: không có lệnh kiểm tra nào thì kết quả tối đa là `UNKNOWN`. Ở `full_auto`, check do Planner tự đề xuất không được chạy.
- Crash hoặc restart: bấm **Chạy tiếp**, node đã xong không chạy lại.
- `/graph #<domain> ...` dùng gói trong `domains/<id>/domain.json`. Thêm domain không phải sửa lõi.
- Bằng chứng: `GET /api/runs/<id>/evidence`. Thiết kế và giới hạn: `docs/ORCHESTRATION.md`.

## Sandbox (Linux)
Có `bubblewrap` thì agent CLI, lệnh test và git đều chạy trong sandbox: không thấy `data/` (API key, PIN), không sửa được mã nguồn server, không đọc được môi trường của server. Sandbox **không** chặn mạng và không che phần còn lại của home (SSH key, đăng nhập CLI), nên vẫn nên dùng user hoặc VPS riêng. macOS/Windows chưa có sandbox.

## Biến môi trường
| Biến | Ý nghĩa |
|---|---|
| `PORT`, `HOST` | Mặc định `3456`, `0.0.0.0`. Trên VPS nên đặt `HOST=127.0.0.1` rồi đi qua Tailscale hoặc proxy HTTPS. |
| `OPENDUET_PIN` | Đặt PIN cố định (chỉ chữ số, dài bao nhiêu cũng được). |
| `OPENDUET_LOGIN_MAX_FAILS` + `OPENDUET_LOGIN_LOCK_SEC` | Khoá IP khi nhập sai PIN. **Tắt** cho tới khi đặt cả hai. Sau reverse proxy, mọi người dùng chung một IP. |
| `OPENDUET_STEP_TIMEOUT_SEC` | Giới hạn thời gian mỗi bước (số nguyên ≥ 1; giá trị sai thì server không khởi động). Không đặt = không giới hạn. |
| `OPENDUET_MAX_CONCURRENT` | Số agent chạy cùng lúc trên toàn hệ thống (lệnh test và agent mock không tính). Số nguyên ≥ 1; giá trị sai thì server không khởi động. Không đặt = không giới hạn. |
| `OPENDUET_GRAPH_MAX_NODES` | Số node tối đa một graph. Không đặt = không giới hạn. |
| `OPENDUET_AUTO_RESUME=1` | Tự chạy tiếp graph bị ngắt khi server khởi động lại (có thể tự tiêu token). Mặc định tắt. Lần bị ngắt vẫn trừ vào số lần thử của node. |
| `OPENDUET_SANDBOX` | `auto` (mặc định: bật nếu có thể), `required` (không có sandbox thì không khởi động), `off`. |
| `OPENDUET_TRUST_PROXY=1` | Chỉ bật khi đứng sau reverse proxy **tự đặt** `X-Forwarded-Host` (ghi đè giá trị từ client). Dùng để kiểm tra Origin cho trình duyệt không gửi `Sec-Fetch-Site`. Mặc định tắt. |
| `OPENDUET_TRUST_LOCAL=1` | Bỏ qua PIN trên chính máy này. **Không** bật khi có reverse proxy phía trước (VPS). |
| `OPENDUET_ARGS_CLAUDE` / `_CODEX` / `_OPENCODE` / `_GEMINI` | Thêm tham số cho CLI, ví dụ `--model haiku` để tiết kiệm token. |
| `OPENDUET_API_HISTORY_CHARS` | Agent API: khi tổng kết quả công cụ cũ vượt số ký tự này thì rút gọn bớt (lượt mới nhất giữ nguyên). Không đặt = tắt. Bật thì tiết kiệm token ở bước dài nhưng mất cache prompt ở đoạn bị rút gọn. |
| `OPENDUET_SEARCH_MAX_FILE_BYTES` | Công cụ `search` của agent API bỏ qua file lớn hơn số byte này (báo tên file bị bỏ qua). Không đặt = không giới hạn. Giá trị sai thì server không khởi động. |
| `OPENDUET_EDIT_MAX_FILE_BYTES` | Công cụ `edit_file` của agent API từ chối file lớn hơn số byte này (kiểm tra kích thước trước khi đọc, file không bị đổi). Không đặt = không giới hạn (hành vi cũ). Giá trị sai thì server không khởi động. Không áp dụng cho agent CLI (Claude Code, Codex…) vì chúng tự sửa file. |
| `OPENDUET_BROWSER_PATH` | Dùng Chrome/Chromium có sẵn thay vì tải bản của Playwright. |

Lịch loại pipeline tự hoãn khi lần chạy trước chưa xong hoặc nhánh của nó chưa được Merge / Dọn.

Thông báo và "Thêm vào Màn hình chính" trên Android cần HTTPS, ví dụ `tailscale serve 3456`.

Kiểm thử: `npm test` (Linux/macOS, cần `git`).

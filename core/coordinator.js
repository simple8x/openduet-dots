'use strict';
// Coordinator (Duet: một cuộc trò chuyện liên tục; chat để bàn, Tasks để theo dõi).
// Một người điều phối cho cả hệ thống, không có kênh riêng. Tin nhắn mới -> việc mới; "#<id> ..." -> tiếp nối việc đó.
// Quyết định bằng cú pháp rõ ràng, không gọi model: đoán trước được, không tốn token.
//   ?câu hỏi | /ask ...      -> hỏi đáp, chỉ đọc
//   /research ...            -> nghiên cứu, chỉ đọc
//   /fix ...                 -> sửa nhanh, bỏ bước lập kế hoạch
//   còn lại                  -> việc (lập kế hoạch, code, test, review)
//   @repo ở đầu              -> chọn repo (mặc định: repo mặc định, hoặc repo duy nhất)
const T = require('./tasks');

function parse(text) {
  let s = String(text || '').trim();
  let followUp = null;
  let repo = null;
  let m = /^#(task_[A-Za-z0-9]+)\s*/.exec(s);
  if (m) { followUp = m[1]; s = s.slice(m[0].length); }
  m = /^@([\w.-]+)\s*/.exec(s);
  if (m) { repo = m[1]; s = s.slice(m[0].length); }
  let kind = 'work';
  if (s.startsWith('?')) { kind = 'ask'; s = s.slice(1); }
  else if ((m = /^\/(ask|research|fix)\b\s*/.exec(s))) { kind = m[1]; s = s.slice(m[0].length); }
  return { followUp, repo, kind, text: s.trim() };
}

class Coordinator {
  // git: { inspect(cwd) } đo repo thật lúc tạo việc (đường dẫn thật, danh tính, nhánh) để Gate so về sau.
  constructor({ getRepos, getSettings, getTask, addTask, worker, git }) {
    Object.assign(this, { getRepos, getSettings, getTask, addTask, worker, git });
  }

  resolveRepo(name) {
    const repos = this.getRepos();
    if (name) {
      const r = repos.find((x) => x.id === name || x.name.toLowerCase() === name.toLowerCase());
      if (!r) throw Object.assign(new Error(`Không có repo "${name}".`), { status: 400 });
      return r;
    }
    const def = repos.find((x) => x.id === this.getSettings().defaultRepo);
    if (def) return def;
    if (repos.length === 1) return repos[0];
    if (!repos.length) throw Object.assign(new Error('Chưa có repo nào. Thêm repo trong Cài đặt trước.'), { status: 400 });
    throw Object.assign(new Error(`Có ${repos.length} repo; ghi @tên-repo ở đầu tin nhắn hoặc chọn repo mặc định.`), { status: 400 });
  }

  // Tạo việc (bạn giao, lịch, hoặc gợi ý). Ghi lại repo, thư mục và nhánh gốc để Gate kiểm phạm vi về sau.
  // v5.1: việc được dựng trọn vẹn (kể cả extra như proposalSig và cập nhật đầu tiên) rồi mới lưu và phát đi một lần.
  createTask({ objective, kind, repo, origin = 'user', state = 'working', parentId = null, proposalKey = null, title = '', extra = {}, firstUpdate = '' }) {
    const now = this.git.inspect(repo.cwd);
    const task = T.newTask({ objective, kind, repoId: repo.id, baseBranch: now.branch || null, origin, state, parentId, proposalKey, title });
    Object.assign(task, { repoCwd: now.cwd, repoIdentity: now.identity }, extra);
    if (firstUpdate) T.addUpdate(task, firstUpdate);
    this.addTask(task);
    return task;
  }

  async handle(text) {
    const p = parse(text);
    if (!p.text) throw Object.assign(new Error('Tin nhắn trống.'), { status: 400 });
    if (p.followUp) return this.followUp(p.followUp, p.text);
    const repo = this.resolveRepo(p.repo);
    const task = this.createTask({ objective: p.text, kind: p.kind, repo });
    this.worker.start(task);
    if (task.state === 'stopped') return { reply: `Chưa bắt đầu được "${task.title}": ${task.blocked?.reason || 'lỗi không rõ'}`, taskId: task.id };
    const verb = { ask: 'Mình tìm câu trả lời', research: 'Mình bắt đầu nghiên cứu', fix: 'Mình sửa luôn', work: 'Mình bắt đầu' }[p.kind];
    return { reply: `${verb}: ${task.title}`, taskId: task.id };
  }

  async followUp(id, text) {
    const task = this.getTask(id);
    if (!task) throw Object.assign(new Error('Không có việc này.'), { status: 404 });
    if (task.state === 'proposed') {
      task.objective = `${task.objective}\n\nGhi chú của bạn: ${text}`;
      task.origin = 'user';
      this.worker.start(task);
      return { reply: `Đã nhận gợi ý và bắt đầu: ${task.title}`, taskId: task.id };
    }
    if (task.state === 'needs_you') {
      if (!task.question.options.some((o) => o.id === 'revise')) return { reply: `Việc này đang chờ bạn chọn: ${task.question.text}`, taskId: task.id };
      const r = await this.worker.answer(task, { questionId: task.question.id, choice: 'revise', note: text });
      if (r.status !== 200) throw Object.assign(new Error(r.body.error), { status: r.status, code: r.body.code });
      return { reply: `Đã chuyển hướng dẫn, agent làm tiếp: ${task.title}`, taskId: task.id };
    }
    if (task.state === 'working') {
      task.run?.notes.push(text);
      T.addUpdate(task, `Hướng dẫn thêm: ${text}`);
      return { reply: `Đã nhận, agent dùng hướng dẫn này ở bước tiếp theo: ${task.title}`, taskId: task.id };
    }
    if (task.state === 'stopped') {
      this.worker.resume(task, text);
      return { reply: `Chạy tiếp với hướng dẫn của bạn: ${task.title}`, taskId: task.id };
    }
    const repo = this.resolveRepo(task.repoId);
    const next = this.createTask({ objective: `${text}\n\n(Tiếp nối việc đã xong: ${task.title})`, kind: task.kind === 'research' ? 'ask' : task.kind, repo, parentId: task.id, title: text });
    this.worker.start(next);
    return { reply: `Việc cũ đã xong nên mình mở việc tiếp nối: ${next.title}`, taskId: next.id };
  }
}

module.exports = { Coordinator, parse };

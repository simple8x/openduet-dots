'use strict';
// Coordinator (Duet: một cuộc trò chuyện liên tục; chat để bàn, Tasks để theo dõi).
// Một người điều phối cho cả hệ thống, không có kênh riêng. Tin nhắn mới -> việc mới; "#<id> ..." -> tiếp nối việc đó.
// Quyết định bằng cú pháp rõ ràng, không gọi model: đoán trước được, không tốn token.
//   ?câu hỏi | /ask ...      -> hỏi đáp, chỉ đọc
//   /research ...            -> nghiên cứu, chỉ đọc
//   /fix ...                 -> sửa nhanh, bỏ bước lập kế hoạch
//   còn lại                  -> việc (lập kế hoạch, code, test, review)
//   @repo ở đầu              -> chọn repo (mặc định: repo mặc định, hoặc repo duy nhất)
// v5.4: ý định hiểu từ hội thoại (core/taskspec.js): đọc/sửa/nghiên cứu/theo dõi/mục tiêu nhiều việc. Ý định mơ hồ KHÔNG
// mặc định sửa code: thành câu hỏi cho bạn. /work, /goal, /watch là cú pháp rõ thêm vào.
const T = require('./tasks');
const TS = require('./taskspec');

function parse(text) {
  let s = String(text || '').trim();
  let followUp = null;
  let repo = null;
  let m = /^#(task_[A-Za-z0-9]+)\s*/.exec(s);
  if (m) { followUp = m[1]; s = s.slice(m[0].length); }
  m = /^@([\w.-]+)\s*/.exec(s);
  if (m) { repo = m[1]; s = s.slice(m[0].length); }
  const c = TS.classify(s);
  return { followUp, repo, kind: c.kind, intent: c.intent, explicit: c.explicit, text: c.text, edit: c.edit };
}

const budgetOf = (s) => { const m = /ngân sách\s+(\d{1,4})\s*(?:lần|runs?)/i.exec(s) || /budget\s+(\d{1,4})\s*runs?/i.exec(s); return m ? { maxRuns: Number(m[1]) } : null; };

class Coordinator {
  // git: { inspect(cwd) } đo repo thật lúc tạo việc (đường dẫn thật, danh tính, nhánh) để Gate so về sau.
  constructor({ getRepos, getSettings, getTask, addTask, worker, git, goals = null, watch = null }) {
    Object.assign(this, { getRepos, getSettings, getTask, addTask, worker, git, goals, watch });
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
    if (!task.spec) task.spec = TS.buildSpec({ text: objective, intent: { ask: 'read', research: 'research', fix: 'fix', work: 'work', goal: 'goal' }[kind], repoId: repo.id, edit: kind === 'goal' ? extra.goalEdit === true : null });
    if (firstUpdate) T.addUpdate(task, firstUpdate);
    this.addTask(task);
    return task;
  }

  async handle(text) {
    const p = parse(text);
    if (!p.text) throw Object.assign(new Error('Tin nhắn trống.'), { status: 400 });
    if (p.followUp) return this.followUp(p.followUp, p.text, p);
    const repo = this.resolveRepo(p.repo);
    if (p.intent === 'watch' && this.watch) {
      const task = this.createTask({ objective: p.text, kind: 'ask', repo, state: 'working', extra: { spec: TS.buildSpec({ text: p.text, intent: 'watch', repoId: repo.id }), watch: true } });
      return this.watch.start(task, repo);
    }
    if (p.intent === 'goal' && this.goals) {
      const children = TS.splitGoal(p.text);
      // v5.4.2: mục tiêu chỉ được sửa code khi bạn gõ /work kèm danh sách; /goal là mục tiêu nhiều phần chỉ đọc.
      const parent = this.createTask({ objective: p.text, kind: 'goal', repo, state: 'working', title: T.oneLine(p.text.split('\n')[0], 72), extra: { goalEdit: p.edit === true, ...(p.edit === true ? { grant: { edit: true, by: 'user_command', at: T.nowIso() } } : { denyWrite: true }), spec: TS.buildSpec({ text: p.text, intent: 'goal', repoId: repo.id, edit: p.edit === true }), budget: budgetOf(p.text) } });
      if (!children.length) children.push({ text: p.text, deps: [] });
      this.goals.plan(parent, children, (o) => this.createTask({ ...o, repo }));
      this.worker.onChange(parent);
      this.goals.tick();
      return { reply: `Mình nhận mục tiêu và chia thành ${children.length} việc con: ${parent.title}`, taskId: parent.id };
    }
    // v5.4.2: quyền sửa chỉ từ lệnh rõ (/work, /fix); Worker và engine kiểm lại ở mọi đường chạy.
    const task = this.createTask({ objective: p.text, kind: p.kind, repo, extra: p.edit === true ? { grant: { edit: true, by: 'user_command', at: T.nowIso() } } : {} });
    this.worker.start(task);
    if (task.state === 'stopped') return { reply: `Chưa bắt đầu được "${task.title}": ${task.blocked?.reason || 'lỗi không rõ'}`, taskId: task.id };
    const verb = { ask: 'Mình tìm câu trả lời', research: 'Mình bắt đầu nghiên cứu', fix: 'Mình sửa luôn', work: 'Mình bắt đầu' }[p.kind] || 'Mình bắt đầu';
    return { reply: `${verb}: ${task.title}`, taskId: task.id };
  }

  async followUp(id, text, parsed = null) {
    const task = this.getTask(id);
    if (!task) throw Object.assign(new Error('Không có việc này.'), { status: 404 });
    if (task.state === 'proposed') {
      // v5.4.2: gợi ý sửa code chỉ bắt đầu bằng lệnh rõ (/work, /fix) hoặc nút Bắt đầu; lời tự do chỉ thêm ghi chú.
      if (!['ask', 'research'].includes(task.kind) && !(parsed ? parsed.edit === true : TS.classify(text).edit)) {
        task.objective = `${task.objective}\n\nGhi chú của bạn: ${parsed ? parsed.text : text}`;
        T.addUpdate(task, 'Đã thêm ghi chú. Gợi ý này sửa code: bấm Bắt đầu hoặc gõ /work để chạy.');
        this.worker.onChange(task);
        return { reply: `Đã thêm ghi chú. Việc này sửa code nên chỉ chạy khi bạn bấm Bắt đầu hoặc gõ #${task.id} /work ...: ${task.title}`, taskId: task.id };
      }
      task.objective = `${task.objective}\n\nGhi chú của bạn: ${parsed ? parsed.text : text}`;
      task.origin = 'user';
      if (['work', 'fix'].includes(task.kind)) task.grant = { edit: true, by: 'user_command', at: T.nowIso() };
      this.worker.start(task);
      return { reply: `Đã nhận gợi ý và bắt đầu: ${task.title}`, taskId: task.id };
    }
    // v5.4.2 (cùng một cổng ý định với tin nhắn mới): lời tiếp nối chỉ chạm writer khi có lệnh rõ /work hoặc /fix.
    // Mọi lời khác mở việc chỉ đọc riêng (writer không nhận gì: không revise, không resume, không ghi chú).
    const cls = parsed ? { intent: parsed.intent, text: parsed.text, edit: parsed.edit === true } : TS.classify(text);
    const repo = this.resolveRepo(task.repoId);
    if (!cls.edit) {
      const kind = cls.intent === 'research' ? 'research' : 'ask';
      const next = this.createTask({ objective: `${cls.text}\n\n(Tiếp nối việc: ${task.title})`, kind, repo, parentId: task.id, title: cls.text });
      this.worker.start(next);
      return { reply: `Mình mở việc tiếp nối chỉ đọc, không sửa code: ${next.title}`, taskId: next.id };
    }
    if (['work', 'fix'].includes(task.kind) && task.grant?.edit !== true) task.grant = { edit: true, by: 'user_command', at: T.nowIso() }; // lệnh rõ của bạn cho việc này
    if (task.state === 'needs_you') {
      if (!task.question.options.some((o) => o.id === 'revise')) return { reply: `Việc này đang chờ bạn chọn: ${task.question.text}`, taskId: task.id };
      const r = await this.worker.answer(task, { questionId: task.question.id, choice: 'revise', note: cls.text });
      if (r.status !== 200) throw Object.assign(new Error(r.body.error), { status: r.status, code: r.body.code });
      return { reply: `Đã chuyển hướng dẫn, agent làm tiếp: ${task.title}`, taskId: task.id };
    }
    if (task.state === 'working') {
      task.run?.notes.push(cls.text);
      T.addUpdate(task, `Hướng dẫn thêm: ${cls.text}`);
      return { reply: `Đã nhận, agent dùng hướng dẫn này ở bước tiếp theo: ${task.title}`, taskId: task.id };
    }
    if (task.state === 'stopped') {
      this.worker.resume(task, cls.text);
      return { reply: `Chạy tiếp với hướng dẫn của bạn: ${task.title}`, taskId: task.id };
    }
    const next = this.createTask({ objective: `${cls.text}\n\n(Tiếp nối việc đã xong: ${task.title})`, kind: cls.intent === 'fix' ? 'fix' : 'work', repo, parentId: task.id, title: cls.text, extra: { grant: { edit: true, by: 'user_command', at: T.nowIso() } } });
    this.worker.start(next);
    return { reply: `Việc cũ đã xong nên mình mở việc tiếp nối: ${next.title}`, taskId: next.id };
  }
}

module.exports = { Coordinator, parse };

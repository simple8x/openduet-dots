'use strict';
// Worker: nối Task với engine thực thi v4.9 (orchestrator.js, không sửa). Engine giữ nguyên; worker quyết định khi nào
// engine được chạy và chạy tới đâu, qua Gate. Mọi hiệu ứng có hậu quả (merge, PR, huỷ nhánh, sửa thẳng thư mục) đi qua
// decide() với mục tiêu đo từ repo thật, kiểm vân tay nhánh, đầu nhánh đích, và ranh giới Dừng tất cả ngay trước khi làm.
const fs = require('fs');
const gate = require('./gate');
const T = require('./tasks');
const crypto = require('crypto');

function actionOf(choice, isolated) {
  return { merge: 'merge', pr: 'pr', discard: 'discard', revise: isolated ? 'work' : 'work_in_place', retry: isolated ? 'work' : 'work_in_place', approve: isolated ? 'work' : 'work_in_place' }[choice] || null;
}
// Bằng chứng tối thiểu để tự merge khi luật cho phép (PROPOSED: chờ chủ hệ thống chốt).
const autoMergeOk = (run) => Boolean(run.evidence && run.evidence.tested && run.evidence.reviewOk && !run.evidence.mock && run.reviewedTree);
const realOf = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const refuse = (code, error) => ({ status: 409, body: { error, code } });

class Worker {
  // git: { inspect(cwd), headOf(cwd, branch) } đo repo thật. isPaused/epoch: ranh giới Dừng tất cả.
  // trustOk(repo): false khi repo không tin cậy mà sandbox không chạy.
  constructor({ orchestrator, engine, git, getRepo, getRules, getTask, journal, onChange, isPaused = () => false, epoch = () => 0, trustOk = () => true, trustWhy = null, inPlaceAllowed = () => true, approvalTtlSec = () => null, persist = () => {}, policyRev = () => 0 }) {
    // persist: ghi state xuống đĩa NGAY (đồng bộ, fsync). policyRev: số hiệu chính sách đã lưu, tăng ở mọi lần đổi luật.
    Object.assign(this, { orchestrator, engine, git, getRepo, getRules, getTask, journal, onChange, isPaused, epoch, trustOk, trustWhy, inPlaceAllowed, approvalTtlSec, persist, policyRev });
  }

  // v5.3.1 (quyết định duyệt): một lần duyệt chỉ có hiệu lực cho đúng bối cảnh lúc hỏi. Dấu bối cảnh: hợp đồng (cấu hình repo
  // ảnh hưởng tới việc chạy), chính sách (luật), mục tiêu của việc, thế hệ Dừng tất cả (owner epoch). Đích (nhánh, nội dung)
  // được kiểm riêng (stale_base, stale_target, out_of_scope).
  approvalContext(task) {
    const repo = this.getRepo(task.repoId) || {};
    const h = (v) => crypto.createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex').slice(0, 16);
    return {
      contract: h({ rev: repo.rev || 0, trust: repo.trust, testCmd: repo.testCmd, setupCmd: repo.setupCmd, defaultAgent: repo.defaultAgent, roles: repo.roles, models: repo.models, useWorktree: repo.useWorktree, connectors: repo.connectors }),
      // v5.3.3 (F3): kèm số hiệu chính sách đã lưu: đổi luật rồi khôi phục y như cũ vẫn khác dấu, lần duyệt cũ không sống lại.
      policy: h({ rev: this.policyRev(), rules: this.getRules() }),
      goal: h([task.objective, task.kind]),
      // v5.3.2 (B4): đích = đường dẫn repo + danh tính repo (git) + nhánh hiện tại + nhánh đích + nhánh của run. Đổi rồi
      // đổi lại vẫn vô hiệu, vì câu hỏi cũ đã bị thay bằng câu hỏi mới ở lần trả lời đầu tiên sau khi đổi.
      target: h(this.targetOf(task, repo)),
      epoch: this.epoch(),
    };
  }

  targetOf(task, repo) {
    let now = { cwd: null, identity: null, branch: null };
    try { if (repo.cwd) now = this.git.inspect(repo.cwd); } catch { /* không đo được: null, vẫn được ghi vào dấu */ }
    return [repo.cwd || null, now.identity || null, now.branch || null, task.baseBranch || null, task.run?.baseBranch || null, task.run?.branchName || null];
  }

  // Hỏi lại = câu hỏi MỚI (id, thời điểm, dấu bối cảnh mới); không mang theo trạng thái đã dùng.
  setQuestion(task, q) {
    const { id, at, consumed, ctx, ...rest } = q; // eslint-disable-line no-unused-vars
    return T.setQuestion(task, { ...rest, ctx: this.approvalContext(task) });
  }

  channelFor(repo) {
    return {
      id: repo.id, cwd: repo.cwd, testCmd: repo.testCmd || '', setupCmd: repo.setupCmd || '', defaultAgent: repo.defaultAgent || 'auto',
      roles: repo.roles || {}, models: repo.models || {}, apiMaxTurns: repo.apiMaxTurns || null, maxRetries: repo.maxRetries,
      persona: repo.persona || '', researchRounds: repo.researchRounds || 1, useWorktree: repo.useWorktree !== false,
    };
  }

  isolated(task) {
    const run = task.run;
    if (run) return Boolean(run.worktreePath) || (run.useWorktree && this.engine.isGitRepo(run.repoCwd));
    const repo = this.getRepo(task.repoId);
    return Boolean(repo) && repo.useWorktree !== false && this.engine.isGitRepo(repo.cwd);
  }

  // Mục tiêu THẬT, đo ngay lúc gọi. merge: nhánh hiện tại của repo phải là nhánh gốc. pr: nhánh đích của run.
  target(task, action) {
    const repo = this.getRepo(task.repoId);
    const run = task.run;
    const now = repo ? this.git.inspect(repo.cwd) : { cwd: null, identity: null, branch: null };
    const t = { repoId: repo ? repo.id : null, cwd: now.cwd, identity: now.identity };
    if (run) t.runCwd = realOf(run.repoCwd);
    if (action === 'merge') { t.baseBranch = now.branch; t.runBase = run?.baseBranch || null; }
    if (action === 'pr') t.runBase = run?.baseBranch || null;
    return t;
  }

  decide(task, action, by) {
    const d = gate.decide({ action, task, by, rules: this.getRules(), target: this.target(task, action) });
    this.journal.append({ type: 'gate', taskId: task.id, action, class: d.class, by, decision: d.decision, code: d.code });
    return d;
  }

  block(task, reason, code) {
    task.state = 'stopped';
    task.blocked = { reason: T.oneLine(reason, 200), code: code || null };
    task.question = null;
    T.addUpdate(task, `Dừng: ${reason}`);
    this.journal.append({ type: 'task_state', taskId: task.id, state: 'stopped', code });
    this.onChange(task);
  }

  // Repo không tin cậy + không có sandbox: không chạy agent, test hay git hook nào của repo đó.
  trustRefusal(task) {
    const repo = this.getRepo(task.repoId);
    if (repo && !this.trustOk(repo)) return `Repo không tin cậy bị từ chối: ${(this.trustWhy && this.trustWhy(repo)) || 'sandbox (bubblewrap) không chạy'} Không chạy code của repo này cho tới khi đủ điều kiện hoặc bạn đổi repo sang tin cậy.`;
    return null;
  }

  start(task) {
    const repo = this.getRepo(task.repoId);
    if (!repo) return this.block(task, 'Repo của việc này không còn trong cấu hình.', 'no_repo');
    if (this.isPaused()) return this.block(task, 'Đang dừng tất cả.', 'paused');
    const untrusted = this.trustRefusal(task);
    if (untrusted) return this.block(task, untrusted, 'sandbox_required');
    const readOnly = task.kind === 'ask' || task.kind === 'research';
    const isolated = this.isolated(task);
    const action = readOnly ? (task.kind === 'ask' ? 'answer' : 'research') : (isolated ? 'work' : 'work_in_place');
    // v5.3.1 (quyết định: workspace ghi được riêng cho từng run): không sửa thẳng repo gốc khi chính sách không cho.
    if (action === 'work_in_place' && !this.inPlaceAllowed()) return this.block(task, 'Hồ sơ sandbox strict chỉ cho ghi trong workspace riêng của từng run (worktree git). Repo này không tạo được worktree (không phải git hoặc đã tắt worktree).', 'per_run_workspace_required');
    const d = this.decide(task, action, 'agent');
    if (d.decision === 'deny') return this.block(task, d.reason, d.code);
    let run;
    try { run = this.orchestrator.createRun(this.channelFor(repo), task.objective, task.kind); } catch (err) { return this.block(task, err.message, 'start_failed'); }
    run.taskId = task.id;
    run.autonomyMode = d.decision === 'pass' ? 'full_auto' : 'ask_each';
    task.gateCode = d.code;
    task.run = run;
    task.state = 'working';
    task.blocked = null;
    T.addUpdate(task, d.decision === 'pass' ? 'Bắt đầu làm.' : `Lập kế hoạch trước, sẽ hỏi bạn trước khi sửa (${d.code}).`);
    this.journal.append({ type: 'task_state', taskId: task.id, state: 'working', origin: task.origin });
    this.onChange(task);
    if (task.kind === 'ask') this.orchestrator.startAsk(run);
    else if (task.kind === 'research') this.orchestrator.startResearch(run);
    else if (task.kind === 'fix') this.orchestrator.startFix(run);
    else this.orchestrator.startPlanning(run);
  }

  sync(run) {
    const task = this.getTask(run.taskId);
    if (!task || task.run !== run) return;
    const before = task.state;
    task.steps = run.steps.map((s) => ({ role: s.role, title: T.oneLine(s.title, 80), status: s.status }));
    task.evidence = run.evidence || null;
    const st = T.stateOfRun(run.status);
    if (run.status === 'pending_plan_approval') {
      if (task.question?.kind !== 'plan') this.setQuestion(task, this.filterOptions(task, T.planQuestion(run, task.gateCode, this.isolated(task))));
    } else if (run.status === 'await_merge') {
      if (!task.autoPending && !task.effectInFlight && !task.effectPending && !task.effectUnknown && (task.question?.kind !== 'merge' || task.question.tree !== (run.reviewedTree || null))) this.onReviewed(task);
    } else if (run.status === 'failed') {
      if (task.question?.kind !== 'failed') this.setQuestion(task, this.filterOptions(task, T.failedQuestion(run)));
    } else {
      task.question = null;
      task.state = st;
      if (st === 'done') {
        task.finishedAt ||= T.nowIso();
        task.answer = run.answer || task.answer;
        task.result = run.prUrl ? `PR: ${run.prUrl}` : (run.status === 'merged' ? `Đã merge ${run.branchName} vào ${run.baseBranch || 'nhánh hiện tại'}.` : (run.status === 'rejected' ? 'Đã huỷ.' : (run.summary || '')));
      }
    }
    task.updatedAt = T.nowIso();
    if (task.state !== before) {
      this.journal.append({ type: 'task_state', taskId: task.id, from: before, state: task.state });
      if (task.state === 'needs_you') T.addUpdate(task, `Cần bạn: ${task.question.text}`);
      if (task.state === 'done') T.addUpdate(task, task.result || 'Xong.');
    }
    this.onChange(task);
  }

  filterOptions(task, q) {
    const iso = this.isolated(task);
    const allowed = q.options.filter((o) => {
      const a = actionOf(o.id, iso);
      return !a || gate.decide({ action: a, task, by: 'user', rules: this.getRules(), target: this.target(task, a) }).decision !== 'deny';
    });
    return { ...q, options: allowed, recommend: allowed.some((o) => o.id === q.recommend) ? q.recommend : null };
  }

  // Câu hỏi merge kèm bằng chứng gắn với đúng lần review: vân tay nhánh + đầu nhánh đích lúc hỏi.
  // Lựa chọn bị luật chặn hoặc ngoài phạm vi (vd repo đang ở nhánh khác) không xuất hiện; khi đó Merge vắng mặt
  // nhưng bạn vẫn thấy câu hỏi, và câu hỏi được tính lại khi bạn trả lời lựa chọn khác.
  askMerge(task, stale = false) {
    const run = task.run;
    const base = T.mergeQuestion(run, { stale });
    const q = { ...this.filterOptions(task, base), allOptions: base.options.map((o) => o.id) };
    if (!stale) q.targetHead = run.baseBranch ? this.git.headOf(run.repoCwd, run.baseBranch) : null;
    this.setQuestion(task, q);
  }

  onReviewed(task) {
    const run = task.run;
    if (!task.autoTried && autoMergeOk(run) && !this.isPaused()) {
      const d = this.decide(task, 'merge', 'agent');
      if (d.decision === 'pass') {
        task.autoTried = true;
        task.autoPending = true;
        const gen = this.epoch();
        const evidence = { tree: run.reviewedTree, targetHead: run.baseBranch ? this.git.headOf(run.repoCwd, run.baseBranch) : null };
        T.addUpdate(task, 'Luật cho phép tự merge và đủ bằng chứng: đang merge.');
        this.orchestrator.idle(run.id).then(() => {
          if (!task.autoPending) return null; // Dừng tất cả đã huỷ (stopAll đặt câu hỏi)
          task.autoPending = false;
          return this.effect(task, 'merge', evidence, 'agent', gen);
        }).then((r) => {
          if (!r || r.status === 200) return;
          if (task.question?.kind !== 'merge') this.askMerge(task, r.body.code === 'stale_base' ? 'target' : r.body.code === 'stale_target');
          this.onChange(task);
        });
        return;
      }
    }
    this.askMerge(task);
  }

  // Hiệu ứng có hậu quả. Mọi kiểm tra nằm trước hiệu ứng, không có await xen giữa lần kiểm cuối và lệnh merge/huỷ.
  async effect(task, action, ev, by, gen) {
    const run = task.run;
    const stopped = () => this.isPaused() || (gen !== undefined && gen !== this.epoch());
    const deny = (code, msg) => { this.journal.append({ type: 'effect', taskId: task.id, action, by, decision: 'refused', code }); return refuse(code, msg); };
    if (stopped()) return deny('stopped', 'Đang dừng tất cả hoặc lệnh có từ trước khi Dừng tất cả.');
    const untrusted = this.trustRefusal(task);
    if (untrusted && action !== 'discard') return deny('sandbox_required', untrusted);
    const d = this.decide(task, action, by);
    if (d.decision !== 'pass') return refuse(d.code, d.reason);
    if (this.orchestrator.busy.has(run.id)) return deny('busy', 'Tiến trình cũ chưa dừng hẳn, thử lại sau vài giây.');
    if (action === 'merge' || action === 'pr') {
      if (!ev?.tree) return deny('no_evidence', 'Chưa có vân tay nhánh đã review.');
      let cur = null;
      try { cur = this.engine.worktreeTree(run); } catch { cur = null; }
      if (cur !== ev.tree) { run.staleTree = true; return deny('stale_target', 'Nội dung nhánh đã đổi sau khi test và review.'); }
    }
    if (action === 'merge' && run.baseBranch) {
      const head = this.git.headOf(run.repoCwd, run.baseBranch);
      if (!ev.targetHead || head !== ev.targetHead) return deny('stale_base', 'Nhánh đích đã có thay đổi sau lần review; cần test và review lại.');
    }
    if (stopped()) return deny('stopped', 'Đang dừng tất cả.');
    // v5.3.3 (F3): ghi bền "đã bắt đầu" TRƯỚC khi làm. Sập giữa chừng -> lúc khởi động đối chiếu kết quả thật hoặc chặn
    // (không biết kết quả thì không cho làm lại bằng lần duyệt nào cũ).
    task.effectPending = { action, by, questionId: ev?.questionId || null, targetHead: ev?.targetHead || null, at: T.nowIso() };
    this.persist();
    try {
      if (action === 'merge') { this.engine.mergeRun(run); run.status = 'merged'; }
      if (action === 'discard') { this.engine.cleanupWorktree(run, { force: true }); run.status = 'rejected'; } // bạn chọn Huỷ nhánh: xoá cả file chưa theo dõi
      if (action === 'pr') {
        task.effectInFlight = true;
        try { await this.orchestrator.openPr(run); } finally { task.effectInFlight = false; }
        run.status = 'done';
      }
    } catch (err) {
      task.effectPending = null; this.persist(); // lỗi đã biết (ném ra), không phải "không rõ kết quả"
      this.journal.append({ type: 'effect', taskId: task.id, action, by, decision: 'failed', code: err.code || 'error' });
      // v5.3.2: đã bắt đầu thao tác (có thể đã có tác dụng một phần): đánh dấu để lần duyệt này không bao giờ được dùng lại.
      return { status: 409, body: { error: err.message, code: err.code || 'effect_failed', started: true } };
    }
    run.finishedAt = T.nowIso();
    task.effectPending = null; this.persist();
    this.journal.append({ type: 'effect', taskId: task.id, action, by, decision: 'done' });
    this.orchestrator.onRunUpdate(run);
    return { status: 200, body: { ok: true } };
  }

  async answer(task, { questionId, choice, note } = {}) {
    const q = task.question;
    if (this.isPaused()) return refuse('paused', 'Đang dừng tất cả. Bấm Bật lại trước.');
    if (task.state !== 'needs_you' || !q) return refuse('not_waiting', 'Việc này không chờ bạn trả lời.');
    if (questionId !== q.id) return { status: 409, body: { error: 'Câu hỏi đã thay đổi, hãy xem câu hỏi mới.', code: 'stale_question', question: q } };
    // v5.3.1: duyệt dùng một lần (consume-once): đang/đã xử lý một câu trả lời cho câu hỏi này thì từ chối câu thứ hai.
    if (q.consumed) return { status: 409, body: { error: 'Câu hỏi này đã được trả lời.', code: 'approval_consumed' } };
    // v5.3.1: vô hiệu ngay khi bối cảnh đổi; hỏi lại với bối cảnh mới.
    if (q.ctx) {
      const now = this.approvalContext(task);
      const changed = Object.keys(now).filter((k) => q.ctx[k] !== now[k]);
      if (changed.length) {
        this.journal.append({ type: 'answer', taskId: task.id, questionId: q.id, by: 'user', decision: 'invalidated', code: changed.join(',') });
        this.setQuestion(task, q);
        this.onChange(task);
        return { status: 409, body: { error: `Bối cảnh đã đổi (${changed.join(', ')}) sau khi hỏi; hãy xem câu hỏi mới.`, code: 'approval_invalidated', changed, question: task.question } };
      }
    }
    // v5.3.1: TTL riêng cho từng effect không đảo ngược được (merge, pr, discard); số do chủ hệ thống đặt, không đặt = không hết hạn.
    if (['merge', 'pr', 'discard'].includes(choice)) {
      const ttl = this.approvalTtlSec(choice);
      if (ttl && Date.now() - Date.parse(q.at) > ttl * 1000) {
        this.journal.append({ type: 'answer', taskId: task.id, questionId: q.id, action: choice, by: 'user', decision: 'expired', code: 'approval_expired' });
        this.setQuestion(task, q);
        this.onChange(task);
        return { status: 409, body: { error: `Câu hỏi đã quá thời hạn duyệt cho ${choice}; hãy xem câu hỏi mới.`, code: 'approval_expired', question: task.question } };
      }
    }
    if (!q.options.some((o) => o.id === choice)) {
      // Lựa chọn bị lọc vì ngoài phạm vi lúc hỏi: đo lại mục tiêu thật để trả đúng lý do, không phải "không có lựa chọn".
      if (q.allOptions?.includes(choice)) { const d = this.decide(task, actionOf(choice, this.isolated(task)), 'user'); if (d.decision === 'deny') return refuse(d.code, d.reason); }
      return { status: 400, body: { error: 'Lựa chọn không có trong câu hỏi.', code: 'bad_choice' } };
    }
    const run = task.run;
    const text = String(note || '').trim();
    this.journal.append({ type: 'answer', taskId: task.id, questionId: q.id, action: choice, by: 'user' });
    if (choice === 'revise' && !text) return { status: 400, body: { error: 'Hãy ghi hướng dẫn cho agent.', code: 'note_required' } };
    // v5.3.2 (hợp đồng dùng một lần, áp dụng cho MỌI câu trả lời): câu hỏi bị đánh dấu đã dùng TRƯỚC khi làm. Chỉ mở lại khi
    // bị từ chối trước lúc bắt đầu (không có tác dụng gì). Đã bắt đầu mà lỗi (started) -> giữ đã dùng và hỏi lại bằng câu hỏi
    // mới (id mới, bối cảnh mới): muốn làm lại phải duyệt lại.
    q.consumed = true;
    this.persist(); // v5.3.3 (F3): đã dùng được ghi bền trước mọi tác dụng; sập rồi khởi động lại vẫn là đã dùng
    const reopen = (r) => { if (task.question === q) q.consumed = false; return r; };
    if (['merge', 'pr', 'discard'].includes(choice)) {
      let r;
      try { r = await this.effect(task, choice, { tree: q.tree, targetHead: q.targetHead, questionId: q.id }, 'user'); } catch (err) { r = { status: 409, body: { error: err.message, code: 'effect_failed', started: true } }; }
      if (r.status === 200) return r;
      if (r.body.started) { this.askMerge(task); this.onChange(task); r.body.question = task.question; return r; }
      reopen(r);
      if (['stale_target', 'stale_base'].includes(r.body.code)) { this.askMerge(task, r.body.code === 'stale_base' ? 'target' : true); this.onChange(task); r.body.question = task.question; }
      return r;
    }
    const a = actionOf(choice, this.isolated(task));
    if (a) {
      const untrusted = this.trustRefusal(task);
      if (untrusted) return reopen(refuse('sandbox_required', untrusted));
      const d = this.decide(task, a, 'user');
      if (d.decision === 'deny') return reopen(refuse(d.code, d.reason));
      if (this.orchestrator.busy.has(run.id)) return reopen(refuse('busy', 'Tiến trình cũ chưa dừng hẳn, thử lại sau vài giây.'));
    }
    task.question = null;
    if (choice === 'approve') { run.status = 'running'; this.orchestrator.executePlan(run); }
    if (choice === 'revise' && q.kind === 'plan') { run.notes.push(text); this.orchestrator.startPlanning(run); }
    else if (choice === 'revise' || choice === 'retry') this.resumeRun(task, text);
    if (choice === 'cancel') { run.status = 'rejected'; run.finishedAt = T.nowIso(); this.orchestrator.onRunUpdate(run); }
    if (choice === 'close') { task.state = 'done'; task.finishedAt = T.nowIso(); task.result = 'Đã đóng.'; T.addUpdate(task, 'Bạn đã đóng việc.'); this.onChange(task); }
    return { status: 200, body: { ok: true } };
  }

  resumeRun(task, note) {
    const repo = this.getRepo(task.repoId);
    if (!repo) throw Object.assign(new Error('Repo của việc này không còn trong cấu hình.'), { status: 409 });
    Object.assign(task, { autoTried: false, autoPending: false, blocked: null });
    T.addUpdate(task, note ? `Làm tiếp với hướng dẫn: ${note}` : 'Chạy lại.');
    this.orchestrator.resume(task.run, this.channelFor(repo), note);
  }

  stop(task) {
    if (task.run && ['pending_start', 'planning', 'running'].includes(task.run.status)) { this.orchestrator.stopRun(task.run); return true; }
    return false;
  }

  // Dừng tất cả (gọi SAU khi server đã tăng epoch và đặt paused): dừng run đang chạy, huỷ tự merge đang chờ idle(),
  // diệt tiến trình của hiệu ứng đang chạy (push/gh của PR). Việc đang chờ merge giữ câu hỏi để bạn quyết khi bật lại.
  stopAll(tasks) {
    const stopped = [];
    for (const t of tasks) {
      if (this.stop(t)) { stopped.push(t.id); continue; }
      if (t.autoPending) {
        t.autoPending = false;
        T.addUpdate(t, 'Dừng tất cả: huỷ tự merge. Bạn quyết khi bật lại.');
        this.askMerge(t);
        this.journal.append({ type: 'effect', taskId: t.id, action: 'merge', by: 'agent', decision: 'cancelled', code: 'stopped' });
        this.onChange(t);
        stopped.push(t.id);
      }
      if (t.effectInFlight && t.run) {
        for (const e of [...(this.orchestrator.stoppers.get(t.run.id) || [])]) e.stop();
        stopped.push(t.id);
      }
    }
    return [...new Set(stopped)];
  }

  // v5.2 (P0): rào chắn sau Dừng tất cả. Engine (không được sửa) gỡ mục dừng của một tiến trình khi tiến trình đó
  // đóng hết stdio hoặc 1 giây sau khi thoát kèm SIGKILL cả nhóm; busy hết khi luồng của run kết thúc. Thành công chỉ khi
  // mọi run không còn mục dừng nào và không còn luồng nào, và mọi việc phụ (check-in) đã đóng. timeoutMs do chủ hệ thống
  // đặt; null = chờ tới khi xác nhận (không bao giờ báo thành công sớm).
  async confirmStopped(tasks, { timeoutMs = null, extra = [] } = {}) {
    const t0 = Date.now();
    const ids = tasks.filter((t) => t.run).map((t) => t.run.id);
    const pending = () => ids.filter((id) => this.orchestrator.stoppers.has(id) || this.orchestrator.busy.has(id));
    let extraDone = extra.length === 0;
    Promise.all(extra.map((p) => Promise.resolve(p).catch(() => {}))).then(() => { extraDone = true; });
    for (;;) {
      const left = pending();
      if (!left.length && extraDone) {
        const working = tasks.filter((t) => t.state === 'working').map((t) => t.id);
        return working.length ? { ok: false, pending: working, why: 'task_still_working' } : { ok: true, pending: [] };
      }
      if (timeoutMs !== null && Date.now() - t0 >= timeoutMs) return { ok: false, pending: left.length ? left : ['checkin'], why: 'timeout' };
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  resume(task, note = '', { ackUnknown = false } = {}) {
    // v5.3.3 (F3): thao tác đã bắt đầu mà không rõ kết quả: không chạy tiếp ngầm. Chỉ khi bạn xác nhận đã kiểm tra repo
    // (ackUnknown) mới hỏi lại bằng câu hỏi MỚI; vẫn phải duyệt lại, không làm gì tự động.
    if (task.effectUnknown) {
      if (!ackUnknown) throw Object.assign(new Error(`Thao tác ${task.effectUnknown.action} đã bắt đầu trước khi server dừng và chưa xác định được kết quả. Kiểm tra repo/remote rồi xác nhận để được hỏi lại.`), { status: 409, code: 'effect_outcome_unknown' });
      if (this.isPaused()) throw Object.assign(new Error('Đang dừng tất cả. Bấm Bật lại trước.'), { status: 409, code: 'paused' });
      this.journal.append({ type: 'effect', taskId: task.id, action: task.effectUnknown.action, by: 'user', decision: 'unknown_acknowledged', code: 'effect_outcome_unknown' });
      Object.assign(task, { effectUnknown: null, blocked: null });
      T.addUpdate(task, 'Bạn xác nhận đã kiểm tra; hỏi lại để duyệt mới.');
      this.askMerge(task);
      this.onChange(task);
      return;
    }
    if (task.state !== 'stopped') throw Object.assign(new Error('Chỉ chạy tiếp được việc đã dừng.'), { status: 409 });
    if (this.isPaused()) throw Object.assign(new Error('Đang dừng tất cả. Bấm Bật lại trước.'), { status: 409, code: 'paused' });
    if (!task.run) return this.start(task);
    const untrusted = this.trustRefusal(task);
    if (untrusted) throw Object.assign(new Error(untrusted), { status: 409, code: 'sandbox_required' });
    const d = this.decide(task, this.isolated(task) ? 'work' : 'work_in_place', 'user');
    if (d.decision === 'deny') throw Object.assign(new Error(d.reason), { status: 409, code: d.code });
    if (this.orchestrator.busy.has(task.run.id)) throw Object.assign(new Error('Tiến trình cũ chưa dừng hẳn.'), { status: 409, code: 'busy' });
    return this.resumeRun(task, note);
  }

  // Khởi động lại: tiến trình đang chạy đã mất -> "đã dừng". Tự merge đang chờ không tự chạy lại: thành câu hỏi.
  recover(tasks) {
    for (const t of tasks) {
      const r = t.run;
      if (r && ['pending_start', 'planning', 'running'].includes(r.status)) {
        r.status = 'stopped';
        for (const s of r.steps) if (s.status === 'running') s.status = 'stopped';
        t.state = 'stopped';
        t.question = null;
        T.addUpdate(t, 'Server khởi động lại giữa chừng; bấm Chạy tiếp để làm tiếp.');
      }
      if (t.autoPending || t.effectInFlight) Object.assign(t, { autoPending: false, effectInFlight: false });
      if (t.effectPending) { this.reconcileEffect(t); continue; }
      if (t.effectUnknown) continue; // vẫn chặn tới khi bạn xác nhận
      // Câu hỏi đã dùng nhưng chưa có tác dụng nào được ghi: thay bằng câu hỏi mới (id mới), câu cũ không dùng lại được.
      if (t.question?.consumed) { this.setQuestion(t, t.question); T.addUpdate(t, 'Sau khởi động lại: câu trả lời trước chưa được thực hiện; hỏi lại.'); }
      if (r && r.status === 'await_merge' && t.question?.kind !== 'merge') { this.askMerge(t); T.addUpdate(t, 'Sau khởi động lại: chờ bạn quyết merge.'); }
    }
  }

  // v5.3.3 (F3): đối chiếu thao tác đã bắt đầu trước khi server dừng. Kết quả "đã xong" hoặc "chưa bắt đầu" chỉ khi đọc được
  // bằng chứng trên repo; còn lại là KHÔNG RÕ -> chặn (fail-closed).
  reconcileEffect(t) {
    const p = t.effectPending; const r = t.run;
    let out = 'unknown';
    try { out = r ? this.effectOutcome(r, p.action, p) : 'unknown'; } catch { out = 'unknown'; }
    this.journal.append({ type: 'effect', taskId: t.id, action: p.action, by: p.by, decision: 'recovered', code: out });
    t.effectPending = null;
    if (out === 'done') {
      if (p.action === 'merge') r.status = 'merged';
      if (p.action === 'discard') r.status = 'rejected';
      if (p.action === 'pr') r.status = 'done';
      r.finishedAt ||= T.nowIso();
      T.addUpdate(t, `Sau khởi động lại: xác nhận ${p.action} đã xong.`);
      this.sync(r);
    } else if (out === 'not_started') {
      T.addUpdate(t, `Sau khởi động lại: ${p.action} chưa có tác dụng; hỏi lại để duyệt mới.`);
      this.askMerge(t);
    } else {
      t.effectUnknown = { action: p.action, at: p.at };
      t.question = null; t.state = 'stopped';
      t.blocked = { reason: `${p.action} đã bắt đầu trước khi server dừng, chưa xác định được kết quả; kiểm tra repo/remote rồi xác nhận`, code: 'effect_outcome_unknown' };
      T.addUpdate(t, `Sau khởi động lại: không rõ kết quả ${p.action}; đã chặn, không tự làm lại.`);
    }
  }

  // Bằng chứng trên repo: 'done' | 'not_started' | 'unknown'.
  effectOutcome(r, action, p = {}) {
    const cwd = r.repoCwd;
    if (!cwd || !this.git.realDir(cwd)) return 'unknown';
    if (this.git.mergeInProgress(cwd)) return 'unknown';
    const tip = r.branchName ? this.git.headOf(cwd, r.branchName) : null;
    const wt = !!(r.worktreePath && require('fs').existsSync(r.worktreePath));
    if (action === 'merge') {
      if (r.status === 'merged') return 'done';
      const base = r.baseBranch ? this.git.headOf(cwd, r.baseBranch) : null;
      if (!tip || !base) return 'unknown'; // nhánh đã bị xoá (có thể đã merge rồi dọn) hoặc không đọc được: không đoán
      if (tip === r.baseSha) return wt ? 'not_started' : 'unknown'; // chưa commit phần việc -> chưa merge
      return this.git.isAncestor(cwd, tip, base) ? 'done' : (wt && p.targetHead && base === p.targetHead ? 'not_started' : 'unknown'); // nhánh đích chưa nhúc nhích = chưa merge
    }
    if (action === 'discard') {
      if (!wt && !tip) return 'done';
      if (wt && tip) return 'not_started';
      return 'unknown';
    }
    if (action === 'pr') return r.prUrl ? 'done' : 'unknown'; // phía remote không kiểm được từ đây
    return 'unknown';
  }
}

module.exports = { Worker, actionOf, autoMergeOk };

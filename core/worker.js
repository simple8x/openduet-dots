'use strict';
// Worker: nối Task với engine thực thi v4.9 (orchestrator.js, không sửa). Engine giữ nguyên; worker quyết định khi nào
// engine được chạy và chạy tới đâu, qua Gate. Mọi hiệu ứng có hậu quả (merge, PR, huỷ nhánh, sửa thẳng thư mục) đi qua
// decide() với mục tiêu đo từ repo thật, kiểm vân tay nhánh, đầu nhánh đích, và ranh giới Dừng tất cả ngay trước khi làm.
const fs = require('fs');
const gate = require('./gate');
const T = require('./tasks');
const TS = require('./taskspec');
const adapters = require('./adapters');
const crypto = require('crypto');
const { EffectBroker, TERMINAL_EFFECT } = require('./effect-broker');
// v5.4.5: câu hỏi khi nhánh đã push lên remote (PARTIAL): chỉ Tạo PR (dùng lại receipt push) hoặc Huỷ nhánh cục bộ.
function partialQuestion(run, base, entry) {
  const keep = (base.options || []).filter((o) => ['pr', 'discard'].includes(o.id));
  if (!keep.some((o) => o.id === 'pr')) return { ...base, options: (base.options || []).filter((o) => o.id !== 'merge'), recommend: base.recommend === 'merge' ? null : base.recommend }; // không còn đủ điều kiện tạo PR: không bao giờ đề xuất merge
  return { ...base, text: `Nhánh ${run.branchName} đã được push lên remote đã duyệt (${String(entry.receipts?.push?.sha || '').slice(0, 12)}) nhưng chưa có PR.`, options: keep.map((o) => (o.id === 'discard' ? { ...o, detail: 'Xoá nhánh cục bộ; nhánh đã push trên remote vẫn còn.' } : o)), recommend: 'pr', why: 'Chỉ tiếp tục phần PR; không merge cục bộ một nhánh đã đưa lên remote cho PR.' };
}
const lockErr = () => Object.assign(new Error('Tác động trước chưa rõ kết quả (UNKNOWN); bấm Đối soát để kiểm repo/remote trước, không chạy lại việc này.'), { status: 409, code: 'effect_unknown' });

function actionOf(choice, isolated) {
  return { merge: 'merge', pr: 'pr', discard: 'discard', revise: isolated ? 'work' : 'work_in_place', retry: isolated ? 'work' : 'work_in_place', approve: isolated ? 'work' : 'work_in_place' }[choice] || null;
}
// Bằng chứng tối thiểu để tự merge khi luật cho phép (PROPOSED: chờ chủ hệ thống chốt).
// v5.4: tự merge chỉ khi bằng chứng đủ theo hợp đồng (xem T.autoEvidenceOk): test thật trên đúng tree + reviewer ACCEPT.
const autoMergeOk = (run) => Boolean(run.evidence && run.evidence.reviewOk && T.autoEvidenceOk(run));
const realOf = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const refuse = (code, error) => ({ status: 409, body: { error, code } });

// Trạng thái run còn tiến trình/luồng có thể đang chạy (dừng được, chưa xác nhận dừng).
const LIVE_RUN = new Set(['pending_start', 'planning', 'running']);
// Trạng thái run đã yên (không còn tiến trình). Việc working mà run ở trạng thái lạ/thiếu: coi như còn sống (fail closed).
const SETTLED_RUN = new Set(['pending_plan_approval', 'await_merge', 'failed', 'stopped', 'done', 'merged', 'rejected', 'unknown']);

class Worker {
  // git: { inspect(cwd), headOf(cwd, branch) } đo repo thật. isPaused/epoch: ranh giới Dừng tất cả.
  // trustOk(repo): false khi repo không tin cậy mà sandbox không chạy.
  constructor({ orchestrator, engine, git, getRepo, getRules, getTask, journal, onChange, isPaused = () => false, epoch = () => 0, trustOk = () => true, trustWhy = null, inPlaceAllowed = () => true, approvalTtlSec = () => null, persistApproval = () => {}, policyRevision = () => 0, canRun = () => null, labGate = () => null }) {
    // WR0-R6.1: labGate() -> {code, reason} bars EVERY effect admission of this worker (start, answer, resume, re-run,
    // effect dispatch, reconcile) for the life of a Workroom lab process; null (default) changes nothing.
    Object.assign(this, { orchestrator, engine, git, getRepo, getRules, getTask, journal, onChange, isPaused, epoch, trustOk, trustWhy, inPlaceAllowed, approvalTtlSec, persistApproval, policyRevision, canRun, labGate });
    // v5.4.4: mọi tác động Git đi qua broker (sổ hiệu ứng bền, dùng chung cho duyệt tay, tự merge, Dừng mục tiêu, khởi động lại).
    this.broker = new EffectBroker({ engine, orchestrator, git, persist: () => this.persistApproval(), journal });
  }

  // v5.3.1 (quyết định duyệt): một lần duyệt chỉ có hiệu lực cho đúng bối cảnh lúc hỏi. Dấu bối cảnh: hợp đồng (cấu hình repo
  // ảnh hưởng tới việc chạy), chính sách (luật), mục tiêu của việc, thế hệ Dừng tất cả (owner epoch). Đích (nhánh, nội dung)
  // được kiểm riêng (stale_base, stale_target, out_of_scope).
  approvalContext(task) {
    const repo = this.getRepo(task.repoId) || {};
    const h = (v) => crypto.createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex').slice(0, 16);
    return {
      contract: h({ rev: repo.rev || 0, trust: repo.trust, testCmd: repo.testCmd, setupCmd: repo.setupCmd, defaultAgent: repo.defaultAgent, roles: repo.roles, models: repo.models, useWorktree: repo.useWorktree, connectors: repo.connectors }),
      policy: h([this.getRules(), this.policyRevision(), this.inPlaceAllowed()]),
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
    // v5.4.2: + commit gốc đã test của run và đầu nhánh đích hiện tại: nhánh đích đi tiếp thì duyệt cũ hết hiệu lực.
    let baseHead = null;
    try { if (task.run?.baseBranch && task.run?.repoCwd) baseHead = this.git.headOf(task.run.repoCwd, task.run.baseBranch) || null; } catch { baseHead = null; }
    // v5.4.3: + commit đã pin và ref nhánh của run: nhánh bị đổi sau review thì duyệt cũ hết hiệu lực.
    let branchRef = null;
    try { if (task.run?.branchName && task.run?.repoCwd) branchRef = this.git.headOf(task.run.repoCwd, task.run.branchName) || null; } catch { branchRef = null; }
    // v5.4.4: + remote (URL fetch + URL push): đổi remote sau khi hỏi thì duyệt cũ hết hiệu lực (PR không đi sang remote khác).
    let remote = null;
    try { if (repo.cwd && this.git.remoteOf) remote = this.git.remoteOf(repo.cwd); } catch { remote = null; }
    return [repo.cwd || null, now.identity || null, now.branch || null, task.baseBranch || null, task.run?.baseBranch || null, task.run?.branchName || null, task.run?.baseSha || null, baseHead, task.run?.reviewedCommit || null, branchRef, remote];
  }

  // Hỏi lại = câu hỏi MỚI (id, thời điểm, dấu bối cảnh mới); không mang theo trạng thái đã dùng.
  setQuestion(task, q) {
    const { id, at, consumed, consumedChoice, ctx, ...rest } = q; // eslint-disable-line no-unused-vars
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

  // Strict permits write work only in a verified per-run worktree. Re-check
  // old/resumed runs too, not just when a new task is created.
  isolationRefusal(task) {
    if (this.inPlaceAllowed() || ['ask', 'research'].includes(task.kind) || this.isolated(task)) return null;
    return refuse('per_run_workspace_required', 'Hồ sơ sandbox strict chỉ cho ghi trong worktree git riêng của từng run.');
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
    task.outcome = /in_doubt|unknown/.test(code || '') ? 'unknown' : 'blocked'; // v5.4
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

  // v5.4.2 (gốc lỗi quyền): quyền sửa là thuộc tính của việc (task.grant), do một hành động rõ của bạn cấp, và được kiểm
  // ở MỌI đường khởi chạy agent (start, Chạy tiếp, retry, sửa tiếp, duyệt kế hoạch), rồi gắn vào run để engine kiểm lại
  // ở từng bước ghi. Việc chỉ đọc không bao giờ có bước ghi. Việc sửa CI còn cần quyền tự sửa CI vẫn bật và cùng epoch.
  authority(task) {
    if (!['work', 'fix'].includes(task.kind)) return null;
    // v5.4.3 (quyền trần): quyền của mục tiêu tổ tiên là trần. Mục tiêu không có quyền sửa (vd /goal) hay đánh dấu
    // deny-write thì không việc con/cháu nào sửa được, kể cả khi mang grant (dòng /work, lời tiếp nối /work, grant giả).
    const seen = new Set();
    for (let p = task.parentId ? this.getTask(task.parentId) : null; p && !seen.has(p.id); p = p.parentId ? this.getTask(p.parentId) : null) {
      seen.add(p.id);
      if (p.kind === 'goal' && (p.grant?.edit !== true || p.denyWrite === true)) return { code: 'authority_ceiling', reason: 'Mục tiêu cha không cho sửa code (chỉ đọc); việc con không được sửa. Muốn sửa, giao việc mới bằng /work.' };
    }
    if (task.parentId && !this.getTask(task.parentId) && task.grant?.via) return { code: 'authority_ceiling', reason: 'Không tìm thấy mục tiêu cấp quyền cho việc con này.' };
    if (task.grant?.edit !== true) return { code: 'edit_not_granted', reason: 'Việc này sửa code nhưng chưa được bạn cho phép sửa (cần lệnh /work, /fix hoặc bấm chọn sửa code).' };
    if (task.origin === 'ci' || task.grant.by === 'ci_autofix') {
      const repo = this.getRepo(task.repoId);
      if (!repo || repo.ciAutofix !== true) return { code: 'edit_not_granted', reason: 'Quyền tự sửa CI của repo đã tắt.' };
      if (!task.ciPin || task.ciPin.gen !== this.epoch()) return { code: 'stopped', reason: 'Việc sửa CI có từ trước lần Dừng tất cả; không chạy.' };
    }
    return null;
  }

  start(task) {
    if (task.kind === 'goal') return; // v5.4.2: việc cha của mục tiêu chỉ điều phối, không bao giờ tự chạy agent
    const lab = this.labGate(); if (lab) return this.block(task, lab.reason, lab.code);
    const repo = this.getRepo(task.repoId);
    if (!repo) return this.block(task, 'Repo của việc này không còn trong cấu hình.', 'no_repo');
    if (this.isPaused()) return this.block(task, 'Đang dừng tất cả.', 'paused');
    const untrusted = this.trustRefusal(task);
    if (untrusted) return this.block(task, untrusted, 'sandbox_required');
    const auth = this.authority(task);
    if (auth) return this.block(task, auth.reason, auth.code);
    // v5.4.1: việc con của mục tiêu: phụ thuộc/ngân sách/việc cha được kiểm ở đây, không chỉ ở bộ lập lịch.
    const g = this.canRun(task, 'start');
    if (g && g.wait) { Object.assign(task, { state: 'queued', waiting: { code: g.code, reason: g.reason } }); this.onChange(task); return; }
    if (g) return this.block(task, g.reason, g.code);
    const readOnly = task.kind === 'ask' || task.kind === 'research';
    const isolated = this.isolated(task);
    const action = readOnly ? (task.kind === 'ask' ? 'answer' : 'research') : (isolated ? 'work' : 'work_in_place');
    // v5.3.1 (quyết định: workspace ghi được riêng cho từng run): không sửa thẳng repo gốc khi chính sách không cho.
    if (action === 'work_in_place' && !this.inPlaceAllowed()) return this.block(task, 'Hồ sơ sandbox strict chỉ cho ghi trong workspace riêng của từng run (worktree git). Repo này không tạo được worktree (không phải git hoặc đã tắt worktree).', 'per_run_workspace_required');
    const d = this.decide(task, action, 'agent');
    if (d.decision === 'deny') return this.block(task, d.reason, d.code);
    let run;
    // v5.4: định tuyến theo khả năng; backend thiếu -> chặn rõ, không tự chuyển (chỉ khi engine thật có danh sách agent).
    if (Array.isArray(this.orchestrator.agents)) {
      const rt = adapters.route(repo, { installed: (id) => this.orchestrator.agents.some((a) => a.id === id && a.installed), getConnection: (id) => this.orchestrator.getConnection?.(id) });
      if (!rt.ok) return this.block(task, `Backend chưa sẵn sàng: ${rt.problems.join('; ')}`, 'backend_unavailable');
      task.routes = rt.routes; task.sameReviewer = rt.sameReviewer;
    }
    try { run = this.orchestrator.createRun(this.channelFor(repo), task.objective, task.kind); } catch (err) { return this.block(task, err.message, 'start_failed'); }
    // v5.4.2 (gốc lỗi CI watch): việc sửa CI làm trên đúng nhánh/SHA đã pin, không trên nhánh đang checkout.
    if (task.ciPin) {
      if (!run.useWorktree) return this.block(task, 'Việc sửa CI cần worktree riêng tách từ đúng SHA đã pin; repo đang tắt worktree.', 'pin_requires_worktree');
      run.pin = { branch: task.ciPin.branch, sha: task.ciPin.sha };
    }
    if (task.spec) run.spec = task.spec; // v5.4: TaskSpec đi cùng run (reviewer đọc tiêu chí nghiệm thu, ràng buộc)
    run.contract = T.contractOf(task.spec || {}); // v5.4.4 (GAP-A1): hợp đồng nghiệm thu chốt TRƯỚC khi viết code
    run.taskId = task.id;
    run.editGranted = this.authority(task) === null && ['work', 'fix'].includes(task.kind); // engine kiểm ở từng bước ghi
    run.autonomyMode = d.decision === 'pass' ? 'full_auto' : 'ask_each';
    task.gateCode = d.code;
    task.run = run;
    task.state = 'working';
    task.blocked = null;
    task.outcome = null;
    task.attempts = [...(task.attempts || []), { n: (task.attempts || []).length + 1, at: T.nowIso(), runId: run.id }]; // v5.4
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
      if (!task.autoPending && !task.effectInFlight && (task.question?.kind !== 'merge' || task.question.tree !== (run.reviewedTree || null))) this.onReviewed(task);
    } else if (run.status === 'failed') {
      if (task.question?.kind !== 'failed') this.setQuestion(task, this.filterOptions(task, T.failedQuestion(run)));
    } else {
      task.question = null;
      task.state = st;
      if (st === 'done') {
        const pushedBefore = run.status === 'rejected' ? T.effectHistory(task).pushed : null; // v5.4.6: huỷ nhánh cục bộ không xoá lịch sử push
        task.outcome = run.status === 'rejected' ? (pushedBefore ? 'partial' : 'cancelled') : 'done'; // v5.4: kết cục tách khỏi trạng thái
        task.finishedAt ||= T.nowIso();
        task.answer = run.answer || task.answer;
        task.result = run.prUrl ? `PR: ${run.prUrl}` : (run.status === 'merged' ? `Đã merge ${run.branchName} vào ${run.baseBranch || 'nhánh hiện tại'}.` : (run.status === 'rejected' ? (pushedBefore ? `Đã dọn nhánh cục bộ. Nhánh ${pushedBefore.branch || run.branchName} (${String(pushedBefore.sha || '').slice(0, 12)}) đã được push lên ${pushedBefore.remote || 'remote'} trước đó và vẫn còn; chưa có PR.` : 'Đã huỷ.') : (run.summary || '')));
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
    // v5.4.4: tác động trước chưa rõ kết quả hoặc mục tiêu đã yêu cầu huỷ: không hỏi Merge/PR mới (không có đường chạy lại).
    if (this.broker.locked(task) || task.cancel) return;
    // v5.4.2: nhánh đích không còn ở commit gốc đã test -> không hỏi Merge; hỏi Test và review lại (cập nhật nhánh gốc).
    if (!stale && run.baseBranch && run.baseSha && this.git.headOf(run.repoCwd, run.baseBranch) !== run.baseSha) stale = 'target';
    let base = T.mergeQuestion(run, { stale });
    // v5.4.5: nhánh đã push lên remote đã duyệt (PARTIAL, giữ receipt push): chỉ tiếp tục phần PR (hoặc huỷ nhánh cục bộ),
    // không merge cục bộ, cần duyệt mới.
    const hist = T.effectHistory(task);
    if (hist.partial) base = partialQuestion(run, base, { receipts: { push: hist.pushed } });
    const q = { ...this.filterOptions(task, base), allOptions: base.options.map((o) => o.id) };
    if (!stale) q.targetHead = run.baseBranch ? this.git.headOf(run.repoCwd, run.baseBranch) : null;
    q.evidenceId = run.evidence?.id || null; // v5.4.1: câu hỏi gắn đúng bằng chứng lúc hỏi
    q.binding = this.broker.bindingOf(task); // v5.4.4: đích đầy đủ (repo, remote, nhánh/commit gốc, commit/cây đã review, bằng chứng)
    // v5.4.5: câu hỏi nêu rõ đích của PR (remote push thật + repo GitHub mà gh sẽ tạo PR), đúng giá trị đã bind.
    const rb = q.binding?.remote;
    q.options = q.options.map((o) => (o.id !== 'pr' ? o : { ...o, detail: rb?.repo ? `Push nhánh lên ${rb.display} và mở PR trên ${rb.repo} (nhánh đích ${run.baseBranch}). Ra ngoài máy.${(() => { const bb = typeof this.orchestrator.brokerBoundary === 'function' ? this.orchestrator.brokerBoundary() : (this.engine.brokerBoundary ? this.engine.brokerBoundary() : 'unchecked'); return bb === 'separated' ? '' : bb === 'insecure-dev' ? ' Cảnh báo: broker chạy CÙNG UID (chế độ dev), ranh giới không cưỡng chế được.' : ' Ranh giới broker sẽ được kiểm ngay trước khi tác động; không đạt thì BLOCKED.'; })()}}` : 'Không suy được repo GitHub đích từ URL remote origin: PR sẽ bị từ chối, không push.' }));
    this.setQuestion(task, q);
  }

  onReviewed(task) {
    const run = task.run;
    if (this.broker.locked(task) || task.cancel) return; // v5.4.4: UNKNOWN khoá cả đường tự merge
    if (!task.autoTried && autoMergeOk(run) && !this.isPaused()) {
      const d = this.decide(task, 'merge', 'agent');
      if (d.decision === 'pass') {
        task.autoTried = true;
        task.autoPending = true;
        const gen = this.epoch();
        const evidence = { evidenceId: run.evidence?.id || null, tree: run.reviewedTree, targetHead: run.baseBranch ? this.git.headOf(run.repoCwd, run.baseBranch) : null, binding: this.broker.bindingOf(task) };
        T.addUpdate(task, 'Luật cho phép tự merge và đủ bằng chứng: đang merge.');
        this.orchestrator.idle(run.id).then(() => {
          if (!task.autoPending) return null; // Dừng tất cả đã huỷ (stopAll đặt câu hỏi)
          task.autoPending = false;
          return this.effect(task, 'merge', evidence, 'agent', gen);
        }).then((r) => {
          if (!r || r.status === 200) return;
          if (r.body.unknown || this.broker.locked(task)) { this.onChange(task); return; } // v5.4.4: UNKNOWN: không hỏi lại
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
    const stopped = () => this.isPaused() || Boolean(this.labGate()) || (gen !== undefined && gen !== this.epoch());
    // v5.4.6: ý định (APPROVED) đã ghi bền cùng "câu hỏi đã dùng" (đường duyệt tay), hoặc được tạo + ghi bền ngay trước dispatch.
    let entry = ev?.intent || null;
    const deny = (code, msg) => {
      this.journal.append({ type: 'effect', taskId: task.id, action, by, decision: 'refused', code });
      if (entry && entry.state === 'APPROVED') {
        try { this.broker.refuse(task, entry, code, msg, { projected: !ev?.intent }); } catch (err) { return { status: 503, body: { error: err.message, code: 'ledger_write_failed', keepConsumed: true } }; }
      }
      return refuse(code, msg);
    };
    const lab = this.labGate(); if (lab) return deny(lab.code, lab.reason);
    if (this.broker.locked(task)) return deny('effect_unknown', lockErr().message);
    if (task.cancel) return deny('cancel_requested', 'Mục tiêu đã yêu cầu huỷ việc này.');
    if (action === 'merge' && T.effectHistory(task).partial) return deny('partial_effect', 'Nhánh đã được push lên remote cho PR; chỉ tiếp tục tạo PR (hoặc huỷ nhánh).');
    if (stopped()) return deny('stopped', 'Đang dừng tất cả hoặc lệnh có từ trước khi Dừng tất cả.');
    const untrusted = this.trustRefusal(task);
    if (untrusted && action !== 'discard') return deny('sandbox_required', untrusted);
    const d = this.decide(task, action, by);
    if (d.decision !== 'pass') return refuse(d.code, d.reason);
    if (this.orchestrator.busy.has(run.id)) return deny('busy', 'Tiến trình cũ chưa dừng hẳn, thử lại sau vài giây.');
    if (action === 'merge' || action === 'pr') {
      if (!ev?.tree) return deny('no_evidence', 'Chưa có vân tay nhánh đã review.');
      const eb = T.evidenceBlock(run); // v5.4: REJECT hoặc bằng chứng không gắn đúng tree -> không merge/PR, kể cả bạn chọn
      if (eb) return deny(eb.code, eb.why);
      // v5.4.4 (GAP-P1): cấu hình test hiện tại (lệnh, lệnh chuẩn bị, hồ sơ sandbox) phải đúng cấu hình đã chạy ra bằng chứng.
      if (typeof this.engine.testConfigDigest === 'function' && run.evidence?.test?.config !== this.engine.testConfigDigest(run)) return deny('stale_evidence', 'Cấu hình test (lệnh hay hồ sơ sandbox) đã đổi sau khi test; cần test và review lại.');
      // v5.4.3: commit đã pin phải là commit trong bằng chứng (engine còn kiểm ref/HEAD/cây/tổ tiên ngay trước merge/push).
      if (!run.reviewedCommit || run.evidence?.commit !== run.reviewedCommit) return deny('stale_evidence', 'Commit đã review không khớp bằng chứng; cần test và review lại.');
      // v5.4.1: bằng chứng phải đúng là bằng chứng lúc hỏi/lúc quyết định tự merge (không bị thay sau đó).
      if (run.evidence && 'verdict' in run.evidence && ev.evidenceId !== run.evidence.id) return deny('stale_evidence', 'Bằng chứng đã đổi sau khi hỏi bạn; hãy xem câu hỏi mới.');
      let cur = null;
      try { cur = this.engine.worktreeTree(run); } catch { cur = null; }
      if (cur !== ev.tree) { run.staleTree = true; return deny('stale_target', 'Nội dung nhánh đã đổi sau khi test và review.'); }
      // v5.4.4: đích đo lại phải đúng đích lúc duyệt (gồm remote); engine kiểm lần nữa ở biên dispatch.
      const now = this.broker.bindingOf(task);
      if (now && !this.broker.sameBinding(now, ev.binding)) return deny('stale_target', 'Đích (repo, remote, nhánh hay commit) đã đổi sau khi duyệt; cần duyệt lại.');
    }
    if (action === 'merge' && run.baseBranch) {
      const head = this.git.headOf(run.repoCwd, run.baseBranch);
      if (!ev.targetHead || head !== ev.targetHead) return deny('stale_base', 'Nhánh đích đã có thay đổi sau lần review; cần test và review lại.');
      // v5.4.2 (gốc lỗi): so với commit gốc ĐÃ TEST, không phải đầu nhánh lúc hỏi (có thể đã đi tiếp trước khi hỏi).
      // Bất biến: merge chỉ khi đầu nhánh đích == commit gốc đã test == commit gốc của run; khi đó kết quả merge có đúng
      // tree đã test và review (engine mergeRun kiểm lại lần cuối ngay trước lệnh git merge).
      const testedBase = run.evidence?.test?.base || null;
      if (run.baseSha && (head !== run.baseSha || (testedBase && testedBase !== run.baseSha))) return deny('stale_base', 'Nhánh đích không còn ở commit gốc đã test; bấm Test và review lại để cập nhật nhánh gốc rồi test lại.');
    }
    if (stopped()) return deny('stopped', 'Đang dừng tất cả.');
    // v5.4.4/v5.4.6: tác động đi qua broker: ý định APPROVED (ghi bền) -> DISPATCHED (ghi bền trước khi chạm Git) -> kết quả.
    if (!entry) {
      try { entry = this.broker.intent(task, action, ev?.binding || this.broker.bindingOf(task), by, { questionId: ev?.questionId || null, epoch: this.epoch() }); } catch (err) { return deny(err.code || 'effect_refused', err.message); }
      try { this.persistApproval(); } catch (err) { entry.undo(); entry = null; return { status: 503, body: { error: `Không ghi bền được ý định tác động: ${err.message}`, code: 'ledger_write_failed' } }; }
    }
    if (action === 'pr') task.effectInFlight = true;
    try { entry = await this.broker.dispatch(task, entry); } catch (err) {
      if (action === 'pr') task.effectInFlight = false;
      return deny(err.code || 'effect_refused', err.message); // chưa chạm Git (ghi DISPATCHED lỗi, ý định đổi hoặc đang khoá)
    }
    if (action === 'pr') task.effectInFlight = false;
    const out = this.project(task, entry, { live: true });
    if (out) return out;
    return { status: 200, body: { ok: true, warning: run.mergeWarning || undefined } };
  }

  // Tác động đã xảy ra (đo được): cập nhật run/việc như trước v5.4.4.
  applyConfirmed(task, entry) {
    const run = task.run;
    if (entry.action === 'merge') {
      run.status = 'merged';
      // v5.4.1: artifact để việc phụ thuộc dựa vào: đầu nhánh gốc sau merge (chứa thay đổi của run này).
      task.artifact = { kind: 'merge', baseBranch: run.baseBranch || null, sha: entry.result?.commit || (run.baseBranch ? this.git.headOf(run.repoCwd, run.baseBranch) : null), at: T.nowIso() };
    }
    if (entry.action === 'discard') run.status = 'rejected';
    if (entry.action === 'pr') {
      run.status = 'done';
      run.prUrl = entry.receipts?.pr?.url || entry.result?.url || run.prUrl || null;
      // v5.4.1: PR chưa phải thay đổi trên nhánh gốc: việc phụ thuộc chờ tới khi commit này nằm trong nhánh gốc.
      task.artifact = { kind: 'pr', baseBranch: run.baseBranch || null, sha: entry.binding?.head || run.reviewedCommit || null, url: run.prUrl || null, at: T.nowIso() };
    }
    Object.assign(task, { blocked: null, outcome: null, approvalInDoubt: null });
    run.finishedAt = run.finishedAt || T.nowIso();
    if (task.cancel === 'CANCEL_REQUESTED') { task.cancel = 'CANCEL_TOO_LATE'; T.addUpdate(task, 'Mục tiêu đã yêu cầu huỷ, nhưng tác động đã xảy ra trước đó (đã xác nhận).'); }
    this.orchestrator.onRunUpdate(run);
  }

  // v5.4.5: CHIẾU kết quả cuối của sổ hiệu ứng lên việc/run (idempotent). Dùng cho đường sống (ngay sau dispatch), đối soát và
  // khởi động lại (sổ đã ghi kết quả cuối mà chưa chiếu). Chỉ đọc sổ và cập nhật trạng thái; KHÔNG BAO GIỜ chạy lại tác động.
  // Sau khi chiếu: entry.projected = true và ghi bền. Trả 409 cho người gọi khi kết quả không phải CONFIRMED (đường sống).
  project(task, entry = task.effect, { live = false } = {}) {
    if (!entry) return null;
    let out = null;
    if (entry.state === 'CONFIRMED') this.applyConfirmed(task, entry);
    else if (entry.state === 'UNKNOWN') out = this.afterEffect(task, entry);
    else if (entry.state === 'PARTIAL') out = this.afterPartial(task, entry);
    else if (entry.state === 'NOT_APPLIED') out = live ? this.afterEffect(task, entry) : this.afterNotApplied(task, entry);
    else if (entry.state === 'REFUSED') { if (live) return null; out = this.afterNotApplied(task, entry, { refused: true }); }
    else return null; // APPROVED / DISPATCHED: chưa có kết quả để chiếu
    // Chiếu là dữ liệu dựng lại được: ghi lỗi không biến tác động đã xác nhận thành chưa xảy ra (sổ vẫn là nguồn sự thật;
    // projected còn false -> khởi động lại chiếu lại). Không ném.
    if (task.effect === entry && entry.projected !== true) { entry.projected = true; try { this.persistApproval(); } catch { entry.projected = false; } }
    return out;
  }

  // Đã push lên remote đã duyệt, chưa có PR (receipt push giữ trong sổ). Không bao giờ coi là chưa tác dụng.
  afterPartial(task, entry) {
    const run = task.run;
    Object.assign(task, { blocked: null, outcome: null, approvalInDoubt: null });
    if (task.cancel === 'CANCEL_REQUESTED') {
      Object.assign(task, { cancel: 'CANCEL_TOO_LATE', outcome: 'partial', state: 'done', question: null, finishedAt: task.finishedAt || T.nowIso(), result: `Đã push nhánh ${run?.branchName || ''} lên remote trước khi mục tiêu dừng; chưa tạo PR và không làm tiếp.` });
      T.addUpdate(task, task.result);
      this.onChange(task);
      return { status: 409, body: { error: entry.error, code: 'cancelled_partial', started: true, partial: true, cancelled: true, phase: 'pushed' } };
    }
    if (run && run.worktreePath && fs.existsSync(run.worktreePath)) { run.status = 'await_merge'; this.askMerge(task); }
    else { task.state = 'stopped'; task.question = null; task.outcome = 'partial'; task.blocked = { code: 'partial_effect', reason: 'Đã push nhánh lên remote, chưa có PR, và nhánh cục bộ không còn; tạo PR thủ công nếu cần.' }; }
    T.addUpdate(task, `Đã push nhánh lên remote đã duyệt, chưa có PR${entry.error ? ` (${T.oneLine(entry.error, 160)})` : ''}. Duyệt lại nếu muốn tạo PR.`);
    this.onChange(task);
    return { status: 409, body: { error: entry.error, code: entry.code || 'partial_effect', started: true, partial: true, phase: 'pushed', question: task.question || undefined } };
  }

  // NOT_APPLIED đo được (đối soát / khởi động lại): mở khoá, hỏi lại bằng câu hỏi mới (duyệt mới); mục tiêu đã dừng -> huỷ.
  afterNotApplied(task, entry, { refused = false } = {}) {
    Object.assign(task, { blocked: null, outcome: null, approvalInDoubt: null });
    if (task.cancel === 'CANCEL_REQUESTED') { this.afterEffect(task, entry); return null; }
    if (task.run && task.run.worktreePath && fs.existsSync(task.run.worktreePath)) { task.run.status = 'await_merge'; this.askMerge(task); }
    else { task.state = 'stopped'; task.question = null; if (task.run) task.run.status = 'stopped'; task.blocked = { code: 'not_applied', reason: 'Đối soát: tác động chưa xảy ra và nhánh không còn; giao lại việc nếu cần.' }; }
    T.addUpdate(task, refused ? 'Lần duyệt trước chưa được thực hiện (dừng trước khi tác động bắt đầu); lần duyệt đó không dùng lại, cần duyệt lại.' : 'Đối soát: tác động chưa xảy ra; cần duyệt lại nếu vẫn muốn làm.');
    this.onChange(task);
    return null;
  }

  // Kết quả không phải CONFIRMED: trả lời 409 cho người gọi. UNKNOWN khoá việc (không hỏi lại, không chạy lại).
  afterEffect(task, entry) {
    if (entry.state === 'CONFIRMED') return null;
    const run = task.run;
    if (entry.state === 'UNKNOWN') {
      run.status = 'unknown';
      this.block(task, `${entry.error || 'Kết quả tác động không xác định.'}${entry.phase === 'pushed' ? ' (đã push lên remote đã duyệt)' : ''}`, 'effect_unknown');
      if (task.cancel === 'CANCEL_REQUESTED') T.addUpdate(task, 'Mục tiêu đã yêu cầu huỷ; kết quả tác động không rõ, cần đối soát.');
      return { status: 409, body: { error: entry.error, code: entry.code || 'effect_unknown', started: true, unknown: true, phase: entry.phase || null } };
    }
    // NOT_APPLIED: chắc chắn chưa có tác dụng; lần duyệt đã dùng không được dùng lại (hỏi bằng câu hỏi mới).
    if (task.cancel === 'CANCEL_REQUESTED') {
      Object.assign(task, { cancel: 'CANCELLED', outcome: 'cancelled', state: 'done', question: null, finishedAt: task.finishedAt || T.nowIso() });
      T.addUpdate(task, 'Mục tiêu đã dừng: tác động chưa xảy ra, đã huỷ việc này.');
      this.onChange(task);
      return { status: 409, body: { error: entry.error, code: 'cancelled', started: true, cancelled: true } };
    }
    return { status: 409, body: { error: entry.error, code: entry.code || 'effect_failed', started: true, applied: false } };
  }

  async answer(task, { questionId, choice, note } = {}) {
    const q = task.question;
    const lab = this.labGate(); if (lab) return refuse(lab.code, lab.reason);
    if (this.isPaused()) return refuse('paused', 'Đang dừng tất cả. Bấm Bật lại trước.');
    // v5.5: lần duyệt đã dùng thì báo "đã dùng" trước cả khoá tác động (tác động broker là bất đồng bộ: câu thứ hai tới khi câu đầu đang chạy).
    if (q && questionId === q.id && q.consumed) return { status: 409, body: { error: 'Câu hỏi này đã được trả lời.', code: 'approval_consumed' } };
    if (this.broker.locked(task)) return refuse('effect_unknown', lockErr().message); // v5.4.4
    if (task.state !== 'needs_you' || !q) return refuse('not_waiting', 'Việc này không chờ bạn trả lời.');
    if (questionId !== q.id) return { status: 409, body: { error: 'Câu hỏi đã thay đổi, hãy xem câu hỏi mới.', code: 'stale_question', question: q } };
    // v5.3.1: duyệt dùng một lần (consume-once): đang/đã xử lý một câu trả lời cho câu hỏi này thì từ chối câu thứ hai.
    if (q.consumed) return { status: 409, body: { error: 'Câu hỏi này đã được trả lời.', code: 'approval_consumed' } };
    // v5.4: ý định mơ hồ -> bạn chọn đọc hay sửa. Chỉ lời chọn của bạn biến việc thành việc sửa code; Gate vẫn quyết quyền.
    if (q.kind === 'intent') {
      const intent = { read: 'read', work: 'work', research: 'research' }[choice];
      if (!intent || !q.options.some((o) => o.id === choice)) return { status: 400, body: { error: 'Lựa chọn không có trong câu hỏi.', code: 'bad_choice' } };
      q.consumed = true; this.persistApproval();
      this.journal.append({ type: 'answer', taskId: task.id, questionId: q.id, action: `intent_${choice}`, by: 'user' });
      task.kind = { read: 'ask', work: 'work', research: 'research' }[intent];
      if (intent === 'work') task.grant = { edit: true, by: 'user_press', at: T.nowIso() }; // v5.4.2: bạn bấm chọn sửa code
      if (task.spec) task.spec = { ...TS.buildSpec({ text: task.spec.objective, intent, repoId: task.repoId }) };
      task.question = null; task.state = 'working';
      T.addUpdate(task, `Bạn chọn: ${q.options.find((o) => o.id === choice).label}.`);
      this.start(task);
      return { status: 200, body: { ok: true } };
    }
    // v5.3.1: vô hiệu ngay khi bối cảnh đổi; hỏi lại với bối cảnh mới.
    {
      const now = this.approvalContext(task);
      const changed = Object.keys(now).filter((k) => q.ctx?.[k] !== now[k]);
      if (changed.length) {
        this.journal.append({ type: 'answer', taskId: task.id, questionId: q.id, by: 'user', decision: 'invalidated', code: changed.join(',') });
        // v5.4.2: câu hỏi merge được dựng lại từ trạng thái hiện tại (bằng chứng, commit gốc), không chép lựa chọn cũ.
        if (q.kind === 'merge' && task.run) this.askMerge(task); else this.setQuestion(task, q);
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
      const eb = ['merge', 'pr'].includes(choice) && task.run ? T.evidenceBlock(task.run) : null; // v5.4
      if (eb) return refuse(eb.code, eb.why);
      if (choice === 'merge' && task.run?.baseSha && task.run.baseBranch && this.git.headOf(task.run.repoCwd, task.run.baseBranch) !== task.run.baseSha) { // v5.4.2
        const d = this.decide(task, actionOf(choice, this.isolated(task)), 'user'); // phạm vi/danh tính repo trước (lý do gốc hơn)
        if (d.decision === 'deny') return refuse(d.code, d.reason);
        return refuse('stale_base', 'Nhánh đích không còn ở commit gốc đã test; bấm Test và review lại.');
      }
      if (q.allOptions?.includes(choice)) { const d = this.decide(task, actionOf(choice, this.isolated(task)), 'user'); if (d.decision === 'deny') return refuse(d.code, d.reason); }
      return { status: 400, body: { error: 'Lựa chọn không có trong câu hỏi.', code: 'bad_choice' } };
    }
    if (['approve', 'revise', 'retry'].includes(choice)) { // v5.4.1 (audit P0): retry/sửa tiếp/duyệt cũng qua cổng của mục tiêu
      const auth = this.authority(task); // v5.4.2: và qua cổng quyền sửa
      if (auth) return refuse(auth.code, auth.reason);
      const g = this.canRun(task, choice === 'approve' || q.kind === 'plan' ? 'approve' : 'resume');
      if (g) return refuse(g.code, g.reason);
    }
    const run = task.run;
    const text = String(note || '').trim();
    this.journal.append({ type: 'answer', taskId: task.id, questionId: q.id, action: choice, by: 'user' });
    if (choice === 'revise' && !text) return { status: 400, body: { error: 'Hãy ghi hướng dẫn cho agent.', code: 'note_required' } };
    // v5.3.2 (hợp đồng dùng một lần, áp dụng cho MỌI câu trả lời): câu hỏi bị đánh dấu đã dùng TRƯỚC khi làm. Chỉ mở lại khi
    // bị từ chối trước lúc bắt đầu (không có tác dụng gì). Đã bắt đầu mà lỗi (started) -> giữ đã dùng và hỏi lại bằng câu hỏi
    // mới (id mới, bối cảnh mới): muốn làm lại phải duyệt lại.
    q.consumed = true;
    q.consumedChoice = choice;
    // v5.4.6: MỘT lần ghi bền cho cả "câu hỏi đã dùng" và ý định tác động (APPROVED: effect ID, payload đã duyệt, chính sách,
    // epoch). Ghi lỗi -> không có gì được ghi, không bắt đầu gì, câu hỏi vẫn mở như trước.
    let intent = null;
    if (['merge', 'pr', 'discard'].includes(choice)) {
      try { intent = this.broker.intent(task, choice, q.binding || this.broker.bindingOf(task), 'user', { questionId: q.id, ctx: q.ctx || null, epoch: this.epoch() }); } catch (err) { q.consumed = false; delete q.consumedChoice; return refuse(err.code || 'effect_refused', err.message); }
    }
    try { this.persistApproval(); } catch (err) {
      q.consumed = false; delete q.consumedChoice; if (intent) intent.undo();
      return { status: 503, body: { error: `Không ghi bền được lần duyệt: ${err.message}`, code: 'ledger_write_failed' } };
    }
    // Mở lại câu hỏi CHỈ khi chắc chắn chưa có gì xảy ra, và chỉ khi ghi bền được; ghi lỗi -> giữ "đã dùng" (fail closed).
    const reopen = (r) => {
      if (r?.body?.keepConsumed) return r;
      if (task.question === q) {
        q.consumed = false; delete q.consumedChoice; if (intent && intent.state === 'REFUSED') intent.projected = true;
        try { this.persistApproval(); } catch (err) { q.consumed = true; q.consumedChoice = choice; if (intent) intent.projected = false; return { status: 503, body: { error: `Không ghi bền được: ${err.message}`, code: 'ledger_write_failed', keepConsumed: true } }; }
      }
      return r;
    };
    if (['merge', 'pr', 'discard'].includes(choice)) {
      let r;
      try { r = await this.effect(task, choice, { tree: q.tree, targetHead: q.targetHead, evidenceId: q.evidenceId, binding: q.binding || null, questionId: q.id, intent }, 'user'); } catch (err) { r = { status: 409, body: { error: err.message, code: 'effect_failed', started: true, unknown: true } }; }
      if (r.status === 200) return r;
      if (r.body.keepConsumed) { this.onChange(task); return r; }
      if (r.body.started && (r.body.unknown || r.body.cancelled || r.body.partial)) { this.onChange(task); return r; }
      if (r.body.started) { this.askMerge(task, ['stale_base', 'cas_failed', 'pr_base_unverified'].includes(r.body.code) ? 'target' : ['stale_target', 'pin_mismatch', 'base_not_ancestor'].includes(r.body.code)); this.onChange(task); r.body.question = task.question; return r; }
      { const ro = reopen(r); if (ro !== r) { this.onChange(task); return ro; } }
      if (r.body.code === 'stale_evidence') { this.askMerge(task); this.onChange(task); r.body.question = task.question; }
      if (['stale_target', 'stale_base'].includes(r.body.code)) { this.askMerge(task, r.body.code === 'stale_base' ? 'target' : true); this.onChange(task); r.body.question = task.question; }
      return r;
    }
    const a = actionOf(choice, this.isolated(task));
    if (a) {
      const isolation = this.isolationRefusal(task);
      if (isolation) return reopen(isolation);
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
    if (choice === 'close') { task.outcome = q.kind === 'failed' ? 'failed' : 'cancelled'; task.state = 'done'; task.finishedAt = T.nowIso(); task.result = 'Đã đóng.'; T.addUpdate(task, 'Bạn đã đóng việc.'); this.onChange(task); }
    return { status: 200, body: { ok: true } };
  }

  resumeRun(task, note) {
    const lab = this.labGate(); if (lab) throw Object.assign(new Error(lab.reason), { status: 409, code: lab.code });
    if (this.broker.locked(task)) throw lockErr(); // v5.4.4: không đường nào xoá UNKNOWN ngoài đối soát
    const repo = this.getRepo(task.repoId);
    if (!repo) throw Object.assign(new Error('Repo của việc này không còn trong cấu hình.'), { status: 409 });
    Object.assign(task, { autoTried: false, autoPending: false, blocked: null, outcome: null });
    task.attempts = [...(task.attempts || []), { n: (task.attempts || []).length + 1, at: T.nowIso(), note: T.oneLine(note || '', 80) }]; // v5.4
    T.addUpdate(task, note ? `Làm tiếp với hướng dẫn: ${note}` : 'Chạy lại.');
    task.run.editGranted = this.authority(task) === null && ['work', 'fix'].includes(task.kind);
    this.orchestrator.resume(task.run, this.channelFor(repo), note);
  }

  stop(task) {
    if (task.run && LIVE_RUN.has(task.run.status)) { this.orchestrator.stopRun(task.run); return true; }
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
        // v5.4.2 (gốc lỗi): đo tác dụng còn sống, không đo trạng thái hiển thị. Việc cha của mục tiêu và việc theo dõi CI
        // "working" nhưng không sở hữu tiến trình nào; việc còn sống = run còn trạng thái chạy, hiệu ứng (push/PR) đang
        // chạy, hay tự merge đang chờ. Bất biến: xác nhận thành công khi và chỉ khi không còn tác dụng nào sống.
        const live = tasks.filter((t) => (t.run && (LIVE_RUN.has(t.run.status) || (t.state === 'working' && !SETTLED_RUN.has(t.run.status)))) || t.effectInFlight || t.autoPending).map((t) => t.id);
        return live.length ? { ok: false, pending: live, why: 'task_still_working' } : { ok: true, pending: [] };
      }
      if (timeoutMs !== null && Date.now() - t0 >= timeoutMs) return { ok: false, pending: left.length ? left : ['checkin'], why: 'timeout' };
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  resume(task, note = '') {
    const lab = this.labGate(); if (lab) throw Object.assign(new Error(lab.reason), { status: 409, code: lab.code });
    if (this.broker.locked(task)) throw lockErr(); // v5.4.4
    if (task.cancel) throw Object.assign(new Error('Mục tiêu đã dừng việc này.'), { status: 409, code: 'goal_closed' });
    if (task.approvalInDoubt) throw Object.assign(new Error('Lần duyệt trước có kết quả chưa xác định; kiểm tra repo/remote, không chạy lại việc này.'), { status: 409, code: 'approval_in_doubt' });
    if (task.state !== 'stopped') throw Object.assign(new Error('Chỉ chạy tiếp được việc đã dừng.'), { status: 409 });
    if (this.isPaused()) throw Object.assign(new Error('Đang dừng tất cả. Bấm Bật lại trước.'), { status: 409, code: 'paused' });
    if (task.kind === 'goal') throw Object.assign(new Error('Mục tiêu không tự chạy; chạy tiếp từng việc con.'), { status: 409, code: 'goal_container' });
    const auth = this.authority(task); // v5.4.2: Chạy tiếp không lách được quyền sửa
    if (auth) throw Object.assign(new Error(auth.reason), { status: 409, code: auth.code });
    const g = this.canRun(task, 'resume'); // v5.4.1 (audit P0): Chạy tiếp không lách được phụ thuộc, ngân sách hay mục tiêu đã dừng
    if (g) throw Object.assign(new Error(g.reason), { status: 409, code: g.code });
    if (!task.run) return this.start(task);
    const isolation = this.isolationRefusal(task);
    if (isolation) throw Object.assign(new Error(isolation.body.error), { status: isolation.status, code: isolation.body.code });
    const untrusted = this.trustRefusal(task);
    if (untrusted) throw Object.assign(new Error(untrusted), { status: 409, code: 'sandbox_required' });
    const d = this.decide(task, this.isolated(task) ? 'work' : 'work_in_place', 'user');
    if (d.decision === 'deny') throw Object.assign(new Error(d.reason), { status: 409, code: d.code });
    if (this.orchestrator.busy.has(task.run.id)) throw Object.assign(new Error('Tiến trình cũ chưa dừng hẳn.'), { status: 409, code: 'busy' });
    return this.resumeRun(task, note);
  }

  // v5.4.4/v5.4.5: đối soát (nút Đối soát): đo tác động thật trên đích đã duyệt, rồi chiếu kết quả (project). Bị chặn khi
  // dispatch của effect đó còn sống (fencing trong broker). Không bao giờ chạy lại tác động.
  async reconcile(task) {
    const lab = this.labGate(); if (lab) return { status: 409, code: lab.code, state: task.effect?.state || null, changed: false };
    if (!this.broker.locked(task)) return { state: task.effect?.state || null, changed: false };
    const r = await this.broker.reconcile(task);
    if (r.code === 'effect_in_flight') return r; // không đổi gì: không mở khoá, không hỏi lại
    if (r.changed) this.project(task, task.effect, { live: false });
    this.onChange(task);
    return r;
  }

  // Khởi động lại: tiến trình đang chạy đã mất -> "đã dừng". Tự merge đang chờ không tự chạy lại: thành câu hỏi.
  recover(tasks) {
    for (const t of tasks) {
      const r = t.run;
      const interrupted = this.broker.recover(t);
      // v5.4.5: sổ đã ghi kết quả cuối (CONFIRMED / PARTIAL / NOT_APPLIED) nhưng chưa chiếu lên việc (crash giữa ghi sổ và cập
      // nhật việc): CHIẾU LẠI từ receipt cuối, tuyệt đối không replay tác động. Đứng trước nhánh "duyệt chưa rõ".
      const e = t.effect;
      if (!interrupted && e && e.projected === false && TERMINAL_EFFECT.has(e.state)) {
        Object.assign(t, { autoPending: false, effectInFlight: false });
        if (r) for (const s of r.steps || []) if (s.status === 'running') s.status = 'stopped';
        this.project(t, e, { live: false });
        T.addUpdate(t, `Sau khởi động lại: chiếu lại kết quả đã ghi trong sổ hiệu ứng (${e.state}), không chạy lại tác động.`);
        continue;
      }
      // v5.4.4: sổ hiệu ứng còn DISPATCHED (duyệt tay hay tự merge) = có thể đã có tác dụng: UNKNOWN, không hỏi lại, không chạy lại.
      if (interrupted || this.broker.locked(t)) {
        if (t.effect) t.effect.projected = true;
        t.question = null;
        t.state = 'stopped';
        t.blocked = { code: 'effect_unknown', reason: 'Server khởi động lại khi tác động đang chạy; kết quả chưa xác định. Bấm Đối soát để kiểm repo/remote.' };
        t.outcome = 'unknown';
        if (r) { r.status = 'unknown'; for (const s of r.steps || []) if (s.status === 'running') s.status = 'stopped'; }
        Object.assign(t, { autoPending: false, effectInFlight: false });
        continue;
      }
      if (t.approvalInDoubt || t.question?.consumed) {
        if (!t.approvalInDoubt) {
          t.approvalInDoubt = { questionId: t.question.id, action: t.question.consumedChoice || 'unknown', recoveredAt: T.nowIso() };
          T.addUpdate(t, 'Server khởi động lại khi lần duyệt đã dùng; kết quả chưa xác định. Giữ nhánh, kiểm tra repo/remote trước khi giao việc mới.');
        }
        t.question = null;
        t.state = 'stopped';
        t.blocked = { code: 'approval_in_doubt', reason: 'Lần duyệt trước có kết quả chưa xác định; không thực hiện lại.' };
        t.outcome = 'unknown'; // v5.4: không rõ kết quả khác hẳn xong/lỗi; việc phụ thuộc không chạy tiếp
        if (r) { r.status = 'stopped'; for (const s of r.steps || []) if (s.status === 'running') s.status = 'stopped'; }
        Object.assign(t, { autoPending: false, effectInFlight: false });
        continue;
      }
      if (r && ['pending_start', 'planning', 'running'].includes(r.status)) {
        r.status = 'stopped';
        for (const s of r.steps) if (s.status === 'running') s.status = 'stopped';
        t.state = 'stopped';
        t.question = null;
        T.addUpdate(t, 'Server khởi động lại giữa chừng; bấm Chạy tiếp để làm tiếp.');
      }
      if (t.autoPending || t.effectInFlight) Object.assign(t, { autoPending: false, effectInFlight: false });
      if (r && r.status === 'await_merge' && t.question?.kind !== 'merge') { this.askMerge(t); T.addUpdate(t, 'Sau khởi động lại: chờ bạn quyết merge.'); }
    }
  }
}

module.exports = { Worker, actionOf, autoMergeOk };

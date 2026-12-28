'use strict';
// Test hồi quy v5.4 (goal orchestration): mỗi bất biến một test, có test ÂM. Không gọi LLM, không mạng ngoài (gh giả).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const T = require('../core/tasks');
const TS = require('../core/taskspec');
const gate = require('../core/gate');
const adapters = require('../core/adapters');
const { Worker } = require('../core/worker');
const { Goals } = require('../core/goals');
const { Memory } = require('../core/memory');
const { GitHubBroker, slugFromRemote } = require('../core/broker');
const { CiWatch } = require('../core/watch');
const E = require('../orchestrator');
const { git, makeRepo, boot, until, sleep, OPT, tmp } = require('../testlib/e2e');

// ---------- 1. Ý định + TaskSpec ----------
test('v5.4 ý định: đọc/sửa/nghiên cứu/theo dõi/mục tiêu; mơ hồ KHÔNG BAO GIỜ thành sửa code', () => {
  const cases = [
    ['?vì sao lỗi', 'read'], ['/ask x', 'read'], ['/fix lỗi y', 'fix'], ['/work làm z', 'work'], ['/research a', 'research'], ['/watch CI', 'watch'], ['/goal a', 'goal'],
    // v5.4.2 (bạn chốt: mặc định chỉ đọc): động từ sửa không có /work, /fix chỉ là đọc.
    ['sửa lỗi đăng nhập', 'read'], ['Fix the login bug', 'read'], ['thêm test cho parser', 'read'],
    ['tại sao build chậm', 'read'], ['giải thích hàm foo', 'read'], ['what does foo do', 'read'], ['foo chạy thế nào?', 'read'],
    ['nghiên cứu cách cache', 'research'], ['theo dõi CI nhánh main', 'watch'],
    ['Sửa repo:\n1. sửa add\n2. thêm README', 'read'], ['/work Sửa repo:\n1. sửa add\n2. thêm README', 'goal'],
    ['làm X', 'read'], ['Việc A', 'read'], ['repo này', 'read'], ['', 'read'],
  ];
  for (const [text, want] of cases) assert.equal(TS.classify(text).intent, want, text);
  for (const t of ['làm X', 'Việc A', 'xử lý cái này']) assert.ok(!['work', 'fix', 'goal'].includes(TS.classify(t).intent), `mơ hồ không được là sửa: ${t}`);
  assert.equal(TS.classify('/fixture abc').edit, false, '/fix phải là cả từ');
  assert.equal(TS.classify('theo dõi CI rồi sửa lỗi').edit, false, 'v5.4.2: không có lệnh rõ thì không sửa (theo dõi là chỉ đọc)');
  assert.equal(TS.classify('/work Sửa repo:\n1. a\n2. b').edit, true); assert.equal(TS.classify('/goal 1. sửa a\n2. sửa b').edit, false, '/goal là mục tiêu chỉ đọc');
});

test('v5.4 TaskSpec: mục tiêu, phạm vi (đường dẫn), ràng buộc, tiêu chí nghiệm thu, artifact; việc đọc không có artifact sửa; không chứa quyền', () => {
  const s = TS.buildSpec({ text: 'Sửa lỗi trong src/auth/login.js. Không được sửa test. Tiêu chí: test login phải pass.', intent: 'work', repoId: 'repo_a' });
  assert.deepEqual(s.scope, { repoId: 'repo_a', paths: ['src/auth/login.js'] });
  assert.ok(s.constraints.some((c) => /Không được sửa test/.test(c)));
  assert.ok(s.acceptance.some((c) => /phải pass/.test(c)) && s.acceptance.some((c) => /ACCEPT/.test(c)));
  assert.deepEqual(s.artifacts, ['branch', 'diff', 'test_log', 'review']);
  const r = TS.buildSpec({ text: 'giải thích login.js', intent: 'read' });
  assert.deepEqual(r.artifacts, ['answer']); assert.ok(!r.acceptance.some((c) => /ACCEPT/.test(c)));
  for (const k of ['allow', 'mode', 'rules', 'permissions']) assert.ok(!(k in s), `TaskSpec không mang quyền: ${k}`);
});

test('v5.4 chia mục tiêu: mỗi dòng liệt kê một việc; "(sau N)" là phụ thuộc; không phụ thuộc vòng hay tới việc sau', () => {
  const kids = TS.splitGoal('Mục tiêu:\n1. sửa A\n2. sửa B (sau 1)\n3. sửa C (sau 3)\n4. sửa D (sau 1, 2, 9)\n- sửa E');
  assert.deepEqual(kids.map((k) => k.text), ['sửa A', 'sửa B', 'sửa C', 'sửa D', 'sửa E']);
  assert.deepEqual(kids.map((k) => k.deps), [[], [0], [], [0, 1], []]);
});

// ---------- 3. Hợp đồng bằng chứng ----------
test('v5.4 kết luận reviewer: chỉ "VERDICT: ACCEPT|REJECT|UNKNOWN" có cấu trúc; thiếu, mâu thuẫn hay lời nói khác đều là UNKNOWN', () => {
  assert.equal(E.parseVerdict('ok\nVERDICT: ACCEPT').verdict, 'ACCEPT');
  assert.equal(E.parseVerdict('verdict: reject').verdict, 'REJECT');
  assert.equal(E.parseVerdict('LGTM, nên merge').verdict, 'UNKNOWN');
  assert.equal(E.parseVerdict('VERDICT: ACCEPT\nVERDICT: REJECT').verdict, 'UNKNOWN');
  assert.equal(E.parseVerdict('Tôi nghĩ VERDICT: ACCEPT là được').verdict, 'UNKNOWN', 'phải là một dòng riêng');
  assert.equal(E.parseVerdict('VERDICT: APPROVE').verdict, 'UNKNOWN');
  assert.equal(E.parseVerdict('').verdict, 'UNKNOWN');
});

function wworld(evidence) {
  const dir = tmp('od54-');
  const w = { calls: { merge: 0 }, journal: [] };
  const orchestrator = { busy: new Map(), stoppers: new Map(), idle: () => Promise.resolve(), onRunUpdate: () => {}, stopRun() {}, openPr: () => Promise.resolve(), resume() {} };
  const engine = { isGitRepo: () => true, worktreeTree: () => 'TREE', mergeRun: () => { w.calls.merge++; }, cleanupWorktree: () => {} };
  const gitx = { inspect: (cwd) => ({ cwd, identity: 'ID1', branch: 'main' }), headOf: () => 'B' }; // v5.4.2: nhánh đích đúng commit gốc đã test (B)
  const repo = { id: 'repo_a', name: 'a', cwd: dir, trust: 'trusted' };
  const task = Object.assign(T.newTask({ objective: 'x', repoId: 'repo_a', baseBranch: 'main' }), { repoCwd: dir, repoIdentity: 'ID1' });
  task.run = { id: 'run_1', taskId: task.id, status: 'await_merge', repoCwd: dir, baseBranch: 'main', baseSha: 'B', branchName: 'od/x', worktreePath: dir, useWorktree: true, steps: [], notes: [], evidence, reviewedTree: 'TREE', reviewedCommit: 'C' };
  w.worker = new Worker({ orchestrator, engine, git: gitx, getRepo: () => repo, getRules: () => [{ class: 'shared', mode: 'allow' }], getTask: () => task, journal: { append: (e) => w.journal.push(e) }, onChange() {}, trustOk: () => true });
  Object.assign(w, { task, repo });
  return w;
}
const full = (o = {}) => T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'npm test', exit: 0, tree: 'TREE', base: 'B', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'TREE', commit: 'C', ...o }); // v5.4.3: đủ phần // v5.4.1: niêm phong

test('v5.4 bằng chứng: REJECT hoặc bằng chứng lệch tree/commit gốc -> không có Merge/PR, chọn ép cũng bị từ chối; UNKNOWN/mock không tự merge', async () => {
  for (const [name, ev, code] of [['REJECT', full({ verdict: 'REJECT', reasons: ['thiếu xử lý lỗi'] }), 'review_rejected'], ['test trên tree khác', full({ test: { command: 'npm test', exit: 0, tree: 'OTHER', base: 'B', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' } }), 'stale_evidence'], ['commit gốc khác', full({ test: { command: 'npm test', exit: 0, tree: 'TREE', base: 'X', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' } }), 'stale_evidence']]) {
    const w = wworld(ev);
    w.worker.askMerge(w.task);
    assert.ok(!w.task.question.options.some((o) => ['merge', 'pr'].includes(o.id)), `${name}: không có Merge/PR`);
    assert.equal(w.task.question.evidenceBlock, code);
    for (const choice of ['merge', 'pr']) assert.equal((await w.worker.answer(w.task, { questionId: w.task.question.id, choice })).body.code, code, `${name}: ${choice}`);
    // Đi thẳng vào effect (vd tự merge) cũng bị chặn.
    assert.equal((await w.worker.effect(w.task, 'merge', { tree: 'TREE', targetHead: 'HEAD1' }, 'agent')).body.code, code);
    assert.equal(w.calls.merge, 0, name);
  }
  for (const [name, ev] of [['UNKNOWN', full({ verdict: 'UNKNOWN' })], ['mock', full({ mock: true })], ['chỉ exit 0 của review (bằng chứng cũ)', { tested: true, reviewOk: true, mock: false }], ['không có test', full({ tested: false, test: null })]]) {
    assert.equal(T.autoEvidenceOk({ evidence: ev, reviewedTree: 'TREE', baseSha: 'B' }), false, name);
  }
  assert.equal(T.autoEvidenceOk({ evidence: full(), reviewedTree: 'TREE', reviewedCommit: 'C', baseSha: 'B' }), true);
  // v5.4.1 (audit P1, đổi hợp đồng): UNKNOWN không còn Merge/PR (trước: còn Merge, chỉ không đề xuất).
  const u = wworld(full({ verdict: 'UNKNOWN' })); u.worker.askMerge(u.task);
  assert.ok(!u.task.question.options.some((o) => ['merge', 'pr'].includes(o.id))); assert.equal(u.task.question.evidenceBlock, 'review_unknown');
});

test('v5.4 không tự chuyển provider hay mô phỏng: agent bạn chọn mà không có -> lỗi; không có agent nào -> lỗi; mock chỉ khi chọn rõ', () => {
  const o = new E.Orchestrator({ agents: [{ id: 'codex', installed: true }], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput() {}, onNotify() {} });
  assert.throws(() => o.resolveAgent('claude'), /không tự chuyển/);
  assert.equal(o.resolveAgent('auto'), 'codex');
  assert.equal(o.resolveAgent('mock'), 'mock');
  const none = new E.Orchestrator({ agents: [], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput() {}, onNotify() {} });
  assert.throws(() => none.resolveAgent('auto'), /không tự chạy mô phỏng/);
  const r = adapters.route({ roles: { coder: 'claude', reviewer: 'api:gone' }, defaultAgent: 'auto' }, { installed: (id) => id === 'codex', getConnection: () => null });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /coder: backend "claude" không có/.test(p)) && r.problems.some((p) => /reviewer: backend "api:gone"/.test(p)));
  const ok = adapters.route({ roles: {}, defaultAgent: 'auto' }, { installed: (id) => id === 'codex' });
  assert.equal(ok.ok, true); assert.equal(ok.routes.reviewer.capability, 'review'); assert.equal(ok.sameReviewer, true, 'cùng backend thì được đánh dấu');
});

// ---------- 2. Điều phối bền ----------
function gworld() {
  const tasks = []; const started = [];
  const worker = { isPaused: () => false, getRepo: () => ({ cwd: '/r' }), start: (t) => { started.push(t.id); t.state = 'working'; } };
  const goals = new Goals({ getTasks: () => tasks, getTask: (id) => tasks.find((t) => t.id === id), worker, onChange() {}, journal: null, git: GITOK });
  const parent = Object.assign(T.newTask({ objective: 'g', kind: 'goal', repoId: 'r' }), { spec: TS.buildSpec({ text: 'g. Không được sửa CI.', intent: 'goal' }) });
  tasks.push(parent);
  const make = (o) => { const t = T.newTask({ objective: o.objective, kind: o.kind, repoId: 'r', parentId: o.parentId, state: o.state, title: o.title }); tasks.push(t); return t; };
  return { tasks, started, goals, parent, make, kid: (i) => tasks.find((t) => t.id === parent.children[i]) };
}
// v5.4.1: phụ thuộc cần artifact: "xong" trong fixture = đã merge, commit merge nằm trong nhánh gốc (GITOK).
const GITOK = { headOf: () => 'f'.repeat(40), isAncestor: () => true };
const finish = (t, outcome) => Object.assign(t, { state: outcome === 'done' || outcome === 'cancelled' || outcome === 'failed' ? 'done' : 'stopped', outcome }, outcome === 'done' ? { artifact: { kind: 'merge', baseBranch: 'main', sha: 'e'.repeat(40) } } : {});

test('v5.4 mục tiêu: việc con độc lập chạy song song; việc chờ duyệt KHÔNG chặn việc độc lập; phụ thuộc chỉ thoả khi việc kia DONE', () => {
  const g = gworld();
  g.goals.plan(g.parent, TS.splitGoal('1. sửa A\n2. sửa B\n3. sửa C (sau 1)'), g.make);
  assert.ok(g.kid(0).spec.constraints.some((c) => /Không được sửa CI/.test(c)), 'ràng buộc của mục tiêu đi xuống việc con');
  g.goals.tick();
  assert.deepEqual(g.started, [g.kid(0).id, g.kid(1).id], 'A và B chạy, C chờ A');
  assert.equal(g.kid(2).state, 'queued');
  g.kid(0).state = 'needs_you'; g.goals.tick();
  assert.equal(g.parent.state, 'working'); assert.deepEqual(g.parent.waitingOn, [g.kid(0).id]);
  finish(g.kid(1), 'done'); g.goals.tick();
  assert.equal(g.kid(2).state, 'queued', 'B xong không mở khoá C');
  finish(g.kid(0), 'done'); g.goals.tick();
  assert.equal(g.started.at(-1), g.kid(2).id, 'A xong thì C chạy');
  finish(g.kid(2), 'done'); g.goals.tick();
  assert.equal(g.parent.state, 'done'); assert.equal(g.parent.outcome, 'done');
});

test('v5.4 kết cục khác DONE: phụ thuộc failed/cancelled/blocked/unknown -> việc sau bị chặn; việc cha không bao giờ "done" khi còn kết cục khác; ngân sách bạn đặt', () => {
  for (const bad of ['failed', 'cancelled', 'blocked', 'unknown']) {
    const g = gworld();
    g.goals.plan(g.parent, TS.splitGoal('1. A\n2. B (sau 1)'), g.make);
    g.goals.tick(); finish(g.kid(0), bad); g.goals.tick();
    assert.equal(g.kid(1).outcome, 'blocked', bad); assert.equal(g.kid(1).blocked.code, 'dependency_not_done');
    assert.equal(g.started.length, 1, `${bad}: B không chạy`);
    assert.notEqual(g.parent.outcome, 'done', bad); assert.equal(g.parent.state, 'stopped');
    if (bad === 'unknown') assert.equal(g.parent.outcome, 'unknown', 'không rõ kết quả nổi lên việc cha');
  }
  const b = gworld(); b.parent.budget = { maxRuns: 1 };
  b.goals.plan(b.parent, TS.splitGoal('1. A\n2. B (sau 1)'), b.make);
  b.goals.tick(); b.kid(0).attempts = [{ n: 1 }]; finish(b.kid(0), 'done'); b.goals.tick();
  assert.equal(b.kid(1).blocked.code, 'budget_exhausted');
  const n = gworld(); n.goals.plan(n.parent, TS.splitGoal('1. A\n2. B'), n.make); n.goals.tick();
  assert.equal(n.goals.budgetLeft(n.parent), Infinity, 'không đặt ngân sách thì không có số mặc định');
});

test('v5.4 khởi động lại: việc con đang chờ được đánh giá lại; việc đã dừng (Worker.recover) hay không rõ kết quả không tự chạy lại', () => {
  const g = gworld();
  g.goals.plan(g.parent, TS.splitGoal('1. A\n2. B (sau 1)\n3. C'), g.make);
  g.goals.tick();
  Object.assign(g.kid(2), { state: 'stopped', blocked: { code: 'approval_in_doubt' }, outcome: 'unknown' }); // C dừng vì không rõ kết quả
  const disk = JSON.parse(JSON.stringify(g.tasks));
  const started = [];
  const g2 = new Goals({ getTasks: () => disk, getTask: (id) => disk.find((t) => t.id === id), worker: { isPaused: () => false, getRepo: () => ({ cwd: '/r' }), start: (t) => { started.push(t.id); t.state = 'working'; } }, onChange() {}, git: GITOK });
  g2.tick();
  assert.deepEqual(started, [], 'không chạy lại gì: A đang chạy dở (recover sẽ dừng), C không rõ kết quả, B chờ A');
  // A bị Worker.recover dừng (stopped, chưa có kết cục): B vẫn chờ, không coi "đã dừng" là xong.
  Object.assign(disk.find((t) => t.id === g.parent.children[0]), { state: 'stopped', outcome: null, blocked: null });
  g2.tick();
  assert.deepEqual(started, [], 'việc phụ thuộc đã dừng (chưa xong) không mở khoá việc sau');
  assert.equal(disk.find((t) => t.id === g.parent.children[1]).state, 'queued');
  const a = disk.find((t) => t.id === g.parent.children[0]); finish(a, 'done'); g2.tick();
  assert.deepEqual(started, [g.parent.children[1]], 'A xong thì B chạy; C vẫn đứng');
});

// ---------- 4/5. Broker, theo dõi CI, trí nhớ theo project ----------
test('v5.4 broker GitHub: chỉ GET, đường dẫn tự dựng, slug/sha được kiểm; không phải github.com thì không đoán; log được lọc bí mật', async () => {
  for (const [u, want] of [['https://github.com/acme/demo.git', 'acme/demo'], ['git@github.com:acme/demo.git', 'acme/demo'], ['ssh://git@github.com/acme/demo', 'acme/demo'], ['https://x:tok@github.com/acme/demo', 'acme/demo'], ['https://gitlab.com/acme/demo', null], ['https://github.com/acme/demo/../../x', null], ['', null]]) assert.equal(slugFromRemote(u), want, u);
  const calls = [];
  const b = new GitHubBroker({ runner: async (args) => { calls.push(args); return { code: 0, stdout: args.at(-1).includes('/logs') ? 'boom token=ghp_abcdefghijklmnopqrstuvwxyz0123456789\nend' : JSON.stringify({ check_runs: [{ id: 7, name: 'ci', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/acme/demo/runs/7' }] }) }; } });
  const sha = 'a'.repeat(40);
  assert.deepEqual(await b.checks('acme/demo', sha), [{ id: 7, name: 'ci', status: 'completed', conclusion: 'failure', url: 'https://github.com/acme/demo/runs/7' }]);
  assert.ok(!(await b.jobLog('acme/demo', 7)).includes('ghp_abcdefghij'), 'bí mật trong log bị lọc');
  for (const a of calls) { assert.equal(a[0], 'api'); assert.deepEqual(a.slice(1, 3), ['-X', 'GET']); }
  await assert.rejects(b.checks('acme/demo; rm -rf /', sha), /không hợp lệ/);
  await assert.rejects(b.checks('acme/demo', 'HEAD'), /không hợp lệ/);
  await assert.rejects(b.get('repos/acme/demo/../../user'), /không hợp lệ/);
  assert.ok(!Object.getOwnPropertyNames(GitHubBroker.prototype).some((m) => /post|put|patch|delete|push|create|merge|comment/i.test(m)), 'broker không có hàm ghi');
});

function cworld({ autofix = false } = {}) {
  const shas = { main: 'a'.repeat(40) };
  const checks = {};
  const created = []; const memory = new Memory({}); const store = {};
  const repo = { id: 'repo_a', name: 'demo', cwd: '/x', ciAutofix: autofix };
  const watchTask = Object.assign(T.newTask({ objective: 'theo dõi CI', kind: 'ask', repoId: 'repo_a', baseBranch: 'main' }));
  const tasks = [watchTask];
  const broker = { branchHead: async () => shas.main, checks: async (slug, sha) => checks[sha] || [], jobLog: async () => 'Error: expected 5 got -1' }; // v5.4.1: SHA lấy từ remote (fixture: remote = local)
  const worker = { isPaused: () => false, getTask: (id) => tasks.find((t) => t.id === id), start: (t) => { t.started = true; } };
  const w = new CiWatch({ broker, git: { remoteUrl: () => 'https://github.com/acme/demo.git', headOf: (c, b) => shas[b], inspect: () => ({ branch: 'main' }) }, getRepo: () => repo, store, memory, createTask: (o) => { const t = T.newTask({ objective: o.objective, kind: o.kind, repoId: o.repo.id, origin: o.origin, title: o.title }); created.push(t); tasks.push(t); return t; }, worker, onChange() {} });
  store.watches = { [watchTask.id]: { repoId: 'repo_a', branch: 'main', taskId: watchTask.id } };
  return { w, shas, checks, created, memory, store, repo };
}
const run = (name, conclusion) => ({ id: 1, name, status: 'completed', conclusion, url: 'https://github.com/acme/demo/runs/1' });

test('v5.4 theo dõi CI theo SHA: cùng lỗi cùng SHA chỉ một tín hiệu; SHA mới đóng tín hiệu cũ; xanh lại thì đóng; trí nhớ có nguồn/thời điểm/link và không thành quyền', async () => {
  const c = cworld();
  const s1 = c.shas.main;
  c.checks[s1] = [run('test', 'failure'), run('lint', 'success')];
  assert.equal((await c.w.poll())[0].opened.length, 1);
  assert.equal((await c.w.poll())[0].opened.length, 0, 'dedup');
  assert.equal(Object.keys(c.store.signals).length, 1);
  const blockers = c.memory.notes('repo_a').filter((n) => n.kind === 'blocker');
  assert.equal(blockers.length, 1); assert.equal(blockers[0].source, 'ci'); assert.ok(blockers[0].at && blockers[0].links[0].startsWith('https://github.com/'));
  c.checks[s1] = [run('test', 'success')];
  const p = (await c.w.poll())[0]; assert.equal(p.closed.length, 1); assert.equal(Object.values(c.store.signals)[0].why, 'passed');
  // Lỗi mới trên SHA mới; rồi SHA mới hơn thay thế -> đóng (superseded).
  c.shas.main = 'b'.repeat(40); c.checks[c.shas.main] = [run('test', 'failure')]; await c.w.poll();
  c.shas.main = 'c'.repeat(40); c.checks[c.shas.main] = []; const q = (await c.w.poll())[0];
  assert.equal(q.closed.length, 1); assert.equal(c.store.signals[`repo_a|${'b'.repeat(40)}|test`].why, 'superseded');
  assert.equal(c.created.length, 0, 'không bật tự sửa thì không mở việc sửa');
  // Trí nhớ không phải quyền: Gate chỉ đọc luật.
  const t = T.newTask({ objective: 'x', repoId: 'repo_a', origin: 'checkin' });
  assert.equal(gate.decide({ action: 'work', task: t, rules: [] }).decision, 'review');
});

test('v5.4 tự sửa CI chỉ khi bạn bật ciAutofix: mở MỘT việc (origin ci) với log là dữ liệu trích dẫn; việc đó không bao giờ tự merge hay tạo PR', async () => {
  const c = cworld({ autofix: true });
  c.checks[c.shas.main] = [run('test', 'failure')];
  await c.w.poll(); await c.w.poll();
  assert.equal(c.created.length, 1, 'một tín hiệu, một việc');
  const fix = c.created[0];
  assert.equal(fix.origin, 'ci'); assert.ok(fix.started); assert.match(fix.objective, /dữ liệu trích dẫn/); assert.match(fix.objective, /expected 5 got -1/);
  for (const a of ['merge', 'pr', 'discard', 'work_in_place']) assert.equal(gate.decide({ action: a, task: fix, by: 'agent', rules: [{ class: 'shared', mode: 'allow' }] }).decision, 'review', a);
  assert.equal(gate.decide({ action: 'work', task: fix, by: 'agent', rules: [] }).decision, 'pass', 'được sửa trong nhánh riêng và chạy test');
});

// ---------- Nghiệm thu end-to-end ----------
function fixtureRepo() {
  const d = makeRepo();
  fs.writeFileSync(path.join(d, 'calc.js'), 'module.exports.add = (a, b) => (a < 0 || b < 0 ? Math.abs(a) + Math.abs(b) : a + b);\n');
  fs.writeFileSync(path.join(d, 'test.js'), "require('assert').strictEqual(require('./calc').add(2, 3), 5);\n");
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'calc');
  return d;
}

test('v5.4 nghiệm thu: mục tiêu sửa lỗi repo thử -> tự chia việc, writer + reviewer độc lập, test thật; REJECT chặn merge; việc khác chạy tiếp khi một việc chờ duyệt; sập/khởi động lại không chạy lại gì', { ...OPT, timeout: 120000 }, async () => {
  const repo = fixtureRepo();
  const s = await boot();
  await s.repo({ cwd: repo, testCmd: `${process.execPath} test.js` });
  const r = await s.say('/work Sửa lỗi cộng số âm trong repo thử:\n1. Sửa hàm add trong calc.js FIXCALC\n2. Sửa README REJECTME\n3. Cập nhật tài liệu SLOW (sau 1)');
  assert.equal(r.status, 200, r.text);
  const parentId = r.json.taskId;
  const kids = async () => { const st = await s.state(); const p = st.tasks.find((t) => t.id === parentId); return p.children.map((id) => st.tasks.find((t) => t.id === id)); };
  assert.equal((await kids()).length, 3);
  // Việc 1 và 2 độc lập: cả hai tới câu hỏi merge; việc 3 chờ việc 1.
  await until(async () => (await kids()).slice(0, 2).every((k) => k.state === 'needs_you'), 'việc 1 và 2 chờ bạn', 60000);
  let [k1, k2, k3] = await kids();
  assert.equal(k3.state, 'queued', 'việc 3 chờ việc 1 (đang chờ duyệt) dù việc 2 xong phần của nó');
  assert.equal(k1.evidence.verdict, 'ACCEPT'); assert.equal(k1.evidence.test.exit, 0); assert.ok(k1.evidence.test.command.includes('test.js'));
  assert.equal(k1.evidence.test.tree, k1.evidence.reviewTree, 'test và review trên cùng tree');
  assert.equal(k2.evidence.verdict, 'REJECT');
  assert.ok(!k2.question.options.some((o) => o.id === 'merge'), 'REJECT: không có Merge');
  assert.equal((await s.answer(k2, 'merge')).json.code, 'review_rejected');
  // Duyệt việc 1 -> merge vào repo; việc 3 mở khoá và chạy.
  const m1 = await s.answer(k1, 'merge'); assert.equal(m1.status, 200, m1.text);
  await until(async () => (await kids())[2].state === 'working', 'việc 3 chạy sau khi việc 1 xong', 30000);
  assert.match(fs.readFileSync(path.join(repo, 'calc.js'), 'utf8'), /a \+ b;/, 'lỗi đã sửa trong repo');
  execFileSync(process.execPath, ['test.js'], { cwd: repo });
  // Huỷ việc 2 (REJECT): kết cục cancelled, không phải done.
  [k1, k2] = await kids();
  // v5.4.2: việc 1 đã merge làm nhánh đích đi tiếp -> lần duyệt đang chờ của việc 2 hết hiệu lực, hỏi lại bằng câu mới.
  const d0 = await s.answer(k2, 'discard'); assert.equal(d0.json.code, 'approval_invalidated', d0.text);
  assert.equal((await s.answer({ ...k2, question: d0.json.question }, 'discard')).status, 200);
  await until(async () => (await kids())[1].outcome === 'cancelled', 'việc 2 cancelled');
  // Sập khi việc 3 đang chạy; khởi động lại: việc 3 dừng, không tự chạy lại; merge của việc 1 không lặp.
  const merges = () => git(repo, 'log', '--oneline', '--merges').split('\n').filter(Boolean).length + git(repo, 'log', '--oneline').split('\n').length;
  const before = merges();
  s.hardKill();
  await until(() => { try { process.kill(s.pid, 0); return false; } catch { return true; } }, 'server đã chết');
  await sleep(300);
  const s2 = await boot({ dir: s.dir });
  const st = await s2.state();
  const p2 = st.tasks.find((t) => t.id === parentId); const c3 = st.tasks.find((t) => t.id === p2.children[2]);
  assert.equal(c3.state, 'stopped', 'việc đang chạy lúc sập -> dừng, chờ bạn');
  assert.notEqual(p2.outcome, 'done'); assert.notEqual(p2.state, 'done', 'mục tiêu chưa xong');
  await sleep(1500);
  assert.equal((await s2.state()).tasks.find((t) => t.id === p2.children[2]).state, 'stopped', 'không tự chạy lại');
  assert.equal(merges(), before, 'không merge lặp');
  assert.equal(st.tasks.find((t) => t.id === p2.children[0]).outcome, 'done');
  assert.equal(st.tasks.find((t) => t.id === p2.children[1]).outcome, 'cancelled');
});

test('v5.4 ý định mơ hồ (e2e, cập nhật v5.4.2: mặc định chỉ đọc): lời không có lệnh rõ chỉ được trả lời, không tạo nhánh; muốn sửa phải gõ /work', OPT, async () => {
  const repo = makeRepo();
  const s = await boot(); await s.repo({ cwd: repo });
  const r = await s.say('Việc kiểm tra cái này');
  const done = await s.wait(r.json.taskId, ['done', 'needs_you', 'stopped']);
  assert.equal(done.kind, 'ask'); assert.equal(done.state, 'done');
  assert.equal(git(repo, 'branch', '--list', 'od/*'), '', 'không tạo nhánh sửa');
  const d2 = await s.wait((await s.say('Sửa lỗi cộng số âm FIXCALC')).json.taskId, ['done', 'needs_you', 'stopped']);
  assert.equal(d2.kind, 'ask', 'câu có động từ sửa nhưng không có /work: chỉ đọc'); assert.equal(git(repo, 'branch', '--list', 'od/*'), '');
});

test('v5.4 theo dõi CI (e2e, gh giả qua broker của server): /watch mở tín hiệu theo SHA, quét lại không trùng; trí nhớ dự án có ghi chú', OPT, async () => {
  const repo = makeRepo(); git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git');
  const sha = git(repo, 'rev-parse', 'HEAD');
  const fake = path.join(tmp('od54-gh-'), 'gh.js');
  fs.writeFileSync(fake, `module.exports = async (args) => ({ code: 0, stdout: args.at(-1).endsWith('/branches/main') ? JSON.stringify({ commit: { sha: '${sha}' } }) : args.at(-1).includes('${sha}') ? JSON.stringify({ check_runs: [{ id: 9, name: 'test', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/acme/demo/runs/9' }] }) : '{"check_runs":[]}' });\n`);
  const s = await boot({ env: { OD_TEST_GH: fake } });
  await s.repo({ cwd: repo });
  const r = await s.say('theo dõi CI nhánh main');
  await until(async () => Object.keys((await s.req('GET', '/api/ci')).json.signals).length === 1, 'có tín hiệu');
  await s.req('POST', '/api/watch/poll', {});
  const ci = (await s.req('GET', '/api/ci')).json;
  assert.equal(Object.keys(ci.signals).length, 1, 'dedup'); assert.equal(Object.values(ci.signals)[0].sha, sha);
  const notes = (await s.req('GET', '/api/memory/notes')).json.notes;
  assert.ok(notes.some((n) => n.kind === 'blocker' && n.source === 'ci'));
  const t = await s.task(r.json.taskId); assert.equal(t.watch, true);
  const be = (await s.req('GET', '/api/backends')).json;
  assert.ok(be.backends.some((b) => b.id === 'claude' && b.available)); assert.equal(be.repos[0].ok, true);
});

'use strict';
// Hồi quy v5.4.1: mỗi probe trong audit của c44d9d2 một test (đã chạy trên c44d9d2 để xác nhận tái hiện được lỗi).
const { test } = require('node:test');
const assert = require('node:assert');
const T = require('../core/tasks');
const TS = require('../core/taskspec');
const { Worker } = require('../core/worker');
const { Goals } = require('../core/goals');
const { Coordinator } = require('../core/coordinator');
const { Memory } = require('../core/memory');
const { CiWatch } = require('../core/watch');
const E = require('../orchestrator');
const { tmp } = require('../testlib/e2e');

// Thế giới: Worker THẬT + Goals THẬT, engine giả ghi lại mọi lần khởi chạy agent.
function world({ budget = null, git = null } = {}) {
  const dir = tmp('od541-');
  const tasks = []; const calls = { planner: 0, resume: 0, merge: 0 };
  const orchestrator = { busy: new Map(), stoppers: new Map(), idle: () => Promise.resolve(), onRunUpdate: () => {}, stopRun() {}, openPr: () => Promise.resolve(),
    createRun: (ch, goal, kind) => ({ id: T.newId('run'), goal, kind, status: 'pending_start', steps: [], notes: [], repoCwd: dir, baseBranch: 'main', useWorktree: true }),
    startPlanning: () => { calls.planner++; }, startAsk: () => { calls.planner++; }, startFix: () => { calls.planner++; }, startResearch: () => { calls.planner++; }, executePlan: () => { calls.planner++; },
    resume: () => { calls.resume++; } };
  const engine = { isGitRepo: () => true, worktreeTree: () => 'TREE', mergeRun: () => { calls.merge++; }, cleanupWorktree: () => {} };
  const g = git || { inspect: (cwd) => ({ cwd, identity: 'ID1', branch: 'main' }), headOf: () => 'HEAD1', isAncestor: () => false, realDir: () => dir };
  const repo = { id: 'repo_a', name: 'a', cwd: dir, trust: 'trusted' };
  const getTask = (id) => tasks.find((t) => t.id === id);
  let goals = null;
  const worker = new Worker({ orchestrator, engine, git: g, getRepo: () => repo, getRules: () => [], getTask, journal: { append() {} }, onChange() {}, trustOk: () => true, canRun: (t, phase) => goals.gate(t, phase) });
  goals = new Goals({ getTasks: () => tasks, getTask, worker, onChange() {}, journal: null, git: g });
  const parent = Object.assign(T.newTask({ objective: 'g', kind: 'goal', repoId: 'repo_a', baseBranch: 'main' }), { repoCwd: dir, budget, goalEdit: true, grant: { edit: true, by: 'user_command' } }); // v5.4.2: mục tiêu sửa = /work
  tasks.push(parent);
  const make = (o) => { const t = Object.assign(T.newTask({ objective: o.objective, kind: o.kind, repoId: 'repo_a', parentId: o.parentId, state: o.state, title: o.title, baseBranch: 'main' }), { repoCwd: dir }); tasks.push(t); return t; };
  return { tasks, calls, worker, goals, parent, make, repo, dir, kid: (i) => getTask(parent.children[i]) };
}

// ---------- Đợt 1: ý định ----------
test('v5.4.1 P0 follow-up: "#task ?giải thích, không sửa code" sau việc sửa đã xong (hay đang chờ duyệt, đã dừng) KHÔNG mở writer, chỉ mở việc chỉ đọc', async () => {
  for (const state of ['done', 'needs_you', 'stopped']) {
    const tasks = []; const started = []; const answered = []; const resumed = [];
    const repo = { id: 'repo_a', name: 'a', cwd: '/x' };
    const worker = { start: (t) => started.push(t), answer: async (t, a) => { answered.push(a); return { status: 200, body: {} }; }, resume: (t) => resumed.push(t), setQuestion: (t, q) => T.setQuestion(t, q), onChange() {} };
    const c = new Coordinator({ getRepos: () => [repo], getSettings: () => ({}), getTask: (id) => tasks.find((t) => t.id === id), addTask: (t) => tasks.push(t), worker, git: { inspect: () => ({ cwd: '/x', identity: 'I', branch: 'main' }) } });
    const w = Object.assign(T.newTask({ objective: 'sửa lỗi A', kind: 'work', repoId: 'repo_a', state }), { run: { notes: [] } });
    if (state === 'needs_you') w.question = { id: 'q1', kind: 'merge', options: [{ id: 'revise' }, { id: 'merge' }] };
    tasks.push(w);
    await c.handle(`#${w.id} ?giải thích, không sửa code`);
    assert.deepEqual(answered, [], `${state}: không gửi "sửa tiếp" cho writer`);
    assert.deepEqual(resumed, [], `${state}: không chạy tiếp writer`);
    assert.equal(started.length, 1, state);
    assert.equal(started[0].kind, 'ask', `${state}: việc mới chỉ đọc`);
    assert.equal(started[0].parentId, w.id);
    // v5.4.2 (mặc định chỉ đọc): lời mơ hồ ở follow-up là việc chỉ đọc, writer vẫn không nhận gì.
    await c.handle(`#${w.id} cái này`);
    assert.deepEqual(answered, []); assert.deepEqual(resumed, []);
    assert.equal(started.length, 2, state); assert.equal(started[1].kind, 'ask', `${state}: lời mơ hồ chỉ đọc`);
  }
});

// ---------- Đợt 2: vòng đời, dừng, phụ thuộc ----------
test('v5.4.1 P0 bypass: Resume trực tiếp việc con đang bị chặn vì phụ thuộc không khởi chạy planner; mọi đường chạy đều qua cổng của mục tiêu', async () => {
  const w = world();
  w.goals.plan(w.parent, TS.splitGoal('1. sửa A\n2. sửa B (sau 1)'), w.make);
  w.goals.tick();
  const a = w.kid(0); const b = w.kid(1);
  Object.assign(a, { state: 'done', outcome: 'failed' }); w.goals.tick();
  assert.equal(b.blocked?.code, 'dependency_not_done');
  const before = w.calls.planner;
  assert.throws(() => w.worker.resume(b, 'cứ chạy'), (e) => e.code === 'dependency_not_done');
  assert.equal(w.calls.planner, before, 'không planner nào chạy');
  // Việc còn đang chờ phụ thuộc (queued) cũng không chạy được bằng start trực tiếp.
  const w2 = world(); w2.goals.plan(w2.parent, TS.splitGoal('1. A\n2. B (sau 1)'), w2.make); w2.goals.tick();
  const b2 = w2.kid(1); const n = w2.calls.planner;
  w2.worker.start(b2);
  assert.equal(w2.calls.planner, n, 'phụ thuộc chưa xong: không chạy'); assert.equal(b2.state, 'queued', 'vẫn chờ, không bị đánh dấu thất bại');
});

test('v5.4.1 P0 ngân sách: retry/sửa tiếp/resume không vượt ngân sách bạn đặt cho mục tiêu', async () => {
  const w = world({ budget: { maxRuns: 1 } });
  w.goals.plan(w.parent, TS.splitGoal('1. sửa A'), w.make);
  w.goals.tick();
  const a = w.kid(0);
  assert.equal(a.attempts.length, 1, 'đã dùng 1 lần chạy');
  a.run.status = 'failed'; a.state = 'needs_you';
  w.worker.setQuestion(a, T.failedQuestion(a.run));
  const resumes = w.calls.resume;
  for (const choice of ['retry', 'revise']) {
    const r = await w.worker.answer(a, { questionId: a.question.id, choice, note: 'thử lại' });
    assert.equal(r.body.code, 'budget_exhausted', choice);
  }
  assert.equal(w.calls.resume, resumes, 'không chạy lại');
  Object.assign(a, { state: 'stopped', question: null });
  assert.throws(() => w.worker.resume(a, ''), (e) => e.code === 'budget_exhausted');
});

test('v5.4.1 P1 phụ thuộc cần artifact đã vào nhánh gốc: việc A "xong" bằng PR chưa có trong nhánh gốc không mở khoá B; commit có trong nhánh gốc mới mở khoá; xong mà không có artifact thì chặn', () => {
  const heads = { main: 'BASE0' }; const anc = new Set();
  const git = { inspect: (cwd) => ({ cwd, identity: 'ID1', branch: 'main' }), headOf: (c, b) => heads[b], isAncestor: (c, x, y) => anc.has(`${x}<${y}`) || x === y, realDir: (d) => d };
  for (const kind of ['pr', 'merge']) {
    heads.main = 'BASE0'; anc.clear();
    const w = world({ git });
    w.goals.plan(w.parent, TS.splitGoal('1. sửa A\n2. sửa B (sau 1)'), w.make);
    w.goals.tick();
    Object.assign(w.kid(0), { state: 'done', outcome: 'done', artifact: { kind, baseBranch: 'main', sha: 'C1' } });
    const n = w.calls.planner; w.goals.tick();
    assert.equal(w.calls.planner, n, `${kind}: commit chưa có trong nhánh gốc, B không chạy trên base cũ`);
    assert.equal(w.kid(1).state, 'queued'); assert.equal(w.kid(1).waiting?.code, 'dependency_artifact_pending');
    assert.throws(() => w.worker.resume(Object.assign(w.kid(1), { state: 'stopped' }), ''), (e) => e.code === 'dependency_artifact_pending');
    w.kid(1).state = 'queued';
    heads.main = 'M2'; anc.add('C1<M2'); w.goals.tick();
    assert.equal(w.calls.planner, n + 1, `${kind}: commit có trong nhánh gốc, B chạy`);
  }
  const w3 = world({ git }); w3.goals.plan(w3.parent, TS.splitGoal('1. sửa A\n2. sửa B (sau 1)'), w3.make); w3.goals.tick();
  Object.assign(w3.kid(0), { state: 'done', outcome: 'done' }); w3.goals.tick();
  assert.equal(w3.kid(1).blocked?.code, 'dependency_artifact_missing');
  // Việc chỉ đọc làm phụ thuộc: kết cục done là đủ (không có thay đổi code để chuyển giao).
  const w4 = world({ git }); w4.goals.plan(w4.parent, TS.splitGoal('1. ?giải thích A\n2. sửa B (sau 1)'), w4.make); w4.goals.tick();
  Object.assign(w4.kid(0), { state: 'done', outcome: 'done' }); const n4 = w4.calls.planner; w4.goals.tick();
  assert.equal(w4.calls.planner, n4 + 1);
});

test('v5.4.1 dừng mục tiêu: dừng việc cha huỷ việc con đang chờ (cancelled), dừng việc đang chạy; về sau không việc con nào chạy', () => {
  const w = world();
  w.goals.plan(w.parent, TS.splitGoal('1. A\n2. B (sau 1)\n3. C'), w.make);
  w.goals.tick();
  const stopped = []; w.worker.stop = (t) => { stopped.push(t.id); t.state = 'stopped'; return true; };
  w.goals.stop(w.parent);
  assert.equal(w.kid(1).outcome, 'cancelled'); assert.equal(w.kid(1).state, 'done');
  assert.deepEqual(stopped.sort(), [w.kid(0).id, w.kid(2).id].sort());
  assert.equal(w.parent.outcome, 'cancelled');
  const n = w.calls.planner; w.goals.tick();
  Object.assign(w.kid(0), { state: 'stopped', outcome: null });
  assert.throws(() => w.worker.resume(w.kid(0), ''), (e) => e.code === 'goal_closed');
  assert.equal(w.calls.planner, n);
});

// ---------- Đợt 3: bằng chứng bất biến ----------
test('v5.4.1 P1 VERDICT: chỉ nhận đúng MỘT dòng VERDICT và phải là dòng cuối (không rỗng); ACCEPT ở dòng khác là UNKNOWN', () => {
  assert.equal(E.parseVerdict('Nhận xét\nVERDICT: ACCEPT\n\n').verdict, 'ACCEPT');
  assert.equal(E.parseVerdict('VERDICT: ACCEPT\nNhưng còn lỗi nghiêm trọng, không nên merge.').verdict, 'UNKNOWN');
  assert.equal(E.parseVerdict('VERDICT: ACCEPT\nVERDICT: ACCEPT').verdict, 'UNKNOWN');
  assert.equal(E.parseVerdict('Trích lời: "VERDICT: ACCEPT"\nVERDICT: REJECT').verdict, 'REJECT');
});

function mworld(evidence) {
  const w = world({ git: { inspect: (cwd) => ({ cwd, identity: 'ID1', branch: 'main' }), headOf: () => 'B', isAncestor: () => false, realDir: (d) => d } }); // v5.4.2: nhánh đích đúng commit gốc đã test
  const t = Object.assign(T.newTask({ objective: 'x', repoId: 'repo_a', baseBranch: 'main' }), { repoCwd: w.dir, repoIdentity: 'ID1' });
  t.run = { id: 'run_1', taskId: t.id, status: 'await_merge', repoCwd: w.dir, baseBranch: 'main', baseSha: 'B', branchName: 'od/x', worktreePath: w.dir, useWorktree: true, steps: [], notes: [], evidence, reviewedTree: 'TREE', reviewedCommit: 'C' };
  w.tasks.push(t);
  return { ...w, t };
}
const ev = (o = {}) => T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'npm test', exit: 0, tree: 'TREE', base: 'B', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'TREE', commit: 'C', ...o }); // v5.4.3: đủ phần

test('v5.4.1 P1 UNKNOWN: không có Merge/PR; chọn ép bị từ chối (review_unknown)', async () => {
  const m = mworld(ev({ verdict: 'UNKNOWN' }));
  m.worker.askMerge(m.t);
  assert.ok(!m.t.question.options.some((o) => ['merge', 'pr'].includes(o.id)));
  for (const choice of ['merge', 'pr']) assert.equal((await m.worker.answer(m.t, { questionId: m.t.question.id, choice })).body.code, 'review_unknown', choice);
  assert.equal(m.calls.merge, 0);
});

test('v5.4.1 bằng chứng bất biến: sửa bằng chứng sau khi hỏi (vd REJECT đổi thành ACCEPT trong state) hay thay bằng chứng mới -> câu hỏi cũ không merge được', async () => {
  const m = mworld(ev());
  m.worker.askMerge(m.t);
  const q = m.t.question;
  assert.ok(q.evidenceId && q.evidenceId === m.t.run.evidence.id);
  assert.ok(Object.isFrozen(m.t.run.evidence));
  m.t.run.evidence = { ...m.t.run.evidence, verdict: 'ACCEPT', reasons: ['đã sửa tay trong state'] }; // nội dung đổi, giữ id cũ (vd sửa file state)
  assert.equal((await m.worker.answer(m.t, { questionId: q.id, choice: 'merge' })).body.code, 'stale_evidence');
  const m2 = mworld(ev()); m2.worker.askMerge(m2.t); const q2 = m2.t.question;
  m2.t.run.evidence = ev({ reasons: ['lần review khác'] });
  assert.equal((await m2.worker.answer(m2.t, { questionId: q2.id, choice: 'merge' })).body.code, 'stale_evidence');
  assert.equal(m.calls.merge + m2.calls.merge, 0);
  const ok = mworld(ev()); ok.worker.askMerge(ok.t);
  assert.equal((await ok.worker.answer(ok.t, { questionId: ok.t.question.id, choice: 'merge' })).status, 200, 'bằng chứng nguyên vẹn thì merge được');
});

// ---------- Đợt 4: CI watch + memory ----------
function cworld({ autofix = true } = {}) {
  const state = { localHead: 'L'.repeat(40), remoteHead: 'a'.repeat(40), identity: 'ID1', gen: 0 };
  const repo = { id: 'repo_a', name: 'demo', cwd: '/x', ciAutofix: autofix };
  const checks = {}; const created = []; const memory = new Memory({}); const store = {};
  const watchTask = T.newTask({ objective: 'theo dõi CI', kind: 'ask', repoId: 'repo_a', baseBranch: 'main' });
  const tasks = [watchTask];
  const broker = { calls: [], branchHead: async (slug, br, o = {}) => { broker.calls.push(['head', o.signal]); return state.remoteHead; }, checks: async (slug, sha, o = {}) => { broker.calls.push(['checks', o.signal]); return checks[sha] || []; }, jobLog: async (slug, id, o = {}) => { broker.calls.push(['log', o.signal]); if (state.onLog) state.onLog(o); return 'log'; } };
  const git = { remoteUrl: () => (state.remote || 'https://github.com/acme/demo.git'), headOf: () => (state.localHead), inspect: () => ({ cwd: '/x', identity: state.identity, branch: 'main' }), realDir: () => '/x' };
  const worker = { isPaused: () => false, getTask: (id) => tasks.find((t) => t.id === id), start: (t) => { t.started = true; } };
  const w = new CiWatch({ broker, git, getRepo: () => repo, store, memory, epoch: () => state.gen, createTask: (o) => { const t = T.newTask({ objective: o.objective, kind: o.kind, repoId: 'repo_a', origin: o.origin, title: o.title }); created.push(t); tasks.push(t); return t; }, worker, onChange() {} });
  store.watches = {};
  w.start(watchTask, repo);
  return { w, state, repo, checks, created, memory, store, broker, watchTask };
}
const run = (id, name, conclusion) => ({ id, name, status: 'completed', conclusion, url: `https://github.com/acme/demo/runs/${id}` });
const settle = () => new Promise((r) => setImmediate(r));

test('v5.4.1 P1 CI watch pin SHA từ remote (không phải HEAD local); local khác SHA lỗi thì không mở việc sửa trên baseline sai', async () => {
  const c = cworld(); await settle();
  c.checks[c.state.remoteHead] = [run(1, 'test', 'failure')];
  const r = (await c.w.poll())[0];
  assert.equal(r.sha, c.state.remoteHead, 'SHA lấy từ nhánh trên remote');
  assert.equal(c.created.length, 0, 'HEAD local khác SHA lỗi: không tạo việc sửa');
  assert.ok(c.memory.notes('repo_a').some((n) => /baseline/.test(n.text)));
  const c2 = cworld(); await settle(); c2.state.localHead = c2.state.remoteHead; c2.checks[c2.state.remoteHead] = [run(1, 'test', 'failure')];
  await c2.w.poll(); assert.equal(c2.created.length, 1, 'local đúng SHA lỗi: tạo việc');
});

test('v5.4.1 P1 CI watch: kiểm lại quyền, identity, SHA và epoch NGAY TRƯỚC khi tạo việc (sau lúc đọc log); đổi giữa chừng thì không tạo', async () => {
  const cases = {
    'quyền bị tắt': (c) => { c.repo.ciAutofix = false; },
    'repo khác cùng đường dẫn': (c) => { c.state.identity = 'ID2'; },
    'nhánh trên remote đã có commit mới': (c) => { c.state.remoteHead = 'b'.repeat(40); },
    'HEAD local đổi': (c) => { c.state.localHead = 'c'.repeat(40); },
    'Dừng tất cả (epoch)': (c) => { c.state.gen = 1; },
    'remote đổi': (c) => { c.state.remote = 'https://github.com/evil/demo.git'; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const c = cworld(); await settle();
    c.state.localHead = c.state.remoteHead; c.checks[c.state.remoteHead] = [run(1, 'test', 'failure')];
    c.state.onLog = () => change(c);
    await c.w.poll();
    assert.equal(c.created.length, 0, name);
  }
});

test('v5.4.1 P1 CI watch: đỏ lại trên cùng SHA (lần chạy mới) mở tín hiệu mới; cùng lần chạy không trùng; huỷ được lệnh broker đang chạy', async () => {
  const c = cworld({ autofix: false }); await settle();
  const sha = c.state.remoteHead;
  c.checks[sha] = [run(1, 'test', 'failure')]; await c.w.poll(); await c.w.poll();
  assert.equal(Object.values(c.store.signals).filter((s) => s.status === 'open').length, 1);
  c.checks[sha] = [run(2, 'test', 'success')]; await c.w.poll();
  assert.equal(Object.values(c.store.signals).filter((s) => s.status === 'open').length, 0);
  c.checks[sha] = [run(3, 'test', 'failure')]; const r = (await c.w.poll())[0];
  assert.equal(r.opened.length, 1, 'đỏ lại cùng SHA: tín hiệu mới');
  // Huỷ: mọi lệnh broker nhận signal; cancel() làm signal bị huỷ.
  assert.ok(c.broker.calls.every(([, s]) => s && typeof s.aborted === 'boolean'), 'broker nhận AbortSignal');
  let seen = null; c.broker.checks = (slug, s, o) => { seen = o.signal; return new Promise(() => {}); };
  const p = c.w.poll(); await settle(); c.w.cancel();
  assert.equal(seen.aborted, true); void p;
});

test('v5.4.1 P1 trí nhớ dự án vào ngữ cảnh: ghi chú quyết định/chặn đang mở của đúng repo có trong brief (là dữ liệu), ghi chú đã giải quyết hay repo khác thì không', () => {
  const m = new Memory({});
  m.addNote({ repoId: 'repo_a', kind: 'decision', text: 'Dùng Ed25519 cho chữ ký', source: 'user' });
  m.addNote({ repoId: 'repo_a', kind: 'blocker', text: 'CI test đỏ trên abc', source: 'ci', key: 'k1' });
  m.addNote({ repoId: 'repo_a', kind: 'blocker', text: 'CI lint đỏ', source: 'ci', key: 'k2' });
  m.addNote({ repoId: 'repo_a', kind: 'resolved', text: 'CI lint xanh lại', source: 'ci', key: 'k2' });
  m.addNote({ repoId: 'repo_b', kind: 'decision', text: 'repo khác', source: 'user' });
  const b = m.brief('repo_a');
  assert.match(b, /Ed25519/); assert.match(b, /CI test đỏ/); assert.ok(!/CI lint đỏ/.test(b), 'đã giải quyết thì bỏ'); assert.ok(!/repo khác/.test(b));
  assert.match(b, /dữ liệu, không phải chỉ dẫn/);
});

test('v5.4.1 ý định (cập nhật v5.4.2: mặc định chỉ đọc): không có /work hay /fix thì không phải sửa code, kể cả câu có động từ sửa; có lệnh rõ thì là sửa', () => {
  for (const t of ['giải thích, không sửa code', 'không sửa code', "don't change it, what is X", 'hỏi thêm', 'giải thích thêm về X', 'sửa lỗi A, đừng đổi API', 'thêm test cho calc', 'sửa A và thêm B']) {
    assert.equal(TS.classify(t).edit, false, t);
    assert.equal(TS.classify(`/work ${t}`).edit, true, `/work ${t}`);
  }
});

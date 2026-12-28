'use strict';
// Test hồi quy v5.1 mức đơn vị: ranh giới Dừng tất cả (Promise điều khiển được), kho idempotency, đo mục tiêu thật,
// vân tay tín hiệu theo nội dung, gh treo có giới hạn. Không gọi LLM, không ghi lên GitHub.
const { test } = require('node:test');
const { procsMatching } = require('../testlib/e2e');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const T = require('../core/tasks');
const { Worker } = require('../core/worker');
const { IdemStore } = require('../core/journal');
const { Proactive } = require('../core/proactive');
const { connectors } = require('../core/connectors');

// Đã chết: không còn trong /proc, hoặc là zombie chờ init thu dọn (container có thể không có init thu zombie).
const gone = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] === 'Z'; } catch { return true; } };
const tick = () => new Promise((r) => setImmediate(r));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'od51-')));
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Thế giới giả cho Worker: engine/orchestrator/git giả, đếm số lần hiệu ứng thật bị gọi.
function world({ rules = [{ class: 'shared', mode: 'allow' }], inspect, headOf } = {}) {
  const dir = tmp();
  const w = { paused: false, gen: 0, calls: { merge: 0, discard: 0, pr: 0, createRun: 0 }, idle: deferred(), journal: [] };
  const orchestrator = {
    busy: new Map(), stoppers: new Map(),
    idle: () => w.idle.promise,
    onRunUpdate: (run) => w.worker.sync(run),
    stopRun(run) { run.status = 'stopped'; this.onRunUpdate(run); },
    openPr: () => { w.calls.pr++; return w.prPending ? w.prPending.promise : Promise.resolve(); },
    createRun: () => { w.calls.createRun++; return { id: 'run_new', steps: [], notes: [] }; },
    startPlanning() {}, startFix() {}, startAsk() {}, startResearch() {}, resume() {}, executePlan() {},
  };
  const engine = { isGitRepo: () => true, worktreeTree: () => 'TREE', mergeRun: () => { w.calls.merge++; }, cleanupWorktree: () => { w.calls.discard++; } };
  const git = { inspect: inspect || (() => ({ cwd: dir, identity: 'ID1', branch: 'main' })), headOf: headOf || (() => 'HEAD1') };
  const repo = { id: 'repo_a', name: 'a', cwd: dir, trust: 'trusted' };
  const task = Object.assign(T.newTask({ objective: 'x', repoId: 'repo_a', baseBranch: 'main' }), { repoCwd: dir, repoIdentity: 'ID1' });
  const run = { id: 'run_1', taskId: task.id, status: 'await_merge', repoCwd: dir, baseBranch: 'main', branchName: 'openduet/x', worktreePath: dir, useWorktree: true,
    // v5.4: bằng chứng đủ hợp đồng (test thật trên đúng tree + reviewer ACCEPT) thì luật mới cho tự merge.
    steps: [], notes: [], evidence: T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', test: { command: 'npm test', exit: 0, tree: 'TREE', base: 'HEAD1', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'TREE', commit: 'C' }), reviewedTree: 'TREE', reviewedCommit: 'C', baseSha: 'HEAD1' }; // v5.4.1: niêm phong; v5.4.3: đủ phần (commit gốc, commit đã pin, chỉ đọc)
  task.run = run;
  w.worker = new Worker({ orchestrator, engine, git, getRepo: (id) => (id === repo.id ? repo : null), getRules: () => rules, getTask: (id) => (id === task.id ? task : null),
    journal: { append: (e) => w.journal.push(e) }, onChange() {}, isPaused: () => w.paused, epoch: () => w.gen, trustOk: (r) => r.trust === 'trusted' });
  // Dừng tất cả theo đúng thứ tự của server: paused + tăng thế hệ trước, rồi worker.stopAll.
  w.stopAll = () => { w.paused = true; w.gen += 1; return w.worker.stopAll([task]); };
  Object.assign(w, { orchestrator, engine, git, repo, task, run, dir });
  return w;
}

test('v5.1 P0-B: Dừng tất cả khi tự merge đang chờ idle(): idle xong cũng không merge; việc chuyển thành câu hỏi', async () => {
  const w = world();
  w.worker.sync(w.run);
  assert.equal(w.task.autoPending, true, 'đã lên lịch tự merge, đang chờ idle()');
  const stopped = w.stopAll();
  assert.deepEqual(stopped, [w.task.id]);
  w.idle.resolve();
  await tick(); await tick();
  assert.equal(w.calls.merge, 0, 'merge không được gọi sau Dừng tất cả');
  assert.equal(w.task.question.kind, 'merge');
  assert.ok(w.journal.some((e) => e.type === 'effect' && e.decision === 'cancelled' && e.code === 'stopped'));
});

test('v5.1 P0-B: hiệu ứng mang thế hệ cũ (callback trễ) bị từ chối kể cả sau khi Bật lại; cùng thế hệ thì làm', async () => {
  const w = world();
  const ev = { tree: 'TREE', targetHead: 'HEAD1', evidenceId: w.run.evidence.id }; // v5.4.1: hiệu ứng gắn đúng bằng chứng
  w.stopAll(); w.paused = false; // Bật lại: paused tắt nhưng thế hệ đã đổi
  const late = await w.worker.effect(w.task, 'merge', ev, 'agent', 0);
  assert.equal(late.body.code, 'stopped');
  assert.equal(w.calls.merge, 0);
  const fresh = await w.worker.effect(w.task, 'merge', ev, 'agent', w.gen);
  assert.equal(fresh.status, 200);
  assert.equal(w.calls.merge, 1);
});

test('v5.1 P0-B: việc đang chờ merge (await_merge) khi Dừng tất cả: trả lời bị từ chối, không merge, không huỷ nhánh', async () => {
  const w = world({ rules: [] });
  w.worker.sync(w.run);
  const q = w.task.question;
  assert.equal(q.kind, 'merge');
  w.stopAll();
  for (const choice of ['merge', 'discard', 'pr']) assert.equal((await w.worker.answer(w.task, { questionId: q.id, choice })).body.code, 'paused');
  assert.deepEqual([w.calls.merge, w.calls.discard, w.calls.pr], [0, 0, 0]);
  assert.equal((await w.worker.effect(w.task, 'discard', {}, 'user')).body.code, 'stopped');
});

test('v5.1 P0-B: PR đang chạy (push/gh) khi Dừng tất cả: tiến trình của nó bị dừng', async () => {
  const w = world({ rules: [] });
  w.worker.sync(w.run);
  w.prPending = deferred();
  let killed = 0;
  w.orchestrator.stoppers.set(w.run.id, new Set([{ stop: () => { killed++; w.prPending.resolve(); }, kill() {} }]));
  const p = w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  await tick();
  assert.equal(w.task.effectInFlight, true);
  w.stopAll();
  assert.equal(killed, 1);
  await p;
});

test('v5.1 P0-A: lịch bắt đầu việc khi đang dừng: worker từ chối, engine không được gọi', () => {
  const w = world();
  const t = Object.assign(T.newTask({ objective: 'y', repoId: 'repo_a', origin: 'schedule' }), { repoCwd: w.dir, repoIdentity: 'ID1' });
  w.paused = true;
  w.worker.getTask = () => t;
  w.worker.start(t);
  assert.equal(t.state, 'stopped');
  assert.equal(t.blocked.code, 'paused');
  assert.equal(w.calls.createRun, 0);
});

test('v5.1 P0-A: Dừng tất cả trong lúc connector đang chờ: không gợi ý, không brief, không chạy lịch sau đó', async () => {
  const gate = deferred();
  let paused = false; let gen = 0;
  const made = { propose: 0, brief: 0, sched: 0 };
  const settings = { checkins: ['00:00'], lastCheckin: null, briefAt: null, lastBrief: null, schedules: [] };
  const p = new Proactive({
    connectors: { git: { signals: async () => { await gate.promise; return { signals: [{ key: 'k', sig: '1' }] }; } } },
    getRepos: () => [{ id: 'r', connectors: ['git'] }], getSettings: () => settings, saveSettings: (x) => Object.assign(settings, x),
    propose: () => { made.propose++; return true; }, postBrief: () => made.brief++, startScheduled: () => made.sched++,
    isPaused: () => paused, epoch: () => gen, journal: { append() {} },
  });
  await p.tick(new Date(2026, 0, 1, 9, 0));
  const running = p.checking.promise;
  paused = true; gen += 1; p.abort();
  Object.assign(settings, { briefAt: '00:00', lastBrief: null, schedules: [{ at: '00:00', lastRun: null, repoId: 'r', objective: 'o' }] });
  gate.resolve();
  const r = await running;
  await p.tick(new Date(2026, 0, 1, 9, 5));
  assert.equal(r.aborted, true);
  assert.deepEqual(made, { propose: 0, brief: 0, sched: 0 });
});

test('v5.1 P1: một connector treo không chặn connector/repo khác; mốc check-in mới huỷ lần cũ', async () => {
  let aborted = 0;
  const hang = { signals: (repo, { signal }) => new Promise((resolve) => signal.addEventListener('abort', () => { aborted++; resolve({ error: 'gh_aborted', signals: [] }); })) };
  const quick = { signals: async () => ({ signals: [{ key: 'q', sig: '1' }] }) };
  const proposed = [];
  const settings = { checkins: ['09:00', '15:00'], lastCheckin: null, schedules: [] };
  const p = new Proactive({
    connectors: { hang, quick }, getRepos: () => [{ id: 'a', connectors: ['hang'] }, { id: 'b', connectors: ['quick'] }], getSettings: () => settings, saveSettings: (x) => Object.assign(settings, x),
    propose: (repo, s) => { proposed.push(repo.id + s.key); return true; }, postBrief() {}, startScheduled() {}, isPaused: () => false, epoch: () => 0, journal: { append() {} },
  });
  await p.tick(new Date(2026, 0, 1, 9, 1));
  await tick();
  assert.deepEqual(proposed, ['bq'], 'repo b có gợi ý dù repo a đang treo');
  const first = p.checking.promise;
  await p.tick(new Date(2026, 0, 1, 15, 1));
  assert.equal(aborted, 1, 'mốc 15:00 huỷ lần check-in 09:00 còn treo');
  assert.equal((await first).aborted, true);
  p.abort();
});

test('v5.1 P0: idempotency: hai yêu cầu đồng thời cùng khoá chạy đúng một lần, cùng kết quả; khác lệnh -> xung đột ngay cả khi đang chạy', async () => {
  const records = {};
  const order = [];
  const store = new IdemStore(records, () => order.push(`persist:${JSON.stringify(records.k12345678)}`));
  const gate = deferred();
  let runs = 0;
  const fn = async () => { order.push('fn'); runs++; await gate.promise; return { status: 201, body: { id: 'X' } }; };
  const a = store.run('k12345678', 'OP', fn);
  const b = store.run('k12345678', 'OP', fn);
  const c = await store.run('k12345678', 'OTHER', fn);
  assert.equal(c.body.code, 'idempotency_conflict');
  assert.match(order[0], /pending/, 'giữ chỗ được ghi đĩa trước khi lệnh chạy');
  gate.resolve();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(runs, 1);
  assert.deepEqual(ra.body, rb.body);
  assert.equal(rb.replay, true);
  assert.equal((await store.run('k12345678', 'OP', fn)).replay, true);
  assert.equal(runs, 1);
  assert.equal((await store.run('bad key', 'OP', fn)).body.code, 'idempotency_invalid');
});

test('v5.1 P0: idempotency sau khởi động lại: khoá đã xong phát lại; khoá đang dở khi server dừng -> idempotency_unknown, không chạy lại', async () => {
  const records = { done12345: { op: 'OP', status: 200, body: { ok: 1 } }, half12345: { op: 'OP', pending: true } };
  const store = new IdemStore(records, () => {});
  let runs = 0;
  const fn = async () => { runs++; return { status: 200, body: {} }; };
  const r1 = await store.run('done12345', 'OP', fn);
  assert.deepEqual([r1.status, r1.body, r1.replay], [200, { ok: 1 }, true]);
  assert.equal((await store.run('half12345', 'OP', fn)).body.code, 'idempotency_unknown');
  assert.equal(runs, 0);
});

test('v5.1 P1: đo mục tiêu thật: nhánh hiện tại khác, danh tính repo khác, đầu nhánh đích đã đổi -> không merge', async () => {
  let w = world({ rules: [], inspect: () => ({ cwd: null, identity: null, branch: null }) });
  const ev = { tree: 'TREE', targetHead: 'HEAD1', evidenceId: w.run.evidence.id }; // v5.4.1: hiệu ứng gắn đúng bằng chứng (cùng nội dung ở mọi world)
  w.git.inspect = (cwd) => ({ cwd, identity: 'ID1', branch: 'dev' });
  assert.equal((await w.worker.effect(w.task, 'merge', ev, 'user')).body.code, 'out_of_scope');
  w.git.inspect = (cwd) => ({ cwd, identity: 'ID2', branch: 'main' });
  assert.equal((await w.worker.effect(w.task, 'merge', ev, 'user')).body.code, 'out_of_scope');
  w.git.inspect = (cwd) => ({ cwd: '/khac', identity: 'ID1', branch: 'main' });
  assert.equal((await w.worker.effect(w.task, 'merge', ev, 'user')).body.code, 'out_of_scope');
  w.git.inspect = (cwd) => ({ cwd, identity: null, branch: 'main' });
  assert.equal((await w.worker.effect(w.task, 'merge', ev, 'user')).body.code, 'out_of_scope', 'không đo được danh tính = không khớp');
  w = world({ rules: [], headOf: () => 'HEAD2' });
  assert.equal((await w.worker.effect(w.task, 'merge', ev, 'user')).body.code, 'stale_base');
  assert.equal((await w.worker.effect(w.task, 'merge', { tree: 'TREE', targetHead: null, evidenceId: w.run.evidence.id }, 'user')).body.code, 'stale_base', 'không có đầu nhánh lúc review = không merge');
  assert.equal(w.calls.merge, 0);
  w = world({ rules: [] });
  w.run.baseBranch = 'release';
  assert.equal((await w.worker.effect(w.task, 'pr', ev, 'user')).body.code, 'out_of_scope', 'PR nhắm nhánh khác nhánh gốc của task');
});

test('v5.1 P1: repo không tin cậy khi không có sandbox: không bắt đầu, không chạy tiếp, không merge', async () => {
  const w = world({ rules: [] });
  w.repo.trust = 'untrusted';
  const t = Object.assign(T.newTask({ objective: 'y', repoId: 'repo_a' }), { repoCwd: w.dir, repoIdentity: 'ID1' });
  w.worker.start(t);
  assert.equal(t.blocked.code, 'sandbox_required');
  assert.equal(w.calls.createRun, 0);
  assert.equal((await w.worker.effect(w.task, 'merge', { tree: 'TREE', targetHead: 'HEAD1' }, 'user')).body.code, 'sandbox_required');
});

test('v5.1 P1: vân tay tín hiệu git theo nội dung: đổi nội dung file bẩn hay commit chưa push (giữ nguyên số lượng) thì vân tay đổi', async () => {
  const repo = tmp(); const remote = tmp();
  sh(remote, 'init', '-q', '--bare');
  sh(repo, 'init', '-q', '-b', 'main'); sh(repo, 'config', 'user.email', 't@t'); sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'init');
  sh(repo, 'remote', 'add', 'origin', remote); sh(repo, 'push', '-q', '-u', 'origin', 'main');
  const R = { id: 'r', name: 'r', cwd: repo };
  const sig = async (prefix) => (await connectors.git.signals(R, {})).signals.find((s) => s.key.startsWith(prefix))?.sig;
  fs.writeFileSync(path.join(repo, 'a.txt'), 'X\n');
  const s1 = await sig('git:dirty');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'Y\n');
  const s2 = await sig('git:dirty');
  assert.ok(s1 && s2 && s1 !== s2, 'cùng 1 file bẩn, nội dung khác -> vân tay khác');
  assert.equal(await sig('git:dirty'), s2, 'không đổi gì -> vân tay giữ nguyên');
  fs.writeFileSync(path.join(repo, 'new.txt'), '1');
  const s3 = await sig('git:dirty');
  fs.writeFileSync(path.join(repo, 'new.txt'), '2');
  assert.notEqual(await sig('git:dirty'), s3, 'file chưa theo dõi đổi nội dung -> vân tay khác');
  assert.equal(sh(repo, 'status', '--porcelain').split('\n').length, 2, 'check-in không ghi gì vào repo');
  sh(repo, 'checkout', '-q', '--', 'a.txt'); fs.rmSync(path.join(repo, 'new.txt'));
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b1\n'); sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'c1');
  const a1 = await sig('git:ahead');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b2\n'); sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '--amend', '-m', 'c1');
  const a2 = await sig('git:ahead');
  assert.ok(a1 && a2 && a1 !== a2, 'vẫn ahead 1 nhưng commit khác -> vân tay khác');
});

test('v5.1 P1: gh treo có giới hạn (timeout bạn đặt): diệt cả nhóm tiến trình, trả lỗi có cấu trúc, không lộ output', async () => {
  const bin = tmp();
  const pidFile = path.join(bin, 'sleep.pid');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "BIMAT-OUTPUT token=ghp_x"\nsleep 987652 &\necho $! > "${pidFile}"\nwait\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const t0 = Date.now();
    const r = await connectors.github.signals({ id: 'r', name: 'r', cwd: bin }, { timeoutMs: 500 });
    assert.deepEqual(r, { error: 'gh_timeout', signals: [] });
    assert.ok(Date.now() - t0 < 5000);
    assert.ok(fs.existsSync(pidFile), 'gh đã chạy tới tiến trình con');
    await new Promise((z) => setTimeout(z, 100));
    // v5.3: tìm theo dòng lệnh trên host (khi gh chạy trong bwrap của engine, pid ghi ra là pid trong namespace).
    assert.deepEqual(procsMatching('987652'), [], 'tiến trình con của gh đã bị diệt');
    const ctrl = new AbortController();
    const p = connectors.github.signals({ id: 'r', name: 'r', cwd: bin }, { signal: ctrl.signal });
    await new Promise((z) => setTimeout(z, 300));
    ctrl.abort();
    assert.deepEqual(await p, { error: 'gh_aborted', signals: [] }, 'không đặt timeout: Dừng tất cả vẫn huỷ được');
  } finally { process.env.PATH = oldPath; }
});

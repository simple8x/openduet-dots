'use strict';
// Hồi quy v5.4.2: 5 lỗi còn mở sau audit 1a8a0da, mỗi lỗi một test (đã chạy trên 1a8a0da để xác nhận tái hiện được).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const T = require('../core/tasks');
const TS = require('../core/taskspec');
const { Worker } = require('../core/worker');
const { Goals } = require('../core/goals');
const { Coordinator } = require('../core/coordinator');
const { Memory } = require('../core/memory');
const { CiWatch } = require('../core/watch');
const E = require('../orchestrator');
const { tmp, makeRepo, git } = require('../testlib/e2e');

// ---------- 1. Ý định ----------
// Bất biến: chỉ lệnh rõ /work, /fix (hoặc nút chọn sửa code) mở writer; mọi lời khác chỉ ra việc chỉ đọc.
function cworld() {
  const tasks = []; const started = []; const touched = [];
  const repo = { id: 'repo_a', name: 'a', cwd: '/x' };
  const worker = { start: (t) => { started.push(t); t.state = 'working'; }, setQuestion: (t, q) => T.setQuestion(t, q), onChange() {}, isPaused: () => false, getRepo: () => repo,
    answer: async (t, a) => { touched.push(['answer', t.id, a.choice]); return { status: 200, body: {} }; }, resume: (t) => touched.push(['resume', t.id]) };
  const getTask = (id) => tasks.find((t) => t.id === id);
  const goals = new Goals({ getTasks: () => tasks, getTask, worker, onChange() {}, journal: null, git: { headOf: () => null, isAncestor: () => false } });
  const c = new Coordinator({ getRepos: () => [repo], getSettings: () => ({}), getTask, addTask: (t) => tasks.push(t), worker, git: { inspect: () => ({ cwd: '/x', identity: 'I', branch: 'main' }) }, goals });
  return { c, tasks, started, touched };
}
const WRITERS = new Set(['work', 'fix']);
// Biến thể sinh tự động: động từ sửa ở mọi vị trí, có/không phủ định, câu hỏi, danh sách, tiếng Việt/Anh.
const VERBS = ['sửa', 'xoá', 'xóa', 'thêm', 'tạo', 'ghi', 'viết', 'đổi', 'cập nhật', 'vá', 'fix', 'delete', 'add', 'update', 'remove', 'refactor', 'rename', 'patch'];
const FRAMES = [(v) => `${v} lỗi A`, (v) => `Giải thích vì sao chức năng ${v} file bị lỗi`, (v) => `Tại sao nút ${v} không chạy?`, (v) => `không ${v} gì cả, chỉ báo cáo`,
  (v) => `làm ơn ${v} giúp mình module B`, (v) => `${v}`, (v) => `1. ${v} A\n2. ${v} B (sau 1)`, (v) => `Kiểm tra rồi ${v} X`, (v) => `please ${v} the config`, (v) => `${v.toUpperCase()} NGAY`];
const variants = () => VERBS.flatMap((v) => FRAMES.map((f) => f(v)));

test('v5.4.2 ý định (bất biến, biến thể sinh tự động): không có /work hay /fix thì không bao giờ là sửa code; có thì là sửa', () => {
  const all = variants();
  assert.ok(all.length >= 150);
  for (const t of all) {
    const c = TS.classify(t);
    assert.equal(c.edit, false, t); assert.ok(!WRITERS.has(c.kind) && c.intent !== 'work' && c.intent !== 'fix', `${t}: ${c.intent}`);
    assert.equal(TS.classify(`/work ${t}`).edit, true, `/work ${t}`);
    assert.equal(TS.classify(`/fix ${t}`).edit, true);
    assert.equal(TS.classify(`/goal ${t}`).edit, false, '/goal là mục tiêu chỉ đọc');
    assert.equal(TS.classify(`?${t}`).edit, false);
  }
});

test('v5.4.2 ý định (probe của audit + biến thể qua Coordinator): tin mới, mục tiêu và lời tiếp nối ở mọi trạng thái không mở writer khi thiếu lệnh rõ', async () => {
  for (const text of ['Giải thích vì sao chức năng sửa file bị lỗi', '1. Rà soát chức năng sửa file\n2. Rà soát chức năng xoá nhánh\nKhông sửa, chỉ báo cáo', '/goal 1. sửa module A\n2. sửa module B\nKhông sửa, chỉ báo cáo.', ...variants().slice(0, 40)]) {
    const w = cworld();
    await w.c.handle(text);
    assert.ok(!w.tasks.some((t) => WRITERS.has(t.kind)), `${text}: ${w.tasks.map((t) => t.kind)}`);
    assert.ok(w.started.every((t) => !WRITERS.has(t.kind)), text);
  }
  // /work kèm danh sách: mục tiêu sửa; dòng tự khai chỉ đọc vẫn chỉ đọc.
  const g = cworld(); await g.c.handle('/work 1. sửa A\n2. ?vì sao B lỗi\n3. viết test C (sau 1)');
  assert.deepEqual(g.tasks.filter((t) => t.parentId).map((t) => t.kind), ['work', 'ask', 'work']);
  // Lời tiếp nối không có lệnh rõ: ở mọi trạng thái của việc sửa, writer không nhận gì.
  for (const state of ['done', 'needs_you', 'stopped', 'working', 'proposed']) {
    for (const text of ['Giải thích vì sao chức năng sửa file bị lỗi', 'sửa thêm phần B', 'cái này']) {
      const w = cworld();
      const t = Object.assign(T.newTask({ objective: 'sửa lỗi A', kind: 'work', repoId: 'repo_a', state }), { run: { notes: [] } });
      if (state === 'needs_you') t.question = { id: 'q1', kind: 'merge', options: [{ id: 'revise' }, { id: 'merge' }] };
      w.tasks.push(t);
      await w.c.handle(`#${t.id} ${text}`);
      assert.deepEqual(w.touched, [], `${state}/${text}: writer không bị chạm`);
      assert.deepEqual(t.run.notes, [], `${state}/${text}: không ghi chú vào writer`);
      assert.ok(w.started.every((x) => !WRITERS.has(x.kind) && x.id !== t.id), `${state}/${text}`);
      // Có lệnh rõ thì mới tới writer.
      const w2 = cworld(); const t2 = Object.assign(T.newTask({ objective: 'sửa lỗi A', kind: 'work', repoId: 'repo_a', state }), { run: { notes: [] } });
      if (state === 'needs_you') t2.question = { id: 'q1', kind: 'merge', options: [{ id: 'revise' }, { id: 'merge' }] };
      w2.tasks.push(t2); await w2.c.handle(`#${t2.id} /work ${text}`);
      assert.ok(w2.touched.length || t2.run.notes.length || w2.started.some((x) => WRITERS.has(x.kind) || x.id === t2.id), `${state}/${text}: /work tới writer`);
    }
  }
});

// ---------- 2. Dừng tất cả ----------
// Bất biến: xác nhận dừng thành công khi và chỉ khi không còn tác dụng sống (run đang chạy, hiệu ứng đang chạy, tự merge chờ).
test('v5.4.2 Dừng tất cả (bất biến, mọi tổ hợp): mục tiêu/theo dõi "working" không có run không chặn xác nhận; còn tác dụng sống thì luôn chặn', async () => {
  const orchestrator = { busy: new Map(), stoppers: new Map() };
  const worker = new Worker({ orchestrator, engine: {}, git: {}, getRepo: () => null, getRules: () => [], getTask: () => null, journal: { append() {} }, onChange() {} });
  const kinds = ['goal', 'ask', 'work', 'research'];
  const states = ['working', 'queued', 'needs_you', 'stopped', 'done'];
  const runs = [null, 'pending_start', 'planning', 'running', 'await_merge', 'failed', 'stopped', 'done'];
  let n = 0;
  for (const kind of kinds) for (const state of states) for (const rs of runs) for (const flag of [null, 'effectInFlight', 'autoPending', 'watch']) {
    const t = Object.assign(T.newTask({ objective: 'x', kind, repoId: 'r' }), { state }, rs ? { run: { id: `run_${n}`, status: rs } } : {}, flag ? { [flag]: true } : {});
    const live = Boolean((rs && ['pending_start', 'planning', 'running'].includes(rs)) || flag === 'effectInFlight' || flag === 'autoPending');
    const r = await worker.confirmStopped([t]);
    assert.equal(r.ok, !live, `${kind}/${state}/${rs}/${flag}`);
    n++;
  }
  assert.ok(n >= 600);
  // Probe của audit: mục tiêu và theo dõi CI đang working, không có run.
  const goal = Object.assign(T.newTask({ objective: 'g', kind: 'goal', repoId: 'r' }), { state: 'working', children: [] });
  const watch = Object.assign(T.newTask({ objective: 'theo dõi CI', kind: 'ask', repoId: 'r' }), { state: 'working', watch: true });
  assert.deepEqual(await worker.confirmStopped([goal, watch]), { ok: true, pending: [] });
});

// ---------- 3. Tree đã test ----------
// Bất biến: test.tree là ảnh chụp TRƯỚC test và chỉ được ghi khi sau test cây y hệt; bằng chứng như vậy mới cho merge.
test('v5.4.2 tree đã test (bất biến, nhiều kiểu thay đổi trong lúc test): chỉ cây được cố định trước test và không đổi sau test mới là "đã test"', async () => {
  const o = new E.Orchestrator({ agents: [{ id: 'codex', installed: true }], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput() {}, onNotify() {} });
  const kinds = {
    none: () => {},
    modify: (r) => fs.writeFileSync(path.join(r, 'work.js'), 'module.exports = 2;\n'),
    'same-length overwrite': (r) => fs.writeFileSync(path.join(r, 'work.js'), 'module.exports = 9;\n'),
    'new untracked file': (r) => fs.writeFileSync(path.join(r, 'gen.js'), 'x\n'),
    delete: (r) => fs.rmSync(path.join(r, 'work.js')),
    'ignored file only': (r) => fs.writeFileSync(path.join(r, 'out.log'), 'log\n'),
  };
  for (const [name, act] of Object.entries(kinds)) {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\n');
    fs.writeFileSync(path.join(repo, 'work.js'), 'module.exports = 1;\n');
    const before = E.snapshotTree(repo);
    o.runStep = async () => { act(repo); return { code: 0, output: '' }; };
    const run = { id: 'run_t', workCwd: repo, agents: { coder: 'codex' }, agentLabels: {}, testCmd: 'npm test', maxRetries: 0, baseSha: git(repo, 'rev-parse', 'HEAD'), steps: [], status: 'running' };
    assert.equal(await o.testAndFix(run), true, name);
    assert.equal(run.testEvidence.treeBefore, before, `${name}: ảnh chụp trước test`);
    const unchanged = name === 'none' || name === 'ignored file only';
    assert.equal(run.testEvidence.tree, unchanged ? before : null, name);
    // Bằng chứng dựng từ kết quả này: cây đổi trong lúc test -> không merge được (stale_evidence), kể cả reviewedTree = cây sau test.
    const ev = T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'npm test', exit: 0, tree: run.testEvidence.tree, base: run.baseSha, commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: run.testEvidence.treeAfter, commit: 'C' }); // v5.4.3: phần chỉ đọc/commit giả lập, test này kiểm ràng buộc cây
    const blk = T.evidenceBlock({ evidence: ev, reviewedTree: run.testEvidence.treeAfter, reviewedCommit: 'C', baseSha: run.baseSha });
    assert.equal(blk === null, unchanged, `${name}: ${blk && blk.code}`); // cây đổi trong lúc test: luôn bị chặn (thiếu cây đã test)
  }
});

// ---------- 4. Merge base ----------
// Bất biến: merge chỉ khi đầu nhánh đích == commit gốc đã test == commit gốc của run (worker + engine), nên cây merge
// == cây đã test. Nhánh đích đi tiếp: "Test và review lại" đưa đầu mới vào nhánh của run rồi test lại.
function mworld(heads) {
  const dir = tmp('od542-'); const w = { merges: 0 };
  const orchestrator = { busy: new Map(), stoppers: new Map(), idle: () => Promise.resolve(), onRunUpdate() {}, stopRun() {}, openPr: () => Promise.resolve(), resume() {} };
  const engine = { isGitRepo: () => true, worktreeTree: () => 'TREE', mergeRun: () => { w.merges++; }, cleanupWorktree: () => {} };
  const gitx = { inspect: (cwd) => ({ cwd, identity: 'ID1', branch: 'main' }), headOf: (c, b) => heads[b] };
  const repo = { id: 'repo_a', name: 'a', cwd: dir, trust: 'trusted' };
  const task = Object.assign(T.newTask({ objective: 'x', repoId: 'repo_a', baseBranch: 'main' }), { repoCwd: dir, repoIdentity: 'ID1' });
  const ev = T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'npm test', exit: 0, tree: 'TREE', base: 'B', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'TREE', commit: 'C' });
  task.run = { id: 'run_1', taskId: task.id, status: 'await_merge', repoCwd: dir, baseBranch: 'main', baseSha: 'B', branchName: 'od/x', worktreePath: dir, useWorktree: true, steps: [], notes: [], evidence: ev, reviewedTree: 'TREE', reviewedCommit: 'C' };
  w.worker = new Worker({ orchestrator, engine, git: gitx, getRepo: () => repo, getRules: () => [{ class: 'shared', mode: 'allow' }], getTask: () => task, journal: { append() {} }, onChange() {}, trustOk: () => true });
  w.task = task;
  return w;
}
test('v5.4.2 merge base (bất biến, mọi thời điểm nhánh đích đi tiếp): chỉ merge khi đầu nhánh đích đúng commit gốc đã test', async () => {
  for (const atAsk of ['B', 'H2']) for (const atAnswer of ['B', 'H2', 'H3']) {
    const heads = { main: atAsk }; const w = mworld(heads);
    w.worker.askMerge(w.task); heads.main = atAnswer;
    const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'merge' });
    const ok = atAsk === 'B' && atAnswer === 'B';
    assert.equal(r.status === 200, ok, `ask@${atAsk} answer@${atAnswer}: ${r.body.code}`);
    if (!ok) {
      // Nhánh đích đổi sau lúc hỏi: duyệt cũ hết hiệu lực (approval_invalidated); đổi trước lúc hỏi: stale_base.
      assert.ok(['stale_base', 'approval_invalidated'].includes(r.body.code), r.body.code);
      if (atAnswer !== atAsk) assert.equal(r.body.code, 'approval_invalidated', 'đổi commit gốc vô hiệu duyệt cũ');
      assert.equal(w.task.question.options.some((o) => o.id === 'merge'), atAnswer === 'B', 'câu hỏi mới có Merge khi và chỉ khi nhánh đích đúng commit gốc đã test');
    }
    assert.equal(w.merges, ok ? 1 : 0);
  }
  // Tự merge (luật cho phép) cũng theo cùng bất biến: effect trực tiếp với đầu nhánh lúc quyết = H2 khác commit gốc B.
  const heads = { main: 'H2' }; const w = mworld(heads);
  assert.equal((await w.worker.effect(w.task, 'merge', { tree: 'TREE', targetHead: 'H2', evidenceId: w.task.run.evidence.id }, 'agent')).body.code, 'stale_base');
  // Bằng chứng test gắn commit gốc khác commit gốc của run: không merge dù đầu nhánh = baseSha.
  const w2 = mworld({ main: 'B' }); w2.task.run.baseSha = 'B'; w2.task.run.evidence = T.sealEvidence({ ...w2.task.run.evidence, id: undefined, test: { command: 'npm test', exit: 0, tree: 'TREE', base: 'OLD' } });
  w2.worker.askMerge(w2.task);
  assert.ok(!w2.task.question.options.some((o) => o.id === 'merge'), 'test trên commit gốc khác: không có Merge');
});

test('v5.4.2 merge base (engine, git thật): mergeRun từ chối khi đầu nhánh đích khác commit gốc; refreshBase đưa đầu mới vào nhánh rồi merge cho đúng cây đã test', async () => {
  const repo = makeRepo();
  const wt = E.createWorktree(repo, 'run_mb');
  const run = { id: 'run_mb', repoCwd: repo, ...wt, title: 'mb', steps: [], notes: [] };
  fs.writeFileSync(path.join(wt.worktreePath, 'feature.js'), 'f\n');
  E.pinReviewed(run); // v5.4.3: nội dung review là một commit đã pin
  // Nhánh đích đi tiếp (commit khác) trước lúc merge.
  fs.writeFileSync(path.join(repo, 'other.js'), 'o\n'); git(repo, 'add', 'other.js'); git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'other');
  const moved = git(repo, 'rev-parse', 'HEAD');
  await assert.rejects(() => E.mergeRun(run), (e) => e.code === 'stale_base');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), moved, 'không merge gì');
  // Test và review lại: đưa đầu mới vào nhánh của run, cây mới được test/review, rồi merge đúng cây đó.
  assert.equal(E.refreshBase(run), true); assert.equal(run.baseSha, moved);
  E.pinReviewed(run);
  await E.mergeRun(run);
  assert.equal(git(repo, 'rev-parse', 'HEAD^{tree}'), run.reviewedTree, 'cây sau merge == cây đã test và review');
});

// ---------- 5. CI watch nhầm nhánh ----------
// Bất biến: việc sửa CI tách từ đúng nhánh/SHA đã pin, độc lập với nhánh đang checkout; nhánh pin trên máy khác SHA thì không làm.
test('v5.4.2 CI watch (bất biến, ma trận checkout × đầu nhánh pin trên máy × đầu nhánh trên remote): chỉ tạo khi checkout đúng nhánh pin và cả hai đầu nhánh đúng SHA lỗi; việc sửa mang pin + epoch', async () => {
  const sha = 'a'.repeat(40); const other = 'b'.repeat(40);
  for (const checkout of ['main', 'other']) for (const localMain of [sha, other]) for (const remote of [sha, other]) {
    const repo = { id: 'repo_a', name: 'demo', cwd: '/x', ciAutofix: true };
    const created = []; const store = {}; const memory = new Memory({});
    const watchTask = T.newTask({ objective: 'theo dõi CI', kind: 'ask', repoId: 'repo_a', baseBranch: 'main' });
    const tasks = [watchTask]; let reads = 0;
    const broker = { branchHead: async () => (reads++ === 0 ? sha : remote), checks: async (s, x) => (x === sha ? [{ id: 1, name: 'test', status: 'completed', conclusion: 'failure', url: 'https://github.com/acme/demo/runs/1' }] : []), jobLog: async () => 'log' };
    const gitx = { remoteUrl: () => 'https://github.com/acme/demo.git', headOf: (c, b) => (b === 'main' ? localMain : 'c'.repeat(40)), inspect: () => ({ cwd: '/x', identity: 'ID1', branch: checkout }) };
    const worker = { isPaused: () => false, getTask: (id) => tasks.find((t) => t.id === id), start: (t) => { t.started = true; t.pinAtStart = t.ciPin; } };
    const w = new CiWatch({ broker, git: gitx, getRepo: () => repo, store, memory, createTask: (o) => { const t = T.newTask({ objective: o.objective, kind: o.kind, repoId: 'repo_a', origin: o.origin, title: o.title, baseBranch: checkout }); created.push(t); tasks.push(t); return t; }, worker, onChange() {} });
    store.watches = { [watchTask.id]: { repoId: 'repo_a', branch: 'main', taskId: watchTask.id } };
    await w.poll();
    const want = checkout === 'main' && localMain === sha && remote === sha;
    assert.equal(created.length, want ? 1 : 0, `checkout=${checkout} local=${localMain === sha} remote=${remote === sha}`);
    if (want) { assert.deepEqual(created[0].pinAtStart, { slug: 'acme/demo', branch: 'main', sha, gen: 0 }, 'việc sửa mang pin trước khi chạy'); assert.equal(created[0].grant.by, 'ci_autofix'); }
    else assert.ok(memory.notes('repo_a').some((n) => /Không tự sửa CI/.test(n.text)), 'lý do không tự sửa được ghi lại');
  }
});

test('v5.4.2 CI watch (engine, git thật): worktree của việc sửa tách từ đúng SHA của nhánh đã pin; checkout nhánh khác hay nhánh pin lệch SHA thì không tạo', () => {
  const repo = makeRepo();
  const sha = git(repo, 'rev-parse', 'HEAD'); const branch = git(repo, 'symbolic-ref', '--short', 'HEAD');
  const wt = E.createWorktree(repo, 'run_pin', { branch, sha });
  assert.equal(git(wt.worktreePath, 'rev-parse', 'HEAD'), sha); assert.equal(wt.baseSha, sha); assert.equal(wt.baseBranch, branch);
  assert.throws(() => E.createWorktree(repo, 'run_pin2', { branch, sha: 'f'.repeat(40) }), (e) => e.code === 'pin_moved');
  git(repo, 'checkout', '-qb', 'other');
  assert.throws(() => E.createWorktree(repo, 'run_pin3', { branch, sha }), (e) => e.code === 'pin_checkout');
});

// ---------- Quyền sửa ở ranh giới thực thi ----------
test('v5.4.2 quyền sửa (bypass ở mọi đường chạy): việc sửa không có quyền bị chặn ở start, Chạy tiếp, retry/sửa tiếp; engine từ chối bước ghi khi run không mang quyền', async () => {
  const calls = { start: 0, resume: 0 };
  const dir = tmp('od542a-');
  const orchestrator = { busy: new Map(), stoppers: new Map(), idle: () => Promise.resolve(), onRunUpdate() {}, stopRun() {}, openPr: () => Promise.resolve(),
    createRun: () => ({ id: T.newId('run'), steps: [], notes: [], useWorktree: true }), startPlanning: () => calls.start++, startFix: () => calls.start++, startAsk: () => calls.start++, startResearch: () => calls.start++, resume: () => calls.resume++ };
  const repo = { id: 'repo_a', name: 'a', cwd: dir, trust: 'trusted', ciAutofix: true };
  let gen = 0;
  const worker = new Worker({ orchestrator, engine: { isGitRepo: () => true }, git: { inspect: (c) => ({ cwd: c, identity: 'I', branch: 'main' }), headOf: () => 'H' }, getRepo: () => repo, getRules: () => [{ class: 'shared', mode: 'allow' }], getTask: () => null, journal: { append() {} }, onChange() {}, trustOk: () => true, epoch: () => gen });
  for (const kind of ['work', 'fix']) for (const grant of [undefined, null, {}, { edit: 'yes' }, { edit: false }]) {
    const t = Object.assign(T.newTask({ objective: 'x', kind, repoId: 'repo_a' }), grant === undefined ? {} : { grant });
    worker.start(t);
    assert.equal(t.blocked?.code, 'edit_not_granted', `${kind}/${JSON.stringify(grant)}`);
    Object.assign(t, { state: 'stopped', run: { id: 'r', steps: [], notes: [], status: 'failed' } });
    assert.throws(() => worker.resume(t, ''), (e) => e.code === 'edit_not_granted');
    worker.setQuestion(t, T.failedQuestion(t.run));
    for (const choice of ['retry', 'revise']) assert.equal((await worker.answer(t, { questionId: t.question.id, choice, note: 'x' })).body.code, 'edit_not_granted');
  }
  assert.equal(calls.start + calls.resume, 0, 'không agent nào chạy');
  const ok = Object.assign(T.newTask({ objective: 'x', kind: 'work', repoId: 'repo_a' }), { grant: { edit: true, by: 'user_command' } });
  worker.start(ok); assert.equal(calls.start, 1); assert.equal(ok.run.editGranted, true);
  const ask = T.newTask({ objective: 'x', kind: 'ask', repoId: 'repo_a' }); worker.start(ask); assert.equal(ask.run.editGranted, false, 'việc chỉ đọc không bao giờ mang quyền ghi');
  // Việc sửa CI: quyền tự sửa tắt, hoặc có từ trước lần Dừng tất cả (epoch khác) -> không chạy.
  const ci = (o) => Object.assign(T.newTask({ objective: 'x', kind: 'fix', repoId: 'repo_a', origin: 'ci' }), { grant: { edit: true, by: 'ci_autofix' }, ciPin: { branch: 'main', sha: 'a'.repeat(40), gen: 0 } }, o);
  repo.ciAutofix = false; const c1 = ci(); worker.start(c1); assert.equal(c1.blocked?.code, 'edit_not_granted');
  repo.ciAutofix = true; gen = 1; const c2 = ci(); worker.start(c2); assert.equal(c2.blocked?.code, 'stopped');
  gen = 0; const c3 = ci(); worker.start(c3); assert.equal(c3.run.pin.sha, 'a'.repeat(40));
  // Engine: bước ghi trên run không mang quyền -> từ chối trước khi khởi chạy agent.
  const o = new E.Orchestrator({ agents: [{ id: 'codex', installed: true }], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput() {}, onNotify() {} });
  const run = { id: 'run_e', workCwd: dir, repoCwd: dir, agents: { coder: 'codex' }, agentLabels: {}, models: {}, steps: [], status: 'running', editGranted: false };
  await assert.rejects(o.runStep(run, { id: 's', role: 'coder', title: 'x', agentId: 'codex', status: 'waiting' }, 'p'), (e) => e.code === 'edit_not_granted');
});

// ---------- Dừng tất cả: race ----------
test('v5.4.2 Dừng tất cả (race): Dừng giữa lúc quét CI thì không sinh việc sửa; mục tiêu không khởi chạy việc con khi đang dừng; Bật lại không hồi sinh lần quét cũ', async () => {
  const sha = 'a'.repeat(40); let paused = false; let gen = 0;
  const repo = { id: 'repo_a', name: 'demo', cwd: '/x', ciAutofix: true };
  const created = []; const store = {}; const memory = new Memory({});
  const watchTask = T.newTask({ objective: 'theo dõi CI', kind: 'ask', repoId: 'repo_a', baseBranch: 'main' });
  for (const when of ['checks', 'log', 'recheck']) {
    paused = false;
    let w = null;
    const stop = () => { paused = true; gen += 1; w.cancel(); paused = false; /* Bật lại ngay: lần quét cũ vẫn phải bỏ */ };
    const broker = { branchHead: async () => { if (when === 'recheck' && broker.n++ > 0) stop(); return sha; }, n: 0,
      checks: async () => { if (when === 'checks') stop(); return [{ id: 1, name: 'test', status: 'completed', conclusion: 'failure', url: null }]; },
      jobLog: async () => { if (when === 'log') stop(); return 'log'; } };
    w = new CiWatch({ broker, git: { remoteUrl: () => 'https://github.com/acme/demo.git', headOf: () => sha, inspect: () => ({ cwd: '/x', identity: 'I', branch: 'main' }) }, getRepo: () => repo, store: {}, memory, epoch: () => gen,
      createTask: (o) => { const t = T.newTask({ objective: o.objective, kind: o.kind, repoId: 'repo_a', origin: o.origin }); created.push(t); return t; }, worker: { isPaused: () => paused, getTask: () => watchTask, start() {} }, onChange() {} });
    w.store.watches = { [watchTask.id]: { repoId: 'repo_a', branch: 'main', taskId: watchTask.id } };
    await w.poll();
    assert.equal(created.length, 0, `dừng lúc ${when}: không sinh việc sửa`);
  }
  void store;
  // Mục tiêu: đang dừng thì tick không khởi chạy việc con nào (kể cả việc đủ điều kiện).
  const tasks = []; const started = [];
  const worker = { isPaused: () => true, getRepo: () => ({ cwd: '/r' }), start: (t) => started.push(t.id), stop() {} };
  const goals = new Goals({ getTasks: () => tasks, getTask: (id) => tasks.find((t) => t.id === id), worker, onChange() {}, journal: null, git: { headOf: () => null, isAncestor: () => false } });
  const parent = Object.assign(T.newTask({ objective: 'g', kind: 'goal', repoId: 'r' }), { goalEdit: true, grant: { edit: true, by: 'user_command' } }); tasks.push(parent);
  goals.plan(parent, TS.splitGoal('1. A\n2. B'), (o) => { const t = T.newTask({ ...o, repoId: 'r' }); tasks.push(t); return t; });
  goals.tick();
  assert.deepEqual(started, [], 'đang dừng: không khởi chạy');
  assert.ok(tasks.filter((t) => t.parentId).every((t) => t.state === 'queued' && t.grant?.edit === true));
});

test('v5.4.2 việc cha của mục tiêu không bao giờ tự chạy agent (start/Chạy tiếp)', () => {
  let n = 0;
  const orchestrator = { busy: new Map(), stoppers: new Map(), createRun: () => { n++; return { id: 'r', steps: [], notes: [] }; }, startPlanning: () => n++, onRunUpdate() {} };
  const worker = new Worker({ orchestrator, engine: {}, git: { inspect: () => ({}) }, getRepo: () => ({ id: 'r', cwd: '/x', trust: 'trusted' }), getRules: () => [], getTask: () => null, journal: { append() {} }, onChange() {}, trustOk: () => true });
  const g = Object.assign(T.newTask({ objective: 'g', kind: 'goal', repoId: 'r' }), { grant: { edit: true, by: 'user_command' } });
  worker.start(g); assert.equal(n, 0); assert.equal(g.run, undefined);
  g.state = 'stopped';
  assert.throws(() => worker.resume(g, ''), (e) => e.code === 'goal_container'); assert.equal(n, 0);
});

test('v5.4.2 quyền sửa của việc con chỉ kế thừa từ quyền thật của việc cha (cờ goalEdit mà không có grant: việc con không có quyền)', () => {
  const tasks = []; const started = [];
  const worker = { isPaused: () => false, getRepo: () => ({ cwd: '/r' }), start: (t) => started.push(t) };
  const goals = new Goals({ getTasks: () => tasks, getTask: (id) => tasks.find((t) => t.id === id), worker, onChange() {}, journal: null, git: { headOf: () => null, isAncestor: () => false } });
  for (const grant of [undefined, null, { edit: false }, { edit: 'true' }]) {
    const parent = Object.assign(T.newTask({ objective: 'g', kind: 'goal', repoId: 'r' }), { goalEdit: true }, grant === undefined ? {} : { grant }); tasks.push(parent);
    goals.plan(parent, TS.splitGoal('1. A\n2. B'), (o) => { const t = T.newTask({ ...o, repoId: 'r' }); tasks.push(t); return t; });
    for (const id of parent.children) assert.ok(!tasks.find((t) => t.id === id).grant?.edit, JSON.stringify(grant));
  }
  const ok = Object.assign(T.newTask({ objective: 'g', kind: 'goal', repoId: 'r' }), { goalEdit: true, grant: { edit: true, by: 'user_command' } }); tasks.push(ok);
  goals.plan(ok, TS.splitGoal('1. A\n2. ?vì sao B'), (o) => { const t = T.newTask({ ...o, repoId: 'r' }); tasks.push(t); return t; });
  const kids = ok.children.map((id) => tasks.find((t) => t.id === id));
  assert.equal(kids[0].grant.edit, true); assert.equal(kids[0].grant.via, ok.id); assert.equal(kids[1].kind, 'ask'); assert.ok(!kids[1].grant);
});

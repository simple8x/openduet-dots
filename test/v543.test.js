'use strict';
// Hồi quy v5.4.3: 3 bất biến ở ranh giới thực thi (quyền trần cha->con, bằng chứng trên nguồn chỉ đọc, git effect theo SHA
// đã pin). Mỗi test đã chạy trên df1fd74 và FAIL vì đúng nguyên nhân (log trong CHANGES-v5.4.3.md).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const T = require('../core/tasks');
const TS = require('../core/taskspec');
const { Worker } = require('../core/worker');
const { Goals } = require('../core/goals');
const { Coordinator } = require('../core/coordinator');
const E = require('../orchestrator');
const { sandbox: SANDBOX } = require('../sandbox');
const { tmp, makeRepo, git } = require('../testlib/e2e');

// ---------- 1. AUTHORITY: quyền của việc cha là trần của việc con ----------
function aworld() {
  const tasks = []; const calls = { write: 0, read: 0, resume: 0, approve: 0 };
  const dir = tmp('od543-');
  const orchestrator = { busy: new Map(), stoppers: new Map(), idle: () => Promise.resolve(), onRunUpdate() {}, stopRun() {}, openPr: () => Promise.resolve(),
    createRun: () => ({ id: T.newId('run'), steps: [], notes: [], useWorktree: true, status: 'pending_start' }),
    startPlanning: () => calls.write++, startFix: () => calls.write++, startAsk: () => calls.read++, startResearch: () => calls.read++, resume: () => calls.resume++, executePlan: () => calls.approve++ };
  const repo = { id: 'repo_a', name: 'a', cwd: dir, trust: 'trusted' };
  const getTask = (id) => tasks.find((t) => t.id === id);
  let goals = null;
  const worker = new Worker({ orchestrator, engine: { isGitRepo: () => true }, git: { inspect: (c) => ({ cwd: c, identity: 'I', branch: 'main' }), headOf: () => 'H' }, getRepo: () => repo, getRules: () => [{ class: 'shared', mode: 'allow' }], getTask, journal: { append() {} }, onChange() {}, trustOk: () => true, canRun: (t, p) => goals.gate(t, p) });
  goals = new Goals({ getTasks: () => tasks, getTask, worker, onChange() {}, journal: null, git: { headOf: () => null, isAncestor: () => false } });
  const c = new Coordinator({ getRepos: () => [repo], getSettings: () => ({}), getTask, addTask: (t) => tasks.push(t), worker, git: { inspect: () => ({ cwd: dir, identity: 'I', branch: 'main' }) }, goals });
  return { tasks, calls, worker, goals, c, getTask };
}

test('v5.4.3 quyền trần: /goal (chỉ đọc) có dòng /work hay /fix không tạo writer; việc con bị chặn (fail closed), không chạy agent ghi', async () => {
  for (const text of ['/goal 1. /work sửa A\n2. kiểm tra B', '/goal 1. /fix vá A\n2. /work viết B', '/goal báo cáo:\n- /work xoá thư mục cũ\n- ?vì sao C chậm']) {
    const w = aworld();
    await w.c.handle(text);
    assert.equal(w.calls.write, 0, `${text}: không writer nào chạy`);
    const kids = w.tasks.filter((t) => t.parentId);
    for (const k of kids.filter((t) => ['work', 'fix'].includes(t.kind))) {
      assert.ok(!k.grant?.edit, `${text}: việc con không có quyền sửa`);
      assert.ok(k.state !== 'working' || !k.run || k.run.editGranted !== true, text);
    }
  }
});

test('v5.4.3 quyền trần (bypass ở mọi đường chạy): việc con của mục tiêu không có quyền sửa (hay mục tiêu deny-write) mang grant giả vẫn bị chặn ở start, Chạy tiếp, retry, sửa tiếp, duyệt kế hoạch; engine không nhận quyền ghi', async () => {
  const parents = [undefined, null, { edit: false }, { edit: 'true' }, { edit: true, denyWrite: true }];
  const forged = [{ edit: true, by: 'user_command' }, { edit: true, by: 'user_press' }, { edit: true, by: 'schedule' }];
  for (const pg of parents) for (const fg of forged) for (const kind of ['work', 'fix']) {
    const w = aworld();
    const parent = Object.assign(T.newTask({ objective: 'g', kind: 'goal', repoId: 'repo_a' }), pg === undefined ? {} : { grant: pg }, pg?.denyWrite ? { denyWrite: true } : {});
    w.tasks.push(parent);
    const child = Object.assign(T.newTask({ objective: 'x', kind, repoId: 'repo_a', parentId: parent.id }), { grant: fg });
    parent.children = [child.id]; w.tasks.push(child);
    const tag = `${JSON.stringify(pg)}/${fg.by}/${kind}`;
    w.worker.start(child);
    assert.equal(child.blocked?.code, 'authority_ceiling', `start ${tag}`);
    Object.assign(child, { state: 'stopped', run: { id: 'r', steps: [], notes: [], status: 'failed' } });
    assert.throws(() => w.worker.resume(child, ''), (e) => e.code === 'authority_ceiling', `resume ${tag}`);
    w.worker.setQuestion(child, T.failedQuestion(child.run));
    for (const choice of ['retry', 'revise']) assert.equal((await w.worker.answer(child, { questionId: child.question.id, choice, note: 'x' })).body.code, 'authority_ceiling', `${choice} ${tag}`);
    w.worker.setQuestion(child, T.planQuestion(child.run, null, true));
    assert.equal((await w.worker.answer(child, { questionId: child.question.id, choice: 'approve' })).body.code, 'authority_ceiling', `approve ${tag}`);
    assert.equal(w.calls.write + w.calls.resume + w.calls.approve, 0, tag);
  }
  // Lời tiếp nối /work trên việc con của mục tiêu chỉ đọc: vẫn dưới trần đó.
  const w = aworld();
  await w.c.handle('/goal 1. kiểm tra A\n2. kiểm tra B');
  const kid = w.tasks.find((t) => t.parentId); kid.state = 'done';
  await w.c.handle(`#${kid.id} /work sửa A luôn`);
  assert.equal(w.calls.write, 0, 'tiếp nối /work dưới mục tiêu chỉ đọc: không writer');
  // Mục tiêu sửa thật (/work kèm danh sách): việc con chạy được (trần cho phép).
  const ok = aworld(); await ok.c.handle('/work 1. sửa A\n2. sửa B');
  assert.equal(ok.calls.write, 2);
});

// ---------- 2. EVIDENCE: test trên snapshot nguồn chỉ đọc, build output ở vùng ghi riêng ----------
function eorch() {
  return new E.Orchestrator({ agents: [{ id: 'codex', installed: true }], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput() {}, onNotify() {} });
}
function erun(testCmd) {
  const repo = makeRepo();
  const wt = E.createWorktree(repo, T.newId('run'));
  fs.writeFileSync(path.join(wt.worktreePath, 'work.js'), 'module.exports = 1;\n');
  return { id: T.newId('run'), repoCwd: repo, ...wt, title: 'e', agents: { coder: 'codex' }, agentLabels: {}, models: {}, testCmd, maxRetries: 0, steps: [], notes: [], status: 'running', useWorktree: true };
}
const NODE = JSON.stringify(process.execPath);

test('v5.4.3 bằng chứng: test sửa nguồn rồi khôi phục không được PASS; test chỉ ghi vào vùng build riêng thì PASS và bằng chứng gắn đúng commit/tree/commit gốc/lệnh', { skip: !SANDBOX.active && 'cần bubblewrap để cưỡng chế chỉ đọc (không có thì bằng chứng luôn tested=false, xem test kế)' }, async () => {
  const o = eorch();
  const tamper = `${NODE} -e "const fs=require('fs');const o=fs.readFileSync('work.js','utf8');fs.writeFileSync('work.js','module.exports=2;');fs.writeFileSync('work.js',o)"`;
  const r1 = erun(tamper);
  const passed = await o.testAndFix(r1);
  assert.ok(!passed || !r1.testEvidence || r1.testEvidence.tree === null, 'sửa nguồn trong lúc test (dù khôi phục) không thành bằng chứng');
  for (const variant of ['append', 'unlink', 'rename', 'chmod']) {
    const cmd = { append: `${NODE} -e "require('fs').appendFileSync('work.js','')"`, unlink: `${NODE} -e "const fs=require('fs');const o=fs.readFileSync('work.js');fs.unlinkSync('work.js');fs.writeFileSync('work.js',o)"`,
      rename: `${NODE} -e "const fs=require('fs');fs.renameSync('work.js','w2.js');fs.renameSync('w2.js','work.js')"`, chmod: `${NODE} -e "require('fs').chmodSync('work.js',0o644);require('fs').writeFileSync('work.js','x')"` }[variant];
    const r = erun(cmd);
    const ok = await o.testAndFix(r);
    assert.ok(!ok || !r.testEvidence || r.testEvidence.tree === null, `biến thể ${variant}: không thành bằng chứng`);
  }
  const good = erun(`${NODE} -e "const fs=require('fs');const p=require('path');if(!process.env.OD_BUILD_DIR)process.exit(3);fs.writeFileSync(p.join(process.env.OD_BUILD_DIR,'out.txt'),'b');if(require('./work.js')!==1)process.exit(4)"`);
  assert.equal(await o.testAndFix(good), true, 'test chỉ ghi vùng build riêng: PASS');
  const ev = good.testEvidence;
  const head = git(good.worktreePath, 'rev-parse', 'HEAD');
  assert.equal(ev.commit, head, 'bằng chứng gắn commit đã test');
  assert.equal(ev.tree, git(good.worktreePath, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(ev.base, good.baseSha); assert.equal(ev.command, good.testCmd); assert.equal(ev.exit, 0); assert.equal(ev.readOnly, true);
  assert.equal(git(good.worktreePath, 'status', '--porcelain'), '', 'nguồn đã test nằm trong commit, không còn thay đổi chưa commit');
});

test('v5.4.3 bằng chứng bắt buộc: thiếu hay hỏng bất kỳ phần nào (chưa test, mock, lệnh, kết quả, tree, commit gốc, commit, không cưỡng chế chỉ đọc) thì không có Merge/PR và effect bị chặn', async () => {
  const full = { tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'npm test', exit: 0, tree: 'TREE', base: 'B', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'TREE', commit: 'C' };
  const bad = {
    'không có bằng chứng': null,
    'bằng chứng cũ không có verdict': { tested: true, reviewOk: true, mock: false },
    'chưa test': { ...full, tested: false },
    mock: { ...full, mock: true },
    'không có lệnh': { ...full, test: { ...full.test, command: null } },
    'exit khác 0': { ...full, test: { ...full.test, exit: 1 } },
    'không có tree': { ...full, test: { ...full.test, tree: null } },
    'không có commit gốc': { ...full, test: { ...full.test, base: null } },
    'không có commit đã test': { ...full, test: { ...full.test, commit: null } },
    'commit test khác commit review': { ...full, commit: 'D' },
    'không cưỡng chế chỉ đọc': { ...full, test: { ...full.test, readOnly: false } },
    'không có cấu hình sandbox (v5.4.4)': { ...full, test: { ...full.test, sandbox: null } },
    'sandbox không chạy (v5.4.4)': { ...full, test: { ...full.test, sandbox: { active: false, profile: 'none' } } },
    'không có mã băm cấu hình test (v5.4.4)': { ...full, test: { ...full.test, config: null } },
  };
  const okRun = { evidence: T.sealEvidence(full), reviewedTree: 'TREE', reviewedCommit: 'C', baseSha: 'B', branchName: 'od/x', baseBranch: 'main' };
  assert.equal(T.evidenceBlock(okRun), null, 'bằng chứng đủ thì không chặn');
  for (const [name, ev] of Object.entries(bad)) {
    const run = { ...okRun, evidence: ev && ('verdict' in ev ? T.sealEvidence(ev) : ev) };
    const blk = T.evidenceBlock(run);
    assert.ok(blk, `${name}: phải chặn`);
    // Thiếu (không có) thì là no_evidence; có nhưng lệch thì là stale_evidence. Mỗi lớp kiểm có mã riêng.
    assert.equal(blk.code, name === 'commit test khác commit review' ? 'stale_evidence' : 'no_evidence', name);
    const q = T.mergeQuestion(run);
    assert.ok(!q.options.some((o) => ['merge', 'pr'].includes(o.id)), `${name}: không có Merge/PR`);
  }
});

// ---------- 3. GIT EFFECT: merge/push chính SHA đã review, không dùng tên nhánh có thể đổi ----------
function grun() {
  const repo = makeRepo();
  const wt = E.createWorktree(repo, T.newId('run'));
  const run = { id: T.newId('run'), repoCwd: repo, ...wt, title: 'g', steps: [], notes: [] };
  fs.writeFileSync(path.join(wt.worktreePath, 'feature.js'), 'f\n');
  if (typeof E.pinReviewed === 'function') E.pinReviewed(run);
  else { git(wt.worktreePath, 'add', '-A'); git(wt.worktreePath, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'feature'); run.reviewedTree = E.snapshotTree(wt.worktreePath); }
  return { repo, run, wt: wt.worktreePath };
}
const C = (cwd, ...a) => git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a);

test('v5.4.3 git effect: nhánh bị đổi sau review (thêm commit rồi revert, amend, đổi ref) dù cây giống hệt thì không merge; merge đúng SHA đã pin', async () => {
  const tampers = {
    'commit thêm rồi revert (lịch sử chứa thứ chưa review)': ({ wt }) => { fs.writeFileSync(path.join(wt, 'secret.txt'), 's\n'); C(wt, 'add', '-A'); C(wt, 'commit', '-qm', 'x'); fs.rmSync(path.join(wt, 'secret.txt')); C(wt, 'add', '-A'); C(wt, 'commit', '-qm', 'y'); },
    'amend (cùng cây, SHA khác)': ({ wt }) => { C(wt, 'commit', '-q', '--amend', '-m', 'amended'); },
    'đổi ref nhánh bằng update-ref': ({ wt, run }) => { const t = git(wt, 'rev-parse', 'HEAD^{tree}'); const other = C(wt, 'commit-tree', t, '-p', git(wt, 'rev-parse', 'HEAD'), '-m', 'z'); git(wt, 'update-ref', `refs/heads/${run.branchName}`, other); },
  };
  for (const [name, tamper] of Object.entries(tampers)) {
    const g = grun();
    const before = git(g.repo, 'rev-parse', 'HEAD');
    tamper(g);
    await assert.rejects(() => E.mergeRun(g.run), (e) => ['stale_target', 'pin_mismatch'].includes(e.code), name);
    assert.equal(git(g.repo, 'rev-parse', 'HEAD'), before, `${name}: không merge gì`);
  }
  const g = grun();
  const base = git(g.repo, 'rev-parse', 'HEAD');
  await E.mergeRun(g.run);
  assert.equal(git(g.repo, 'rev-parse', 'HEAD^2'), g.run.reviewedCommit, 'merge đúng commit đã pin');
  assert.equal(git(g.repo, 'rev-parse', 'HEAD^1'), base);
  assert.equal(git(g.repo, 'rev-parse', 'HEAD^{tree}'), g.run.reviewedTree);
});

test('v5.4.3 git effect: commit đã pin không có commit gốc trong lịch sử, hay worktree còn thay đổi chưa commit, thì không merge', async () => {
  const g = grun();
  const t = git(g.wt, 'rev-parse', 'HEAD^{tree}');
  const orphan = C(g.wt, 'commit-tree', t, '-m', 'orphan');
  git(g.wt, 'reset', '-q', '--hard', orphan);
  Object.assign(g.run, { reviewedCommit: orphan, reviewedTree: t });
  const before = git(g.repo, 'rev-parse', 'HEAD');
  await assert.rejects(() => E.mergeRun(g.run), (e) => ['base_not_ancestor', 'pin_mismatch'].includes(e.code));
  assert.equal(git(g.repo, 'rev-parse', 'HEAD'), before);
  const g2 = grun(); fs.writeFileSync(path.join(g2.wt, 'late.txt'), 'l\n');
  await assert.rejects(() => E.mergeRun(g2.run), (e) => ['stale_target', 'pin_mismatch'].includes(e.code), 'thay đổi sau review không được commit lúc merge');
});

test('v5.4.3 git effect: PR khi commit gốc trên remote chưa xác minh (khác commit gốc đã test) thì HOLD, không push gì', async () => {
  const g = grun();
  const remote = tmp('od543r-'); git(remote, 'init', '-q', '--bare');
  // v5.4.6: broker chỉ nhận giao thức được cấp; đường dẫn trần bị từ chối sớm hơn (transport_denied). Dùng file:// (test bật).
  if (!process.env.OPENDUET_REMOTE_TRANSPORTS) process.env.OPENDUET_REMOTE_TRANSPORTS = 'https,ssh,file';
  git(g.repo, 'remote', 'add', 'origin', `file://${remote}`);
  const mainBranch = git(g.repo, 'symbolic-ref', '--short', 'HEAD');
  // Remote có nhánh đích ở commit khác commit gốc đã test.
  const other = tmp('od543c-'); git(other, 'clone', '-q', remote, '.'); fs.writeFileSync(path.join(other, 'x.txt'), 'x\n'); C(other, 'add', '-A'); C(other, 'commit', '-qm', 'remote moved'); git(other, 'push', '-q', 'origin', `HEAD:refs/heads/${mainBranch}`);
  g.run.baseBranch = mainBranch;
  const o = eorch();
  await assert.rejects(o.openPr(g.run, E.effectBinding(g.run)), (e) => e.code === 'pr_base_unverified' && e.applied === false);
  assert.equal(git(remote, 'branch', '--list', g.run.branchName), '', 'không push nhánh nào');
});

// ---------- 3b. GIT EFFECT: tác động không xác nhận được thì UNKNOWN, không hỏi duyệt lại, không tự làm lại ----------
test('v5.4.3 git effect: merge không xác nhận được (merge_unknown) -> dừng UNKNOWN, không báo xong, không hỏi Merge lại, không chạy lại', async () => {
  const dir = tmp('od543u-'); let merges = 0;
  const orchestrator = { busy: new Map(), stoppers: new Map(), idle: () => Promise.resolve(), onRunUpdate() {}, stopRun() {}, openPr: () => Promise.resolve(), resume() {} };
  const engine = { isGitRepo: () => true, worktreeTree: () => 'TREE', mergeRun: () => { merges++; throw Object.assign(new Error('không xác nhận'), { code: 'merge_unknown' }); }, cleanupWorktree: () => {} };
  const gitx = { inspect: (cwd) => ({ cwd, identity: 'ID1', branch: 'main' }), headOf: (c, b) => (b === 'main' ? 'B' : 'C') };
  const repo = { id: 'repo_a', name: 'a', cwd: dir, trust: 'trusted' };
  const task = Object.assign(T.newTask({ objective: 'x', repoId: 'repo_a', baseBranch: 'main' }), { repoCwd: dir, repoIdentity: 'ID1', grant: { edit: true, by: 'user_command' } });
  const ev = T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'npm test', exit: 0, tree: 'TREE', base: 'B', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'TREE', commit: 'C' });
  task.run = { id: 'run_1', taskId: task.id, status: 'await_merge', repoCwd: dir, baseBranch: 'main', baseSha: 'B', branchName: 'od/x', worktreePath: dir, useWorktree: true, steps: [], notes: [], evidence: ev, reviewedTree: 'TREE', reviewedCommit: 'C' };
  const journal = []; const worker = new Worker({ orchestrator, engine, git: gitx, getRepo: () => repo, getRules: () => [{ class: 'shared', mode: 'allow' }], getTask: () => task, journal: { append: (e) => journal.push(e) }, onChange() {}, trustOk: () => true });
  worker.askMerge(task);
  assert.ok(task.question.options.some((o) => o.id === 'merge'));
  const q = task.question;
  const r = await worker.answer(task, { questionId: q.id, choice: 'merge' });
  assert.equal(r.status, 409); assert.equal(r.body.code, 'merge_unknown');
  assert.equal(task.state, 'stopped'); assert.equal(task.outcome, 'unknown', 'không rõ kết quả, không phải xong hay lỗi');
  assert.equal(task.run.status, 'unknown'); assert.equal(task.question, null, 'không hỏi Merge lại');
  assert.ok(journal.some((e) => e.type === 'effect' && e.decision === 'unknown'));
  const r2 = await worker.answer(task, { questionId: q.id, choice: 'merge' });
  assert.notEqual(r2.status, 200); assert.equal(merges, 1, 'không chạy lại tác động');
});

test('v5.4.3 quyền trần: việc con mang grant "via" mà mục tiêu cha không còn (mồ côi) thì fail closed; cha có quyền thì được', () => {
  const tasks = new Map();
  const w = new Worker({ orchestrator: { busy: new Map(), stoppers: new Map() }, engine: {}, git: {}, getRepo: () => ({ id: 'r', cwd: '/x' }), getRules: () => [], getTask: (id) => tasks.get(id), journal: { append() {} }, onChange() {} });
  const child = Object.assign(T.newTask({ objective: 'c', repoId: 'r' }), { kind: 'work', parentId: 'goal_missing', grant: { edit: true, by: 'user_command', via: 'goal_missing' } });
  assert.equal(w.authority(child)?.code, 'authority_ceiling', 'mồ côi: không sửa được');
  const parent = Object.assign(T.newTask({ objective: 'p', repoId: 'r' }), { id: 'goal_missing', kind: 'goal', grant: { edit: true, by: 'user_command' } });
  tasks.set(parent.id, parent);
  assert.equal(w.authority(child), null, 'cha có quyền: được');
  parent.denyWrite = true;
  assert.equal(w.authority(child)?.code, 'authority_ceiling', 'cha deny-write: không sửa được');
});

// ---------- Các lớp phòng thủ của bằng chứng và pin, kiểm trực tiếp (mỗi lớp phải tự đứng được) ----------
test('v5.4.3 bằng chứng (lớp 2: so snapshot sau test): mọi kiểu đổi trong snapshot bị phát hiện, kể cả khi lớp chỉ đọc hỏng', () => {
  const mk = () => { const r = erun('true'); const snap = E.makeTestSnapshot(r); return { r, snap }; };
  const unlock = (snap) => { for (const d of [snap.src]) { fs.chmodSync(d, 0o755); } fs.chmodSync(path.join(snap.src, 'work.js'), 0o644); };
  { const { r, snap } = mk(); assert.equal(E.snapshotUnchanged(r, snap), true, 'chưa đổi: khớp'); E.dropTestSnapshot(snap); }
  const attacks = {
    'đổi nội dung': (src) => fs.writeFileSync(path.join(src, 'work.js'), 'module.exports = 2;\n'),
    'thêm file': (src) => fs.writeFileSync(path.join(src, 'extra.js'), 'x'),
    'xoá file': (src) => fs.unlinkSync(path.join(src, 'work.js')),
    'đổi bit thực thi': (src) => fs.chmodSync(path.join(src, 'work.js'), 0o755),
    'thay file bằng symlink': (src) => { fs.unlinkSync(path.join(src, 'work.js')); fs.symlinkSync('/etc/hostname', path.join(src, 'work.js')); },
    'thay file bằng thư mục': (src) => { fs.unlinkSync(path.join(src, 'work.js')); fs.mkdirSync(path.join(src, 'work.js')); },
  };
  for (const [name, attack] of Object.entries(attacks)) {
    const { r, snap } = mk(); unlock(snap); attack(snap.src);
    assert.equal(E.snapshotUnchanged(r, snap), false, name);
    E.dropTestSnapshot(snap);
  }
});

test('v5.4.3 bằng chứng (lớp 1: nguồn chỉ đọc do sandbox cưỡng chế): test tự mở quyền ghi, sửa rồi khôi phục y hệt (nội dung và quyền) vẫn không PASS', { skip: !SANDBOX.active && 'cần bubblewrap' }, async () => {
  const o = eorch();
  const cmd = `${NODE} -e "const fs=require('fs');const o=fs.readFileSync('work.js');const m=fs.statSync('work.js').mode;const dm=fs.statSync('.').mode;fs.chmodSync('.',0o755);fs.chmodSync('work.js',0o644);fs.writeFileSync('work.js','module.exports=2;');fs.writeFileSync('work.js',o);fs.chmodSync('work.js',m&0o777);fs.chmodSync('.',dm&0o777)"`;
  const r = erun(cmd);
  const ok = await o.testAndFix(r);
  assert.ok(!ok || !r.testEvidence || r.testEvidence.tree === null, 'sửa rồi khôi phục y hệt: không thành bằng chứng');
});

test('v5.4.3 bằng chứng: không có sandbox thì bằng chứng không bao giờ khai readOnly (không chặn merge giả)', () => {
  const { execFileSync } = require('child_process');
  const script = `const E=require('./orchestrator');const T=require('./core/tasks');const {makeRepo}=require('./testlib/e2e');const fs=require('fs'),path=require('path');
const repo=makeRepo();const wt=E.createWorktree(repo,T.newId('run'));fs.writeFileSync(path.join(wt.worktreePath,'work.js'),'module.exports = 1;\\n');
const r={id:T.newId('run'),repoCwd:repo,...wt,title:'e',agents:{coder:'codex'},agentLabels:{},models:{},testCmd:'true',maxRetries:0,steps:[],notes:[],status:'running',useWorktree:true};
const o=new E.Orchestrator({agents:[{id:'codex',installed:true}],getConnection:()=>null,readMemory:()=>'',appendMemory(){},onRunUpdate(){},onStepOutput(){},onNotify(){}});
o.testAndFix(r).then((p)=>{console.log('OD543RES '+JSON.stringify({p,ro:r.testEvidence&&r.testEvidence.readOnly,tree:r.testEvidence&&r.testEvidence.tree}));});`;
  if (process.getuid && process.getuid() === 0) return; // root không được tắt sandbox (đã có test riêng)
  const out = execFileSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: Object.fromEntries(Object.entries({ ...process.env, OPENDUET_SANDBOX: 'off' }).filter(([k]) => k !== 'NODE_TEST_CONTEXT')), encoding: 'utf8' }).split('\n').find((l) => l.startsWith('OD543RES '));
  assert.ok(out, 'tiến trình con chạy xong');
  const res = JSON.parse(out.slice(9));
  assert.notEqual(res.ro, true, 'không sandbox: readOnly không được true');
  assert.equal(res.tree, null, 'không sandbox: không có tree trong bằng chứng');
});

test('v5.4.3 git effect: verifyPinned từ chối khi cây của commit đã pin khác cây đã review, hay thiếu cây/commit gốc', () => {
  const r = erun('true');
  E.pinReviewed(r); r.reviewedTree = git(r.worktreePath, 'rev-parse', 'HEAD^{tree}'); r.baseSha = r.baseSha || git(r.repoCwd, 'rev-parse', 'HEAD');
  assert.equal(E.verifyPinned(r), r.reviewedCommit, 'đúng thì trả SHA đã pin');
  for (const [name, patch] of [['cây khác', { reviewedTree: '0'.repeat(40) }], ['thiếu cây', { reviewedTree: null }], ['thiếu commit gốc', { baseSha: null }]]) {
    assert.throws(() => E.verifyPinned({ ...r, ...patch }), (e) => e.code === (name === 'cây khác' ? 'stale_target' : 'pin_mismatch'), name);
  }
});

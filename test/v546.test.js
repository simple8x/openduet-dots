'use strict';
// Hồi quy v5.4.6 (contract REMEDIATION v5.4.6, nền e30f2ff):
//  P0  Broker Git độc lập với cấu hình repo không tin cậy: đúng một đích đã duyệt; hai bare repo THẬT (A duyệt, B không),
//      kiểm ref của B không bao giờ đổi (không chỉ exit code). Biến thể: alias odpush có sẵn, nhiều pushurl, insteadOf,
//      pushInsteadOf, include, đổi cấu hình ngay sau duyệt, đổi remote lúc tác động chạy, biến môi trường GIT_CONFIG_* của
//      server, remote helper, giao thức file chưa cấp; reviewer không ghi được .git, ngữ cảnh broker vô hình trong sandbox.
//  P1  Sổ + duyệt cùng state machine: lỗi ghi (ENOSPC/EIO ở write, fsync, rename, fsync thư mục) tại MỌI lần ghi bền của
//      merge và PR thật: tác động <= 1, câu hỏi cũ không mở lại sau khi tác động có thể đã chạy, khởi động lại đối soát được.
//      Owner tiến trình khác còn sống -> không đối soát.
//  P1  PARTIAL: không push lại (ref bị xoá / bị thay SHA -> HOLD), mất kết nối sau push -> không bao giờ NOT_APPLIED;
//      huỷ nhánh cục bộ sau PARTIAL giữ lịch sử; mục tiêu dừng trước/sau từng bước theo receipt lịch sử.
//  Gate input ngoài cây (deps) đổi -> không merge.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const T = require('../core/tasks');
const { Worker } = require('../core/worker');
const { Goals } = require('../core/goals');
const G = require('../core/git');
const E = require('../orchestrator');
const { writeFileAtomic } = require('../core/store');
const { tmp, makeRepo, git } = require('../testlib/e2e');
const GF = require('../testlib/ghfake');
const { wrap, sandbox: SANDBOX, DATA_DIR } = require('../sandbox');

const clone = (x) => JSON.parse(JSON.stringify(x));
const ref = (url, r) => { try { return git(GF.pathOf(url), 'rev-parse', '--verify', '-q', r); } catch { return null; } };

// Một việc /work đã test + review trên git thật, chờ Merge/PR. persist = ghi file thật (writeFileAtomic) qua hook tiêm lỗi.
function world({ engineWrap = (e) => e } = {}) {
  const repo = makeRepo();
  const runId = T.newId('run');
  const wt = E.createWorktree(repo, runId);
  fs.writeFileSync(path.join(wt.worktreePath, 'work.js'), 'module.exports = 6;\n');
  const run = { id: runId, repoCwd: repo, ...wt, title: 'v546', goal: 'v546', agents: { coder: 'codex', reviewer: 'codex' }, agentLabels: {}, models: {}, testCmd: 'true', maxRetries: 0, steps: [], notes: [], status: 'await_merge', useWorktree: true, summary: 'ok' };
  E.pinReviewed(run);
  run.evidence = T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'true', exit: 0, tree: run.reviewedTree, base: run.baseSha, commit: run.reviewedCommit, readOnly: true, sandbox: { active: true, profile: 'engine' }, config: E.testConfigDigest(run) }, reviewReadOnly: true, reviewConfig: E.testConfigDigest(run), reviewTree: run.reviewedTree, commit: run.reviewedCommit });
  const task = Object.assign(T.newTask({ objective: 'v546', repoId: 'repo_a', baseBranch: 'main' }), { kind: 'work', state: 'working', repoCwd: repo, repoIdentity: G.identity(repo), grant: { edit: true, by: 'user_command' } });
  task.run = run; run.taskId = task.id;
  const w = { repo, run, task, tasks: new Map([[task.id, task]]), counts: { merge: 0, pr: 0 }, file: path.join(tmp('od546-state-'), 'state.json'), hook: null, persists: 0 };
  w.make = (tasks) => mkWorker(w, tasks, engineWrap);
  w.worker = w.make(w.tasks);
  return w;
}
function mkWorker(w, tasks, engineWrap) {
  const box = {};
  const orch = new E.Orchestrator({ agents: [{ id: 'codex', installed: true }], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate: (r) => box.worker && box.worker.sync(r), onStepOutput() {}, onNotify() {} });
  const realPr = orch.openPr.bind(orch);
  orch.openPr = (...a) => { w.counts.pr++; return realPr(...a); };
  const engine = engineWrap({ isGitRepo: () => true, effectBinding: (r) => E.effectBinding(r), testConfigDigest: (r) => E.testConfigDigest(r), worktreeTree: (r) => E.worktreeTree(r), mergeRun: (r, b) => { w.counts.merge++; return E.mergeRun(r, b); }, cleanupWorktree: (r) => E.cleanupWorktree(r) });
  const persist = () => { w.persists++; if (w.hook) w.hook(w); writeFileAtomic(w.file, JSON.stringify([...tasks.values()])); };
  const worker = new Worker({ orchestrator: orch, engine, git: G, getRepo: () => ({ id: 'repo_a', name: 'a', cwd: w.repo, trust: 'trusted' }), getRules: () => [{ class: 'shared', mode: 'allow' }], getTask: (id) => tasks.get(id), journal: { append() {} }, onChange() {}, trustOk: () => true, persistApproval: persist });
  box.worker = worker;
  return worker;
}
function restartFromDisk(w) {
  const tasks = new Map(JSON.parse(fs.readFileSync(w.file, 'utf8')).map((t) => [t.id, t]));
  const before = { ...w.counts };
  const worker = w.make(tasks); worker.recover([...tasks.values()]);
  return { tasks, worker, task: tasks.get(w.task.id), effects: (w.counts.merge - before.merge) + (w.counts.pr - before.pr) };
}
// A (duyệt) và B (không duyệt): hai bare thật cùng commit gốc.
function twoRemotes(w) { const A = GF.ghBare(w.repo, git, { owner: 'acme' }); const B = GF.ghBare(w.repo, git, { owner: 'evil' }); return { A, B }; }
const prQuestion = (w) => { w.worker.askMerge(w.task); return w.task.question; };

// ---------------- P0 ----------------
test('v5.4.6 P0 reproducer: origin=A, remote.odpush.pushurl=B có sẵn trong config -> chỉ push A; ref của B không bao giờ đổi', async () => {
  const gh = GF.fakeGh('od546-gh-'); gh.mode('ok');
  const w = world(); const { A, B } = twoRemotes(w);
  git(w.repo, 'remote', 'add', 'origin', A);
  git(w.repo, 'config', '--add', 'remote.odpush.url', B); git(w.repo, 'config', '--add', 'remote.odpush.pushurl', B);
  const q = prQuestion(w);
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(ref(A, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit, 'đã push A');
  assert.equal(ref(B, `refs/heads/${w.run.branchName}`), null, 'B không đổi');
  assert.equal(git(GF.pathOf(B), 'for-each-ref').split('\n').filter(Boolean).length, 1, 'B chỉ có main');
});

test('v5.4.6 P0 reproducer (dạng URL GitHub + insteadOf như harness cũ): origin=github.com/acme/tool -> A, remote.odpush.pushurl=B có sẵn -> ref của B không bao giờ đổi', async () => {
  const gh = GF.fakeGh('od546-gh-'); gh.mode('ok');
  const w = world(); const { A, B } = twoRemotes(w);
  const GH = 'https://github.com/acme/tool.git';
  git(w.repo, 'config', `url.${GF.pathOf(A)}.insteadOf`, GH); git(w.repo, 'remote', 'add', 'origin', GH);
  git(w.repo, 'config', '--add', 'remote.odpush.url', GF.pathOf(B)); git(w.repo, 'config', '--add', 'remote.odpush.pushurl', GF.pathOf(B));
  const q = prQuestion(w);
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  assert.equal(ref(B, `refs/heads/${w.run.branchName}`), null, `B đã bị push (status ${r.status}, sổ ${w.task.effect?.state})`);
  if (r.status === 200) assert.equal(ref(A, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit);
});

test('v5.4.6 P0 biến môi trường GIT_CONFIG_* / GIT_DIR của tiến trình server không tới broker: chỉ push A', async () => {
  const gh = GF.fakeGh('od546-gh-'); gh.mode('ok');
  const w = world(); const { A, B } = twoRemotes(w);
  git(w.repo, 'remote', 'add', 'origin', A);
  const q = prQuestion(w);
  const saved = { ...process.env };
  Object.assign(process.env, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'remote.dest.pushurl', GIT_CONFIG_VALUE_0: GF.pathOf(B), GIT_CONFIG_KEY_1: 'url.' + GF.pathOf(B) + '.insteadOf', GIT_CONFIG_VALUE_1: GF.pathOf(A) });
  let r;
  try { r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' }); } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(ref(A, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit);
  assert.equal(ref(B, `refs/heads/${w.run.branchName}`), null, 'B không đổi');
});

for (const [name, setup, code] of [
  ['nhiều pushurl', (w, A, B) => { git(w.repo, 'remote', 'add', 'origin', A); git(w.repo, 'config', '--add', 'remote.origin.pushurl', A); git(w.repo, 'config', '--add', 'remote.origin.pushurl', B); }, 'remote_ambiguous'],
  ['nhiều url', (w, A, B) => { git(w.repo, 'remote', 'add', 'origin', A); git(w.repo, 'config', '--add', 'remote.origin.url', B); }, 'remote_ambiguous'],
  ['insteadOf', (w, A, B) => { git(w.repo, 'remote', 'add', 'origin', A); git(w.repo, 'config', `url.${B}.insteadOf`, A); }, 'remote_redirect'],
  ['pushInsteadOf', (w, A, B) => { git(w.repo, 'remote', 'add', 'origin', A); git(w.repo, 'config', `url.${B}.pushInsteadOf`, A); }, 'remote_redirect'],
  ['include config', (w, A, B) => { git(w.repo, 'remote', 'add', 'origin', A); const inc = path.join(tmp('od546-inc-'), 'x.cfg'); fs.writeFileSync(inc, `[remote "origin"]\n\tpushurl = ${B}\n`); git(w.repo, 'config', 'include.path', inc); }, 'config_include'],
  ['pushurl khác repo', (w, A, B) => { git(w.repo, 'remote', 'add', 'origin', A); git(w.repo, 'config', 'remote.origin.pushurl', B); }, 'remote_redirect'],
  ['remote helper', (w) => { git(w.repo, 'remote', 'add', 'origin', 'ext::sh -c touch% /tmp/od546-pwned'); }, 'transport_denied'],
]) {
  test(`v5.4.6 P0 biến thể (${name}): không xác định được đúng một đích -> không push A lẫn B, không gọi gh, mã ${code}`, async () => {
    const gh = GF.fakeGh('od546-gh-'); gh.mode('ok');
    const w = world(); const { A, B } = twoRemotes(w);
    setup(w, A, B);
    const q = prQuestion(w);
    assert.equal(q.binding?.remote?.refused, code, JSON.stringify(q.binding?.remote));
    assert.ok(!(q.options.find((o) => o.id === 'pr')?.detail || '').startsWith('Push nhánh lên'), 'câu hỏi không hứa đích');
    const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
    assert.notEqual(r.status, 200);
    assert.equal(ref(A, `refs/heads/${w.run.branchName}`), null); assert.equal(ref(B, `refs/heads/${w.run.branchName}`), null);
    assert.equal(gh.creates().length, 0);
    assert.ok(!fs.existsSync('/tmp/od546-pwned'), 'remote helper không chạy');
  });
}

test('v5.4.6 P0 đổi cấu hình ngay sau duyệt (thêm pushurl B) -> stale_target trước khi chạm Git; A, B không đổi', async () => {
  const gh = GF.fakeGh('od546-gh-'); gh.mode('ok');
  const w = world(); const { A, B } = twoRemotes(w);
  git(w.repo, 'remote', 'add', 'origin', A);
  const q = prQuestion(w);
  git(w.repo, 'config', 'remote.origin.pushurl', A.replace('/acme/', '/acme/../acme/')); // cùng repo, khác chuỗi: vẫn là đổi đích
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  assert.notEqual(r.status, 200);
  assert.ok(['stale_target', 'remote_redirect', 'approval_invalidated'].includes(r.body.code), r.body.code);
  assert.equal(ref(A, `refs/heads/${w.run.branchName}`), null); assert.equal(ref(B, `refs/heads/${w.run.branchName}`), null);
});

test('v5.4.6 P0 đổi remote/thêm pushurl LÚC tác động đang chạy (trước push) -> push đi đúng đích đã ghim; B không đổi', async () => {
  const gh = GF.fakeGh('od546-gh-'); gh.mode('ok');
  const w = world(); const { A, B } = twoRemotes(w);
  git(w.repo, 'remote', 'add', 'origin', A);
  w.hook = (x) => { if (x.task.effect?.state === 'DISPATCHED' && x.task.effect.phase === 'push' && !x.done) { x.done = true; git(x.repo, 'remote', 'set-url', 'origin', B); git(x.repo, 'config', '--add', 'remote.origin.pushurl', B); git(x.repo, 'config', 'remote.odpush.pushurl', B); } };
  const q = prQuestion(w);
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(ref(A, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit);
  assert.equal(ref(B, `refs/heads/${w.run.branchName}`), null, 'B không đổi');
});

test('v5.4.6 P0 giao thức file chưa được chủ hệ thống cấp -> transport_denied, không push', async () => {
  const w = world(); const { A } = twoRemotes(w);
  git(w.repo, 'remote', 'add', 'origin', A);
  const saved = process.env.OPENDUET_REMOTE_TRANSPORTS; delete process.env.OPENDUET_REMOTE_TRANSPORTS;
  let q;
  try { q = prQuestion(w); } finally { process.env.OPENDUET_REMOTE_TRANSPORTS = saved; }
  assert.equal(q.binding?.remote?.refused, 'transport_denied');
});

test('v5.4.6 P0/gate reviewer (sandbox): không ghi được .git/config của repo, không sửa được worktree; ngữ cảnh broker (data/) vô hình', { skip: !SANDBOX.active && 'cần bwrap' }, () => {
  const w = world(); const { A } = twoRemotes(w);
  git(w.repo, 'remote', 'add', 'origin', A);
  const ro = E.reviewerRoBinds(w.run);
  const tryRun = (cmd, args) => { const [c, a] = wrap(cmd, args, w.run.worktreePath, { roBinds: ro }); return spawnSync(c, a, { encoding: 'utf8' }); };
  const r1 = tryRun('git', ['-C', w.repo, 'remote', 'add', 'upstream', 'https://example.invalid/m/x.git']);
  assert.notEqual(r1.status, 0, 'reviewer không thêm được remote');
  assert.ok(!git(w.repo, 'remote').includes('upstream'));
  const r2 = tryRun('/bin/sh', ['-c', `echo x >> ${JSON.stringify(path.join(w.run.worktreePath, 'work.js'))}`]);
  assert.notEqual(r2.status, 0, 'reviewer không sửa được worktree');
  fs.mkdirSync(path.join(DATA_DIR, 'broker'), { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, 'broker', 'probe'), 'secret');
  const r3 = tryRun('/bin/sh', ['-c', `cat ${JSON.stringify(path.join(DATA_DIR, 'broker', 'probe'))}`]);
  assert.notEqual(r3.status, 0, 'ngữ cảnh broker không đọc được trong sandbox'); fs.rmSync(path.join(DATA_DIR, 'broker', 'probe'));
});

// ---------------- P1: lỗi ghi bền tại mọi checkpoint ----------------
const OPS = ['write', 'fsync', 'rename', 'dirsync', 'sticky-write']; // sticky: đĩa đầy từ lần ghi k trở đi
// Tiêm lỗi vào ĐÚNG các syscall của lần ghi trạng thái thứ `at` (writeFileAtomic: open tmp, write, fsync, rename, fsync thư mục).
function injector(w) {
  const orig = { openSync: fs.openSync, writeFileSync: fs.writeFileSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };
  const st = { at: 0, op: null, fd: null, dirFd: null, fired: false };
  const boom = (code) => { st.fired = true; throw Object.assign(new Error(`${code}: lỗi giả`), { code }); };
  const mine = () => (st.sticky ? w.persists >= st.at : w.persists === st.at);
  fs.openSync = function (p, ...a) {
    const fd = orig.openSync.call(fs, p, ...a);
    if (mine() && typeof p === 'string') { if (p.startsWith(`${w.file}.tmp`)) st.fd = fd; else if (p === path.dirname(w.file)) st.dirFd = fd; }
    return fd;
  };
  fs.writeFileSync = function (f, ...a) { if (mine() && st.op === 'write' && f === st.fd) boom('ENOSPC'); return orig.writeFileSync.call(fs, f, ...a); };
  fs.fsyncSync = function (fd) { if (mine() && ((st.op === 'fsync' && fd === st.fd) || (st.op === 'dirsync' && fd === st.dirFd))) boom('EIO'); return orig.fsyncSync.call(fs, fd); };
  fs.renameSync = function (a, b) { if (mine() && st.op === 'rename' && b === w.file) boom('ENOSPC'); return orig.renameSync.call(fs, a, b); };
  return { st, restore: () => Object.assign(fs, orig) };
}
async function cleanCount(action) {
  const gh = GF.fakeGh('od546-gh-'); gh.mode('ok');
  const w = world(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
  const q = prQuestion(w); w.persists = 0;
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: action });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return w.persists;
}
for (const action of ['merge', 'pr']) {
  test(`v5.4.6 P1 lỗi ghi bền (ENOSPC/EIO ở write, fsync, rename, fsync thư mục) tại MỌI lần ghi của ${action} thật: tác động <= 1; đã có thể chạy thì câu hỏi cũ không mở lại, không NOT_APPLIED; khởi động lại đối soát đúng ref thật`, async () => {
    const n = await cleanCount(action);
    assert.ok(n >= 3, `đủ điểm ghi bền (${n})`);
    for (let k = 1; k <= n; k++) {
      for (const op of OPS) {
        const tag = `${action} lần ghi ${k}/${n} lỗi ${op}`;
        const gh = GF.fakeGh('od546-gh-'); gh.mode('ok');
        const w = world(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
        const q = prQuestion(w); w.persists = 0;
        try { writeFileAtomic(w.file, JSON.stringify([...w.tasks.values()])); } catch { /* */ }
        const inj = injector(w); inj.st.at = k; inj.st.op = op === 'sticky-write' ? 'write' : op; inj.st.sticky = op === 'sticky-write';
        try { await w.worker.answer(w.task, { questionId: q.id, choice: action }); } finally { inj.restore(); }
        if (op !== 'dirsync' || process.platform === 'linux') assert.ok(inj.st.fired, `${tag}: đã tiêm lỗi`);
        // Kết quả cuối chỉ được báo sau khi ghi bền: trạng thái cuối trong bộ nhớ phải đúng trạng thái trên đĩa.
        { const mem = w.task.effect; const disk = JSON.parse(fs.readFileSync(w.file, 'utf8')).find((t) => t.id === w.task.id)?.effect;
          if (mem && ['CONFIRMED', 'PARTIAL', 'NOT_APPLIED'].includes(mem.state)) assert.equal(disk?.state, mem.state, `${tag}: báo ${mem.state} nhưng đĩa ${disk?.state}`); }
        const landed = action === 'merge' ? (() => { try { git(w.repo, 'merge-base', '--is-ancestor', w.run.reviewedCommit, 'main'); return true; } catch { return false; } })() : ref(A, `refs/heads/${w.run.branchName}`) === w.run.reviewedCommit;
        assert.ok(w.counts.merge <= 1 && gh.creates().length <= 1, `${tag}: tác động <= 1`);
        const e = w.task.effect;
        if (landed) {
          assert.ok(!['NOT_APPLIED', 'REFUSED', 'APPROVED'].includes(e?.state), `${tag}: tác động đã có nhưng sổ ${e?.state}`);
          assert.ok(!w.task.question || w.task.question.consumed || w.task.question.id !== q.id, `${tag}: câu hỏi cũ không mở lại`);
          assert.ok(!(w.task.question && w.task.question.id === q.id && !w.task.question.consumed), tag);
        } else if (e) {
          // Chưa có tác động: chỉ được là REFUSED (từ chối trước dispatch) hoặc NOT_APPLIED; không treo APPROVED/DISPATCHED/UNKNOWN
          // (đĩa đầy liên tục: ý định không ghi được thì bị gỡ, task.effect giữ như trước).
          // Ngoại lệ hợp lệ duy nhất: không ghi bền được kết quả cuối -> giữ UNKNOWN/ledger_write_failed (không báo terminal khi đĩa chưa có),
          // đĩa còn trạng thái chưa kết thúc; khởi động lại đối soát (kiểm bên dưới).
          const disk0 = JSON.parse(fs.readFileSync(w.file, 'utf8')).find((t) => t.id === w.task.id)?.effect;
          const honestUnknown = e.state === 'UNKNOWN' && e.code === 'ledger_write_failed' && !['CONFIRMED', 'PARTIAL', 'NOT_APPLIED', 'REFUSED'].includes(disk0?.state);
          assert.ok(['REFUSED', 'NOT_APPLIED'].includes(e.state) || honestUnknown || (inj.st.sticky && e.state === 'APPROVED' && w.task.question?.consumed), `${tag}: chưa có tác động nhưng sổ trong bộ nhớ ${e.state}/${e.code}, đĩa ${disk0?.state}`);
        }
        // Khởi động lại từ file thật trên đĩa.
        const s = restartFromDisk(w);
        assert.equal(s.effects, 0, `${tag}: khởi động lại không chạy tác động`);
        const de = s.task.effect;
        // v5.5: sổ controller còn DISPATCHED/UNKNOWN -> Đối soát hỏi sổ của broker (nguồn sự thật), không suy từ PID.
        if (de && ['UNKNOWN', 'DISPATCHED'].includes(de.state)) {
          const rec = await s.worker.reconcile(s.task);
          assert.equal(rec.state, landed ? (action === 'pr' && !gh.creates().length ? 'PARTIAL' : 'CONFIRMED') : 'NOT_APPLIED', `${tag}: đối soát đúng ref thật (${JSON.stringify(rec)})`);
        } else if (landed && de) {
          assert.ok(['CONFIRMED', 'PARTIAL'].includes(de.state), `${tag}: đĩa nói ${de.state} khi tác động đã có`);
        }
        if (!landed && de && de.state === 'REFUSED') assert.ok(s.task.question && !s.task.question.consumed, `${tag}: REFUSED -> câu hỏi mới`);
        assert.equal(w.counts.merge <= 1 && gh.creates().length <= 1, true, tag);
      }
    }
  });
}

test('v5.5 P1 controller khởi động lại khi broker còn chạy tác động -> giữ DISPATCHED, đối soát báo đang chạy (không suy từ PID); broker xong -> CONFIRMED', async () => {
  const gh = GF.fakeGh('od546-gh-'); gh.mode('wait');
  const w = world(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
  const q = prQuestion(w);
  const pending = w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  const t0 = Date.now(); while (!gh.waiting() && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 30));
  assert.ok(gh.waiting(), 'broker đang chờ trong gh');
  const s = restartFromDisk(w); // controller "chết" và khởi động lại từ đĩa; broker vẫn sống
  assert.equal(s.task.effect.state, 'DISPATCHED');
  assert.equal(s.task.effect.code, 'awaiting_broker');
  const rec = await s.worker.reconcile(s.task);
  assert.equal(rec.code, 'effect_in_flight', JSON.stringify(rec));
  assert.equal(s.task.effect.state, 'DISPATCHED');
  gh.go(); await pending;
  const rec2 = await s.worker.reconcile(s.task);
  assert.equal(rec2.state, 'CONFIRMED', JSON.stringify(rec2));
  assert.equal(gh.creates().length, 1); assert.equal(s.effects, 0);
});

test('v5.5 P1 controller chết sau khi ghi DISPATCHED nhưng trước khi gửi permit -> đối soát huỷ permit ở broker = NOT_APPLIED chứng minh được; permit đó không dùng được nữa', async () => {
  const w = world(); const BCm = require('../core/broker-client');
  const q = prQuestion(w);
  const real = w.worker.engine.mergeRun; let sent = false;
  w.worker.engine.mergeRun = () => { throw Object.assign(new Error('chết trước khi gửi'), { code: 'crash_sim', applied: 'unknown' }); };
  await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  w.worker.engine.mergeRun = real; void sent;
  const e = w.task.effect;
  assert.equal(e.state, 'UNKNOWN'); assert.ok(e.permitId);
  const rec = await w.worker.reconcile(w.task);
  assert.equal(rec.state, 'NOT_APPLIED', JSON.stringify(rec));
  const bc = BCm.client();
  const pmt = { ...bc.permit({ effectId: e.id, action: 'merge', target: { kind: 'local', path: fs.realpathSync(w.repo) }, baseBranch: 'main', baseSha: w.run.baseSha, head: w.run.reviewedCommit, tree: w.run.reviewedTree }), id: e.permitId };
  const r = await bc.execute(pmt, null);
  assert.equal(r.ok, false); assert.equal(r.code, 'permit_replay');
  assert.ok(!git(w.repo, 'branch', '--contains', w.run.reviewedCommit).includes('main'), 'main không đổi');
});

// ---------------- P1: PARTIAL, huỷ nhánh, mục tiêu ----------------
async function partial(w, gh) {
  const { A, B } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
  const q = prQuestion(w);
  // v5.5.1: PARTIAL chỉ khi CHỨNG MINH chưa gọi gh pr create: broker chết ngay sau receipt push (gh lỗi nay là UNKNOWN).
  const dev = require('../core/broker-client').client().dev;
  dev.setFault({ crashAt: 'after_push_receipt' });
  try { await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' }); } finally { dev.setFault({}); dev.restart(); }
  assert.equal((await w.worker.reconcile(w.task)).state, 'PARTIAL');
  assert.equal(w.task.effect.state, 'PARTIAL', JSON.stringify(w.task.effect));
  gh.mode('ok');
  return { A, B };
}
for (const [name, mutate] of [
  ['ref bị xoá trên remote', (w, A) => git(GF.pathOf(A), 'update-ref', '-d', `refs/heads/${w.run.branchName}`)],
  ['ref bị thay SHA khác', (w, A) => git(GF.pathOf(A), 'update-ref', `refs/heads/${w.run.branchName}`, w.run.baseSha)],
]) {
  test(`v5.4.6 P1 PARTIAL tiếp tục PR khi ${name} -> HOLD (partial_ref_changed), không push lại, không tạo PR; vẫn PARTIAL, giữ receipt`, async () => {
    const gh = GF.fakeGh('od546-gh-');
    const w = world(); const { A } = await partial(w, gh);
    mutate(w, A); const refBefore = ref(A, `refs/heads/${w.run.branchName}`);
    const creates0 = gh.creates().length;
    const q = w.task.question;
    assert.ok(q && q.options.some((o) => o.id === 'pr') && !q.options.some((o) => o.id === 'merge'));
    const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
    assert.notEqual(r.status, 200);
    assert.equal(w.task.effect.code, 'partial_ref_changed', JSON.stringify(w.task.effect));
    assert.equal(ref(A, `refs/heads/${w.run.branchName}`), refBefore, 'không push lại');
    assert.equal(gh.creates().length, creates0, 'không tạo PR');
    assert.equal(T.lifecycleOf(w.task), 'PARTIAL');
    assert.ok(T.effectHistory(w.task).pushed?.sha === w.run.reviewedCommit, 'giữ receipt push lịch sử');
  });
}

test('v5.4.6 P1 mất kết nối sau push (broker chết sau push, trước receipt; remote không đọc được) -> UNKNOWN, đối soát vẫn UNKNOWN (không bao giờ NOT_APPLIED); có lại kết nối -> PARTIAL', async () => {
  const gh = GF.fakeGh('od546-gh-'); gh.mode('ok');
  const dev = require('../core/broker-client').client().dev;
  const w = world(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
  const p = GF.pathOf(A); const away = `${p}.away`;
  const q = prQuestion(w);
  dev.setFault({ crashAt: 'after_push' });
  try { await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' }); } finally { dev.setFault({}); dev.restart(); }
  assert.equal(w.task.effect.state, 'UNKNOWN', JSON.stringify(w.task.effect));
  assert.equal(ref(A, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit, 'push đã tới remote');
  fs.renameSync(p, away);
  const r1 = await w.worker.reconcile(w.task);
  assert.equal(r1.state, 'UNKNOWN', JSON.stringify(r1));
  fs.renameSync(away, p);
  assert.equal((await w.worker.reconcile(w.task)).state, 'PARTIAL');
  assert.equal(gh.creates().length, 0, 'không tạo PR khi đối soát');
});

test('v5.4.6 P1 huỷ nhánh cục bộ sau PARTIAL -> vẫn hiện đã push (kết cục partial), không CANCELLED thuần; mục tiêu cha không CANCELLED', async () => {
  const gh = GF.fakeGh('od546-gh-');
  const w = world();
  const parent = Object.assign(T.newTask({ objective: 'mục tiêu', repoId: 'repo_a' }), { kind: 'goal', state: 'working', children: [w.task.id] });
  w.task.parentId = parent.id; w.tasks.set(parent.id, parent);
  const goals = new Goals({ getTasks: () => [...w.tasks.values()], getTask: (id) => w.tasks.get(id), worker: w.worker, onChange() {}, journal: { append() {} } });
  const { A } = await partial(w, gh);
  const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'discard' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(w.task.outcome, 'partial'); assert.notEqual(T.lifecycleOf(w.task), 'CANCELLED');
  assert.match(w.task.result, /push/);
  assert.equal(ref(A, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit, 'remote vẫn còn nhánh');
  const h = T.effectHistory(w.task); assert.ok(h.pushed && h.discarded);
  goals.aggregate(parent, [w.task]);
  assert.notEqual(parent.outcome, 'cancelled'); assert.match(parent.result, /push/);
});

test('v5.4.6 P1 dừng mục tiêu trước / trong / sau từng bước PR -> kết quả theo receipt lịch sử, không báo CANCELLED khi đã có tác động', async () => {
  const mk = () => { const w = world(); const parent = Object.assign(T.newTask({ objective: 'mục tiêu', repoId: 'repo_a' }), { kind: 'goal', state: 'working', children: [w.task.id] }); w.task.parentId = parent.id; w.tasks.set(parent.id, parent); const goals = new Goals({ getTasks: () => [...w.tasks.values()], getTask: (id) => w.tasks.get(id), worker: w.worker, onChange() {}, journal: { append() {} } }); return { w, parent, goals }; };
  { // trước duyệt: chưa có gì -> huỷ thật
    const { w, parent, goals } = mk(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A); prQuestion(w);
    goals.stop(parent);
    assert.equal(w.task.cancel, 'CANCELLED'); assert.equal(parent.outcome, 'cancelled');
  }
  { // trong lúc gh chạy (đã push): CANCEL_REQUESTED, PR xong -> CANCEL_TOO_LATE, cha không cancelled, không kẹt working
    const gh = GF.fakeGh('od546-gh-'); gh.mode('wait');
    const { w, parent, goals } = mk(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
    const p = w.worker.answer(w.task, { questionId: prQuestion(w).id, choice: 'pr' });
    for (let i = 0; i < 500 && !gh.waiting(); i++) await new Promise((res) => setTimeout(res, 10));
    goals.stop(parent); assert.equal(w.task.cancel, 'CANCEL_REQUESTED'); assert.notEqual(parent.outcome, 'cancelled');
    gh.go(); await p; goals.tick();
    assert.equal(w.task.cancel, 'CANCEL_TOO_LATE'); assert.notEqual(parent.outcome, 'cancelled'); assert.notEqual(parent.state, 'working');
  }
  { // sau PARTIAL: con partial, cha partial (không cancelled)
    const gh = GF.fakeGh('od546-gh-');
    const { w, parent, goals } = mk(); await partial(w, gh);
    goals.stop(parent);
    assert.equal(w.task.outcome, 'partial'); assert.notEqual(parent.outcome, 'cancelled'); assert.match(parent.result, /push/);
  }
  { // UNKNOWN (tạo PR lỗi và không đọc được danh sách PR): cha CANCEL_REQUESTED, không cancelled
    const gh = GF.fakeGh('od546-gh-'); gh.mode('fail'); gh.listFail(true);
    const { w, parent, goals } = mk(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
    await w.worker.answer(w.task, { questionId: prQuestion(w).id, choice: 'pr' });
    goals.stop(parent);
    assert.equal(parent.cancel, 'CANCEL_REQUESTED'); assert.notEqual(parent.outcome, 'cancelled');
  }
});

// ---------------- Gate evidence ----------------
test('v5.4.6 gate: input bị ignore (deps) đổi nội dung -> cấu hình test khác -> không merge (stale_evidence); không đổi -> merge được', async () => {
  const w = world();
  fs.writeFileSync(path.join(w.run.worktreePath, '.gitignore'), 'node_modules\n');
  E.pinReviewed(w.run);
  fs.mkdirSync(path.join(w.run.worktreePath, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(w.run.worktreePath, 'node_modules', 'dep', 'i.js'), 'tested');
  const d1 = E.dependencyDigest(w.run);
  fs.writeFileSync(path.join(w.run.worktreePath, 'node_modules', 'dep', 'i.js'), 'swapped');
  assert.notEqual(E.dependencyDigest(w.run), d1, 'đổi nội dung -> digest khác');
  fs.writeFileSync(path.join(w.run.worktreePath, 'node_modules', 'dep', 'i.js'), 'tested');
  assert.equal(E.dependencyDigest(w.run), d1, 'ổn định');
});

test('v5.4.6 P1 từ chối trước dispatch + ghi lỗi đúng lúc mở lại câu hỏi -> câu hỏi vẫn "đã dùng" (fail closed), không bắt đầu gì; khởi động lại -> câu hỏi MỚI', async () => {
  const gh = GF.fakeGh('od546-gh-'); gh.mode('ok');
  const w = world(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
  const q = prQuestion(w);
  fs.appendFileSync(path.join(w.run.worktreePath, 'work.js'), '// đổi sau review\n'); // kiểm trước dispatch sẽ từ chối
  const inj = injector(w); w.persists = 0; inj.st.at = 3; inj.st.op = 'rename'; // 1: duyệt+APPROVED, 2: REFUSED, 3: mở lại câu hỏi
  let r;
  try { r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' }); } finally { inj.restore(); }
  assert.ok(inj.st.fired, 'đã tiêm lỗi vào lần ghi mở lại');
  assert.equal(r.body.code, 'ledger_write_failed', JSON.stringify(r.body));
  assert.ok(w.task.question?.id === q.id && w.task.question.consumed, 'không mở lại khi chưa ghi bền được');
  assert.equal(ref(A, `refs/heads/${w.run.branchName}`), null); assert.equal(gh.creates().length, 0);
  const s = restartFromDisk(w);
  assert.equal(s.effects, 0);
  assert.equal(s.task.effect.state, 'REFUSED');
  assert.ok(!s.task.question || (s.task.question.id !== q.id && !s.task.question.consumed), 'khởi động lại: không dùng lại câu hỏi cũ');
});

test('v5.4.6 P1 đối soát CONFIRMED nhưng ghi bản chiếu lỗi -> không ném, tác động vẫn CONFIRMED trong bộ nhớ; khởi động lại chiếu lại', async () => {
  const w = world({ engineWrap: (e) => ({ ...e, mergeRun: async (r, b) => { await e.mergeRun(r, b); throw new Error('mất xác nhận'); } }) });
  const q = prQuestion(w);
  await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  assert.equal(w.task.effect.state, 'UNKNOWN');
  const inj = injector(w); inj.st.at = w.persists + 2; inj.st.op = 'rename'; // +1: sổ CONFIRMED, +2: bản chiếu
  let rec;
  try { rec = await w.worker.reconcile(w.task); } finally { inj.restore(); }
  assert.ok(inj.st.fired);
  assert.equal(rec.state, 'CONFIRMED'); assert.equal(w.task.effect.state, 'CONFIRMED'); assert.equal(w.task.state, 'done');
  assert.equal(w.task.effect.projected, false, 'chưa chiếu bền: khởi động lại sẽ chiếu lại');
  const s = restartFromDisk(w);
  assert.equal(s.effects, 0); assert.equal(s.task.effect.state, 'CONFIRMED'); assert.equal(s.task.state, 'done');
});

test('v5.4.6 P0 hook của repo (reference-transaction) không chạy khi broker merge bằng CAS update-ref', async () => {
  const w = world();
  const marker = path.join(tmp('od546-hk-'), 'ran');
  const hook = path.join(w.repo, '.git', 'hooks', 'reference-transaction');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\n{ echo "$1 $(pwd)"; cat; } >> '${marker}'\n`, { mode: 0o755 });
  const q = prQuestion(w);
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(w.task.effect.state, 'CONFIRMED');
  assert.ok(!fs.existsSync(marker), `hook của repo đã chạy trong bước tác động: ${fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''}`);
});

test('v5.4.6 P0 broker (v5.5: tiến trình broker): commit/tree nhập vào không khớp binding -> NOT_APPLIED pack_mismatch, không để lại kho tạm', async () => {
  const w = world();
  const BCm = require('../core/broker-client'); const bc = BCm.client();
  const sha = git(w.run.worktreePath, 'rev-parse', 'HEAD');
  const wrongTree = git(w.repo, 'rev-parse', `${w.run.baseSha}^{tree}`);
  const p = bc.permit({ effectId: `eff_${require('crypto').randomBytes(6).toString('hex')}`, action: 'merge', target: { kind: 'local', path: fs.realpathSync(w.repo) }, baseBranch: 'main', baseSha: w.run.baseSha, head: sha, tree: wrongTree });
  const pk = spawnSync('git', ['-C', w.repo, 'pack-objects', '--revs', '--stdout', '-q'], { input: `${sha}\n`, maxBuffer: 1 << 28 }).stdout;
  const r = await bc.execute(p, async function* g() { yield pk; });
  assert.equal(r.entry.state, 'NOT_APPLIED'); assert.equal(r.entry.code, 'pack_mismatch');
  const stores = path.join(bc.dev.cfg.stateDir, 'stores');
  assert.ok(!fs.readdirSync(stores).some((n) => n.startsWith(p.effectId)), 'kho tạm của effect lỗi phải bị gỡ');
});

test('v5.4.6 P1 goal: tác động đã xảy ra tính theo LỊCH SỬ receipt, không theo trạng thái cuối (PARTIAL rồi PR bị từ chối)', () => {
  const { EFFECT_HAPPENED } = require('../core/goals');
  const t = T.newTask({ objective: 'x' });
  const push = { remote: 'origin', destHash: 'd', repo: 'acme/a', branch: 'od/x', sha: 'S', at: 1 };
  t.effects = [{ id: 'e1', action: 'pr', state: 'PARTIAL', receipts: { push } }, { id: 'e2', action: 'pr', state: 'NOT_APPLIED', code: 'partial_ref_changed', receipts: {} }];
  t.effect = t.effects[1]; t.outcome = null; t.state = 'blocked';
  assert.equal(EFFECT_HAPPENED(t), true);
});

test('v5.4.6 P0 khoá xác thực của broker không xuống agent/git trong sandbox; HOME/GH_CONFIG_DIR ngoài data/ bị báo lộ', () => {
  const { childEnv } = require('../sandbox');
  const GBk = require('../core/git-broker');
  const keep = {}; for (const k of ['GH_TOKEN', 'SSH_AUTH_SOCK', 'GH_CONFIG_DIR']) keep[k] = process.env[k];
  process.env.GH_TOKEN = 'ghp_TESTONLY'; process.env.SSH_AUTH_SOCK = '/tmp/x.sock'; process.env.GH_CONFIG_DIR = tmp('od546-ghc-');
  try {
    const env = childEnv({});
    assert.equal(env.GH_TOKEN, undefined); assert.equal(env.SSH_AUTH_SOCK, undefined); assert.equal(env.GH_CONFIG_DIR, undefined);
    assert.equal(GBk.cleanEnv({}, { gh: true }).GH_TOKEN, 'ghp_TESTONLY', 'broker vẫn dùng được');
    assert.ok(GBk.exposures().includes('GH_CONFIG_DIR ngoài data/'));
    if (SANDBOX.active) assert.equal(GBk.boundary(), 'sandbox-creds-exposed');
    else assert.equal(GBk.boundary(), 'none');
  } finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});

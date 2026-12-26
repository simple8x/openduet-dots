'use strict';
// Test hồi quy v5.3.3: các mục F1–F5 trong audit trực tiếp ddc9b8b. Mỗi mục có test ÂM (thử phá). Không gọi LLM, không mạng
// ngoài (model giả cục bộ). Số dùng ở đây chỉ cho test, không phải giá trị vận hành.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync, spawnSync, spawn } = require('child_process');
const T = require('../core/tasks');
const { Worker } = require('../core/worker');
const { Memory } = require('../core/memory');
const SL = require('../core/strict-launcher');
const E = require('../orchestrator');
const { git, makeRepo, worktreeOf, boot, until, sleep, OPT, tmp } = require('../testlib/e2e');
const { hardDeadline } = require('../testlib/browser');

const ROOT_DIR = path.join(__dirname, '..');
const IS_ROOT = process.getuid && process.getuid() === 0;
const HAS = (bin) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
const BWRAP = HAS('bwrap') && spawnSync('bwrap', ['--ro-bind', '/', '/', 'true']).status === 0;
const NEED_BWRAP = { ...OPT, skip: (IS_ROOT && 'chạy bằng tài khoản thường') || (!BWRAP && (process.env.OD_REQUIRE_BWRAP === '1' ? false : 'không có bubblewrap chạy được')) || false };
const NONROOT = { ...OPT, skip: (IS_ROOT && 'chạy bằng tài khoản thường (root bỏ qua quyền thư mục)') || false };
const G = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.directory=*', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const branchExists = (repo, b) => spawnSync('git', ['-C', repo, '-c', 'safe.directory=*', 'rev-parse', '--verify', '-q', `refs/heads/${b}`]).status === 0;
const refExists = (repo, r) => spawnSync('git', ['-C', repo, '-c', 'safe.directory=*', 'rev-parse', '--verify', '-q', r]).status === 0;

// ---------- F2: snapshotTree, file bị .gitignore, dọn worktree ----------
test('v5.3.3 F2: snapshotTree không chép index thật: file bị ghi đè CÙNG độ dài và trùng dấu thời gian (stat như cũ) vẫn bị thấy là đã đổi', NONROOT, () => {
  // Trùng stat dựng tất định: cùng độ dài, đúng mtime (ns, touch -r), không so ctime (core.trustctime=false). Index chép lại tin
  // stat và bỏ sót; index dựng từ HEAD (không có stat) thì băm lại mọi file.
  const repo = makeRepo();
  git(repo, 'config', 'core.trustctime', 'false');
  const base = git(repo, 'rev-parse', 'HEAD^{tree}');
  const wt = path.join(repo, '.openduet-worktrees', 'run_f2s');
  git(repo, 'worktree', 'add', '-q', '--detach', wt);
  const f = path.join(wt, 'a.txt'); const ref = path.join(path.dirname(repo), `ref-${path.basename(repo)}`);
  // File có mtime cũ hơn 10 giây và index ghi lại sau đó (mục không "racy"): git tin stat (như agent chạy vài giây rồi engine
  // chụp điểm khôi phục). Ghi đè cùng độ dài rồi khôi phục đúng mtime (ns): stat như cũ, nội dung khác.
  execFileSync('touch', ['-d', `@${Math.floor(Date.now() / 1000) - 10}`, f]);
  git(wt, 'update-index', '--refresh');
  execFileSync('touch', ['-r', f, ref]);
  fs.writeFileSync(f, 'b\n'); // cùng độ dài với "a\n"
  execFileSync('touch', ['-r', ref, f]);
  // Tiền đề (cách cũ): index chép lại -> git tin stat -> bỏ sót.
  const realIdx = git(wt, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  const idx = path.join(path.dirname(repo), `idx-${path.basename(repo)}`);
  fs.copyFileSync(realIdx, idx);
  const envIdx = { ...process.env, GIT_INDEX_FILE: idx };
  execFileSync('git', ['add', '-A'], { cwd: wt, env: envIdx });
  assert.equal(execFileSync('git', ['write-tree'], { cwd: wt, env: envIdx, encoding: 'utf8' }).trim(), base, 'tiền đề: index chép lại bỏ sót (dựng được tình huống)');
  assert.notEqual(E.snapshotTree(wt), base, 'điểm khôi phục bỏ sót thay đổi');
  // Không có sandbox (git chạy đúng uid của file, như root hạ quyền hay development): cũng phải thấy.
  const off = execFileSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(path.join(ROOT_DIR, 'orchestrator.js'))}).snapshotTree(${JSON.stringify(wt)}))`], { env: { ...process.env, OPENDUET_SANDBOX: 'off' }, encoding: 'utf8' });
  assert.notEqual(off, base, 'không sandbox: điểm khôi phục bỏ sót thay đổi');
});

test('v5.3.3 F2 (e2e, bubblewrap thật): agent chỉ tạo file bị .gitignore -> không coi là "không đổi", không xoá worktree hay nhánh', NEED_BWRAP, async () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, '.gitignore'), 'cache/\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'ignore');
  const s = await boot(); await s.repo({ cwd: repo });
  const t = await s.wait((await s.say('Việc IGNORED')).json.taskId, ['done', 'needs_you', 'failed', 'stopped']);
  assert.notEqual(t.state, 'done', 'không được kết luận "không đổi" rồi dọn');
  assert.match(JSON.stringify(t.updates), /\.gitignore/);
  const wt = worktreeOf(repo);
  assert.ok(wt, 'worktree còn');
  assert.equal(fs.readFileSync(path.join(wt, 'cache', 'work.log'), 'utf8'), 'chua xac minh\n', 'dữ liệu chưa xác minh còn nguyên');
  assert.match(git(repo, 'branch', '--list', 'od/*'), /od\//, 'nhánh còn');
});

test('v5.3.3 F2: dọn worktree tự động: còn file bị .gitignore -> không xoá gì; xoá worktree thất bại -> giữ nhánh và ref điểm khôi phục (kể cả khi bạn chọn huỷ)', NONROOT, () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, '.gitignore'), 'cache/\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'ignore');
  const mk = (id) => {
    const wt = path.join(repo, '.openduet-worktrees', id);
    git(repo, 'worktree', 'add', '-q', '-b', `od/${id}`, wt);
    git(repo, 'update-ref', `refs/openduet/${id}/s1`, 'HEAD');
    return { id, repoCwd: repo, worktreePath: wt, branchName: `od/${id}`, steps: [{ id: 's1', checkpoint: 'x' }], notes: [] };
  };
  const r1 = mk('run_ig');
  fs.mkdirSync(path.join(r1.worktreePath, 'cache')); fs.writeFileSync(path.join(r1.worktreePath, 'cache', 'w.log'), 'w\n');
  // Lớp 1: kiểm "không đổi" không được trả true khi còn file bị bỏ qua (sandbox chạy) / không xác minh (không sandbox).
  const probe = { ...r1, baseSha: 'HEAD' };
  assert.equal(E.unchangedVerified(probe), null);
  if (require('../sandbox').sandbox.active) assert.match(probe.keepReason || '', /gitignore/);
  // Lớp 2: dọn tự động cũng tự từ chối.
  assert.throws(() => E.cleanupWorktree(r1), (e) => e.code === 'worktree_has_unverified_files');
  assert.ok(fs.existsSync(path.join(r1.worktreePath, 'cache', 'w.log')), 'file bị bỏ qua còn');
  assert.ok(branchExists(repo, 'od/run_ig') && refExists(repo, 'refs/openduet/run_ig/s1'), 'nhánh và ref còn');
  // Xoá worktree thất bại (thư mục cha không ghi được): không xoá nhánh, không xoá ref.
  const r2 = mk('run_ro');
  const parent = path.join(repo, '.openduet-worktrees');
  fs.chmodSync(parent, 0o555);
  try {
    assert.throws(() => E.cleanupWorktree(r2), (e) => e.code === 'cleanup_failed');
    assert.ok(branchExists(repo, 'od/run_ro') && refExists(repo, 'refs/openduet/run_ro/s1'), 'tự động: nhánh và ref còn');
    assert.throws(() => E.cleanupWorktree(r2, { force: true }));
    assert.ok(branchExists(repo, 'od/run_ro') && refExists(repo, 'refs/openduet/run_ro/s1'), 'huỷ: nhánh và ref còn khi worktree chưa xoá được');
    assert.equal(r2.worktreePath, path.join(parent, 'run_ro'), 'run vẫn trỏ tới worktree');
  } finally { fs.chmodSync(parent, 0o755); }
  // Lần huỷ dở dang đã xoá cả file .git của worktree: dọn tự động không đoán (git sẽ đọc repo cha), từ chối.
  if (!fs.existsSync(path.join(r2.worktreePath, '.git'))) assert.throws(() => E.cleanupWorktree(r2), (e) => e.code === 'worktree_unverified');
  // Đối chứng: worktree sạch, xoá được thì dọn hết.
  const r3 = mk('run_ok');
  E.cleanupWorktree(r3);
  assert.ok(!branchExists(repo, 'od/run_ok') && !refExists(repo, 'refs/openduet/run_ok/s1') && !fs.existsSync(path.join(parent, 'run_ok')));
});

// ---------- F3: dùng một lần bền qua sập/khởi động lại; số hiệu chính sách ----------
function fworld({ tip = 'TIP', base = 'BASE1', baseAfter = null, ancestor = false, merging = false, wtExists = true, rev } = {}) {
  const dir = tmp('od533-');
  const w = { gen: 0, rules: [{ class: 'shared', mode: 'allow' }], rev: rev ?? 0, calls: { merge: 0 }, journal: [], disk: null };
  const orchestrator = { busy: new Map(), stoppers: new Map(), idle: () => Promise.resolve(), onRunUpdate: () => {}, stopRun() {}, openPr: () => Promise.resolve(), resume() {} };
  const engine = { worktreeTree: () => 'TREE', mergeRun: () => { w.calls.merge++; w.atEffect = w.disk; if (baseAfter) w.baseNow = baseAfter; if (w.mergeHangs) throw Object.assign(new Error('sập'), { code: 'crash' }); }, cleanupWorktree: () => {} };
  const heads = { 'od/x': tip, main: base };
  const gitx = { inspect: (cwd) => ({ cwd, identity: 'ID1', branch: 'main' }), headOf: (cwd, b) => (b === 'main' && w.baseNow) || heads[b] || null, realDir: () => dir, mergeInProgress: () => merging, isAncestor: () => ancestor };
  const repo = { id: 'repo_a', name: 'a', cwd: dir, trust: 'trusted' };
  const mkWorker = (task) => new Worker({ orchestrator, engine, git: gitx, getRepo: (id) => (id === repo.id ? repo : null), getRules: () => w.rules, policyRev: () => w.rev, getTask: () => task, journal: { append: (e) => w.journal.push(e) }, onChange() {}, isPaused: () => false, epoch: () => w.gen, trustOk: () => true, persist: () => { w.disk = JSON.parse(JSON.stringify(task)); w.persists = (w.persists || 0) + 1; } });
  const task = Object.assign(T.newTask({ objective: 'x', repoId: 'repo_a', baseBranch: 'main' }), { repoCwd: dir });
  task.run = { id: 'run_1', taskId: task.id, status: 'await_merge', repoCwd: dir, baseBranch: 'main', baseSha: 'B0', branchName: 'od/x', worktreePath: wtExists ? dir : path.join(dir, 'gone'), useWorktree: true, steps: [], notes: [], evidence: { tested: true, reviewOk: true, mock: false }, reviewedTree: 'TREE' };
  w.worker = mkWorker(task);
  w.worker.askMerge(task);
  // "Khởi động lại": tiến trình mới đọc đúng bản đã ghi xuống đĩa lúc sập.
  w.restart = (snap) => { const t2 = JSON.parse(JSON.stringify(snap)); const wk = mkWorker(t2); wk.recover([t2]); return { t2, wk }; };
  Object.assign(w, { task, repo, dir });
  return w;
}
const ansW = (wk, task, qid, choice = 'merge') => wk.answer(task, { questionId: qid, choice });

test('v5.3.3 F3: "đã dùng" và "đã bắt đầu" được ghi xuống đĩa TRƯỚC tác dụng; sập rồi khởi động lại: đối chiếu thật hoặc chặn, không bao giờ dùng lại lần duyệt cũ', async () => {
  // Bản trên đĩa đúng lúc tác dụng chạy.
  const w = fworld({ tip: 'TIP', base: 'BASE1' });
  const q = w.task.question.id;
  assert.equal((await ansW(w.worker, w.task, q)).status, 200);
  assert.equal(w.atEffect.question.consumed, true, 'đã dùng nằm trên đĩa trước khi merge');
  assert.equal(w.atEffect.effectPending.action, 'merge', 'đã bắt đầu nằm trên đĩa trước khi merge');
  assert.equal(w.atEffect.effectPending.questionId, q);
  assert.equal(w.disk.effectPending, null, 'xong thì xoá dấu, ghi lại');

  const scen = [
    ['đã merge (đầu nhánh là tổ tiên của đích)', { ancestor: true }, (t2) => { assert.equal(t2.state, 'done'); assert.equal(t2.run.status, 'merged'); assert.equal(t2.question, null); }],
    ['chưa bắt đầu (nhánh chưa có commit của run)', { tip: 'B0' }, (t2) => { assert.equal(t2.state, 'needs_you'); assert.notEqual(t2.question.id, q); }],
    ['chưa bắt đầu (nhánh đích không đổi so với lúc duyệt)', { tip: 'TIP', base: 'BASE1' }, (t2) => { assert.equal(t2.state, 'needs_you'); assert.notEqual(t2.question.id, q); }],
    ['không rõ: nhánh đã mất', { tip: null }, null],
    ['không rõ: merge đang dở', { ancestor: true, merging: true }, null],
    ['không rõ: nhánh đích đổi trong lúc merge, nhánh chưa vào đích', { tip: 'TIP', baseAfter: 'BASE2' }, null],
    ['không rõ: worktree đã mất, nhánh chưa có commit', { tip: 'B0', wtExists: false }, null],
  ];
  for (const [name, o, check] of scen) {
    const v = fworld(o);
    const qid = v.task.question.id;
    v.mergeHangs = true; // giả lập sập ngay trong tác dụng: chỉ dùng bản trên đĩa lúc đó
    await ansW(v.worker, v.task, qid);
    assert.ok(v.atEffect, `${name}: tác dụng đã bắt đầu`);
    const { t2, wk } = v.restart(v.atEffect);
    assert.equal(t2.effectPending, null, `${name}: đã đối chiếu`);
    const before = v.calls.merge;
    if (check) check(t2);
    else {
      assert.equal(t2.state, 'stopped', name); assert.equal(t2.blocked.code, 'effect_outcome_unknown', name); assert.equal(t2.question, null, name);
      assert.equal((await ansW(wk, t2, qid)).body.code, 'not_waiting', `${name}: câu cũ, khoá mới, không chạy`);
      assert.throws(() => wk.resume(t2, ''), (e) => e.code === 'effect_outcome_unknown', `${name}: chạy tiếp ngầm bị chặn`);
      wk.resume(t2, '', { ackUnknown: true });
      assert.equal(t2.state, 'needs_you'); assert.notEqual(t2.question.id, qid, `${name}: chỉ được hỏi lại bằng câu mới`);
      assert.ok(v.journal.some((e) => e.decision === 'recovered' && e.code === 'unknown'));
    }
    assert.equal((await ansW(wk, t2, qid)).status, 409, `${name}: lần duyệt cũ không dùng lại được`);
    assert.equal(v.calls.merge, before, `${name}: không tự chạy lại`);
  }

  // Sập SAU khi ghi "đã dùng" nhưng TRƯỚC khi bắt đầu tác dụng: câu hỏi mới, câu cũ không dùng lại được.
  const c = fworld();
  const q0 = c.task.question.id;
  c.worker.orchestrator.busy.set('run_1', true); // bị từ chối trước khi bắt đầu, nhưng "đã dùng" đã được ghi
  await ansW(c.worker, c.task, q0);
  const diskAfterConsume = JSON.parse(JSON.stringify(c.disk)); diskAfterConsume.question.consumed = true;
  const { t2 } = c.restart(diskAfterConsume);
  assert.notEqual(t2.question.id, q0);
  assert.equal(t2.question.consumed, undefined);

  // PR: phía remote không kiểm được từ máy này -> luôn chặn nếu chưa có URL PR.
  const p = fworld(); p.worker.orchestrator.openPr = async () => { p.atEffect = p.disk; throw new Error('sập'); };
  await ansW(p.worker, p.task, p.task.question.id, 'pr');
  assert.equal(p.atEffect.effectPending.action, 'pr');
  assert.equal(p.restart(p.atEffect).t2.blocked.code, 'effect_outcome_unknown');
});

test('v5.3.3 F3: số hiệu chính sách: thêm luật rồi xoá (luật y như cũ) vẫn vô hiệu lần duyệt cũ; số hiệu lưu qua memory.json', async () => {
  const w = fworld();
  const old = w.task.question.id;
  const m = new Memory({ rules: w.rules });
  w.rules = m.rules(); w.rev = m.policyRev();
  const r = m.addRule({ class: 'shared', mode: 'ask' }, 'user'); m.remove('rules', r.id);
  w.rules = m.rules(); w.rev = m.policyRev();
  assert.deepEqual(w.rules, [{ class: 'shared', mode: 'allow' }], 'luật y như cũ');
  const res = await ansW(w.worker, w.task, old);
  assert.equal(res.body.code, 'approval_invalidated'); assert.deepEqual(res.body.changed, ['policy']);
  assert.equal(w.calls.merge, 0);
  const m2 = new Memory(JSON.parse(JSON.stringify(m.toJSON())));
  assert.equal(m2.policyRev(), 2, 'khởi động lại không đặt lại số hiệu');
  for (const bad of [-1, 1.5, '3', null]) assert.equal(new Memory({ policyRev: bad }).policyRev(), 0);
});

test('v5.3.3 F3 (e2e, server bị diệt thật giữa lúc tạo PR): khởi động lại -> chặn vì không rõ kết quả; câu cũ với khoá idempotency mới bị từ chối; chỉ hỏi lại khi bạn xác nhận', { ...OPT, timeout: 90000, skip: (IS_ROOT && 'chạy bằng tài khoản thường') || false }, async () => {
  let hits = 0;
  const hang = http.createServer(() => { hits++; }); // nhận kết nối, không bao giờ trả lời: git push treo
  await new Promise((r) => hang.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${hang.address().port}/r.git`;
  try {
    const repo = makeRepo(); git(repo, 'remote', 'add', 'origin', url);
    const env = { OPENDUET_SANDBOX: 'off' }; // remote http cục bộ cần mạng; sandbox off chỉ cho development
    const s = await boot({ env }); await s.repo({ cwd: repo });
    const t = await s.wait((await s.say('Việc PR sập')).json.taskId, ['needs_you', 'failed', 'done']);
    assert.ok(t.question.options.some((o) => o.id === 'pr'), JSON.stringify(t.question));
    s.answer(t, 'pr').catch(() => {});
    await until(() => hits > 0, 'git push đang treo');
    const disk = JSON.parse(fs.readFileSync(path.join(s.dir, 'data', 'state.json'), 'utf8')).tasks.find((x) => x.id === t.id);
    assert.equal(disk.effectPending?.action, 'pr', 'đã bắt đầu nằm trên đĩa trước khi push');
    assert.equal(disk.question.consumed, true);
    s.hardKill();
    await until(() => { try { process.kill(s.pid, 0); return false; } catch { return true; } }, 'server đã chết');
    const s2 = await boot({ dir: s.dir, env });
    const t2 = await s2.task(t.id);
    assert.equal(t2.state, 'stopped'); assert.equal(t2.blocked?.code, 'effect_outcome_unknown', JSON.stringify(t2.blocked));
    const again = await s2.answer(t, 'pr'); // khoá idempotency mới (testlib tự sinh)
    assert.equal(again.status, 409); assert.equal(again.json.code, 'not_waiting');
    const res = await s2.req('POST', `/api/tasks/${t.id}/resume`, {});
    assert.equal(res.status, 409); assert.equal(res.json.code, 'effect_outcome_unknown');
    assert.ok((await s2.req('GET', '/api/journal')).json.events.some((e) => e.decision === 'recovered' && e.code === 'unknown'));
    assert.equal((await s2.req('POST', `/api/tasks/${t.id}/resume`, { ackUnknown: true })).status, 200);
    const t3 = await s2.task(t.id);
    assert.equal(t3.state, 'needs_you'); assert.notEqual(t3.question.id, t.question.id, 'chỉ câu hỏi mới');
  } finally {
    hang.close(); hang.closeAllConnections?.();
    spawnSync('pkill', ['-KILL', '-f', url]); // git push mồ côi của server đã bị diệt
  }
});

// ---------- F4: TMPDIR riêng từng lần chạy ----------
function world() {
  const root = tmp('od533-');
  const app = path.join(root, 'app'); const wroot = path.join(root, 'roots'); const tmpDir = path.join(root, 't'); const home = path.join(root, 'home');
  for (const d of [app, path.join(app, 'data'), wroot, tmpDir, home]) fs.mkdirSync(d, { recursive: true });
  const repo = path.join(wroot, 'repo'); fs.mkdirSync(repo);
  G(repo, 'init', '-q'); fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); G(repo, 'add', '-A'); G(repo, 'commit', '-qm', 'i');
  const wt = path.join(repo, '.openduet-worktrees', 'run_f4');
  G(repo, 'worktree', 'add', '-q', '-b', 'od/run_f4', wt);
  const policy = { appDir: app, dataDir: path.join(app, 'data'), tmpDir, home, network: 'none', roots: [wroot], writableBinds: [], roPaths: [], envAllow: [] };
  const build = (cwd, cmd, ctx = {}) => SL.buildStrict(['--die-with-parent', '--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', '--ro-bind', app, app, '--tmpfs', policy.dataDir, '--chdir', cwd, '--', ...cmd], policy, { PATH: process.env.PATH }, ctx);
  return { root, repo, wt, tmpDir, build };
}
const runB = (built) => spawnSync('bwrap', built.args, { env: built.env, encoding: 'utf8', timeout: 30000 });

test('v5.3.3 F4 (bubblewrap thật): agent/lệnh test không thấy và không ghi được vùng tạm của engine; hai lần chạy không thấy file tạm của nhau; git do engine gọi vẫn dùng được vùng tạm', NEED_BWRAP, () => {
  const w = world();
  fs.writeFileSync(path.join(w.tmpDir, 'od-index-engine'), 'ENGINE-INDEX');
  const a = runB(w.build(w.wt, ['/bin/sh', '-c', 'test "$TMPDIR" = "' + w.tmpDir + '" && echo TMPOK; ls -A "$TMPDIR"; cat "$TMPDIR/od-index-engine" 2>/dev/null && echo SAW; echo A > "$TMPDIR/agentA" && echo WROTE; echo x > "$TMPDIR/od-index-engine" 2>/dev/null; true']));
  assert.match(a.stdout, /TMPOK/, a.stderr); assert.match(a.stdout, /WROTE/, 'TMPDIR vẫn dùng được');
  assert.ok(!/SAW|ENGINE-INDEX/.test(a.stdout), `agent thấy vùng tạm engine: ${a.stdout}`);
  assert.equal(fs.readFileSync(path.join(w.tmpDir, 'od-index-engine'), 'utf8'), 'ENGINE-INDEX', 'không ghi đè được index tạm của engine');
  assert.ok(!fs.existsSync(path.join(w.tmpDir, 'agentA')), 'file tạm của agent không rơi ra host');
  const b = runB(w.build(w.wt, ['/bin/sh', '-c', 'cat "$TMPDIR/agentA" 2>/dev/null && echo SAWA; true']));
  assert.ok(!/SAWA/.test(b.stdout), 'lần chạy sau không thấy file tạm của lần trước');
  // Lệnh "git" do agent gọi (không phải engine) cũng không thấy.
  const g = runB(w.build(w.wt, ['git', '-c', 'alias.x=!cat "$TMPDIR/od-index-engine"', 'x']));
  assert.ok(!/ENGINE-INDEX/.test(g.stdout), 'git của agent không thấy vùng tạm engine');
  const e = runB(w.build(w.wt, ['git', '-c', 'alias.x=!cat "$TMPDIR/od-index-engine"', 'x'], { trustedCaller: true }));
  assert.match(e.stdout, /ENGINE-INDEX/, `git do engine gọi dùng được vùng tạm: ${e.stderr}`);
});

test('v5.3.3 F1: workspace của run nằm ngoài repo (symlink .openduet-worktrees): chỉ git do engine gọi được ghi đích; đích ngoài root, trỏ vào repo hay vùng hệ thống bị từ chối', NONROOT, () => {
  const w = world();
  const wsRoot = path.join(path.dirname(w.repo), 'workspaces'); fs.mkdirSync(path.join(wsRoot, 'repo_x'), { recursive: true });
  const repo = path.join(path.dirname(w.repo), 'r2'); fs.mkdirSync(repo);
  G(repo, 'init', '-q'); G(repo, 'commit', '-q', '--allow-empty', '-m', 'i');
  const link = path.join(repo, '.openduet-worktrees');
  fs.symlinkSync(path.join(wsRoot, 'repo_x'), link);
  const target = fs.realpathSync(path.join(wsRoot, 'repo_x'));
  const binds = (b) => { const out = []; for (let i = 0; i < b.args.length - 2; i++) if (b.args[i] === '--bind') out.push(b.args[i + 1]); return out; };
  assert.ok(binds(w.build(repo, ['git', 'worktree', 'add', 'x'], { trustedCaller: true })).includes(target), 'git của engine ghi được đích');
  assert.ok(!binds(w.build(repo, ['/bin/sh', '-c', 'true'])).includes(target), 'agent không được bind đích');
  assert.ok(!binds(w.build(repo, ['git', 'status'])).includes(target), 'git của agent (không phải engine) không được bind đích');
  const refusedFor = (dest) => { fs.rmSync(link); fs.symlinkSync(dest, link); assert.throws(() => w.build(repo, ['git', 'status'], { trustedCaller: true }), (e) => e.exit === 126, dest); };
  refusedFor(tmp('od533-out-'));            // ngoài mọi root
  refusedFor(path.join(repo, '.git'));       // vào chính repo
  refusedFor('/etc');                        // vùng hệ thống
  refusedFor(path.dirname(w.repo));          // chính root
});

test('v5.3.3 F1 (root): thư mục trạng thái trong /var/lib chỉ được nhận khi đúng layout (chủ /var/lib/<tên> là root hoặc dịch vụ, thư mục con thuộc dịch vụ, không ai khác ghi được)', { ...OPT, skip: (!IS_ROOT && 'chỉ chạy bằng root') || (spawnSync('id', ['-u', 'odtest']).status !== 0 && 'cần tài khoản thường odtest') || false }, () => {
  const U = Number(execFileSync('id', ['-u', 'odtest'], { encoding: 'utf8' }).trim());
  const base = fs.mkdtempSync('/var/lib/od533-'); fs.chmodSync(base, 0o750); fs.chownSync(base, 0, U);
  try {
    const mk = (n, uid, mode) => { const d = path.join(base, n); fs.mkdirSync(d); fs.chownSync(d, uid, U); fs.chmodSync(d, mode); return d; };
    const cases = { good: [mk('good', U, 0o700), true], otherOwner: [mk('root', 0, 0o700), false], groupWritable: [mk('gw', U, 0o770), false], worldWritable: [mk('ww', U, 0o777), false], top: [base, false] };
    const deep = path.join(cases.good[0], 'sub'); fs.mkdirSync(deep); fs.chownSync(deep, U, U); cases.deep = [deep, true];
    fs.symlinkSync(cases.good[0], path.join(base, 'lnk')); cases.symlinkChild = [path.join(base, 'lnk'), false];
    const js = `const SL=require(${JSON.stringify(path.join(ROOT_DIR, 'core', 'strict-launcher.js'))});const c=${JSON.stringify(Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, v[0]])))};console.log(JSON.stringify(Object.fromEntries(Object.entries(c).map(([k,p])=>[k,SL.ownStateDir(p,'/var/lib')]))))`;
    const r = spawnSync('setpriv', ['--reuid', String(U), '--regid', String(U), '--clear-groups', process.execPath, '-e', js], { encoding: 'utf8' });
    const got = JSON.parse(r.stdout || '{}');
    for (const [k, [, want]] of Object.entries(cases)) assert.equal(got[k], want, `${k}: ${r.stderr}`);
    // Chủ /var/lib/<tên> là tài khoản khác (không phải root hay dịch vụ): từ chối cả thư mục con hợp lệ.
    fs.chownSync(base, 1, U);
    const r2 = spawnSync('setpriv', ['--reuid', String(U), '--regid', String(U), '--clear-groups', process.execPath, '-e', `console.log(require(${JSON.stringify(path.join(ROOT_DIR, 'core', 'strict-launcher.js'))}).ownStateDir(${JSON.stringify(cases.good[0])},'/var/lib'))`], { encoding: 'utf8' });
    assert.equal(r2.stdout.trim(), 'false', r2.stderr);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('v5.3.3 F1: tự kiểm cách ly ở vùng mà chính dịch vụ không ghi được (layout thật): không có file mốc vẫn kiểm được; sandbox giả (không cách ly) thấy mục của host -> đọc FAILED, không bao giờ verified', NONROOT, async () => {
  const launcher = require('../core/launcher');
  const root = tmp('od533-pr-');
  const app = path.join(root, 'app'); const wroot = path.join(root, 'roots'); const tmpDir = path.join(root, 't'); const home = path.join(root, 'home');
  for (const d of [path.join(app, 'data'), wroot, tmpDir, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(app, 'server.js'), '//'); fs.writeFileSync(path.join(home, '.bashrc'), '#'); fs.writeFileSync(path.join(root, 'secret.txt'), 's');
  const fb = tmp('od533-fb-'); fs.writeFileSync(path.join(fb, 'bwrap'), `#!${process.execPath}\nconst a=process.argv.slice(2);const c=a[a.indexOf('--chdir')+1];const cmd=a.slice(a.indexOf('--')+1);process.exit(require('child_process').spawnSync(cmd[0],cmd.slice(1),{cwd:c,stdio:'inherit'}).status??1);\n`, { mode: 0o755 });
  const oldPath = process.env.PATH; const oldHome = process.env.HOME;
  // Như ProtectSystem=strict + HOME root:openduet 0750: dịch vụ không tạo được file mốc ở Host (cha của app), App, HOME.
  for (const d of [root, app, home]) fs.chmodSync(d, 0o555);
  process.env.PATH = `${fb}:${oldPath}`; process.env.HOME = home;
  try {
    const r = await launcher.probe({ wrap: (cmd, args, cwd) => ['bwrap', ['--chdir', cwd, '--', cmd, ...args]], appDir: app, dataDir: path.join(app, 'data'), cfg: { tmpDir, network: 'none', roots: [wroot] }, allowedEnv: () => true });
    assert.equal(r.verified, false);
    for (const k of ['readHost', 'readApp', 'readHome']) assert.equal(r.checks[k], 'failed', `${k}: sandbox giả thấy mục của host`);
  } finally { process.env.PATH = oldPath; process.env.HOME = oldHome; for (const d of [root, app, home]) fs.chmodSync(d, 0o755); }
});

// ---------- F5: hạn mức cứng cả vòng đời ----------
test('v5.3.3 F5: tài nguyên đăng ký SAU khi hết hạn bị diệt ngay lúc đăng ký; server đang khởi động (chưa sẵn sàng) bị diệt đúng hạn', OPT, async () => {
  let child = null;
  await assert.rejects(hardDeadline(100, async (reg) => {
    await sleep(300);
    child = spawn('sleep', ['30']); reg(() => child.kill('SIGKILL'));
  }), /hết hạn mức/);
  await until(() => child && (child.exitCode !== null || child.signalCode), 'đã sinh và đã diệt tài nguyên đăng ký muộn');
  assert.equal(child.signalCode, 'SIGKILL');
  let pid = null; let s0 = null; const t0 = Date.now();
  // Server treo lúc khởi động (trễ 3 s trước khi chạy server.js): chưa sẵn sàng khi hết hạn.
  await assert.rejects(hardDeadline(300, async (reg) => {
    s0 = await boot({ launchPrefix: ['/bin/sh', '-c', 'sleep 3; exec "$0" "$@"'], onChild: (kill, c) => { pid = c.pid; reg(kill); } });
  }), /hết hạn mức/);
  assert.ok(Date.now() - t0 < 1500, 'FAIL đúng hạn');
  assert.ok(pid, 'server đã được đăng ký lúc sinh');
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'tiến trình server đã chết');
  // boot có thể trả về sau khi đã hết hạn: tài nguyên đó cũng đã chết, không treo test.
  if (s0) assert.notEqual(s0.exitCode, 0);
});

// ---------- F1: không còn test gọi route không có hay mặc định PASS ----------
test('v5.3.3 F1: mọi route test gọi đều có thật; không có assert dự phòng kiểu "?? true" / "?? \'giá trị mong đợi\'"', () => {
  const server = fs.readFileSync(path.join(ROOT_DIR, 'server.js'), 'utf8');
  const known = new Set([...server.matchAll(/pathname === '(\/api\/[a-z_/]+)'/g)].map((m) => m[1]));
  for (const re of [/\/api\/memory\/(goals|rules|facts)/, /\/api\/tasks\//, /\/api\/repos\//, /\/api\/connections\//]) known.add(re);
  const bad = [];
  for (const f of fs.readdirSync(__dirname).filter((x) => x.endsWith('.js') && x !== 'v533.test.js')) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
    for (const m of src.matchAll(/req\('(?:GET|POST|PUT|DELETE)', [`'](\/api\/[A-Za-z0-9_/${}.]+)/g)) {
      const p = m[1].replace(/\$\{[^}]*\}.*$/, '');
      const ok = known.has(p) || [...known].some((k) => k instanceof RegExp && k.test(p)) || [...known].some((k) => typeof k === 'string' && p.startsWith(k + '/'));
      if (!ok) bad.push(`${f}: ${m[1]}`);
    }
    for (const line of src.split('\n')) if (/assert[.\w]*\(.*\?\?\s*(true|'[^']*'|"[^"]*"|\d+)\s*[,)]/.test(line)) bad.push(`${f}: ${line.trim().slice(0, 120)}`);
  }
  assert.deepEqual(bad, []);
});

// ---------- F1: layout deploy THẬT, end-to-end (root, chỉ máy test/CI) ----------
const DEPLOY = { timeout: 300000, skip: (!IS_ROOT && 'chỉ chạy bằng root') || (process.env.OD_DEPLOY_E2E !== '1' && 'đặt OD_DEPLOY_E2E=1 (dựng layout deploy thật ở /srv, /var/lib, /opt, /etc; chỉ máy test/CI)') || false };
test('v5.3.3 F1 (layout deploy thật, root): setup-layout.sh + clone-approved-repo.sh + openduet.service + openduet.env.example; production strict đã tự kiểm; repo KHÔNG tin cậy, workspace symlink ra /var/lib/openduet/workspaces; merge vào bản clone; repo đã duyệt không đổi', DEPLOY, async () => {
  const D = path.join(ROOT_DIR, 'deploy');
  const unit = fs.readFileSync(path.join(D, 'openduet.service'), 'utf8');
  const key = (k) => { const m = new RegExp(`^${k}=(.*)$`, 'm').exec(unit); assert.ok(m, `openduet.service thiếu ${k}`); return m[1].trim(); };
  const U = key('User'); const WD = key('WorkingDirectory'); const ENVF = key('EnvironmentFile'); const RW = key('ReadWritePaths').split(/\s+/);
  assert.equal(key('ExecStart').split(/\s+/)[1], path.join(WD, 'server.js'));
  for (const [k, v] of [['ProtectSystem', 'strict'], ['ProtectHome', 'yes'], ['PrivateTmp', 'yes'], ['NoNewPrivileges', 'yes']]) assert.equal(key(k), v, k);
  const created = ['/srv/openduet', '/var/lib/openduet', '/var/log/openduet', '/etc/openduet', WD];
  for (const p of created) assert.ok(!fs.existsSync(p), `${p} đã có: test không đụng vào layout có sẵn`);
  assert.notEqual(spawnSync('id', [U]).status, 0, `tài khoản ${U} đã có: test không đụng vào`);
  const m = await mockModel();
  let s = null; let madeUser = false;
  try {
    const sh = (cmd, args, opt = {}) => { const r = spawnSync(cmd, args, { encoding: 'utf8', env: { ...process.env, PATH: `${process.env.PATH}:/usr/sbin:/sbin` }, ...opt }); assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stdout}${r.stderr}`); return r.stdout; };
    madeUser = true; // từ đây mọi thứ do test tạo (đã kiểm là chưa có): dọn ở finally kể cả khi script lỗi giữa chừng
    sh('sh', [path.join(D, 'setup-layout.sh')]);
    const uid = Number(sh('id', ['-u', U]).trim()); const gid = Number(sh('id', ['-g', U]).trim());
    const envSt = fs.statSync(ENVF);
    assert.equal(envSt.mode & 0o777, 0o640); assert.equal(envSt.uid, 0); assert.equal(envSt.gid, gid);
    // Repo đã duyệt (root làm chủ) và bản clone của dịch vụ, đúng script.
    const canon = '/srv/openduet/repositories/demo'; fs.mkdirSync(canon);
    G(canon, 'init', '-q'); fs.writeFileSync(path.join(canon, 'a.txt'), 'a\n'); G(canon, 'add', '-A'); G(canon, 'commit', '-qm', 'i');
    const before = snapAll(canon);
    sh('sh', [path.join(D, 'clone-approved-repo.sh'), 'demo']);
    const clone = '/var/lib/openduet/repos/demo';
    assert.equal(fs.statSync(clone).uid, uid);
    // Cài app như hướng dẫn: mã của root, chỉ data/ thuộc dịch vụ.
    fs.cpSync(ROOT_DIR, WD, { recursive: true, filter: (p) => !/[\\/](data|\.git|node_modules)$/.test(p) });
    execFileSync('chmod', ['-R', 'a+rX,go-w', WD]);
    fs.mkdirSync(path.join(WD, 'data'), { mode: 0o700 }); fs.chownSync(path.join(WD, 'data'), uid, gid);
    // Biến môi trường: đọc đúng file setup-layout.sh cài; giá trị UNKNOWN thay bằng số CHỈ CHO TEST.
    const TEST_ONLY = { OPENDUET_LOGIN_MAX_FAILS: '5', OPENDUET_LOGIN_LOCK_SEC: '60', OPENDUET_CONNECTOR_TIMEOUT_SEC: '30', OPENDUET_STOP_CONFIRM_SEC: '20', OPENDUET_RETENTION_DAYS: 'unbounded' };
    const env = {};
    for (const line of fs.readFileSync(ENVF, 'utf8').split('\n')) { const mm = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim()); if (mm) env[mm[1]] = mm[2]; }
    for (const [k, v] of Object.entries(env)) if (v === 'UNKNOWN') { assert.ok(TEST_ONLY[k], `thiếu giá trị test cho ${k}`); env[k] = TEST_ONLY[k]; }
    delete env.OPENDUET_PIN; // testlib đặt PIN thử
    assert.equal(env.OPENDUET_ENV, 'production'); assert.equal(env.OPENDUET_SANDBOX_PROFILE, 'strict');
    // Giả lập systemd (không có systemd trong test): mount namespace riêng; ReadWritePaths ghi được, /tmp riêng (PrivateTmp),
    // /home và /root trống (ProtectHome), mọi mount khác chỉ đọc (ProtectSystem=strict); rồi đổi sang tài khoản dịch vụ với
    // NoNewPrivs, bounding set rỗng, nhóm của tài khoản. Node: process.execPath (ExecStart ghi /usr/bin/node).
    const nodeRoot = path.dirname(path.dirname(process.execPath));
    const nodeDir = nodeRoot.startsWith('/tmp/') ? path.dirname(nodeRoot) : '';
    const keep = '/var/lib/openduet/tmp/.nodekeep';
    const emu = '/var/lib/openduet/tmp/emu.sh';
    fs.writeFileSync(emu, `#!/bin/sh
set -e
for d in ${RW.map((x) => JSON.stringify(x)).join(' ')}; do mount --bind "$d" "$d"; done
NODEDIR=${JSON.stringify(nodeDir)}; KEEP=${JSON.stringify(keep)}
if [ -n "$NODEDIR" ]; then mkdir -p "$KEEP"; mount --bind "$NODEDIR" "$KEEP"; fi
mount -t tmpfs -o mode=1777 tmpfs /tmp
mount -t tmpfs -o mode=0755 tmpfs /home
mount -t tmpfs -o mode=0700 tmpfs /root
if [ -n "$NODEDIR" ]; then mkdir -p "$NODEDIR"; mount --bind "$KEEP" "$NODEDIR"; fi
findmnt -rno TARGET | sort -u | while read -r m; do
  case "$m" in /proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/run|/run/*|/tmp) continue;; esac
  case " ${RW.join(' ')} " in *" $m "*) continue;; esac
  mount -o remount,bind,ro "$m" 2>/dev/null || true
done
exec setpriv --reuid ${uid} --regid ${gid} --init-groups --no-new-privs --bounding-set=-all --inh-caps=-all "$@"
`, { mode: 0o700 });
    const outer = ['unshare', '--mount', '--propagation', 'private', '/bin/sh', emu];
    const probe = spawnSync(outer[0], [...outer.slice(1), '/bin/sh', '-c', `grep -E '^(NoNewPrivs|CapBnd)' /proc/self/status; id -u; (echo x >> ${canon}/a.txt) 2>/dev/null && echo CANON-WRITE; (touch ${WD}/x) 2>/dev/null && echo APP-WRITE; (touch /etc/od533) 2>/dev/null && echo ETC-WRITE; (touch ${clone}/ok) && echo CLONE-WRITE; rm -f ${clone}/ok`], { encoding: 'utf8' });
    assert.match(probe.stdout, /NoNewPrivs:\s*1/, `giả lập không chạy: ${probe.status} ${probe.stderr}`); assert.match(probe.stdout, /CapBnd:\s*0+\n/); assert.match(probe.stdout, new RegExp(`\\n${uid}\\n`));
    assert.ok(!/CANON-WRITE|APP-WRITE|ETC-WRITE/.test(probe.stdout), probe.stdout); assert.match(probe.stdout, /CLONE-WRITE/);
    s = await boot({ dir: WD, binOutside: '/nonexistent-bin', homeDir: '/var/lib/openduet', launchPrefix: outer, env: { ...env, HOME: '/var/lib/openduet', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', GIT_CONFIG_NOSYSTEM: '' } });
    const sec = (await s.state()).security;
    assert.equal(sec.mode, 'production');
    assert.equal(sec.sandbox.profile, 'strict'); assert.equal(sec.sandbox.network, 'none');
    assert.equal(sec.sandbox.verified, true, JSON.stringify(sec.sandbox.check));
    assert.equal(sec.sandbox.untrustedAllowed, true);
    assert.deepEqual(sec.sandbox.workspaceRoots, ['/var/lib/openduet/repos', '/var/lib/openduet/workspaces']);
    const c = await s.req('POST', '/api/connections', { provider: 'openrouter', name: 'mock', key: 'sk-or-test-1234567890', baseUrl: `http://127.0.0.1:${m.port}/v1` });
    assert.equal(c.status, 201, c.text);
    const api = `api:${c.json.id}`;
    const rp = await s.repo({ name: 'demo', cwd: clone, trust: 'untrusted', roles: { planner: api, coder: api, reviewer: api }, models: { planner: 'm', coder: 'm', reviewer: 'm' }, apiMaxTurns: 3 });
    assert.equal(fs.readlinkSync(path.join(clone, '.openduet-worktrees')), path.join('/var/lib/openduet/workspaces', rp.id), 'workspace symlink ra ngoài repo');
    assert.deepEqual((await s.state()).security.untrustedBlocked, []);
    const t = await s.wait((await s.say('@demo Việc deploy thật')).json.taskId, ['needs_you', 'failed', 'done', 'stopped']);
    assert.equal(t.question?.kind, 'merge', `${s.log.slice(-1500)}\n${JSON.stringify(t.updates?.slice(-4))}\n${JSON.stringify(t.blocked)}`);
    const wt = G(clone, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)).find((p) => p !== clone);
    assert.ok(fs.realpathSync(wt).startsWith(`/var/lib/openduet/workspaces/${rp.id}/`), `worktree nằm ngoài repo: ${wt}`);
    assert.ok(m.calls.length >= 2, 'agent API đã gọi model giả');
    const r = await s.answer(t, 'merge'); assert.equal(r.status, 200, r.text);
    await until(() => fs.existsSync(path.join(clone, 'new.txt')), 'merge vào bản clone');
    assert.equal(fs.readFileSync(path.join(clone, 'new.txt'), 'utf8'), 'DEPLOY\n');
    assert.equal(fs.statSync(path.join(clone, 'new.txt')).uid, uid, 'do tài khoản dịch vụ ghi');
    assert.equal(snapAll(canon), before, 'repo đã duyệt không đổi');
  } finally {
    m.srv.close();
    let uidN = null; try { uidN = Number(execFileSync('id', ['-u', U], { encoding: 'utf8' }).trim()); } catch { /* chưa tạo */ }
    if (uidN) spawnSync('pkill', ['-KILL', '-u', String(uidN)]);
    if (s) await s.kill();
    await sleep(300);
    if (madeUser) { for (const p of created) fs.rmSync(p, { recursive: true, force: true }); const sbin = { env: { ...process.env, PATH: `${process.env.PATH}:/usr/sbin:/sbin` } }; spawnSync('userdel', [U], sbin); spawnSync('groupdel', [U], sbin); }
  }
});

function snapAll(repo) {
  const h = require('crypto').createHash('sha256');
  const walk = (d) => { for (const n of fs.readdirSync(d).sort()) { const p = path.join(d, n); const st = fs.lstatSync(p); h.update(`${p}:${st.mode}:${st.uid}`); if (st.isDirectory()) walk(p); else if (st.isFile()) h.update(fs.readFileSync(p)); } };
  walk(repo); return h.digest('hex');
}

// Model giả (OpenAI-compatible): planner nhận kế hoạch; lượt đầu của agent khác gọi công cụ write_file; có kết quả công cụ thì "xong".
function mockModel() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d)).on('end', () => {
      calls.push(req.url);
      let message;
      if (b.includes('Planner trong')) message = { role: 'assistant', content: '```json\n' + JSON.stringify({ tasks: [{ title: 'VIEC-1', prompt: 'ghi file', role: 'coder' }] }) + '\n```' };
      else if (b.includes('"role":"tool"')) message = { role: 'assistant', content: 'xong' };
      else message = { role: 'assistant', content: null, tool_calls: [{ id: `c${calls.length}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'new.txt', content: 'DEPLOY\n' }) } }] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, calls, port: srv.address().port })));
}

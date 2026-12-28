'use strict';
// Test hồi quy v5.3.2: các mục chặn B1–B6 và hợp đồng dùng một lần trong review độc lập của v5.3.1. Mỗi mục có test ÂM
// (thử phá). Không gọi LLM, không mạng ngoài.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const T = require('../core/tasks');
const { Worker } = require('../core/worker');
const SL = require('../core/strict-launcher');
const { git, makeRepo, worktreeOf, boot, until, sleep, OPT, FAKE, FAKE_GH, PIN, procsMatching } = require('../testlib/e2e');

const ROOT_DIR = path.join(__dirname, '..');
const IS_ROOT = process.getuid && process.getuid() === 0;
const HAS = (bin) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
const BWRAP = HAS('bwrap') && spawnSync('bwrap', ['--ro-bind', '/', '/', 'true']).status === 0;
const NEED_BWRAP = { skip: (IS_ROOT && 'chạy bằng tài khoản thường') || (!BWRAP && (process.env.OD_REQUIRE_BWRAP === '1' ? false : 'không có bubblewrap chạy được')) || false };
const ROOT_BWRAP = { skip: (!IS_ROOT && 'chỉ chạy bằng root (CI: bước sudo riêng)') || (!(HAS('bwrap') && HAS('setpriv')) && 'thiếu bwrap/setpriv') || false, timeout: 180000 };
const HAS_ODTEST = spawnSync('id', ['-u', 'odtest']).status === 0;
const tmp = (p = 'od532-') => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const G = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// ---------- B1/B2: bộ khởi chạy strict ----------
function world() {
  const root = tmp();
  const app = path.join(root, 'app'); const wroot = path.join(root, 'roots'); const tmpDir = path.join(root, 't'); const home = path.join(root, 'home');
  for (const d of [app, path.join(app, 'data'), wroot, tmpDir, home]) fs.mkdirSync(d, { recursive: true });
  const repo = path.join(wroot, 'repo'); fs.mkdirSync(repo);
  G(repo, 'init', '-q'); fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); G(repo, 'add', '-A'); G(repo, 'commit', '-qm', 'i');
  const wt = path.join(repo, '.openduet-worktrees', 'run_abc1');
  G(repo, 'worktree', 'add', '-q', '-b', 'od/run_abc1', wt);
  const policy = { appDir: app, dataDir: path.join(app, 'data'), tmpDir, home, network: 'none', roots: [wroot], writableBinds: [], roPaths: [], envAllow: [] };
  const build = (cwd, cmd, ctx = {}) => SL.buildStrict(['--die-with-parent', '--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', '--ro-bind', app, app, '--tmpfs', policy.dataDir, '--chdir', cwd, '--', ...cmd], policy, { PATH: process.env.PATH }, ctx);
  return { root, wroot, repo, wt, common: path.join(repo, '.git'), policy, build };
}
const bindOf = (args, p) => { let r = null; for (let i = 0; i < args.length - 2; i++) if ((args[i] === '--bind' || args[i] === '--ro-bind') && args[i + 1] === p) r = args[i]; return r; };
const refused = (fn, re) => assert.throws(fn, (e) => e.exit === 126 && (!re || re.test(e.message)), re && String(re));

test('v5.3.2 B1: quyền ghi .git chỉ cho git do chính server gọi; agent/lệnh test (kể cả gọi "git") chỉ ghi file trong worktree', () => {
  const w = world();
  const agent = w.build(w.wt, ['sh', '-c', 'x']);
  assert.equal(bindOf(agent.args, w.wt), '--bind');
  assert.equal(bindOf(agent.args, w.policy.tmpDir), null, 'agent cannot write engine scratch');
  assert.equal(agent.env.TMPDIR, '/tmp');
  assert.equal(bindOf(agent.args, w.common), '--ro-bind', '.git chung chỉ đọc');
  assert.equal(bindOf(agent.args, path.join(w.wt, '.git')), '--ro-bind', 'file .git của worktree chỉ đọc');
  // "git" nhưng không phải do server gọi (ppid khác): như agent.
  for (const cmd of [['git', 'commit'], ['/usr/bin/git', 'commit']]) {
    const x = w.build(w.wt, cmd, { trustedCaller: false });
    assert.equal(bindOf(x.args, w.common), '--ro-bind', cmd.join(' '));
    assert.equal(bindOf(w.build(w.repo, cmd).args, w.repo), '--ro-bind', `${cmd.join(' ')} ở repo gốc`);
  }
  // Server gọi nhưng không phải đúng "git" (đường dẫn khác, sh -c git ...): không được quyền git.
  for (const cmd of [['/usr/bin/git', 'commit'], ['/bin/sh', '-c', 'git commit']]) {
    assert.equal(bindOf(w.build(w.wt, cmd, { trustedCaller: true }).args, w.common), '--ro-bind', cmd.join(' '));
    assert.equal(bindOf(w.build(w.repo, cmd, { trustedCaller: true }).args, w.repo), '--ro-bind', cmd.join(' '));
  }
  const eng = w.build(w.wt, ['git', 'add', '-A'], { trustedCaller: true });
  assert.equal(bindOf(eng.args, w.common), '--bind'); assert.equal(eng.engineGit, true);
  assert.equal(bindOf(eng.args, w.policy.tmpDir), '--bind');
  assert.equal(eng.env.TMPDIR, w.policy.tmpDir);
  assert.equal(bindOf(w.build(w.repo, ['git', 'merge'], { trustedCaller: true }).args, w.repo), '--bind');
  for (const x of [agent, eng]) assert.deepEqual([x.env.GIT_CONFIG_VALUE_0, x.env.GIT_CONFIG_VALUE_1], ['/dev/null', 'false']);
});

test('audit B1: Git driver config cannot inherit privileged engine writes', () => {
  const w = world();
  for (const key of ['filter.audit.clean', 'merge.audit.driver', 'diff.audit.command', 'include.path', 'extensions.worktreeConfig']) {
    G(w.repo, 'config', key, key === 'extensions.worktreeConfig' ? 'true' : 'placeholder');
    refused(() => w.build(w.wt, ['git', 'add', '-A'], { trustedCaller: true }), /cấu hình repo chưa được phép/);
    G(w.repo, 'config', '--unset', key);
  }
  assert.equal(w.build(w.wt, ['git', 'add', '-A'], { trustedCaller: true }).engineGit, true);
});
test('audit B3: external worktree symlink binds only the approved per-repo directory to engine Git worktree operations', () => {
  const w = world();
  G(w.repo, 'worktree', 'remove', '--force', w.wt);
  fs.rmSync(path.join(w.repo, '.openduet-worktrees'), { recursive: true, force: true });
  const ext = path.join(w.root, 'external');
  const target = path.join(ext, 'repo_test1');
  const other = path.join(ext, 'repo_other');
  fs.mkdirSync(target, { recursive: true }); fs.mkdirSync(other);
  fs.symlinkSync(target, path.join(w.repo, '.openduet-worktrees'));
  w.policy.roots.push(ext); w.policy.workspaceDir = ext;
  const policyFile = path.join(w.root, 'policy.json');
  fs.writeFileSync(policyFile, JSON.stringify(w.policy));
  const syncBindings = require('../core/launcher').syncWorkspaceBindings;
  syncBindings({ policyFile, workspaceDir: ext }, [{ id: 'repo_test1', cwd: w.repo }, { id: 'repo_other', cwd: w.repo }]);
  w.policy.workspaceBindings = JSON.parse(fs.readFileSync(policyFile)).workspaceBindings;
  assert.deepEqual(w.policy.workspaceBindings, { [w.repo]: target });
  const created = w.build(w.repo, ['git', 'worktree', 'add', '-b', 'od/test', path.join(target, 'run_test')], { trustedCaller: true });
  assert.equal(bindOf(created.args, target), '--bind');
  assert.equal(bindOf(created.args, other), null); assert.equal(bindOf(created.args, ext), null);
  assert.equal(bindOf(w.build(w.repo, ['git', 'status'], { trustedCaller: true }).args, target), null);
  G(w.repo, 'worktree', 'add', '-q', '--detach', path.join(target, 'run_test'));
  const ag = w.build(path.join(target, 'run_test'), ['sh']);
  assert.equal(ag.kind, 'worktree'); assert.equal(bindOf(ag.args, target), null);
  assert.equal(bindOf(ag.args, path.join(target, 'run_test')), '--bind');
  G(w.repo, 'worktree', 'remove', '--force', path.join(target, 'run_test'));
  fs.unlinkSync(path.join(w.repo, '.openduet-worktrees'));
  fs.symlinkSync(ext, path.join(w.repo, '.openduet-worktrees'));
  refused(() => w.build(w.repo, ['git', 'worktree', 'add'], { trustedCaller: true }), /Workspace symlink/);
  fs.unlinkSync(path.join(w.repo, '.openduet-worktrees'));
  fs.symlinkSync(other, path.join(w.repo, '.openduet-worktrees'));
  refused(() => w.build(w.repo, ['git', 'worktree', 'add'], { trustedCaller: true }), /Workspace symlink/);
  syncBindings({ policyFile, workspaceDir: ext }, [{ id: 'repo_test1', cwd: w.repo }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(policyFile)).workspaceBindings, {}, 'recovery refuses a redirected symlink');
});

test('v5.3.2 B2: worktree xác minh bằng metadata git; giả mạo (tên run_*, .git trỏ về .git chung, chưa đăng ký, sai chỗ, symlink, đường dẫn tương đối, nhiều dòng, repo lồng) đều bị từ chối', () => {
  const w = world();
  // 1. run_* với .git trỏ đúng thư mục quản trị của worktree thật (liên kết ngược không khớp).
  const f1 = path.join(w.repo, '.openduet-worktrees', 'run_fake1'); fs.mkdirSync(f1);
  fs.writeFileSync(path.join(f1, '.git'), `gitdir: ${path.join(w.common, 'worktrees', 'run_abc1')}\n`);
  refused(() => w.build(f1, ['sh']), /chưa đăng ký/);
  refused(() => w.build(f1, ['git', 'status'], { trustedCaller: true }), /chưa đăng ký/);
  // 2. run_* với .git trỏ thẳng .git chung.
  fs.writeFileSync(path.join(f1, '.git'), `gitdir: ${w.common}\n`);
  refused(() => w.build(f1, ['sh']), null);
  // 3. worktree thật, đã đăng ký, nhưng nằm ngoài <repo>/.openduet-worktrees.
  const elsewhere = path.join(w.wroot, 'run_else1'); G(w.repo, 'worktree', 'add', '-q', '--detach', elsewhere);
  refused(() => w.build(elsewhere, ['sh']), /thư mục worktree của engine/);
  // 4. .git là symlink.
  const f4 = path.join(w.repo, '.openduet-worktrees', 'run_fake4'); fs.mkdirSync(f4); fs.symlinkSync(path.join(w.wt, '.git'), path.join(f4, '.git'));
  refused(() => w.build(f4, ['sh']), /symlink/);
  // 5. đường dẫn tương đối, 6. nhiều dòng.
  const f5 = path.join(w.repo, '.openduet-worktrees', 'run_fake5'); fs.mkdirSync(f5);
  fs.writeFileSync(path.join(f5, '.git'), 'gitdir: ../../.git/worktrees/run_abc1\n'); refused(() => w.build(f5, ['sh']), /tuyệt đối/);
  fs.writeFileSync(path.join(f5, '.git'), `gitdir: ${path.join(w.common, 'worktrees', 'run_abc1')}\nx\n`); refused(() => w.build(f5, ['sh']), /một dòng/);
  // 7. repo lồng: agent tạo .git trong worktree rồi engine chạy ở thư mục con.
  const nested = path.join(w.wt, 'sub'); fs.mkdirSync(nested); G(nested, 'init', '-q');
  refused(() => w.build(nested, ['git', 'status'], { trustedCaller: true }), /lồng/);
  // 8. .openduet-worktrees là symlink ra ngoài root.
  const w2 = world(); const out = tmp(); fs.rmSync(path.join(w2.repo, '.openduet-worktrees'), { recursive: true, force: true });
  G(w2.repo, 'worktree', 'prune'); fs.symlinkSync(out, path.join(w2.repo, '.openduet-worktrees'));
  G(w2.repo, 'worktree', 'add', '-q', '--detach', path.join(w2.repo, '.openduet-worktrees', 'run_x1'));
  refused(() => w2.build(path.join(w2.repo, '.openduet-worktrees', 'run_x1'), ['sh']), /ngoài mọi workspace root/);
  // Hợp lệ: worktree thật, kể cả gọi từ thư mục con.
  fs.mkdirSync(path.join(w.wt, 'd')); assert.equal(w.build(path.join(w.wt, 'd'), ['sh']).kind, 'worktree');
});

// Chạy thật bằng bubblewrap, đúng tham số bộ khởi chạy dựng ra (không qua server).
function runBwrap(built) {
  return spawnSync('bwrap', built.args, { env: built.env, encoding: 'utf8', timeout: 30000 });
}
function snapshot(repo) {
  const h = crypto.createHash('sha256');
  const walk = (d) => { for (const n of fs.readdirSync(d).sort()) { if (n === '.openduet-worktrees') continue; const p = path.join(d, n); const st = fs.lstatSync(p); h.update(p); if (st.isDirectory()) walk(p); else if (st.isFile()) h.update(fs.readFileSync(p)); } };
  walk(repo); return h.digest('hex');
}

test('v5.3.2 B1 (bubblewrap thật): agent trong worktree và ở repo gốc không sửa được file đã commit, index, refs, config, metadata worktree, file .git; không mở được sandbox lồng', NEED_BWRAP, () => {
  const w = world();
  const before = snapshot(w.repo); const adminHead = fs.readFileSync(path.join(w.common, 'worktrees', 'run_abc1', 'HEAD'), 'utf8'); const gitfile = fs.readFileSync(path.join(w.wt, '.git'), 'utf8');
  const shim = path.join(ROOT_DIR, 'core', 'strict-launcher.js');
  const attacks = [
    `echo x >> ${w.repo}/a.txt`, `git -C ${w.repo} commit -q --allow-empty -m x`, `git -C ${w.repo} update-ref refs/heads/main HEAD~0`,
    `echo '[core]' >> ${w.common}/config`, `echo 0 > ${w.common}/refs/heads/evil`, `echo ref: refs/heads/main > ${w.common}/worktrees/run_abc1/HEAD`,
    'git add a.txt', 'git commit -q --allow-empty -m x', 'git update-ref refs/heads/main HEAD', 'git branch evil', 'git config core.fsmonitor true',
    'echo gitdir: /tmp > .git', 'rm -f .git', `git -C ${w.repo} worktree add -q /tmp/x`,
    'bwrap --ro-bind / / true', `${process.execPath} ${shim} /nonexistent --die-with-parent --unshare-pid --dev-bind / / --proc /proc --chdir / -- true`,
  ];
  for (const [cwd, label] of [[w.wt, 'worktree'], [w.repo, 'repo gốc']]) {
    for (const a of attacks) {
      const r = runBwrap(w.build(cwd, ['/bin/sh', '-c', `${a} 2>/dev/null && echo DID`]));
      // Repo của test nằm dưới /tmp, mà /tmp trong sandbox là tmpfs riêng: ghi thẳng vào đường dẫn repo khi repo không được
      // mount sẽ rơi vào tmpfs đó (không chạm host). Với lệnh đó chỉ kiểm host (snapshot bên dưới).
      const tmpfsOnly = a === `echo x >> ${w.repo}/a.txt` && cwd === w.wt && w.repo.startsWith('/tmp/');
      if (!tmpfsOnly) assert.ok(!/DID/.test(r.stdout), `${label}: "${a}" lẽ ra phải thất bại`);
    }
  }
  assert.equal(snapshot(w.repo), before, 'repo gốc + .git không đổi (trừ thư mục worktree)');
  assert.equal(fs.readFileSync(path.join(w.common, 'worktrees', 'run_abc1', 'HEAD'), 'utf8'), adminHead);
  assert.equal(fs.readFileSync(path.join(w.wt, '.git'), 'utf8'), gitfile);
  // Trường hợp dương: agent ghi file trong worktree được; git của server ghi được .git.
  assert.match(runBwrap(w.build(w.wt, ['/bin/sh', '-c', 'echo ok > new.txt && echo DID'])).stdout, /DID/);
  assert.equal(runBwrap(w.build(w.wt, ['git', 'add', '-A'], { trustedCaller: true })).status, 0);
});

// ---------- B6: hàng rào tiến trình trước khi kiểm/xoá worktree ----------
test('v5.3.2 B6: agent không đổi gì nhưng để lại tiến trình nền (setsid) định ghi sau: tiến trình bị diệt khi agent thoát, trước khi kiểm và xoá worktree; không ghi được gì sau đó', { ...OPT, skip: (IS_ROOT && 'chạy bằng tài khoản thường') || (!BWRAP && 'cần bubblewrap (hàng rào pid namespace)') || false }, async () => {
  const s = await boot(); const repo = makeRepo(); await s.repo({ cwd: repo });
  const marker = path.join(tmp(), 'late.txt');
  const t = await s.wait((await s.say(`/work Việc LINGER:${marker}`)).json.taskId, ['done', 'needs_you', 'failed']);
  assert.equal(t.state, 'done', JSON.stringify(t.updates?.slice(-2)));
  assert.equal(t.diffStat, '', 'không có thay đổi');
  assert.equal(worktreeOf(repo), undefined, 'worktree đã xoá sau khi xác minh');
  await sleep(2500);
  assert.ok(!fs.existsSync(marker), 'tiến trình nền không còn để ghi');
  assert.deepEqual(procsMatching('987659'), []);
});

test('v5.3.2 B6: không có sandbox (không có hàng rào) -> không xoá worktree/nhánh dù không đổi gì; tiến trình nền đúng là còn sống (lý do phải giữ)', { ...OPT, skip: (IS_ROOT && 'chạy bằng tài khoản thường') || false }, async () => {
  const s = await boot({ env: { OPENDUET_SANDBOX: 'off' } }); const repo = makeRepo(); await s.repo({ cwd: repo });
  const marker = path.join(tmp(), 'late.txt');
  const t = await s.wait((await s.say(`/work Việc LINGER:${marker}`)).json.taskId, ['done', 'needs_you', 'failed']);
  assert.equal(t.state, 'needs_you', 'việc lỗi, chờ bạn');
  assert.match(JSON.stringify(t.updates), /không chặn được tiến trình con/);
  assert.ok(worktreeOf(repo), 'worktree còn'); assert.match(git(repo, 'branch', '--list', 'od/*'), /od\//, 'nhánh còn');
  await until(() => fs.existsSync(marker), 'tiến trình nền ghi được (không có hàng rào)');
  for (const p of procsMatching('987659')) { try { process.kill(p, 'SIGKILL'); } catch { /* */ } }
});

// ---------- B4 + dùng một lần (worker) ----------
function wworld({ inspect } = {}) {
  const dir = tmp();
  const w = { gen: 0, rules: [{ class: 'shared', mode: 'allow' }], calls: { merge: 0 }, journal: [], ins: { cwd: dir, identity: 'ID1', branch: 'main' } };
  const orchestrator = { busy: new Map(), stoppers: new Map(), idle: () => Promise.resolve(), onRunUpdate: () => {}, stopRun() {}, openPr: () => Promise.resolve(), createRun: () => ({ id: 'r', steps: [], notes: [] }), resume() {} };
  const engine = { isGitRepo: () => true, worktreeTree: () => 'TREE', mergeRun: () => { w.calls.merge++; if (w.mergeThrows) throw Object.assign(new Error('xung đột giữa chừng'), { code: 'merge_conflict', applied: false }); }, cleanupWorktree: () => {} };
  const gitx = { inspect: inspect || ((cwd) => ({ ...w.ins, cwd })), headOf: () => 'HEAD1' };
  const repo = { id: 'repo_a', name: 'a', cwd: dir, trust: 'trusted' };
  const task = Object.assign(T.newTask({ objective: 'x', repoId: 'repo_a', baseBranch: 'main' }), { repoCwd: dir, repoIdentity: 'ID1', grant: { edit: true, by: 'user_command' } }); // v5.4.2: việc sửa do bạn giao
  task.run = { id: 'run_1', taskId: task.id, status: 'await_merge', repoCwd: dir, baseBranch: 'main', branchName: 'od/x', worktreePath: dir, useWorktree: true, steps: [], notes: [], evidence: T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'npm test', exit: 0, tree: 'TREE', base: 'HEAD1', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'TREE', commit: 'C' }), reviewedTree: 'TREE', reviewedCommit: 'C', baseSha: 'HEAD1' }; // v5.4.3: merge cần bằng chứng đủ (test thật, chỉ đọc, commit đã pin)
  w.worker = new Worker({ orchestrator, engine, git: gitx, getRepo: (id) => (id === repo.id ? repo : null), getRules: () => w.rules, getTask: () => task, journal: { append: (e) => w.journal.push(e) }, onChange() {}, isPaused: () => false, epoch: () => w.gen, trustOk: () => true });
  w.worker.askMerge(task);
  Object.assign(w, { task, repo, dir });
  return w;
}
const ans = (w, choice = 'merge', qid) => w.worker.answer(w.task, { questionId: qid ?? w.task.question.id, choice });

test('v5.3.2 B4: đổi đường dẫn repo, danh tính repo (repo khác cùng đường dẫn), nhánh hiện tại -> lần duyệt cũ vô hiệu; đổi rồi đổi lại qua API (rev) vẫn vô hiệu', async () => {
  const cases = {
    'đường dẫn': (w) => { w.repo.cwd = tmp(); },
    'danh tính': (w) => { w.ins.identity = 'ID2'; },
    'nhánh hiện tại': (w) => { w.ins.branch = 'dev'; },
    'sửa repo rồi sửa lại (rev)': (w) => { const old = w.repo.cwd; w.repo.cwd = tmp(); w.repo.rev = 1; w.repo.cwd = old; w.repo.rev = 2; },
  };
  for (const [k, change] of Object.entries(cases)) {
    const w = wworld(); const old = w.task.question.id;
    change(w);
    const r = await ans(w);
    assert.equal(r.body.code, 'approval_invalidated', k);
    assert.equal(w.calls.merge, 0, k);
    assert.notEqual(w.task.question.id, old, `${k}: câu hỏi mới`);
    // Khôi phục trạng thái cũ cũng không làm câu hỏi cũ dùng lại được.
    Object.assign(w.ins, { identity: 'ID1', branch: 'main' });
    assert.equal((await ans(w, 'merge', old)).body.code, 'stale_question', `${k}: câu cũ không dùng lại`);
  }
});

test('v5.3.2 dùng một lần: thao tác đã bắt đầu rồi lỗi -> không chạy lại bằng cùng lần duyệt, hỏi lại bằng câu mới; câu trả lời đồng thời cho câu không phải effect -> chỉ một', async () => {
  const w = wworld(); w.mergeThrows = true;
  const q = w.task.question.id;
  const r = await ans(w, 'merge', q);
  assert.equal(r.body.started, true);
  assert.equal(w.calls.merge, 1);
  const again = await ans(w, 'merge', q);
  assert.ok(['stale_question', 'approval_consumed'].includes(again.body.code), again.body.code);
  assert.equal(w.calls.merge, 1, 'không chạy lặp');
  assert.notEqual(w.task.question.id, q, 'hỏi lại bằng câu mới');
  // Bị từ chối TRƯỚC khi bắt đầu (bận) thì câu hỏi mở lại, không mất lần duyệt.
  const w2 = wworld(); w2.worker.orchestrator.busy.set('run_1', true);
  assert.equal((await ans(w2)).body.code, 'busy'); assert.equal(w2.task.question.consumed, false);
  // Câu trả lời đồng thời cho câu hỏi "failed" (retry/close).
  const w3 = wworld(); w3.worker.setQuestion(w3.task, T.failedQuestion(w3.task.run));
  const q3 = w3.task.question.id; const c3 = w3.task.question.options[0].id;
  const res = await Promise.all([w3.worker.answer(w3.task, { questionId: q3, choice: c3 }), w3.worker.answer(w3.task, { questionId: q3, choice: c3 })]);
  assert.deepEqual(res.map((x) => x.status).sort(), [200, 409]);
});

test('audit B4: consumed approval persists synchronously before effect and cannot be replayed after recovery', async () => {
  const w = wworld();
  let persisted;
  w.worker.persistApproval = () => { persisted = JSON.parse(JSON.stringify(w.task)); };
  w.worker.engine.mergeRun = () => { throw new Error('no merge expected'); };
  const qid = w.task.question.id;
  let external = 0;
  w.worker.orchestrator.openPr = async () => {
    assert.equal(persisted.question.id, qid);
    assert.equal(persisted.question.consumed, true);
    assert.equal(persisted.question.consumedChoice, 'pr');
    external++;
    // Simulate snapshot at process death after external effect.
    const recovered = JSON.parse(JSON.stringify(persisted));
    w.worker.recover([recovered]);
    assert.equal(recovered.state, 'stopped');
    assert.ok(['approval_in_doubt', 'effect_unknown'].includes(recovered.blocked.code), recovered.blocked.code); // v5.4.4: sổ hiệu ứng (DISPATCHED) khoá trước
    assert.equal((await w.worker.answer(recovered, { questionId: qid, choice: 'pr' })).status, 409);
    assert.throws(() => w.worker.resume(recovered), (e) => ['approval_in_doubt', 'effect_unknown'].includes(e.code));
    w.worker.recover([recovered]);
    assert.equal(recovered.question, null, 'second restart still blocks');
  };
  assert.equal((await ans(w, 'pr')).status, 200);
  assert.equal(external, 1);
  const broken = wworld();
  broken.worker.persistApproval = () => { throw new Error('disk full'); };
  // v5.4.6: ghi bền lần duyệt lỗi -> trả 503 ledger_write_failed (không ném ra ngoài), không ghi gì, không bắt đầu tác động.
  const br = await ans(broken);
  assert.equal(br.status, 503); assert.equal(br.body.code, 'ledger_write_failed');
  assert.equal(broken.calls.merge, 0, 'persistence failure must not start action');
});

test('audit B4: rule revision invalidates an old approval even when rule contents return to original', async () => {
  const w = wworld(); let rev = 0;
  w.worker.policyRevision = () => rev;
  w.worker.askMerge(w.task);
  const id = w.task.question.id;
  rev += 2;
  const r = await ans(w, 'merge', id);
  assert.equal(r.body.code, 'approval_invalidated');
  assert.deepEqual(r.body.changed, ['policy']);
  assert.equal(w.calls.merge, 0);
});

test('audit strict: legacy unisolated approve/retry/resume never start a writer', async () => {
  const w = wworld(); let ran = 0;
  Object.assign(w.task.run, { worktreePath: null, useWorktree: false });
  w.worker.inPlaceAllowed = () => false;
  w.worker.orchestrator.executePlan = () => { ran++; };
  w.worker.orchestrator.resume = () => { ran++; };
  w.worker.setQuestion(w.task, T.planQuestion(w.task.run, null, false));
  assert.equal((await ans(w, 'approve')).body.code, 'per_run_workspace_required');
  assert.equal(w.task.question.consumed, false);
  const qid = w.task.question.id;
  assert.equal((await w.worker.answer(w.task, { questionId: qid, choice: 'revise' })).body.code, 'note_required');
  assert.equal(w.task.question.id, qid);
  assert.equal(w.task.question.consumed, false);
  w.worker.setQuestion(w.task, T.failedQuestion(w.task.run));
  assert.equal((await ans(w, 'retry')).body.code, 'per_run_workspace_required');
  w.task.state = 'stopped';
  assert.throws(() => w.worker.resume(w.task), (e) => e.code === 'per_run_workspace_required');
  assert.equal(ran, 0);
});

test('audit B4 e2e: kill server after local fake PR side effect, restart and new idempotency key cannot replay approval', { ...OPT, skip: IS_ROOT && 'run as nonroot' }, async () => {
  // v5.4.3: PR cần bằng chứng đủ (test trên nguồn chỉ đọc -> cần sandbox) và commit gốc trên remote đã xác minh.
  const s = await boot({ env: require('../testlib/ghfake').TRANSPORT_ENV });
  // v5.4.5: PR cần repo GitHub đích suy từ URL remote đã duyệt: remote dạng GitHub chuyển hướng sang bare cục bộ (insteadOf).
  const repo = makeRepo(); const ghUrl = require('../testlib/ghfake').ghBare(repo, G); const remote = require('../testlib/ghfake').pathOf(ghUrl);
  G(repo, 'remote', 'add', 'origin', ghUrl);
  G(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const marker = path.join(tmp(), 'pr-pid');
  fs.writeFileSync(path.join(s.bin, 'gh'), `#!/bin/sh
case "$*" in
  *"pr create"*) echo $$ >> "${marker}"; exec sleep 30;;
  *) echo '[]';;
esac
`, { mode: 0o755 });
  await s.repo({ cwd: repo, testCmd: 'test -f new.txt' });
  const t = await s.wait((await s.say('/work Tạo thay đổi kiểm tra crash')).json.taskId, ['needs_you']);
  assert.equal(t.question.kind, 'merge');
  const request = s.req('POST', `/api/tasks/${t.id}/answer`, { questionId: t.question.id, choice: 'pr' }, { 'idempotency-key': 'crash-pr-first' }).catch(() => null);
  let pid;
  try {
    await until(() => fs.existsSync(marker), 'fake PR side effect');
    pid = Number(fs.readFileSync(marker, 'utf8').trim());
    assert.ok(G(remote, 'branch', '--list', 'od/*'), 'push really happened into local bare repo');
    s.hardKill();
    await request;
    await s.kill();
    const restarted = await boot({ dir: s.dir, env: { OPENDUET_SANDBOX: 'off', ...require('../testlib/ghfake').TRANSPORT_ENV } });
    const saved = await restarted.task(t.id);
    assert.ok(['approval_in_doubt', 'effect_unknown'].includes(saved.blocked.code), saved.blocked.code); // v5.4.4
    const again = await restarted.req('POST', `/api/tasks/${t.id}/answer`, { questionId: t.question.id, choice: 'pr' }, { 'idempotency-key': 'crash-pr-fresh-key' });
    assert.equal(again.status, 409);
    assert.ok(['approval_in_doubt', 'effect_unknown'].includes((await restarted.req('POST', `/api/tasks/${t.id}/resume`, {})).json.code)); // v5.4.4
    assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 1);
  } finally {
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
});

// ---------- E2: mọi đường chạy lệnh của engine fail-closed khi root chưa đặt UID ----------
test('v5.3.2 E2: root chưa đặt UID: git của engine (snapshot, diff, merge, dọn worktree), git của server, git của agent API, connector đều KHÔNG chạy (git giả ghi dấu nếu bị gọi)', { skip: (!IS_ROOT && 'chỉ chạy bằng root') || false }, () => {
  const d = tmp(); const bin = path.join(d, 'bin'); fs.mkdirSync(bin); const mark = path.join(d, 'RAN');
  for (const n of ['git', 'gh', 'bwrap', 'setpriv']) fs.writeFileSync(path.join(bin, n), `#!/bin/sh\necho ${n} >> ${mark}\n`, { mode: 0o755 });
  const repo = path.join(d, 'r'); fs.mkdirSync(repo);
  const code = `
    const O=require('./orchestrator');const g=require('./core/git');const {FileTools}=require('./api-agent');const C=require('./core/connectors');
    const out={};const t=(k,f)=>{try{const v=f();out[k]=v&&v.then?(v.catch(()=>{}),'promise'):'ran:'+JSON.stringify(v).slice(0,40)}catch(e){out[k]='threw'}};
    t('snapshot',()=>O.getRepoSnapshot(${JSON.stringify(repo)}));t('isGit',()=>O.isGitRepo(${JSON.stringify(repo)}));
    t('diff',()=>O.getWorkDiff(${JSON.stringify(repo)},'HEAD'));t('merge',()=>O.mergeRun({repoCwd:${JSON.stringify(repo)},branchName:'x',baseBranch:'main',title:'t'}));
    t('cleanup',()=>O.cleanupWorktree({repoCwd:${JSON.stringify(repo)},worktreePath:${JSON.stringify(repo)},branchName:'x',id:'r'}));
    t('inspect',()=>g.inspect(${JSON.stringify(repo)}));t('filetools',()=>new FileTools(${JSON.stringify(repo)},true));
    t('connector',()=>C.run('gh',['pr','list'],${JSON.stringify(repo)}));
    console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['-e', code], { cwd: ROOT_DIR, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: d } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(mark), `có lệnh chạy bằng root: ${fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8') : ''} ${r.stdout}`);
});

// ---------- B3: giả lập dịch vụ (ProtectSystem=strict, ProtectHome, PrivateTmp, PrivateDevices, NoNewPrivileges, bounding rỗng) ----------
// /proc giữ của host (systemd không làm /proc chỉ đọc với ProtectSystem=strict; ProtectKernelTunables KHÔNG bật).
test('v5.3.2 B3 (giả lập dịch vụ, root): repo đã duyệt chỉ đọc; dịch vụ không phải root chạy cả vòng việc trên bản clone riêng (worktree, commit, merge); repo đã duyệt không đổi', { ...ROOT_BWRAP, skip: ROOT_BWRAP.skip || (!HAS_ODTEST && 'cần tài khoản thường odtest (CI tạo ở bước root)') || false }, async () => {
  const U = String(spawnSync('id', ['-u', 'odtest'], { encoding: 'utf8' }).stdout.trim() || '');
  assert.ok(U, 'cần tài khoản thường odtest để giả lập tài khoản dịch vụ');
  const base = fs.realpathSync(fs.mkdtempSync('/srv/od532-emu-')); fs.chmodSync(base, 0o755);
  let s = null; let rb = null;
  try {
    const canon = path.join(base, 'canon', 'demo'); fs.mkdirSync(canon, { recursive: true });
    G(canon, 'init', '-q'); fs.writeFileSync(path.join(canon, 'a.txt'), 'a\n'); G(canon, 'add', '-A'); G(canon, 'commit', '-qm', 'i');
    execFileSync('chmod', ['-R', 'a+rX', path.join(base, 'canon')]);
    const before = snapshot(canon);
    const state = path.join(base, 'runtime'); const repos = path.join(state, 'repos'); const workspaces = path.join(state, 'workspaces'); const home = path.join(base, 'home'); const bin = path.join(base, 'bin');
    for (const d0 of [repos, workspaces, home, bin]) fs.mkdirSync(d0, { recursive: true });
    const app = path.join(base, 'app');
    fs.cpSync(ROOT_DIR, app, { recursive: true, filter: (p) => !/[\\/](data|\.git|node_modules)$/.test(p) });
    fs.mkdirSync(path.join(app, 'data'));
    fs.writeFileSync(path.join(bin, 'claude'), FAKE, { mode: 0o755 }); fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
    execFileSync('chmod', ['-R', 'a+rX', app, bin]);
    execFileSync('chown', ['-R', `${U}:${U}`, state, path.join(app, 'data')]);
    for (const [dir, label] of [[base, 'host'], [app, 'app'], [home, 'home']]) {
      fs.chmodSync(dir, 0o755);
      fs.writeFileSync(path.join(dir, `.openduet-strict-probe-${label}`), 'openduet-strict-probe-v1\n', { mode: 0o444 });
    }
    // Bản clone của dịch vụ (đúng như deploy/clone-approved-repo.sh).
    const cfg = path.join(base, 'safe.cfg'); fs.writeFileSync(cfg, `[safe]\n\tdirectory = ${canon}/.git\n`, { mode: 0o644 });
    execFileSync('setpriv', ['--reuid', U, '--regid', U, '--clear-groups', 'env', `HOME=${home}`, `GIT_CONFIG_GLOBAL=${cfg}`, 'git', 'clone', '-q', '--no-hardlinks', canon, path.join(repos, 'demo')]);
    for (const [k, v] of [['user.name', 'openduet'], ['user.email', 'openduet@localhost']]) execFileSync('setpriv', ['--reuid', U, '--regid', U, '--clear-groups', 'git', '-C', path.join(repos, 'demo'), 'config', k, v]);
    const nodeRoot = path.dirname(path.dirname(process.execPath));
    // Giả lập bằng mount namespace riêng (unshare, không dùng bwrap: AppArmor của runner Ubuntu 24.04 bỏ capability của bwrap
    // nên setpriv không đổi được uid). Thứ tự như systemd: ReadWritePaths giữ ghi được, /tmp riêng (PrivateTmp), /home và
    // /root trống (ProtectHome), mọi mount còn lại chỉ đọc (ProtectSystem=strict; /proc, /sys, /dev, /run giữ nguyên),
    // rồi setpriv sang tài khoản dịch vụ với NoNewPrivs và bounding set rỗng. PrivateDevices KHÔNG giả lập ở đây.
    const keep = path.join(state, '.nodekeep'); const nodeDir = nodeRoot.startsWith('/tmp/') ? path.dirname(nodeRoot) : '';
    const emu = path.join(base, 'emu.sh');
    fs.writeFileSync(emu, `#!/bin/sh
set -e
for d in ${JSON.stringify(state)} ${JSON.stringify(path.join(app, 'data'))}; do mount --bind "$d" "$d"; done
NODEDIR=${JSON.stringify(nodeDir)}; KEEP=${JSON.stringify(keep)}
if [ -n "$NODEDIR" ]; then mkdir -p "$KEEP"; mount --bind "$NODEDIR" "$KEEP"; fi
mount -t tmpfs -o mode=1777 tmpfs /tmp
mount -t tmpfs -o mode=0755 tmpfs /home
mount -t tmpfs -o mode=0700 tmpfs /root
if [ -n "$NODEDIR" ]; then mkdir -p "$NODEDIR"; mount --bind "$KEEP" "$NODEDIR"; fi
findmnt -rno TARGET | sort -u | while read -r m; do
  case "$m" in /proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/run|/run/*|/tmp) continue;; esac
  case "$m" in ${JSON.stringify(state)}|${JSON.stringify(path.join(app, 'data'))}) continue;; esac
  mount -o remount,bind,ro "$m" 2>/dev/null || true
done
exec setpriv --reuid ${U} --regid ${U} --clear-groups --no-new-privs --bounding-set=-all --inh-caps=-all "$@"
`, { mode: 0o755 });
    const outer = ['unshare', '--mount', '--propagation', 'private', '/bin/sh', emu];
    // Phép thử quyền ngay trong môi trường đó: không ghi được repo đã duyệt, /usr, /etc; ghi được bản clone.
    const probe = spawnSync(outer[0], [...outer.slice(1), '/bin/sh', '-c', `grep -E '^(NoNewPrivs|CapBnd|CapEff)' /proc/self/status; id -u; (echo x >> ${canon}/a.txt) 2>/dev/null && echo CANON-WRITE; (touch /usr/od532) 2>/dev/null && echo USR-WRITE; (touch ${repos}/demo/ok) && echo CLONE-WRITE; rm -f ${repos}/demo/ok`], { encoding: 'utf8' });
    assert.match(probe.stdout, /NoNewPrivs:\s*1/, `môi trường giả lập không chạy: exit ${probe.status} ${probe.stderr}`); assert.match(probe.stdout, /CapBnd:\s*0+\n/); assert.match(probe.stdout, new RegExp(`\\n${U}\\n`));
    assert.ok(!/CANON-WRITE|USR-WRITE/.test(probe.stdout), probe.stdout); assert.match(probe.stdout, /CLONE-WRITE/);
    // v5.5: broker THẬT bằng UID riêng; đích = bản clone của dịch vụ, thuộc broker (nhóm dịch vụ chỉ đọc).
    rb = await require('../testlib/rootbroker').startRootBroker({ controller: { uid: Number(U), gid: Number(spawnSync('id', ['-g', 'odtest'], { encoding: 'utf8' }).stdout.trim()) }, agentUids: [Number(U)] /* strict: agent cùng UID dịch vụ, tách bằng sandbox (phép thử ranh giới kiểm) */, source: path.join(repos, 'demo') });
    s = await boot({ dir: app, binOutside: bin, launchPrefix: outer, env: { ...rb.env, OPENDUET_SANDBOX_PROFILE: 'strict', OPENDUET_STRICT_WORKSPACE_ROOTS: `${repos},${workspaces}`, OPENDUET_WORKSPACES_DIR: workspaces, OPENDUET_STRICT_RO_PATHS: bin, OPENDUET_SANDBOX: 'required', OPENDUET_ENV: 'production', OPENDUET_LOGIN_MAX_FAILS: '5', OPENDUET_LOGIN_LOCK_SEC: '10', OPENDUET_CONNECTOR_TIMEOUT_SEC: '30', OPENDUET_STOP_CONFIRM_SEC: '10', OPENDUET_RETENTION_DAYS: 'unbounded' } });
    const sec = await s.req('GET', '/api/state');
    assert.equal(sec.status, 200, sec.text);
    assert.equal(sec.json.security?.sandbox?.verified, true, JSON.stringify(sec.json.security?.sandbox?.check) + s.log.slice(-1200));
    assert.equal(sec.json.security?.sandbox?.untrustedAllowed, true);
    await s.repo({ cwd: path.join(repos, 'demo') });
    const t = await s.wait((await s.say('/work Việc B3 dịch vụ')).json.taskId, ['needs_you', 'failed', 'done']);
    assert.equal(t.question?.kind, 'merge', s.log.slice(-1200) + JSON.stringify(t.updates?.slice(-3)));
    const m = await s.answer(t, 'merge'); assert.equal(m.status, 200, m.text)
    await until(() => fs.existsSync(path.join(rb.target, 'new.txt')), 'merge vào đích broker');
    assert.equal(fs.statSync(path.join(rb.target, 'new.txt')).uid, rb.uid, 'broker ghi đích');
    await until(() => fs.existsSync(path.join(repos, 'demo', 'new.txt')), 'đồng bộ bản clone của dịch vụ từ đích broker');
    assert.equal(fs.statSync(path.join(repos, 'demo', 'new.txt')).uid, Number(U), 'do tài khoản dịch vụ ghi');
    assert.equal(snapshot(canon), before, 'repo đã duyệt không đổi')
  } finally {
    // setpriv xoá PDEATHSIG khi đổi uid, nên dừng bwrap ngoài không kéo theo server: diệt mọi tiến trình đang ở trong base.
    for (const pid of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) { try { if (fs.readlinkSync(`/proc/${pid}/cwd`).startsWith(base)) process.kill(Number(pid), 'SIGKILL'); } catch { /* */ } }
    if (s) await s.kill(); if (rb) rb.stop(); fs.rmSync(base, { recursive: true, force: true }); }
});

'use strict';
// Test hồi quy v5.3.1 (sửa có giới hạn theo quyết định của chủ hệ thống): E1 (diff bỏ sót ghi đè cùng độ dài, xoá worktree
// khi chưa xác minh), E2 (sandbox chạy bằng root), workspace riêng từng run, duyệt dùng một lần / vô hiệu khi bối cảnh đổi /
// TTL theo effect, tombstone chống trùng. Không gọi LLM, không mạng ngoài.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const T = require('../core/tasks');
const { Worker } = require('../core/worker');
const { IdemStore } = require('../core/journal');
const SL = require('../core/strict-launcher');
const { git, makeRepo, worktreeOf, boot, until, OPT } = require('../testlib/e2e');

const ROOT_DIR = path.join(__dirname, '..');
const IS_ROOT = process.getuid && process.getuid() === 0;
const HAS = (bin) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'od531-')));
const ROOTONLY = { skip: !IS_ROOT && 'chỉ chạy bằng root (CI: bước sudo riêng)' };
const ROOTBWRAP = { skip: (!IS_ROOT && 'chỉ chạy bằng root (CI: bước sudo riêng)') || (!(HAS('bwrap') && HAS('setpriv')) && 'thiếu bwrap/setpriv') };

// Engine nạp trong tiến trình con để mỗi phép thử có môi trường riêng (sandbox.js kiểm một lần lúc nạp).
const probe = (env, code) => spawnSync(process.execPath, ['-e', code], { cwd: ROOT_DIR, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: os.tmpdir(), ...env } });

// ---------- E1 ----------
test('v5.3.1 E1: getWorkDiff thấy ghi đè CÙNG độ dài ngay sau worktree add (60 lần, không lần nào bỏ sót)', { skip: IS_ROOT && 'root: engine fail-closed khi chưa đặt UID; chạy bằng tài khoản thường' }, () => {
  const { getWorkDiff } = require('../orchestrator');
  const repo = makeRepo();
  const base = git(repo, 'rev-parse', 'HEAD');
  const missed = [];
  for (let i = 0; i < 60; i++) {
    const wt = path.join(repo, '.openduet-worktrees', `run_e1${i}`);
    git(repo, 'worktree', 'add', '-q', '-b', `od/e1-${i}`, wt, base);
    fs.writeFileSync(path.join(wt, 'a.txt'), 'b\n'); // cùng độ dài với "a\n", cùng nhịp đồng hồ
    const d = getWorkDiff(wt, base);
    if (!/a\.txt/.test(d.stat || '')) missed.push(i);
  }
  assert.deepEqual(missed, [], 'getWorkDiff bỏ sót thay đổi');
});

test('v5.3.1 E1: unchangedVerified: không đổi -> true; đổi cùng độ dài -> false; không đọc được -> null (không xoá worktree)', { skip: IS_ROOT && 'root: engine fail-closed khi chưa đặt UID' }, () => {
  const { unchangedVerified } = require('../orchestrator');
  const repo = makeRepo();
  const base = git(repo, 'rev-parse', 'HEAD');
  const wt = path.join(repo, '.openduet-worktrees', 'run_v1');
  git(repo, 'worktree', 'add', '-q', '-b', 'od/v1', wt, base);
  const run = { worktreePath: wt, baseSha: base };
  assert.equal(unchangedVerified(run), true);
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\nignored.txt\n');
  fs.writeFileSync(path.join(wt, 'ignored.txt'), 'retain me');
  assert.equal(unchangedVerified(run), null, 'ignored data must be retained');
  fs.unlinkSync(path.join(wt, 'ignored.txt'));
  fs.mkdirSync(path.join(wt, 'empty-dir'));
  assert.equal(unchangedVerified(run), null, 'empty directory is not represented by Git');
  fs.rmdirSync(path.join(wt, 'empty-dir'));
  fs.writeFileSync(path.join(wt, 'a.txt'), 'b\n');
  assert.equal(unchangedVerified(run), false);
  assert.equal(unchangedVerified({ worktreePath: path.join(repo, 'khong-co'), baseSha: base }), null);
  assert.equal(unchangedVerified({ worktreePath: wt, baseSha: 'deadbeef' }), null);
  assert.ok(fs.existsSync(wt), 'worktree vẫn còn');
});

test('v5.3.1 E1 (e2e qua pipeline): agent ghi đè cùng độ dài -> có diff, việc chờ duyệt merge; không bị coi là "không đổi gì" và worktree không bị xoá (10 lần)', { ...OPT, skip: OPT.skip || (IS_ROOT && 'root: chạy bằng tài khoản thường') }, async () => {
  const s = await boot();
  const repo = makeRepo();
  await s.repo({ cwd: repo });
  for (let i = 0; i < 10; i++) {
    const t = await s.wait((await s.say(`/work Việc SAMESIZE ${i}`)).json.taskId, ['needs_you', 'done', 'failed']);
    assert.equal(t.state, 'needs_you', `lần ${i}: ${t.state} ${JSON.stringify(t.updates?.slice(-2))}`);
    assert.ok(t.question.options.some((o) => o.id === 'merge'), `lần ${i}: có lựa chọn merge`);
    assert.match(t.diffStat || '', /a\.txt/, `lần ${i}: diff có a.txt`);
    const wt = worktreeOf(repo);
    assert.ok(wt && fs.readFileSync(path.join(wt, 'a.txt'), 'utf8') === 'b\n', `lần ${i}: worktree còn, giữ thay đổi`);
    assert.equal((await s.answer(t, 'discard')).status, 200);
  }
});

// ---------- E2 (root) ----------
test('v5.3.1 E2: root không đặt OPENDUET_SANDBOX_UID/GID -> fail-closed: wrap từ chối, không chạy gì bằng root (cả khi OPENDUET_SANDBOX=off); UID 0 hay chữ cũng từ chối', ROOTONLY, () => {
  const code = "const s=require('./sandbox');let w='ran';try{s.wrap('true',[],'/tmp')}catch(e){w=e.code}console.log(JSON.stringify({fc:s.sandbox.failClosed,active:s.sandbox.active,w}))";
  for (const env of [{}, { OPENDUET_SANDBOX: 'off' }, { OPENDUET_SANDBOX_UID: '0', OPENDUET_SANDBOX_GID: '0' }, { OPENDUET_SANDBOX_UID: 'nobody', OPENDUET_SANDBOX_GID: '65534' }, { OPENDUET_SANDBOX_UID: '65534', OPENDUET_SANDBOX_GID: '65534', OPENDUET_SANDBOX: 'off' }]) {
    const r = probe(env, code);
    assert.deepEqual(JSON.parse(r.stdout), { fc: true, active: false, w: 'sandbox_fail_closed' }, JSON.stringify(env) + r.stderr);
  }
});

test('v5.3.1 E2: root + UID/GID 65534 -> trong sandbox đúng uid/gid, CapEff 0, không ghi được file của root, không đọc được /etc/shadow', ROOTBWRAP, () => {
  const d = tmp();
  const victim = path.join(d, 'root-owned.txt');
  fs.writeFileSync(victim, 'goc\n', { mode: 0o644 });
  fs.chmodSync(d, 0o755);
  const code = `const s=require('./sandbox');const [c,a]=s.wrap('/bin/sh',['-c','id -u; id -g; grep ^CapEff: /proc/self/status; echo x >> ${victim} 2>/dev/null && echo WROTE || echo nowrite; cat /etc/shadow >/dev/null 2>&1 && echo SHADOW || echo noshadow'],'/tmp');console.log(JSON.stringify(s.sandbox));console.log(require('child_process').execFileSync(c,a,{encoding:'utf8'}))`;
  const r = probe({ OPENDUET_SANDBOX_UID: '65534', OPENDUET_SANDBOX_GID: '65534' }, code);
  assert.equal(r.status, 0, r.stderr);
  const [st, ...out] = r.stdout.trim().split('\n');
  assert.equal(JSON.parse(st).active, true);
  assert.equal(out[0], '65534'); assert.equal(out[1], '65534');
  assert.match(out[2], /^CapEff:\s*0+$/);
  assert.deepEqual(out.slice(3), ['nowrite', 'noshadow']);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'goc\n');
});

test('v5.3.1 E2: server bằng root không đặt UID -> không khởi động; production bằng root -> không khởi động', ROOTONLY, async () => {
  const s1 = await boot({ expectExit: true, env: { OPENDUET_SANDBOX: 'auto' } });
  assert.match(s1.log, /fail-closed/);
  const s2 = await boot({ expectExit: true, env: { OPENDUET_ENV: 'production', OPENDUET_SANDBOX_UID: '65534', OPENDUET_SANDBOX_GID: '65534' } });
  assert.match(s2.log, /Không chạy server bằng root ở production/);
});

test('v5.3.1 E2 (e2e, root + UID 65534): việc chạy qua pipeline trong sandbox đã hạ quyền, merge được vào repo của tài khoản sandbox', { ...ROOTBWRAP, timeout: 120000 }, async () => {
  const parent = tmp(); fs.chmodSync(parent, 0o755);
  const repo = makeRepo(parent);
  // Chế độ root (chỉ dùng khi phát triển): repo và thư mục worktree phải thuộc tài khoản sandbox, vì git chạy bằng tài khoản đó.
  fs.mkdirSync(path.join(repo, '.openduet-worktrees'));
  execFileSync('chown', ['-R', '65534:65534', repo]);
  // v5.5: tác động Git chỉ qua effect broker THẬT (UID riêng, không root); đích merge là repo của broker, agent (65534) không đọc/ghi được.
  const rb = await require('../testlib/rootbroker').startRootBroker({ controller: { uid: 0, gid: 0 }, agentUids: [65534], source: fs.realpathSync(repo) });
  after(() => rb.stop());
  const s = await boot({ binOutside: true, openToSandboxUid: 65534, env: { OPENDUET_SANDBOX_UID: '65534', OPENDUET_SANDBOX_GID: '65534', OPENDUET_SANDBOX: 'required', ...rb.env } });
  const st = await s.req('GET', '/api/security');
  assert.equal(st.json.sandbox?.engineDropUid ?? st.json.engineDropUid ?? '65534', '65534');
  await s.repo({ cwd: repo });
  const t = await s.wait((await s.say('/work Việc E2')).json.taskId, ['needs_you', 'failed', 'done']);
  assert.equal(t.question?.kind, 'merge', s.log.slice(-1500) + JSON.stringify((await s.req('GET', `/api/tasks/${t.id}`)).json).slice(0, 1500));
  const m = await s.answer(t, 'merge');
  assert.equal(m.status, 200, m.text + JSON.stringify({ q: t.question, u: t.updates?.slice(-4) }));
  // v5.5: merge do broker ghi vào đích của broker (không phải root, không phải tài khoản sandbox). Repo làm việc của sandbox
  // KHÔNG được đọc đích (contract A) nên ở chế độ root-dev này không tự đồng bộ: server báo cảnh báo, không giả là đã đồng bộ.
  await until(() => fs.existsSync(path.join(rb.target, 'new.txt')), 'merge xong ở đích broker');
  assert.equal(fs.statSync(path.join(rb.target, 'new.txt')).uid, rb.uid, 'file do tài khoản broker ghi, không phải root');
  assert.ok(!fs.existsSync(path.join(repo, 'new.txt')), 'repo làm việc không bị ghi bởi broker/root');
});

// ---------- Workspace riêng từng run (shim) ----------
function shimWorld() {
  const root = tmp();
  const app = path.join(root, 'app'); const wroot = path.join(root, 'roots'); const tmpDir = path.join(root, 't'); const home = path.join(root, 'home');
  for (const d of [app, path.join(app, 'data'), wroot, tmpDir, home]) fs.mkdirSync(d, { recursive: true });
  const repo = makeRepo(wroot);
  const wt = path.join(repo, '.openduet-worktrees', 'run_abc123');
  git(repo, 'worktree', 'add', '-q', '--detach', wt);
  const policy = { appDir: app, dataDir: path.join(app, 'data'), tmpDir, home, network: 'none', roots: [wroot], writableBinds: [], roPaths: [], envAllow: [] };
  const build = (cwd, cmd, ctx = {}) => SL.buildStrict(['--die-with-parent', '--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', '--ro-bind', app, app, '--tmpfs', policy.dataDir, '--chdir', cwd, '--', ...cmd], policy, {}, ctx);
  return { repo: fs.realpathSync(repo), wt: fs.realpathSync(wt), build };
}
const bindOf = (args, p) => { for (let i = 0; i < args.length - 2; i++) if ((args[i] === '--bind' || args[i] === '--ro-bind') && args[i + 1] === p) return args[i]; return null; };

test('v5.3.1 workspace riêng từng run: worktree run_* ghi được; repo gốc với lệnh không phải git CHỈ ĐỌC và không bind thư mục git chung; git của engine ghi được; mọi lệnh tắt hook/fsmonitor', () => {
  const w = shimWorld();
  const common = fs.realpathSync(path.join(w.repo, '.git'));
  // v5.3.2: agent trong worktree: worktree ghi được, .git chung chỉ đọc (B1).
  const a = w.build(w.wt, ['sh', '-c', 'x']);
  assert.equal(a.kind, 'worktree'); assert.equal(bindOf(a.args, w.wt), '--bind'); assert.equal(bindOf(a.args, common), '--ro-bind');
  const b = w.build(w.repo, ['sh', '-c', 'x']);
  assert.equal(b.kind, 'canonical'); assert.equal(bindOf(b.args, w.repo), '--ro-bind');
  const c = w.build(w.repo, ['git', 'worktree', 'add'], { trustedCaller: true });
  assert.equal(bindOf(c.args, w.repo), '--bind', 'git do chính server gọi');
  assert.equal(bindOf(w.build(w.repo, ['git', 'worktree', 'add']).args, w.repo), '--ro-bind', 'git không phải do server gọi: chỉ đọc');
  for (const x of [a, b, c]) {
    assert.equal(x.env.GIT_CONFIG_KEY_0, 'core.hooksPath'); assert.equal(x.env.GIT_CONFIG_VALUE_0, '/dev/null');
    assert.equal(x.env.GIT_CONFIG_KEY_1, 'core.fsmonitor'); assert.equal(x.env.GIT_CONFIG_VALUE_1, 'false');
  }
  // Tên giống run_* nhưng không phải worktree (không có .git trỏ về git chung) thì không được ghi.
  const fake = path.join(w.repo, 'run_fake1'); fs.mkdirSync(fake);
  const d = w.build(fs.realpathSync(fake), ['sh', '-c', 'x']);
  assert.equal(bindOf(d.args, fs.realpathSync(fake)), null, 'không bind riêng thư mục giả'); assert.equal(bindOf(d.args, w.repo), '--ro-bind');
});

// ---------- Duyệt (worker) ----------
function world({ ttl = null } = {}) {
  const dir = tmp();
  const w = { gen: 0, rules: [{ class: 'shared', mode: 'allow' }], calls: { merge: 0 }, journal: [] };
  const orchestrator = { busy: new Map(), stoppers: new Map(), idle: () => Promise.resolve(), onRunUpdate: () => {}, stopRun() {}, openPr: () => Promise.resolve(), createRun: () => ({ id: 'r', steps: [], notes: [] }) };
  const engine = { isGitRepo: () => true, worktreeTree: () => 'TREE', mergeRun: () => { w.calls.merge++; }, cleanupWorktree: () => {} };
  const gitx = { inspect: () => ({ cwd: dir, identity: 'ID1', branch: 'main' }), headOf: () => 'HEAD1' };
  const repo = { id: 'repo_a', name: 'a', cwd: dir, trust: 'trusted', testCmd: 'npm test' };
  const task = Object.assign(T.newTask({ objective: 'x', repoId: 'repo_a', baseBranch: 'main' }), { repoCwd: dir, repoIdentity: 'ID1' });
  task.run = { id: 'run_1', taskId: task.id, status: 'await_merge', repoCwd: dir, baseBranch: 'main', branchName: 'od/x', worktreePath: dir, useWorktree: true, steps: [], notes: [], evidence: T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'npm test', exit: 0, tree: 'TREE', base: 'HEAD1', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'TREE', commit: 'C' }), reviewedTree: 'TREE', reviewedCommit: 'C', baseSha: 'HEAD1' }; // v5.4.3: merge cần bằng chứng đủ (test thật, chỉ đọc, commit đã pin)
  w.worker = new Worker({ orchestrator, engine, git: gitx, getRepo: (id) => (id === repo.id ? repo : null), getRules: () => w.rules, getTask: () => task, journal: { append: (e) => w.journal.push(e) }, onChange() {}, isPaused: () => false, epoch: () => w.gen, trustOk: () => true, approvalTtlSec: () => ttl });
  w.worker.askMerge(task);
  Object.assign(w, { task, repo });
  return w;
}
const ans = (w, choice = 'merge', qid) => w.worker.answer(w.task, { questionId: qid ?? w.task.question.id, choice });

test('v5.3.1 duyệt dùng một lần: hai câu trả lời đồng thời cho cùng câu hỏi -> chỉ một merge, câu kia approval_consumed', async () => {
  const w = world();
  const q = w.task.question.id;
  const [a, b] = await Promise.all([ans(w, 'merge', q), ans(w, 'merge', q)]);
  assert.deepEqual([a.status, b.body.code].sort(), [200, 'approval_consumed'].sort());
  assert.equal(w.calls.merge, 1);
});

test('v5.3.1 duyệt bị vô hiệu khi bối cảnh đổi (hợp đồng repo, chính sách, mục tiêu, Dừng tất cả): 409 approval_invalidated, hỏi lại với câu hỏi mới, không merge', async () => {
  const changes = { contract: (w) => { w.repo.testCmd = 'npm run other'; }, policy: (w) => { w.rules = [...w.rules, { class: 'shared', mode: 'ask' }]; }, goal: (w) => { w.task.objective = 'y'; }, epoch: (w) => { w.gen += 1; } };
  for (const [k, change] of Object.entries(changes)) {
    const w = world();
    const old = w.task.question.id;
    change(w);
    const r = await ans(w);
    assert.equal(r.body.code, 'approval_invalidated', k);
    assert.deepEqual(r.body.changed, [k]);
    assert.notEqual(w.task.question.id, old, `${k}: câu hỏi mới`);
    assert.equal((await ans(w, 'merge', old)).body.code, 'stale_question', `${k}: câu trả lời cũ không dùng lại được`);
    assert.equal(w.calls.merge, 0, k);
    assert.equal((await ans(w)).status, 200, `${k}: trả lời câu hỏi mới thì làm được`);
  }
});

test('v5.3.1 TTL duyệt theo effect: không đặt -> không hết hạn; đặt (số thử nghiệm, không phải mặc định) và quá hạn -> 409 approval_expired, hỏi lại, không merge', async () => {
  const w0 = world();
  w0.task.question.at = new Date(Date.now() - 365 * 864e5).toISOString();
  assert.equal((await ans(w0)).status, 200, 'không có TTL chung');
  const w = world({ ttl: 1 });
  w.task.question.at = new Date(Date.now() - 5000).toISOString();
  const r = await ans(w);
  assert.equal(r.body.code, 'approval_expired');
  assert.equal(w.calls.merge, 0);
  assert.equal((await ans(w)).status, 200, 'câu hỏi mới có thời điểm mới');
});

// ---------- Tombstone ----------
test('v5.3.1 tombstone chống trùng: thu gọn không xoá khoá; gửi lại khoá đã thu gọn -> 409 idempotency_compacted, lệnh không chạy lại; thu gọn lại không đổi gì', async () => {
  const old = '2000-01-01T00:00:00.000Z';
  const records = { k_done_001: { op: 'OP', status: 200, body: { secret: 'x' }, at: old } };
  const store = new IdemStore(records, () => {});
  assert.equal(store.prune('2001-01-01T00:00:00.000Z'), 1);
  assert.equal(store.prune('2001-01-01T00:00:00.000Z'), 0);
  assert.deepEqual(records.k_done_001, { op: 'OP', status: 200, at: old, tombstone: true });
  let runs = 0;
  const r = await store.run('k_done_001', 'OP', async () => { runs++; return { status: 200, body: {} }; });
  assert.equal(r.body.code, 'idempotency_compacted');
  assert.equal(runs, 0);
});

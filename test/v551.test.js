'use strict';
// v5.5.1: ba bất biến tại ranh giới tác động. Broker thật (tiến trình riêng, chế độ dev CÙNG UID), git thật, bwrap thật,
// gh giả. Không gọi dịch vụ thật. Ranh giới UID: test/v55-multiuid.test.js.
//  1. Dừng tất cả / hết hạn thu hồi permit ngay trước MỖI bước không đảo ngược (merge, push, tạo PR), kể cả permit đã nhận.
//  2. Test chỉ đọc BẢN SAO bất biến của deps bị ignore; symlink ra ngoài snapshot -> fail closed.
//  3. Đã gọi `gh pr create` mà kết quả không rõ: danh sách PR rỗng không chứng minh chưa tạo -> giữ UNKNOWN.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { tmp, makeRepo, git, boot, until } = require('../testlib/e2e');
const T = require('../core/tasks');
const E = require('../orchestrator');
const BC = require('../core/broker-client');
const GF = require('../testlib/ghfake');
const { sandbox: SANDBOX } = require('../sandbox');

const bc = BC.client();
const dev = bc.dev;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const eid = () => `eff_${crypto.randomBytes(6).toString('hex')}`;
const NEED_BWRAP = !SANDBOX.active && process.env.OD_REQUIRE_BWRAP !== '1' && 'cần bubblewrap';

function fixture() {
  const repo = makeRepo();
  const run = { id: T.newId('run'), repoCwd: repo, steps: [], notes: [] };
  Object.assign(run, E.createWorktree(repo, run.id));
  fs.writeFileSync(path.join(run.worktreePath, 'work.js'), 'module.exports = 551;\n');
  E.pinReviewed(run);
  return { repo, run, sha: run.reviewedCommit, tree: run.reviewedTree, base: run.baseSha };
}
function packOf(repo, sha, before = async () => {}) {
  const r = spawnSync('git', ['-C', repo, 'pack-objects', '--revs', '--stdout', '-q'], { input: `${sha}\n`, maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.stderr));
  return async function* gen() { await before(); yield r.stdout; };
}
const mainOf = (repo) => git(repo, 'rev-parse', 'main');
const refIn = (bare, ref) => { const r = spawnSync('git', ['-C', bare, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : null; };
// Epoch chỉ tăng: mỗi ca dùng epoch hiện tại của broker để cấp permit rồi nâng lên.
const current = async () => (await bc.hello()).minEpoch;
const mergeP = (f, extra) => bc.permit({ effectId: eid(), action: 'merge', target: { kind: 'local', path: fs.realpathSync(f.repo) }, baseBranch: 'main', baseSha: f.base, head: f.sha, tree: f.tree, ...extra });
const prP = (f, A, extra) => bc.permit({ effectId: eid(), action: 'push_pr', target: { kind: 'file', url: A }, repo: GF.slugOf(A), baseBranch: 'main', baseSha: f.base, branch: f.run.branchName, head: f.sha, tree: f.tree, ...extra });
const prOnly = (f, A, src, extra) => bc.permit({ effectId: eid(), action: 'pr_only', target: { kind: 'file', url: A }, repo: GF.slugOf(A), baseBranch: 'main', baseSha: f.base, branch: f.run.branchName, head: f.sha, tree: f.tree, carriedFrom: src, ...extra });
const prFixture = () => { const f = fixture(); const A = GF.ghBare(f.repo, git, { owner: 'acme' }); return { f, A, bare: GF.pathOf(A), ref: `refs/heads/${f.run.branchName}` }; };

// ---------------- 1. thu hồi epoch / hết hạn ----------------
test('v5.5.1 epoch: merge đã nhận permit (INTENT), nâng epoch khi pack chưa gửi xong -> permit_revoked, nhánh đích không đổi', async () => {
  const f = fixture(); const before = mainOf(f.repo); const epoch = await current();
  const r = await bc.execute(mergeP(f, { epoch }), packOf(f.repo, f.sha, () => bc.raiseEpoch(epoch + 1)));
  assert.equal(r.entry.state, 'NOT_APPLIED', JSON.stringify(r.entry));
  assert.equal(r.entry.code, 'permit_revoked');
  assert.equal(mainOf(f.repo), before);
});

test('v5.5.1 hạn: permit hết hạn sau khi được nhận nhưng trước update-ref -> permit_expired, nhánh đích không đổi', async () => {
  const f = fixture(); const before = mainOf(f.repo); const exp = Date.now() + 1500;
  const r = await bc.execute(mergeP(f, { epoch: await current(), exp }), packOf(f.repo, f.sha, () => sleep(Math.max(0, exp - Date.now()) + 100)));
  assert.equal(r.entry.state, 'NOT_APPLIED', JSON.stringify(r.entry));
  assert.equal(r.entry.code, 'permit_expired');
  assert.equal(mainOf(f.repo), before);
});

test('v5.5.1 epoch: nâng epoch trước khi push -> không push, không gọi gh', async () => {
  const gh = GF.fakeGh('od551-gh-'); gh.mode('ok');
  const { f, A, bare, ref } = prFixture(); const epoch = await current();
  const r = await bc.execute(prP(f, A, { epoch }), packOf(f.repo, f.sha, () => bc.raiseEpoch(epoch + 1)));
  assert.equal(r.entry.state, 'NOT_APPLIED', JSON.stringify(r.entry));
  assert.equal(r.entry.code, 'permit_revoked');
  assert.equal(refIn(bare, ref), null);
  assert.equal(gh.creates().length, 0);
});

test('v5.5.1 epoch: nâng epoch GIỮA push và tạo PR (rào chắn post-receive) -> PARTIAL giữ receipt push, không gọi gh pr create; duyệt mới tạo PR', async () => {
  const gh = GF.fakeGh('od551-gh-'); gh.mode('ok');
  const { f, A, bare, ref } = prFixture(); const epoch = await current();
  const d = tmp('od551-hook-');
  fs.writeFileSync(path.join(bare, 'hooks', 'post-receive'), `#!/bin/sh\ntouch '${d}/hit'\ni=0\nwhile [ ! -f '${d}/go' ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done\n`, { mode: 0o755 });
  const p = prP(f, A, { epoch });
  const pending = bc.execute(p, packOf(f.repo, f.sha));
  await until(() => fs.existsSync(path.join(d, 'hit')), 'post-receive');
  assert.equal((await bc.raiseEpoch(epoch + 1)).ok, true);
  fs.writeFileSync(path.join(d, 'go'), '1');
  const r = await pending;
  assert.equal(r.entry.state, 'PARTIAL', JSON.stringify(r.entry));
  assert.equal(r.entry.code, 'permit_revoked');
  assert.equal(r.entry.receipts.push.sha, f.sha, 'giữ receipt push');
  assert.equal(refIn(bare, ref), f.sha);
  assert.equal(gh.creates().length, 0, 'không gọi gh pr create sau khi thu hồi');
  assert.equal((await bc.execute(prOnly(f, A, p.effectId, { epoch }), null)).code, 'permit_revoked', 'permit epoch cũ bị từ chối');
  const r2 = await bc.execute(prOnly(f, A, p.effectId, { epoch: epoch + 1 }), null);
  assert.equal(r2.entry.state, 'CONFIRMED', JSON.stringify(r2.entry));
});

test('v5.5.1 controller: epoch của LẦN DUYỆT nằm trong permit, và Dừng tất cả được đẩy tới broker trước khi gửi (broker chưa từng nhận raise)', async () => {
  const f = fixture(); const before = mainOf(f.repo); const epoch = await current();
  Object.assign(f.run, { evidence: { id: 'ev' }, title: 't' });
  assert.equal(typeof E.setStopEpochSource, 'function', 'controller có đường truyền epoch bền tới broker');
  E.setStopEpochSource(() => epoch + 1);
  try {
    f.run.pendingEffect = { id: eid(), permitId: crypto.randomBytes(12).toString('hex'), epoch };
    await assert.rejects(E.mergeRun(f.run), (e) => e.code === 'permit_revoked' && e.applied === false);
    assert.equal(mainOf(f.repo), before);
    assert.equal(await current(), epoch + 1, 'epoch bền đã tới broker');
  } finally { E.setStopEpochSource(() => 0); }
});

test('v5.5.1 Dừng tất cả (server thật): stopGen bền được đẩy tới broker; permit epoch cũ bị từ chối', async () => {
  const s = await boot();
  const before = await current();
  const f = fixture(); const stale = mergeP(f, { epoch: before });
  // Server nhận mức broker đang có khi khởi động (broker dev dùng chung cho cả file), nên một lần Dừng tất cả = before + 1.
  assert.equal((await s.req('POST', '/api/stop_all')).status, 200);
  assert.equal(await current(), before + 1);
  assert.equal((await bc.execute(stale, packOf(f.repo, f.sha))).code, 'permit_revoked');
});

// ---------------- 2. deps bất biến ----------------
const NODE = JSON.stringify(process.execPath);
const eorch = () => new E.Orchestrator({ agents: [{ id: 'codex', installed: true }], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput() {}, onNotify() {} });
function depRun() {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'ignore');
  const wt = E.createWorktree(repo, T.newId('run'));
  fs.writeFileSync(path.join(wt.worktreePath, 'work.js'), 'module.exports = 1;\n');
  const run = { id: T.newId('run'), repoCwd: repo, ...wt, title: 'e', agents: { coder: 'codex' }, agentLabels: {}, models: {}, testCmd: 'true', maxRetries: 0, steps: [], notes: [], status: 'running', useWorktree: true };
  const nm = path.join(run.worktreePath, 'node_modules');
  fs.mkdirSync(path.join(nm, 'dep'), { recursive: true });
  return { run, nm };
}
const passed = (ok, run) => Boolean(ok && run.testEvidence && run.testEvidence.tree);

test('v5.5.1 ABA (bwrap thật): deps trong worktree đổi xấu->tốt khi test chạy rồi trả lại -> test chỉ thấy bản sao đã đóng băng, không PASS', { skip: NEED_BWRAP }, async () => {
  const { run, nm } = depRun();
  const live = path.join(nm, 'dep', 'v');
  fs.writeFileSync(live, 'bad');
  run.testCmd = `echo -n good > '${live}'; test "$(cat node_modules/dep/v)" = good; rc=$?; echo -n bad > '${live}'; exit $rc`;
  const ok = await eorch().testAndFix(run);
  assert.equal(fs.readFileSync(live, 'utf8'), 'bad');
  assert.equal(passed(ok, run), false);
});

test('v5.5.1 ABA (bwrap thật): symlink deps ra NGOÀI worktree -> không dựng snapshot, không chạy test', { skip: NEED_BWRAP }, async () => {
  const { run, nm } = depRun();
  const ext = tmp('od551-ext-'); fs.writeFileSync(path.join(ext, 'v'), 'bad');
  fs.rmSync(path.join(nm, 'dep'), { recursive: true }); fs.symlinkSync(ext, path.join(nm, 'dep'));
  run.testCmd = `echo -n good > '${ext}/v'; test "$(cat node_modules/dep/v)" = good; rc=$?; echo -n bad > '${ext}/v'; exit $rc`;
  const ok = await eorch().testAndFix(run);
  assert.equal(passed(ok, run), false);
  assert.match(run.steps.at(-1).output, /snapshot/);
});

test('v5.5.1 snapshot: symlink lồng / tuyệt đối / hỏng / thoát ra ngoài (deps và file đã track) -> fail closed, không để lại thư mục tạm', () => {
  const ext = tmp('od551-ext-'); fs.writeFileSync(path.join(ext, 'x'), 'x');
  const cases = {
    'lồng sâu ra ngoài': ({ nm }) => { fs.mkdirSync(path.join(nm, 'dep', 'a', 'b'), { recursive: true }); fs.symlinkSync(path.join(ext, 'x'), path.join(nm, 'dep', 'a', 'b', 'l')); },
    'tuyệt đối vào worktree sống': ({ nm }) => { fs.writeFileSync(path.join(nm, 'dep', 'i.js'), '1'); fs.symlinkSync(path.join(nm, 'dep', 'i.js'), path.join(nm, 'dep', 'l')); },
    'hỏng': ({ nm }) => { fs.symlinkSync('khong-co', path.join(nm, 'dep', 'l')); },
    'tương đối leo ra khỏi snapshot': ({ run, nm }) => { fs.symlinkSync(path.relative(path.join(nm, 'dep'), path.join(run.repoCwd, 'work.js')), path.join(nm, 'dep', 'l')); fs.writeFileSync(path.join(run.repoCwd, 'work.js'), '1'); },
    'symlink đã track ra ngoài': ({ run }) => { fs.symlinkSync(path.join(ext, 'x'), path.join(run.worktreePath, 'tracked-link')); },
  };
  for (const [name, plant] of Object.entries(cases)) {
    const d = depRun(); plant(d);
    const dir = path.dirname(d.run.worktreePath);
    const left = () => fs.readdirSync(dir).filter((n) => n.startsWith(`.test-${d.run.id}-`));
    assert.throws(() => E.makeTestSnapshot(d.run), name);
    assert.deepEqual(left(), [], `${name}: dọn snapshot dở`);
  }
});

test('v5.5.1 snapshot: deps hợp lệ (symlink tương đối trong snapshot) được SAO CHÉP, gắn đúng cây và digest; đổi bản sống không đổi bản test; sửa bản sao bị phát hiện', () => {
  const { run, nm } = depRun();
  fs.writeFileSync(path.join(nm, 'dep', 'cli.js'), 'v1', { mode: 0o755 });
  fs.mkdirSync(path.join(nm, '.bin')); fs.symlinkSync('../dep/cli.js', path.join(nm, '.bin', 'cli'));
  fs.symlinkSync('../work.js', path.join(nm, 'self'));
  const snap = E.makeTestSnapshot(run);
  try {
    assert.equal(fs.lstatSync(path.join(snap.src, 'node_modules')).isSymbolicLink(), false, 'không nối symlink sống');
    assert.equal(fs.realpathSync(path.join(snap.src, 'node_modules', '.bin', 'cli')), path.join(fs.realpathSync(snap.src), 'node_modules', 'dep', 'cli.js'));
    assert.equal(snap.tree, git(run.worktreePath, 'rev-parse', `${snap.commit}^{tree}`));
    assert.equal(snap.deps, E.dependencyDigest(run), 'digest của byte đã sao chép = digest deps');
    assert.equal(E.snapshotUnchanged(run, snap), true);
    fs.writeFileSync(path.join(nm, 'dep', 'cli.js'), 'v2');
    assert.equal(fs.readFileSync(path.join(snap.src, 'node_modules', 'dep', 'cli.js'), 'utf8'), 'v1');
    assert.notEqual(E.dependencyDigest(run), snap.deps);
    const inSnap = path.join(snap.src, 'node_modules', 'dep', 'cli.js');
    fs.chmodSync(inSnap, 0o755); fs.writeFileSync(inSnap, 'tampered'); fs.chmodSync(inSnap, 0o555);
    assert.equal(E.snapshotUnchanged(run, snap), false);
  } finally { E.dropTestSnapshot(snap); }
});

// ---------------- 3. PR mơ hồ ----------------
const rec = async (id) => (await bc.reconcile(id)).entry;

test('v5.5.1 PR: mất phản hồi gh pr create + danh sách PR trễ -> giữ UNKNOWN, không cho tạo lại; PR hiện ra đúng định danh -> CONFIRMED', async () => {
  const gh = GF.fakeGh('od551-gh-'); gh.mode('failaftercreate'); gh.listHide(true);
  const { f, A } = prFixture(); const epoch = await current();
  const p = prP(f, A, { epoch });
  const r = await bc.execute(p, packOf(f.repo, f.sha));
  assert.equal(r.entry.state, 'UNKNOWN', JSON.stringify(r.entry));
  for (let i = 0; i < 2; i++) assert.equal((await rec(p.effectId)).state, 'UNKNOWN', 'danh sách rỗng không chứng minh chưa tạo');
  const again = await bc.execute(prOnly(f, A, p.effectId, { epoch }), null);
  assert.equal(again.ok, false, `không được tạo lại: ${JSON.stringify(again)}`);
  assert.equal(gh.creates().length, 1);
  gh.listHide(false);
  const done = await rec(p.effectId);
  assert.equal(done.state, 'CONFIRMED', JSON.stringify(done));
  assert.equal(done.receipts.pr.number, 7); assert.equal(done.receipts.pr.headSha, f.sha);
  assert.equal(gh.creates().length, 1);
});

test('v5.5.1 PR: broker chết khi gh pr create đang chạy -> khởi động lại + đối soát vẫn UNKNOWN, khoá đích', async () => {
  const gh = GF.fakeGh('od551-gh-'); gh.mode('wait');
  const { f, A } = prFixture(); const epoch = await current();
  const p = prP(f, A, { epoch });
  const pending = bc.execute(p, packOf(f.repo, f.sha)).catch((e) => ({ err: e }));
  await until(() => gh.waiting(), 'gh pr create');
  dev.restart(); await pending; gh.go();
  const e = await rec(p.effectId);
  assert.equal(e.state, 'UNKNOWN', JSON.stringify(e));
  assert.equal(e.receipts.push.sha, f.sha);
  assert.equal((await bc.execute(prOnly(f, A, p.effectId, { epoch }), null)).code, 'effect_in_flight');
  assert.equal(gh.creates().length, 1);
});

test('v5.5.1 PR: broker chết sau receipt push nhưng TRƯỚC khi gọi gh (chứng minh được) -> PARTIAL, pr_only tạo đúng một PR', async () => {
  const gh = GF.fakeGh('od551-gh-'); gh.mode('ok');
  const { f, A } = prFixture(); const epoch = await current();
  const p = prP(f, A, { epoch });
  dev.setFault({ crashAt: 'after_push_receipt' });
  await bc.execute(p, packOf(f.repo, f.sha)).catch(() => {});
  dev.setFault({}); dev.restart();
  const e = await rec(p.effectId);
  assert.equal(e.state, 'PARTIAL', JSON.stringify(e));
  assert.equal(gh.creates().length, 0);
  const r = await bc.execute(prOnly(f, A, p.effectId, { epoch }), null);
  assert.equal(r.entry.state, 'CONFIRMED', JSON.stringify(r.entry));
  assert.equal(gh.creates().length, 1);
  // Original receipt still exists; a newer successful retry must consume
  // its logical right to create PR, even with a fresh signed permit.
  const replay = await bc.execute(prOnly(f, A, p.effectId, { epoch }), null);
  assert.equal(replay.entry?.code ?? replay.code, 'pr_already_dispatched');
  assert.equal(gh.creates().length, 1);
});

test('v5.5.1 state của controller thấp hơn broker (mất/khôi phục state.json): server nhận mức của broker khi khởi động, lần duyệt MỚI không bị từ chối mãi', async () => {
  const floor = (await current()) + 2; await bc.raiseEpoch(floor);
  const s = await boot(); const repo = makeRepo(); await s.repo({ cwd: repo, testCmd: 'test -f new.txt' });
  const t = await s.wait((await s.say('/work Việc sau khôi phục')).json.taskId, ['needs_you']);
  assert.equal((await s.answer(t, 'merge')).status, 200);
  assert.ok(fs.existsSync(path.join(repo, 'new.txt')));
});

test('v5.5.1 review: không dựng được snapshot (deps trỏ ra ngoài) -> kết luận UNKNOWN, không nhận ACCEPT trên cây sống', async () => {
  const review = async (plant) => {
    const { run, nm } = depRun(); plant(nm);
    Object.assign(run, { testCmd: null, goal: 'g', agents: { coder: 'codex', reviewer: 'codex' } });
    const o = eorch();
    o.runStep = async () => ({ code: 0, stdout: 'VERDICT: ACCEPT' }); // reviewer giả luôn ACCEPT
    await o.execute(run);
    return run.evidence;
  };
  assert.equal((await review(() => {})).verdict, 'ACCEPT', 'đối chứng: snapshot dựng được');
  assert.equal((await review((nm) => fs.symlinkSync(tmp('od551-ext-'), path.join(nm, 'out')))).verdict, 'UNKNOWN');
});

test('snapshot: copied file replaced by empty dir, or new empty dir, cannot certify unchanged', () => {
  const { run, nm } = depRun();
  fs.writeFileSync(path.join(nm, 'dep', 'v'), 'original');
  const snap = E.makeTestSnapshot(run);
  try {
    assert.equal(E.snapshotUnchanged(run, snap), true);
    const d = path.join(snap.src, 'node_modules', 'dep');
    fs.chmodSync(d, 0o755); fs.unlinkSync(path.join(d,'v')); fs.mkdirSync(path.join(d,'v'));
    fs.chmodSync(d, 0o555);
    assert.equal(E.snapshotUnchanged(run, snap), false);
  } finally { E.dropTestSnapshot(snap); }
  const snap2 = E.makeTestSnapshot(run);
  try {
    fs.chmodSync(snap2.src, 0o755); fs.mkdirSync(path.join(snap2.src,'unexpected')); fs.chmodSync(snap2.src,0o555);
    assert.equal(E.snapshotUnchanged(run, snap2), false);
  } finally { E.dropTestSnapshot(snap2); }
});

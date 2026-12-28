'use strict';
// Reviewer's own break attempts, by invariant (not only probe variants).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const L = require('../../testlib/reviewer/lib');
const { git, fakeGh, bare, remoteRef, world, mergeOpts, until, isAnc, tmp } = L;

// v5.5: git của tác động chạy TRONG BROKER (binary tuyệt đối, không theo PATH). Tiêm lỗi = khởi động lại broker dev với git giả
// (chỉ ở mode test); sổ của broker giữ nguyên.
const BCm = require('../../core/broker-client');
function gitShim() {
  const dev = BCm.client().dev;
  const dir = tmp('rv-gitshim-');
  const sh = `#!/bin/sh
D=${JSON.stringify(dir)}
case "$*" in
  *merge-base*--is-ancestor*) [ -f "$D/fail-ancestor" ] && exit 128 ;;
esac
case "$*" in
  *merge-tree*--write-tree*) [ -f "$D/old-git" ] && { echo "usage: git merge-tree <base> <b1> <b2>" >&2; exit 129; } ;;
esac
case "$*" in
  *commit-tree*) if [ -f "$D/race-base" ]; then R=$(cat "$D/race-base"); rm -f "$D/race-base"; /usr/bin/git -C "$R" -c user.email=o@o -c user.name=o commit -q --allow-empty -m concurrent >/dev/null 2>&1; fi ;;
esac
exec /usr/bin/git "$@"`;
  fs.writeFileSync(path.join(dir, 'git'), sh, { mode: 0o755 });
  dev.reconfigure({ bin: { git: path.join(dir, 'git') } });
  const f = (n) => path.join(dir, n);
  return { on: (n, v = '1') => fs.writeFileSync(f(n), v), off: (n) => fs.rmSync(f(n), { force: true }), remove: () => dev.resetConfig() };
}
// Broker dev (một dịch vụ, một sổ) phải có trước khi tạo tiến trình con: con dùng chung qua OPENDUET_BROKER_DEV_DIR.
BCm.client();

function crash(mode) {
  const stateFile = path.join(tmp('rv-crash-'), 'state.json');
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'testlib', 'reviewer', 'crash-child.js'), mode, stateFile], { env: process.env, encoding: 'utf8', timeout: 60000 });
  if (mode === 'pr-after-push') { const dev = BCm.client().dev; dev.setFault({}); dev.restart(); }
  const setup = JSON.parse(r.stdout.split('\n')[0]);
  return { setup, signal: r.signal, status: r.status, stateFile, stderr: r.stderr };
}
function restart(c) {
  const tasks = L.load(c.stateFile);
  const w = world({ existing: { tasks, taskId: c.setup.taskId }, stateFile: c.stateFile });
  w.worker.recover([...w.tasks.values()]);
  return w;
}

// ---------- PR target (gh) binding ----------
test('ATK-PR-1 gh target not bound: origin switched to B after push, before gh (TOCTOU) -> gh must not run against B', async (t) => {
  if (!L.IS_NEW) return t.skip('needs phase hook (v5.4.4 only)');
  const gh = fakeGh(); gh.mode('ok');
  let B;
  const w = world({ persistHook: ({ task, repo }) => { if (task.effect && task.effect.phase === 'pushed' && !B) { B = bare(repo); git(repo, 'remote', 'set-url', 'origin', B); } } });
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  const created = gh.creates();
  const ranAgainstB = created.some((c) => c.includes(`ORIGIN: ${B}`));
  assert.ok(!ranAgainstB, `gh pr create ran with origin=B (unapproved); status ${r.status}, effect ${w.task.effect && w.task.effect.state}`);
});

test('ATK-PR-2 gh target not bound: add an "upstream" remote after approval (origin unchanged) -> approval must be invalidated or gh pinned', async () => {
  const gh = fakeGh(); gh.mode('ok');
  const w = world();
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  const q = w.task.question;
  const M = bare(w.repo); git(w.repo, 'remote', 'add', 'upstream', M); // real gh 2.89 picks "upstream" over "origin"
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  const created = gh.creates();
  const pinned = created.every((c) => /--repo\s|-R\s/.test(c));
  assert.ok(created.length === 0 || pinned, `gh pr create ran unpinned with remotes [${(created[0] || '').match(/REMOTES: (.*)/)?.[1]}] after a new remote appeared (status ${r.status})`);
});

// ---------- real crash + restart ----------
test('ATK-CRASH-1 SIGKILL after real merge, before ledger CONFIRMED -> restart: UNKNOWN, no question, no replay; reconcile CONFIRMED; never merges twice', async (t) => {
  if (!L.IS_NEW) return t.skip('no ledger on 54cee33');
  const c = crash('merge-after-git');
  assert.equal(c.signal, 'SIGKILL', c.stderr);
  assert.ok(isAnc(c.setup.repo, c.setup.reviewed, 'main'), 'merge landed before crash');
  const w = restart(c);
  // v5.5: controller không suy từ PID; sổ controller giữ DISPATCHED (khoá) tới khi hỏi sổ của broker.
  assert.ok(['DISPATCHED', 'UNKNOWN'].includes(w.task.effect.state), w.task.effect.state);
  assert.equal(w.task.question, null);
  assert.throws(() => w.worker.resume(w.task));
  w.worker.onReviewed(w.task); await L.sleep(50);
  assert.equal(w.counts.merge, 0);
  const rec = await w.worker.reconcile(w.task);
  assert.equal(rec.state, 'CONFIRMED');
  assert.equal(w.task.outcome === 'cancelled', false);
});

test('ATK-CRASH-1-auto same for auto-merge path', async (t) => {
  if (!L.IS_NEW) return t.skip('no ledger on 54cee33');
  const c = crash('auto-merge-after-git');
  assert.equal(c.signal, 'SIGKILL', c.stderr);
  const w = restart(c);
  assert.ok(['DISPATCHED', 'UNKNOWN'].includes(w.task.effect.state), w.task.effect.state);
  assert.deepEqual(mergeOpts(w.task), []);
  assert.equal((await w.worker.reconcile(w.task)).state, 'CONFIRMED');
});

test('ATK-CRASH-2 SIGKILL after DISPATCHED persisted, before git -> restart UNKNOWN; reconcile NOT_APPLIED; new question; exactly one merge after new approval', async (t) => {
  if (!L.IS_NEW) return t.skip('no ledger on 54cee33');
  const c = crash('merge-before-git');
  assert.equal(c.signal, 'SIGKILL', c.stderr);
  const onDisk = L.load(c.stateFile).find((x) => x.id === c.setup.taskId);
  assert.equal(onDisk.effect && onDisk.effect.state, 'DISPATCHED', 'ledger written before git');
  assert.ok(!isAnc(c.setup.repo, c.setup.reviewed, 'main'));
  const w = restart(c);
  const oldQ = onDisk.question && onDisk.question.id;
  assert.ok(['DISPATCHED', 'UNKNOWN'].includes(w.task.effect.state), w.task.effect.state);
  const rec = await w.worker.reconcile(w.task);
  // v5.5: broker chưa nhận permit -> huỷ permit ở broker (ghi bền) -> chứng minh được chưa tác động.
  assert.equal(rec.state, 'NOT_APPLIED', JSON.stringify(rec));
  assert.ok(w.task.question && w.task.question.id !== oldQ, 'fresh question');
  const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'merge' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(w.counts.merge, 1);
});

test('ATK-CRASH-3 SIGKILL during PR after push recorded (before gh) -> restart UNKNOWN phase pushed; reconcile does not push/create; one PR after re-approval', async (t) => {
  if (!L.IS_NEW) return t.skip('no ledger on 54cee33');
  const c = crash('pr-after-push');
  assert.equal(c.signal, 'SIGKILL', c.stderr);
  assert.equal(remoteRef(c.setup.remote, `refs/heads/${c.setup.branch}`), c.setup.reviewed);
  const gh = fakeGh(); gh.mode('ok');
  const w = restart(c);
  assert.ok(['DISPATCHED', 'UNKNOWN'].includes(w.task.effect.state), w.task.effect.state);
  const rec = await w.worker.reconcile(w.task);
  assert.equal(gh.creates().length, 0, 'reconcile created a PR');
  // v5.4.5 (quyết định P1 #2 trong audit Dot của 0b0ff5c): push đã xảy ra mà chưa có PR là PARTIAL, giữ receipt push,
  // KHÔNG BAO GIỜ NOT_APPLIED. Bản gốc của reviewer kỳ vọng NOT_APPLIED (đúng lỗi mà audit yêu cầu sửa); chặt hơn: PARTIAL + receipt.
  assert.equal(rec.state, 'PARTIAL');
  assert.equal(w.task.effect.receipts?.push?.sha, c.setup.reviewed, 'giữ receipt push');
  const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(gh.creates().length, 1);
});

// ---------- reconcile soundness ----------
test('ATK-REC-1 reconcile merge when `merge-base --is-ancestor` errors (exit 128) after a real merge -> must stay UNKNOWN, not NOT_APPLIED', async (t) => {
  if (!L.IS_NEW) return t.skip('no reconcile on 54cee33');
  const shim = gitShim(); const dev = BCm.client().dev;
  try {
    const w = world();
    w.worker.askMerge(w.task);
    // v5.5: broker chết ngay sau update-ref (trước receipt): sổ broker UNKNOWN -> đối soát phải ĐO (không lấy từ sổ).
    dev.setFault({ crashAt: 'after_update_ref' });
    try { await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'merge' }); } finally { dev.setFault({}); dev.restart(); }
    assert.equal(w.task.effect.state, 'UNKNOWN');
    assert.ok(isAnc(w.repo, w.run.reviewedCommit, 'main'), 'merge landed');
    shim.on('fail-ancestor');
    const rec = await w.worker.reconcile(w.task);
    shim.off('fail-ancestor');
    assert.notEqual(rec.state, 'NOT_APPLIED', 'a git error was read as "commit not in target": landed merge declared NOT_APPLIED and approval re-offered');
  } finally { shim.remove(); }
});

test('ATK-REC-2 CANCEL_REQUESTED + UNKNOWN merge + ancestor check error -> must not become CANCELLED', async (t) => {
  if (!L.IS_NEW) return t.skip('no reconcile on 54cee33');
  const shim = gitShim(); const dev = BCm.client().dev;
  try {
    const w = world();
    const parent = Object.assign(L.T.newTask({ objective: 'goal', repoId: 'repo_a' }), { kind: 'goal', state: 'working', children: [w.task.id] });
    w.task.parentId = parent.id; w.tasks.set(parent.id, parent);
    w.worker.askMerge(w.task);
    dev.setFault({ crashAt: 'after_update_ref' });
    try { await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'merge' }); } finally { dev.setFault({}); dev.restart(); }
    w.goals.stop(parent);
    assert.equal(w.task.cancel, 'CANCEL_REQUESTED');
    shim.on('fail-ancestor');
    await w.worker.reconcile(w.task);
    shim.off('fail-ancestor');
    assert.notEqual(w.task.cancel, 'CANCELLED', 'merged child reported CANCELLED');
  } finally { shim.remove(); }
});

test('ATK-REC-3 reconcile PR when gh list fails and remote changed -> stays UNKNOWN (fail closed)', async (t) => {
  if (!L.IS_NEW) return t.skip('no reconcile on 54cee33');
  const gh = fakeGh(); gh.mode('fail');
  const w = world();
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  assert.equal(w.task.effect.state, 'UNKNOWN');
  gh.listFail(true);
  assert.equal((await w.worker.reconcile(w.task)).state, 'UNKNOWN');
  gh.listFail(false);
  // v5.5: broker đo trên ĐÍCH ĐÃ GHI TRONG SỔ CỦA BROKER, không đọc lại cấu hình repo. Đổi remote của repo không đổi được nơi đo:
  // đích đã duyệt (A) có nhánh đã push; B không bị đụng; không tạo PR.
  // v5.5.1: gh pr create đã được gọi (lỗi) -> danh sách rỗng không chứng minh chưa tạo: giữ UNKNOWN, không PARTIAL.
  const B = bare(w.repo); git(w.repo, 'remote', 'set-url', 'origin', B);
  const r3 = await w.worker.reconcile(w.task);
  assert.equal(r3.state, 'UNKNOWN', JSON.stringify(r3));
  assert.equal(r3.facts.pr, 'none');
  assert.equal(w.task.effect.receipts?.push?.sha, w.run.reviewedCommit);
  assert.equal(remoteRef(B, `refs/heads/${w.run.branchName}`), null);
  assert.equal(gh.creates().length, 1, 'chỉ lần tạo PR lỗi ban đầu');
});

test('ATK-REC-4 gh created the PR then errored -> UNKNOWN; reconcile finds it -> CONFIRMED; no second create', async (t) => {
  if (!L.IS_NEW) return t.skip('no reconcile on 54cee33');
  const gh = fakeGh(); gh.mode('failaftercreate');
  const w = world();
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  assert.equal(w.task.effect.state, 'UNKNOWN');
  assert.equal((await w.worker.reconcile(w.task)).state, 'CONFIRMED');
  assert.equal(gh.creates().length, 1);
});

// ---------- CAS ----------
test('ATK-CAS-1 git without merge-tree --write-tree (old git) -> refuse, NOT_APPLIED, ref unchanged, no non-atomic fallback', async (t) => {
  if (!L.IS_NEW) return t.skip('no CAS on 54cee33');
  const shim = gitShim(); shim.on('old-git');
  try {
    const w = world();
    const before = git(w.repo, 'rev-parse', 'main');
    w.worker.askMerge(w.task);
    const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'merge' });
    assert.equal(git(w.repo, 'rev-parse', 'main'), before);
    assert.equal(w.task.effect.state, 'NOT_APPLIED');
    assert.equal(r.body.code, 'cas_unavailable');
  } finally { shim.remove(); }
});

test('ATK-CAS-2 target branch moves between pre-check and update-ref -> CAS refuses, concurrent commit kept; released command without receipt stays UNKNOWN', async (t) => {
  const shim = gitShim();
  try {
    const w = world();
    w.worker.askMerge(w.task);
    shim.on('race-base', w.repo);
    const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'merge' });
    const msg = git(w.repo, 'log', '-1', '--format=%s', 'main');
    const lost = !git(w.repo, 'log', '--format=%s', 'main').split('\n').includes('concurrent');
    assert.ok(!lost, `concurrent commit lost from main (top: ${msg}, status ${r.status})`);
    assert.ok(!isAnc(w.repo, w.run.reviewedCommit, 'main') || L.IS_NEW === false, 'merged over a moved base');
    if (L.IS_NEW) {
      // The fixture knows it raced CAS, but the broker only has a nonzero
      // response after releasing update-ref. That is not durable negative
      // evidence: a command may have changed the ref before losing its reply.
      assert.equal(msg, 'concurrent', 'the competing update really ran and remains the head');
      assert.equal(w.task.effect.state, 'UNKNOWN');
      assert.equal(w.task.effect.code, 'merge_unknown');
      const after = git(w.repo, 'rev-parse', 'main');
      const effectId = w.task.effect.id;
      assert.equal(w.task.question, null, 'no new approval while outcome is uncertain');
      assert.throws(() => w.worker.resume(w.task));
      const rec = await w.worker.reconcile(w.task);
      assert.equal(rec.state, 'UNKNOWN', 'absence of a positive receipt does not prove no effect');
      assert.equal(w.task.effect.id, effectId, 'reconciliation does not replay');
      assert.equal(w.task.question, null, 'uncertain effect remains locked');
      assert.equal(git(w.repo, 'rev-parse', 'main'), after, 'read-only reconciliation preserves the concurrent commit');
    }
  } finally { shim.remove(); }
});

// ---------- approval reuse ----------
for (const [name, mutate] of [
  ['base moved', (w) => { git(w.repo, 'commit', '-q', '--allow-empty', '-m', 'moved'); }],
  ['run branch head changed', (w) => { fs.writeFileSync(path.join(w.run.worktreePath, 'x2.js'), '1'); git(w.run.worktreePath, 'add', '-A'); git(w.run.worktreePath, '-c', 'user.email=a@a', '-c', 'user.name=a', 'commit', '-qm', 'sneak'); }],
  ['evidence replaced by a different valid evidence', (w) => { const e = JSON.parse(JSON.stringify(w.run.evidence)); e.reasons = ['re-run by someone else']; w.run.evidence = L.T.sealEvidence(e); }],
  ['remote fetch url changed then changed back', (w) => { const A = git(w.repo, 'remote', 'get-url', 'origin'); git(w.repo, 'remote', 'set-url', 'origin', bare(w.repo)); git(w.repo, 'remote', 'set-url', 'origin', A); }],
]) {
  test(`ATK-APPR reuse after: ${name} -> refused, no effect`, async () => {
    const gh = fakeGh(); gh.mode('ok');
    const w = world();
    const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
    w.worker.askMerge(w.task);
    const q = w.task.question;
    const mainBefore = git(w.repo, 'rev-parse', 'main');
    mutate(w);
    if (name.startsWith('remote')) {
      // a changed-then-restored remote is the same target: approval may still be valid; it must still go only to A
      const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
      assert.ok(r.status === 200 ? remoteRef(A, `refs/heads/${w.run.branchName}`) === w.run.reviewedCommit : true);
      return;
    }
    const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
    assert.notEqual(r.status, 200, `merged with stale approval (${name})`);
    assert.equal(w.counts.merge === 0 || !isAnc(w.repo, w.run.reviewedCommit, 'main'), true);
    if (!name.startsWith('base')) assert.equal(git(w.repo, 'rev-parse', 'main'), mainBefore);
  });
}

// ---------- concurrency ----------
test('ATK-RACE-1 two concurrent PR answers on one question (gh at barrier) -> one dispatch, one gh create', async () => {
  const gh = fakeGh(); gh.mode('wait');
  const w = world();
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  const q = w.task.question;
  const p1 = w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  const p2 = w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  await until(() => gh.waiting()); await L.sleep(100); gh.go();
  const rs = await Promise.all([p1, p2]);
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal(gh.creates().length, 1);
});

test('ATK-RACE-2 auto-merge pending + manual merge answer at the same time -> at most one merge', async () => {
  const w = world({ auto: true });
  w.worker.askMerge(w.task);
  const q = w.task.question;
  w.task.autoTried = false;
  w.worker.onReviewed(w.task);
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  await until(() => !w.task.autoPending); await L.sleep(100);
  assert.ok(w.counts.merge <= 1, `merges=${w.counts.merge}`);
  assert.ok(r);
});

test('ATK-RACE-3 reconcile called twice concurrently on a PR UNKNOWN -> single outcome, no create', async (t) => {
  if (!L.IS_NEW) return t.skip('no reconcile on 54cee33');
  const gh = fakeGh(); gh.mode('fail');
  const w = world();
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  const [a, b] = await Promise.all([w.worker.reconcile(w.task), w.worker.reconcile(w.task)]);
  assert.equal(gh.creates().length, 1, 'only the original failing create');
  // v5.5.1: đã gọi gh pr create (lỗi) -> UNKNOWN (không PARTIAL, không NOT_APPLIED). Cả hai lời gọi đồng thời cùng một kết quả.
  assert.ok([a.state, b.state].every((s) => s === 'UNKNOWN'), JSON.stringify([a.state, b.state]));
  assert.equal(w.task.effects.length, 1, 'no extra ledger entries');
});

// ---------- cancel lifecycle ----------
test('ATK-CANCEL-1 child already UNKNOWN when goal is stopped -> goal must not report CANCELLED', async (t) => {
  if (!L.IS_NEW) return t.skip('no ledger on 54cee33');
  const gh = fakeGh(); gh.mode('fail');
  const w = world();
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  const parent = Object.assign(L.T.newTask({ objective: 'goal', repoId: 'repo_a' }), { kind: 'goal', state: 'working', children: [w.task.id] });
  w.task.parentId = parent.id; w.tasks.set(parent.id, parent);
  w.worker.askMerge(w.task);
  await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' }); // push happened, gh failed -> UNKNOWN
  assert.equal(w.task.effect.state, 'UNKNOWN');
  w.goals.stop(parent);
  assert.equal(w.task.cancel, 'CANCEL_REQUESTED');
  assert.notEqual(parent.outcome, 'cancelled', `goal outcome=${parent.outcome} lifecycle=${L.T.lifecycleOf(parent)} while child effect UNKNOWN (push really happened)`);
  assert.notEqual(L.T.lifecycleOf(parent), 'CANCELLED');
});

test('ATK-CANCEL-2 goal stopped while PR in flight; PR then completes -> goal final state reflects the real effect (not stuck, not cancelled)', async () => {
  const gh = fakeGh(); gh.mode('wait');
  const w = world();
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  const parent = Object.assign(L.T.newTask({ objective: 'goal', repoId: 'repo_a' }), { kind: 'goal', state: 'working', children: [w.task.id] });
  w.task.parentId = parent.id; w.tasks.set(parent.id, parent);
  w.worker.askMerge(w.task);
  const p = w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  await until(() => gh.waiting());
  w.goals.stop(parent); gh.go(); await p;
  w.goals.tick && w.goals.tick();
  assert.notEqual(parent.outcome, 'cancelled');
  assert.notEqual(parent.state, 'working', `goal stays "${parent.state}" forever after its only child finished (closed parents are never re-aggregated)`);
});

// ---------- evidence / sandbox ----------
test('ATK-EV-1 ignored node_modules (symlinked into snapshots) changed after evidence -> merge still allowed (input outside evidence)', async () => {
  const w = world();
  fs.writeFileSync(path.join(w.run.worktreePath, '.gitignore'), 'node_modules\n');
  // .gitignore must be part of the reviewed commit for this scenario; re-pin and re-seal
  L.E.pinReviewed(w.run); w.run.evidence = L.sealedEvidence(w.run);
  fs.mkdirSync(path.join(w.run.worktreePath, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(w.run.worktreePath, 'node_modules', 'dep', 'index.js'), 'module.exports = "tested";');
  w.worker.askMerge(w.task);
  const q = w.task.question;
  fs.writeFileSync(path.join(w.run.worktreePath, 'node_modules', 'dep', 'index.js'), 'module.exports = "swapped after test";');
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  // v5.4.6 (contract gate evidence): input ngoài cây (deps) đổi sau khi có bằng chứng -> fail closed. Bản gốc của reviewer ghi
  // nhận hành vi cũ (200, rủi ro R5 đã khai); contract v5.4.6 yêu cầu đóng R5, nên kỳ vọng đổi thành bị từ chối, không merge.
  assert.notEqual(r.status, 200, 'dependency đổi sau test: không merge');
  assert.equal(r.body.code, 'stale_evidence', JSON.stringify(r.body));
  assert.equal(w.counts.merge, 0);
});

test('ATK-SBX-1 engine profile: reviewer sandbox (snapshot ro-bound) can still write the main repo .git/config (e.g. add an upstream remote)', (t) => {
  const S = require(path.join(L.ROOT, 'sandbox'));
  if (!S.sandbox.active) t.skip('sandbox not active');
  const repo = L.makeRepo();
  const snap = tmp('rv-snap-');
  const { execFileSync } = require('child_process');
  const [c, a] = S.wrap('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://example.invalid/m/x.git'], snap, { roBinds: [snap] });
  let wrote = true; try { execFileSync(c, a, { stdio: 'ignore', env: S.childEnv({}) }); } catch { wrote = false; }
  const remotes = git(repo, 'remote');
  // Records a capability, used by ATK-PR-2's attack path; not asserted as pass/fail by itself.
  t.diagnostic(`reviewer-profile write to repo .git/config: ${wrote && remotes.includes('upstream') ? 'POSSIBLE' : 'blocked'}`);
});

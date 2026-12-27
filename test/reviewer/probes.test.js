'use strict';
// Dot's 5 probes, rewritten by the reviewer. Must FAIL on 54cee33 and PASS on 0b0ff5c.
const { test } = require('node:test');
const assert = require('node:assert');
const L = require('../../testlib/reviewer/lib');
const { git, fakeGh, bare, remoteRef, world, mergeOpts, until, isAnc } = L;

test('PROBE-1 PR wrong remote: approve PR with origin A, set origin to B (same base SHA) -> nothing pushed to B, no gh', async () => {
  const gh = fakeGh(); gh.mode('ok');
  const w = world();
  const A = bare(w.repo); const B = bare(w.repo);
  git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  const q = w.task.question;
  assert.ok(q && q.options.some((o) => o.id === 'pr'));
  git(w.repo, 'remote', 'set-url', 'origin', B);
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  assert.equal(remoteRef(B, `refs/heads/${w.run.branchName}`), null, `pushed to B (status ${r.status} ${r.body && r.body.code})`);
  assert.equal(gh.creates().length, 0, 'gh pr create called');
  assert.notEqual(r.status, 200);
});

test('PROBE-1b PR wrong remote via pushurl only (fetch URL unchanged)', async () => {
  const gh = fakeGh(); gh.mode('ok');
  const w = world();
  const A = bare(w.repo); const B = bare(w.repo);
  git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  const q = w.task.question;
  git(w.repo, 'remote', 'set-url', '--push', 'origin', B);
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  assert.equal(remoteRef(B, `refs/heads/${w.run.branchName}`), null, `pushed to B (status ${r.status})`);
  assert.notEqual(r.status, 200);
});

test('PROBE-2a UNKNOWN replay (auto-merge): real merge lands, confirmation lost -> no new Merge/PR question, no second effect', async () => {
  const gh = fakeGh(); gh.mode('ok');
  const w = world({ auto: true, engineWrap: (e) => ({ ...e, mergeRun: (r, b) => { e.mergeRun(r, b); throw Object.assign(new Error('lost confirmation'), { code: 'merge_unknown' }); } }) });
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.onReviewed(w.task);
  await until(() => w.counts.merge === 1 && !w.task.autoPending);
  await L.sleep(100);
  assert.equal(w.counts.merge, 1);
  assert.ok(isAnc(w.repo, w.run.reviewedCommit, 'main'), 'real merge landed');
  assert.ok(!w.task.question || w.task.question.kind !== 'merge', `asks a new merge-kind question (${w.task.question && w.task.question.options.map((o) => o.id)})`);
  assert.equal(w.task.outcome, 'unknown');
  // every replay route
  w.worker.onReviewed(w.task); await L.sleep(50);
  assert.throws(() => w.worker.resume(w.task));
  assert.equal(w.counts.merge, 1);
  assert.deepEqual(mergeOpts(w.task), []);
});

test('PROBE-2a-nomerge UNKNOWN replay (auto-merge, ref untouched): merge_unknown -> no new Merge/PR question', async () => {
  const w = world({ auto: true, engineWrap: (e) => ({ ...e, mergeRun: () => { w.counts.merge++; throw Object.assign(new Error('lost confirmation'), { code: 'merge_unknown' }); } }) });
  w.worker.onReviewed(w.task);
  await until(() => w.counts.merge === 1 && !w.task.autoPending);
  await L.sleep(100);
  assert.deepEqual(mergeOpts(w.task), [], `new question offers ${mergeOpts(w.task)}`);
  assert.ok(!w.task.question || w.task.question.kind !== 'merge');
  w.worker.onReviewed(w.task); await L.sleep(50);
  assert.equal(w.counts.merge, 1, 'second merge attempt');
});

test('PROBE-2b UNKNOWN replay (manual): merge_unknown then Resume -> refused, outcome stays unknown, old question cannot be reused', async () => {
  const w = world({ engineWrap: (e) => ({ ...e, mergeRun: (r, b) => { e.mergeRun(r, b); throw Object.assign(new Error('lost confirmation'), { code: 'merge_unknown' }); } }) });
  w.worker.askMerge(w.task);
  const q = w.task.question;
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  assert.equal(r.status, 409);
  let threw = false;
  try { w.worker.resume(w.task, 'retry'); } catch { threw = true; }
  assert.ok(threw, 'Resume accepted after UNKNOWN');
  assert.equal(w.task.outcome, 'unknown', 'outcome cleared');
  const r2 = await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  assert.notEqual(r2.status, 200);
  assert.equal(w.counts.merge, 1);
});

test('PROBE-3 partial effect: real push OK, gh fails -> not retryable effect_failed; push recorded; no new PR question', async () => {
  const gh = fakeGh(); gh.mode('fail');
  const w = world();
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  const q = w.task.question;
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  assert.equal(remoteRef(A, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit, 'push really happened');
  assert.notEqual(r.body.code, 'effect_failed', 'reported as retryable failure');
  assert.deepEqual(mergeOpts(w.task), [], 'asks Merge/PR again');
  assert.ok(r.body.unknown === true, 'not UNKNOWN');
});

test('PROBE-4 stop goal while PR dispatching (barrier) -> child not CANCELLED, parent not CANCELLED, final state follows real effect', async () => {
  const gh = fakeGh(); gh.mode('wait');
  const w = world();
  const A = bare(w.repo); git(w.repo, 'remote', 'add', 'origin', A);
  const parent = Object.assign(L.T.newTask({ objective: 'goal', repoId: 'repo_a' }), { kind: 'goal', state: 'working', children: [w.task.id] });
  w.task.parentId = parent.id; w.tasks.set(parent.id, parent);
  w.worker.askMerge(w.task);
  const q = w.task.question;
  const pending = w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  assert.ok(await until(() => gh.waiting()), 'gh at barrier');
  let early;
  try { w.goals.stop(parent); early = { child: w.task.outcome, parent: parent.outcome, life: L.T.lifecycleOf ? L.T.lifecycleOf(w.task) : null }; } finally { gh.go(); }
  const r = await pending;
  assert.notEqual(early.child, 'cancelled', 'child reported cancelled while effect in flight');
  assert.notEqual(early.parent, 'cancelled', 'goal reported cancelled while effect in flight');
  assert.equal(r.status, 200);
  assert.notEqual(w.task.outcome, 'cancelled', 'effect happened but child says cancelled');
});

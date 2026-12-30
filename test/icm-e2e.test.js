'use strict';
// OD-ICM/1 black-box tests through the real server entrypoint (HTTP API, idempotency, auth, stop_all, restart).
// Fake CLI agent/gh from testlib/e2e; no provider, network or live model. Limits are TEST VALUES.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const icm = require('../core/icm');
const { boot, makeRepo, OPT, git } = require('../testlib/e2e');
const { createFixture, seedBasic } = require('../testlib/icm-fixture');

const { BASE: B } = require('../testlib/icm-fixture');
const C = { commit: 'c'.repeat(40), tree: 'd'.repeat(40) };
function fullChain(fx, task = 'task-calc') {
  const d = (h) => icm.digestOf(icm.unsigned(h));
  const plan = fx.handoff('agent:gpt', { step: 'plan', task, base: B });
  const cand = fx.handoff('agent:claude', { step: 'candidate', task, base: B, candidate: C, parent: d(plan) });
  const rev = fx.handoff('agent:gemini', { step: 'review', task, base: B, candidate: C, parent: d(cand), claim: 'pass' });
  const dec = fx.handoff('agent:gpt', { step: 'decision', task, base: B, candidate: C, parent: d(rev), claim: 'accept' });
  [plan, cand, rev, dec].forEach((h, i) => fx.putJson(`handoffs/${task}-${i}.json`, h, { id: `h-${task}-${i}`, kind: 'handoff', key: `handoff:${task}:${i}` }));
  return d(dec);
}

test('ICM disabled: no icm key, no ICM route, write catalog and brief unchanged', OPT, async (t) => {
  const s = await boot(); t.after(() => s.kill());
  const st = await s.state();
  assert.equal(Object.hasOwn(st, 'icm'), false);
  for (const [m, u] of [['GET', '/api/icm/status'], ['GET', '/api/icm/tasks'], ['POST', '/api/icm/import']]) {
    const r = await s.req(m, u, m === 'POST' ? {} : undefined);
    assert.equal(r.status, 404, u); assert.equal(r.json.error, 'Không có API này.');
  }
  assert.ok(!(await s.req('GET', '/api/routes')).json.writes.some((w) => w.includes('/api/icm')));
  assert.doesNotMatch((await s.req('GET', '/api/brief')).json.text, /ICM/);
  assert.equal(fs.existsSync(path.join(s.dir, 'data', 'icm')), false);
});

test('ICM partial or unbounded configuration refuses to start (fail closed, no defaults)', OPT, async () => {
  const s = await boot({ env: { OPENDUET_ICM_GIT_DIR: '/nonexistent/.git' }, expectExit: true });
  assert.notEqual(s.exitCode, 0); assert.match(s.log, /ICM: missing .*OPENDUET_ICM_MAX_FILES/);
  const s2 = await boot({ env: { OPENDUET_ICM_TENANT: 'x' }, expectExit: true });
  assert.notEqual(s2.exitCode, 0); assert.match(s2.log, /partial configuration/);
});

test('ICM enabled: import, lifecycle, context, signed owner decision, binding + brief, idempotency, paused, restart; never a task, grant or run', { timeout: 120000 }, async (t) => {
  const fx = createFixture(); t.after(() => fx.clean());
  seedBasic(fx); const decision = fullChain(fx); const pin = fx.commit();
  // operator learns the stable registered repo id first, then pins the mapping (restart = operator change)
  const first = await boot({ env: fx.env(pin) });
  const cwd = makeRepo(); git(cwd, 'remote', 'add', 'origin', 'git@github.com:example/app.git');
  const repo = await first.repo({ cwd });
  const same = await first.repo({ cwd: makeRepo(), name: 'App2' }); // another registered repo; never mapped
  await first.kill();
  const env = { ...fx.env(pin), OPENDUET_ICM_REPO_MAP: `${repo.id}=app` };
  const s = await boot({ dir: first.dir, env }); t.after(() => s.kill());
  let st = await s.state();
  assert.equal(st.icm.imported, false); assert.equal(st.icm.authority, 'NONE'); assert.equal(st.icm.production, 'HOLD');
  assert.equal((await s.req('POST', '/api/icm/import', {}, { 'idempotency-key': null })).json.code, 'idempotency_required');
  assert.equal((await s.req('POST', '/api/icm/import', { gitDir: '/etc' })).json.code, 'body_not_empty');
  assert.equal((await s.req('GET', '/api/icm/tasks')).json.code, 'not_imported');
  const imp = await s.req('POST', '/api/icm/import', {});
  assert.equal(imp.status, 200, imp.text); assert.equal(imp.json.governance, 'SEALED'); assert.equal(imp.json.newHandoffs, 4); assert.match(imp.json.context, /^[0-9a-f]{64}$/);
  assert.ok((await s.req('GET', '/api/routes')).json.writes.includes('POST /api/icm/tasks/:task/decision'));
  st = await s.state();
  const lc = st.icm.tasks.find((x) => x.task === 'task-calc');
  assert.equal(lc.state, 'DECISION_PROPOSED'); assert.equal(lc.decision, decision);
  assert.deepEqual(st.tasks, [], 'ICM never creates an OpenDuet task');
  // context: mapped registered id + sealed remote identity only
  const ctx = await s.req('GET', `/api/icm/context?repo=${repo.id}&task=task-calc&role=reviewer`);
  assert.equal(ctx.status, 200, ctx.text); assert.equal(ctx.json.authority, 'NONE'); assert.doesNotMatch(ctx.json.text, /merge directly/);
  assert.equal((await s.req('GET', `/api/icm/context?repo=${same.id}&task=task-calc&role=reviewer`)).json.code, 'repo_not_opted_in');
  assert.equal((await s.req('GET', `/api/icm/context?repo=${repo.id}&task=task-calc&role=root`)).status, 400);
  // owner decision: unsigned PIN request -> OWNER_SIGNATURE_REQUIRED; signed body -> OWNER_ACCEPTED; CAS, replay, lost ACK
  const key = { 'idempotency-key': 'k'.repeat(24) };
  const body = { handoff: decision, decision: 'accept', expectSeq: 0 };
  assert.equal((await s.req('POST', '/api/icm/tasks/task-calc/decision', { ...body, owner: 'owner:mallory' })).json.code, 'body_invalid');
  const d1 = await s.req('POST', '/api/icm/tasks/task-calc/decision', body, key);
  assert.equal(d1.status, 200, d1.text); assert.equal(d1.json.lifecycle.state, 'OWNER_SIGNATURE_REQUIRED'); assert.equal(d1.json.record.authn, 'OPENDUET_PIN_SESSION_UNSIGNED');
  assert.equal((await s.req('POST', '/api/icm/tasks/task-calc/decision', body, key)).headers['idempotent-replay'], 'true');
  const lost = await s.req('POST', '/api/icm/tasks/task-calc/decision', body);
  assert.equal(lost.status, 200); assert.equal(lost.json.idempotent, true);
  const stale = await s.req('POST', '/api/icm/tasks/task-calc/decision', { ...body, decision: 'reject' });
  assert.equal(stale.status, 409); assert.equal(stale.json.code, 'cas_conflict'); assert.equal(stale.json.hold, true);
  const toSign = (await s.req('GET', `/api/icm/tasks/task-calc/decision-body?handoff=${decision}&decision=accept&expectSeq=1`)).json.body;
  const forged = await s.req('POST', '/api/icm/tasks/task-calc/decision', { ...body, expectSeq: 1, ownerSig: fx.signDecision(toSign, 'agent:gpt') });
  assert.equal(forged.status, 400); assert.equal(forged.json.code, 'owner_signature_invalid');
  const d2 = await s.req('POST', '/api/icm/tasks/task-calc/decision', { ...body, expectSeq: 1, ownerSig: fx.signDecision(toSign) });
  assert.equal(d2.status, 200, d2.text); assert.equal(d2.json.lifecycle.state, 'OWNER_ACCEPTED'); assert.equal(d2.json.record.authn, 'OWNER_ED25519');
  // explicit binding + typed per-task/role brief (staging interface; engine prompt itself untouched)
  const odTask = { id: 'task_none' };
  assert.equal((await s.req('POST', '/api/icm/bindings', { task: odTask.id, icmTask: 'task-calc' })).status, 404);
  assert.equal((await s.req('GET', '/api/icm/brief?task=task_none&role=coder')).json.status, 'NONE');
  // roundtable + export
  const rt = await s.req('POST', '/api/icm/roundtable', {});
  assert.equal(rt.status, 200, rt.text); assert.equal(rt.json.kind, 'RECOMMENDATION'); assert.equal(rt.json.executable, false);
  assert.ok(rt.json.participants.every((p) => p.status === 'UNKNOWN'), 'no live agent is claimed');
  const ex = await s.req('POST', '/api/icm/export', {});
  assert.equal(ex.status, 200, ex.text); assert.equal(ex.json.pushed, false); assert.equal(ex.json.files.length, 2);
  assert.ok(fs.existsSync(path.join(s.dir, 'data', 'icm', 'export', ex.json.id, 'EXPORT.json')));
  assert.match((await s.req('GET', '/api/brief')).json.text, /ICM \(staging, authority NONE\): 0 đề xuất/);
  st = await s.state();
  assert.deepEqual(st.tasks, []); assert.deepEqual(st.memory.rules, []); assert.equal(fs.existsSync(path.join(s.home, 'agent.log')), false);
  assert.doesNotMatch(JSON.stringify(st), /PRIVATE KEY|roster\.json|\/icm\/\.git/);
  // stop all: ICM writes refused while stopped, reads still work, ICM cannot resume
  assert.equal((await s.req('POST', '/api/stop_all', {})).status, 200);
  for (const [u, b] of [['/api/icm/import', {}], ['/api/icm/tasks/task-calc/decision', { ...body, expectSeq: 2, decision: 'reject' }], ['/api/icm/roundtable', {}], ['/api/icm/export', {}], ['/api/icm/bindings', { task: 'task_x', icmTask: 'task-calc' }]]) {
    const r = await s.req('POST', u, b); assert.equal(r.status, 409, u); assert.equal(r.json.code, 'paused');
  }
  assert.equal((await s.req('GET', '/api/icm/status')).status, 200);
  assert.equal((await s.state()).paused, true);
  const journal = (await s.req('GET', '/api/journal')).json.events.filter((e) => e.type === 'icm').map((e) => e.action);
  assert.deepEqual(journal, ['import', 'decision_unsigned', 'decision_unsigned', 'decision_signed', 'roundtable', 'export']);
  await s.kill();
  const s2 = await boot({ dir: s.dir, env }); t.after(() => s2.kill());
  assert.equal((await s2.state()).icm.imported, false);
  await s2.req('POST', '/api/resume_all', {});
  const again = await s2.req('POST', '/api/icm/import', {});
  assert.equal(again.json.replay, true); assert.equal(again.json.newHandoffs, 0);
  assert.equal((await s2.state()).icm.tasks.find((x) => x.task === 'task-calc').state, 'OWNER_ACCEPTED');
});

test('ICM binding + per-task/role brief through the API: explicit opt-in, no repo-only inheritance, never starts a worker', { timeout: 90000 }, async (t) => {
  const fx = createFixture(); t.after(() => fx.clean());
  seedBasic(fx); const pin = fx.commit();
  const first = await boot({ env: fx.env(pin) });
  const cwd = makeRepo(); git(cwd, 'remote', 'add', 'origin', 'https://github.com/example/app.git');
  const repo = await first.repo({ cwd });
  const asked = await first.say('?ICMTASK-A giải thích calc');
  const other = await first.say('?ICMTASK-B giải thích test');
  await first.wait(asked.json.taskId, ['done', 'stopped']); await first.wait(other.json.taskId, ['done', 'stopped']);
  await first.kill();
  const s = await boot({ dir: first.dir, env: { ...fx.env(pin), OPENDUET_ICM_REPO_MAP: `${repo.id}=app` } }); t.after(() => s.kill());
  await s.req('POST', '/api/icm/import', {});
  const before = (await s.state()).tasks.map((x) => [x.id, x.state]);
  const b = await s.req('POST', '/api/icm/bindings', { task: asked.json.taskId, icmTask: 'task-calc' });
  assert.equal(b.status, 200, b.text); assert.equal(b.json.authority, 'NONE');
  assert.equal((await s.req('POST', '/api/icm/bindings', { task: asked.json.taskId, icmTask: 'task-nope' })).json.code, 'wrong_task');
  const coder = (await s.req('GET', `/api/icm/brief?task=${asked.json.taskId}&role=coder`)).json;
  assert.equal(coder.status, 'BOUND'); assert.equal(coder.role, 'writer'); assert.match(coder.text, /authority NONE/);
  assert.equal((await s.req('GET', `/api/icm/brief?task=${asked.json.taskId}&role=admin`)).json.status, 'NONE');
  assert.equal((await s.req('GET', `/api/icm/brief?task=${other.json.taskId}&role=coder`)).json.reason, 'not_bound');
  assert.equal((await s.req('GET', '/api/icm/brief?role=coder')).json.reason, 'no_task');
  assert.deepEqual((await s.state()).tasks.map((x) => [x.id, x.state]), before, 'binding/brief never start or change a task');
});

test('ICM import HOLD through API: tampered pin returns HOLD, no partial state, server keeps running', OPT, async (t) => {
  const fx = createFixture(); t.after(() => fx.clean());
  seedBasic(fx); const pin = fx.commit();
  const s = await boot({ env: fx.env({ ...pin, manifestSha: '0'.repeat(64) }) }); t.after(() => s.kill());
  const r = await s.req('POST', '/api/icm/import', {});
  assert.equal(r.status, 409); assert.equal(r.json.code, 'manifest_digest_mismatch'); assert.equal(r.json.hold, true);
  const st = await s.state();
  assert.equal(st.icm.imported, false); assert.equal(st.icm.error, 'manifest_digest_mismatch'); assert.equal(st.icm.tasks, null);
  assert.equal((await s.req('GET', '/api/status')).status, 200);
});

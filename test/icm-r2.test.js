'use strict';
// OD-ICM/1 round 2: Dot's repros F1..F5 (red on 4e01957) + staging gaps. Model-free; real git, fresh Ed25519 keys.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const icm = require('../core/icm');
const { IcmService, configFromEnv, loadPinned, PROFILES } = require('../core/icm-service');
const { createFixture, seedBasic, BASE, remoteOf } = require('../testlib/icm-fixture');

const C = { commit: 'c'.repeat(40), tree: 'd'.repeat(40) };
const APP = { repo: { id: 'repo_app', name: 'app' }, remote: remoteOf('app') };
const d = (h) => icm.digestOf(icm.unsigned(h));
function fixture(t, o) { const fx = createFixture(o); t.after(() => fx.clean()); return fx; }
function svc(fx, data = path.join(fx.root, `d-${Math.random().toString(16).slice(2)}`), extra) { const s = new IcmService(fx.cfg(fx.commit(String(Math.random())), extra), data); s.cfg.repoMap.set('repo_app', 'app'); return s; }
const code = (fn, c) => assert.throws(fn, (e) => { assert.equal(e.code, c, `${e.code}: ${e.message}`); return true; });
function chain(fx, { p = 'agent:gpt', w = 'agent:claude', r = 'agent:gemini', dc = 'agent:gpt', review = 'pass', decide = 'accept', tag = '' } = {}) {
  const plan = fx.handoff(p, { step: 'plan', task: 'task-calc' });
  const cand = fx.handoff(w, { step: 'candidate', task: 'task-calc', candidate: C, parent: d(plan) });
  const rev = fx.handoff(r, { step: 'review', task: 'task-calc', candidate: C, parent: d(cand), claim: review });
  const dec = fx.handoff(dc, { step: 'decision', task: 'task-calc', candidate: C, parent: d(rev), claim: decide });
  [plan, cand, rev, dec].forEach((h, i) => fx.putJson(`handoffs/h${i}${tag}.json`, h, { id: `h-${i}${tag}`, kind: 'handoff', key: `handoff:${i}${tag}` }));
  return { plan, cand, rev, dec };
}
const signedAccept = (fx, s, digest, expectSeq = 0) => s.decide({ task: 'task-calc', handoff: digest, decision: 'accept', expectSeq, ownerSig: fx.signDecision(s.decisionBodyFor({ task: 'task-calc', handoff: digest, decision: 'accept', expectSeq })) });

test('F1 same generation resealed with different governed content -> import HOLD generation_rebound; no rollback', (t) => {
  const fx = fixture(t); seedBasic(fx); const c = chain(fx); const data = path.join(fx.root, 'data');
  const s1 = svc(fx, data); s1.importSnapshot();
  assert.equal(signedAccept(fx, s1, d(c.dec)).lifecycle.state, 'OWNER_ACCEPTED');
  fx.put('tasks/task-calc.md', '# Different task: unrelated acceptance\n', { id: 'task-calc', kind: 'task', key: 'task:task-calc', repo: 'app' }); fx.seal(['goal-1', 'rule-1', 'task-calc']);
  const s2 = svc(fx, data);
  code(() => s2.importSnapshot(), 'generation_rebound');
  assert.equal(s2.status().imported, false); assert.equal(s2.status().error, 'generation_rebound');
  code(() => s2.context({ ...APP, task: 'task-calc', role: 'writer' }), 'not_imported');
  // owner issues generation 2 for the change: old chain and owner record go stale, nothing carries over
  fx.manifest.generation = 2; fx.seal(['goal-1', 'rule-1', 'task-calc']);
  const s3 = svc(fx, data); s3.importSnapshot();
  const lc = s3.tasks()[0];
  assert.equal(lc.state, 'HOLD'); assert.equal(lc.ownerRecord.stale, true); assert.equal(lc.title, 'Different task: unrelated acceptance');
  code(() => signedAccept(fx, s3, d(c.dec), 1), 'task_hold');
  // going back to generation 1 later is a rollback: HOLD
  fx.manifest.generation = 1; fx.seal(['goal-1', 'rule-1', 'task-calc']);
  code(() => svc(fx, data).importSnapshot(), 'generation_rollback');
});

test('F1 handoffs and owner records bind the exact governed context; append-only additions in the same generation keep it', (t) => {
  const fx = fixture(t); seedBasic(fx); const c = chain(fx); const data = path.join(fx.root, 'data');
  const s1 = svc(fx, data); s1.importSnapshot(); signedAccept(fx, s1, d(c.dec));
  const ctx1 = s1.status().context;
  // agents append a roundtable report and an unrelated proposal (not sealed): same generation, same context
  fx.putJson('reports/gpt.json', fx.report('agent:gpt', icm.sha256Hex('x'), []), { id: 'r-gpt', kind: 'report', key: 'report:gpt' });
  fx.put('rules/rule-new.md', '# agent idea\n', { id: 'rule-new', kind: 'rule', key: 'rule:new' });
  const s2 = svc(fx, data); s2.importSnapshot();
  assert.equal(s2.status().context, ctx1); assert.equal(s2.tasks()[0].state, 'OWNER_ACCEPTED');
  // a handoff carrying any other context digest is stale even in the same generation
  const fx2 = fixture(t); seedBasic(fx2);
  fx2.putJson('handoffs/p.json', fx2.handoff('agent:gpt', { step: 'plan', task: 'task-calc', context: 'e'.repeat(64) }), { id: 'h-p', kind: 'handoff', key: 'handoff:p' });
  const s3 = svc(fx2); s3.importSnapshot();
  assert.equal(s3.tasks()[0].held[0].hold, 'stale_context');
});

test('F2 task roles bound the chain: observer-only task holds planner/writer/reviewer/decider handoffs and projection', (t) => {
  const fx = fixture(t); seedBasic(fx);
  fx.put('tasks/task-calc.md', '# Fix add()\n', { id: 'task-calc', kind: 'task', key: 'task:task-calc', repo: 'app', roles: ['observer'] }); fx.seal(['goal-1', 'rule-1', 'task-calc']);
  chain(fx);
  const s = svc(fx); s.importSnapshot();
  const lc = s.tasks()[0];
  assert.equal(lc.state, 'HOLD'); assert.ok(lc.held.some((h) => h.hold === 'role_not_permitted'));
  code(() => signedAccept(fx, s, lc.held[3].digest), 'task_hold');
  code(() => s.context({ ...APP, task: 'task-calc', role: 'writer' }), 'role_mismatch');
  assert.equal(s.context({ ...APP, task: 'task-calc', role: 'observer' }).role, 'observer');
});

test('F3 no self-certification: solo agent, writer-as-decider, reviewer-as-decider held; planner+decider allowed when declared', (t) => {
  const fx = fixture(t, { agents: [['agent:solo', ['planner', 'writer', 'reviewer', 'decider']], ['agent:gpt', ['planner', 'decider']], ['agent:claude', ['writer', 'decider']], ['agent:gemini', ['reviewer', 'decider']]] }); seedBasic(fx);
  const states = (who) => { fx.manifest.entries = fx.manifest.entries.filter((e) => e.kind !== 'handoff'); fs.rmSync(path.join(fx.dir, 'handoffs'), { recursive: true, force: true }); chain(fx, who); const s = svc(fx); s.importSnapshot(); return s.tasks()[0]; };
  let lc = states({ p: 'agent:solo', w: 'agent:solo', r: 'agent:solo', dc: 'agent:solo' });
  assert.equal(lc.state, 'HOLD'); assert.ok(lc.held.some((h) => h.hold === 'self_review')); assert.equal(lc.decision, null); assert.equal(lc.held.length, 2);
  lc = states({ dc: 'agent:claude' }); assert.ok(lc.held.some((h) => h.hold === 'self_decision'), 'writer cannot decide');
  lc = states({ dc: 'agent:gemini' }); assert.ok(lc.held.some((h) => h.hold === 'self_decision'), 'reviewer cannot decide');
  lc = states({}); assert.equal(lc.state, 'DECISION_PROPOSED', 'planner + decider same agent is allowed when the roster declares both');
});

test('F3 failed review never becomes an accepted PASS; evidence stays unverified', (t) => {
  const fx = fixture(t); seedBasic(fx);
  chain(fx, { review: 'fail', decide: 'accept' });
  const s = svc(fx); s.importSnapshot();
  const lc = s.tasks()[0];
  assert.equal(lc.state, 'HOLD'); assert.ok(lc.held.some((h) => h.hold === 'decision_contradicts_review'));
  const fx2 = fixture(t); seedBasic(fx2); const c = chain(fx2, { review: 'fail', decide: 'reject' });
  const s2 = svc(fx2); s2.importSnapshot();
  const l2 = s2.tasks()[0];
  assert.equal(l2.state, 'DECISION_PROPOSED'); assert.equal(l2.reviewClaim, 'fail'); assert.equal(l2.chain[3].claim, 'reject');
  const r = signedAccept(fx2, s2, d(c.dec));
  assert.equal(r.lifecycle.state, 'OWNER_ACCEPTED'); assert.equal(r.record.evidence, 'UNVERIFIED_AGENT_CLAIMS');
  assert.doesNotMatch(JSON.stringify(r), /"PASS"|VERIFIED_PASS/);
});

test('F4 import publishes only after validation and durable ledger commit; any ledger failure leaves nothing loaded', (t) => {
  const fx = fixture(t); seedBasic(fx); chain(fx); const p = fx.commit();
  const data = path.join(fx.root, 'data');
  fs.mkdirSync(path.join(data, 'icm', 'imports'), { recursive: true }); fs.writeFileSync(path.join(data, 'icm', 'imports', `${p.commit}.json`), '{}');
  const s = new IcmService(fx.cfg(p), data); s.cfg.repoMap.set('repo_app', 'app');
  code(() => s.importSnapshot(), 'import_replay_mismatch');
  assert.equal(s.status().imported, false); assert.equal(s.status().error, 'import_replay_mismatch');
  code(() => s.context({ ...APP, task: 'task-calc', role: 'writer' }), 'not_imported');
  code(() => s.tasks(), 'not_imported');
  // a good import, then an IO failure on the next import: the earlier published snapshot is withdrawn, not kept
  const data2 = path.join(fx.root, 'data2');
  const ok = new IcmService(fx.cfg(p), data2); ok.cfg.repoMap.set('repo_app', 'app'); ok.importSnapshot();
  assert.equal(ok.status().imported, true);
  fs.rmSync(path.join(data2, 'icm', 'handoffs'), { recursive: true }); fs.writeFileSync(path.join(data2, 'icm', 'handoffs'), 'not a dir');
  assert.throws(() => ok.importSnapshot(), (e) => e.code === 'ledger_io' || e.code === 'ENOTDIR');
  assert.equal(ok.status().imported, false);
  // corrupt generation identity record: HOLD, nothing loaded
  const data3 = path.join(fx.root, 'data3');
  fs.mkdirSync(path.join(data3, 'icm', 'generations'), { recursive: true }); fs.writeFileSync(path.join(data3, 'icm', 'generations', '000001.json'), 'garbage');
  const g = new IcmService(fx.cfg(p), data3);
  assert.throws(() => g.importSnapshot(), (e) => ['generation_rebound', 'malformed_json', 'non_canonical'].includes(e.code)); assert.equal(g.status().imported, false);
});

test('F5 repo mapping by registered id + sealed canonical remote; same name, other id or other remote never matches', (t) => {
  const fx = fixture(t); seedBasic(fx);
  const s = svc(fx); s.importSnapshot();
  const a = s.context({ ...APP, task: 'task-calc', role: 'writer' });
  assert.equal(a.repo, 'app');
  code(() => s.context({ repo: { id: 'repo_other', name: 'app' }, remote: remoteOf('app'), task: 'task-calc', role: 'writer' }), 'repo_not_opted_in');
  code(() => s.context({ repo: { id: 'repo_app', name: 'app' }, remote: 'https://github.com/evil/app', task: 'task-calc', role: 'writer' }), 'repo_identity_mismatch');
  code(() => s.context({ repo: { id: 'repo_app', name: 'app' }, remote: null, task: 'task-calc', role: 'writer' }), 'repo_identity_mismatch');
  assert.equal(s.context({ repo: { id: 'repo_app', name: 'renamed' }, remote: 'git@github.com:example/app.git', task: 'task-calc', role: 'writer' }).digest, a.digest);
  assert.throws(() => configFromEnv({ ...fx.env(), OPENDUET_ICM_REPO_MAP: 'app=app' }), /registered repo ids/);
  assert.throws(() => configFromEnv({ ...fx.env(), OPENDUET_ICM_REPO_MAP: 'repo_a=app,repo_b=app' }), /one-to-one/);
});

test('F5 handoff target repo and exact base come from the sealed task, not chain self-agreement', (t) => {
  const fx = fixture(t, { repos: ['app', 'other'] }); seedBasic(fx);
  const other = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
  const plan = fx.handoff('agent:gpt', { step: 'plan', task: 'task-calc', base: other });
  const cand = fx.handoff('agent:claude', { step: 'candidate', task: 'task-calc', base: other, candidate: C, parent: d(plan) });
  fx.putJson('handoffs/p.json', plan, { id: 'h-p', kind: 'handoff', key: 'handoff:p' }); fx.putJson('handoffs/c.json', cand, { id: 'h-c', kind: 'handoff', key: 'handoff:c' });
  const s = svc(fx); s.importSnapshot();
  assert.ok(s.tasks()[0].held.some((h) => h.hold === 'stale_base'), 'self-consistent chain on another base is held');
  const fx2 = fixture(t, { repos: ['app', 'other'] }); seedBasic(fx2);
  fx2.putJson('handoffs/p.json', fx2.handoff('agent:gpt', { step: 'plan', task: 'task-calc', repo: 'other' }), { id: 'h-p', kind: 'handoff', key: 'handoff:p' });
  const s2 = svc(fx2); s2.importSnapshot();
  assert.equal(s2.tasks()[0].held[0].hold, 'wrong_repo');
  // a task without a sealed target is refused at manifest level
  fx2.manifest.entries.find((e) => e.id === 'task-calc').target = null;
  code(() => loadPinned(fx2.cfg(fx2.commit('no-target'))), 'manifest_invalid');
});

test('Gap: staging-v1 preset is explicit, lower-only; without it every bound incl. git deadline is required', (t) => {
  const fx = fixture(t); seedBasic(fx); const p = fx.commit();
  const bare = fx.env(p); for (const k of Object.keys(bare)) if (/_MAX_|_DEADLINE_/.test(k)) delete bare[k];
  assert.throws(() => configFromEnv(bare), /missing .*OPENDUET_ICM_GIT_DEADLINE_MS/);
  const c = configFromEnv({ ...bare, OPENDUET_ICM_PROFILE: 'staging-v1' });
  assert.deepEqual(c.limits, PROFILES['staging-v1']); assert.deepEqual(c.limits, { files: 64, fileBytes: 65536, totalBytes: 524288, projectionBytes: 32768, projectionItems: 32, gitDeadlineMs: 15000 });
  assert.equal(configFromEnv({ ...bare, OPENDUET_ICM_PROFILE: 'staging-v1', OPENDUET_ICM_MAX_FILES: '10' }).limits.files, 10);
  assert.throws(() => configFromEnv({ ...bare, OPENDUET_ICM_PROFILE: 'staging-v1', OPENDUET_ICM_MAX_FILES: '65' }), /exceeds the staging-v1 preset/);
  assert.throws(() => configFromEnv({ ...bare, OPENDUET_ICM_PROFILE: 'prod' }), /unknown OPENDUET_ICM_PROFILE/);
  assert.throws(() => configFromEnv({ ...bare, OPENDUET_ICM_PROFILE: 'staging-v1' }, { runMode: 'production' }), /production HOLD/);
  const s = new IcmService(c, path.join(fx.root, 'dp')); assert.equal(s.status().limits.status, 'STAGING_PRESET');
});

test('Gap: git read uses a fixed protected binary, no PATH lookup, wall deadline, refuses include config', (t) => {
  const fx = fixture(t); seedBasic(fx); const p = fx.commit();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'od-icm-bin-')); t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const marker = path.join(bin, 'RAN');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho x > ${marker}\nexit 1\n`, { mode: 0o755 });
  const oldPath = process.env.PATH; process.env.PATH = `${bin}:${oldPath}`;
  try { assert.ok(loadPinned(fx.cfg(p)).snap); } finally { process.env.PATH = oldPath; }
  assert.equal(fs.existsSync(marker), false, 'PATH git never runs');
  assert.throws(() => configFromEnv({ ...fx.env(p), OPENDUET_ICM_GIT_BIN: 'git' }), /absolute/);
  fs.chmodSync(path.join(bin, 'git'), 0o777);
  assert.throws(() => configFromEnv({ ...fx.env(p), OPENDUET_ICM_GIT_BIN: path.join(bin, 'git') }), /not a protected executable/);
  code(() => loadPinned(fx.cfg(p, { OPENDUET_ICM_GIT_DEADLINE_MS: '1' })), 'git_deadline');
  fs.appendFileSync(path.join(fx.dir, '.git', 'config'), '[include]\n\tpath = /etc/gitconfig\n');
  code(() => loadPinned(fx.cfg(p)), 'git_config_include');
});

test('Gap: owner acceptance must be the owner Ed25519 signature over exact decision + context + seq; PIN alone is an unsigned request', (t) => {
  const fx = fixture(t); seedBasic(fx); const c = chain(fx);
  const s = svc(fx); s.importSnapshot();
  const body = s.decisionBodyFor({ task: 'task-calc', handoff: d(c.dec), decision: 'accept', expectSeq: 0 });
  assert.deepEqual(Object.keys(body).sort(), ['context', 'decision', 'expectSeq', 'handoff', 'owner', 'project', 'schema', 'task', 'taskSha256', 'tenant']);
  code(() => s.decide({ task: 'task-calc', handoff: d(c.dec), decision: 'accept', expectSeq: 0, ownerSig: fx.signDecision(body, 'agent:gpt') }), 'owner_signature_invalid');
  code(() => s.decide({ task: 'task-calc', handoff: d(c.dec), decision: 'accept', expectSeq: 0, ownerSig: fx.signDecision({ ...body, expectSeq: 1 }) }), 'owner_signature_invalid');
  code(() => s.decide({ task: 'task-calc', handoff: d(c.dec), decision: 'reject', expectSeq: 0, ownerSig: fx.signDecision(body) }), 'owner_signature_invalid');
  const u = s.decide({ task: 'task-calc', handoff: d(c.dec), decision: 'accept', expectSeq: 0 });
  assert.equal(u.lifecycle.state, 'OWNER_SIGNATURE_REQUIRED'); assert.equal(u.lifecycle.ownerRecord.signed, false);
  const sg = signedAccept(fx, s, d(c.dec), 1);
  assert.equal(sg.lifecycle.state, 'OWNER_ACCEPTED'); assert.equal(sg.lifecycle.ownerRecord.signed, true);
  // record file edited to drop the signature or swap decision breaks the chain -> HOLD, never ACCEPTED
  const f = path.join(s.ledger.dir, 'records', 'task-calc', '000002.json');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/"ownerSig":"[^"]+"/, '"ownerSig":null'));
  assert.equal(s.tasks()[0].state, 'OWNER_SIGNATURE_REQUIRED', 'unsigned last record never reads as ACCEPTED');
});

test('Gap: per-task + per-role brief at the engine boundary: explicit binding, no repo-only inheritance, stale binding HOLD, no worker launch', (t) => {
  const fx = fixture(t); seedBasic(fx);
  fx.put('rules/rule-rev.md', '# reviewer-only rule\n', { id: 'rule-rev', kind: 'rule', key: 'rule:rev', repo: 'app', roles: ['reviewer'] }); fx.seal(['goal-1', 'rule-1', 'task-calc', 'rule-rev']);
  const data = path.join(fx.root, 'data');
  const s = svc(fx, data); s.importSnapshot();
  const odA = { id: 'task_A1', repoId: 'repo_app' }; const odB = { id: 'task_B1', repoId: 'repo_app' };
  // fake engine entrypoint: asks the typed reader for {task, role}; never calls a model, never launches a worker
  const launched = [];
  const engine = { prompt: (odTask, engineRole) => { const c = s.briefFor({ odTask, ...APP, engineRole }); return { status: c.status, reason: c.reason, prompt: ['ROLE ' + engineRole, c.text].filter(Boolean).join('\n\n') }; }, launch: (x) => launched.push(x) };
  assert.equal(engine.prompt(odA, 'coder').reason, 'not_bound');
  assert.equal(s.bind({ odTask: odA, ...APP, icmTask: 'task-calc' }).icmTask, 'task-calc');
  assert.equal(s.bind({ odTask: odA, ...APP, icmTask: 'task-calc' }).idempotent, true);
  const coder = engine.prompt(odA, 'coder'); const rev = engine.prompt(odA, 'reviewer');
  assert.equal(coder.status, 'BOUND'); assert.doesNotMatch(coder.prompt, /reviewer-only rule/); assert.match(rev.prompt, /reviewer-only rule/);
  assert.equal(engine.prompt(odB, 'coder').reason, 'not_bound', 'no inheritance from a bound sibling on the same repo');
  assert.equal(engine.prompt(null, 'coder').reason, 'no_task', 'repo-only context never inherits ICM');
  assert.equal(engine.prompt(odA, 'lead').reason, 'role_not_mapped'); assert.equal(s.briefFor({ odTask: odA, ...APP, engineRole: 'fixer' }).role, 'writer');
  code(() => s.bind({ odTask: { id: 'task_C1', repoId: 'repo_other' }, ...APP, icmTask: 'task-calc' }), 'repo_mismatch');
  assert.deepEqual(launched, []);
  // owner moves to generation 2: the binding is stale -> HOLD with empty text, not silently re-scoped
  fx.manifest.generation = 2; fx.seal(['goal-1', 'rule-1', 'task-calc', 'rule-rev']);
  const s2 = svc(fx, data); s2.importSnapshot();
  const stale = s2.briefFor({ odTask: odA, ...APP, engineRole: 'coder' });
  assert.equal(stale.status, 'HOLD'); assert.equal(stale.reason, 'binding_stale'); assert.equal(stale.text, '');
  code(() => s2.bind({ odTask: odA, ...APP, icmTask: 'task-calc' }), 'binding_conflict');
});

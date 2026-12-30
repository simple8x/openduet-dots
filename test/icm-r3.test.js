'use strict';
// OD-ICM/2: one live generation per ICM data dir across service instances AND processes (durable watermark, re-read
// on every use). Red on R2 6c88bd7 (old instance kept serving generation 1). Model-free.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const icm = require('../core/icm');
const { IcmService } = require('../core/icm-service');
const { createFixture, seedBasic, remoteOf } = require('../testlib/icm-fixture');

const C = { commit: 'c'.repeat(40), tree: 'd'.repeat(40) };
const APP = { repo: { id: 'repo_app', name: 'app' }, remote: remoteOf('app') };
const d = (h) => icm.digestOf(icm.unsigned(h));
const code = (fn, c) => assert.throws(fn, (e) => { assert.equal(e.code, c, `${e.code}: ${e.message}`); return true; });
function setup(t) {
  const fx = createFixture(); t.after(() => fx.clean()); seedBasic(fx);
  const plan = fx.handoff('agent:gpt', { step: 'plan', task: 'task-calc' });
  const cand = fx.handoff('agent:claude', { step: 'candidate', task: 'task-calc', candidate: C, parent: d(plan) });
  const rev = fx.handoff('agent:gemini', { step: 'review', task: 'task-calc', candidate: C, parent: d(cand), claim: 'pass' });
  const dec = fx.handoff('agent:gpt', { step: 'decision', task: 'task-calc', candidate: C, parent: d(rev), claim: 'accept' });
  [plan, cand, rev, dec].forEach((h, i) => fx.putJson(`handoffs/h${i}.json`, h, { id: `h-${i}`, kind: 'handoff', key: `handoff:${i}` }));
  const p1 = fx.commit('gen1');
  fx.manifest.generation = 2; fx.seal(fx.manifest.seal.approved); const p2 = fx.commit('gen2');
  return { fx, p1, p2, data: path.join(fx.root, 'data'), dec: d(dec) };
}
const svc = (fx, p, data) => { const s = new IcmService(fx.cfg(p), data); s.cfg.repoMap.set('repo_app', 'app'); return s; };
// run one import in a separate process; argv: commit tree manifestSha data -> prints JSON
const CHILD = `const {IcmService}=require(${JSON.stringify(path.join(__dirname, '..', 'core', 'icm-service'))});
const [cfgJson, data, hold] = process.argv.slice(1); const cfg = JSON.parse(cfgJson); cfg.repoMap = new Map([['repo_app','app']]);
const s = new IcmService(cfg, data); let r; try { r = { ok: true, gen: s.importSnapshot().generation }; } catch (e) { r = { ok: false, code: e.code }; }
console.log(JSON.stringify(r)); if (hold === 'hold') setInterval(() => {}, 1000);`;
const cfgJson = (fx, p) => { const c = fx.cfg(p); return JSON.stringify({ ...c, repoMap: [] }); };
const child = (fx, p, data, hold) => new Promise((res) => { let out = ''; const c = spawn(process.execPath, ['-e', CHILD, cfgJson(fx, p), data, hold || '']); c.stdout.on('data', (b) => { out += b; if (hold && out.includes('\n')) res({ c, r: JSON.parse(out) }); }); c.on('close', () => { if (!hold) res({ r: JSON.parse(out) }); }); });

test('R3 generation advance by another instance withdraws the old one: context/brief/decision/roundtable/export refused', (t) => {
  const { fx, p1, p2, data, dec } = setup(t);
  const old = svc(fx, p1, data); old.importSnapshot();
  old.bind({ odTask: { id: 'task_A1', repoId: 'repo_app' }, ...APP, icmTask: 'task-calc' });
  assert.equal(old.briefFor({ odTask: { id: 'task_A1', repoId: 'repo_app' }, ...APP, engineRole: 'coder' }).status, 'BOUND');
  const neu = svc(fx, p2, data); assert.equal(neu.importSnapshot().generation, 2);
  code(() => old.context({ ...APP, task: 'task-calc', role: 'writer' }), 'generation_superseded');
  assert.equal(old.status().imported, false); assert.equal(old.status().error, 'generation_superseded');
  const b = old.briefFor({ odTask: { id: 'task_A1', repoId: 'repo_app' }, ...APP, engineRole: 'coder' });
  assert.deepEqual([b.status, b.text], ['HOLD', '']);
  code(() => old.decide({ task: 'task-calc', handoff: dec, decision: 'accept', expectSeq: 0 }), 'not_imported');
  code(() => old.roundtable(), 'not_imported'); code(() => old.exportBundle(), 'not_imported'); code(() => old.tasks(), 'not_imported');
  assert.equal(fs.existsSync(path.join(data, 'icm', 'records')), false, 'old instance wrote no owner record');
  // re-importing the old pin is a rollback
  code(() => svc(fx, p1, data).importSnapshot(), 'generation_rollback');
});

test('R3 an old record append racing a newer generation fails closed and never counts', (t) => {
  const { fx, p1, p2, data, dec } = setup(t);
  const old = svc(fx, p1, data); old.importSnapshot();
  const ctx1 = old.status().context;
  svc(fx, p2, data).importSnapshot();
  // even calling the ledger directly with the gen-1 context is refused before any write
  code(() => old.ledger.append({ task: 'task-calc', expectSeq: 0, handoff: dec, decision: 'accept', owner: 'owner:yanhul', snapshot: {}, context: ctx1, generation: 1, taskSha256: 'e'.repeat(64), pin: old.pin, at: 'x' }), 'generation_superseded');
  assert.equal(fs.existsSync(path.join(data, 'icm', 'records', 'task-calc')), false);
});

test('R3 same-generation append-only snapshot keeps an existing instance live', (t) => {
  const fx = createFixture(); t.after(() => fx.clean()); seedBasic(fx); const data = path.join(fx.root, 'data');
  const a = svc(fx, fx.commit('a'), data); a.importSnapshot();
  fx.putJson('reports/gpt.json', fx.report('agent:gpt', 'f'.repeat(64), []), { id: 'r-gpt', kind: 'report', key: 'report:gpt' });
  const b = svc(fx, fx.commit('b'), data); b.importSnapshot();
  assert.equal(a.status().imported, true); assert.equal(a.context({ ...APP, task: 'task-calc', role: 'writer' }).context, b.status().context);
});

test('R3 across processes: a child imports generation 2 -> parent generation-1 instance refuses; crash keeps the watermark (no rollback)', async (t) => {
  const { fx, p1, p2, data } = setup(t);
  const old = svc(fx, p1, data); old.importSnapshot();
  const { c, r } = await child(fx, p2, data, 'hold');
  assert.deepEqual(r, { ok: true, gen: 2 });
  code(() => old.context({ ...APP, task: 'task-calc', role: 'writer' }), 'generation_superseded');
  c.kill('SIGKILL'); await new Promise((res) => c.on('close', res)); // crash
  code(() => svc(fx, p1, data).importSnapshot(), 'generation_rollback');
  assert.equal(svc(fx, p2, data).importSnapshot().generation, 2);
});

test('R3 concurrent generation-1 and generation-2 imports in separate processes: watermark ends at 2, generation 1 can never be live after', async (t) => {
  const { fx, p1, p2, data } = setup(t);
  const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => child(fx, i % 2 ? p2 : p1, data)));
  const results = runs.map((x) => x.r);
  assert.ok(results.every((r) => r.ok ? [1, 2].includes(r.gen) : ['generation_rollback', 'generation_superseded'].includes(r.code)), JSON.stringify(results));
  assert.ok(results.some((r) => r.ok && r.gen === 2));
  code(() => svc(fx, p1, data).importSnapshot(), 'generation_rollback');
  const live = svc(fx, p2, data); assert.equal(live.importSnapshot().generation, 2);
  assert.equal(live.status().imported, true);
});

test('R3 non-Linux platforms are HOLD (no weak fallback for the watermark)', (t) => {
  const { fx, p1, data } = setup(t);
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try { code(() => new IcmService(fx.cfg(p1), data), 'platform_hold'); } finally { Object.defineProperty(process, 'platform', desc); }
});

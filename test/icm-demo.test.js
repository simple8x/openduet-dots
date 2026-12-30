'use strict';
// OD-ICM/1 demo: planner -> writer -> reviewer -> decision proposal across FRESH processes that share only Git files
// (a local bare ICM repo and a local bare target repo). Each agent is an independent local fake (testlib/icm-agent.js),
// not a live model or API. OpenDuet then imports the final operator-pinned snapshot and the owner decides via the API.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { boot } = require('../testlib/e2e');
const { createFixture, seedBasic, gitIn, GIT_ENV } = require('../testlib/icm-fixture');
const icm = require('../core/icm');

const AGENT = path.join(__dirname, '..', 'testlib', 'icm-agent.js');

test('ICM demo: fresh planner/writer/reviewer/decider sessions over shared Git, owner accepts through the API', { timeout: 120000 }, async (t) => {
  const fx = createFixture(); t.after(() => fx.clean());
  // target repo with a real bug and a real test
  const appSrc = path.join(fx.root, 'app-src');
  fs.mkdirSync(appSrc); gitIn(fx.root, 'init', '-q', '-b', 'main', appSrc);
  fs.writeFileSync(path.join(appSrc, 'calc.js'), 'module.exports.add = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(appSrc, 'test.js'), "require('assert').strictEqual(require('./calc').add(-2, -3), -5);\n");
  gitIn(appSrc, 'add', '-A'); gitIn(appSrc, 'commit', '-qm', 'buggy add');
  const target = path.join(fx.root, 'app.git');
  execFileSync('git', ['clone', '-q', '--bare', appSrc, target], { env: GIT_ENV });
  // the owner seals the task with its exact target base (commit + tree) in the governed manifest
  seedBasic(fx, { target: { commit: gitIn(appSrc, 'rev-parse', 'HEAD'), tree: gitIn(appSrc, 'rev-parse', 'HEAD^{tree}') } }); fx.commit('owner seed');
  const shared = path.join(fx.root, 'shared.git');
  execFileSync('git', ['clone', '-q', '--bare', fx.dir, shared], { env: GIT_ENV });
  const work = path.join(fx.root, 'sessions'); fs.mkdirSync(work);
  const env = fx.env(); for (const k of ['OPENDUET_ICM_GIT_DIR', 'OPENDUET_ICM_COMMIT', 'OPENDUET_ICM_TREE', 'OPENDUET_ICM_MANIFEST_SHA256']) delete env[k];
  const runAgent = (role, agent) => {
    const cfg = path.join(work, `${role}.json`);
    fs.writeFileSync(cfg, JSON.stringify({ role, agent, keyFile: path.join(fx.secrets, `${agent.replace(':', '_')}.pem`), shared, target, work, task: 'task-calc', repo: 'app', env }));
    return JSON.parse(execFileSync(process.execPath, [AGENT, cfg], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] }).toString());
  };
  // a writer cannot act before a plan exists in the shared files
  assert.throws(() => runAgent('writer', 'agent:claude'), /no plan in shared context/);
  const steps = [['planner', 'agent:gpt'], ['writer', 'agent:claude'], ['reviewer', 'agent:gemini'], ['decider', 'agent:gpt']].map(([r, a]) => runAgent(r, a));
  assert.deepEqual(steps.map((x) => [x.step, x.claim]), [['plan', 'proposed'], ['candidate', 'proposed'], ['review', 'pass'], ['decision', 'accept']]);
  assert.equal(new Set(steps.map((x) => x.pid)).size, 4, 'four fresh processes');
  for (const x of steps) { assert.ok(!x.contextItems.includes('rule-agent'), 'agent suggestion never in agent context'); assert.ok(x.contextItems.includes('rule-1')); }
  // operator pins the final shared commit
  const g = (...a) => execFileSync('git', ['--git-dir', shared, ...a], { env: GIT_ENV }).toString();
  const commit = g('rev-parse', 'main').trim(); const tree = g('rev-parse', 'main^{tree}').trim();
  const manifestSha = icm.sha256Hex(execFileSync('git', ['--git-dir', shared, 'cat-file', 'blob', `${commit}:icm.json`], { env: GIT_ENV }));
  const s = await boot({ env: { ...fx.env({ commit, tree, manifestSha }), OPENDUET_ICM_GIT_DIR: shared } }); t.after(() => s.kill());
  const imp = await s.req('POST', '/api/icm/import', {});
  assert.equal(imp.status, 200, imp.text); assert.equal(imp.json.counts.handoffs, 4); assert.equal(imp.json.counts.rejected, 0);
  const lc = (await s.req('GET', '/api/icm/tasks')).json.tasks.find((x) => x.task === 'task-calc');
  assert.equal(lc.state, 'DECISION_PROPOSED');
  assert.deepEqual(lc.chain.map((h) => `${h.step}:${h.producer}`), ['plan:agent:gpt', 'candidate:agent:claude', 'review:agent:gemini', 'decision:agent:gpt']);
  assert.equal(lc.chain[1].tests[0].exit, 0); assert.equal(lc.chain[2].candidate.commit, lc.chain[1].candidate.commit);
  assert.equal(lc.decision, steps[3].digest);
  // the owner signs the exact decision body offline (fixture key; no real owner key) and submits it
  const toSign = (await s.req('GET', `/api/icm/tasks/task-calc/decision-body?handoff=${lc.decision}&decision=accept&expectSeq=0`)).json.body;
  const d = await s.req('POST', '/api/icm/tasks/task-calc/decision', { handoff: lc.decision, decision: 'accept', expectSeq: 0, ownerSig: fx.signDecision(toSign) });
  assert.equal(d.status, 200, d.text); assert.equal(d.json.lifecycle.state, 'OWNER_ACCEPTED');
  assert.equal(new Set(lc.chain.slice(1, 3).map((h) => h.producer)).size, 2, 'reviewer independent of writer');
  // accepted decision is context, not an effect: nothing merged into the target, no OpenDuet task
  assert.equal(execFileSync('git', ['--git-dir', target, 'rev-parse', 'main'], { env: GIT_ENV }).toString().trim(), lc.chain[0].base.commit);
  assert.deepEqual((await s.state()).tasks, []);
});

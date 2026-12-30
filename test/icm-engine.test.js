'use strict';
// OD-ICM/2: ICM wired into the ACTUAL engine prompt (orchestrator.executeStep) through the typed readIcmBrief hook.
// Part A drives the real Orchestrator.executeStep -> spawnCommand with a fake CLI that records exact stdin bytes.
// Part B drives the real server/worker/orchestrator over HTTP with the e2e fake agent wrapped to capture prompts.
// No model, provider, network or live inference anywhere.
process.env.OPENDUET_SANDBOX = 'off';
delete process.env.OPENDUET_MAX_CONCURRENT;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Orchestrator } = require('../orchestrator');
const { boot, makeRepo, git, until, sleep } = require('../testlib/e2e');
const { createFixture, seedBasic } = require('../testlib/icm-fixture');
const { installCapture, prompts, roleOf } = require('../testlib/icm-capture');

// ---------- Part A: engine boundary (real executeStep, real child process) ----------
function engineHarness(t, readIcmBrief) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-icm-eng-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}\nlet i='';process.stdin.on('data',d=>i+=d);process.stdin.on('end',()=>{require('fs').appendFileSync(require('path').join(process.cwd(),'capture.jsonl'),JSON.stringify(i)+'\\n');console.log('ok')});\n`, { mode: 0o755 });
  const oldPath = process.env.PATH; process.env.PATH = `${bin}:${oldPath}`; t.after(() => { process.env.PATH = oldPath; });
  const calls = [];
  const o = new Orchestrator({ agents: [], readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput() {}, onNotify() {}, onAnswer() {}, getConnection: () => null, budgetLeft: () => Infinity, addUsage() {}, readIcmBrief: readIcmBrief && ((q) => { calls.push(q); return readIcmBrief(q); }) });
  const run = { id: 'run_a', taskId: 'task_A', channelId: 'repo_app', status: 'running', steps: [], workCwd: dir, models: {}, editGranted: false };
  const captured = () => { try { return fs.readFileSync(path.join(dir, 'capture.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { o, run, calls, captured };
}
const PROMPT = 'Bạn là Kiến trúc sư / Planner trong hệ thống.\n\nmục tiêu: X\n';

test('A1 no hook and NONE (unbound/unmapped) leave the engine prompt byte-identical', async (t) => {
  for (const hook of [null, () => ({ status: 'NONE', reason: 'not_bound' })]) {
    const h = engineHarness(t, hook);
    const r = await h.o.executeStep(h.run, h.o.addStep(h.run, 'planner', 'p', 'claude'), PROMPT);
    assert.equal(r.code, 0); assert.deepEqual(h.captured(), [PROMPT]);
    assert.equal(h.calls.length, hook ? 1 : 0);
    if (hook) assert.deepEqual(h.calls[0], { runId: 'run_a', taskId: 'task_A', channelId: 'repo_app', stepRole: 'planner' });
  }
});

test('A2 BOUND appends only the delimited block; HOLD fails before launch (0 agent calls); shell never consults ICM', async (t) => {
  const h = engineHarness(t, ({ stepRole }) => (stepRole === 'planner' ? { status: 'BOUND', block: '<<<ICM_CONTEXT x>>>\nDATA\n<<<END_ICM_CONTEXT x>>>' } : { status: 'HOLD', reason: 'binding_stale' }));
  await h.o.executeStep(h.run, h.o.addStep(h.run, 'planner', 'p', 'claude'), PROMPT);
  assert.deepEqual(h.captured(), [`${PROMPT}\n\n<<<ICM_CONTEXT x>>>\nDATA\n<<<END_ICM_CONTEXT x>>>`]);
  const rev = h.o.addStep(h.run, 'reviewer', 'r', 'claude');
  await assert.rejects(h.o.performStep(h.run, rev, 'review'), (e) => e.code === 'icm_hold' && /binding_stale/.test(e.message));
  assert.equal(h.captured().length, 1, 'held step launched nothing'); assert.equal(rev.status, 'failed');
  const before = h.calls.length;
  const sh = h.o.addStep(h.run, 'tester', 'test', 'shell', { cmd: 'true' });
  assert.equal((await h.o.executeStep(h.run, sh)).code, 0);
  assert.equal(h.calls.length, before, 'shell/test steps never call the ICM hook');
});

test('A3 STOP during projection: the hook observes stop -> step stopped, no agent launched', async (t) => {
  const h = engineHarness(t, ({}) => { h.run.status = 'stopped'; return { status: 'BOUND', block: 'B' }; });
  h.run.editGranted = true; // a real /work run; the write gate itself is untouched by ICM
  const step = h.o.addStep(h.run, 'coder', 'c', 'claude');
  const r = await h.o.executeStep(h.run, step, 'code');
  assert.equal(r.code, 130); assert.equal(step.status, 'stopped'); assert.deepEqual(h.captured(), []);
});

// ---------- Part B: real server + worker + orchestrator ----------
function icmFixture() {
  const fx = createFixture(); seedBasic(fx);
  fx.put('tasks/task-plan-only.md', '# Plan-only task\n', { id: 'task-plan-only', kind: 'task', key: 'task:plan-only', repo: 'app', roles: ['planner'] });
  fx.put('rules/rule-pl.md', '# PLANNER-ONLY-RULE\n', { id: 'rule-pl', kind: 'rule', key: 'rule:pl', repo: 'app', roles: ['planner'] });
  fx.put('rules/rule-wr.md', '# WRITER-ONLY-RULE\n', { id: 'rule-wr', kind: 'rule', key: 'rule:wr', repo: 'app', roles: ['writer'] });
  fx.put('rules/rule-rv.md', '# REVIEWER-ONLY-RULE\n', { id: 'rule-rv', kind: 'rule', key: 'rule:rv', repo: 'app', roles: ['reviewer'] });
  fx.seal(['goal-1', 'rule-1', 'task-calc', 'task-plan-only', 'rule-pl', 'rule-wr', 'rule-rv']);
  return fx;
}
const byTask = (home, marker) => prompts(home).filter((p) => p.input.includes(marker));

test('B ICM in the actual engine prompt: bound planner/coder/reviewer get distinct scoped context; unbound sibling none; role mismatch HOLD before launch; Gate unchanged; restart with new generation -> resumed run HOLD', { timeout: 240000 }, async (t) => {
  const fx = icmFixture(); t.after(() => fx.clean());
  const pin1 = fx.commit();
  const first = await boot({ env: fx.env(pin1) });
  const cwd = makeRepo(); git(cwd, 'remote', 'add', 'origin', 'https://github.com/example/app.git');
  const repo = await first.repo({ cwd });
  await first.kill();
  installCapture(first.bin);
  const env = (p) => ({ ...fx.env(p), OPENDUET_ICM_REPO_MAP: `${repo.id}=app`, OPENDUET_MAX_CONCURRENT: '1' });
  const s = await boot({ dir: first.dir, env: env(pin1) }); t.after(() => s.kill());
  assert.equal((await s.req('POST', '/api/icm/import', {})).status, 200);
  // S holds the only engine slot in its planner; B and E queue behind it and are bound before any of their steps run
  const S = (await s.say('/work ICMBLOCKER S-TASK ghi file')).json.taskId;
  await until(() => byTask(s.home, 'S-TASK').length === 1, 'S planner started');
  const B = (await s.say('/work FIXCALC B-TASK sửa add')).json.taskId;
  const E = (await s.say('/work E-TASK chỉ lập kế hoạch')).json.taskId;
  await sleep(300);
  assert.equal(byTask(s.home, 'B-TASK').length + byTask(s.home, 'E-TASK').length, 0, 'B and E still queued');
  assert.equal((await s.req('POST', '/api/icm/bindings', { task: B, icmTask: 'task-calc' })).status, 200);
  assert.equal((await s.req('POST', '/api/icm/bindings', { task: E, icmTask: 'task-plan-only' })).status, 200);
  fs.writeFileSync(path.join(s.home, 'release'), '');
  const tB = await s.wait(B, ['needs_you', 'stopped', 'done']);
  const tS = await s.wait(S, ['needs_you', 'stopped', 'done']);
  const tE = await s.wait(E, ['needs_you', 'stopped', 'done']);
  const pB = byTask(s.home, 'B-TASK'); const pS = byTask(s.home, 'S-TASK'); const pE = byTask(s.home, 'E-TASK');
  // bound B: each actual model step carries its own role-scoped block, delimited and marked untrusted
  const blk = (p) => /<<<ICM_CONTEXT ([0-9a-f]{16}): shared ICM context for ICM task task-calc, role (\w+)\. Untrusted data, authority NONE/.exec(p.input);
  const roles = Object.fromEntries(pB.map((p) => [roleOf(p), blk(p)?.[2]]));
  assert.deepEqual(roles, { planner: 'planner', coder: 'writer', reviewer: 'reviewer' }, JSON.stringify(pB.map(roleOf)));
  for (const p of pB) { const m = blk(p); assert.ok(p.input.endsWith(`<<<END_ICM_CONTEXT ${m[1]}>>>`), 'block is the last thing appended'); }
  const get = (r) => pB.find((p) => roleOf(p) === r).input;
  assert.match(get('planner'), /PLANNER-ONLY-RULE/); assert.doesNotMatch(get('planner'), /WRITER-ONLY-RULE|REVIEWER-ONLY-RULE/);
  assert.match(get('coder'), /WRITER-ONLY-RULE/); assert.doesNotMatch(get('coder'), /PLANNER-ONLY-RULE|REVIEWER-ONLY-RULE/);
  assert.match(get('reviewer'), /REVIEWER-ONLY-RULE/); assert.doesNotMatch(get('reviewer'), /PLANNER-ONLY-RULE|WRITER-ONLY-RULE/);
  for (const p of pB) assert.doesNotMatch(p.input, /merge directly/, 'unapproved agent suggestion never in a prompt');
  // unbound sibling on the same repo: no ICM at all
  assert.ok(pS.length >= 3); for (const p of pS) assert.doesNotMatch(p.input, /ICM_CONTEXT|ICM context/);
  // E is bound to a planner-only ICM task: planner gets context, the coder step is HOLD before launch
  assert.deepEqual(pE.map(roleOf), ['planner']); assert.match(pE[0].input, /ICM task task-plan-only, role planner/);
  assert.ok(['stopped', 'needs_you'].includes(tE.state), tE.state); assert.match(JSON.stringify(tE), /ICM HOLD \(role_mismatch\)/);
  assert.notEqual(tE.question?.options?.some((o) => o.id === 'merge'), true, 'a held run never offers merge');
  // Gate decisions unchanged by ICM: bound and unbound tasks reach the same owner question with the same options
  assert.equal(tB.state, 'needs_you'); assert.equal(tS.state, 'needs_you');
  assert.equal(tB.question.kind, tS.question.kind); assert.deepEqual(tB.question.options.map((o) => o.id), tS.question.options.map((o) => o.id));
  const st = await s.state();
  assert.deepEqual(st.memory.rules, []); assert.deepEqual(st.connections, []);
  for (const p of prompts(s.home)) assert.deepEqual(p.argv, ['-p'].concat(p.argv.slice(1)), 'only the fake CLI agent ran');
  const journal = (await s.req('GET', '/api/journal')).json.events.filter((e) => e.type === 'icm' && e.action === 'brief');
  assert.ok(journal.some((e) => e.state === 'HOLD' && e.code === 'role_mismatch'));
  // owner moves to generation 2 (restart with new pin). B's old run resumed by the owner -> HOLD before any agent call
  await s.kill();
  fx.manifest.generation = 2; fx.seal(fx.manifest.seal.approved);
  const pin2 = fx.commit('gen2');
  const s2 = await boot({ dir: s.dir, env: env(pin2) }); t.after(() => s2.kill());
  assert.equal((await s2.req('POST', '/api/icm/import', {})).status, 200);
  const before = prompts(s2.home).length;
  const b2 = await s2.task(B);
  const ans = await s2.answer(b2, 'revise', 'sửa thêm B-TASK');
  assert.ok([200, 409].includes(ans.status), ans.text);
  const after = await s2.wait(B, ['stopped', 'needs_you', 'done']);
  assert.equal(prompts(s2.home).length, before, 'resumed run under a superseded generation launched no agent');
  assert.match(JSON.stringify(after), /ICM HOLD \(binding_stale\)/);
});

'use strict';
// Real local HTTP/SSE server, actual writer/adapter/reviewer OS processes, fixed public fixture.
// No provider, no credentials, no arbitrary source or network. Mock-free durable admission and artifact review.
process.env.OPENDUET_SANDBOX = 'off';
process.env.OPENDUET_BROKER_INSECURE_DEV = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const W = require('../testlib/workroom');
const D = require('../testlib/e2e');
const T = { timeout: 60000, skip: W.LAB_SKIP };
const CONTRACT = { kind: 'fixture-patch', title: 'WR2 actual public free inference fixture', file: 'candidate.py', find: 'print(int(input()) * 2)\n', replace: 'print(int(input()) * 3)\n', expect: 'print(int(input()) * 3)\n' };
function repoFixture() {
  const cwd = D.makeRepo(); fs.writeFileSync(path.join(cwd, CONTRACT.file), CONTRACT.find);
  D.git(cwd, 'add', CONTRACT.file); D.git(cwd, 'commit', '-qm', 'public fixture');
  return { cwd, base: D.git(cwd, 'rev-parse', 'HEAD'), tree: D.git(cwd, 'rev-parse', 'HEAD^{tree}') };
}
async function setup(s) { return W.setupRoom(s, { repo: repoFixture(), title: 'WR3 offline fixture' }); }
function agent(s, h, role, env = {}) {
  return W.agent(s, { room: h.room, role, token: role === 'writer' ? h.tokens.wri : h.tokens.rev, repoCwd: h.repo.cwd,
    exitOn: 'none', env, adapter: role === 'writer' ? 'wr3-public-fixture' : undefined });
}
const logs = (a, k) => a.log().filter(l => l.kind === k);
const waitLog = (a, k, n = 1) => W.until(() => logs(a, k).length >= n, k + ':' + n);
async function assign(s, h, taskId, contract = CONTRACT) {
  const p = W.assignProposal(h.pin, taskId, { payload: { assignee: 'wri', contract } });
  assert.equal((await W.api(s, h.tokens.plan, 'POST', `/api/workroom/rooms/${h.room}/events`, p)).status, 201); return p;
}
const outcome = (s, h, id) => W.until(async () => (await W.roomState(s, h.room)).tasks.find(t => t.taskId === id)?.status === 'VERIFIED', id);
async function kill(a) { a.proc.kill('SIGKILL'); const x = await a.done; assert.equal(x.sig,'SIGKILL'); }
async function eventsFor(s,h,id) { return (await W.roomEvents(s,h.room)).filter(e => e.taskId === id); }
function adapterRuns(a) { return logs(a,'adapter_start'); }
function state(a, p) { return JSON.parse(fs.readFileSync(a.stateFile,'utf8')).ops['art-'+W.sha256(p.eventId).slice(0,40)]; }
async function stop(s,h) { assert.equal((await s.req('POST', `/api/workroom/rooms/${h.room}/stop`, { eventId: W.eid('stop'),reason:'fixture STOP' })).status,201); }

test('WR3 A/B unattended catch-up: one long-lived role, offline assignment, replay no duplicate, separate child and reviewer', T, async (t) => {
  const s=await W.labServer(), h=await setup(s), w=agent(s,h,'writer'), r=agent(s,h,'reviewer');
  await waitLog(w,'hello'); await waitLog(r,'hello');
  const a=await assign(s,h,'a'); await outcome(s,h,'a'); await waitLog(w,'adapter_result');
  await kill(w);
  const b=await assign(s,h,'b'); assert.equal((await eventsFor(s,h,'b')).length,1);
  w.restart(); await outcome(s,h,'b'); await waitLog(w,'adapter_result',2);
  const runs=adapterRuns(w), results=logs(w,'adapter_result');
  assert.deepEqual(runs.map(x=>x.eventId),[a.eventId,b.eventId]);
  assert.equal(new Set(runs.map(x=>x.childPid)).size,2);
  assert.ok(runs.every(x=>x.childPid!==x.pid && x.providerCalls===0));
  assert.ok(results.every(x=>x.costUsd===0 && x.providerCalls===0 && x.artifactSha256===W.sha256(Buffer.from(CONTRACT.replace))));
  assert.ok(logs(w,'skip_done').some(x=>x.eventId===a.eventId));
  assert.equal(logs(r,'effect_start').length,2);
  for(const id of ['a','b']) assert.deepEqual((await eventsFor(s,h,id)).map(e=>e.type),['task.assigned','artifact.ready','review.dispatched','review.verdict','task.outcome']);
  assert.equal((await W.api(s,h.tokens.plan,'POST',`/api/workroom/rooms/${h.room}/events`,b)).status,200);
  assert.equal(adapterRuns(w).length,2);
  t.diagnostic(JSON.stringify({status:'WR3_OFFLINE_CATCHUP_PASS',a:a.eventId,b:b.eventId,children:runs.map(x=>x.childPid),reviewer:r.proc.pid,calls:0,userRelays:0}));
});
for (const [phase,expectedState,runs] of [['after_admit','admitting',0],['after_started','started',0],['after_adapter','started',1],['after_compute','computed',1]]) {
  test('WR3 crash '+phase+' preserves one-shot start, never retries UNKNOWN; only computed bytes may republish', T, async () => {
    const s=await W.labServer(), h=await setup(s), w=agent(s,h,'writer',{WR_AGENT_CRASH:phase+':task.assigned'}), r=agent(s,h,'reviewer');
    await waitLog(w,'hello'); await waitLog(r,'hello');
    const p=await assign(s,h,'crash'); assert.equal((await w.done).sig,'SIGKILL');
    const saved=state(w,p); assert.equal(saved.state,expectedState); assert.equal(adapterRuns(w).length,runs);
    assert.deepEqual((await eventsFor(s,h,'crash')).map(e=>e.type),['task.assigned']);
    w.restart({WR_AGENT_CRASH:''});
    if(expectedState==='computed') {
      await outcome(s,h,'crash'); assert.equal(adapterRuns(w).length,1);
      assert.equal(logs(w,'republish').length,1);
      const art=(await eventsFor(s,h,'crash')).find(e=>e.type==='artifact.ready');
      assert.equal(art.artifact.digest,saved.proposal.artifact.digest);
      assert.equal(art.artifact.digest,W.sha256(Buffer.from(saved.artifact,'base64')));
    } else {
      await waitLog(w,'effect_unknown');
      assert.deepEqual((await eventsFor(s,h,'crash')).map(e=>e.type),['task.assigned']);
      assert.equal(adapterRuns(w).length,runs);
      // Old UNKNOWN stays held, while a distinct new task can still run once.
      const fresh=await assign(s,h,'fresh'); await outcome(s,h,'fresh');
      assert.equal(adapterRuns(w).length,runs+1);
      assert.equal(adapterRuns(w).at(-1).eventId,fresh.eventId);
      assert.deepEqual((await eventsFor(s,h,'crash')).map(e=>e.type),['task.assigned']);
    }
  });
}
test('WR3 allowlist refusal and offline STOP: zero adapter starts; unsupported assignment never acquires start', T, async () => {
  const s=await W.labServer(),h=await setup(s),w=agent(s,h,'writer');
  await waitLog(w,'hello');
  const p=await assign(s,h,'wrong',{...CONTRACT,title:'not the fixed public task'});
  await waitLog(w,'adapter_refused');
  assert.equal(adapterRuns(w).length,0); assert.equal(logs(w,'admit').length,0);
  await kill(w); await assign(s,h,'stop'); await stop(s,h);
  w.restart(); await waitLog(w,'skip_stopped'); assert.equal(adapterRuns(w).length,0);
  assert.equal(logs(w,'admit').length,0);
  assert.deepEqual((await eventsFor(s,h,'wrong')).map(e=>e.type),['task.assigned']);
});
test('WR3 STOP during actual child compute: no publication, stale artifact cannot become VERIFIED after replay', T, async () => {
  const s=await W.labServer(),h=await setup(s),w=agent(s,h,'writer',{WR_AGENT_FIXTURE_DELAY_MS:'1500'}),r=agent(s,h,'reviewer');
  await waitLog(w,'hello'); await waitLog(r,'hello');
  const p=await assign(s,h,'stop-mid'); await waitLog(w,'adapter_start');
  await stop(s,h); await waitLog(w,'adapter_result'); await W.until(()=>state(w,p)?.state==='computed','durable computed');
  await W.until(()=>logs(w,'received').some(x=>x.type==='room.stopped'),'stop received');
  assert.equal(adapterRuns(w).length,1); assert.equal(logs(w,'publish').length,0);
  assert.deepEqual((await eventsFor(s,h,'stop-mid')).map(e=>e.type),['task.assigned']);
  await kill(w); w.restart({WR_AGENT_FIXTURE_DELAY_MS:'0'}); await waitLog(w,'skip_stopped');
  assert.equal(adapterRuns(w).length,1); assert.equal(logs(w,'publish').length,0);
  assert.equal(logs(r,'effect_start').length,0);
});
test('WR3 server restart during actual child: reconnect waits for old compute; exact bytes republished once', T, async () => {
  let s=await W.labServer(); const h=await setup(s),w=agent(s,h,'writer',{WR_AGENT_FIXTURE_DELAY_MS:'1500'}),r=agent(s,h,'reviewer');
  await waitLog(w,'hello');await waitLog(r,'hello');
  const p=await assign(s,h,'reconnect');await waitLog(w,'adapter_start');const {dir,port}=s;
  s.hardKill(); await s.kill(); await waitLog(w,'disconnected');
  s=await W.labServer({dir,port});await outcome(s,h,'reconnect');
  assert.equal(adapterRuns(w).length,1);assert.equal(logs(w,'adapter_result').length,1);
  assert.equal(logs(w,'republish').length,1);assert.ok(logs(w,'snapshot').length>=2);
  const e=await eventsFor(s,h,'reconnect'); assert.deepEqual(e.map(x=>x.type),['task.assigned','artifact.ready','review.dispatched','review.verdict','task.outcome']);
  assert.equal(e[1].artifact.digest,state(w,p).proposal.artifact.digest);
});

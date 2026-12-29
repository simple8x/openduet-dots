'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), crypto=require('node:crypto'), path=require('node:path');
const {loadSnapshot,project,MAX_BYTES}=require('../core/aios-status-view');
const {fixture,fileFixture}=require('../testlib/aios-status-fixture');
const {boot}=require('../testlib/e2e');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const now=Date.parse('2026-12-29T00:00:00Z');
test('B23 historical PASS is separate from current availability, authority and tasks',()=>{
  const f=fixture(); f.effectStatus.hiddenSecret='do not expose';f.historicalRecord.result.receipt.privatePath='/private/secret';
  const p=project(f,now);
  assert.equal(p.current,'UNAVAILABLE');assert.equal(p.authority,'NONE');assert.equal(p.taskBinding,'NONE');
  assert.equal(p.history.result,'PASS');assert.equal(p.history.cases,18);assert.equal(p.history.production,'HOLD');
  assert.equal(p.history.candidate,f.historicalRecord.result.receipt.candidate_sha);
  assert.equal(p.status.result,'PASS');assert.equal(p.capturedAt,f.capturedAt);
  assert.doesNotMatch(JSON.stringify(p),/hiddenSecret|privatePath|\/private\/secret|do not expose/);
});
test('B23 distinct unresolved, in-flight and cancelled states never produce PASS',()=>{
  for(const state of ['REGISTERED','CLAIMED','SUBMITTING','UNKNOWN_AFTER_SEND','OBSERVED','CANCELLED_BEFORE_SEND']){
    const f=fixture();f.historicalRecord=null; const s=f.effectStatus;s.state=state;s.result=null;s.decision=null;
    if(!['SUBMITTING','UNKNOWN_AFTER_SEND','OBSERVED'].includes(state))s.operation=null;
    if(state!=='OBSERVED')s.receipt=null;
    if(state==='CANCELLED_BEFORE_SEND')s.cancellation='CONFIRMED_BEFORE_SEND';
    const p=project(f,now);assert.equal(p.status.state,state);assert.equal(p.status.result,null);
    assert.equal(p.current,'UNAVAILABLE');assert.equal(p.history,null);
  }
});
for(const [name,mutate] of [
  ['cross-mission',(f)=>f.effectStatus.mission='abcdef12-1234-1234-1234-123456789abc'],
  ['cross-effect',(f)=>f.effectStatus.effect='0'.repeat(64)],
  ['cross-operation',(f)=>f.effectStatus.operation='0'.repeat(64)],
  ['cross-receipt',(f)=>f.effectStatus.receipt='0'.repeat(64)],
  ['rebound-candidate',(f)=>f.historicalRecord.result.verification.candidate_sha='0'.repeat(40)],
  ['false current pass',(f)=>f.effectStatus.state='UNKNOWN_AFTER_SEND'],
  ['future timestamp',(f)=>f.capturedAt='2026-12-30T00:00:00.000Z'],
  ['fake publication authority',(f)=>f.historicalRecord.result.publication='APPROVED'],
  ['claim task binding',(f)=>f.taskId='task_abc'],
  ['fake provider success',(f)=>f.effectStatus.authority='ACTIVE'],
  ['orchestra skipped',(f)=>f.historicalRecord.result.verification.skipped=1],
  ['status contradictory with history',(f)=>f.effectStatus.result='FAIL'],
]) test('B23 rejects '+name,()=>{const f=fixture();mutate(f);assert.throws(()=>project(f,now),/invalid/);});
test('B23 exact file pin, invalid bytes, symlink and size fail closed, no partial evidence',t=>{
  const f=fileFixture();t.after(f.clean);
  assert.equal(loadSnapshot(f.file,f.sha,{now}).history.cases,18);
  assert.equal(loadSnapshot(null,null),null);
  const assertUnavailable=v=>{assert.equal(v.current,'UNAVAILABLE');assert.equal(v.history,null);assert.equal(v.status,null);assert.equal(v.capturedAt,null);};
  assertUnavailable(loadSnapshot(f.file,'0'.repeat(64)));
  const link=path.join(f.dir,'link');fs.symlinkSync(f.file,link);assertUnavailable(loadSnapshot(link,f.sha));
  const tooBig=Buffer.alloc(MAX_BYTES+1,65);fs.writeFileSync(f.file,tooBig);assertUnavailable(loadSnapshot(f.file,sha(tooBig)));
  const bad=Buffer.from([0xff,0xfe]);fs.writeFileSync(f.file,bad);assertUnavailable(loadSnapshot(f.file,sha(bad)));
  const malformed=Buffer.from('{"schema":');fs.writeFileSync(f.file,malformed);assertUnavailable(loadSnapshot(f.file,sha(malformed)));
});
test('B23 normal authenticated /api/state shows snapshot but never creates tasks, authority, or writes', {timeout:20000}, async t=>{
  const f=fileFixture();t.after(f.clean);const s=await boot({env:f.env});t.after(()=>s.kill());
  const a=await s.state();assert.equal(a.aiosReference.history.cases,18);assert.equal(a.aiosReference.current,'UNAVAILABLE');
  assert.deepEqual(a.tasks,[]);const before=fs.readFileSync(f.file);
  assert.equal((await s.req('GET','/api/state',undefined,{cookie:null})).status,401);
  const second=await s.state();assert.deepEqual(second.aiosReference,a.aiosReference);assert.deepEqual(second.tasks,[]);
  assert.deepEqual(fs.readFileSync(f.file),before);assert.equal(fs.existsSync(path.join(s.home,'agent.log')),false);
});

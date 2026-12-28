'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {runStage,PINS}=require('../core/stack-stage');
const h='a'.repeat(64), g='b'.repeat(40);
function fake(mode='observe') {
  const r={stage:'timon',mode,verdict:'PASS',operation:h,effect:h,artifact_sha256:h,candidate_content_tree:h,input_content_tree:h,mission:'12345678-1234-1234-1234-123456789abc',route:'opencode/deepseek-v4.1-flash-free',cost_usd:0,free_only:true,terminal:'PASS',new_missions:mode==='launch'?1:0,aios:PINS.aios,timon:PINS.timon};
  const v={stage:'orchestra',verdict:'PASS',orchestra:PINS.orchestra,operation:h,artifact_sha256:h,candidate_content_tree:h,candidate_sha:g,tree_sha:g,base_sha:g,source_read_only:true,source_unchanged:true,cases:2,failed:0,skipped:0,evidence_id:'ev_0123456789ab',suite_sha256:h,oracle_sha256:h};
  return {prepare:{stage:'prepare',ready:true,aios:PINS.aios,orchestra:PINS.orchestra},timon:r,orchestra:v};
}
function fixture(t,mode='observe') {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'od-stage-'));fs.chmodSync(root,0o700);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const data=fake(mode),calls=[];
  const plan={root,mode,expected_operation:h};
  return {root,plan,calls,data,invoke:(phase)=>{calls.push(phase);return data[phase];}};
}
test('reference lane orders actual adapter calls, and records terminal with no publication',t=>{
  const f=fixture(t);const x=runStage(f.plan,f.invoke);
  assert.deepEqual(f.calls,['prepare','timon','orchestra']);
  assert.equal(x.status,'PASS_STACK_REFERENCE');assert.equal(x.production,'HOLD');assert.equal(x.publication,'NONE');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'04-terminal.json'))).result.operation,h);
  assert.throws(()=>runStage(f.plan,f.invoke),/not fresh/);assert.equal(f.calls.length,3);
});
test('preflight denial never reaches model',t=>{
  const f=fixture(t,'launch');f.data.prepare.ready=false;
  assert.throws(()=>runStage(f.plan,f.invoke),/preflight/);assert.deepEqual(f.calls,['prepare']);
  assert.equal(fs.existsSync(path.join(f.root,'02-attempt.json')),false);
});
test('ambiguous dispatch never retries after restart',t=>{
  const f=fixture(t,'launch');f.data.timon=null;
  assert.throws(()=>runStage(f.plan,f.invoke),/receipt/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'02-attempt.json'))).state,'SUBMISSION_UNKNOWN');
  assert.throws(()=>runStage(f.plan,f.invoke),/not fresh/);assert.deepEqual(f.calls,['prepare','timon']);
});
for(const [key,value] of [['cost_usd',0.01],['free_only',false],['terminal','UNKNOWN'],['new_missions',1],['operation','wrong']]) {
  test('wrong Timon receipt field fails closed: '+key,t=>{
    const f=fixture(t);f.data.timon[key]=value;assert.throws(()=>runStage(f.plan,f.invoke));assert.deepEqual(f.calls,['prepare','timon']);
  });
}
test('valid but unrelated existing operation rejected',t=>{
  const f=fixture(t);f.data.timon.operation='c'.repeat(64);
  assert.throws(()=>runStage(f.plan,f.invoke),/wrong existing/);assert.deepEqual(f.calls,['prepare','timon']);
});
for(const [key,value] of [['operation','c'.repeat(64)],['artifact_sha256','d'.repeat(64)],['candidate_content_tree','e'.repeat(64)],['source_read_only',false],['cases',0],['skipped',1],['failed',1],['orchestra','bad']]){
  test('unqualified or rebound Orchestra evidence blocked: '+key,t=>{
    const f=fixture(t);f.data.orchestra[key]=value;assert.throws(()=>runStage(f.plan,f.invoke),/Orchestra evidence/);
    assert.equal(fs.existsSync(path.join(f.root,'04-terminal.json')),false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'99-hold.json'))).retry,false);
  });
}

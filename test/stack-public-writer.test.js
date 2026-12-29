'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const os=require('node:os');
const {PINS,runPublicStage}=require('../core/stack-public-writer');
const h='a'.repeat(64),g='b'.repeat(40),mission='12345678-1234-1234-1234-123456789abc';
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'od-public-stage-'));fs.chmodSync(root,0o700);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const r={stage:'public-receipt',verdict:'PASS',terminal:'PASS',operation:h,effect:h,mission,artifact_sha256:h,receipt_sha256:h,review_proof:h,suite_sha256:h,runner_sha256:h,facts_sha256:h,candidate_sha:g,tree_sha:g,base_sha:g,cases:18,cost_usd:0,free_only:true,new_model_calls:0,authority:'NONE',...PINS};
  const v={...r,stage:'public-review',source_read_only:true,source_unchanged:true,failed:0,skipped:0,decision_sha256:h,evidence_id:'ev_123456789abc'};
  const data={'public-receipt':r,'public-review':v},calls=[];
  return {root,plan:{root,expected_operation:h},r,v,calls,invoke:(phase)=>{calls.push(phase);return data[phase];}};
}
test('observe a committed writer then independently verify, never launch',t=>{
  const f=fixture(t);const result=runPublicStage(f.plan,f.invoke);
  assert.deepEqual(f.calls,['public-receipt','public-review']);
  assert.equal(result.status,'PASS_PUBLIC_WRITER_STACK_REFERENCE');assert.equal(result.production,'HOLD');assert.equal(result.publication,'NONE');assert.equal(result.new_model_calls,0);
  assert.throws(()=>runPublicStage(f.plan,f.invoke),/fresh private/);assert.equal(f.calls.length,2);
});
for(const [key,val] of [['operation','b'.repeat(64)],['new_model_calls',1],['cost_usd',0.01],['free_only',false],['terminal','UNKNOWN'],['review_proof','bad'],['receipt_sha256','bad'],['candidate_sha','bad'],['cases',0],['aios','wrong']]){
  test('receipt fails closed: '+key,t=>{const f=fixture(t);f.r[key]=val;
    assert.throws(()=>runPublicStage(f.plan,f.invoke),/unproven/);assert.deepEqual(f.calls,['public-receipt']);});
}
for(const [key,val] of [['operation','c'.repeat(64)],['artifact_sha256','c'.repeat(64)],['receipt_sha256','c'.repeat(64)],['review_proof','c'.repeat(64)],['facts_sha256','c'.repeat(64)],['suite_sha256','c'.repeat(64)],['runner_sha256','c'.repeat(64)],['tree_sha','c'.repeat(40)],['base_sha','c'.repeat(40)],['candidate_sha','c'.repeat(40)],['cases',17],['source_read_only',false],['source_unchanged',false],['failed',1],['skipped',1],['new_model_calls',1],['decision_sha256','bad']]){
  test('rebound or false review denied: '+key,t=>{const f=fixture(t);f.v[key]=val;
    assert.throws(()=>runPublicStage(f.plan,f.invoke),/evidence mismatch/);
    assert.equal(fs.existsSync(path.join(f.root,'03-terminal.json')),false);assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'99-hold.json'))).retry,false);});
}

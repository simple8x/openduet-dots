'use strict';
const fs=require('node:fs'), path=require('node:path'), os=require('node:os'), crypto=require('node:crypto');
const {PINS}=require('../core/stack-public-writer');
const h=c=>c.repeat(64), g=c=>c.repeat(40), mission='12345678-1234-1234-1234-123456789abc';
function fixture() {
  const r={stage:'public-receipt',verdict:'PASS',terminal:'PASS',operation:h('a'),effect:h('b'),mission,
    artifact_sha256:h('c'),receipt_sha256:h('d'),review_proof:h('e'),suite_sha256:h('f'),runner_sha256:h('1'),
    facts_sha256:h('2'),candidate_sha:g('1'),tree_sha:g('2'),base_sha:g('3'),cases:18,cost_usd:0,
    free_only:true,new_model_calls:0,authority:'NONE',...PINS};
  const v={...r,stage:'public-review',source_read_only:true,source_unchanged:true,failed:0,skipped:0,
    decision_sha256:h('3'),evidence_id:'ev_123456789abc'};
  const record={state:'VERIFIED_REFERENCE',plan_digest:h('4'),result:{status:'PASS_PUBLIC_WRITER_STACK_REFERENCE',
    production:'HOLD',publication:'NONE',new_model_calls:0,pins:PINS,operation:r.operation,mission,receipt:r,verification:v}};
  const status={store:h('5'),contract:h('6'),effect:r.effect,mission,authority:'NONE',state:'TERMINAL',operation:r.operation,
    receipt:r.receipt_sha256,decision:h('7'),result:'PASS',revocation:'NOT_OBSERVED',cancellation:'NOT_CONFIRMED'};
  return {schema:'aios-reference-view-v1',capturedAt:'2026-12-28T00:00:00.000Z',effectStatus:status,historicalRecord:record};
}
function fileFixture(snapshot=fixture()) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'od-b23-'));
  const file=path.join(dir,'snapshot.json'), bytes=Buffer.from(JSON.stringify(snapshot));
  fs.writeFileSync(file,bytes,{mode:0o600});
  const sha=crypto.createHash('sha256').update(bytes).digest('hex');
  return {file,sha,dir,env:{OPENDUET_AIOS_REFERENCE_FILE:file,OPENDUET_AIOS_REFERENCE_SHA256:sha},
    clean:()=>fs.rmSync(dir,{recursive:true,force:true})};
}
module.exports={fixture,fileFixture};

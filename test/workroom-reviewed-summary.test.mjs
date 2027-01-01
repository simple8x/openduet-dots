import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { reviewedSummary } from '../core/workroom-reviewed-summary.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const bytes=receipt=>Buffer.from(JSON.stringify(receipt)+'\n');
const facts={commit:'a'.repeat(40),jobsPassed:4,jobsTotal:4,testPassed:2327,testSkipped:20,testFailed:0,stagingOnly:true};
const synthetic={taskId:hash(JSON.stringify(facts)),authority:'NONE',scope:'PUBLIC_TEXT_SUMMARY_V2_CALLER_FACTS',callerFacts:facts,finishReason:'stop',
  usage:{prompt_tokens:221,completion_tokens:270,total_tokens:491,completion_tokens_details:{reasoning_tokens:189}},
  status:'TEXT_PROPOSED',text:'Synthetic fixture: words not used as canonical release facts.',reviewRequired:true,sendAttempted:true};
const review=buffer=>({receiptSha256:hash(buffer),decision:'ACCEPT_FACTS_ONLY',reviewerClaim:'Synthetic test reviewer'});
const testReceipt=(receipt,patch={})=>{const data=bytes(receipt);return reviewedSummary(data,{...review(data),...patch});};

test('synthetic valid receipt yields canonical draft and separate caller review',()=>{
  const output=testReceipt(synthetic);
  assert.equal(output.status,'REVIEWED_PROPOSAL');
  assert.equal(output.authority,'NONE');
  assert.equal(output.review.authentication,'CALLER_ASSERTION_ONLY');
  assert.match(output.artifact.text,/CI jobs: 4 of 4 passed/);
  assert.match(output.artifact.text,/2327 passed, 20 skipped, 0 failed/);
  assert.match(output.artifact.text,/Staging only/);
  assert.doesNotMatch(output.artifact.text,/Synthetic fixture/);
  assert.doesNotMatch(output.artifact.text,/all tests passed/);
  assert.equal(output.artifact.sha256,hash(output.artifact.text));
  assert.equal(output.source.proposalTextSha256,hash(synthetic.text));
});
for(const patch of [
  {finishReason:'length'}, {finishReason:undefined}, {status:'HOLD_UNKNOWN'}, {authority:'WRITE'},
  {reviewRequired:false},{sendAttempted:false},{text:''},{taskId:'0'.repeat(64)},
  {callerFacts:{...facts,testSkipped:-1}},{callerFacts:{...facts,stagingOnly:false}},
  {callerFacts:{...facts,testPassed:1}},{callerFacts:{...facts,extra:true}},
  {usage:{total_tokens:-1}}, {usage:{unknown:true}}, {scope:'PUBLIC_TEXT_SUMMARY'},
  {extra:'unexpected'},
]) {
  test(`synthetic receipt mutation refused: ${JSON.stringify(patch).slice(0,90)}`,()=>{
    const result=testReceipt({...synthetic,...patch});
    assert.equal(result.status,'HOLD_INVALID'); assert.equal(result.artifact,undefined);
  });
}
for(const patch of [{receiptSha256:'0'.repeat(64)},{decision:'HOLD'},{reviewerClaim:''},{reviewerClaim:'bad\nname'},{extra:true}]) {
  test(`synthetic review mutation refused: ${Object.keys(patch)}`,()=>{
    const result=testReceipt(synthetic,patch);
    assert.equal(result.status,'HOLD_INVALID');assert.equal(result.artifact,undefined);
  });
}
test('truncated or duplicate-key receipt bytes rejected even if caller matches digest',()=>{
  const source=bytes(synthetic);
  for(const altered of [source.subarray(0,source.length-4), Buffer.from(source.toString().replace('"authority":"NONE"','"authority":"NONE","authority":"NONE"'))]){
    assert.equal(reviewedSummary(altered,review(altered)).status,'HOLD_INVALID');
  }
});
test('UTF-8 BOM cannot be normalized into the source receipt',()=>{
  const altered=Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),bytes(synthetic)]);
  assert.equal(reviewedSummary(altered,review(altered)).status,'HOLD_INVALID');
});
test('actual CLI reads synthetic inputs and emits reviewed proposal or HOLD without writing files',()=>{
  const dir=mkdtempSync(join(tmpdir(),'wr-reviewed-'));
  try {
    const receipt=join(dir,'receipt.json'), approval=join(dir,'review.json'), source=bytes(synthetic);
    writeFileSync(receipt,source);writeFileSync(approval,JSON.stringify(review(source)));
    const entry=fileURLToPath(new URL('../core/workroom-reviewed-summary.mjs',import.meta.url));
    const run=()=>spawnSync(process.execPath,[entry,receipt,approval],{encoding:'utf8'});
    const good=run();assert.equal(good.status,0);assert.equal(JSON.parse(good.stdout).status,'REVIEWED_PROPOSAL');
    writeFileSync(approval,JSON.stringify({...review(source),decision:'HOLD'}));
    const bad=run();assert.equal(bad.status,2);assert.equal(JSON.parse(bad.stdout).status,'HOLD_INVALID');
  } finally {rmSync(dir,{recursive:true,force:true});}
});

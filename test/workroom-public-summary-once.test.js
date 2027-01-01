'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {runPublicSummaryOnce}=require('../core/workroom-public-summary-once');
const input={commit:'a'.repeat(40),jobsPassed:4,jobsTotal:4,testPassed:2349,testSkipped:20,testFailed:0,stagingOnly:true};
async function withTemp(fn){const d=fs.mkdtempSync(path.join(os.tmpdir(),'wr-summary-'));try{await fn(d);}finally{fs.rmSync(d,{recursive:true,force:true});}}
test('ambiguous timeout sends once and recovery cannot resend',()=>withTemp(async directory=>{
 let calls=0;const transport=async()=>{calls++;throw Error('timeout after send');};
 const a=await runPublicSummaryOnce({directory,input,transport});assert.equal(a.status,'HOLD_UNKNOWN');
 const b=await runPublicSummaryOnce({directory,input,transport});assert.equal(b.sendAttempted,false);assert.equal(calls,1);
}));
test('rate limit distinct, no retry, no tool access',()=>withTemp(async directory=>{
 let calls=0;const transport=async x=>{calls++;assert.equal(x.tools,undefined);assert.equal(x.stream,false);return {status:429};};
 assert.equal((await runPublicSummaryOnce({directory,input,transport})).status,'RATE_LIMITED');
 await runPublicSummaryOnce({directory,input,transport});assert.equal(calls,1);
}));
test('parallel duplicates invoke one transport and proposals have no authority',()=>withTemp(async directory=>{
 let calls=0;const transport=async()=>{calls++;await new Promise(r=>setTimeout(r,20));return {status:200,finishReason:'stop',text:'Public summary.'};};
 const out=await Promise.all([runPublicSummaryOnce({directory,input,transport}),runPublicSummaryOnce({directory,input,transport})]);
 assert.equal(calls,1);assert.equal(out.filter(x=>x.status==='TEXT_PROPOSED').length,1);assert.ok(out.every(x=>x.authority==='NONE'));assert.equal(out.find(x=>x.status==='TEXT_PROPOSED').reviewRequired,true);
}));
test('invalid/public-only schema rejected before transport',()=>withTemp(async directory=>{
 let calls=0;const transport=async()=>{calls++;};
 await assert.rejects(()=>runPublicSummaryOnce({directory,input:{...input,command:'invalid'},transport}));
 await assert.rejects(()=>runPublicSummaryOnce({directory,input:{...input,stagingOnly:false},transport}));
 assert.equal(calls,0);
}));
test('reserved dispatch with missing receipt is not replayed after restart',()=>withTemp(async directory=>{
 let calls=0;
 const transport=async()=>{calls++;return {status:200,finishReason:'stop',text:'one result'};};
 const first=await runPublicSummaryOnce({directory,input,transport});
 fs.unlinkSync(path.join(directory,first.taskId+'.receipt'));
 const resumed=await runPublicSummaryOnce({directory,input,transport});
 assert.equal(resumed.status,'HOLD_UNKNOWN_OR_RECORDED');assert.equal(resumed.sendAttempted,false);assert.equal(calls,1);
}));

test('exact typed caller facts and prompt distinguish jobs from test counts',()=>withTemp(async directory=>{
 let calls=0;const transport=async request=>{
  calls++;
  assert.equal(request.model,'openai/gpt-oss-120b');assert.equal(request.max_completion_tokens,512);assert.equal(request.stream,false);
  assert.equal(request.tools,undefined);assert.equal(request.messages.length,1);assert.equal(request.messages[0].role,'user');
  const expected='Summarize only these caller-provided public staging facts, without inventing anything. jobsPassed/jobsTotal are CI jobs, never tests. testPassed/testSkipped/testFailed are pytest test counts, separate from jobs; report all three explicitly. If any tests are skipped or failed, never say all tests passed. Staging only is not release, deployment or production approval; do not imply any of these. Proposed text only, pending independent review: '+JSON.stringify(input);
  assert.equal(request.messages[0].content,expected);
  return {status:200,finishReason:'stop',text:'4/4 CI jobs; pytest 2349 passed, 20 skipped, 0 failed. Staging only.'};
 };
 const result=await runPublicSummaryOnce({directory,input,transport});
 assert.equal(calls,1);assert.equal(result.status,'TEXT_PROPOSED');assert.equal(result.reviewRequired,true);
 assert.equal(result.scope,'PUBLIC_TEXT_SUMMARY_V2_CALLER_FACTS');assert.deepEqual(result.callerFacts,input);
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory,result.taskId+'.receipt'),'utf8')),result);
}));
test('ambiguous v1 input and invalid typed counts are refused before reservation or transport',()=>withTemp(async directory=>{
 let calls=0;const transport=async()=>{calls++;};
 const old={commit:input.commit,ciPassed:4,ciTotal:4,stagingOnly:true};
 for(const bad of [old,{...input,testSkipped:-1},{...input,testFailed:0.5},{...input,jobsPassed:5},{...input,testPassed:Infinity}]){
  await assert.rejects(()=>runPublicSummaryOnce({directory,input:bad,transport}));
 }
 assert.equal(calls,0);assert.deepEqual(fs.readdirSync(directory),[]);
}));
test('v1 equivalent history is not replayed or overwritten by typed v2 facts',()=>withTemp(async directory=>{
 let calls=0;const transport=async()=>{calls++;};
 const old={commit:input.commit,ciPassed:4,ciTotal:4,stagingOnly:true};
 const legacyTaskId=crypto.createHash('sha256').update(JSON.stringify(old)).digest('hex');
 const marker=path.join(directory,legacyTaskId+'.attempt'),receipt=path.join(directory,legacyTaskId+'.receipt');
 const oldMarker=JSON.stringify({taskId:legacyTaskId,state:'ATTEMPT_RESERVED'})+'\n';
 const oldReceipt=JSON.stringify({taskId:legacyTaskId,status:'TEXT_PROPOSED',text:'historical ambiguous summary',authority:'NONE',scope:'PUBLIC_TEXT_SUMMARY',sendAttempted:true})+'\n';
 fs.writeFileSync(marker,oldMarker);fs.writeFileSync(receipt,oldReceipt);
 const result=await runPublicSummaryOnce({directory,input,transport});
 assert.equal(result.status,'HOLD_UNKNOWN_OR_RECORDED');assert.equal(result.sendAttempted,false);assert.equal(result.legacyTaskId,legacyTaskId);
 assert.equal(calls,0);assert.equal(fs.readFileSync(marker,'utf8'),oldMarker);assert.equal(fs.readFileSync(receipt,'utf8'),oldReceipt);
 assert.equal(fs.readdirSync(directory).length,2);
}));

test('completion length, missing and unsupported finish reasons are HOLD, no text or replay',()=>withTemp(async directory=>{
 const cases=[
  {finishReason:'length',expected:'TRUNCATED'},
  {expected:'FINISH_REASON_NOT_STOP'},
  {finishReason:'tool_calls',expected:'FINISH_REASON_NOT_STOP'}
 ];
 for(let i=0;i<cases.length;i++){
  const {finishReason,expected}=cases[i],facts={...input,commit:String(i+1).repeat(40)};
  let calls=0;const transport=async()=>{calls++;return {status:200,finishReason,text:'Commit fragment',usage:{prompt_tokens:210,completion_tokens:512,total_tokens:722,completion_tokens_details:{reasoning_tokens:490}}};};
  const result=await runPublicSummaryOnce({directory,input:facts,transport});
  assert.equal(result.status,'HOLD_UNKNOWN');assert.equal(result.holdReason,expected);
  assert.equal(result.finishReason,finishReason);assert.equal(result.text,undefined);
  assert.equal(result.authority,'NONE');assert.equal(result.reviewRequired,undefined);
  assert.deepEqual(result.usage,{prompt_tokens:210,completion_tokens:512,total_tokens:722,completion_tokens_details:{reasoning_tokens:490}});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory,result.taskId+'.receipt'),'utf8')),result);
  assert.equal((await runPublicSummaryOnce({directory,input:facts,transport})).sendAttempted,false);
  assert.equal(calls,1);
 }
}));
test('explicit stop full text remains review-only and bounded usage is preserved',()=>withTemp(async directory=>{
 const result=await runPublicSummaryOnce({directory,input,transport:async request=>{
  assert.equal(request.max_completion_tokens,512);
  return {status:200,finishReason:'stop',text:'4 CI jobs; 2349 PASS, 20 skip, 0 fail. Staging only.',usage:{prompt_tokens:123,completion_tokens:200,total_tokens:323,completion_tokens_details:{reasoning_tokens:180,unrelated:'not kept'},unrelated:'not kept'}};
 }});
 assert.equal(result.status,'TEXT_PROPOSED');assert.equal(result.authority,'NONE');assert.equal(result.reviewRequired,true);
 assert.equal(result.finishReason,'stop');assert.deepEqual(result.usage,{prompt_tokens:123,completion_tokens:200,total_tokens:323,completion_tokens_details:{reasoning_tokens:180}});
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory,result.taskId+'.receipt'),'utf8')),result);
}));
test('invalid diagnostics are omitted from bounded receipt, not treated as stop',()=>withTemp(async directory=>{
 const result=await runPublicSummaryOnce({directory,input,transport:async()=>({status:200,finishReason:'x'.repeat(33),text:'fragment',usage:{prompt_tokens:-1,total_tokens:1000001,completion_tokens:0.1,completion_tokens_details:{reasoning_tokens:'1'},extra:'not kept'}})});
 assert.equal(result.status,'HOLD_UNKNOWN');assert.equal(result.finishReason,undefined);assert.equal(result.usage,undefined);
}));
test('historical v2 receipt with or without marker remains untouched after cap change',()=>withTemp(async directory=>{
 let calls=0;const transport=async()=>{calls++;};
 const taskId=crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
 const marker=path.join(directory,taskId+'.attempt'),receipt=path.join(directory,taskId+'.receipt');
 const oldMarker=JSON.stringify({taskId,state:'ATTEMPT_RESERVED'})+'\n';
 const oldReceipt=JSON.stringify({taskId,status:'TEXT_PROPOSED',text:'historic fragment',authority:'NONE',scope:'PUBLIC_TEXT_SUMMARY_V2_CALLER_FACTS',callerFacts:input,reviewRequired:true,sendAttempted:true})+'\n';
 fs.writeFileSync(marker,oldMarker);fs.writeFileSync(receipt,oldReceipt);
 for(const hasMarker of [true,false]){
  if(!hasMarker)fs.unlinkSync(marker);
  const result=await runPublicSummaryOnce({directory,input,transport});
  assert.equal(result.taskId,taskId);assert.equal(result.status,'HOLD_UNKNOWN_OR_RECORDED');assert.equal(result.sendAttempted,false);
  assert.equal(fs.readFileSync(receipt,'utf8'),oldReceipt);
  if(hasMarker)assert.equal(fs.readFileSync(marker,'utf8'),oldMarker);
  else assert.equal(fs.existsSync(marker),false);
 }
 assert.equal(calls,0);
}));

'use strict';
// One-shot admission guard for the narrow PUBLIC release-summary task.
// No model tool calls, command dispatch, source writes, or effect authority.
// A supplied transport must itself make at most one request, without redirect/retry.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const hex=/^[0-9a-f]{40}$/;
function facts(input){
 if(!input||Object.keys(input).sort().join(',')!=='commit,jobsPassed,jobsTotal,stagingOnly,testFailed,testPassed,testSkipped')throw Error('explicit public job and test facts only');
 const counts=[input.jobsPassed,input.jobsTotal,input.testPassed,input.testSkipped,input.testFailed];
 if(typeof input.commit!=='string'||!hex.test(input.commit)||counts.some(n=>!Number.isSafeInteger(n)||n<0)||input.jobsTotal<input.jobsPassed||input.jobsTotal>10000||input.testPassed+input.testSkipped+input.testFailed>1000000||input.stagingOnly!==true)throw Error('invalid public facts');
 return {commit:input.commit,jobsPassed:input.jobsPassed,jobsTotal:input.jobsTotal,testPassed:input.testPassed,testSkipped:input.testSkipped,testFailed:input.testFailed,stagingOnly:true};
}
function stable(input){return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');}
function exists(file){try{fs.lstatSync(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function flushDir(dir){const fd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function writeNew(file,record){const fd=fs.openSync(file,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(record)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
// Keep only bounded transport-reported diagnostics; they are not approval or billing proof.
function responseMeta(response){
 const meta={};
 if(typeof response?.finishReason==='string'&&/^[A-Za-z0-9_-]{1,32}$/.test(response.finishReason))meta.finishReason=response.finishReason;
 const usage={},bounded=n=>Number.isSafeInteger(n)&&n>=0&&n<=1000000;
 for(const key of ['prompt_tokens','completion_tokens','total_tokens'])if(bounded(response?.usage?.[key]))usage[key]=response.usage[key];
 const reasoning=response?.usage?.completion_tokens_details?.reasoning_tokens;
 if(bounded(reasoning))usage.completion_tokens_details={reasoning_tokens:reasoning};
 if(Object.keys(usage).length)meta.usage=usage;
 return meta;
}
async function runPublicSummaryOnce({directory,input,transport}){
 const data=facts(input),taskId=stable(data),marker=path.join(directory,taskId+'.attempt'),receipt=path.join(directory,taskId+'.receipt');
 // Keep the v2 identity stable across request-cap and finish-reason changes.
 const bare={taskId,authority:'NONE',scope:'PUBLIC_TEXT_SUMMARY_V2_CALLER_FACTS',callerFacts:data};
 // A matching v1 reservation or receipt is historical evidence, not permission to rerun.
 // Preserve both files untouched; callers can locate the old record by legacyTaskId.
 const legacyTaskId=stable({commit:data.commit,ciPassed:data.jobsPassed,ciTotal:data.jobsTotal,stagingOnly:true});
 if(exists(path.join(directory,legacyTaskId+'.attempt'))||exists(path.join(directory,legacyTaskId+'.receipt')))return {...bare,status:'HOLD_UNKNOWN_OR_RECORDED',legacyTaskId,sendAttempted:false};
 // Even a surviving receipt alone is evidence of a previous attempt.
 if(exists(receipt))return {...bare,status:'HOLD_UNKNOWN_OR_RECORDED',sendAttempted:false};
 try{writeNew(marker,{taskId,state:'ATTEMPT_RESERVED'});flushDir(directory);}
 catch(e){if(e.code!=='EEXIST')throw e;return {...bare,status:'HOLD_UNKNOWN_OR_RECORDED',sendAttempted:false};}
 // Mark first; after a crash no new dispatch is inferred from a missing response.
 let result;
 try{
  const request={model:'openai/gpt-oss-120b',messages:[{role:'user',content:'Summarize only these caller-provided public staging facts, without inventing anything. jobsPassed/jobsTotal are CI jobs, never tests. testPassed/testSkipped/testFailed are pytest test counts, separate from jobs; report all three explicitly. If any tests are skipped or failed, never say all tests passed. Staging only is not release, deployment or production approval; do not imply any of these. Proposed text only, pending independent review: '+JSON.stringify(data)}],max_completion_tokens:512,stream:false};
  const response=await transport(request);
  const meta=responseMeta(response);
  if(response?.status===429)result={...bare,...meta,status:'RATE_LIMITED',sendAttempted:true};
  else if(response?.status!==200)result={...bare,...meta,status:'HOLD_UNKNOWN',sendAttempted:true};
  else if(meta.finishReason!=='stop')result={...bare,...meta,status:'HOLD_UNKNOWN',holdReason:meta.finishReason==='length'?'TRUNCATED':'FINISH_REASON_NOT_STOP',sendAttempted:true};
  else if(typeof response.text!=='string'||!response.text.trim()||response.text.length>2000)result={...bare,...meta,status:'HOLD_UNKNOWN',sendAttempted:true};
  else result={...bare,...meta,status:'TEXT_PROPOSED',text:response.text,reviewRequired:true,sendAttempted:true};
 }catch{result={...bare,status:'HOLD_UNKNOWN',sendAttempted:true};}
 // A local persistence failure remains a blocker, never a reason to send again.
 writeNew(receipt,result);flushDir(directory);
 return result;
}
module.exports={runPublicSummaryOnce};

'use strict';
// An explicitly invoked, one-stage public release-note text provider. No tools,
// shell, code execution, network-selected endpoints, retries, or automatic
// multi-role dispatch. The room reservation is not a billing authorization.
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const https=require('node:https');
const {sha256}=require('./workroom-client');
const {runPublicStep}=require('./workroom-public-step');
const HOST='dashscope-intl.aliyuncs.com';
const PATH='/compatible-mode/v1/chat/completions';
const MODELS=new Set(['qwen3.5-flash','qwen4-max']);
const TIMEOUT=30000, MAX_BODY=32768, MAX_TOKENS=512;
const ROLE=new Set(['planner','writer','reviewer']);
const DEFAULT_KEY=()=>path.join(os.homedir(),'.config','workroom','alibaba.key');
function privateKey(file){
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const st=fs.fstatSync(fd);
  if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid?.()||(st.mode&0o777)!==0o600||st.size<12||st.size>512)
   throw Error('invalid private key');
  const buf=Buffer.alloc(513),n=fs.readSync(fd,buf,0,buf.length,0);
  const key=buf.subarray(0,n).toString('utf8').trim();
  // Model Studio workspace keys can include dots (sk-ws-...). Keep the
  // existing ASCII-only legacy form; dedicated sk-sp- plan keys belong to
  // a different API endpoint and must not be used with this adapter.
  const legacy=/^sk-[A-Za-z0-9_-]{10,500}$/i.test(key);
  const workspace=/^sk-ws-[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/i.test(key);
  if(n!==st.size||key.length<13||key.length>503||/^sk-sp-/i.test(key)||!(legacy||workspace))throw Error('invalid private key');
  return key;
 }finally{fs.closeSync(fd);}
}
// Local operator assertion, deliberately NOT proof of provider quota or $0
// billing. Require independent current console evidence before constructing it.
// One specific role, room, causal event and model. No implicit permission.
function quotaOK(q,{room,role,cause,model},now=Date.now()){
 return q&&q.region==='Singapore'&&q.model===model&&q.room===room&&q.role===role&&q.cause===cause&&
  q.freeQuotaOnly===true&&q.noPaidOverageConfirmed===true&&q.maxRequests===1&&
  Number.isSafeInteger(q.remainingTokens)&&q.remainingTokens>=10000&&
  Number.isSafeInteger(q.checkedAt)&&q.checkedAt<=now&&now-q.checkedAt<=300000&&
  Number.isSafeInteger(q.expiresAt)&&q.expiresAt>now+TIMEOUT;
}
const safeId=(s,key)=>typeof s==='string'&&/^[A-Za-z0-9._:-]{8,128}$/.test(s)&&!s.includes(key)&&!/^sk-/i.test(s)?s:null;
function completion({key,model,prompt,receipt}){
 const payload=Buffer.from(JSON.stringify({model,messages:[{role:'user',content:prompt}],stream:false,n:1,
  enable_thinking:false,max_completion_tokens:MAX_TOKENS}));
 return new Promise(resolve=>{
  let req,timer,done=false;
  const finish=value=>{if(done)return;done=true;clearTimeout(timer);resolve(value);};
  const unknown=()=>finish({status:receipt.httpStatus,finishReason:null});
  try{
   receipt.outboundAttempts=1;
   receipt.startedAt=new Date().toISOString();
   receipt.inputSha256=sha256(Buffer.from(prompt));
   req=https.request({hostname:HOST,port:443,path:PATH,method:'POST',agent:false,rejectUnauthorized:true,
    headers:{authorization:'Bearer '+key,'content-type':'application/json','content-length':payload.length,accept:'application/json'}},res=>{
    receipt.httpStatus=res.statusCode;
    receipt.auditRequestId=safeId(res.headers['x-request-id'],key)||safeId(res.headers['x-dashscope-request-id'],key);
    if(res.statusCode!==200){res.destroy();return unknown();} // no redirect or retry
    const chunks=[];let bytes=0;
    res.on('aborted',unknown);res.on('error',unknown);res.on('close',()=>{if(!res.complete)unknown();});
    res.on('data',d=>{bytes+=d.length;if(bytes>MAX_BODY){unknown();res.destroy();req.destroy();}else chunks.push(d);});
    res.on('end',()=>{
     if(done||!res.complete)return unknown();
     try{
      const raw=Buffer.concat(chunks),v=JSON.parse(raw.toString('utf8')),c=v.choices?.[0],u=v.usage;
      receipt.completionId=safeId(v.id,key);
      if(v.model!==model||!Array.isArray(v.choices)||v.choices.length!==1||c?.index!==0||
         c.finish_reason!=='stop'||c.message?.role!=='assistant'||typeof c.message.content!=='string'||
         !c.message.content.trim()||Buffer.byteLength(c.message.content)>4000||
         c.message.content.includes(key)||(c.message.tool_calls!=null&&(!Array.isArray(c.message.tool_calls)||c.message.tool_calls.length!==0))||
         c.message.function_call!=null||!u||
         !['prompt_tokens','completion_tokens','total_tokens'].every(k=>Number.isSafeInteger(u[k])&&u[k]>=0)||
         u.total_tokens!==u.prompt_tokens+u.completion_tokens||u.completion_tokens>MAX_TOKENS+10)return unknown();
      receipt.finishReason='stop';receipt.usage={input:u.prompt_tokens,output:u.completion_tokens,total:u.total_tokens};
      receipt.outputSha256=sha256(Buffer.from(c.message.content));finish({status:200,finishReason:'stop',text:c.message.content});
     }catch{unknown();}
    });
   });
   timer=setTimeout(()=>{unknown();req.destroy();},TIMEOUT);
   req.on('error',unknown);req.end(payload);
  }catch{unknown();req?.destroy();}
 });
}
async function runAlibabaPublicStep({port,room,role,token,cause,model,keyFile=DEFAULT_KEY(),quota}={}){
 const binding={room,role,cause,model};
 const report={authority:'NONE',scope:'PUBLIC_TEXT_ONLY',provider:'Alibaba Singapore',model:MODELS.has(model)?model:null,
  room:typeof room==='string'&&/^wr-[a-f0-9]{20}$/.test(room)?room:null,role:ROLE.has(role)?role:null,
  cause:typeof cause==='string'&&/^[A-Za-z0-9._:-]{8,128}$/.test(cause)&&!/^sk-/i.test(cause)?cause:null,
  outboundAttempts:0,billing:'UNVERIFIED',httpStatus:null};
 const refused=reason=>({status:'HOLD',reason,sendAttempted:false,providerReceipt:report,authority:'NONE'});
 if(!ROLE.has(role)||!MODELS.has(model)||typeof room!=='string'||!/^wr-[a-f0-9]{20}$/.test(room)||
    typeof cause!=='string'||!/^[A-Za-z0-9._:-]{8,128}$/.test(cause)||!quotaOK(quota,binding))return refused('QUOTA_OR_CONFIGURATION_UNVERIFIED');
 let key;try{key=privateKey(keyFile);}catch{return refused('KEY_UNAVAILABLE');}
 const result=await runPublicStep({port,room,role,token,expectedCause:cause,transport:async input=>{
  if(!quotaOK(quota,binding)||input.role!==role||input.maxCompletionTokens!==MAX_TOKENS||
     typeof input.prompt!=='string'||!input.prompt.startsWith('Public staging CI summary only.')||
     Buffer.byteLength(input.prompt)>8192||report.outboundAttempts!==0)return {status:null,finishReason:null};
  return completion({key,model,prompt:input.prompt,receipt:report});
 }});
 return {...result,sendAttempted:report.outboundAttempts===1,providerReceipt:report};
}
module.exports={runAlibabaPublicStep};

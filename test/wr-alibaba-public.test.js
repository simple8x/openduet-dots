'use strict';
process.env.OPENDUET_SANDBOX='off';
const test=require('node:test'),assert=require('node:assert/strict');
const D=require('../testlib/wr0-db');
const {OWNER,PIN,S}=D;
const W=require('../testlib/workroom'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const request={eventId:'public-request-01',payload:{facts:{jobsPassed:5,jobsTotal:5,testPassed:640,testSkipped:20,testFailed:0}}};
const tag='alibaba-public-doc-http',roomId=S.roomIdFor('room-'+tag+'-000001');
const tokens=Object.fromEntries(['plan','wri','rev'].map(role=>[role,'wrt_'+roomId+'_'+crypto.randomBytes(32).toString('hex')]));
function seed(dir){
 const dst=path.join(dir,'data','workroom');fs.mkdirSync(path.join(dir,'data'),{recursive:true,mode:0o700});S.provision(dst);
 const st=new S.WorkroomStore(dst,{limits:D.LIMITS});try{const e=D.roomEv(tag);for(const m of e.payload.members)m.tokenSha256=S.sha256(tokens[m.principal]);st.room(roomId).propose(e,OWNER);}finally{st.close();}
}
// Transport contract: replace only the outbound HTTPS socket with a loopback
// receiver. The Workroom server, database, reservation and HTTP RPC are real.
// No API key or provider request outside this lab.
const {runAlibabaPublicStep}=require('../core/workroom-alibaba-public');
const http=require('node:http'),https=require('node:https'),os=require('node:os');
for(const key of ['sk-fake_test_credential_12345','sk-ws-fake_test.public_sample_credential_12345'])test('Alibaba public step: '+(key.includes('.')?'workspace format':'legacy format')+', one wire request, result bound, no billing claim or resend',{skip:W.LAB_SKIP,timeout:90000},async t=>{
 const s=await W.labServer({beforeSpawn:seed});
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wr-ali-key-')),keyFile=path.join(dir,'alibaba.key');
 fs.writeFileSync(keyFile,key,{mode:0o600});
 const wire=[];
 const receiver=http.createServer((req,res)=>{
  let raw='';req.on('data',d=>raw+=d);req.on('end',()=>{
   wire.push({auth:req.headers.authorization,body:JSON.parse(raw)});
   res.setHeader('x-request-id','request-fixture-123');
   res.end(JSON.stringify({id:'chatcmpl-fixture123',model:'qwen4-max',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'{"style":"concise"}'}}],usage:{prompt_tokens:123,completion_tokens:7,total_tokens:130}}));
  });
 });
 await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve));
 t.mock.method(https,'request',(opts,cb)=>{
  assert.equal(opts.hostname,'dashscope-intl.aliyuncs.com');assert.equal(opts.path,'/compatible-mode/v1/chat/completions');assert.equal(opts.rejectUnauthorized,true);assert.equal(opts.agent,false);
  return http.request({...opts,hostname:'127.0.0.1',port:receiver.address().port},cb);
 });
 const url='/api/workroom/rooms/'+roomId;
 const input={port:s.port,room:roomId,role:'planner',token:tokens.plan,cause:request.eventId,model:'qwen4-max',keyFile};
 const quota={region:'Singapore',model:input.model,room:roomId,role:input.role,cause:input.cause,freeQuotaOnly:true,noPaidOverageConfirmed:true,maxRequests:1,remainingTokens:100000,checkedAt:Date.now(),expiresAt:Date.now()+600000};
 try{
  assert.equal((await s.req('POST',url+'/public-plan',{eventId:request.eventId,facts:request.payload.facts})).status,201);
  assert.equal((await runAlibabaPublicStep(input)).reason,'QUOTA_OR_CONFIGURATION_UNVERIFIED');
  fs.chmodSync(keyFile,0o644);assert.equal((await runAlibabaPublicStep({...input,quota})).reason,'KEY_UNAVAILABLE');fs.chmodSync(keyFile,0o600);
  assert.equal((await runAlibabaPublicStep({...input,quota:{...quota,role:'writer'}})).reason,'QUOTA_OR_CONFIGURATION_UNVERIFIED');
  assert.equal(wire.length,0);assert.equal((await W.roomState(s,roomId)).publicReservation,null);
  const out=await runAlibabaPublicStep({...input,quota});
  assert.equal(out.status,'PROPOSED');assert.equal(out.providerReceipt.outboundAttempts,1);
  assert.equal(out.providerReceipt.billing,'UNVERIFIED');assert.equal(out.providerReceipt.auditRequestId,'request-fixture-123');
  assert.equal(out.providerReceipt.outputSha256,S.sha256(Buffer.from('{"style":"concise"}')));
  assert.equal(out.providerReceipt.usage.total,130);assert.equal(wire.length,1);
  assert.equal(wire[0].auth,'Bearer '+key);
  assert.deepEqual(Object.keys(wire[0].body).sort(),['enable_thinking','max_completion_tokens','messages','model','n','stream']);
  assert.equal(wire[0].body.max_completion_tokens,512);assert.equal(wire[0].body.enable_thinking,false);
  assert.equal(JSON.stringify(out).includes(key),false);
  assert.equal((await W.roomState(s,roomId)).publicPlan.status,'PROPOSED');
  assert.equal((await runAlibabaPublicStep({...input,quota})).status,'HOLD');assert.equal(wire.length,1);
 } finally {await s.kill();receiver.close();fs.rmSync(dir,{recursive:true,force:true});}
});

for(const mode of ['rate','redirect','drop','stop-during'])test('Alibaba: '+mode+' ends stage, no retry or later role',{skip:W.LAB_SKIP,timeout:90000},async t=>{
 let s=await W.labServer({beforeSpawn:seed}),wire=0;
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wr-ali-err-')),keyFile=path.join(dir,'alibaba.key');
 fs.writeFileSync(keyFile,'sk-fake_test_credential_12345',{mode:0o600});
 const url='/api/workroom/rooms/'+roomId;
 const receiver=http.createServer(async(req,res)=>{
  req.resume();req.on('end',async()=>{
   wire++;
   if(mode==='rate'){res.writeHead(429);return res.end('rate');}
   if(mode==='redirect'){res.writeHead(302,{location:'https://example.invalid/'});return res.end();}
   if(mode==='drop')return req.socket.destroy();
   if(mode==='stop-during'){
    const stop=await s.req('POST',url+'/stop',{eventId:'public-stop-ali-01',reason:'operator'});assert.equal(stop.status,201);
   }
   res.end(JSON.stringify({id:'chatcmpl-fixture123',model:'qwen4-max',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'{"style":"concise"}'}}],usage:{prompt_tokens:123,completion_tokens:7,total_tokens:130}}));
  });
 });
 await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve));
 t.mock.method(https,'request',(opts,cb)=>http.request({...opts,hostname:'127.0.0.1',port:receiver.address().port},cb));
 const input=()=>({port:s.port,room:roomId,role:'planner',token:tokens.plan,cause:request.eventId,model:'qwen4-max',keyFile,
  quota:{region:'Singapore',model:'qwen4-max',room:roomId,role:'planner',cause:request.eventId,freeQuotaOnly:true,noPaidOverageConfirmed:true,maxRequests:1,remainingTokens:100000,checkedAt:Date.now(),expiresAt:Date.now()+600000}});
 try{
  assert.equal((await s.req('POST',url+'/public-plan',{eventId:request.eventId,facts:request.payload.facts})).status,201);
  const r=await runAlibabaPublicStep(input());assert.equal(r.status,'HOLD');assert.equal(wire,1);
  assert.equal(r.providerReceipt.outboundAttempts,1);
  assert.equal(r.reason,mode==='rate'?'RATE_LIMITED':mode==='stop-during'?'PUBLICATION_UNKNOWN':'OUTCOME_UNKNOWN');
  if(mode==='stop-during'){assert.equal(r.providerReceipt.httpStatus,200);assert.equal((await W.roomState(s,roomId)).stopped,true);}
  assert.equal((await W.roomState(s,roomId)).publicPlan.status,'REQUESTED');
  await s.kill();s=await W.labServer({dir:s.dir,noProvision:true});
  assert.equal((await runAlibabaPublicStep(input())).status,'HOLD');assert.equal(wire,1);
 }finally{await s.kill();receiver.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test('Alibaba: STOP observed after reservation before outbound boundary sends zero',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wr-ali-stop-')),keyFile=path.join(dir,'alibaba.key');
 fs.writeFileSync(keyFile,'sk-fake_test_credential_12345',{mode:0o600});
 let reserved=false,wire=0;
 const fixture=http.createServer((req,res)=>{
  req.resume();req.on('end',()=>{
   res.setHeader('content-type','application/json');
   if(req.method==='POST'&&req.url.endsWith('/public-starts')){
    reserved=true;res.writeHead(201);
    return res.end(JSON.stringify({status:'reserved',authority:'NONE',reservation:{cause:request.eventId,kind:'public-plan',fence:0,head:2}}));
   }
   res.end(JSON.stringify({authority:'NONE',paused:reserved,you:{role:'planner'},room:{room:roomId,stopped:reserved,
    fence:reserved?1:0,head:{seq:reserved?3:2,hash:'a'.repeat(64)},publicPlan:{authority:'NONE',status:'REQUESTED',
    requestId:request.eventId,facts:request.payload.facts},publicReservation:reserved?{cause:request.eventId,kind:'public-plan',authority:'NONE',status:'RESERVED_OUTCOME_UNKNOWN'}:null}}));
  });
 });
 await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
 t.mock.method(https,'request',()=>{wire++;throw Error('unexpected outbound');});
 try{
  const model='qwen4-max',role='planner',cause=request.eventId;
  const r=await runAlibabaPublicStep({port:fixture.address().port,room:roomId,role,token:tokens.plan,cause,model,keyFile,
   quota:{region:'Singapore',model,room:roomId,role,cause,freeQuotaOnly:true,noPaidOverageConfirmed:true,maxRequests:1,remainingTokens:100000,checkedAt:Date.now(),expiresAt:Date.now()+600000}});
  assert.equal(reserved,true);assert.equal(r.reason,'RESERVED_NOT_CURRENT');assert.equal(r.sendAttempted,false);assert.equal(wire,0);
 }finally{fixture.close();fs.rmSync(dir,{recursive:true,force:true});}
});

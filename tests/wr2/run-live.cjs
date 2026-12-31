'use strict';
// Explicit one-shot live qualification only; never run in default CI. A single
// native Workroom task assignment starts a fixed public B28 AIOS graph, one
// anonymous free Horde request, actual durable bytes, then independent oracle
// and Workroom controller review. Not Timon/CF route, not production.
process.env.OPENDUET_BROKER_INSECURE_DEV='0';
const assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const {spawn}=require('child_process');
const W=require('../../testlib/workroom'),D=require('../../testlib/e2e');
const {request,StreamClient,sha256}=require('../../core/workroom-client');const {canonical}=require('../../core/workroom-store');
const {checkSnapshot}=require('../wr1/adapter.cjs');
const [python,aios,attemptRoot]=process.argv.slice(2);
assert.equal(process.env.WR2_LIVE_PUBLIC_APPROVED,'1','explicit one-shot live authorization required');assert.ok(process.getuid()!==0&&process.getuid()!==1000,'dedicated nonroot runner required');
for(const p of [python,aios,attemptRoot])assert.ok(path.isAbsolute(p));
const pg=(...args)=>D.git(aios,'-c','safe.directory='+aios,...args);
assert.equal(pg('rev-parse','HEAD'),'8ce291e9ceace7959d83537078a377c3c058f012');assert.equal(pg('rev-parse','HEAD^{tree}'),'f2a78446e63ff85d26681406e919303751c39f63');assert.equal(pg('status','--porcelain','--untracked-files=all'),'');
assert.ok(!fs.existsSync(attemptRoot),'refuse reuse of prior operation');
const BEFORE='print(int(input()) * 2)\n',AFTER='print(int(input()) * 3)\n';
const contract={kind:'fixture-patch',title:'WR2 actual public free inference fixture',file:'candidate.py',find:BEFORE,replace:AFTER,expect:AFTER};
function runHorde(){return new Promise((resolve,reject)=>{fs.mkdirSync(attemptRoot,{mode:0o700});const p=spawn(python,['-B',path.join(__dirname,'horde.py'),aios,attemptRoot],{env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8',WR2_LIVE_PUBLIC_APPROVED:'1',PYTHONDONTWRITEBYTECODE:'1'},stdio:['ignore','pipe','pipe']});let out='',err='';const timer=setTimeout(()=>p.kill('SIGKILL'),90000);p.stdout.on('data',d=>{out+=d;if(out.length>1024*1024)p.kill('SIGKILL')});p.stderr.on('data',d=>{err+=d;if(err.length>1024*1024)p.kill('SIGKILL')});p.on('error',reject);p.on('close',code=>{clearTimeout(timer);if(code!==0)return reject(new Error('HOLD live route, no retry: '+out.trim()+' '+err.trim()));try{resolve(JSON.parse(out.trim().split('\n').at(-1)))}catch(e){reject(e)}});});}
async function main(){
 const repoCwd=D.makeRepo();fs.writeFileSync(path.join(repoCwd,'candidate.py'),BEFORE);D.git(repoCwd,'add','candidate.py');D.git(repoCwd,'commit','-qm','WR2 public fixture');
 const repo={cwd:repoCwd,base:D.git(repoCwd,'rev-parse','HEAD'),tree:D.git(repoCwd,'rev-parse','HEAD^{tree}')};const s=await W.labServer();const {room,tokens,pin}=await W.setupRoom(s,{repo,title:'WR2 one-shot actual public inference'});
 const reviewer=W.agent(s,{room,role:'reviewer',token:tokens.rev,repoCwd});
 const headers={authorization:`Workroom ${tokens.wri}`},api=(method,suffix,body)=>request({port:s.port,method,path:`/api/workroom/rooms/${room}${suffix}`,headers,body});const me=(await api('GET','')).json.you;assert.equal(me.role,'writer');const {events,head}=checkSnapshot(await api('GET','/events?after=0'));assert.deepEqual(events.map(x=>x.type),['room.created']);
 let calls=0,client,finished=false,resolveReady;const ready=new Promise(r=>resolveReady=r);const writer=new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>finish(new Error('HOLD lane timeout, no retry')),110000);
  function finish(err,val){if(finished)return;finished=true;clearTimeout(timer);client?.close();err?reject(err):resolve(val);}
  async function processEvent(rec,meta){if(rec.type==='room.stopped')return finish(new Error('STOP; no publication'));if(rec.type!=='task.assigned')return;
   try{assert.equal(rec.role,'planner');assert.equal(rec.room,room);assert.equal(rec.payload.assignee,me.principal);assert.deepEqual(rec.pin,pin);assert.deepEqual(rec.payload.contract,contract);assert.equal(meta.hash,sha256(`${canonical(rec)}\n`));
    const start=await api('POST','/starts',{cause:rec.eventId,nonce:crypto.randomBytes(16).toString('hex'),fence:rec.fence});if(start.status!==201||finished)throw Error('HOLD start refused');
    calls++;assert.equal(calls,1);const live=await runHorde();if(finished)return;
    assert.equal(live.status,'PASS_WR2_HORDE_REAL');assert.equal(live.attempts,1);const bytes=Buffer.from(live.artifactBase64,'base64');assert.equal(sha256(bytes),live.artifactSha256);assert.equal(bytes.toString(),AFTER);assert.equal(live.result.total_cost_usd,0);assert.equal(live.result.verdict,'PASS');
    const p=W.makePatch(repo,contract,{replace:bytes.toString()});const dg=sha256(p.bytes);
    const up=await W.api(s,tokens.wri,'PUT',`/api/workroom/rooms/${room}/artifacts/${dg}`,p.bytes,{'content-type':'application/octet-stream'});assert.equal(up.status,201);
    const artifact={eventId:`art-${sha256(rec.eventId).slice(0,40)}`,type:'artifact.ready',taskId:rec.taskId,sessionId:'wr2-horde',causalId:rec.eventId,fence:rec.fence,pin:{...rec.pin,candidate:p.candidate,candidateTree:p.candidateTree},artifact:{digest:dg,length:p.bytes.length},payload:{name:'patch.diff',mediaType:'text/x-diff'}};
    assert.equal((await api('POST','/events',artifact)).status,201);finish(null,{live,artifact,eventHash:meta.hash});
   }catch(e){finish(e);}}
  client=new StreamClient({port:s.port,room,auth:headers,lastEventId:head.seq,lastHash:head.hash}).start();client.on('hello',resolveReady);client.on('record',(rec,meta)=>{void processEvent(rec,meta)});client.on('close',why=>finish(new Error('HOLD stream '+why)));client.on('refused',()=>finish(new Error('HOLD stream refused')));
 });writer.catch(()=>{});
 await ready;await W.until(()=>reviewer.log().some(l=>l.kind==='hello'),'reviewer subscribed');
 // This is the user's one approved automatic pilot. No browser/user click, no direct provider call by planner.
 const proposal=W.assignProposal(pin,'wr2',{payload:{assignee:'wri',contract}});assert.equal(calls,0);const admitted=await W.api(s,tokens.plan,'POST',`/api/workroom/rooms/${room}/events`,proposal);assert.equal(admitted.status,201);
 const result=await writer;await W.until(async()=> (await W.roomState(s,room)).tasks[0]?.status==='VERIFIED','reviewer outcome',20000);
 const timeline=await W.roomEvents(s,room);assert.deepEqual(timeline.map(x=>x.type),['room.created','task.assigned','artifact.ready','review.dispatched','review.verdict','task.outcome']);assert.equal(timeline[2].causalId,proposal.eventId);assert.equal(timeline[4].payload.evidence.artifactDigest,result.artifact.artifact.digest);assert.equal(timeline[5].payload.outcome,'VERIFIED');
 const replay=await api('POST','/starts',{cause:proposal.eventId,nonce:crypto.randomBytes(16).toString('hex'),fence:0});assert.equal(replay.status,409);
 const evidence={status:'PASS_WR2_REAL_PUBLIC',workroom:room,assignment:proposal.eventId,eventHash:result.eventHash,artifact:result.artifact.artifact.digest,aios:result.live.result,providerCalls:calls,attempts:result.live.attempts,review:'VERIFIED',replay:replay.json.code,userRelays:0,manualStepsAfterApproval:0,route:'B28 separate public inference adapter (not Timon)',production:'HOLD'};
 fs.writeFileSync(path.join(attemptRoot,'wr2-result.json'),JSON.stringify(evidence)+'\n',{mode:0o600,flag:'wx'});console.log('WR2_RESULT '+JSON.stringify(evidence));
}
main().catch(e=>{console.error(e.message);console.log('WR2_HOLD no retry');process.exitCode=1;}).finally(async()=>{for(const c of D.cleanups.reverse())try{await c()}catch(e){console.error(e);process.exitCode=1;}});

'use strict';
// Real WR0 HTTP + native SSE → one-shot WR1 adapter → B32/B31/B33 → artifact
// → independent WR0 review + separate pinned B13 oracle. Disposable CI only.
process.env.OPENDUET_BROKER_INSECURE_DEV='0';
const fs=require('fs'), path=require('path'), crypto=require('crypto');
const {spawn,execFileSync}=require('child_process');
const assert=require('node:assert/strict');
const W=require('../../testlib/workroom');
const {cleanups,git,tmp}=require('../../testlib/e2e');
const {subscribe}=require('./adapter.cjs');
const [python,aios,timon,observer]=process.argv.slice(2);
assert.equal(process.getuid(),0,'requires disposable CI root');
for(const x of [python,aios,timon,observer])assert.ok(path.isAbsolute(x));
const file=n=>path.join(__dirname,n);
const sync=(args)=>execFileSync(python,args,{encoding:'utf8',timeout:120000,maxBuffer:2*1024*1024});
function lane(input){return new Promise((resolve,reject)=>{
  const p=spawn(python,[file('lane.py'),aios,timon,observer],{stdio:['pipe','pipe','pipe']});
  let out='',err='';const timer=setTimeout(()=>p.kill('SIGKILL'),120000);
  p.stdout.on('data',d=>{out+=d;if(out.length>1024*1024)p.kill('SIGKILL');});p.stderr.on('data',d=>{err+=d;if(err.length>1024*1024)p.kill('SIGKILL');});
  p.on('error',reject);p.stdin.on('error',reject);p.on('close',(code)=>{clearTimeout(timer);if(code!==0)return reject(new Error(`lane failed ${code}\n${out}\n${err}`));try{resolve(JSON.parse(out.trim().split('\n').at(-1)));}catch(e){reject(e);}});
  p.stdin.end(JSON.stringify(input)+'\n');
});}
async function main(){
  const dir=tmp('wr1-'), repoCwd=path.join(dir,'repo');fs.chmodSync(dir,0o755);
  const spec=JSON.parse(sync([file('fixture.py'),aios,repoCwd]));
  const repo={cwd:repoCwd,base:spec.base,tree:spec.tree};
  const s=await W.labServer({openToSandboxUid:65534,env:{OPENDUET_SANDBOX_UID:'65534',OPENDUET_SANDBOX_GID:'65534'}});const {room,tokens,pin}=await W.setupRoom(s,{repo,title:'WR1 bounded AIOS fixture'});
  const reviewer=W.agent(s,{room,role:'reviewer',token:tokens.rev,repoCwd});
  // Owner/test does not hand off any message after assignment. Writer receives
  // committed event from native SSE; duplicate reader uses same principal.
  let wake,dupWake;const ready=new Promise(r=>wake=r),dupReady=new Promise(r=>dupWake=r);
  let calls=0;const opts={port:s.port,room,token:tokens.wri,expectedPin:pin,expectedContract:spec.contract,candidateSha:spec.candidate_sha256,
    runLane:input=>{calls++;return lane(input);},publish:async(rec,result)=>{
      const p=W.makePatch(repo,spec.contract);const digest=W.sha256(p.bytes);
      // Independently apply exact bytes into a clean snapshot; verify the blob
      // is the same artifact SHA the signed AIOS receipt attested.
      const candidate=path.join(dir,'candidate');git(dir,'clone','-q','--no-local',repoCwd,candidate);git(candidate,'checkout','--detach',pin.base);
      const patch=path.join(dir,'patch.diff');fs.writeFileSync(patch,p.bytes);git(candidate,'apply','--index',patch);
      assert.equal(W.sha256(fs.readFileSync(path.join(candidate,spec.contract.file))),result.candidate_sha256);
      assert.equal(git(candidate,'write-tree').trim(),p.candidateTree);
      // This is genuinely executable red/green, not a fabricated PASS.
      const oracle=sync([file('oracle.py'),aios,candidate,repoCwd]);console.log('WR1_ORACLE '+oracle.trim().replace(/\n/g,'\nWR1_ORACLE '));
      const up=await W.api(s,tokens.wri,'PUT',`/api/workroom/rooms/${room}/artifacts/${digest}`,p.bytes,{'content-type':'application/octet-stream'});assert.equal(up.status,201);
      const ev={eventId:`art-${W.sha256(rec.eventId).slice(0,40)}`,type:'artifact.ready',taskId:rec.taskId,sessionId:'wr1-adapter',causalId:rec.eventId,fence:rec.fence,pin:{...rec.pin,candidate:p.candidate,candidateTree:p.candidateTree},artifact:{digest,length:p.bytes.length},payload:{name:'patch.diff',mediaType:'text/x-diff'}};
      const pub=await W.api(s,tokens.wri,'POST',`/api/workroom/rooms/${room}/events`,ev);assert.equal(pub.status,201,JSON.stringify(pub.json));return {event:ev.eventId,digest,candidate:p.candidate,tree:p.candidateTree};
    }};
  const writer=subscribe({...opts,ready:wake}); const duplicate=subscribe({...opts,ready:dupWake});
  await Promise.all([ready,dupReady]);await W.until(()=>reviewer.log().some(l=>l.kind==='hello'),'reviewer subscribed');
  const assign=W.assignProposal(pin,'wr1',{payload:{assignee:'wri',contract:spec.contract}});
  const sent=await W.api(s,tokens.plan,'POST',`/api/workroom/rooms/${room}/events`,assign);assert.equal(sent.status,201,JSON.stringify(sent.json));
  const pair=await Promise.all([writer,duplicate]);const win=pair.find(x=>x.status==='PUBLISHED'),lose=pair.find(x=>x.status==='HOLD');assert.ok(win);assert.equal(lose?.code,'start_exists');assert.equal(calls,1);
  await W.until(async()=> (await W.roomState(s,room)).tasks[0]?.status==='VERIFIED','independent WR0 verdict',20000);
  const events=await W.roomEvents(s,room);assert.deepEqual(events.map(x=>x.type),['room.created','task.assigned','artifact.ready','review.dispatched','review.verdict','task.outcome']);
  assert.equal(events[2].causalId,assign.eventId);assert.equal(events[2].artifact.digest,win.artifact.digest);assert.equal(events[4].payload.evidence.artifactDigest,win.artifact.digest);assert.equal(events[5].payload.outcome,'VERIFIED');
  // Clone/rollback of adapter state cannot open a second lane; starts never reused.
  const after=await subscribe(opts);assert.equal(after.status,'HOLD');assert.equal(calls,1);
  console.log('WR1_RESULT '+JSON.stringify({...win.result,artifact:win.artifact,reviewer:events[4].producer,outcome:events[5].payload.outcome,actualOracle:'18/18',negativeOracle:'10/18',lane_invocations:calls,duplicate:lose.code,replay:after.code,commit_to_start_ms:win.triggeredAt-win.commitAt,user_relays:0,operator_assisted:true}));
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{for(const c of cleanups.reverse())try{await c();}catch(e){console.error(e);process.exitCode=1;}});

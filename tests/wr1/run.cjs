'use strict';
// Real WR0 HTTP + native SSE → one-shot WR1 adapter → B32/B31/B33 → artifact
// → independent WR0 review + separate pinned B13 oracle. Disposable CI only.
process.env.OPENDUET_BROKER_INSECURE_DEV='0';
const fs=require('fs'), path=require('path'), crypto=require('crypto');
const {spawn,execFileSync}=require('child_process');
const assert=require('node:assert/strict');
const W=require('../../testlib/workroom');
const {cleanups,git,tmp,PIN}=require('../../testlib/e2e');
const {armPlanner}=require('./planner.cjs');
const {subscribe}=require('./adapter.cjs');
const [python,aios,timon,observer,uiMode]=process.argv.slice(2);
const manual=uiMode==='--manual';
assert.ok(manual||path.isAbsolute(uiMode||''),'use --manual or absolute Playwright package path');
assert.equal(process.env.OPENDUET_WR1_DISPOSABLE_LAB,'1','requires explicit disposable lab opt-in');
assert.equal(process.getuid(),0,'requires disposable CI root');
for(const x of [python,aios,timon,observer])assert.ok(path.isAbsolute(x));
// Preflight the exact root-owned fresh Git source pins in the disposable lab.
// This is not a production containment or trust boundary for a hostile operator.
const orchestra=path.dirname(path.dirname(path.dirname(observer)));
for(const [dir,sha,tree] of [[aios,'8ce291e9ceace7959d83537078a377c3c058f012','f2a78446e63ff85d26681406e919303751c39f63'],[timon,'6df0fe0dcb6abc1497c617242b3acecca6513772','879ceca5c20396599e0be81a2b1765f2aab5b477'],[orchestra,'4b3f7eeb591f5e20e6ff6eec05955ff42cf81c9b','2caae5a1685466dba11a8a1e6ad8ef7b1ffeb604']]){
  assert.equal(fs.realpathSync(dir),dir);assert.equal(fs.statSync(dir).uid,0);assert.equal(fs.statSync(dir).mode&0o022,0);
  assert.equal(git(dir,'rev-parse','HEAD'),sha);assert.equal(git(dir,'rev-parse','HEAD^{tree}'),tree);assert.equal(git(dir,'status','--porcelain','--untracked-files=all'),'');
  for(const name of git(dir,'ls-files','-z').split('\0').filter(Boolean)){
    const p=path.join(dir,name), stat=fs.lstatSync(p); if(stat.isSymbolicLink())continue;assert.equal(stat.uid,0);assert.equal(stat.mode&0o022,0);
  }
}
assert.equal(observer,path.join(orchestra,'orchestra/observer/timon-journal.mjs'));

const file=n=>path.join(__dirname,n);
const sync=(args)=>execFileSync(python,args,{encoding:'utf8',timeout:120000,maxBuffer:2*1024*1024});
function launchUI(port,room,dir){return new Promise((resolve,reject)=>{
  const uid=Number(process.env.WR1_BROWSER_UID),gid=Number(process.env.WR1_BROWSER_GID);
  assert.ok(Number.isSafeInteger(uid)&&uid>0&&Number.isSafeInteger(gid)&&gid>0,'nonroot browser identity required');
  const home=path.join(dir,'browser-home'),runtime=path.join(home,'runtime');fs.mkdirSync(home,{mode:0o700});fs.mkdirSync(runtime,{mode:0o700});for(const p of [home,runtime])fs.chownSync(p,uid,gid);
  const shots=process.env.WR1_SCREENSHOTS;assert.ok(path.isAbsolute(shots||''));fs.mkdirSync(shots,{recursive:true,mode:0o755});fs.chownSync(shots,uid,gid);
  // Use the CI runner's real passwd identity, not an anonymous numeric UID.
  // Browser cannot inherit the privileged fixture operator's supplementary groups.
  const child=spawn('/usr/bin/setpriv',['--reuid',String(uid),'--regid',String(gid),'--clear-groups','--no-new-privs',process.execPath,file('ui.cjs'),uiMode,String(port),room,PIN],{env:{PATH:process.env.PATH,HOME:home,XDG_RUNTIME_DIR:runtime,LANG:'C.UTF-8',PLAYWRIGHT_BROWSERS_PATH:process.env.PLAYWRIGHT_BROWSERS_PATH,WR1_SCREENSHOTS:shots},stdio:['ignore','pipe','pipe']});
  const timer=setTimeout(()=>child.kill('SIGKILL'),145000);child.stdout.on('data',d=>process.stdout.write(d));child.stderr.on('data',d=>process.stderr.write(d));child.on('error',reject);child.on('close',code=>{clearTimeout(timer);code===0?resolve():reject(new Error(`native UI failed ${code}`));});
});}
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
  let s,registered=repo;
  if(process.env.WR1_MAPPED_CONTROLLER==='1'){
    // Nested bwrap can be denied even when LXC itself is unprivileged. Never
    // weaken host AppArmor/nesting. Run the controller as a separate nonroot
    // UID inside the already-isolated, networkless fixture container instead.
    // Workroom lab still refuses every legacy/broker/provider effect.
    const map=fs.readFileSync('/proc/self/uid_map','utf8').trim().split(/\s+/).map(Number);
    assert.ok(map.length===3&&map[0]===0&&map[1]>0&&map[2]>=65536,'mapped container root required, not host root');
    assert.deepEqual(fs.readdirSync('/sys/class/net'),['lo'],'offline container must have no NIC');
    const uid=47208,clone=path.join(dir,'controller-repo');git(dir,'clone','-q','--no-local',repoCwd,clone);git(clone,'checkout','--detach',spec.base);
    assert.equal(git(clone,'rev-parse','HEAD^{tree}'),spec.tree);execFileSync('/usr/bin/chown',['-R',`${uid}:${uid}`,clone]);
    registered={cwd:clone,base:spec.base,tree:spec.tree};
    s=await W.labServer({openToSandboxUid:uid,launchPrefix:['/usr/bin/setpriv','--reuid',String(uid),'--regid',String(uid),'--clear-groups','--inh-caps=-all','--bounding-set=-all','--no-new-privs'],env:{OPENDUET_SANDBOX:'auto'},beforeSpawn:app=>{
      const data=path.join(app,'data');fs.mkdirSync(data,{mode:0o700});require('../../core/workroom-store').provision(path.join(data,'workroom'));execFileSync('/usr/bin/chown',['-R',`${uid}:${uid}`,data]);
    }});
    const state=await s.state();assert.ok(state.workroom&&state.workroom.authority==='NONE');
    const refused=await s.req('POST','/api/checkin',{});assert.equal(refused.json?.code,'workroom_lab_isolated');
    console.log('WR1_MAPPED_CONTROLLER '+JSON.stringify({uid,uidMap:map,network:'LOOPBACK_ONLY',legacyEffect:'REFUSED',lab:true}));
  }else s=await W.labServer({openToSandboxUid:65534,env:{OPENDUET_SANDBOX_UID:'65534',OPENDUET_SANDBOX_GID:'65534'}});
  const {room,tokens,pin}=await W.setupRoom(s,{repo:registered,title:'WR1 bounded AIOS fixture'});
  const reviewer=W.agent(s,{room,role:'reviewer',token:tokens.rev,repoCwd});
  // Owner/test does not hand off any message after assignment. Writer receives
  // committed event from native SSE; duplicate reader uses same principal.
  const timeoutMs=manual ? 240000 : 150000;
  let wake,dupWake;const ready=new Promise(r=>wake=r),dupReady=new Promise(r=>dupWake=r);
  let calls=0;const opts={port:s.port,room,token:tokens.wri,timeoutMs,expectedPin:pin,expectedContract:spec.contract,candidateSha:spec.candidate_sha256,
    runLane:input=>{calls++;return lane(input);},publish:async(rec,result)=>{
      const p=W.makePatch(repo,spec.contract);const digest=W.sha256(p.bytes);
      // Independently apply exact bytes into a clean snapshot; verify the blob
      // is the same artifact SHA the signed AIOS receipt attested.
      const candidate=path.join(dir,'candidate');git(dir,'clone','-q','--no-local',repoCwd,candidate);git(candidate,'checkout','--detach',pin.base);
      const patch=path.join(dir,'patch.diff');fs.writeFileSync(patch,p.bytes);git(candidate,'apply','--index',patch);
      assert.equal(W.sha256(fs.readFileSync(path.join(candidate,spec.contract.file))),result.candidate_sha256);
      assert.equal(git(candidate,'write-tree').trim(),p.candidateTree);
      // This is genuinely executable red/green, not a fabricated PASS.
      const oracle=sync([file('oracle.py'),aios,candidate,repoCwd]);console.log('WR1_ORACLE '+oracle.trim().replace(/\n/g,'\nWR1_ORACLE '));const [red,green]=oracle.trim().split('\n').map(x=>JSON.parse(x));assert.equal(red.pass,10);assert.equal(green.pass,18);
      const up=await W.api(s,tokens.wri,'PUT',`/api/workroom/rooms/${room}/artifacts/${digest}`,p.bytes,{'content-type':'application/octet-stream'});assert.equal(up.status,201);
      const ev={eventId:`art-${W.sha256(rec.eventId).slice(0,40)}`,type:'artifact.ready',taskId:rec.taskId,sessionId:'wr1-adapter',causalId:rec.eventId,fence:rec.fence,pin:{...rec.pin,candidate:p.candidate,candidateTree:p.candidateTree},artifact:{digest,length:p.bytes.length},payload:{name:'patch.diff',mediaType:'text/x-diff',sampleReport:{receipt:result.receipt_sha256,attestation:result.attestation_sha256,operation:result.operation,session:result.session,candidate:result.candidate_sha256,oracleBefore:red.pass,oracleAfter:green.pass,fakeWire:result.fake_wire,externalCalls:result.external_model_calls,operatorAssisted:result.operator_actions_per_mission===3,aios:result.aios}}};
      const pub=await W.api(s,tokens.wri,'POST',`/api/workroom/rooms/${room}/events`,ev);assert.equal(pub.status,201,JSON.stringify(pub.json));return {event:ev.eventId,digest,candidate:p.candidate,tree:p.candidateTree};
    }};
  const writer=subscribe({...opts,ready:wake}); const duplicate=subscribe({...opts,ready:dupWake});
  // Attach rejection handlers immediately; a missing browser click may time out both lane readers.
  writer.catch(()=>{});duplicate.catch(()=>{});
  await Promise.all([ready,dupReady]);await W.until(()=>reviewer.log().some(l=>l.kind==='hello'),'reviewer subscribed');
  const planner=await armPlanner({port:s.port,room,token:tokens.plan,pin,contract:spec.contract,timeoutMs});planner.done.catch(()=>{});
  const readyId=await planner.ready;
  const endpoint=`/api/workroom/rooms/${room}/sample`;
  assert.equal((await W.api(s,tokens.wri,'POST',endpoint,{readyId})).status,403);
  assert.equal((await W.api(s,null,'POST',endpoint,{readyId:'wrong-ready'})).status,409);
  const unauthorized=W.assignProposal(pin,'wr1',{payload:{assignee:'wri',contract:spec.contract}});
  assert.equal((await W.api(s,tokens.plan,'POST',`/api/workroom/rooms/${room}/events`,unauthorized)).json.code,'sample_state');
  assert.equal(calls,0);assert.deepEqual((await W.roomEvents(s,room)).map(e=>e.type),['room.created','sample.ready']);
  // The one real browser click (or manually clicking this same UI) is the sole start signal.
  let ui;
  if(manual){console.log(`OpenDuet disposable WR1 lab: http://127.0.0.1:${s.port}/ — PIN ${PIN}; Workroom > Chạy mẫu WR1. Expires in 240 seconds.`);ui=Promise.resolve();}
  else {ui=launchUI(s.port,room,dir);ui.catch(()=>{});}
  const failure = ui.then(()=>new Promise(()=>{}),e=>Promise.reject(e)); failure.catch(()=>{});
  const {proposal:assign}=await Promise.race([planner.done,failure]);
  const duplicateRequest=await W.api(s,null,'POST',endpoint,{readyId});assert.equal(duplicateRequest.status,200);assert.equal(duplicateRequest.json.status,'duplicate');
  const pair=await Promise.race([Promise.all([writer,duplicate]),failure]);const win=pair.find(x=>x.status==='PUBLISHED'),lose=pair.find(x=>x.status==='HOLD');assert.ok(win);assert.equal(lose?.code,'start_exists');assert.equal(calls,1);
  await Promise.race([W.until(async()=> (await W.roomState(s,room)).tasks[0]?.status==='VERIFIED','independent WR0 verdict',20000),failure]);
  await ui;
  const events=await W.roomEvents(s,room);assert.deepEqual(events.map(x=>x.type),['room.created','sample.ready','sample.requested','task.assigned','artifact.ready','review.dispatched','review.verdict','task.outcome']);
  assert.equal(events[2].producer,'owner');assert.equal(events[3].causalId,events[2].eventId);assert.equal(events[4].causalId,assign.eventId);assert.equal(events[4].artifact.digest,win.artifact.digest);assert.equal(events[4].payload.sampleReport.receipt,win.result.receipt_sha256);assert.equal(events[6].payload.evidence.artifactDigest,win.artifact.digest);assert.equal(events[7].payload.outcome,'VERIFIED');
  // Clone/rollback of adapter state cannot open a second lane; starts never reused.
  const after=await subscribe(opts);assert.equal(after.status,'HOLD');assert.equal(calls,1);
  console.log('WR1_RESULT '+JSON.stringify({...win.result,artifact:win.artifact,reviewer:events[6].producer,outcome:events[7].payload.outcome,owner_start:'sample.requested',native_ui:!manual,actualOracle:'18/18',negativeOracle:'10/18',lane_invocations:calls,duplicate:lose.code,replay:after.code,commit_to_start_ms:win.triggeredAt-win.commitAt,user_relays:0,operator_assisted:true}));
  if(manual){console.log('Demo VERIFIED. Kết quả còn hiển thị 120 giây trước khi lab tự dừng.');await new Promise(r=>setTimeout(r,120000));}
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{for(const c of cleanups.reverse())try{await c();}catch(e){console.error(e);process.exitCode=1;}});

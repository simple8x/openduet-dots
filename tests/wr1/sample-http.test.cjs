'use strict';
// Real loopback HTTP and SSE without depending on Git's protected executable in the
// local cloud: provision the pinned room fixture before the server starts.
process.env.OPENDUET_BROKER_INSECURE_DEV='0';process.env.OPENDUET_SANDBOX='off';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path');
const W=require('../../testlib/workroom'),D=require('../../testlib/wr0-db'),{armPlanner}=require('./planner.cjs');
const contract=require('./sample-contract.json');const pin={...D.PIN,base:'6cb36527fda2b25b1af6b6415935b8a17b7569aa',tree:'63b4318928cc8f9bf5980831fc5598750b7e840f'};
const tag='samplehttp',room=D.S.roomIdFor(D.roomEv(tag).eventId),tokens={plan:'wrt_'+room+'_'+'a'.repeat(64),wri:'wrt_'+room+'_'+'b'.repeat(64),rev:'wrt_'+room+'_'+'c'.repeat(64)};
function seed(dir){const dst=path.join(dir,'data','workroom');fs.mkdirSync(path.join(dir,'data'),{recursive:true,mode:0o700});D.S.provision(dst);const store=new D.S.WorkroomStore(dst,{limits:D.LIMITS});try{const p=D.roomEv(tag);p.pin=pin;p.payload.members=p.payload.members.map(m=>({...m,tokenSha256:D.S.sha256(tokens[m.principal])}));store.room(room).propose(p,D.OWNER);}finally{store.close();}}
test('WR1 HTTP owner-only one-shot click event wakes real SSE planner; no assignment before request', {skip:D.SKIP,timeout:30000},async()=>{
 const s=await W.labServer({beforeSpawn:seed});const planner=await armPlanner({port:s.port,room,token:tokens.plan,pin,contract,timeoutMs:5000});planner.done.catch(()=>{});
 try{const readyId=await planner.ready;const url=`/api/workroom/rooms/${room}/sample`;
 assert.equal((await W.roomEvents(s,room)).length,2);assert.equal((await W.api(s,tokens.wri,'POST',url,{readyId})).status,403);assert.equal((await W.api(s,null,'POST',url,{readyId:'wrong'})).status,409);
 const r=await W.api(s,null,'POST',url,{readyId});assert.equal(r.status,201);assert.equal((await W.api(s,null,'POST',url,{readyId})).json.status,'duplicate');
 const result=await planner.done;assert.equal(result.proposal.causalId,r.json.receipt.eventId);assert.deepEqual((await W.roomEvents(s,room)).map(e=>e.type),['room.created','sample.ready','sample.requested','task.assigned']);
 }finally{await s.kill();}
});

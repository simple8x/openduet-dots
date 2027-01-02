'use strict';
process.env.OPENDUET_SANDBOX='off';
const test=require('node:test'), assert=require('node:assert/strict');
const D=require('../testlib/wr0-db');
const {OWNER,PLAN,WRI,PIN,setup,STOP}=D;
const request={eventId:'public-request-01',type:'public-plan.requested',taskId:null,sessionId:null,causalId:null,fence:0,pin:PIN,artifact:null,payload:{kind:'public-release-summary',facts:{jobsPassed:5,jobsTotal:5,testPassed:614,testSkipped:18,testFailed:0}}};
const plan={eventId:'public-proposal-01',type:'public-plan.proposed',taskId:null,sessionId:null,causalId:request.eventId,fence:0,pin:PIN,artifact:null,payload:{kind:'public-release-summary',sections:['scope','ci-jobs','test-counts'],style:'concise'}};
test('owner requests a public plan, separate planner proposes outline, immutable readback after restart', {skip:D.SKIP},t=>{
 const {create,room,dir,roomId}=setup(t,'public-plan'),r=create();
 assert.throws(()=>r.propose(plan,PLAN),e=>e.code==='plan_state');
 assert.throws(()=>r.propose(request,PLAN),e=>e.code==='forbidden_role');
 assert.equal(r.propose(request,OWNER).status,'committed');
 assert.throws(()=>r.propose(plan,WRI),e=>e.code==='forbidden_role');
 assert.throws(()=>r.propose({...plan,causalId:'room-other-000001'},PLAN),e=>e.code==='plan_state');
 assert.throws(()=>r.propose({...plan,payload:{...plan.payload,command:'not allowed'}},PLAN),e=>e.code==='schema');
 assert.throws(()=>r.propose({...plan,payload:{...plan.payload,sections:['scope','scope','test-counts']}},PLAN),e=>e.code==='schema');
 assert.equal(r.propose(plan,PLAN).status,'committed');
 assert.equal(r.state.publicPlan.status,'PROPOSED');
 assert.deepEqual(r.state.publicPlan.plan,plan.payload);
 assert.equal(r.state.publicPlan.planner,'plan');
 assert.equal(Object.keys(r.state.tasks).length,0);
 assert.equal(r.pendingOutbox().length,0);
 assert.throws(()=>r.propose({...D.assign('p'),causalId:plan.eventId},PLAN),e=>e.code==='plan_data_only');
 assert.equal(r.propose(plan,PLAN).status,'duplicate');
 assert.throws(()=>r.propose({...plan,eventId:'public-proposal-02'},PLAN),e=>e.code==='plan_state');
 r.store.close();
 const a=room();assert.deepEqual(a.state.publicPlan.plan,plan.payload);assert.equal(a.state.publicPlan.requestId,request.eventId);
 assert.equal(a.pendingOutbox().length,0);
 assert.equal(D.raw(dir,d=>d.prepare('SELECT count(*) AS c FROM starts').get().c),0);
 assert.equal(a.propose(STOP(),OWNER).status,'committed');
 assert.throws(()=>a.propose({...plan,eventId:'public-proposal-03',fence:1},PLAN),e=>e.code==='room_stopped');
});

const W=require('../testlib/workroom'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const tag='public-plan-http',roomId=D.S.roomIdFor('room-'+tag+'-000001');
const tokens=Object.fromEntries(['plan','wri','rev'].map(role=>[role,'wrt_'+roomId+'_'+crypto.randomBytes(32).toString('hex')]));
function seed(dir) {
 const dst=path.join(dir,'data','workroom');fs.mkdirSync(path.join(dir,'data'),{recursive:true,mode:0o700});D.S.provision(dst);
 const s=new D.S.WorkroomStore(dst,{limits:D.LIMITS});
 try {const e=D.roomEv(tag);for(const m of e.payload.members)m.tokenSha256=D.S.sha256(tokens[m.principal]);s.room(roomId).propose(e,OWNER);}finally{s.close();}
}
for(const seeded of [true,false])test('explicit owner HTTP request and distinct native planner event survive reopen ('+(seeded?'seeded room':'real room creation')+')',{skip:W.LAB_SKIP,timeout:90000},async()=>{
 let s=await W.labServer(seeded?{beforeSpawn:seed}:{});
 try {
  const r=seeded?{room:roomId,tokens,pin:PIN}:await W.setupRoom(s,{title:'public release outline'});
  const url='/api/workroom/rooms/'+r.room;
  const body={eventId:request.eventId,facts:request.payload.facts};
  assert.equal((await W.api(s,r.tokens.plan,'POST',url+'/public-plan',body)).status,403);
  const rr=await s.req('POST',url+'/public-plan',body);assert.equal(rr.status,201,rr.text);
  const pr={...plan,pin:r.pin};
  assert.equal((await W.api(s,r.tokens.wri,'POST',url+'/events',pr)).status,403);
  const ok=await W.api(s,r.tokens.plan,'POST',url+'/events',pr);assert.equal(ok.status,201,ok.text);
  const before=await W.roomState(s,r.room);
  assert.equal(before.publicPlan.planner,'plan');assert.deepEqual(before.publicPlan.plan,plan.payload);
  assert.equal(before.tasks.length,0);assert.equal(before.publicPlan.authority,'NONE');
  assert.equal((await s.req('POST',url+'/public-plan',body)).status,200);
  await s.kill();s=await W.labServer({dir:s.dir,noProvision:true});
  const after=await W.roomState(s,r.room);assert.deepEqual(after.publicPlan,before.publicPlan);
  assert.equal(after.tasks.length,0);
  assert.equal((await W.roomEvents(s,r.room)).filter(e=>e.type==='public-plan.proposed').length,1);
 }finally{await s.kill();}
});

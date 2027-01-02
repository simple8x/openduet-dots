'use strict';
process.env.OPENDUET_SANDBOX='off';
const test=require('node:test'),assert=require('node:assert/strict');
const D=require('../testlib/wr0-db');
const {OWNER,PLAN,WRI,PIN,setup,STOP,S}=D;
const REV={principal:'rev',role:'reviewer'};
const request={eventId:'public-request-01',type:'public-plan.requested',taskId:null,sessionId:null,causalId:null,fence:0,pin:PIN,artifact:null,payload:{kind:'public-release-summary',facts:{jobsPassed:5,jobsTotal:5,testPassed:617,testSkipped:18,testFailed:0}}};
const plan={...request,eventId:'public-proposal-01',type:'public-plan.proposed',causalId:request.eventId,payload:{kind:'public-release-summary',sections:['scope','ci-jobs','test-counts'],style:'concise'}};
const text='Staging only — CI 5/5, 617 pass / 18 skip / 0 fail. <literal>';
const draft={...request,eventId:'public-draft-001',type:'public-draft.submitted',causalId:plan.eventId,payload:{kind:'public-release-summary',text,sha256:S.sha256(Buffer.from(text,'utf8'))}};
const review={...request,eventId:'public-review-01',type:'public-draft.reviewed',causalId:draft.eventId,payload:{kind:'public-release-summary',sha256:draft.payload.sha256,verdict:'ACCEPT'}};
const hold={...request,eventId:'public-hold-0001',type:'public-draft.held',causalId:plan.eventId,payload:{kind:'public-release-summary',reason:'UNKNOWN'}};
function prepare(r){r.propose(request,OWNER);r.propose(plan,PLAN);}
const err=(fn,code)=>assert.throws(fn,e=>e.code===code);
test('public document: distinct planner, writer and reviewer exact bytes, retained final review without dispatch', {skip:D.SKIP},t=>{
 const {create,room,dir}=setup(t,'wr22doc'),r=create();prepare(r);
 err(()=>r.propose(review,REV),'plan_state');
 err(()=>r.propose(draft,PLAN),'forbidden_role');
 err(()=>r.propose({...draft,payload:{...draft.payload,sha256:'0'.repeat(64)}},WRI),'schema');
 err(()=>r.propose({...draft,causalId:request.eventId},WRI),'plan_state');
 assert.equal(r.propose(draft,WRI).status,'committed');
 err(()=>r.propose(review,WRI),'forbidden_role');
 err(()=>r.propose({...review,payload:{...review.payload,sha256:'a'.repeat(64)}},REV),'plan_state');
 assert.equal(r.propose(review,REV).status,'committed');
 assert.equal(r.state.publicPlan.status,'REVIEW_CLAIMED');
 assert.equal(r.state.publicPlan.draft.text,text);
 assert.equal(r.state.publicPlan.draft.sha256,draft.payload.sha256);
 assert.equal(r.state.publicPlan.reviewer,'rev');
 assert.equal(r.state.publicPlan.writer,'wri');
 assert.equal(r.state.publicPlan.authority,'NONE');
 assert.equal(r.propose(review,REV).status,'duplicate');
 err(()=>r.propose({...review,eventId:'public-review-02'},REV),'plan_state');
 err(()=>r.propose({...D.assign('p'),causalId:review.eventId},PLAN),'plan_data_only');
 assert.equal(Object.keys(r.state.tasks).length,0);assert.equal(r.pendingOutbox().length,0);
 const result=structuredClone(r.state.publicPlan);r.store.close();
 const reopened=room();assert.deepEqual(reopened.state.publicPlan,result);
 assert.equal(D.raw(dir,d=>d.prepare('SELECT count(*) AS c FROM starts').get().c),0);
 assert.equal(reopened.propose(STOP(),OWNER).status,'committed');
});
test('public document: unknown is terminal, no draft, no review, no retry; STOP forbids publication', {skip:D.SKIP},t=>{
 const {create,room}=setup(t,'wr22hold'),r=create();prepare(r);
 assert.equal(r.propose(hold,WRI).status,'committed');assert.equal(r.state.publicPlan.status,'HOLD_UNKNOWN');
 assert.equal(r.state.publicPlan.draft,undefined);
 err(()=>r.propose(draft,WRI),'plan_state');err(()=>r.propose(review,REV),'plan_state');
 r.store.close();const a=room();assert.equal(a.state.publicPlan.status,'HOLD_UNKNOWN');
 const z=setup(t,'wr22stop').create();prepare(z);z.propose(STOP(),OWNER);
 err(()=>z.propose({...draft,fence:1},WRI),'room_stopped');
});

const W=require('../testlib/workroom'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const tag='public-doc-http',roomId=S.roomIdFor('room-'+tag+'-000001');
const tokens=Object.fromEntries(['plan','wri','rev'].map(role=>[role,'wrt_'+roomId+'_'+crypto.randomBytes(32).toString('hex')]));
function seed(dir){
 const dst=path.join(dir,'data','workroom');fs.mkdirSync(path.join(dir,'data'),{recursive:true,mode:0o700});S.provision(dst);
 const st=new S.WorkroomStore(dst,{limits:D.LIMITS});try{const e=D.roomEv(tag);for(const m of e.payload.members)m.tokenSha256=S.sha256(tokens[m.principal]);st.room(roomId).propose(e,OWNER);}finally{st.close();}
}
for(const seeded of [true,false])test('public document: real HTTP role sequence and exact readback after server restart ('+(seeded?'seeded room':'real room creation')+')',{skip:W.LAB_SKIP,timeout:90000},async()=>{
 let s=await W.labServer(seeded?{beforeSpawn:seed}:{});
 try{
  const r=seeded?{room:roomId,tokens,pin:PIN}:await W.setupRoom(s,{title:'Public text document'});
  const url='/api/workroom/rooms/'+r.room;
  const send=(role,event)=>W.api(s,r.tokens[role],'POST',url+'/events',{...event,pin:r.pin});
  const rq=await s.req('POST',url+'/public-plan',{eventId:request.eventId,facts:request.payload.facts});
  assert.equal(rq.status,201,rq.text);
  const p=await send('plan',plan);assert.equal(p.status,201,p.text);
  assert.equal((await send('plan',draft)).status,403);
  const w=await send('wri',draft);assert.equal(w.status,201,w.text);
  assert.equal((await send('wri',review)).status,403);
  assert.equal((await send('rev',{...review,payload:{...review.payload,sha256:'1'.repeat(64)}})).status,409);
  const v=await send('rev',review);assert.equal(v.status,201,v.text);
  const before=await W.roomState(s,r.room);assert.equal(before.publicPlan.status,'REVIEW_CLAIMED');
  assert.equal(before.publicPlan.draft.text,text);assert.equal(before.tasks.length,0);assert.equal(before.publicPlan.authority,'NONE');
  await s.kill();s=await W.labServer({dir:s.dir,noProvision:true});
  assert.deepEqual((await W.roomState(s,r.room)).publicPlan,before.publicPlan);
  assert.equal((await W.roomEvents(s,r.room)).filter(e=>e.type==='public-draft.reviewed').length,1);
  assert.equal((await send('rev',review)).status,200);
 }finally{await s.kill();}
});

test('review REJECT and HOLD remain terminal, never verified or executable',{skip:D.SKIP},t=>{
 for(const [verdict,status] of [['REJECT','REJECTED'],['HOLD','HOLD_REVIEW']]){
  const r=setup(t,'wr22'+verdict.toLowerCase()).create();prepare(r);r.propose(draft,WRI);
  const v={...review,payload:{...review.payload,verdict}};assert.equal(r.propose(v,REV).status,'committed');
  assert.equal(r.state.publicPlan.status,status);assert.equal(r.state.publicPlan.authority,'NONE');
  err(()=>r.propose({...draft,eventId:'public-draft-002'},WRI),'plan_state');
  err(()=>r.propose({...review,eventId:'public-review-02'},REV),'plan_state');
  assert.equal(r.pendingOutbox().length,0);
 }
});

test('public text reservations: only current role, durable once per stage, no execution authority', {skip:D.SKIP}, t => {
 const {create,room,dir}=setup(t,'wr22reserve'); let r=create();
 const reserve=(actor,cause,fence=0)=>r.reservePublicStep(actor,{cause,nonce:crypto.randomBytes(16).toString('hex'),fence});
 r.propose(request,OWNER);
 err(()=>reserve(WRI,request.eventId),'forbidden_role');
 err(()=>reserve({...PLAN,principal:'not-member'},request.eventId),'forbidden_role');
 err(()=>reserve(PLAN,request.eventId,1),'stale_fence');
 err(()=>reserve(PLAN,'unknown-event-123'),'unknown_cause');
 const head=r.state.head.seq;
 const a=reserve(PLAN,request.eventId);
 assert.equal(a.status,'reserved'); assert.equal(a.authority,'NONE');
 assert.equal(a.reservation.kind,'public-plan'); assert.equal(r.state.head.seq,head);
 assert.equal(r.state.publicPlan.status,'REQUESTED');
 err(()=>reserve(PLAN,request.eventId),'start_exists');
 r.store.close(); r=room();
 err(()=>reserve(PLAN,request.eventId),'start_exists');
 r.propose(plan,PLAN);
 err(()=>reserve(PLAN,plan.eventId),'forbidden_role');
 assert.equal(reserve(WRI,plan.eventId).reservation.kind,'public-draft');
 err(()=>reserve(WRI,plan.eventId),'start_exists');
 r.propose(draft,WRI);
 assert.equal(reserve(REV,draft.eventId).reservation.kind,'public-review');
 r.store.close(); r=room();
 err(()=>reserve(REV,draft.eventId),'start_exists');
 r.propose(review,REV); assert.equal(r.state.publicPlan.status,'REVIEW_CLAIMED');
 err(()=>reserve(REV,review.eventId),'unknown_cause');
 assert.equal(r.state.publicPlan.authority,'NONE');
 assert.equal(D.raw(dir,d=>d.prepare('SELECT count(*) AS c FROM starts').get().c),3);
 assert.equal(Object.keys(r.state.tasks).length,0); assert.equal(r.pendingOutbox().length,0);
 const stopped=setup(t,'wr22reservestop').create(); stopped.propose(request,OWNER); stopped.propose(STOP(),OWNER);
 err(()=>stopped.reservePublicStep(PLAN,{cause:request.eventId,nonce:'a'.repeat(32),fence:1}),'room_stopped');
});

test('public-starts HTTP: distinct current role, native reservation, restart no duplicate', {skip:W.LAB_SKIP,timeout:90000}, async()=>{
 let s=await W.labServer({beforeSpawn:seed});
 try {
  const url='/api/workroom/rooms/'+roomId;
  const body={cause:request.eventId,nonce:'d'.repeat(32),fence:0};
  const call=(role,b=body)=>W.api(s,tokens[role],'POST',url+'/public-starts',b);
  assert.equal((await s.req('POST',url+'/public-plan',{eventId:request.eventId,facts:request.payload.facts})).status,201);
  assert.equal((await s.req('POST',url+'/public-starts',body)).status,403);
  assert.equal((await call('wri')).status,403);
  const a=await call('plan'); assert.equal(a.status,201,a.text);
  assert.equal(a.json.authority,'NONE'); assert.equal(a.json.status,'reserved');
  assert.equal((await call('plan')).status,409);
  await s.kill(); s=await W.labServer({dir:s.dir,noProvision:true});
  const again=await call('plan',{...body,nonce:'e'.repeat(32)});
  assert.equal(again.status,409); assert.equal(again.json.code,'start_exists');
  assert.equal((await W.roomState(s,roomId)).publicPlan.status,'REQUESTED');
 } finally { await s.kill(); }
});

const {runPublicStep,runPublicRoom}=require('../core/workroom-public-step');
test('supervised public roles: real room API sequence, exact results, no model claim for manual events',{skip:W.LAB_SKIP,timeout:90000},async()=>{
 const s=await W.labServer({beforeSpawn:seed});
 try{
  const url='/api/workroom/rooms/'+roomId;
  assert.equal((await s.req('POST',url+'/public-plan',{eventId:request.eventId,facts:request.payload.facts})).status,201);
  const met=[];
  const invoke=(role,principal,reply)=>runPublicStep({port:s.port,room:roomId,role,token:tokens[principal],transport:async (input)=>{
   met.push(input);return {status:200,finishReason:'stop',text:reply};
  }});
  assert.equal((await invoke('writer','wri',text)).status,'HOLD');
  assert.equal(met.length,0);
  const config=(principal,reply)=>({token:tokens[principal],transport:async input=>{met.push(input);return {status:200,finishReason:'stop',text:reply};}});
  const roles={planner:config('plan','{"style":"concise"}'),writer:config('wri',text),reviewer:config('rev','{"verdict":"ACCEPT"}')};
  assert.equal((await runPublicRoom({port:s.port,room:roomId,roles:{...roles,writer:roles.reviewer,reviewer:roles.writer}})).status,'HOLD');
  assert.equal(met.length,0);
  assert.equal((await runPublicRoom({port:s.port,room:roomId,roles})).status,'REVIEW_RECORDED_NOT_VERIFIED');
  assert.equal((await runPublicRoom({port:s.port,room:roomId,roles})).status,'HOLD');
  assert.deepEqual(met.map(x=>x.role),['planner','writer','reviewer']);
  assert.equal((await W.roomState(s,roomId)).publicPlan.status,'REVIEW_CLAIMED');
  assert.equal((await W.roomState(s,roomId)).publicReservation,null);
  assert.equal((await invoke('reviewer','rev','{"verdict":"ACCEPT"}')).status,'HOLD');
  assert.equal(met.length,3);
 }finally{await s.kill();}
});
test('supervised public roles: ambiguous callback, restart, retained reservation and no retry',{skip:W.LAB_SKIP,timeout:90000},async()=>{
 let s=await W.labServer({beforeSpawn:seed}),calls=0;
 try{
  const url='/api/workroom/rooms/'+roomId;
  assert.equal((await s.req('POST',url+'/public-plan',{eventId:request.eventId,facts:request.payload.facts})).status,201);
  const invoke=()=>runPublicStep({port:s.port,room:roomId,role:'planner',token:tokens.plan,transport:async()=>{calls++;throw Error('lost response');}});
  assert.equal((await invoke()).reason,'OUTCOME_UNKNOWN');assert.equal(calls,1);
  assert.equal((await W.roomState(s,roomId)).publicReservation.status,'RESERVED_OUTCOME_UNKNOWN');
  await s.kill();s=await W.labServer({dir:s.dir,noProvision:true});
  assert.equal((await W.roomState(s,roomId)).publicReservation.kind,'public-plan');
  assert.equal((await invoke()).reason,'RESERVATION_UNKNOWN_OR_REFUSED');
  assert.equal(calls,1);
 }finally{await s.kill();}
});

test('public reservation emits owner display hint only after durable commit, not a workflow event',{skip:W.LAB_SKIP,timeout:90000},async()=>{
 const s=await W.labServer({beforeSpawn:seed});let stream;
 try{
  const url='/api/workroom/rooms/'+roomId;
  assert.equal((await s.req('POST',url+'/public-plan',{eventId:request.eventId,facts:request.payload.facts})).status,201);
  let wire='';
  await new Promise((resolve,reject)=>{
   stream=require('node:http').get({host:'127.0.0.1',port:s.port,path:'/api/events',headers:{cookie:s.cookie}},res=>{
    assert.equal(res.statusCode,200);res.setEncoding('utf8');res.on('data',chunk=>wire+=chunk);resolve();
   });stream.on('error',reject);
  });
  const body={cause:request.eventId,nonce:'f'.repeat(32),fence:0};
  const before=(await W.roomEvents(s,roomId)).length;
  assert.equal((await W.api(s,tokens.wri,'POST',url+'/public-starts',body)).status,403);
  assert.doesNotMatch(wire,/event: workroom-reservation/);
  assert.equal((await W.api(s,tokens.plan,'POST',url+'/public-starts',body)).status,201);
  await W.until(()=>wire.includes('event: workroom-reservation\ndata: '+JSON.stringify({room:roomId})));
  assert.equal((await W.roomState(s,roomId)).publicReservation.status,'RESERVED_OUTCOME_UNKNOWN');
  assert.equal((await W.roomEvents(s,roomId)).length,before);
  assert.equal((await W.api(s,tokens.plan,'POST',url+'/public-starts',body)).status,409);
  assert.equal(wire.split('event: workroom-reservation').length,2);
 }finally{stream?.destroy();await s.kill();}
});

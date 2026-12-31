'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const D=require('../../testlib/wr0-db'),contract=require('./sample-contract.json');
const {S,OWNER,PLAN,WRI,SKIP,setup,startAs}=D;
const pin={...D.PIN,base:'6cb36527fda2b25b1af6b6415935b8a17b7569aa',tree:'63b4318928cc8f9bf5980831fc5598750b7e840f'};
const ready={...D.roomEv('unused'),eventId:'sample-ready-0001',type:'sample.ready',pin,payload:{kind:'wr1-offline',assignee:'wri',contract}};
const request={...ready,eventId:'sample-request-0001',type:'sample.requested',causalId:ready.eventId,payload:{kind:'wr1-offline'}};
const task={...D.assign('wr1'),causalId:request.eventId,pin,payload:{assignee:'wri',contract}};
function room(t,tag,p=pin){const h=setup(t,tag);const r=h.open().room(h.roomId);r.propose({...D.roomEv(tag),pin:p},OWNER);return {r,h};}
const reject=(fn,code)=>assert.throws(fn,{code});
test('WR1 sample pin, distinct actor, owner request, no extra task or duplicate effect', {skip:SKIP},t=>{
 const {r,h}=room(t,'sample');
 reject(()=>r.propose(ready,WRI),'forbidden_role');
 reject(()=>r.propose({...ready,payload:{...ready.payload,contract:{...contract,replace:'fake'}}},PLAN),'sample_pin');
 reject(()=>r.propose(request,OWNER),'sample_state');
 r.propose(ready,PLAN);reject(()=>r.propose({...ready,eventId:'sample-ready-0002'},PLAN),'sample_busy');
 reject(()=>r.propose(task,PLAN),'sample_state');reject(()=>r.propose(request,PLAN),'forbidden_role');
 const receipt=r.propose(request,OWNER);assert.equal(receipt.status,'committed');assert.equal(r.propose(request,OWNER).status,'duplicate');
 reject(()=>r.propose({...request,eventId:'sample-request-0002'},OWNER),'sample_state');
 reject(()=>r.propose({...task,causalId:null},PLAN),'sample_state');reject(()=>r.propose({...task,taskId:'other'},PLAN),'sample_state');
 r.propose(task,PLAN);assert.equal(r.propose(task,PLAN).status,'duplicate');
 assert.equal(startAs(r,WRI,task.eventId).status,'started');reject(()=>startAs(r,WRI,task.eventId),'start_exists');
 const bytes=Buffer.from('fixture artifact'),digest=S.sha256(bytes);r.putArtifact(digest,bytes);
 const a={...task,eventId:'artifact-ready-0001',type:'artifact.ready',causalId:task.eventId,pin:{...pin,candidate:'a'.repeat(40),candidateTree:'b'.repeat(40)},artifact:{digest,length:bytes.length},payload:{name:'patch.diff',mediaType:'text/x-diff'}};
 reject(()=>r.propose(a,WRI),'sample_report');
 const report={receipt:'1'.repeat(64),attestation:'2'.repeat(64),operation:'3'.repeat(64),session:'4'.repeat(64),candidate:'8b01524bbf72ac9d5bcfaa96f5a04e93da62cd22062cc33a0b27b2d5979e42b5',oracleBefore:10,oracleAfter:18,externalCalls:0,fakeWire:2,operatorAssisted:true,aios:'OBSERVED'};
 reject(()=>r.propose({...a,payload:{...a.payload,sampleReport:{...report,externalCalls:1}}},WRI),'schema');
 r.propose({...a,payload:{...a.payload,sampleReport:report}},WRI);r.store.close();
 const reopened=h.room();assert.equal(reopened.state.sample.requestId,request.eventId);assert.deepEqual(reopened.state.tasks.wr1.sampleReport,report);
 assert.deepEqual(reopened.state.counts,{'room.created':1,'sample.ready':1,'sample.requested':1,'task.assigned':1,'artifact.ready':1});
});
test('WR1 sample STOP before request or before planner assignment refuses new work', {skip:SKIP},t=>{
 for(const requested of [false,true]){const {r}=room(t,`stop-${requested}`);r.propose(ready,PLAN);if(requested)r.propose(request,OWNER);r.propose({...D.STOP(),pin},OWNER);reject(()=>r.propose(requested?task:request,requested?PLAN:OWNER),'stale_fence');assert.equal(Object.keys(r.state.tasks).length,0);}
});
test('WR1 wrong base/tree refuses arming and ordinary room cannot attach sample report', {skip:SKIP},t=>{
 const {r}=room(t,'wrongpin',D.PIN);reject(()=>r.propose({...ready,pin:D.PIN},PLAN),'sample_pin');
 r.propose(D.assign('normal'),PLAN);assert.equal(r.state.sample,null);
});

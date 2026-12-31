'use strict';
process.env.OPENDUET_SANDBOX='off';
process.env.OPENDUET_BROKER_INSECURE_DEV='0';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),http=require('http');
const W=require('../testlib/workroom'),D=require('../testlib/wr0-db'),S=D.S,{OPT}=require('../testlib/e2e');
const op={...OPT,skip:OPT.skip||W.LAB_SKIP,timeout:120000};
const roomFor=tag=>S.roomIdFor('room-'+tag+'-000001');
const tokenFor=(tag,who)=>'wrt_'+roomFor(tag)+'_'+(who==='plan'?'a':'b').repeat(64);
function seed(dir){
 const dst=path.join(dir,'data','workroom');fs.mkdirSync(path.join(dir,'data'),{recursive:true,mode:0o700});S.provision(dst);
 const store=new S.WorkroomStore(dst,{limits:D.LIMITS});try{
 for(const tag of ['global1','global2']){
   const r=store.room(roomFor(tag));const p=D.roomEv(tag);
   p.payload.members=p.payload.members.map(m=>({...m,tokenSha256:S.sha256(m.principal==='rev'?'wrt_'+roomFor(tag)+'_'+'c'.repeat(64):tokenFor(tag,m.principal))}));
   r.propose(p,D.OWNER);r.propose(D.assign(tag),D.PLAN);
 }
 // One unresolved, admitted operation in first room; second not started.
 store.room(roomFor('global1')).start(D.WRI,{cause:'asg-global1-0000',nonce:'a'.repeat(32),fence:0});
 }finally{store.close()}
}
const start=(s,tag)=>W.api(s,tokenFor(tag,'wri'),'POST','/api/workroom/rooms/'+roomFor(tag)+'/starts',{cause:'asg-'+tag+'-0000',nonce:'b'.repeat(32),fence:0});
test('WR0 global STOP must durably seal existing rooms, before resume; no stale start or late publication',op,async()=>{
 const s=await W.labServer({beforeSpawn:seed});
 const r=await s.req('POST','/api/stop_all',{});assert.equal(r.status,200,r.text);
 const resume=await s.req('POST','/api/resume_all',{});assert.equal(resume.status,200,resume.text);
 const old=await start(s,'global2');assert.equal(old.status,409,'old unstarted assignment must NOT be admitted after global STOP/resume');
 const bytes=Buffer.from('synthetic artifact');const dg=S.sha256(bytes);
 const put=await W.api(s,tokenFor('global1','wri'),'PUT','/api/workroom/rooms/'+roomFor('global1')+'/artifacts/'+dg,bytes);
 assert.equal(put.status,409,'already started agent may not publish late bytes after global STOP/resume');
 for(const tag of ['global1','global2']){const state=await W.roomState(s,roomFor(tag));assert.equal(state.stopped,true);assert.equal(state.fence,1);assert.equal(state.counts['room.stopped'],1)}
 assert.equal(r.json.workroom.local_fence,'CONFIRMED');assert.equal(r.json.workroom.external_agent_cancel,'NOT_CONFIRMED');
 await s.kill();const reopened=await W.labServer({dir:s.dir,noProvision:true});
 assert.equal((await start(reopened,'global2')).status,409);assert.equal((await W.roomState(reopened,roomFor('global1'))).stopped,true);
});
test('WR0 crash after durable global paused marker before room STOP: boot repairs fence before serving; resume cannot re-admit',op,async()=>{
 const s=await W.labServer({beforeSpawn:seed});await s.kill();
 const f=path.join(s.dir,'data','state.json'),st=JSON.parse(fs.readFileSync(f,'utf8'));st.paused=true;st.stopGen++;fs.writeFileSync(f,JSON.stringify(st));
 const reopened=await W.labServer({dir:s.dir,noProvision:true});
 for(const tag of ['global1','global2']) assert.equal((await W.roomState(reopened,roomFor(tag))).stopped,true,'seal before listening');
 assert.equal((await reopened.req('POST','/api/resume_all',{})).status,200);
 assert.equal((await start(reopened,'global2')).status,409);
});
test('WR0 actual SIGKILL inside first room STOP: paused persisted, restart seals both, no new start',op,async()=>{
 const s=await W.labServer({beforeSpawn:seed,env:{OPENDUET_WORKROOM_TEST_CRASH:'in_tx:room.stopped'}});
 await assert.rejects(s.req('POST','/api/stop_all',{}));await s.kill();
 const st=JSON.parse(fs.readFileSync(path.join(s.dir,'data','state.json'),'utf8'));assert.equal(st.paused,true);assert.equal(st.stopGen,1);
 const reopened=await W.labServer({dir:s.dir,noProvision:true});
 for(const tag of ['global1','global2'])assert.equal((await W.roomState(reopened,roomFor(tag))).counts['room.stopped'],1);
 assert.equal((await reopened.req('POST','/api/resume_all',{})).status,200);
 assert.equal((await start(reopened,'global2')).status,409);
});
test('WR0 STOP while disabled: catch-up marker closes rooms even after global resume; controller epoch rollback refuses boot',op,async()=>{
 const s=await W.labServer({beforeSpawn:seed});await s.kill();
 const off=await require('../testlib/e2e').boot({dir:s.dir,env:{OPENDUET_BROKER_INSECURE_DEV:'0'}});
 assert.equal((await off.req('POST','/api/stop_all',{})).status,200);assert.equal((await off.req('POST','/api/resume_all',{})).status,200);await off.kill();
 const reopened=await W.labServer({dir:s.dir,noProvision:true});
 for(const tag of ['global1','global2']) assert.equal((await W.roomState(reopened,roomFor(tag))).stopped,true);
 assert.equal((await start(reopened,'global2')).status,409);await reopened.kill();
 const f=path.join(s.dir,'data','state.json'),st=JSON.parse(fs.readFileSync(f,'utf8'));st.stopGen=0;fs.writeFileSync(f,JSON.stringify(st));
 const rollback=await W.labServer({dir:s.dir,noProvision:true,expectExit:true});assert.notEqual(rollback.exitCode,0);assert.match(rollback.log,/stale_global_fence/);
});
test('WR0 in-flight room create that spans STOP and resume refuses admission before processing body',op,async()=>{
 const s=await W.labServer({beforeSpawn:seed});
 const result=await new Promise((resolve,reject)=>{
   const req=http.request({host:'127.0.0.1',port:s.port,method:'POST',path:'/api/workroom/rooms',headers:{cookie:s.cookie,'content-type':'application/json','content-length':2}},res=>{let b='';res.on('data',x=>b+=x);res.on('end',()=>resolve({status:res.statusCode,json:JSON.parse(b)}))});
   req.on('error',reject);req.write('{');
   (async()=>{await W.sleep(50);assert.equal((await s.req('POST','/api/stop_all',{})).status,200);assert.equal((await s.req('POST','/api/resume_all',{})).status,200);req.end('}')})().catch(reject);
 });
 assert.equal(result.status,409);assert.equal(result.json.code,'paused');
});

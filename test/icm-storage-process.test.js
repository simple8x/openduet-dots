'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {once}=require('node:events');
const {IcmStorageClient}=require('../core/icm-storage-client');
const {provision}=require('../core/icm-sqlite-ledger');
const {configFromEnv}=require('../core/icm-service');
const {createFixture,seedBasic}=require('../testlib/icm-fixture');
let DatabaseSync;try{if(process.platform==='linux')DatabaseSync=require('node:sqlite').DatabaseSync}catch{}
if(process.env.OD_REQUIRE_ICM_SQLITE==='1'&&!DatabaseSync)throw new Error('Required ICM SQLite process qualification unavailable');
const lab=(name,fn)=>test(name,{skip:DatabaseSync?false:'platform_hold: SQLite offline lab unavailable'},fn);
const limits={maxDbBytes:64*1024*1024,busyMs:1500};
function setup(t){
 const fx=createFixture();t.after(()=>fx.clean());seedBasic(fx);const p=fx.commit();
 const data=path.join(fx.root,'data'),dir=path.join(data,'icm');fs.mkdirSync(data,{mode:0o700});fs.mkdirSync(dir,{mode:0o700});provision(dir,limits);
 const cfg=configFromEnv(fx.env(p,{OPENDUET_ICM_STORAGE:'sqlite-lab',OPENDUET_ICM_MAX_DB_BYTES:String(limits.maxDbBytes),OPENDUET_ICM_BUSY_MS:String(limits.busyMs)}),{runMode:'development',allowOfflineSqlite:true});
 const control={epoch:0,paused:false};
 const c=new IcmStorageClient({cfg,dataDir:data,maxMessageBytes:65536,deadlineMs:3000,epoch:()=>control.epoch,isPaused:()=>control.paused});
 t.after(()=>c.close());return{c,control,cfg,data,file:path.join(dir,'icm.db')};
}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=2000){const end=Date.now()+ms;while(Date.now()<end){if(fn())return;await delay(10)}throw new Error('condition timed out')}
// The independent observer uses timeout=0. During the writer's EXCLUSIVE commit lock, a read may
// transiently return SQLITE_BUSY. Only retry this read-only observation, never the admitted import.
function importObserved(db){
 try{return db.prepare("SELECT count(*) AS n FROM entry WHERE kind='import'").get().n===1}
 catch(e){if((Number(e.errcode)&0xff)===5)return false;throw e}
}
lab('ICM observer retries only SQLITE_BUSY while independent EXCLUSIVE lock held',async t=>{
 const {file,c}=setup(t);await c.ready;
 const a=new DatabaseSync(file),b=new DatabaseSync(file,{timeout:0});t.after(()=>{a.close();b.close()});
 a.exec('BEGIN EXCLUSIVE');
 try{
   assert.throws(()=>b.prepare("SELECT count(*) AS n FROM entry WHERE kind='import'").get(),e=>(Number(e.errcode)&0xff)===5);
   assert.equal(importObserved(b),false);
 }finally{a.exec('ROLLBACK')}
 assert.equal(importObserved(b),false);
 await c.call('importSnapshot');assert.equal(importObserved(b),true);
 assert.throws(()=>importObserved({prepare(){throw Object.assign(new Error('corrupt'),{errcode:11})}}),/corrupt/);
});
lab('ICM context-process: actual service round trip, separate process, bounded method and payload, no implicit retry',async t=>{
 const {c}=setup(t);await c.ready;assert.notEqual(c.child.pid,process.pid);assert.equal(c.runtime.journal,'delete');
 assert.equal((await c.call('status')).imported,false);
 const r=await c.call('importSnapshot');assert.equal(r.imported,true);
 assert.equal((await c.call('tasks'))[0].task,'task-calc');
 await assert.rejects(c.call('constructor'),e=>e.code==='rpc_method');
 await assert.rejects(c.call('context',{task:'x'.repeat(70000)}),e=>e.code==='rpc_too_large');
 assert.equal(c.state,'READY');assert.equal((await c.call('importSnapshot')).replay,true);
});
lab('ICM STOP barrier: held SQLite write lock cannot delay parent HTTP STOP; stale result is HOLD even if DB later commits',async t=>{
 const {c,control,file}=setup(t);await c.ready;
 const lock=new DatabaseSync(file);let held=true;lock.exec('BEGIN IMMEDIATE');t.after(()=>{if(held)lock.exec('ROLLBACK');lock.close()});
 const started=once(c,'started');const pending=c.call('importSnapshot');const settled=pending.then(v=>({v}),e=>({error:e.code}));
 await started;await delay(50);assert.equal(c.pending?.started,true);
 await assert.rejects(c.call('status'),e=>e.code==='storage_busy');
 // Fixture control handler, not the OpenDuet production server. State/forward marker are observed before releasing the DB.
 let forwarded=false;
 const server=http.createServer((req,res)=>{if(req.method==='POST'&&req.url==='/stop'){control.paused=true;control.epoch++;forwarded=true;c.invalidate();res.end(JSON.stringify({epoch:control.epoch,forwarded}));}else{res.writeHead(404);res.end()}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const status=await new Promise((resolve,reject)=>{const q=http.request({host:'127.0.0.1',port:server.address().port,path:'/stop',method:'POST',timeout:500},r=>{let s='';r.on('data',x=>s+=x);r.on('end',()=>resolve(JSON.parse(s)))});q.on('error',reject);q.on('timeout',()=>q.destroy(new Error('STOP blocked')));q.end()});
 assert.deepEqual(status,{epoch:1,forwarded:true});assert.equal(forwarded,true);assert.equal(held,true);
 assert.deepEqual(await settled,{error:'outcome_unknown'});assert.equal(lock.prepare('SELECT count(*) AS n FROM entry').get().n,0);
 lock.exec('ROLLBACK');held=false;
 // The DB may finish its already admitted context transaction after STOP; never report its result as new authority.
 await until(()=>importObserved(lock));
 control.paused=false;
 assert.equal(c.state,'HOLD');await assert.rejects(c.call('importSnapshot'),e=>e.code==='outcome_unknown');assert.equal(c.seq,1);
});
lab('ICM worker deadline does not retry or claim cancellation after lost answer; explicit restart sees durable receipt',async t=>{
 const {c,file,cfg,data}=setup(t);await c.ready;c.deadlineMs=100; // shorter fixture deadline after separate startup
 const lock=new DatabaseSync(file);let held=true;lock.exec('BEGIN IMMEDIATE');t.after(()=>{if(held)lock.exec('ROLLBACK');lock.close()});
 const p=c.call('importSnapshot');await assert.rejects(p,e=>e.code==='outcome_unknown');assert.equal(c.state,'HOLD');assert.equal(c.seq,1);
 lock.exec('ROLLBACK');held=false;await until(()=>importObserved(lock));
 await assert.rejects(c.call('importSnapshot'),e=>e.code==='outcome_unknown');assert.equal(c.seq,1);
 await c.close();const replacement=new IcmStorageClient({cfg,dataDir:data,maxMessageBytes:65536,deadlineMs:3000,epoch:()=>0,isPaused:()=>false});t.after(()=>replacement.close());await replacement.ready;assert.equal((await replacement.call('importSnapshot')).replay,true);
});
lab('ICM actual worker SIGKILL during locked transaction -> UNKNOWN, no respawn',async t=>{
 const {c,file}=setup(t);await c.ready;
 const lock=new DatabaseSync(file);let held=true;lock.exec('BEGIN IMMEDIATE');t.after(()=>{if(held)lock.exec('ROLLBACK');lock.close()});
 const started=once(c,'started');const p=c.call('importSnapshot');const settled=p.then(v=>({v}),e=>({error:e.code}));await started;
 const pid=c.child.pid;c.child.kill('SIGKILL');await c.exited;assert.deepEqual(await settled,{error:'outcome_unknown'});
 lock.exec('ROLLBACK');held=false;assert.equal(lock.prepare('SELECT count(*) AS n FROM entry').get().n,0);
 await assert.rejects(c.call('importSnapshot'),e=>e.code==='outcome_unknown');assert.equal(c.child.pid,pid);
});

lab('ICM stale epoch result independently fenced even without invalidate callback',async t=>{
 const {c,control,file}=setup(t);await c.ready;const lock=new DatabaseSync(file);lock.exec('BEGIN IMMEDIATE');let held=true;t.after(()=>{if(held)lock.exec('ROLLBACK');lock.close()});
 const started=once(c,'started');const p=c.call('importSnapshot');const settled=p.then(v=>({v}),e=>({error:e.code}));await started;
 control.epoch++;lock.exec('ROLLBACK');held=false;assert.deepEqual(await settled,{error:'outcome_unknown'});assert.equal(c.state,'HOLD');assert.equal(c.seq,1);
});

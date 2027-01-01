'use strict';
process.env.OPENDUET_SANDBOX='off';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const W=require('../testlib/workroom');
const {readSnapshot,validate}=require('../core/workroom-evidence');
const sample={schema:'workroom.evidence.v1',handoff:{task:'ordinary build',repo:'example/project',base:'a'.repeat(40),candidate:'b'.repeat(40),tree:'c'.repeat(40),bundleSha256:'d'.repeat(64),bundleBytes:100,reportedPass:12,reportedSkip:1,checkedPass:8,checkedSkip:0},ci:{repo:'example/project',sha:'e'.repeat(40),run:100,jobs:[{name:'test',outcome:'success',logSha256:'f'.repeat(64)}]}};
test('read-only snapshot, missing and malformed fail closed',()=>{
 const dir=W.tmp('wr4-evidence-'),file=path.join(dir,'workroom-evidence.json');
 assert.equal(readSnapshot(dir).status,'MISSING');
 fs.writeFileSync(file,JSON.stringify(sample));const r=readSnapshot(dir);
 assert.equal(r.status,'AVAILABLE');assert.equal(r.authority,'NONE');assert.deepEqual(r.snapshot,sample);
 fs.writeFileSync(file,JSON.stringify({...sample,command:'not-a-field'}));assert.equal(readSnapshot(dir).status,'INVALID');
 fs.writeFileSync(file,Buffer.alloc(65537));assert.equal(readSnapshot(dir).status,'INVALID');
 fs.unlinkSync(file);fs.symlinkSync('/dev/null',file);assert.equal(readSnapshot(dir).status,'INVALID');
 assert.throws(()=>validate({...sample,ci:{...sample.ci,jobs:[sample.ci.jobs[0],sample.ci.jobs[0]]}}));
});
test('owner GET renders imported real or ordinary evidence through actual server; no write endpoint', {skip:W.LAB_SKIP,timeout:30000}, async()=>{
 const s=await W.labServer();
 const file=path.join(s.dir,'data','workroom-evidence.json');
 let r=await s.req('GET','/api/workroom/evidence'); assert.equal(r.status,200);assert.equal(r.json.status,'MISSING');
 const snap=process.env.WR_EVIDENCE_REAL_SNAPSHOT?JSON.parse(fs.readFileSync(process.env.WR_EVIDENCE_REAL_SNAPSHOT,'utf8')):sample;
 const controller=new AbortController();
 const stream=await fetch('http://127.0.0.1:'+s.port+'/api/events',{headers:{cookie:s.cookie},signal:controller.signal});
 assert.equal(stream.status,200);
 const reader=stream.body.getReader(),decoder=new TextDecoder();
 let buf='';const until=async(marker)=>{while(!buf.includes(marker)){const x=await reader.read();assert.equal(x.done,false);buf+=decoder.decode(x.value,{stream:true});}};
 const timer=setTimeout(()=>controller.abort(),5000);
 try{
  await until('event: hello');
  const source=path.join(s.dir,'input-evidence.json');fs.writeFileSync(source,JSON.stringify(snap));
  const imported=require('../scripts/workroom-evidence-import').importSnapshot(source,path.dirname(file));
  assert.equal(imported.authority,'NONE');await until('event: workroom-evidence');
 }finally{clearTimeout(timer);controller.abort();await reader.cancel().catch(()=>{});}
 r=await s.req('GET','/api/workroom/evidence');assert.equal(r.status,200);assert.equal(r.json.status,'AVAILABLE');assert.equal(r.json.authority,'NONE');assert.deepEqual(r.json.snapshot,snap);
 assert.notEqual((await s.req('GET','/api/workroom/evidence',undefined,{cookie:null})).status,200);
 assert.notEqual((await s.req('POST','/api/workroom/evidence',snap)).status,200);
 assert.equal((await s.req('GET','/api/workroom/evidence')).json.snapshotSha256,r.json.snapshotSha256);
 if(process.env.WR_EVIDENCE_REAL_SNAPSHOT) console.log('WR4_REAL_EVIDENCE_READBACK',snap.handoff.task,snap.handoff.candidate,snap.ci.run,snap.ci.jobs.length);
 await s.kill();
});
test('v2 records independent failures and scope; v1 never silently adopts new fields',()=>{
 const v2={...sample,schema:'workroom.evidence.v2',handoff:{...sample.handoff,checkedFail:46,checkedScope:'B32 targeted regression'}};
 assert.deepEqual(validate(v2),v2);
 assert.deepEqual(validate(sample),sample);
 assert.throws(()=>validate({...v2,schema:'workroom.evidence.v1'}));
 assert.throws(()=>validate({...sample,schema:'workroom.evidence.v2'}));
 for(const invalid of [-1,1.5,10000001,'0'])assert.throws(()=>validate({...v2,handoff:{...v2.handoff,checkedFail:invalid}}));
 for(const invalid of ['',{},'\ninvalid', 'a'.repeat(121)])assert.throws(()=>validate({...v2,handoff:{...v2.handoff,checkedScope:invalid}}));
 assert.throws(()=>validate({...v2,schema:'workroom.evidence.v3'}));
});

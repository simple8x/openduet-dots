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
test('owner reads retained reviewed document independently of CI snapshot, without writing or completing tasks',{skip:W.LAB_SKIP,timeout:30000},async()=>{
 const s=await W.labServer();
 try{
  const {createHash}=require('node:crypto');const hash=x=>createHash('sha256').update(x).digest('hex');
  const sort=x=>Array.isArray(x)?x.map(sort):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sort(x[k])])):x;
  const canonical=x=>Buffer.from(JSON.stringify(sort(x))+'\n');
  const f={sha:'9b43cebc1b38a3364296d9841d1d6e2af6d9f131',ci_run:53109622335,ci_success:5,ci_jobs:5,browser_pass:7,browser_fail:0,node22_pass:601,node22_skip:16,node22_fail:0,scope:'staging only; native writer NOT_VERIFIED; production HOLD'};
  const w=canonical({note:'RAW WRITER PROSE',evidence:f}),v=canonical({artifact_sha256:hash(w),reason:'RAW REVIEWER PROSE',verdict:'ACCEPT'}),o=canonical({repo:'simple8x/openduet-dots',facts:f});
  const names=['workroom-reviewed-writer.json','workroom-reviewed-verdict.json','workroom-reviewed-facts.json'].map(n=>path.join(s.dir,'data',n));
  const get=async()=>(await s.req('GET','/api/workroom/evidence')).json;
  let first=await get();assert.equal(first.status,'MISSING');assert.equal(first.reviewedProposal.status,'MISSING');assert.equal(first.reviewedProposal.authority,'NONE');
  fs.writeFileSync(names[0],w,{mode:0o600});assert.equal((await get()).reviewedProposal.status,'MISSING');
  fs.writeFileSync(names[1],v,{mode:0o600});fs.writeFileSync(names[2],o,{mode:0o600});
  first=await get();const p=first.reviewedProposal;assert.equal(first.status,'MISSING');assert.equal(p.status,'REVIEWED_PROPOSAL');assert.equal(p.authority,'NONE');assert.equal(p.review.authentication,'CALLER_ASSERTION_ONLY');assert.equal(p.source.writerSha256,hash(w));assert.equal(p.source.verdictSha256,hash(v));assert.equal(p.artifact.sha256,hash(p.artifact.text));assert.match(p.artifact.text,/Node 22: 601 passed, 16 skipped, 0 failed/);assert.doesNotMatch(p.artifact.text,/RAW (?:WRITER|REVIEWER)/);assert.deepEqual((await get()).reviewedProposal,p);
  const denied=await s.req('GET','/api/workroom/evidence',undefined,{cookie:null});assert.notEqual(denied.status,200);assert.equal(denied.json?.reviewedProposal,undefined);assert.notEqual((await s.req('POST','/api/workroom/evidence',p)).status,200);
  fs.writeFileSync(names[0],canonical({note:'changed data',evidence:f}));const bad=(await get()).reviewedProposal;assert.equal(bad.status,'HOLD_INVALID');assert.equal(bad.artifact,undefined);
  fs.writeFileSync(names[0],w);assert.deepEqual((await get()).reviewedProposal,p);
  const {importReviewedPair}=await import('../scripts/workroom-reviewed-import.mjs');
  const dir=path.dirname(names[0]);
  const imported=importReviewedPair(...names,dir);
  assert.equal(imported.artifactSha256,p.artifact.sha256);
  for(const name of names)fs.unlinkSync(name);
  assert.deepEqual((await get()).reviewedProposal,p);
  assert.deepEqual((await get()).reviewedProposal,p);
  [w,v,o].forEach((b,i)=>fs.writeFileSync(names[i],b,{mode:0o600}));
  const opted=importReviewedPair(...names,dir,{authoredText:true});
  const authored=(await get()).reviewedProposal;
  assert.equal(authored.authoredDraft.text,'RAW WRITER PROSE');
  assert.equal(authored.authoredDraft.sha256,hash('RAW WRITER PROSE'));
  assert.equal(opted.authoredDraftSha256,authored.authoredDraft.sha256);
  assert.deepEqual((await get()).reviewedProposal,authored);
  fs.writeFileSync(path.join(dir,'workroom-reviewed-bundle.json'),'{}\n');
  assert.equal((await get()).reviewedProposal.status,'HOLD_INVALID');
  assert.equal((await get()).reviewedProposal.artifact,undefined);
  assert.equal((await get()).reviewedProposal.authoredDraft,undefined);
  assert.equal((await s.req('GET','/api/workroom/rooms')).json.rooms.length,0);
 }finally{await s.kill();}
});

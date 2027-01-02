'use strict';
process.env.OPENDUET_SANDBOX='off';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const W=require('../testlib/workroom');
const h=b=>crypto.createHash('sha256').update(b).digest('hex');
const sorted=x=>Array.isArray(x)?x.map(sorted):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])])):x;
const canonical=x=>Buffer.from(JSON.stringify(sorted(x))+'\n');
const facts={sha:'a'.repeat(40),ci_run:123,ci_success:5,ci_jobs:5,browser_pass:9,browser_fail:0,node22_pass:611,node22_skip:18,node22_fail:0,scope:'staging only; native writer NOT_VERIFIED; production HOLD'};
function pair(note){const w=canonical({note,evidence:facts}),v=canonical({artifact_sha256:h(w),reason:'public review',verdict:'ACCEPT'}),o=canonical({repo:'simple8x/openduet-dots',facts});return canonical({schema:'workroom.reviewed-public-pair-bundle.v2',bodyMode:'EXACT_REVIEWED_NOTE',writerBase64:w.toString('base64'),verdictBase64:v.toString('base64'),factsBase64:o.toString('base64')});}
const review=(binding,bytes)=>canonical({binding,bundleSha256:h(bytes),verdict:'ACCEPT'});
const doc='doc-0123456789abcdef';
const query=(room,revision=1)=>'/api/workroom/evidence?room='+room+'&document='+doc+'&revision='+revision;
// The seeded case exercises actual owner HTTP + SQLite reopening without
// creating repos. The separate real-creation case keeps that gate on CI.
const seededRoomIds=['doc-a','doc-b'].map(tag=>require('../testlib/wr0-db').S.roomIdFor('room-'+tag+'-000001'));
function seedRooms(dir){
 const D=require('../testlib/wr0-db'),S=D.S,dst=path.join(dir,'data','workroom');
 fs.mkdirSync(path.join(dir,'data'),{recursive:true,mode:0o700});S.provision(dst);
 const store=new S.WorkroomStore(dst,{limits:D.LIMITS});try{
  for(const tag of ['doc-a','doc-b'])store.room(S.roomIdFor('room-'+tag+'-000001')).propose(D.roomEv(tag),D.OWNER);
 }finally{store.close();}
}
for(const seeded of [true,false])test('two room document previews retain exact body after restart ('+(seeded?'seeded rooms':'real room creation')+')',{skip:W.LAB_SKIP,timeout:90000},async()=>{
 let s=await W.labServer(seeded?{beforeSpawn:seedRooms}:{});
 try{
  const [A,B]=seeded?seededRoomIds.map(room=>({room})):[await W.setupRoom(s,{title:'Document A'}),await W.setupRoom(s,{title:'Document B'})];
  const a=await W.roomState(s,A.room),b=await W.roomState(s,B.room),data=path.join(s.dir,'data');
  const get=async(room,rev=1)=>(await s.req('GET',query(room,rev))).json;
  const attachA={room:A.room,roomFence:a.fence,pin:a.pin,document:doc,revision:1},attachB={room:B.room,roomFence:b.fence,pin:b.pin,document:doc,revision:1};
  const draftA=pair('Document A exact body'),draftB=pair('Document B exact body');
  const global=await s.req('GET','/api/workroom/evidence');assert.equal(global.json.reviewedProposal.status,'MISSING');
  assert.equal((await get(A.room)).schema,'workroom.room-public-document.v1');
  assert.equal((await get(A.room)).status,'MISSING');
  fs.writeFileSync(path.join(data,'workroom-reviewed-bundle.json'),draftA,{mode:0o600});
  const globalDraft=(await s.req('GET','/api/workroom/evidence')).json.reviewedProposal;
  assert.equal(globalDraft.authoredDraft.text,'Document A exact body');
  assert.equal((await get(B.room)).status,'MISSING','requested room never falls back to global preview');
  const {retainRoomDocument}=await import('../core/workroom-room-document.mjs');
  // B finishes first. Both have the same facts, but different body and binding.
  retainRoomDocument(data,draftB,review(attachB,draftB));retainRoomDocument(data,draftA,review(attachA,draftA));
  const x=await get(A.room),y=await get(B.room);assert.equal(x.status,'REVIEWED_DOCUMENT');assert.equal(y.status,'REVIEWED_DOCUMENT');
  assert.equal(x.authority,'NONE');assert.equal(x.proposal.authoredDraft.text,'Document A exact body');assert.equal(y.proposal.authoredDraft.text,'Document B exact body');assert.notEqual(x.proposal.authoredDraft.sha256,y.proposal.authoredDraft.sha256);
  assert.deepEqual(x.binding,attachA);assert.deepEqual(y.binding,attachB);
  assert.throws(()=>retainRoomDocument(data,draftA,review(attachB,draftB))); // wrong bundle digest
  assert.throws(()=>retainRoomDocument(data,draftA,review(attachB,draftA))); // B's revision already retained and immutable
  assert.deepEqual(await get(B.room),y);
  const next={...attachA,revision:2};retainRoomDocument(data,draftB,review(next,draftB));assert.deepEqual(await get(A.room),x);assert.equal((await get(A.room,2)).proposal.authoredDraft.text,'Document B exact body');
  assert.deepEqual((await s.req('GET','/api/workroom/evidence')).json.reviewedProposal,globalDraft);
  assert.notEqual((await s.req('GET',query(A.room),undefined,{cookie:null})).status,200);
  await s.kill();s=await W.labServer({dir:s.dir,noProvision:true});
  assert.deepEqual(await get(A.room),x);assert.deepEqual(await get(B.room),y);
  assert.equal((await s.req('POST','/api/workroom/rooms/'+A.room+'/stop',{eventId:W.eid('stop-doc'),reason:'end lab'})).status,201);
  const stopped=await get(A.room);assert.equal(stopped.status,'HOLD_INVALID');assert.equal(stopped.proposal,undefined);assert.deepEqual(await get(B.room),y);
  const currentB=await W.roomState(s,B.room);assert.equal(currentB.tasks.length,0);assert.equal(currentB.fence,b.fence);
 }finally{await s.kill();}
});

test('room document files are immutable per binding/revision and survive independent reader process',async()=>{
 const {retainRoomDocument,readRoomDocument}=await import('../core/workroom-room-document.mjs');
 const dir=W.tmp('wr20-doc-'),pin={repo:'repo_demo',base:'a'.repeat(40),tree:'b'.repeat(40)};
 const a={room:'wr-'+'a'.repeat(20),fence:0,pin,stopped:false,latched:false,hold:null,quarantined:[]};
 const b={...a,room:'wr-'+'b'.repeat(20)};
 const binding=(s,revision=1)=>({room:s.room,roomFence:s.fence,pin:s.pin,document:doc,revision});
 const req=(s,revision=1)=>({room:s.room,document:doc,revision});
 const A=pair('Separate A'),B=pair('Separate B');
 const read=(s,revision=1)=>readRoomDocument(dir,req(s,revision),s);
 assert.equal(read(a).status,'MISSING');assert.equal(read(b).status,'MISSING');
 retainRoomDocument(dir,B,review(binding(b),B));retainRoomDocument(dir,A,review(binding(a),A));
 const ra=read(a),rb=read(b);assert.equal(ra.proposal.authoredDraft.text,'Separate A');assert.equal(rb.proposal.authoredDraft.text,'Separate B');
 assert.deepEqual(retainRoomDocument(dir,A,review(binding(a),A)),ra);
 assert.throws(()=>retainRoomDocument(dir,B,review(binding(a),B)));
 assert.throws(()=>retainRoomDocument(dir,A,review(binding(b,2),B)));
 retainRoomDocument(dir,B,review(binding(a,2),B));assert.deepEqual(read(a),ra);
 assert.equal(read(a,2).proposal.authoredDraft.text,'Separate B');
 const {spawnSync}=require('node:child_process'),{pathToFileURL}=require('node:url');
 const moduleUrl=pathToFileURL(path.resolve(__dirname,'../core/workroom-room-document.mjs')).href;
 const code='import {readRoomDocument} from '+JSON.stringify(moduleUrl)+'; const [d,q,s]=JSON.parse(process.argv[1]); console.log(JSON.stringify(readRoomDocument(d,q,s)));';
 const reopened=spawnSync(process.execPath,['--input-type=module','-e',code,JSON.stringify([dir,req(a),a])],{encoding:'utf8',timeout:5000});assert.equal(reopened.status,0,reopened.stderr);assert.deepEqual(JSON.parse(reopened.stdout),ra);
 const file=(s,revision=1)=>path.join(dir,'workroom-reviewed-room-'+s.room+'-'+doc+'-'+revision+'.json');
 const orig=fs.readFileSync(file(a));
 // Even a valid body for another room/revision cannot become this preview.
 fs.copyFileSync(file(b),file(a));assert.equal(read(a).status,'HOLD_INVALID');assert.equal(read(a).proposal,undefined);
 fs.writeFileSync(file(a),orig);fs.copyFileSync(file(a),file(a,2));assert.equal(read(a,2).status,'HOLD_INVALID');
 assert.equal(readRoomDocument(dir,req(a),{...a,fence:1}).status,'HOLD_INVALID');
 assert.equal(readRoomDocument(dir,req(a),{...a,pin:{...pin,tree:'c'.repeat(40)}}).status,'HOLD_INVALID');
 assert.equal(readRoomDocument(dir,req(a),{...a,stopped:true}).status,'HOLD_INVALID');
 assert.deepEqual(read(b),rb);
});

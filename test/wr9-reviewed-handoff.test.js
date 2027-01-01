'use strict';
// Local staging proof: recorded public-text result -> reviewed Markdown -> native role notes.
// No provider request, commands from model output, agent dispatch, or live server writes.
process.env.OPENDUET_SANDBOX='off';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
const W=require('../testlib/workroom');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
test('WR9 real recorded proposal and separate review reach existing native role streams', {timeout:60000,skip:!process.env.WR9_REAL_RECEIPT||W.LAB_SKIP},async()=>{
 const bytes=fs.readFileSync(process.env.WR9_REAL_RECEIPT);
 const expected='9378cc79f4e8447edebc259bec1876627ecabdc8bc21f6504079984086e3b8c7';
 assert.equal(sha(bytes),expected,'bind exact previously reviewed receipt');
 const {reviewedSummary}=await import('../core/workroom-reviewed-summary.mjs');
 const recorded=JSON.parse(bytes);
 const proposal=reviewedSummary(bytes,{receiptSha256:expected,decision:'ACCEPT_FACTS_ONLY',reviewerClaim:'Independent reviewer (caller assertion)'});
 assert.equal(proposal.status,'REVIEWED_PROPOSAL');
 assert.equal(proposal.authority,'NONE');
 assert.equal(proposal.callerFacts.commit,'e90f4b78ff3f3d1d08e4982fa45812943fdc715d');
 assert.equal(proposal.source.proposalTextSha256,sha(recorded.text));
 assert.equal(proposal.artifact.sha256,sha(proposal.artifact.text));
 let s,stream,other;
 try{
  s=await W.labServer();
  const a=await W.setupRoom(s,{title:'B37 reviewed public summary'}), b=await W.setupRoom(s,{title:'Independent room',repo:a.repo});
  stream=W.collect(s,a.room);other=W.collect(s,b.room);
  await W.until(()=>stream.hello&&other.hello,'two subscriptions',5000);
  const before=JSON.stringify(await W.roomEvents(s,a.room));
  const writerText='Recorded public writer proposal (untrusted prose retained by digest; no authority): '+proposal.source.proposalTextSha256;
  const f=proposal.callerFacts; const reviewerText='Facts-only ACCEPT (caller-attested): CI jobs '+f.jobsPassed+'/'+f.jobsTotal+'; pytest '+f.testPassed+' passed, '+f.testSkipped+' skipped, '+f.testFailed+' failed; staging only. Artifact sha256 '+proposal.artifact.sha256; assert.ok(reviewerText.length<=280);
  const route='/api/workroom/rooms/'+a.room+'/notes';
  assert.equal((await W.api(s,a.tokens.wri,'POST',route,{text:writerText})).status,202);
  assert.equal((await W.api(s,a.tokens.rev,'POST',route,{text:reviewerText})).status,202);
  await W.until(()=>stream.notes.length===2,'writer/reviewer notes',5000);
  assert.deepEqual(stream.notes.map(n=>[n.role,n.text,n.authority,n.ephemeral]),[['writer',writerText,'NONE',true],['reviewer',reviewerText,'NONE',true]]);
  assert.equal(other.notes.length,0);
  assert.equal(JSON.stringify(await W.roomEvents(s,a.room)),before);
  assert.equal(sha(fs.readFileSync(process.env.WR9_REAL_RECEIPT)),expected);
  console.log('WR9_NATIVE_REVIEWED_HANDOFF_PASS roles=writer,reviewer room_isolated=true task_log_unchanged=true provider_calls=0 receipt_unchanged=true artifact='+proposal.artifact.sha256);
 }finally{if(stream)stream.client.close();if(other)other.client.close();if(s)await s.kill();}
});

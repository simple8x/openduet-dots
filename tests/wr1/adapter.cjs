'use strict';
// Offline WR1 adapter. Server-issued one-shot start is the admission boundary.
// No command from the event, no provider config, no replay of unknown work.
const { StreamClient, request, sha256 } = require('../../core/workroom-client');
const { canonical } = require('../../core/workroom-store');
const crypto = require('crypto');
const assert = require('node:assert/strict');
function checkSnapshot(snap) {
  let hash = '0'.repeat(64);
  assert.equal(snap.status, 200);
  assert.equal((snap.json.held || []).length, 0);
  const events = snap.json.events;
  for (let i = 0; i < events.length; i++) {
    assert.equal(events[i].seq, i + 1); assert.equal(events[i].prev, hash);
    hash = sha256(`${canonical(events[i])}\n`);
  }
  assert.deepEqual(snap.json.head, {seq:events.length,hash});
  return {events, head:snap.json.head};
}
function checkLane(result, rec, hash, candidateSha) {
  assert.equal(result.status, 'PASS_WR1_LANE');
  for (const [key, value] of Object.entries({event_hash:hash,room:rec.room,task:rec.taskId,event:rec.eventId,base:rec.pin.base,tree:rec.pin.tree,candidate_sha256:candidateSha,aios:'OBSERVED',fake_wire:2,external_model_calls:0,production:'HOLD'})) assert.equal(result[key], value, key);
  for (const key of ['effect','operation','session','plan','receipt_sha256','attestation_sha256','journal_sha256']) assert.match(result[key], /^[0-9a-f]{64}$/);
  assert.equal(new Set([result.timon_uid,result.receiver_uid,result.observer_uid]).size,3);
}
// This helper is invoked only by the offline CI fixture, with a fixed local lane.
// It consumes one assignment. A second process can read the event but can't
// start the lane: the persistent start is consumed regardless of nonce.
async function subscribe({port,room,token,expectedPin,expectedContract,candidateSha,runLane,publish,ready, timeoutMs=150000}) {
  const headers={authorization:`Workroom ${token}`};
  const api=(method,suffix,body)=>request({port,method,path:`/api/workroom/rooms/${room}${suffix}`,headers,body});
  const me=(await api('GET','')).json?.you;
  assert.equal(me?.role,'writer');
  const {events,head}=checkSnapshot(await api('GET','/events?after=0'));
  // Catch-up scan is only for the committed snapshot, not periodic reads.
  if(events.some(r=>r.type==='room.stopped')) return {status:'STOPPED'};
  const queue=[]; let running=false,finished=false,client,timer;
  return new Promise((resolve,reject)=>{
    function finish(err,value){if(finished)return;finished=true;clearTimeout(timer);client?.close();err?reject(err):resolve(value);}
    async function handle(rec, hash) {
      assert.equal(rec.room,room);
      if(rec.type==='room.stopped') return finish(null,{status:'STOPPED'});
      if(rec.type!=='task.assigned'||rec.payload.assignee!==me.principal){const ack=await api('POST','/ack',{seq:rec.seq,eventId:rec.eventId});assert.equal(ack.status,200);return;}
      assert.equal(rec.role,'planner');assert.equal(rec.fence,0);
      assert.deepEqual(rec.pin,expectedPin);assert.deepEqual(rec.payload.contract,expectedContract);
      assert.equal(hash,sha256(`${canonical(rec)}\n`));
      if(queue.some(([r])=>r.type==='room.stopped'))return finish(null,{status:'STOPPED'});
      const start=await api('POST','/starts',{cause:rec.eventId,nonce:crypto.randomBytes(16).toString('hex'),fence:rec.fence});
      if(start.status!==201 || start.json?.status!=='started')return finish(null,{status:'HOLD',code:start.json?.code});
      // A lost or refused start, lane failure or uncertain publication NEVER
      // re-enters this step. No retry loop. Reconnect is a new reader only.
      if(finished)return; // STOP or disconnect while admission was outstanding
      const triggeredAt=Date.now();
      const result=await runLane({record:rec,event_hash:hash});
      checkLane(result,rec,hash,candidateSha);
      if(finished)return; // timeout/STOP/disconnect: never publish late result
      const artifact=await publish(rec,result);
      if(finished)return;
      const ack=await api('POST','/ack',{seq:rec.seq,eventId:rec.eventId});
      assert.equal(ack.status,200);
      finish(null,{status:'PUBLISHED',result,artifact,triggeredAt,commitAt:Date.parse(rec.at)});
    }
    async function pump(){if(running||finished)return;running=true;try{while(queue.length&&!finished){const [r,h]=queue.shift();await handle(r,h);}}catch(e){finish(e);}finally{running=false;}}
    client=new StreamClient({port,room,auth:headers,lastEventId:head.seq,lastHash:head.hash}).start();
    timer=setTimeout(()=>finish(new Error('WR1 timed out (HOLD; no retry)')),timeoutMs);
    client.on('hello',()=>ready?.());
    client.on('record',(rec,meta)=>{queue.push([rec,meta.hash]);if(rec.type==='room.stopped')finish(null,{status:'STOPPED'});else void pump();});
    client.on('close',why=>finish(new Error(`WR1 disconnected: ${why} (HOLD)`)));
    client.on('refused',r=>finish(new Error(`WR1 stream refused: ${r.status}`)));
    // Snapshot assignments are processed only once the stream is registered;
    // a persisted start already existing refuses another execution.
    for(const rec of events)queue.push([rec,sha256(`${canonical(rec)}\n`)]);
    void pump();
  });
}
module.exports={subscribe,checkLane,checkSnapshot};

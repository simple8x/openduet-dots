'use strict';
// The planner is a separate protocol participant. Arming is not starting. Only
// the durable, owner-authenticated sample.requested event may generate the
// deterministic task assignment; replay publishes the same proposal (no effect).
const assert = require('node:assert/strict');
const { StreamClient, request, sha256 } = require('../../core/workroom-client');
const { canonical } = require('../../core/workroom-store');
const { checkSnapshot } = require('./adapter.cjs');
async function armPlanner({port,room,token,pin,contract,assignee='wri',timeoutMs=150000}) {
  const headers={authorization:`Workroom ${token}`};
  const api=(method,suffix,body)=>request({port,method,path:`/api/workroom/rooms/${room}${suffix}`,headers,body});
  const me=(await api('GET','')).json?.you;assert.equal(me?.role,'planner');
  const {events,head}=checkSnapshot(await api('GET','/events?after=0'));
  assert.ok(!events.some(e=>e.type==='room.stopped'),'stopped room');
  const readyId=`sample-ready-${sha256(room).slice(0,40)}`;
  const arm={eventId:readyId,type:'sample.ready',taskId:null,sessionId:'wr1-planner',causalId:null,fence:0,pin,artifact:null,payload:{kind:'wr1-offline',assignee,contract}};
  let client, timer, busy=false,finished=false,seenReady=false;
  let resolveReady,rejectReady,resolveDone,rejectDone;
  const ready=new Promise((r,j)=>{resolveReady=r;rejectReady=j;}),done=new Promise((r,j)=>{resolveDone=r;rejectDone=j;});
  // The owner can STOP before or during arming. Never launch outside the room.
  const finish=(err,val)=>{if(finished)return;finished=true;clearTimeout(timer);client?.close();if(err){rejectReady(err);rejectDone(err);}else resolveDone(val);};
  const queue=[...events];
  async function pump(){if(busy||finished)return;busy=true;try{while(queue.length&&!finished){
    const rec=queue.shift();assert.equal(rec.room,room);
    if(rec.type==='room.stopped'){finish(new Error('sample STOP'));return;}
    if(rec.type==='sample.ready'){assert.equal(rec.eventId,readyId);assert.equal(rec.producer,me.principal);assert.deepEqual(rec.payload,arm.payload);seenReady=true;}
    if(rec.type==='sample.requested'){
      assert.ok(seenReady);assert.equal(rec.producer,'owner');assert.equal(rec.role,'owner');assert.equal(rec.causalId,readyId);assert.deepEqual(rec.pin,pin);assert.equal(rec.fence,0);
      if(queue.some(x=>x.type==='room.stopped'))throw new Error('sample STOP');
      const proposal={eventId:`asg-${sha256(rec.eventId).slice(0,40)}`,type:'task.assigned',taskId:'wr1',sessionId:'wr1-planner',causalId:rec.eventId,fence:rec.fence,pin,artifact:null,payload:{assignee,contract}};
      const result=await api('POST','/events',proposal);assert.ok([200,201].includes(result.status),JSON.stringify(result.json));
      const ack=await api('POST','/ack',{seq:rec.seq,eventId:rec.eventId});assert.equal(ack.status,200);
      finish(null,{proposal,requestId:rec.eventId,status:result.status});return;
    }
    const ack=await api('POST','/ack',{seq:rec.seq,eventId:rec.eventId});assert.equal(ack.status,200);
  }}catch(e){finish(e);}finally{busy=false;}}
  client=new StreamClient({port,room,auth:headers,lastEventId:head.seq,lastHash:head.hash}).start();
  timer=setTimeout(()=>finish(new Error('sample start timeout: HOLD')),timeoutMs);
  client.on('hello',()=>{void (async()=>{try{const res=await api('POST','/events',arm);assert.ok([200,201].includes(res.status),JSON.stringify(res.json));resolveReady(readyId);await pump();}catch(e){finish(e);}})();});
  client.on('record',(rec,meta)=>{if(meta.hash!==sha256(`${canonical(rec)}\n`))return finish(new Error('sample event digest mismatch'));queue.push(rec);void pump();});
  client.on('close',why=>finish(new Error(`planner stream closed: ${why}`)));client.on('refused',()=>finish(new Error('planner stream refused')));
  return {ready,done,close:()=>finish(new Error('sample launcher closed'))};
}
module.exports={armPlanner};

'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const path=require('node:path');
const {createControl,fenceConfirmed,stopObservation,operatorControlRoute}=require('../core/aios-task-control');
test('B26 bridge defaults disabled; invalid private pin is fail closed, never a URL or fallback',async()=>{
  const off=createControl(undefined);assert.equal(off.enabled,false);
  const bad=createControl('/missing-private-pin');assert.equal(bad.enabled,true);
  assert.deepEqual(await bad.call('plan'),{ok:false,status:'UNKNOWN',authority:'NONE',value:null});
  assert.equal((await bad.call('shell')).status,'UNKNOWN');
});
test('B26 STOP reports remote local fence only, never provider cancellation',()=>{
  for(const reply of [null,{ok:true,status:'OK',value:{}},{ok:false,status:'UNKNOWN'},{ok:false,status:'DENIED'}]){
    assert.equal(fenceConfirmed(reply),false);assert.equal(stopObservation(reply).local_fence,'UNKNOWN');
    assert.equal(stopObservation(reply).provider_cancel,'NOT_CONFIRMED');
  }
  const r={ok:true,status:'OK',value:{state:'STOPPED_LOCAL',local_fence:'CONFIRMED',provider_cancel:'NOT_CONFIRMED'}};
  assert.deepEqual(stopObservation(r),{local_fence:'CONFIRMED',provider_cancel:'NOT_CONFIRMED',authority:'NONE'});
});
test('B26 operator route only, pause blocks plan, no caller task/path/operation, unknown never confirmed',async()=>{
  const calls=[];const control={enabled:true,call:async op=>{calls.push(op);return {ok:false,status:'UNKNOWN',value:null,authority:'NONE'};}};
  const ctx={control,admitted:true,paused:false};
  const run=(route,body={},extra={})=>operatorControlRoute('POST',route,body,{...ctx,...extra});
  assert.equal(await run('/api/tasks/task_x/resume'),null);
  assert.equal(await run('/api/chat'),null);
  assert.equal(await run('/api/aios-control/exec'),null);
  assert.equal((await run('/api/aios-control/start',{task:'evil'})).status,400);
  assert.equal((await run('/api/aios-control/start',{}, {paused:true})).body.code,'paused');
  assert.equal((await run('/api/aios-control/start',{}, {admitted:false})).body.code,'sandbox_required');
  assert.deepEqual(calls,[]);
  assert.equal((await run('/api/aios-control/status',{}, {paused:true})).status,504);
  assert.equal((await run('/api/aios-control/stop',{}, {paused:true})).status,504);
  assert.equal((await run('/api/aios-control/start')).status,504);
  assert.deepEqual(calls,['status','stop','plan']);
});
test('B26 pure Python strict reply validation',()=>{
  const r=spawnSync('/usr/bin/python3',['-I','-B',path.join(__dirname,'../testlib/aios-task-control-probe.py'),'Contract.test_identity_and_malformed'],{encoding:'utf8',timeout:10000});
  assert.equal(r.status,0,r.stderr||r.error?.message);
});
test('B26 real kernel peer identity and framed JSON transport', {skip:process.platform!=='linux'},()=>{
  const r=spawnSync('/usr/bin/python3',['-I','-B',path.join(__dirname,'../testlib/aios-task-control-probe.py')],{encoding:'utf8',timeout:20000});
  assert.equal(r.status,0,r.stderr||r.error?.message);
});

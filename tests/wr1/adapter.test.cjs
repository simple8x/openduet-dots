'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {checkSnapshot,checkLane}=require('./adapter.cjs');
const {canonical}=require('../../core/workroom-store');const {sha256}=require('../../core/workroom-client');
const rec={seq:1,prev:'0'.repeat(64),room:'wr-x',taskId:'x',eventId:'asg-x',pin:{base:'b',tree:'t'}};
const h=sha256(`${canonical(rec)}\n`),sha='a'.repeat(64);
const lane={status:'PASS_WR1_LANE',event_hash:h,room:rec.room,task:rec.taskId,event:rec.eventId,base:'b',tree:'t',candidate_sha256:sha,aios:'OBSERVED',fake_wire:2,external_model_calls:0,production:'HOLD',effect:sha,operation:sha,session:sha,plan:sha,receipt_sha256:sha,attestation_sha256:sha,journal_sha256:sha,timon_uid:1,receiver_uid:2,observer_uid:3};
test('WR1 exact snapshot hash, no gap or held record',()=>{const snap={status:200,json:{head:{seq:1,hash:h},events:[rec],held:[]}};assert.doesNotThrow(()=>checkSnapshot(snap));for(const bad of [{...snap,json:{...snap.json,held:[1]}},{...snap,json:{...snap.json,head:{seq:2,hash:h}}},{...snap,json:{...snap.json,events:[{...rec,taskId:'wrong'}]}}])assert.throws(()=>checkSnapshot(bad));});
test('WR1 result binds exact event, pin, candidate and separated observer; false green refused',()=>{assert.doesNotThrow(()=>checkLane(lane,rec,h,sha));for(const [key,value] of Object.entries({event_hash:'wrong',room:'wrong',task:'wrong',event:'wrong',base:'wrong',tree:'wrong',candidate_sha256:'wrong',aios:'DISPATCHED',fake_wire:3,external_model_calls:1,production:'GO',receipt_sha256:'wrong',observer_uid:2}))assert.throws(()=>checkLane({...lane,[key]:value},rec,h,sha),{name:'AssertionError'},'reject '+key);});

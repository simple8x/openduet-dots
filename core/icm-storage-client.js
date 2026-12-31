'use strict';
// Offline prototype: one dedicated process handles blocking SQLite and Git reads.
// This is availability separation, not OS privilege isolation. No implicit restart,
// queue growth, replay, or fallback. Epoch belongs to the controller, not the worker.
const {fork}=require('node:child_process');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const {IcmError}=require('./icm');
const METHODS=new Set(['status','tasks','entries','context','briefFor','briefLines','decisionBodyFor','decide','bind','roundtable','exportBundle','importSnapshot']);
const noArg=new Set(['status','tasks','entries','briefLines','roundtable','exportBundle','importSnapshot']);
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const size=o=>Buffer.byteLength(JSON.stringify(o));
const refusal=(code,msg,status=409)=>new IcmError(code,msg,status);
class IcmStorageClient extends EventEmitter{
 constructor({cfg,dataDir,maxMessageBytes,deadlineMs,epoch,isPaused}){
  super();
  if(cfg?.storage!=='sqlite-lab'||!Number.isSafeInteger(maxMessageBytes)||maxMessageBytes<1024||maxMessageBytes>2*1024*1024||!Number.isSafeInteger(deadlineMs)||deadlineMs<1||typeof epoch!=='function'||typeof isPaused!=='function')throw refusal('config','explicit worker fixture limits and controller fence required');
  this.cap=maxMessageBytes;this.deadlineMs=deadlineMs;this.epoch=epoch;this.isPaused=isPaused;this.seq=0;this.pending=null;this.state='STARTING';this.child=null;
  const init={type:'init',cfg:{...cfg,repoMap:[...cfg.repoMap]},dataDir,maxMessageBytes};
  if(size(init)>this.cap)throw refusal('rpc_too_large','worker init exceeds cap');
  this.child=fork(path.join(__dirname,'icm-storage-worker.js'),[],{execArgv:[],env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8',LC_ALL:'C.UTF-8',HOME:'/nonexistent',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},stdio:['ignore','ignore','ignore','ipc'],serialization:'json'});
  this.exited=new Promise(resolve=>{this.child.once('exit',(code,signal)=>resolve({code,signal}));this.child.once('error',()=>{if(!this.child.pid)resolve({code:null,signal:null,spawnFailed:true})})});
  // Attach all listeners before sending; never auto-respawn.
  this.ready=new Promise((resolve,reject)=>{this.pending={kind:'init',resolve,reject,timer:setTimeout(()=>this.latch('worker_init_timeout'),this.deadlineMs)}});
  this.ready.catch(()=>{});
  this.child.on('error',()=>this.latch('worker_error'));
  this.child.on('disconnect',()=>this.latch('worker_disconnected'));
  this.child.on('exit',()=>this.latch('worker_exit'));
  this.child.on('message',m=>this.receive(m));
  try{this.child.send(init,e=>{if(e)this.latch('worker_send_failed')})}catch{this.latch('worker_send_failed')}
 }
 finish(ok,value){const p=this.pending;if(!p)return;this.pending=null;clearTimeout(p.timer);ok?p.resolve(value):p.reject(value)}
 latch(reason){
  if(this.state==='CLOSED'||this.state==='HOLD')return;
  this.state='HOLD';this.reason=reason;
  this.finish(false,refusal('outcome_unknown',reason+'; no automatic retry',503));
 }
 receive(m){
  if(this.state==='HOLD'||this.state==='CLOSED')return;
  try{if(size(m)>this.cap){this.latch('rpc_reply_limit');return}}catch{this.latch('rpc_malformed');return}
  const p=this.pending;
  if(!p){this.latch('unexpected_reply');return}
  if(p.kind==='init'){
   if(exact(m,['type','pid','runtime'])&&m.type==='ready'&&m.pid===this.child.pid){this.state='READY';this.runtime=m.runtime;this.finish(true,m.runtime);return}
   this.latch('worker_init_refused');return;
  }
  if(m?.type==='started'&&exact(m,['type','seq'])&&m.seq===p.seq&&!p.started){p.started=true;this.emit('started',m.seq);return}
  const good=exact(m,['type','seq','ok','value'])&&m.ok===true;
  const bad=exact(m,['type','seq','ok','code','status'])&&m.ok===false&&typeof m.code==='string'&&Number.isSafeInteger(m.status);
  if(m?.type!=='result'||m.seq!==p.seq||!p.started||(!good&&!bad)){this.latch('rpc_reply_mismatch');return}
  // STOP may have arrived during DB/Git blocking. The context mutation may be durable,
  // but no stale result can authorize a launch or be reported successful by this controller.
  if(this.epoch()!==p.epoch||this.isPaused()){this.latch('stale_epoch_after_storage_call');return}
  if(bad&&m.code==='outcome_unknown'){this.latch('worker_commit_unknown');return}
  if(bad){this.finish(false,refusal(m.code,'ICM storage refused',m.status));return}
  this.finish(true,m.value);
 }
 async call(method,...args){
  if(!METHODS.has(method)||args.length!==(noArg.has(method)?0:1))throw refusal('rpc_method','method refused',400);
  await this.ready;
  if(this.state!=='READY')throw refusal('outcome_unknown','worker latched; no retry',503);
  if(this.isPaused())throw refusal('paused','controller stopped');
  if(this.pending)throw refusal('storage_busy','one pending request; no queue',429);
  const seq=this.seq+1,m={type:'call',seq,method,args};
  if(size(m)>this.cap)throw refusal('rpc_too_large','request exceeds cap',413);
  this.seq=seq;
  return new Promise((resolve,reject)=>{
   this.pending={kind:'call',seq,epoch:this.epoch(),resolve,reject,started:false,timer:setTimeout(()=>this.latch('storage_deadline'),this.deadlineMs)};
   try{this.child.send(m,e=>{if(e)this.latch('worker_send_failed')})}catch{this.latch('worker_send_failed')}
  });
 }
 // The control path invokes this immediately when its durable STOP epoch advances.
 // Do not await the worker or pretend cancellation; late messages are discarded.
 invalidate(){if(this.pending?.kind==='call')this.latch('controller_stop_during_storage')}
 async close(){
  if(this.state!=='CLOSED'){this.finish(false,refusal('outcome_unknown','worker closing',503));this.state='CLOSED';if(this.child.connected)this.child.disconnect();this.child.kill('SIGTERM')}
  const timer=setTimeout(()=>this.child.kill('SIGKILL'),this.deadlineMs);
  try{return await this.exited}finally{clearTimeout(timer)}
 }
}
module.exports={IcmStorageClient};

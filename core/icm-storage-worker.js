'use strict';
// Dedicated ICM context-process entrypoint (offline candidate). No model, grant, provider, shell
// request or authority API. One IPC request at a time from trusted parent, not a public RPC server.
const {IcmService}=require('./icm-service');
const {IcmError}=require('./icm');
const METHODS=new Set(['status','tasks','entries','context','briefFor','briefLines','decisionBodyFor','decide','bind','roundtable','exportBundle','importSnapshot']);
const noArg=new Set(['status','tasks','entries','briefLines','roundtable','exportBundle','importSnapshot']);
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const encodedSize=o=>Buffer.byteLength(JSON.stringify(o));
let service=null,nodeCap=0,last=0;
function die(){try{service?.ledger.close()}catch{}process.exit(71)}
function send(m){
 if(!process.connected||encodedSize(m)>nodeCap)die();
 process.send(m,e=>{if(e)die()});
}
process.on('disconnect',()=>{try{service?.ledger.close()}catch{}process.exit(0)});
process.on('message',m=>{
 if(!service){
  if(!exact(m,['type','cfg','dataDir','maxMessageBytes'])||m.type!=='init'||m.cfg?.storage!=='sqlite-lab'||!Number.isSafeInteger(m.maxMessageBytes)||m.maxMessageBytes<1024||m.maxMessageBytes>2*1024*1024)die();
  nodeCap=m.maxMessageBytes;
  if(encodedSize(m)>nodeCap)die();
  try{
   const cfg={...m.cfg,repoMap:new Map(m.cfg.repoMap)};
   service=new IcmService(cfg,m.dataDir);
   send({type:'ready',pid:process.pid,runtime:service.ledger.info});
  }catch(e){send({type:'init_error',code:e.code||'storage_hold'});die()}
  return;
 }
 if(!exact(m,['type','seq','method','args'])||m.type!=='call'||!Number.isSafeInteger(m.seq)||m.seq!==last+1||!METHODS.has(m.method)||!Array.isArray(m.args)||m.args.length!==(noArg.has(m.method)?0:1)||encodedSize(m)>nodeCap)die();
 last=m.seq;
 // For synthetic acceptance barriers: started means admitted by this worker, NOT DB COMMIT.
 send({type:'started',seq:m.seq});
 try{
  let args=m.args;
  if(['context','briefFor','bind'].includes(m.method)&&args[0]?.repo?.cwd){const input=args[0];args=[{...input,remote:require('./git').remoteUrl(input.repo.cwd)}]}
  const value=service[m.method](...args);
  const response={type:'result',seq:m.seq,ok:true,value};
  // An oversized response after a write is UNKNOWN, never claim the write failed.
  if(encodedSize(response)>nodeCap)die();
  send(response);
 }catch(e){
  if(!(e instanceof IcmError))die();
  send({type:'result',seq:m.seq,ok:false,code:e.code,status:e.status||409});
 }
});

'use strict';
// OpenDuet is only the operator coordinator. The existing AIOS signed
// receipt/authority and pinned Orchestra verifier remain independent facts.
const fs=require('node:fs');const path=require('node:path');const crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const PINS=Object.freeze({aios:'a46d6af9b1a936142f9f7a076d6a4b07139213bc',timon:'0a185945df9a5fbd0956e4729d1c4bb1de8f26ac',orchestra:'777e41dd52edbf01456f7438d4d7dbb56ad7b375'});
const hex=(x,n=64)=>typeof x==='string'&&new RegExp('^[0-9a-f]{'+n+'}$').test(x);
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
function requireFact(x,msg){if(!x)throw Error(msg);}
function record(root,name,obj){
  const p=path.join(root,name+'.json'),fd=fs.openSync(p,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  try{fs.writeFileSync(fd,JSON.stringify(obj)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  const d=fs.openSync(root,'r');try{fs.fsyncSync(d);}finally{fs.closeSync(d);}
}
function receiptBound(r,p){
  return r&&r.stage==='public-receipt'&&r.verdict==='PASS'&&r.operation===p.expected_operation&&
    r.aios===PINS.aios&&r.timon===PINS.timon&&r.orchestra===PINS.orchestra&&r.terminal==='PASS'&&
    r.new_model_calls===0&&r.cost_usd===0&&r.free_only===true&&r.authority==='NONE'&&
    ['operation','effect','artifact_sha256','receipt_sha256','review_proof','suite_sha256','runner_sha256','facts_sha256'].every(k=>hex(r[k]))&&
    ['candidate_sha','tree_sha','base_sha'].every(k=>hex(r[k],40))&&
    typeof r.mission==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(r.mission)&&
    Number.isSafeInteger(r.cases)&&r.cases>0&&r.cases<=256;
}
function verifiedBound(v,r){
  return v&&v.stage==='public-review'&&v.verdict==='PASS'&&v.orchestra===PINS.orchestra&&v.aios===PINS.aios&&
    ['operation','artifact_sha256','receipt_sha256','review_proof','suite_sha256','runner_sha256','facts_sha256','candidate_sha','tree_sha','base_sha','cases'].every(k=>v[k]===r[k])&&
    v.source_read_only===true&&v.source_unchanged===true&&v.failed===0&&v.skipped===0&&v.new_model_calls===0&&
    hex(v.decision_sha256)&&typeof v.evidence_id==='string'&&/^ev_[0-9a-f]{12}$/.test(v.evidence_id);
}
function runPublicStage(plan,invoke){
  requireFact(hex(plan.expected_operation),'exact existing operation required');
  const root=plan.root,st=fs.lstatSync(root);
  requireFact(path.isAbsolute(root)&&fs.realpathSync(root)===root&&st.isDirectory()&&!st.isSymbolicLink()&&st.uid===process.getuid()&&(st.mode&0o077)===0&&fs.readdirSync(root).length===0,'fresh private stage root required');
  const body={...plan,pins:PINS,scope:'COMMITTED_PUBLIC_WRITER_OBSERVE_ONLY',publish:false};
  const plan_digest=hash(JSON.stringify(body));record(root,'plan',{...body,plan_digest});
  try{
    record(root,'01-observe',{state:'OBSERVING_EXISTING',plan_digest,new_model_calls:0});
    const r=invoke('public-receipt',root);requireFact(receiptBound(r,plan),'unproven or rebound committed writer receipt');
    record(root,'02-receipt',{state:'OBSERVED',plan_digest,receipt:r});
    const v=invoke('public-review',root);requireFact(verifiedBound(v,r),'independent review evidence mismatch');
    const result={status:'PASS_PUBLIC_WRITER_STACK_REFERENCE',production:'HOLD',publication:'NONE',new_model_calls:0,pins:PINS,operation:r.operation,mission:r.mission,receipt:r,verification:v};
    record(root,'03-terminal',{state:'VERIFIED_REFERENCE',plan_digest,result});return result;
  }catch(e){record(root,'99-hold',{state:'HOLD',plan_digest,retry:false,reason:String(e.message||e).slice(0,180)});throw e;}
}
function invokePython(python,phase,root){
  const helper=path.resolve(__dirname,'../scripts/stack-public-writer.py');
  const p=spawnSync(python,['-I','-B',helper,phase,root],{shell:false,encoding:'utf8',timeout:phase==='public-review'?240000:120000,maxBuffer:65536,env:{PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',HOME:root}});
  if(p.error||p.signal||p.status!==0){let message=phase+' failed or interrupted';
    try{const j=JSON.parse(p.stdout.trim().split('\n').pop());if(j.stage===phase&&typeof j.error==='string')message=j.error.slice(0,180);}catch{}
    throw Error(message);}
  return JSON.parse(p.stdout.trim().split('\n').pop());
}
module.exports={PINS,runPublicStage,receiptBound,verifiedBound,invokePython};

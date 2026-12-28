'use strict';
// Explicit operator-only, one-shot staging lane. No scheduler or publication
// authority. Write-ahead phase records prevent an ambiguous launch being retried.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const PINS = Object.freeze({
  duet_base:'57a79996623832cdd41ff6020b5fe8a5264af752',
  aios:'6def63d134f00a1fa48fea44479701f6bad24942',
  timon:'0a185945df9a5fbd0956e4729d1c4bb1de8f26ac',
  orchestra:'777e41dd52edbf01456f7438d4d7dbb56ad7b375'
});
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
const hex = (x,n=64) => typeof x==='string' && new RegExp('^[0-9a-f]{'+n+'}$').test(x);
function insist(value, message) { if (!value) throw new Error(message); }
function dirSync(dir) { const fd=fs.openSync(dir,'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
function appendExclusive(file, obj) {
  const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  try { fs.writeFileSync(fd,JSON.stringify(obj)+'\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  dirSync(path.dirname(file));
}
function privateRoot(root) {
  insist(path.isAbsolute(root) && fs.realpathSync(root)===root,'stage root must be absolute and canonical');
  const st=fs.lstatSync(root);
  insist(st.isDirectory() && !st.isSymbolicLink() && st.uid===process.getuid() && (st.mode&0o077)===0,'stage root must be private');
  insist(fs.readdirSync(root).length===0,'stage root not fresh; never retry an ambiguous operation');
}
function receiptIsBound(r, mode) {
  return r && r.stage==='timon' && r.mode===mode && r.verdict==='PASS' &&
    hex(r.operation) && hex(r.effect) && hex(r.artifact_sha256) &&
    hex(r.candidate_content_tree) && hex(r.input_content_tree) &&
    typeof r.mission==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(r.mission) &&
    r.route==='opencode/deepseek-v4.1-flash-free' && r.cost_usd===0 &&
    r.free_only===true && r.terminal==='PASS' &&
    r.new_missions===(mode==='launch'?1:0) && r.aios===PINS.aios &&
    r.timon===PINS.timon;
}
function verificationIsBound(v,r) {
  return v && v.stage==='orchestra' && v.verdict==='PASS' && v.orchestra===PINS.orchestra &&
    v.operation===r.operation && v.artifact_sha256===r.artifact_sha256 &&
    v.candidate_content_tree===r.candidate_content_tree &&
    hex(v.candidate_sha,40) && hex(v.tree_sha,40) && hex(v.base_sha,40) &&
    v.source_read_only===true && v.source_unchanged===true &&
    v.cases===2 && v.failed===0 && v.skipped===0 && typeof v.evidence_id==='string' && /^ev_[0-9a-f]{12}$/.test(v.evidence_id) &&
    hex(v.suite_sha256) && hex(v.oracle_sha256);
}
function runStage(plan, invoke) {
  insist(['launch','observe'].includes(plan.mode),'invalid mode');
  privateRoot(plan.root);
  const planBody={...plan,pins:PINS,scope:'PUBLIC_SYNTHETIC_FIXTURE_ONLY',publish:false};
  const planDigest=hash(JSON.stringify(planBody));
  appendExclusive(path.join(plan.root,'plan.json'),{...planBody,plan_digest:planDigest});
  const record=(n,state,extra={})=>appendExclusive(path.join(plan.root,n+'.json'),{state,plan_digest:planDigest,...extra});
  try {
    const p=invoke('prepare',plan.root);
    insist(p && p.stage==='prepare' && p.ready===true && p.aios===PINS.aios && p.orchestra===PINS.orchestra,'preflight refused');
    record('01-ready','READY');
    // A crash, timeout or missing reply after this durable marker is UNKNOWN;
    // neither restart nor any loop in this lane can dispatch again.
    record('02-attempt',plan.mode==='launch'?'SUBMISSION_UNKNOWN':'OBSERVING_EXISTING');
    const r=invoke('timon',plan.root);
    insist(receiptIsBound(r,plan.mode),'Timon receipt not proven; no retry');
    if(plan.mode==='observe') insist(r.operation===plan.expected_operation,'wrong existing operation');
    record('03-proposal','OBSERVED',{receipt:r});
    const v=invoke('orchestra',plan.root);
    insist(verificationIsBound(v,r),'Orchestra evidence not proven or not bound');
    const result={status:'PASS_STACK_REFERENCE',production:'HOLD',publication:'NONE',mode:plan.mode,
      pins:PINS,operation:r.operation,mission:r.mission,receipt:r,verification:v};
    record('04-terminal','VERIFIED_REFERENCE',{result});
    return result;
  } catch(e) {
    record('99-hold','HOLD',{reason:String(e.message||e).slice(0,180),retry:false});
    throw e;
  }
}
function invokePython(python, phase, root) {
  const helper=path.resolve(__dirname,'../scripts/stack-stage.py');
  const r=spawnSync(python,['-I',helper,phase,root],{
    shell:false,encoding:'utf8',timeout:phase==='timon'?660000:150000,maxBuffer:65536,
    env:{PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',HOME:root}
  });
  if(r.error || r.signal || r.status!==0) {
    // Preserve typed child result if present, never emit arbitrary subprocess logs.
    let code='adapter '+phase+' failed or interrupted';
    try { const j=JSON.parse(r.stdout.trim().split('\n').pop()); if(j.stage===phase && typeof j.error==='string') code=j.error.slice(0,180); } catch {}
    throw new Error(code);
  }
  return JSON.parse(r.stdout.trim().split('\n').pop());
}
module.exports={PINS,runStage,receiptIsBound,verificationIsBound,invokePython};

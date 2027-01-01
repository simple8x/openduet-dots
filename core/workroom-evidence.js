'use strict';
// Read-only operator evidence snapshot. This is presentation data, not an
// event, a grant, a release verdict, or a trigger for agents.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const MAX = 64 * 1024;
const SHA = /^[0-9a-f]{40}$/;
const H = /^[0-9a-f]{64}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._()/-]{0,119}$/;
const repo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
function fail() { throw new Error('invalid evidence snapshot'); }
function keys(o, fields) { if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).sort().join('|') !== fields.slice().sort().join('|')) fail(); }
function is(s, re) { return typeof s === 'string' && re.test(s); }
function count(n) { return Number.isSafeInteger(n) && n >= 0 && n <= 10000000; }
function validate(s) {
  keys(s, ['schema','handoff','ci']);
  if (s.schema !== 'workroom.evidence.v1' && s.schema !== 'workroom.evidence.v2') fail();
  const a = s.handoff;
  if (s.schema === 'workroom.evidence.v1') {
    keys(a, ['task','repo','base','candidate','tree','bundleSha256','bundleBytes','reportedPass','reportedSkip','checkedPass','checkedSkip']);
    if (!is(a.task,LABEL) || !is(a.repo,repo) || ![a.base,a.candidate,a.tree].every(x=>is(x,SHA)) || !is(a.bundleSha256,H) ||
        ![a.bundleBytes,a.reportedPass,a.reportedSkip,a.checkedPass,a.checkedSkip].every(count)) fail();
  } else {
    keys(a, ['task','repo','base','candidate','tree','bundleSha256','bundleBytes','reportedPass','reportedSkip','checkedPass','checkedSkip','checkedFail','checkedScope']);
    if (!is(a.task,LABEL) || !is(a.repo,repo) || ![a.base,a.candidate,a.tree].every(x=>is(x,SHA)) || !is(a.bundleSha256,H) ||
        ![a.bundleBytes,a.reportedPass,a.reportedSkip,a.checkedPass,a.checkedSkip,a.checkedFail].every(count) ||
        !is(a.checkedScope,LABEL)) fail();
  }
  const c = s.ci;
  keys(c,['repo','sha','run','jobs']);
  if (!is(c.repo,repo) || !is(c.sha,SHA) || !Number.isSafeInteger(c.run) || c.run<=0 || !Array.isArray(c.jobs) || !c.jobs.length || c.jobs.length>30) fail();
  const names = new Set();
  for(const j of c.jobs) {
    keys(j,['name','outcome','logSha256']);
    if(!is(j.name,LABEL) || names.has(j.name) || !['success','failure','cancelled','skipped','unknown'].includes(j.outcome) || !is(j.logSha256,H)) fail();
    names.add(j.name);
  }
  return s;
}
function readSnapshot(dataDir) {
  const file=path.join(dataDir,'workroom-evidence.json');
  let fd;
  try {
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const st=fs.fstatSync(fd); if(!st.isFile() || st.size>MAX || st.size===0) fail();
    const bytes=Buffer.alloc(MAX+1); let n=0,k; while(n<bytes.length && (k=fs.readSync(fd,bytes,n,bytes.length-n,null))>0)n+=k;
    if (n>MAX || n!==st.size) fail();
    const raw=bytes.subarray(0,n); const snapshot=validate(JSON.parse(raw.toString('utf8')));
    return {status:'AVAILABLE',authority:'NONE',snapshotSha256:crypto.createHash('sha256').update(raw).digest('hex'),snapshot};
  } catch(e) { return {status:e.code==='ENOENT'?'MISSING':'INVALID',authority:'NONE',snapshot:null}; }
  finally { if(fd!==undefined) fs.closeSync(fd); }
}
module.exports={validate,readSnapshot};

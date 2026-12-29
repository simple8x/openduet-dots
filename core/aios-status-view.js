'use strict';
// B23: presentation only. The trusted operator supplies an already verified,
// redacted snapshot and pins its exact bytes outside the HTTP API. The display
// does not authenticate AIOS, open its ledger, acquire permits or call a model.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PINS, receiptBound, verifiedBound } = require('./stack-public-writer');
const MAX_BYTES = 65536;
const hex = (v, n = 64) => typeof v === 'string' && new RegExp('^[0-9a-f]{' + n + '}$').test(v);
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(' ') === keys.split(' ').sort().join(' ');
const iso = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const states = new Set(['REGISTERED','CLAIMED','SUBMITTING','UNKNOWN_AFTER_SEND','OBSERVED','TERMINAL','CANCELLED_BEFORE_SEND']);
const invalid = () => { throw Error('invalid reference snapshot'); };

function statusView(s) {
  if (!s || s.authority !== 'NONE' || !states.has(s.state) || !uuid(s.mission) ||
      !['store','contract','effect'].every(k => hex(s[k])) ||
      !['OBSERVED','NOT_OBSERVED','NOT_EVALUATED'].includes(s.revocation) ||
      !['NOT_CONFIRMED','CONFIRMED_BEFORE_SEND'].includes(s.cancellation)) invalid();
  const submitted = ['SUBMITTING','UNKNOWN_AFTER_SEND','OBSERVED','TERMINAL'].includes(s.state);
  const observed = ['OBSERVED','TERMINAL'].includes(s.state);
  const terminal = s.state === 'TERMINAL';
  if (submitted ? !hex(s.operation) : s.operation !== null) invalid();
  if (observed ? !hex(s.receipt) : s.receipt !== null) invalid();
  if (terminal ? (!hex(s.decision) || !['PASS','FAIL'].includes(s.result)) : (s.decision !== null || s.result !== null)) invalid();
  if ((s.state === 'CANCELLED_BEFORE_SEND') !== (s.cancellation === 'CONFIRMED_BEFORE_SEND')) invalid();
  return { state:s.state, mission:s.mission, effect:s.effect, operation:s.operation,
    receipt:s.receipt, decision:s.decision, result:s.result, revocation:s.revocation, cancellation:s.cancellation };
}
function historyView(record) {
  const result = record?.result, r = result?.receipt, v = result?.verification;
  if (record?.state !== 'VERIFIED_REFERENCE' || !hex(record.plan_digest) ||
      result?.status !== 'PASS_PUBLIC_WRITER_STACK_REFERENCE' || result.production !== 'HOLD' ||
      result.publication !== 'NONE' || result.new_model_calls !== 0 ||
      !exact(result.pins,'aios timon orchestra') || !Object.keys(PINS).every(k=>result.pins[k]===PINS[k]) ||
      !receiptBound(r,{expected_operation:result.operation}) || !verifiedBound(v,r) || result.mission !== r.mission) invalid();
  return { mission:r.mission, effect:r.effect, operation:r.operation, candidate:r.candidate_sha,
    tree:r.tree_sha, base:r.base_sha, receipt:r.receipt_sha256, proof:r.review_proof,
    evidenceId:v.evidence_id, decision:v.decision_sha256, cases:v.cases, result:'PASS',
    production:'HOLD', publication:'NONE' };
}
function project(snapshot, now = Date.now()) {
  if (!exact(snapshot,'schema capturedAt effectStatus historicalRecord') ||
      snapshot.schema !== 'aios-reference-view-v1' || !iso(snapshot.capturedAt) ||
      Date.parse(snapshot.capturedAt)>now || (!snapshot.effectStatus && !snapshot.historicalRecord)) invalid();
  const status = snapshot.effectStatus === null ? null : statusView(snapshot.effectStatus);
  const history = snapshot.historicalRecord === null ? null : historyView(snapshot.historicalRecord);
  if (status && history && (status.mission !== history.mission || status.effect !== history.effect ||
      status.operation !== history.operation || status.receipt !== history.receipt ||
      status.state !== 'TERMINAL' || status.result !== 'PASS')) invalid();
  return { source:'OPERATOR_PINNED_REFERENCE', capturedAt:snapshot.capturedAt, current:'UNAVAILABLE',
    authority:'NONE', taskBinding:'NONE', status, history };
}
function loadSnapshot(file, digest, { now = Date.now() } = {}) {
  if (!file && !digest) return null;
  try {
    if (!path.isAbsolute(file) || !hex(digest)) invalid();
    // Bounded one-open read; no symlink/FIFO/device, no TOCTOU trust in path.
    // Digest from operator configuration, not from the source document.
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    let bytes;
    try {
      const st=fs.fstatSync(fd);
      if (!st.isFile() || st.size<=0 || st.size>MAX_BYTES) invalid();
      const buf=Buffer.alloc(MAX_BYTES+1);
      let pos=0, n;
      do { n=fs.readSync(fd,buf,pos,buf.length-pos,null); pos+=n; } while (n && pos<buf.length);
      if (pos!==st.size || pos>MAX_BYTES) invalid();
      bytes=buf.subarray(0,pos);
    } finally { fs.closeSync(fd); }
    if (crypto.createHash('sha256').update(bytes).digest('hex')!==digest) invalid();
    const decoded=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    return project(JSON.parse(decoded),now);
  } catch {
    // Do not leak paths, input text or parser errors into HTTP/agent context.
    return {source:'OPERATOR_PINNED_REFERENCE', current:'UNAVAILABLE', authority:'NONE',
      taskBinding:'NONE', capturedAt:null, status:null, history:null};
  }
}
module.exports={loadSnapshot,project,MAX_BYTES};

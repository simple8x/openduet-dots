import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync, fstatSync, constants } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

// Data-only conversion of two externally obtained release-note records.
// The supplied operator facts and model attribution are caller assertions.
const H = x => createHash('sha256').update(x).digest('hex');
const SCHEMA = 'workroom.reviewed-public-pair.v1';
const SCOPE = 'staging only; native writer NOT_VERIFIED; production HOLD';
const fields = ['sha','ci_run','ci_success','ci_jobs','browser_pass','browser_fail','node22_pass','node22_skip','node22_fail','scope'];
const exact = (o, ks) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === ks.length && ks.every(k => Object.prototype.hasOwnProperty.call(o,k));
const bounded = n => Number.isSafeInteger(n) && n >= 0 && n <= 1000000;
const prose = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.length <= max && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s);
function sorted(x) {
  if (Array.isArray(x)) return x.map(sorted);
  if (x !== null && typeof x === 'object') return Object.fromEntries(Object.keys(x).sort().map(k => [k, sorted(x[k])]));
  return x;
}
function canonical(x) {
  return Buffer.from(JSON.stringify(sorted(x)).replace(/[\u007f-\uffff]/g, c => '\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))+'\n','utf8');
}
function parse(bytes, max) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > max) throw Error('INVALID_BYTES');
  const x = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  if (!canonical(x).equals(bytes)) throw Error('NONCANONICAL');
  return x;
}
function validFacts(f) {
  return exact(f, fields) && typeof f.sha === 'string' && /^[a-f0-9]{40}$/.test(f.sha) && Number.isSafeInteger(f.ci_run) && f.ci_run > 0 && fields.filter(k => !['sha','ci_run','scope'].includes(k)).every(k => bounded(f[k])) && f.ci_jobs >= 1 && f.ci_jobs <= 30 && f.ci_success <= f.ci_jobs && f.scope === SCOPE;
}
const hold = reason => ({schema:SCHEMA,status:'HOLD_INVALID',authority:'NONE',reason});

export function reviewedPair(writerBytes, verdictBytes, operator) {
  try {
    const w = parse(writerBytes,16384), v = parse(verdictBytes,4096);
    if (!exact(operator,['repo','facts']) || operator.repo !== 'simple8x/openduet-dots' || typeof operator.repo !== 'string' || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(operator.repo) || !validFacts(operator.facts) || !exact(w,['note','evidence']) || !prose(w.note,280) || !validFacts(w.evidence)) throw Error('FACTS_INVALID');
    if (!canonical(w.evidence).equals(canonical(operator.facts))) throw Error('FACTS_MISMATCH');
    const writerSha=H(writerBytes), verdictSha=H(verdictBytes);
    if (!exact(v,['verdict','artifact_sha256','reason']) || v.verdict !== 'ACCEPT' || v.artifact_sha256 !== writerSha || !prose(v.reason,380)) throw Error('REVIEW_INVALID');
    const f=sorted(operator.facts);
    const text=['# Proposed release note (reviewed public facts)','',`Repository: ${operator.repo}`,`Commit: ${f.sha}`,`CI run ${f.ci_run}: ${f.ci_success} of ${f.ci_jobs} jobs passed.`,`Browser: ${f.browser_pass} passed, ${f.browser_fail} failed.`,`Node 22: ${f.node22_pass} passed, ${f.node22_skip} skipped, ${f.node22_fail} failed.`,'Staging only; native writer NOT_VERIFIED; production HOLD.','Writer and reviewer records and operator facts are caller-supplied, not authenticated. No release or deployment approval.',`Writer source SHA256: ${writerSha}`,`Reviewer source SHA256: ${verdictSha}`,''].join('\n');
    return {schema:SCHEMA,status:'REVIEWED_PROPOSAL',authority:'NONE',scope:'PUBLIC_RELEASE_NOTE_DRAFT_ONLY',repo:operator.repo,callerFacts:f,source:{writerSha256:writerSha,verdictSha256:verdictSha,operatorFactsSha256:H(canonical(operator)),noteSha256:H(w.note),reasonSha256:H(v.reason)},review:{decision:'ACCEPT',authentication:'CALLER_ASSERTION_ONLY'},artifact:{format:'text/markdown',text,sha256:H(text)},proofLimit:'No execution, publication, native task completion, or production approval.'};
  } catch (e) {
    return hold(['INVALID_BYTES','NONCANONICAL','FACTS_INVALID','FACTS_MISMATCH','REVIEW_INVALID'].includes(e?.message)?e.message:'INVALID_INPUT');
  }
}

function readBounded(file, limit) {
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st=fstatSync(fd);
    if (!st.isFile() || st.size<1 || st.size>limit) throw Error('INVALID_BYTES');
    const b=Buffer.alloc(limit+1); let n=0;
    while(n<b.length){const k=readSync(fd,b,n,b.length-n,null);if(!k)break;n+=k;}
    if(n!==st.size || n>limit) throw Error('INVALID_BYTES');
    return b.subarray(0,n);
  } finally {closeSync(fd);}
}
const BUNDLE_SCHEMA='workroom.reviewed-public-pair-bundle.v1';
const AUTHORED_BUNDLE_SCHEMA='workroom.reviewed-public-pair-bundle.v2';
export const REVIEWED_BUNDLE_NAME='workroom-reviewed-bundle.json';
const MAX_BUNDLE=32768+1024;
function decodePart(encoded,limit) {
  if(typeof encoded!=='string'||!encoded.length||encoded.length>4*Math.ceil(limit/3))throw Error('INVALID_BYTES');
  const b=Buffer.from(encoded,'base64');
  if(!b.length||b.length>limit||b.toString('base64')!==encoded)throw Error('INVALID_BYTES');
  return b;
}
export function readReviewedBundle(bytes) {
  try {
    const b=parse(bytes,MAX_BUNDLE);
    const keys=['schema','writerBase64','verdictBase64','factsBase64'];
    const authored=b?.schema===AUTHORED_BUNDLE_SCHEMA&&exact(b,[...keys,'bodyMode'])&&b.bodyMode==='EXACT_REVIEWED_NOTE';
    if(!authored&&(!exact(b,keys)||b.schema!==BUNDLE_SCHEMA))throw Error('INVALID_INPUT');
    const writer=decodePart(b.writerBase64,16384);
    const result=reviewedPair(writer,decodePart(b.verdictBase64,4096),parse(decodePart(b.factsBase64,4096),4096));
    // Only explicitly opted-in, already validated exact caller-reviewed note bytes.
    // This is not an authenticated review or evidence that the prose is factual.
    if(!authored||result.status!=='REVIEWED_PROPOSAL')return result;
    const note=parse(writer,16384).note;
    const sha256=H(note);
    if(sha256!==result.source.noteSha256)throw Error('INVALID_INPUT');
    return {...result,authoredDraft:{format:'text/plain',text:note,sha256,authentication:'CALLER_ASSERTION_ONLY'}};
  } catch {return hold('INVALID_INPUT');}
}
// Explicitly supplied local inputs only; preserve original canonical bytes.
export function prepareReviewedBundle(writer,verdict,facts,{authoredText=false}={}) {
  if(typeof authoredText!=='boolean')throw Error('invalid authored-text option');
  const w=readBounded(writer,16384),v=readBounded(verdict,4096),f=readBounded(facts,4096);
  const bytes=canonical({schema:authoredText?AUTHORED_BUNDLE_SCHEMA:BUNDLE_SCHEMA,...(authoredText?{bodyMode:'EXACT_REVIEWED_NOTE'}:{}),writerBase64:w.toString('base64'),verdictBase64:v.toString('base64'),factsBase64:f.toString('base64')});
  const result=readReviewedBundle(bytes);
  if(result.status!=='REVIEWED_PROPOSAL'||result.authority!=='NONE')throw Error('invalid reviewed document inputs');
  return {bytes,result};
}
// Read-only operator staging files, never a task result or authority.
export function readReviewedPairDirectory(dir) {
  // A present bundle is one generation. Never hide a bad bundle behind legacy files.
  try {return readReviewedBundle(readBounded(join(dir,REVIEWED_BUNDLE_NAME),MAX_BUNDLE));}
  catch(e){if(e?.code!=='ENOENT')return hold('INVALID_INPUT');}
  try {
    return reviewedPair(
      readBounded(join(dir,'workroom-reviewed-writer.json'),16384),
      readBounded(join(dir,'workroom-reviewed-verdict.json'),4096),
      parse(readBounded(join(dir,'workroom-reviewed-facts.json'),4096),4096));
  } catch(e) {
    return e?.code==='ENOENT'?{schema:SCHEMA,status:'MISSING',authority:'NONE',reason:'OPERATOR_INPUT_MISSING'}:hold('INVALID_INPUT');
  }
}
function cli(args) {
  let r;
  try {
    if(args.length!==3) throw Error('INVALID_INPUT');
    r=reviewedPair(readBounded(args[0],16384),readBounded(args[1],4096),parse(readBounded(args[2],4096),4096));
  } catch {r=hold('INVALID_INPUT');}
  process.stdout.write(JSON.stringify(r)+'\n');if(r.status==='HOLD_INVALID')process.exitCode=2;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)cli(process.argv.slice(2));

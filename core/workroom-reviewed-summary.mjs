/**
 * Data-only handoff from an R3 fixed-public-text receipt and an explicit
 * caller-attested facts-only review. No model, commands, repo writes, task
 * dispatch, publication, or authority. Only canonical typed facts form
 * Markdown; unverified model prose is identified by hash, never embedded.
 */
import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const MAX_RECEIPT_BYTES = 16384;
const MAX_REVIEW_BYTES = 2048;
const hash = data => createHash('sha256').update(data).digest('hex');
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, required, optional = []) => obj(value) &&
  required.every(k => own(value, k)) &&
  Object.keys(value).every(k => required.includes(k) || optional.includes(k));
const int = n => Number.isSafeInteger(n) && n >= 0 && n <= 1000000;

const RECEIPT_FIELDS = ['taskId', 'authority', 'scope', 'callerFacts', 'finishReason',
  'status', 'text', 'reviewRequired', 'sendAttempted'];
const FACT_FIELDS = ['commit', 'jobsPassed', 'jobsTotal', 'testPassed', 'testSkipped', 'testFailed', 'stagingOnly'];
function factsOf(raw) {
  if (!exact(raw, FACT_FIELDS) || typeof raw.commit !== 'string' || !HEX40.test(raw.commit) ||
      raw.stagingOnly !== true ||
      [raw.jobsPassed, raw.jobsTotal, raw.testPassed, raw.testSkipped, raw.testFailed].some(n => !int(n)) ||
      raw.jobsPassed > raw.jobsTotal || raw.jobsTotal > 10000 ||
      raw.testPassed + raw.testSkipped + raw.testFailed > 1000000) {
    throw new Error('FACTS_INVALID');
  }
  // Exact R3 stable fact serialization order.
  return { commit:raw.commit, jobsPassed:raw.jobsPassed, jobsTotal:raw.jobsTotal,
    testPassed:raw.testPassed, testSkipped:raw.testSkipped, testFailed:raw.testFailed, stagingOnly:true };
}

function checkUsage(usage) {
  if (!exact(usage, [], ['prompt_tokens', 'completion_tokens', 'total_tokens', 'completion_tokens_details']) ||
      Object.keys(usage).length === 0) throw new Error('USAGE_INVALID');
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    if (own(usage, key) && !int(usage[key])) throw new Error('USAGE_INVALID');
  }
  if (own(usage, 'completion_tokens_details')) {
    if (!exact(usage.completion_tokens_details, ['reasoning_tokens']) ||
        !int(usage.completion_tokens_details.reasoning_tokens)) throw new Error('USAGE_INVALID');
  }
}

export function reviewedSummary(receiptBytes, review) {
  try {
    if (!Buffer.isBuffer(receiptBytes) || receiptBytes.length === 0 ||
        receiptBytes.length > MAX_RECEIPT_BYTES) throw new Error('RECEIPT_BYTES_INVALID');
    const sha = hash(receiptBytes);
    if (!exact(review, ['receiptSha256', 'decision', 'reviewerClaim']) ||
        typeof review.receiptSha256 !== 'string' || !HEX64.test(review.receiptSha256) ||
        review.receiptSha256 !== sha || review.decision !== 'ACCEPT_FACTS_ONLY' ||
        typeof review.reviewerClaim !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9 _.()/:-]{0,79}$/.test(review.reviewerClaim)) {
      throw new Error('REVIEW_INVALID_OR_MISMATCHED');
    }
    const decoded = new TextDecoder('utf-8', { fatal:true }).decode(receiptBytes);
    const receipt = JSON.parse(decoded);
    // R3 writer emits exactly JSON.stringify + LF. Reject alternate/ambiguous
    // JSON encoding (including duplicate keys) rather than normalize bytes.
    if (!Buffer.from(JSON.stringify(receipt) + '\n','utf8').equals(receiptBytes) ||
        !exact(receipt, RECEIPT_FIELDS, ['usage']) ||
        receipt.status !== 'TEXT_PROPOSED' || receipt.authority !== 'NONE' ||
        receipt.scope !== 'PUBLIC_TEXT_SUMMARY_V2_CALLER_FACTS' ||
        receipt.finishReason !== 'stop' || receipt.reviewRequired !== true ||
        receipt.sendAttempted !== true || typeof receipt.text !== 'string' ||
        !receipt.text.trim() || receipt.text.length > 2000 ||
        typeof receipt.taskId !== 'string' || !HEX64.test(receipt.taskId)) {
      throw new Error('RECEIPT_NOT_COMPLETE_PROPOSAL');
    }
    const facts = factsOf(receipt.callerFacts);
    if (hash(JSON.stringify(facts)) !== receipt.taskId) throw new Error('TASK_ID_MISMATCH');
    if (own(receipt, 'usage')) checkUsage(receipt.usage);
    const text = [
      '# Proposed release note (facts-only review)',
      '',
      `Commit: ${facts.commit}`,
      `CI jobs: ${facts.jobsPassed} of ${facts.jobsTotal} passed.`,
      `Pytest: ${facts.testPassed} passed, ${facts.testSkipped} skipped, ${facts.testFailed} failed.`,
      'Staging only. Production, deployment and release approval are not claimed.',
      '',
      'This is a proposed note based on caller-provided facts. The facts-only review is caller-attested, not authenticated.',
      `Source receipt SHA256: ${sha}`,
      ''
    ].join('\n');
    return {
      schema:'workroom.reviewed-public-summary.v1',
      status:'REVIEWED_PROPOSAL',
      authority:'NONE',
      scope:'PUBLIC_RELEASE_NOTE_DRAFT_ONLY',
      source:{taskId:receipt.taskId, receiptSha256:sha, proposalTextSha256:hash(receipt.text), finishReason:'stop'},
      callerFacts:facts,
      review:{decision:'ACCEPT_FACTS_ONLY', reviewerClaim:review.reviewerClaim, authentication:'CALLER_ASSERTION_ONLY'},
      artifact:{format:'text/markdown', text, sha256:hash(text)},
      proofLimit:'No execution, publishing, native task completion, or release approval.'
    };
  } catch (error) {
    const reason = /^(RECEIPT_BYTES_INVALID|REVIEW_INVALID_OR_MISMATCHED|RECEIPT_NOT_COMPLETE_PROPOSAL|FACTS_INVALID|TASK_ID_MISMATCH|USAGE_INVALID)$/.test(error?.message)
      ? error.message : 'INVALID_INPUT';
    return {schema:'workroom.reviewed-public-summary.v1', status:'HOLD_INVALID', authority:'NONE', reason};
  }
}

function readBounded(file, limit) {
  const fd = openSync(file,'r');
  try {
    const buffer = Buffer.alloc(limit+1);
    let size=0;
    while (size < buffer.length) {
      const count=readSync(fd,buffer,size,buffer.length-size,null);
      if (!count) break;
      size += count;
    }
    if (size > limit) throw new Error('input too large');
    return buffer.subarray(0,size);
  } finally { closeSync(fd); }
}
function cli(args) {
  let result;
  try {
    if (args.length !== 2) throw new Error('invalid arguments');
    const receipt=readBounded(args[0],MAX_RECEIPT_BYTES);
    const reviewer=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(readBounded(args[1],MAX_REVIEW_BYTES)));
    result=reviewedSummary(receipt,reviewer);
  } catch {
    result={schema:'workroom.reviewed-public-summary.v1',status:'HOLD_INVALID',authority:'NONE',reason:'INVALID_INPUT'};
  }
  process.stdout.write(JSON.stringify(result)+'\n');
  if(result.status==='HOLD_INVALID')process.exitCode=2;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)cli(process.argv.slice(2));

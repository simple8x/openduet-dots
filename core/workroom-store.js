'use strict';
// WR0 (lab/offline staging, production HOLD): native Workroom event store.
//
// One room = one append-only, hash-chained event log. Each event record IS the authoritative room state transition;
// room state is a pure fold over the records (validate/apply below, unchanged across storage adapters).
//
// R6 storage adapter: ONE preprovisioned local SQLite database (built-in node:sqlite, lab runtime Node >= 22.5; on
// older Node the store refuses with platform_hold, there is no filesystem fallback). journal_mode=DELETE,
// synchronous=EXTRA, foreign_keys=ON, short BEGIN IMMEDIATE transactions, one store owner (the server process).
// Every write is ONE transaction: room row + first event, event (seq, prev, hash, exact bytes, producer, proposal
// digest, fence), reaction intent (outbox), outbox completion, ACK receipt, artifact bytes. Nothing is published
// (returned as success, delivered, counted, woken) before COMMIT returned. A failed or uncertain COMMIT latches the
// store (outcome UNKNOWN, fail closed); the next open reads the authoritative durable state. See WORKROOM-WR0.md.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonical } = require('./icm');

const SCHEMA = 'openduet.workroom.event.v1';
const ZERO = '0'.repeat(64);
const ROOM = /^wr-[0-9a-f]{20}$/;
const PRINCIPAL = /^[a-z][a-z0-9-]{0,31}$/;
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const TASK = /^[a-z][a-z0-9-]{0,31}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;
const REPO_ID = /^repo_[A-Za-z0-9]{1,64}$/;
const OD_TASK = /^task_[A-Za-z0-9]{1,64}$/;
const REL_FILE = /^(?!.*\.\.)(?!\/)[A-Za-z0-9_][A-Za-z0-9_./-]{0,159}$/;
const ROLES = ['planner', 'writer', 'reviewer'];
const RESERVED = ['owner', 'controller'];
const AGENT_TYPES = ['sample.ready', 'task.assigned', 'artifact.ready', 'review.verdict', 'public-plan.proposed', 'public-draft.submitted', 'public-draft.reviewed', 'public-draft.held'];
const OWNER_TYPES = ['room.created', 'room.stopped', 'sample.requested', 'public-plan.requested'];
const CONTROLLER_TYPES = ['review.dispatched', 'task.outcome'];
const TYPES = [...OWNER_TYPES, ...AGENT_TYPES, ...CONTROLLER_TYPES];
const OUTCOMES = ['VERIFIED', 'FIX_REQUIRED', 'HOLD'];
const REQUIRED_CHECKS = ['digest', 'apply', 'expect'];
const SEQ = (n) => String(n).padStart(9, '0');
const SCAN_ATTEMPTS = 16;
// Only the already-qualified deterministic B13 fixture may arm the WR1 sample.
// No user-selected path, command, model, or credentials; no effect authority.
const WR1 = Object.freeze({ kind: 'wr1-offline', taskId: 'wr1', base: '6cb36527fda2b25b1af6b6415935b8a17b7569aa', tree: '63b4318928cc8f9bf5980831fc5598750b7e840f', contract: '69410a3b317d0083771772022200aedaebdb72720ea4a67d684a9898ed07e450', candidate: '8b01524bbf72ac9d5bcfaa96f5a04e93da62cd22062cc33a0b27b2d5979e42b5' });


class WorkroomError extends Error {
  constructor(code, message, status = 409) { super(message || code); this.code = code; this.status = status; this.workroom = true; }
}
const fail = (code, message, status) => { throw new WorkroomError(code, message, status); };
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
function exactKeys(o, keys, what) {
  if (!isObj(o)) fail('schema', `${what}: object required`, 400);
  const got = Object.keys(o).sort(); const want = [...keys].sort();
  if (got.length !== want.length || got.some((k, i) => k !== want[i])) fail('schema', `${what}: keys must be exactly ${want.join(',')}`, 400);
}

// ---------- proposal + payload schema (data only: no paths outside the room, no commands, no grants) ----------
const PROPOSAL_KEYS = ['eventId', 'type', 'taskId', 'sessionId', 'causalId', 'fence', 'pin', 'artifact', 'payload'];
function checkPin(pin, { candidate }) {
  exactKeys(pin, ['repo', 'base', 'tree', 'candidate', 'candidateTree'], 'pin');
  if (!REPO_ID.test(String(pin.repo)) || !SHA40.test(String(pin.base)) || !SHA40.test(String(pin.tree))) fail('schema', 'pin: repo/base/tree invalid', 400);
  if (candidate) { if (!SHA40.test(String(pin.candidate)) || !SHA40.test(String(pin.candidateTree))) fail('schema', 'pin: candidate/candidateTree required', 400); }
  else if (pin.candidate !== null || pin.candidateTree !== null) fail('schema', 'pin: candidate must be null for this type', 400);
}
function checkContract(c) {
  exactKeys(c, ['kind', 'title', 'file', 'find', 'replace', 'expect'], 'contract');
  if (c.kind !== 'fixture-patch') fail('schema', 'contract.kind must be fixture-patch', 400);
  if (!str(c.title, 120) || !REL_FILE.test(String(c.file)) || !str(c.find, 400) || typeof c.replace !== 'string' || c.replace.length > 512 || !str(c.expect, 400)) fail('schema', 'contract fields invalid', 400);
}
function checkReport(r) {
  exactKeys(r, ['receipt','attestation','operation','session','candidate','oracleBefore','oracleAfter','fakeWire','externalCalls','operatorAssisted','aios'], 'WR1 report');
  for (const k of ['receipt','attestation','operation','session','candidate']) if (!SHA64.test(String(r[k]))) fail('schema', `WR1 report ${k}`, 400);
  if (r.candidate !== WR1.candidate || r.oracleBefore !== 10 || r.oracleAfter !== 18 || r.fakeWire !== 2 || r.externalCalls !== 0 || r.operatorAssisted !== true || r.aios !== 'OBSERVED') fail('schema', 'WR1 report is not the qualified offline fixture', 400);
}
function checkPayload(type, p) {
  if (!isObj(p)) fail('schema', 'payload object required', 400);
  switch (type) {
    case 'room.created':
      exactKeys(p, ['title', 'odTaskId', 'members'], 'payload');
      if (!str(p.title, 120)) fail('schema', 'title', 400);
      if (p.odTaskId !== null && !OD_TASK.test(String(p.odTaskId))) fail('schema', 'odTaskId', 400);
      if (!Array.isArray(p.members) || p.members.length !== ROLES.length) fail('schema', 'members: exactly one planner, writer, reviewer', 400);
      for (const m of p.members) { exactKeys(m, ['principal', 'role', 'tokenSha256'], 'member'); if (!PRINCIPAL.test(String(m.principal)) || RESERVED.includes(m.principal) || !ROLES.includes(m.role) || !SHA64.test(String(m.tokenSha256))) fail('schema', 'member invalid', 400); }
      if (new Set(p.members.map((m) => m.principal)).size !== ROLES.length || new Set(p.members.map((m) => m.role)).size !== ROLES.length) fail('members_not_distinct', 'planner, writer and reviewer must be three distinct principals', 400);
      return;
    case 'room.stopped': exactKeys(p, ['reason'], 'payload'); if (!str(p.reason, 200)) fail('schema', 'reason', 400); return;
    case 'sample.ready':
      exactKeys(p, ['kind', 'assignee', 'contract'], 'sample.ready');
      if (p.kind !== WR1.kind || !PRINCIPAL.test(String(p.assignee))) fail('schema', 'WR1 sample kind/assignee', 400);
      checkContract(p.contract); if (sha256(canonical(p.contract)) !== WR1.contract) fail('sample_pin', 'unknown sample contract', 403); return;
    case 'sample.requested': exactKeys(p, ['kind'], 'sample.requested'); if (p.kind !== WR1.kind) fail('schema', 'unknown sample', 400); return;
    case 'public-plan.requested':
      exactKeys(p, ['kind','facts'], 'public plan request');
      if (p.kind !== 'public-release-summary') fail('schema','public release summary only',400);
      exactKeys(p.facts,['jobsPassed','jobsTotal','testPassed','testSkipped','testFailed'],'public facts');
      if (Object.values(p.facts).some(n=>!Number.isSafeInteger(n)||n<0||n>1000000) ||
          p.facts.jobsPassed>p.facts.jobsTotal || p.facts.jobsTotal>10000) fail('schema','invalid public counts',400);
      return;
    case 'public-plan.proposed':
      exactKeys(p,['kind','sections','style'],'public plan proposal');
      if (p.kind!=='public-release-summary'||!['concise','structured'].includes(p.style)||
          !Array.isArray(p.sections)||p.sections.length!==3||
          p.sections.some(x=>typeof x!=='string')||
          [...p.sections].sort().join(',')!=='ci-jobs,scope,test-counts') fail('schema','invalid public outline',400);
      return;
    case 'public-draft.submitted':
      exactKeys(p,['kind','text','sha256'],'public draft');
      if(p.kind!=='public-release-summary'||!str(p.text,2000)||!p.text.trim()||
          Buffer.byteLength(p.text,'utf8')>4000||Buffer.from(p.text,'utf8').toString('utf8')!==p.text||
          typeof p.sha256!=='string'||!SHA64.test(p.sha256)||sha256(Buffer.from(p.text,'utf8'))!==p.sha256) fail('schema','invalid public draft bytes',400);
      return;
    case 'public-draft.reviewed':
      exactKeys(p,['kind','sha256','verdict'],'public draft review');
      if(p.kind!=='public-release-summary'||typeof p.sha256!=='string'||!SHA64.test(p.sha256)||!['ACCEPT','REJECT','HOLD'].includes(p.verdict)) fail('schema','invalid public review',400);
      return;
    case 'public-draft.held':
      exactKeys(p,['kind','reason'],'public draft hold');
      if(p.kind!=='public-release-summary'||!['UNKNOWN','RATE_LIMITED','REFUSED'].includes(p.reason)) fail('schema','invalid public hold',400);
      return;
    case 'task.assigned':
      exactKeys(p, ['assignee', 'contract'], 'payload');
      if (!PRINCIPAL.test(String(p.assignee))) fail('schema', 'assignee', 400);
      checkContract(p.contract);
      return;
    case 'artifact.ready': exactKeys(p, Object.hasOwn(p, 'sampleReport') ? ['name', 'mediaType', 'sampleReport'] : ['name', 'mediaType'], 'payload'); if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(String(p.name)) || p.mediaType !== 'text/x-diff') fail('schema', 'artifact payload', 400); if (Object.hasOwn(p,'sampleReport')) checkReport(p.sampleReport); return;
    case 'review.dispatched': exactKeys(p, ['reviewer'], 'payload'); if (!PRINCIPAL.test(String(p.reviewer))) fail('schema', 'reviewer', 400); return;
    case 'review.verdict':
      exactKeys(p, ['verdict', 'evidence'], 'payload');
      if (!['PASS', 'FAIL'].includes(p.verdict)) fail('schema', 'verdict', 400);
      exactKeys(p.evidence, ['artifactDigest', 'artifactLength', 'candidateTree', 'checks'], 'evidence');
      if (!SHA64.test(String(p.evidence.artifactDigest)) || !Number.isSafeInteger(p.evidence.artifactLength) || p.evidence.artifactLength < 0 || !SHA40.test(String(p.evidence.candidateTree))) fail('schema', 'evidence', 400);
      if (!Array.isArray(p.evidence.checks) || p.evidence.checks.length > 16) fail('schema', 'checks', 400);
      for (const c of p.evidence.checks) { exactKeys(c, ['name', 'ok'], 'check'); if (!/^[a-z][a-z0-9-]{0,31}$/.test(String(c.name)) || typeof c.ok !== 'boolean') fail('schema', 'check', 400); }
      return;
    case 'task.outcome':
      exactKeys(p, ['outcome', 'reasons'], 'payload');
      if (!OUTCOMES.includes(p.outcome) || !Array.isArray(p.reasons) || p.reasons.length > 16 || p.reasons.some((r) => !/^[a-z][a-z0-9_]{0,47}$/.test(String(r)))) fail('schema', 'outcome', 400);
      return;
    default: fail('unknown_type', `event type not allowed: ${String(type).slice(0, 40)}`, 400);
  }
}
// Strict shape of a proposal. The producer/role never come from the client: the server binds them from the session.
function checkProposal(pr) {
  exactKeys(pr, PROPOSAL_KEYS, 'proposal');
  if (!EVENT_ID.test(String(pr.eventId))) fail('schema', 'eventId', 400);
  if (!TYPES.includes(pr.type)) fail('unknown_type', 'event type not allowed', 400);
  if (pr.taskId !== null && !TASK.test(String(pr.taskId))) fail('schema', 'taskId', 400);
  if (pr.sessionId !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(pr.sessionId))) fail('schema', 'sessionId', 400);
  if (pr.causalId !== null && !EVENT_ID.test(String(pr.causalId))) fail('schema', 'causalId', 400);
  if (!Number.isSafeInteger(pr.fence) || pr.fence < 0) fail('schema', 'fence', 400);
  checkPin(pr.pin, { candidate: ['artifact.ready', 'review.dispatched', 'review.verdict', 'task.outcome'].includes(pr.type) });
  if (pr.type === 'artifact.ready') { exactKeys(pr.artifact, ['digest', 'length'], 'artifact'); if (!SHA64.test(String(pr.artifact.digest)) || !Number.isSafeInteger(pr.artifact.length) || pr.artifact.length < 0) fail('schema', 'artifact', 400); }
  else if (pr.artifact !== null) fail('schema', 'artifact must be null for this type', 400);
  checkPayload(pr.type, pr.payload);
}

// ---------- fold: pure transition function, used both to validate new proposals and to re-verify the log ----------
const blank = () => ({ room: null, created: null, pin: null, members: {}, odTaskId: null, title: null, fence: 0, stopped: false, sample: null, publicPlan: null, tasks: {}, eventIds: {}, head: { seq: 0, hash: ZERO }, counts: {} });
const samePin = (a, b) => a.repo === b.repo && a.base === b.base && a.tree === b.tree;
const sameFullPin = (a, b) => samePin(a, b) && a.candidate === b.candidate && a.candidateTree === b.candidateTree;

// Validate `rec` (already carrying producer/role) against `st`. Throws WorkroomError; returns nothing.
function validate(st, rec) {
  const p = rec.payload;
  if (rec.type === 'room.created') {
    if (st.head.seq !== 0) fail('room_exists', 'room already created');
    if (rec.producer !== 'owner' || rec.role !== 'owner') fail('forbidden_role', 'only the owner creates a room', 403);
    if (rec.taskId !== null || rec.causalId !== null || rec.fence !== 0) fail('schema', 'room.created: taskId/causalId null, fence 0', 400);
    return;
  }
  if (st.head.seq === 0) fail('no_room', 'room not created', 404);
  if (rec.fence !== st.fence) fail('stale_fence', `fence ${rec.fence} != room fence ${st.fence}`);
  if (!samePin(rec.pin, st.pin)) fail('pin_mismatch', 'event pin differs from the room pin');
  if (st.stopped) fail('room_stopped', 'room is stopped: no new authority');
  const role = (who) => st.members[who]?.role;
  const t = rec.taskId ? st.tasks[rec.taskId] : null;
  switch (rec.type) {
    case 'room.stopped':
      if (rec.producer !== 'owner') fail('forbidden_role', 'only the owner stops a room', 403);
      if (rec.taskId !== null || rec.causalId !== null) fail('schema', 'room.stopped: taskId/causalId null', 400);
      return;
    case 'sample.ready':
      if (rec.role !== 'planner' || role(rec.producer) !== 'planner') fail('forbidden_role', 'only the planner arms a sample', 403);
      if (rec.taskId !== null || rec.causalId !== null || rec.pin.base !== WR1.base || rec.pin.tree !== WR1.tree || role(p.assignee) !== 'writer') fail('sample_pin', 'sample must be the pinned WR1 fixture and room writer', 403);
      if (st.sample || Object.keys(st.tasks).length) fail('sample_busy', 'one sample per empty room');
      return;
    case 'sample.requested':
      if (rec.producer !== 'owner' || rec.role !== 'owner') fail('forbidden_role', 'only the owner starts the sample', 403);
      if (rec.taskId !== null || !st.sample || rec.causalId !== st.sample.readyId || st.sample.requestId) fail('sample_state', 'sample not ready or already requested');
      return;
    case 'public-plan.requested':
      if (rec.producer!=='owner'||rec.role!=='owner') fail('forbidden_role','only owner requests a public plan',403);
      if (rec.taskId!==null||rec.causalId!==null||rec.sessionId!==null||st.publicPlan) fail('plan_state','one explicit public plan request per room');
      return;
    case 'public-plan.proposed':
      if (rec.role!=='planner'||role(rec.producer)!=='planner') fail('forbidden_role','only room planner proposes a public plan',403);
      if (rec.taskId!==null||rec.sessionId!==null||!st.publicPlan||st.publicPlan.status!=='REQUESTED'||rec.causalId!==st.publicPlan.requestId) fail('plan_state','proposal requires current explicit owner request');
      return;
    case 'public-draft.submitted':
    case 'public-draft.held':
      if(rec.role!=='writer'||role(rec.producer)!=='writer') fail('forbidden_role','only room writer reports public draft',403);
      if(rec.taskId!==null||rec.sessionId!==null||!st.publicPlan||st.publicPlan.status!=='PROPOSED'||rec.causalId!==st.publicPlan.proposalId) fail('plan_state','draft requires current public plan');
      return;
    case 'public-draft.reviewed':
      if(rec.role!=='reviewer'||role(rec.producer)!=='reviewer') fail('forbidden_role','only room reviewer reviews public draft',403);
      if(rec.taskId!==null||rec.sessionId!==null||!st.publicPlan||st.publicPlan.status!=='DRAFTED'||rec.causalId!==st.publicPlan.draftId||rec.producer===st.publicPlan.writer||p.sha256!==st.publicPlan.draft.sha256) fail('plan_state','review requires exact current draft bytes');
      return;
    case 'task.assigned':
      if (rec.role !== 'planner' || role(rec.producer) !== 'planner') fail('forbidden_role', 'only the room planner assigns', 403);
      if (!rec.taskId) fail('schema', 'taskId required', 400);
      if (st.publicPlan && [st.publicPlan.requestId,st.publicPlan.proposalId,st.publicPlan.draftId,st.publicPlan.reviewId,st.publicPlan.holdId].filter(Boolean).includes(rec.causalId)) fail('plan_data_only','public plan cannot authorize a task');
      if (role(p.assignee) !== 'writer') fail('assignee_not_writer', 'assignee must be the room writer');
      if (st.sample) {
        if (!st.sample.requestId || st.sample.assignedId || rec.taskId !== WR1.taskId || rec.causalId !== st.sample.requestId || rec.producer !== st.sample.planner || p.assignee !== st.sample.assignee || sha256(canonical(p.contract)) !== WR1.contract) fail('sample_state', 'sample assignment requires the exact owner request and pinned contract');
      }
      if (t && t.status !== 'FIX_REQUIRED') fail('task_busy', `task is ${t.status}`);
      if (rec.causalId !== null && !st.eventIds[rec.causalId]) fail('unknown_cause', 'causalId is not an event of this room');
      return;
    case 'artifact.ready':
      if (rec.role !== 'writer' || role(rec.producer) !== 'writer') fail('forbidden_role', 'only the room writer publishes an artifact', 403);
      if (!t) fail('no_task', 'task not assigned', 404);
      if (t.writer !== rec.producer) fail('not_assignee', 'producer is not the task assignee', 403);
      if (t.status !== 'assigned') fail('task_state', `task is ${t.status}`);
      if (rec.causalId !== t.assignEventId) fail('stale_lease', 'causalId must be the current assignment (lease)');
      if (Boolean(st.sample) !== Object.hasOwn(p, 'sampleReport')) fail('sample_report', 'exact sample report required only for the armed sample');
      return;
    case 'review.dispatched':
      if (rec.producer !== 'controller') fail('forbidden_role', 'only the controller dispatches review', 403);
      if (!t || t.status !== 'artifact_ready') fail('task_state', 'no artifact to review');
      if (rec.causalId !== t.artifactEventId) fail('stale_lease', 'dispatch must follow the current artifact');
      if (role(p.reviewer) !== 'reviewer' || p.reviewer === t.writer) fail('self_review', 'reviewer must be the room reviewer and not the writer');
      if (!sameFullPin(rec.pin, t.artifactPin)) fail('pin_mismatch', 'dispatch pin differs from artifact pin');
      return;
    case 'review.verdict':
      if (rec.role !== 'reviewer' || role(rec.producer) !== 'reviewer') fail('forbidden_role', 'only the room reviewer submits a verdict', 403);
      if (!t || t.status !== 'review_dispatched') fail('task_state', 'no review dispatched');
      if (rec.producer === t.writer || rec.producer !== t.reviewer) fail('self_review', 'verdict must come from the dispatched reviewer, never the writer', 403);
      if (rec.causalId !== t.dispatchEventId) fail('stale_lease', 'verdict must answer the current dispatch');
      return;
    case 'task.outcome':
      if (rec.producer !== 'controller') fail('forbidden_role', 'only the controller records an outcome', 403);
      if (!t || t.status !== 'reviewed') fail('task_state', 'no verdict to record');
      if (rec.causalId !== t.verdictEventId) fail('stale_lease', 'outcome must answer the current verdict');
      return;
    default: fail('unknown_type', 'event type not allowed', 400);
  }
}
function apply(st, rec, hash) {
  const p = rec.payload;
  st.counts[rec.type] = (st.counts[rec.type] || 0) + 1;
  if (rec.type === 'room.created') {
    Object.assign(st, { room: rec.room, created: rec.at, pin: { repo: rec.pin.repo, base: rec.pin.base, tree: rec.pin.tree }, title: p.title, odTaskId: p.odTaskId });
    for (const m of p.members) st.members[m.principal] = { role: m.role, tokenSha256: m.tokenSha256 };
  } else if (rec.type === 'room.stopped') { st.stopped = true; st.fence += 1; }
  else if (rec.type === 'sample.ready') { st.sample = { readyId: rec.eventId, planner: rec.producer, assignee: p.assignee, requestId: null, assignedId: null }; }
  else if (rec.type === 'sample.requested') { st.sample.requestId = rec.eventId; }
  else if (rec.type === 'public-plan.requested') {
    st.publicPlan={authority:'NONE',status:'REQUESTED',requestId:rec.eventId,facts:p.facts};
  } else if (rec.type === 'public-plan.proposed') {
    Object.assign(st.publicPlan,{status:'PROPOSED',proposalId:rec.eventId,planner:rec.producer,plan:p});
  }
  else if (rec.type === 'public-draft.submitted') {
    Object.assign(st.publicPlan,{status:'DRAFTED',draftId:rec.eventId,writer:rec.producer,draft:p});
  } else if (rec.type === 'public-draft.reviewed') {
    Object.assign(st.publicPlan,{status:p.verdict==='ACCEPT'?'REVIEW_CLAIMED':p.verdict==='REJECT'?'REJECTED':'HOLD_REVIEW',reviewId:rec.eventId,reviewer:rec.producer,review:p});
  } else if (rec.type === 'public-draft.held') {
    Object.assign(st.publicPlan,{status:'HOLD_'+p.reason,holdId:rec.eventId,writer:rec.producer,holdReason:p.reason});
  }
  else if (rec.type === 'task.assigned') {
    if (st.sample) st.sample.assignedId = rec.eventId;
    const prev = st.tasks[rec.taskId];
    st.tasks[rec.taskId] = { taskId: rec.taskId, generation: (prev?.generation || 0) + 1, status: 'assigned', writer: p.assignee, contract: p.contract, assignEventId: rec.eventId, artifact: null, artifactPin: null, artifactEventId: null, dispatchEventId: null, reviewer: null, verdictEventId: null, verdict: null, outcome: null, history: [...(prev?.history || []), rec.seq] };
  } else {
    const t = st.tasks[rec.taskId];
    t.history.push(rec.seq);
    if (rec.type === 'artifact.ready') Object.assign(t, { status: 'artifact_ready', artifact: rec.artifact, artifactPin: rec.pin, artifactEventId: rec.eventId, ...(p.sampleReport ? { sampleReport: p.sampleReport } : {}) });
    if (rec.type === 'review.dispatched') Object.assign(t, { status: 'review_dispatched', reviewer: p.reviewer, dispatchEventId: rec.eventId });
    if (rec.type === 'review.verdict') Object.assign(t, { status: 'reviewed', verdict: { verdict: p.verdict, evidence: p.evidence, by: rec.producer, pin: rec.pin }, verdictEventId: rec.eventId });
    if (rec.type === 'task.outcome') Object.assign(t, { status: p.outcome, outcome: { outcome: p.outcome, reasons: p.reasons } });
  }
  st.eventIds[rec.eventId] = { seq: rec.seq, proposalDigest: rec.proposalDigest };
  st.head = { seq: rec.seq, hash };
}

// ---------- canonical record parse (shared by every adapter) ----------
const RECORD_KEYS = ['schema', 'seq', 'prev', 'room', 'eventId', 'type', 'taskId', 'sessionId', 'producer', 'role', 'fence', 'causalId', 'pin', 'artifact', 'payload', 'proposalDigest', 'at'];
function parseRecord(bytes, seq, room) {
  const text = Buffer.from(bytes).toString('utf8');
  let v; try { v = JSON.parse(text); } catch { fail('corrupt', `event ${seq}: not JSON`, 500); }
  if (`${canonical(v)}\n` !== text) fail('corrupt', `event ${seq}: not canonical`, 500);
  try { exactKeys(v, RECORD_KEYS, 'record'); } catch { fail('corrupt', `event ${seq}: record keys`, 500); }
  if (v.schema !== SCHEMA || v.seq !== seq || v.room !== room) fail('corrupt', `event ${seq}: schema/seq/room mismatch`, 500);
  return v;
}
const proposalOf = (rec) => Object.fromEntries(PROPOSAL_KEYS.map((k) => [k, rec[k]]));
// Reaction intents written in the SAME transaction as the event that causes them (transactional outbox). A reaction
// commit names its cause in causalId and completes the intent in its own transaction; intents are never deleted.
const OUTBOX = { 'artifact.ready': 'review.dispatched', 'review.verdict': 'task.outcome' };
// One-shot operation starts (R6.2, fixture-only, ZERO authority; Temporal-style activity start, at most once): before an
// agent starts the effect caused by an event, the server must COMMIT a fresh start row for (room, cause). Only that
// fresh insert (201 'started') admits execution. It is checked atomically with STOP, the requested fence and the
// principal's current lease. Any existing start, whoever asks and with whatever nonce, is read-only (start_exists):
// it never admits execution again, so a lost response, a cloned or rolled-back local state, or a second consumer ends
// in UNKNOWN/HOLD, never a second run. Starts are never deleted. Publication of the effect's event must match it.
const CLAIM_KIND = { 'task.assigned': 'artifact', 'review.dispatched': 'verdict' };
const EFFECT_KIND = { 'artifact.ready': 'artifact', 'review.verdict': 'verdict' };
const NONCE = /^[a-f0-9]{32}$/;
// Live store instances of THIS process (by owner token). A same-process second instance is refused while the first is
// open, exactly like another process: the owner is an instance, not a pid.
const LIVE = new Set();

function procStart(pid) {
  try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return st.slice(st.lastIndexOf(')') + 2).split(' ')[19] || null; } catch { return null; }
}
const SELF = { pid: process.pid, start: procStart(process.pid) };

// ---------- runtime gate (no import on unsupported runtimes) ----------
const SCHEMA_ID = 'openduet.workroom.sqlite.v4'; // v4: one-shot starts and durable global STOP generation
const NETWORK_FS = /^(nfs|nfs4|cifs|smb|smb2|smb3|smbfs|9p|fuse\.sshfs|fuse\.s3fs|afs|ceph|glusterfs|lustre|davfs)$/;
function loadSqlite() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 5)) fail('platform_hold', `WR0 Workroom needs the built-in node:sqlite (Node >= 22.5; lab runtime pinned 22.24.0). This is Node ${process.versions.node}: HOLD, no filesystem fallback`, 500);
  if (process.platform !== 'linux' || !SELF.start) fail('platform_hold', 'WR0 Workroom store is qualified on Linux only: HOLD elsewhere', 500);
  const warn = process.emitWarning; process.emitWarning = (w, ...a) => { if (String(w && w.message || w).includes('SQLite is an experimental feature')) return; return warn.call(process, w, ...a); };
  try { return require('node:sqlite'); } catch (err) { fail('platform_hold', `node:sqlite unavailable (${err.code || err.message}): HOLD`, 500); } finally { process.emitWarning = warn; }
}
function fsTypeOf(p) {
  let best = null;
  try {
    for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
      const parts = line.split(' '); const sep = parts.indexOf('-'); if (sep < 0) continue;
      const mnt = parts[4].replace(/\\040/g, ' ');
      if ((p === mnt || p.startsWith(mnt.endsWith('/') ? mnt : `${mnt}/`)) && (!best || mnt.length > best.mnt.length)) best = { mnt, type: parts[sep + 1], opts: parts[5], super: parts[sep + 3] };
    }
  } catch { /* unknown */ }
  return best;
}
const SCHEMA_SQL = `
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;
CREATE TABLE owner(id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL, epoch INTEGER NOT NULL, pid INTEGER NOT NULL, start TEXT NOT NULL, since TEXT NOT NULL) STRICT;
CREATE TABLE rooms(room TEXT PRIMARY KEY, created_event TEXT NOT NULL) STRICT;
CREATE TABLE events(room TEXT NOT NULL REFERENCES rooms(room), seq INTEGER NOT NULL CHECK (seq >= 1), event_id TEXT NOT NULL,
  type TEXT NOT NULL, prev TEXT NOT NULL, hash TEXT NOT NULL, producer TEXT NOT NULL, proposal_digest TEXT NOT NULL, fence INTEGER NOT NULL,
  bytes BLOB NOT NULL, PRIMARY KEY (room, seq), UNIQUE (room, event_id)) STRICT;
CREATE TABLE outbox(room TEXT NOT NULL, cause_seq INTEGER NOT NULL, cause_event TEXT NOT NULL, kind TEXT NOT NULL, done_seq INTEGER,
  PRIMARY KEY (room, cause_event, kind), FOREIGN KEY (room, cause_seq) REFERENCES events(room, seq), FOREIGN KEY (room, done_seq) REFERENCES events(room, seq)) STRICT;
CREATE TABLE receipts(room TEXT NOT NULL, principal TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL,
  PRIMARY KEY (room, principal, seq), FOREIGN KEY (room, seq) REFERENCES events(room, seq)) STRICT;
CREATE TABLE artifacts(room TEXT NOT NULL REFERENCES rooms(room), digest TEXT NOT NULL, length INTEGER NOT NULL, bytes BLOB NOT NULL,
  PRIMARY KEY (room, digest)) STRICT;
CREATE TABLE starts(room TEXT NOT NULL, cause_event TEXT NOT NULL, kind TEXT NOT NULL, principal TEXT NOT NULL, nonce TEXT NOT NULL,
  fence INTEGER NOT NULL, head INTEGER NOT NULL, PRIMARY KEY (room, cause_event), FOREIGN KEY (room, cause_event) REFERENCES events(room, event_id)) STRICT;
`;
const TABLES = ['artifacts', 'events', 'meta', 'outbox', 'owner', 'receipts', 'rooms', 'starts'];
// Explicit, separate provisioning step (scripts/workroom-provision.js). Creates <dir>/workroom.db once; never migrates,
// never deletes. Refuses an existing file or a pre-R6 filesystem layout.
function provision(dir) {
  const { DatabaseSync } = loadSqlite();
  const file = path.join(dir, 'workroom.db');
  if (fs.existsSync(path.join(dir, 'rooms'))) fail('incompatible_state', `${dir} holds a pre-R6 filesystem workroom layout: not migrated, not deleted; provision a new directory`, 500);
  if (fs.existsSync(file)) fail('already_provisioned', `${file} exists: not overwritten`, 409);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.dirname(dir), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA foreign_keys=ON;');
    db.exec('BEGIN IMMEDIATE');
    db.exec(SCHEMA_SQL);
    db.prepare('INSERT INTO meta(k, v) VALUES (?, ?)').run('schema', SCHEMA_ID);
    db.prepare('INSERT INTO meta(k, v) VALUES (?, ?)').run('global_stop_gen', '0');
    db.prepare('INSERT INTO meta(k, v) VALUES (?, ?)').run('provisioned_by', `node ${process.versions.node} sqlite ${db.prepare('SELECT sqlite_version() AS v').get().v}`);
    db.exec('COMMIT');
  } finally { db.close(); }
  const dfd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  return file;
}

class Room {
  constructor(store, id) {
    this.store = store; this.id = id;
    this.records = []; this.state = blank(); this.latched = null;
  }
  _guard() { this.store._guard(); if (this.latched) fail('room_corrupt', `room ${this.id} is ${this.latched}: fail closed until reopened and re-verified`, 503); }
  // One consistent read snapshot (read transaction) for everything new since the last refresh; every record is
  // re-verified (canonical bytes, chain, sha256, proposal digest, transition) before it enters the fold.
  refresh({ full = false } = {}) {
    this.store._guard(); if (this.latched) this._guard();
    try {
      if (full) { this.records = []; this.state = blank(); }
      const rows = this.store._read(() => {
        const last = this.records[this.records.length - 1];
        if (last) { const r = this.store._q('SELECT hash FROM events WHERE room = ? AND seq = ?').get(this.id, last.seq); if (!r || r.hash !== last.hash) fail('corrupt', `event ${last.seq} changed after commit`, 500); }
        const head = this.store._q('SELECT coalesce(max(seq), 0) AS head FROM events WHERE room = ?').get(this.id).head; // snapshot established
        this.store.hook('in_read', { room: this.id });
        return this.store._q('SELECT seq, event_id, type, prev, hash, producer, proposal_digest, fence, bytes FROM events WHERE room = ? AND seq > ? AND seq <= ? ORDER BY seq').all(this.id, this.records.length, head);
      });
      for (const row of rows) this._applyRow(row);
      return this.state;
    } catch (err) { if (err.code === 'corrupt') this.latched = 'corrupt'; throw err; }
  }
  _applyRow(row) {
    const seq = this.records.length + 1;
    if (row.seq !== seq) fail('corrupt', `gap in the log at ${seq}`, 500);
    const bytes = Buffer.from(row.bytes);
    const hash = sha256(bytes);
    if (hash !== row.hash) fail('corrupt', `event ${seq} bytes do not match their hash`, 500);
    const rec = parseRecord(bytes, seq, this.id);
    if (rec.prev !== this.state.head.hash || rec.prev !== row.prev) fail('corrupt', `event ${seq}: prev hash breaks the chain`, 500);
    if (rec.eventId !== row.event_id || rec.type !== row.type || rec.producer !== row.producer || rec.proposalDigest !== row.proposal_digest || rec.fence !== row.fence) fail('corrupt', `event ${seq}: columns disagree with the record`, 500);
    try { checkProposal(proposalOf(rec)); validate(this.state, rec); } catch (err) { fail('corrupt', `event ${seq}: invalid transition (${err.code})`, 500); }
    if (rec.proposalDigest !== sha256(canonical(proposalOf(rec)))) fail('corrupt', `event ${seq}: proposal digest`, 500);
    if (this.state.eventIds[rec.eventId]) fail('corrupt', `event ${seq}: duplicate event id`, 500);
    apply(this.state, rec, hash);
    this.records.push({ seq, hash, rec, bytes });
    return rec;
  }
  record(seq) { return this.records[seq - 1] || null; }
  // API kept from the filesystem adapter: SQLite rolls an uncommitted transaction back, so there is never a pending
  // slot, a held seq or an unsealed decision to resolve.
  pending() { return null; }
  resolvePending() { this._guard(); this.refresh(); return null; }
  quarantine() { return []; }
  roomHold() { return null; }
  pendingOutbox() {
    this._guard();
    return this.store._read(() => this.store._q('SELECT cause_seq AS seq, cause_event AS eventId, kind FROM outbox WHERE room = ? AND done_seq IS NULL ORDER BY cause_seq').all(this.id)).map((r) => ({ ...r }));
  }

  // Commit a proposal for an already-authenticated actor {principal, role}. Returns {status:'committed'|'duplicate', rec}.
  // Identical retry (same id, same bytes, same producer) returns the ORIGINAL committed record, read inside the write
  // transaction from the durable log. Changed bytes or producer -> event_id_conflict.
  propose(proposal, actor, { verifyArtifact } = {}) {
    this._guard();
    checkProposal(proposal);
    const digest = sha256(canonical(proposal));
    return this.store._write(proposal.type, () => {
      this.refresh(); // inside BEGIN IMMEDIATE: the snapshot is the latest committed state, no writer can interleave
      const known = this.store._q('SELECT seq, producer, proposal_digest FROM events WHERE room = ? AND event_id = ?').get(this.id, proposal.eventId);
      if (known) {
        if (known.proposal_digest !== digest) fail('event_id_conflict', 'same event id, different bytes');
        if (known.producer !== actor.principal) fail('event_id_conflict', 'same event id, different producer');
        const r = this.record(known.seq); return { status: 'duplicate', rec: r.rec, bytes: r.bytes, readOnly: true };
      }
      const seq = this.state.head.seq + 1;
      const rec = { schema: SCHEMA, seq, prev: this.state.head.hash, room: this.id, ...proposal, producer: actor.principal, role: actor.role, proposalDigest: digest, at: new Date().toISOString() };
      validate(this.state, rec);
      if (EFFECT_KIND[rec.type]) {
        const sr = this.store._q('SELECT kind, principal FROM starts WHERE room = ? AND cause_event = ?').get(this.id, rec.causalId);
        if (!sr || sr.kind !== EFFECT_KIND[rec.type] || sr.principal !== rec.producer) fail('no_start', 'no committed start of this operation by this producer: publication refused', 409);
      }
      if (rec.type === 'artifact.ready') {
        if (verifyArtifact) verifyArtifact(rec.artifact);
        const a = this.store._q('SELECT length, bytes FROM artifacts WHERE room = ? AND digest = ?').get(this.id, rec.artifact.digest);
        if (!a) fail('artifact_missing', 'artifact bytes are not committed in this room', 409);
        if (a.length !== rec.artifact.length || sha256(Buffer.from(a.bytes)) !== rec.artifact.digest) fail('artifact_corrupt', 'committed artifact differs from the reference', 409);
      }
      const bytes = Buffer.from(`${canonical(rec)}\n`);
      if (bytes.length > this.store.limits.maxEventBytes) fail('event_too_large', `event ${bytes.length} bytes > cap ${this.store.limits.maxEventBytes}`, 413);
      const hash = sha256(bytes);
      if (rec.type === 'room.created') this.store._q('INSERT INTO rooms(room, created_event) VALUES (?, ?)').run(this.id, rec.eventId);
      this.store._q('INSERT INTO events(room, seq, event_id, type, prev, hash, producer, proposal_digest, fence, bytes) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(this.id, seq, rec.eventId, rec.type, rec.prev, hash, rec.producer, rec.proposalDigest, rec.fence, bytes);
      if (OUTBOX[rec.type]) this.store._q('INSERT INTO outbox(room, cause_seq, cause_event, kind, done_seq) VALUES (?,?,?,?,NULL)').run(this.id, seq, rec.eventId, OUTBOX[rec.type]);
      if (rec.producer === 'controller' && rec.causalId) {
        const u = this.store._q('UPDATE outbox SET done_seq = ? WHERE room = ? AND cause_event = ? AND kind = ? AND done_seq IS NULL').run(seq, this.id, rec.causalId, rec.type);
        if (u.changes !== 1) fail('reaction_without_intent', 'controller reaction has no open intent for its cause', 409);
      }
      this.store.hook('in_tx', rec);
      return { status: 'committed', rec, bytes, hash, apply: () => { apply(this.state, rec, hash); this.records.push({ seq, hash, rec, bytes }); } };
    });
  }

  // ---------- artifacts: content-addressed immutable bytes, committed in the DB ----------
  putArtifact(digest, bytes) {
    this._guard();
    if (!SHA64.test(String(digest))) fail('schema', 'digest', 400);
    if (bytes.length > this.store.limits.maxArtifactBytes) fail('artifact_too_large', 'artifact over cap', 413);
    if (sha256(bytes) !== digest) fail('digest_mismatch', 'bytes do not match digest', 400);
    return this.store._write('artifact', () => {
      if (!this.store._q('SELECT 1 FROM rooms WHERE room = ?').get(this.id)) fail('no_room', 'room not created', 404);
      this.refresh(); // inside BEGIN IMMEDIATE: a STOP committed before this upload refuses it atomically
      if (this.state.stopped) fail('room_stopped', 'room is stopped: no new artifact', 409);
      const a = this.store._q('SELECT length, bytes FROM artifacts WHERE room = ? AND digest = ?').get(this.id, digest);
      if (a) { if (sha256(Buffer.from(a.bytes)) !== digest) fail('artifact_corrupt', 'stored artifact differs from its digest', 409); return { status: 'same', readOnly: true }; }
      this.store._q('INSERT INTO artifacts(room, digest, length, bytes) VALUES (?,?,?,?)').run(this.id, digest, bytes.length, bytes);
      this.store.hook('in_tx', { type: 'artifact' });
      return { status: 'created' };
    }).status;
  }
  readArtifact(digest, length) {
    if (!SHA64.test(String(digest))) fail('schema', 'digest', 400);
    const a = this.store._read(() => this.store._q('SELECT length, bytes FROM artifacts WHERE room = ? AND digest = ?').get(this.id, digest));
    if (!a) fail('artifact_missing', 'artifact not available', 404);
    const b = Buffer.from(a.bytes);
    if ((length !== undefined && (a.length !== length || b.length !== length)) || sha256(b) !== digest) fail('artifact_corrupt', 'artifact bytes altered', 409);
    return b;
  }
  syncArtifact(digest, length) { this.readArtifact(digest, length); }
  committedArtifact(digest) { const r = this.records.find((x) => x.rec.type === 'artifact.ready' && x.rec.artifact.digest === digest); return r ? r.rec.artifact : null; }

  // ---------- one-shot operation starts (see CLAIM_KIND) ----------
  start(actor, { cause, nonce, fence } = {}) {
    this._guard();
    if (!PRINCIPAL.test(String(actor?.principal)) || !EVENT_ID.test(String(cause)) || !NONCE.test(String(nonce)) || !Number.isSafeInteger(fence)) fail('schema', 'start: {cause, nonce (32 hex), fence}', 400);
    return this.store._write('start', () => {
      this.refresh();
      const st = this.state;
      if (st.stopped) fail('room_stopped', 'room is stopped: no new operation', 409);
      if (fence !== st.fence) fail('stale_fence', `fence ${fence} != room fence ${st.fence}`, 409);
      const ref = st.eventIds[cause]; const rec = ref ? this.record(ref.seq).rec : null;
      const kind = rec && CLAIM_KIND[rec.type];
      if (!kind) fail('unknown_cause', 'cause is not an assignment or a review dispatch of this room', 404);
      const t = st.tasks[rec.taskId];
      const lease = kind === 'artifact' ? t && t.status === 'assigned' && t.assignEventId === cause && t.writer === actor.principal && actor.role === 'writer'
        : t && t.status === 'review_dispatched' && t.dispatchEventId === cause && t.reviewer === actor.principal && actor.role === 'reviewer';
      if (!lease) fail('task_state', 'cause is not the current lease of this principal', 409);
      if (this.store._q('SELECT 1 FROM starts WHERE room = ? AND cause_event = ?').get(this.id, cause)) fail('start_exists', 'this operation was already started once: read-only, never admitted again (UNKNOWN, HOLD)', 409);
      this.store._q('INSERT INTO starts(room, cause_event, kind, principal, nonce, fence, head) VALUES (?,?,?,?,?,?,?)').run(this.id, cause, kind, actor.principal, nonce, st.fence, st.head.seq);
      this.store.hook('in_tx', { type: 'start', cause });
      return { status: 'started', start: { cause, kind, fence: st.fence, head: st.head.seq } };
    }, (out) => ({ status: out.status, start: out.start }));
  }
  // Public-document one-shot reservation only. Uses the existing durable unique (room,cause)
  // slot; this is never a provider authorization, execution permission, or evidence of a call.
  // Manual data-only event proposals remain compatible; only a supervised client that obtains
  // a fresh reservation for its own current stage may proceed to its separately authorized text step.
  reservePublicStep(actor, { cause, nonce, fence } = {}) {
    this._guard();
    if (!PRINCIPAL.test(String(actor?.principal)) || !EVENT_ID.test(String(cause)) ||
        !NONCE.test(String(nonce)) || !Number.isSafeInteger(fence)) fail('schema','public reservation: {cause, nonce, fence}',400);
    return this.store._write('public-reservation', () => {
      this.refresh();
      const st = this.state;
      if (st.stopped) fail('room_stopped','room is stopped: no new reservation',409);
      if (fence !== st.fence) fail('stale_fence','public reservation fence differs',409);
      const p = st.publicPlan;
      const ref = st.eventIds[cause], rec = ref ? this.record(ref.seq).rec : null;
      const step = rec?.type === 'public-plan.requested' ? {kind:'public-plan',role:'planner',state:'REQUESTED',id:'requestId'} :
        rec?.type === 'public-plan.proposed' ? {kind:'public-draft',role:'writer',state:'PROPOSED',id:'proposalId'} :
        rec?.type === 'public-draft.submitted' ? {kind:'public-review',role:'reviewer',state:'DRAFTED',id:'draftId'} : null;
      if (!step) fail('unknown_cause','cause is not a public-document stage',404);
      if (actor.role !== step.role || st.members[actor.principal]?.role !== step.role)
        fail('forbidden_role','only the current stage role may reserve',403);
      if (this.store._q('SELECT 1 FROM starts WHERE room = ? AND cause_event = ?').get(this.id,cause))
        fail('start_exists','public step already reserved; do not retry (UNKNOWN/HOLD)',409);
      if (!p || p.status !== step.state || p[step.id] !== cause)
        fail('plan_state','public step is not current',409);
      this.store._q('INSERT INTO starts(room, cause_event, kind, principal, nonce, fence, head) VALUES (?,?,?,?,?,?,?)')
        .run(this.id,cause,step.kind,actor.principal,nonce,st.fence,st.head.seq);
      this.store.hook('in_tx',{type:'public-reservation',cause});
      return {status:'reserved',authority:'NONE',reservation:{cause,kind:step.kind,fence:st.fence,head:st.head.seq}};
    }, out => ({status:out.status,authority:out.authority,reservation:out.reservation}));
  }
  // Read-only inspection (never admission).
  startOf(cause) { const r = this.store._read(() => this.store._q('SELECT kind, principal, fence, head FROM starts WHERE room = ? AND cause_event = ?').get(this.id, cause)); return r ? { ...r } : null; }

  // ---------- delivery cursors: one receipt row per ACKed event; cursor = contiguous receipt prefix ----------
  // ACK success is returned only after the receipt's COMMIT. An ACK past a gap is recorded but does not move the
  // cursor; duplicate/stale ACKs are idempotent ('same') because the receipt row was read back from the durable DB.
  cursor(principal) {
    if (!PRINCIPAL.test(principal)) fail('schema', 'principal', 400);
    const rows = this.store._read(() => this.store._q('SELECT seq, event_id FROM receipts WHERE room = ? AND principal = ? ORDER BY seq').all(this.id, principal));
    let k = 0;
    for (const r of rows) {
      const rec = this.record(r.seq);
      if (!rec || rec.rec.eventId !== r.event_id) fail('corrupt', 'receipt conflicts with the log', 500);
      if (r.seq === k + 1) k++; else break;
    }
    return k;
  }
  ack(principal, seq, eventId) {
    this._guard();
    if (!PRINCIPAL.test(principal)) fail('schema', 'principal', 400);
    if (!Number.isSafeInteger(seq) || seq < 1) fail('schema', 'seq', 400);
    return this.store._write('ack', () => {
      this.refresh();
      if (seq > this.state.head.seq) fail('ack_future', 'cannot ACK an event that is not committed');
      if (this.record(seq).rec.eventId !== eventId) fail('ack_mismatch', 'eventId does not match seq');
      const before = this.cursor(principal);
      const had = this.store._q('SELECT event_id FROM receipts WHERE room = ? AND principal = ? AND seq = ?').get(this.id, principal, seq);
      if (had) return { status: 'same', seq: before, acked: seq, readOnly: true };
      this.store._q('INSERT INTO receipts(room, principal, seq, event_id) VALUES (?,?,?,?)').run(this.id, principal, seq, eventId);
      this.store.hook('in_tx', { type: 'ack', seq });
      return { status: 'pending', acked: seq, before };
    }, (out) => { if (out.status === 'pending') { const now = this.cursor(principal); return { seq: now, acked: seq, status: now > out.before ? 'advanced' : 'recorded' }; } return { seq: out.seq, acked: seq, status: out.status }; });
  }
}

class WorkroomStore {
  // dir: provisioned workroom directory holding workroom.db (scripts/workroom-provision.js).
  // limits: { maxEventBytes, maxArtifactBytes, maxDbBytes, busyTimeoutMs } (PROPOSED; supplied by the operator, no
  // defaults here). faults: test-only adapter-boundary fault injection.
  constructor(dir, { limits, hooks = {}, faults = null } = {}) {
    for (const k of ['maxEventBytes', 'maxArtifactBytes', 'maxDbBytes', 'busyTimeoutMs']) if (!Number.isSafeInteger(limits?.[k]) || limits[k] < 1) throw new Error(`workroom limit ${k} must be set`);
    const { DatabaseSync } = loadSqlite();
    this.dir = dir; this.limits = limits; this.hooks = hooks; this.faults = faults; this.rooms = new Map(); this.latched = null; this.stmts = new Map();
    this.file = path.join(dir, 'workroom.db');
    if (fs.existsSync(path.join(dir, 'rooms'))) fail('incompatible_state', 'pre-R6 filesystem workroom layout present: not migrated, not deleted (HOLD)', 500);
    if (!fs.existsSync(this.file)) fail('not_provisioned', `${this.file} missing: run scripts/workroom-provision.js (explicit, once)`, 500);
    const mnt = fsTypeOf(fs.realpathSync(dir));
    if (!mnt || NETWORK_FS.test(mnt.type)) fail('platform_hold', `workroom DB on ${mnt ? mnt.type : 'unknown'} filesystem: local filesystem only (no NFS/SMB)`, 500);
    this.db = new DatabaseSync(this.file, { timeout: limits.busyTimeoutMs, enableForeignKeyConstraints: true });
    try {
      this.db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA foreign_keys=ON;');
      const page = this.db.prepare('PRAGMA page_size').get().page_size;
      const maxPages = Math.floor(limits.maxDbBytes / page);
      if (maxPages < 1) fail('config', 'maxDbBytes below one page', 500);
      this.db.prepare(`PRAGMA max_page_count = ${maxPages}`).get();
      const seen = {
        journal_mode: this.db.prepare('PRAGMA journal_mode').get().journal_mode,
        synchronous: this.db.prepare('PRAGMA synchronous').get().synchronous,
        foreign_keys: this.db.prepare('PRAGMA foreign_keys').get().foreign_keys,
        busy_timeout: this.db.prepare('PRAGMA busy_timeout').get().timeout,
        page_size: page, max_page_count: this.db.prepare('PRAGMA max_page_count').get().max_page_count,
      };
      const want = { journal_mode: 'delete', synchronous: 3, foreign_keys: 1, busy_timeout: limits.busyTimeoutMs, max_page_count: maxPages };
      for (const [k, v] of Object.entries(want)) if (seen[k] !== v) fail('platform_hold', `SQLite setting ${k}=${seen[k]} differs from required ${v}: fail closed`, 500);
      const ver = this.db.prepare('SELECT sqlite_version() AS v, sqlite_source_id() AS s').get();
      const tables = this.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
      const schema = this.db.prepare("SELECT v FROM meta WHERE k = 'schema'").get();
      if (tables.join() !== TABLES.join() || !schema || schema.v !== SCHEMA_ID) fail('incompatible_state', `workroom.db schema is not ${SCHEMA_ID}: not migrated, not deleted (HOLD)`, 500);
      this.runtimeInfo = { node: process.versions.node, sqlite: ver.v, sourceId: ver.s, pragmas: seen, fs: { type: mnt.type, mount: mnt.mnt, opts: mnt.opts, superOpts: mnt.super }, db: this.file };
      // One store owner = one store INSTANCE (random token), claimed atomically under the write lock. The current owner
      // is live if its instance is open in this process (LIVE) or its process (pid + start time) is alive elsewhere;
      // a live owner is never displaced. Taking over a dead owner bumps the epoch. Every mutating transaction re-checks
      // the token inside BEGIN IMMEDIATE (fence), and close() releases only its own row (CAS).
      const token = crypto.randomBytes(16).toString('hex');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const o = this.db.prepare('SELECT token, epoch, pid, start FROM owner WHERE id = 1').get();
        const live = o && o.token !== '' && (o.pid === SELF.pid && o.start === SELF.start ? LIVE.has(o.token) : procStart(o.pid) === o.start);
        if (live) fail('store_owned', `workroom DB is owned by a live store instance (pid ${o.pid}): one store owner only`, 409);
        const epoch = (o ? o.epoch : 0) + 1;
        this.db.prepare('INSERT INTO owner(id, token, epoch, pid, start, since) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET token = excluded.token, epoch = excluded.epoch, pid = excluded.pid, start = excluded.start, since = excluded.since').run(token, epoch, SELF.pid, SELF.start, new Date().toISOString());
        this.db.exec('COMMIT');
        this.token = token; this.epoch = epoch; LIVE.add(token);
      } catch (err) { try { this.db.exec('ROLLBACK'); } catch { /* */ } throw err; }
    } catch (err) { try { this.db.close(); } catch { /* */ } this.db = null; throw err.workroom ? err : Object.assign(new WorkroomError(err.errcode === 5 || /locked|busy/i.test(err.message) ? 'store_busy' : 'storage_error', `workroom DB open failed: ${err.message}`, 503), { cause: err }); }
  }
  hook(name, rec) { const h = this.hooks[name]; if (h) h(rec); }
  runtime() { return this.runtimeInfo; }
  _guard() { if (!this.db) fail('store_closed', 'workroom store closed', 503); if (this.latched) fail('outcome_unknown', `workroom store latched (${this.latched}): fail closed until reopened and reconciled from the durable DB`, 503); }
  _q(sql) { let s = this.stmts.get(sql); if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); } return s; }
  _mapErr(err) {
    if (err.workroom) return err;
    const c = Number(err.errcode) & 0xff;
    if (c === 5 || c === 6) return new WorkroomError('store_busy', `workroom DB busy (${err.errstr || err.message}): retry`, 409);
    if (c === 13) return new WorkroomError('store_full', `workroom DB reached its size cap (${err.errstr || err.message}): nothing written`, 507);
    if (c === 19) return new WorkroomError('conflict', `constraint: ${err.errstr || err.message}`, 409);
    return null;
  }
  // Read inside a short read transaction: one consistent snapshot.
  _read(fn) {
    this._guard();
    const own = !this.db.isTransaction;
    if (own) this.db.exec('BEGIN');
    try { return fn(); } finally { if (own) { try { this.db.exec('COMMIT'); } catch { /* read-only */ } } }
  }
  // One short BEGIN IMMEDIATE transaction. Publication (the caller's success, in-memory apply, wake) happens ONLY
  // after COMMIT returned. Errors before COMMIT -> ROLLBACK, nothing published. A COMMIT that fails or whose outcome
  // is uncertain latches the store: outcome UNKNOWN, fail closed; the next open reconciles from the durable DB.
  _write(kind, fn, after) {
    this._guard();
    if (this.db.isTransaction) fail('internal', 'nested workroom transaction', 500);
    try { this.db.exec('BEGIN IMMEDIATE'); } catch (err) { throw this._mapErr(err) || new WorkroomError('storage_error', err.message, 503); }
    let out;
    try {
      // Owner fence: this instance must still hold the owner row; otherwise it is a stale writer and stays latched.
      const o = this._q('SELECT token FROM owner WHERE id = 1').get();
      if (!o || o.token !== this.token) { this.latched = 'owner_lost'; fail('owner_lost', 'this store instance no longer owns the workroom DB: stale writer refused, latched', 409); }
      out = fn();
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back */ }
      throw this._mapErr(err) || err; // nothing was applied in memory: state only changes after COMMIT
    }
    if (out && out.readOnly) { this.db.exec('COMMIT'); return after ? after(out) : out; }
    const f = this.faults && this.faults.commit && this.faults.commit(kind, out);
    try {
      if (f === 'ioerr_rolled_back') { this.db.exec('ROLLBACK'); throw Object.assign(new Error('disk I/O error (synthetic, rolled back)'), { errcode: 10 }); }
      this.db.exec('COMMIT');
      if (f === 'ioerr_after_commit') throw Object.assign(new Error('disk I/O error (synthetic, after durable commit)'), { errcode: 10 });
    } catch (err) {
      if (this.db.isTransaction) { try { this.db.exec('ROLLBACK'); } catch { /* */ } }
      const mapped = this._mapErr(err);
      if (mapped && mapped.code === 'store_busy' && !f) throw mapped; // COMMIT BUSY: transaction rolled back above, nothing published
      this.latched = 'unknown';
      throw new WorkroomError('outcome_unknown', `${kind}: COMMIT failed (${err.errstr || err.message}): outcome UNKNOWN, store latched, no retry; reopen reconciles from the durable DB`, 503);
    }
    if (out.apply) out.apply();
    if (out.rec) this.hook('after_commit', out.rec);
    return after ? after(out) : out;
  }
  globalStopGen() {
    this._guard();
    const row = this._read(() => this._q("SELECT v FROM meta WHERE k='global_stop_gen'").get());
    if (!row || !/^(0|[1-9][0-9]*)$/.test(row.v) || !Number.isSafeInteger(Number(row.v))) fail('corrupt', 'missing/invalid global STOP generation', 503);
    return Number(row.v);
  }
  publishGlobalStopGen(gen) {
    if (!Number.isSafeInteger(gen) || gen < 0) fail('schema','invalid global STOP generation',503);
    return this._write('global_stop_gen', () => {
      const prev = this.globalStopGen();
      if (gen < prev) fail('stale_global_fence','global STOP generation regressed',503);
      if (gen === prev) return {readOnly:true};
      const changed = this._q("UPDATE meta SET v=? WHERE k='global_stop_gen' AND v=?").run(String(gen),String(prev));
      if (changed.changes !== 1) fail('stale_global_fence','global STOP generation CAS failed',503);
      return {};
    });
  }
  roomIds() { this._guard(); return this._read(() => this._q('SELECT room FROM rooms ORDER BY room').all().map((r) => r.room)); }
  room(id) {
    if (!ROOM.test(String(id))) fail('no_room', 'room id invalid', 404);
    this._guard();
    let r = this.rooms.get(id);
    if (!r || r.latched) { r = new Room(this, id); this.rooms.set(id, r); r.refresh({ full: true }); }
    return r;
  }
  exists(id) { return ROOM.test(String(id)) && Boolean(this._read(() => this._q('SELECT 1 FROM rooms WHERE room = ?').get(id))); }
  // Releases only this instance's own owner row (CAS on the token; the row and its epoch stay, monotonic). A latched store does not write at all: its row
  // stays, so another process waits for this process to exit; in this process the instance is no longer LIVE, so a
  // NEW instance may take over and reconcile from the durable DB (that is the reopen path).
  close() {
    if (!this.db) return;
    try { if (!this.latched) { this.db.exec('BEGIN IMMEDIATE'); this.db.prepare("UPDATE owner SET token = '', pid = 0, start = 'released' WHERE id = 1 AND token = ?").run(this.token); this.db.exec('COMMIT'); } } catch { try { this.db.exec('ROLLBACK'); } catch { /* */ } }
    LIVE.delete(this.token);
    this.stmts.clear(); try { this.db.close(); } catch { /* */ } this.db = null;
  }
}

const roomIdFor = (eventId) => `wr-${sha256(`openduet.workroom.room:${eventId}`).slice(0, 20)}`;
module.exports = { WorkroomStore, Room, WorkroomError, provision, loadSqlite, CLAIM_KIND, SCHEMA, SCHEMA_ID, ZERO, ROLES, TYPES, AGENT_TYPES, REQUIRED_CHECKS, PRINCIPAL, ROOM, SHA64, SHA40, OUTBOX, roomIdFor, sha256, checkProposal, proposalOf, canonical };

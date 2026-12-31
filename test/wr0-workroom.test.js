'use strict';
// WR0 acceptance over the ACTUAL server (HTTP + SSE), actual subscriber processes (scripts/workroom-agent.js) and a
// synthetic AIOS-style fixture repo. No model, provider, credential, cost or external network anywhere.
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const W = require('../testlib/workroom');
const { boot, makeRepo, OPT } = require('../testlib/e2e');

const T = { timeout: 90000 };
const LOPT = { ...OPT, skip: OPT.skip || W.LAB_SKIP };
const LT = { ...T, skip: W.LAB_SKIP }; // R6: lab tests need node:sqlite (Node >= 22.5)
const tamper = (dir, sql, ...args) => { const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(path.join(dir, 'data', 'workroom', 'workroom.db')); try { d.exec('PRAGMA foreign_keys=OFF'); d.prepare(sql).run(...args); } finally { d.close(); } };
const ev = (s, room, token, body) => W.api(s, token, 'POST', `/api/workroom/rooms/${room}/events`, body);
const head = async (s, room) => (await W.roomState(s, room)).head.seq;
const outcomeOf = async (s, room, task) => (await W.roomState(s, room)).tasks.find((x) => x.taskId === task)?.outcome?.outcome;
const waitOutcome = (s, room, task, ms = 30000) => W.until(async () => outcomeOf(s, room, task), `outcome ${task}`, ms);
async function uploadPatch(s, room, token, bytes) { const d = W.sha256(bytes); const r = await W.api(s, token, 'PUT', `/api/workroom/rooms/${room}/artifacts/${d}`, bytes, { 'content-type': 'application/octet-stream' }); return { r, digest: d }; }

// ---------------- W01 ----------------
test('W01 lab is opt-in only: unknown value, missing caps and production are refused at startup', T, async () => {
  const { configFromEnv } = require('../core/workroom-bus');
  assert.equal(configFromEnv({}, { runMode: 'development' }), null);
  assert.throws(() => configFromEnv({ OPENDUET_WORKROOM: 'lab', ...W.FIXTURE_CAPS }, { runMode: 'production' }), /HOLD/);
  assert.throws(() => configFromEnv({ OPENDUET_WORKROOM: 'on', ...W.FIXTURE_CAPS }, { runMode: 'development' }), /lab/);
  assert.throws(() => configFromEnv({ OPENDUET_WORKROOM: 'lab' }, { runMode: 'development' }), /MAX_EVENT_BYTES/);
  const bad = await boot({ env: { OPENDUET_WORKROOM: 'lab' }, expectExit: true });
  assert.notEqual(bad.exitCode, 0); assert.match(bad.log, /không có mặc định/);
  assert.throws(() => configFromEnv({ OPENDUET_WORKROOM: 'lab', ...W.FIXTURE_CAPS, OPENDUET_WORKROOM_BUSY_TIMEOUT_MS: undefined }, { runMode: 'development' }), /BUSY_TIMEOUT_MS/);
  // R6: lab ON with every cap set -> Node < 22.5 refuses with platform_hold (no fallback store); Node >= 22.5 refuses
  // to start until the DB was explicitly provisioned (no implicit creation)
  const np = await W.labServer({ noProvision: true, expectExit: true });
  assert.notEqual(np.exitCode, 0); assert.match(np.log, W.SQLITE_OK ? /not_provisioned/ : /platform_hold/);
  // production refusal is asserted on configFromEnv above (a production boot dies earlier on unrelated required settings)
});

test('W01 malformed or malicious events cannot launch, push, grant or mutate: no task, no run, no agent, no broker effect', LT, async () => {
  const s = await W.labServer();
  const { room, tokens, pin } = await W.setupRoom(s);
  const before = { head: await head(s, room), tasks: (await s.state()).tasks.length, journal: (await s.state()).journalSeq };
  const base = W.assignProposal(pin, 'm1');
  const cases = [
    ['unknown type grant', { ...base, type: 'grant' }],
    ['unknown type launch', { ...base, type: 'run.launch' }],
    ['extra command key', { ...base, command: 'git push origin main' }],
    ['payload extra key', { ...base, payload: { ...base.payload, exec: 'rm -rf /' } }],
    ['contract kind shell', { ...base, payload: { ...base.payload, contract: { ...base.payload.contract, kind: 'shell' } } }],
    ['path traversal', { ...base, payload: { ...base.payload, contract: { ...base.payload.contract, file: '../../etc/passwd' } } }],
    ['client sets producer', { ...base, producer: 'owner' }],
    ['agent forges outcome', { ...base, type: 'task.outcome', pin: { ...pin, candidate: 'a'.repeat(40), candidateTree: 'b'.repeat(40) }, payload: { outcome: 'VERIFIED', reasons: [] } }],
    ['secret in payload', { ...base, payload: { ...base.payload, contract: { ...base.payload.contract, title: 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' } } }],
    ['non-object', [1, 2]],
  ];
  for (const [what, body] of cases) {
    const r = await ev(s, room, tokens.plan, body);
    assert.ok([400, 403].includes(r.status), `${what}: ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(r.json.authority, 'NONE');
  }
  const raw = await W.api(s, tokens.plan, 'POST', `/api/workroom/rooms/${room}/events`, Buffer.from('{"eventId":'), { 'content-type': 'application/json' });
  assert.equal(raw.status, 400);
  const after = await s.state();
  assert.equal(await head(s, room), before.head, 'no event committed');
  assert.equal(after.tasks.length, before.tasks, 'no OpenDuet task created');
  assert.equal(after.journalSeq, before.journal, 'no journal effect (no run, no approval, no broker call)');
  assert.ok(!fs.existsSync(path.join(s.home, 'agent.log')), 'no agent process launched');
  // agent tokens are not owner sessions: no access to any non-workroom API
  for (const p of ['/api/state', '/api/routes', '/api/journal']) assert.equal((await W.api(s, tokens.plan, 'GET', p)).status, 401, p);
  assert.equal((await W.api(s, tokens.plan, 'POST', '/api/stop_all', {})).status, 401);
});

// ---------------- W02 ----------------
test('W02 room create pins an exact repo/base/tree with 3 distinct identities; wrong principal/role/room/repo/task/pin denied without mutation', LT, async () => {
  const s = await W.labServer();
  const repo = W.fixtureRepo(); repo.id = (await s.repo({ cwd: repo.cwd, name: 'w02-a' })).id;
  const mk = (o) => s.req('POST', '/api/workroom/rooms', { eventId: W.eid('room'), title: 'x', odTaskId: null, pin: { repo: repo.id, base: repo.base, tree: repo.tree }, members: [{ principal: 'plan', role: 'planner' }, { principal: 'wri', role: 'writer' }, { principal: 'rev', role: 'reviewer' }], ...o });
  const denied = [
    ['unknown repo', { pin: { repo: 'repo_nope', base: repo.base, tree: repo.tree } }],
    ['base not in repo', { pin: { repo: repo.id, base: 'f'.repeat(40), tree: repo.tree } }],
    ['tree mismatch', { pin: { repo: repo.id, base: repo.base, tree: 'e'.repeat(40) } }],
    ['same principal twice', { members: [{ principal: 'a', role: 'planner' }, { principal: 'a', role: 'writer' }, { principal: 'b', role: 'reviewer' }] }],
    ['missing reviewer', { members: [{ principal: 'a', role: 'planner' }, { principal: 'b', role: 'writer' }] }],
    ['reserved principal', { members: [{ principal: 'owner', role: 'planner' }, { principal: 'b', role: 'writer' }, { principal: 'c', role: 'reviewer' }] }],
    ['task of another repo', { odTaskId: 'task_doesnotexist' }],
  ];
  for (const [what, o] of denied) { const r = await mk(o); assert.equal(r.status, 400, `${what}: ${r.text}`); }
  assert.deepEqual((await s.req('GET', '/api/workroom/rooms')).json.rooms, [], 'no room created by any denied request');
  const ok = await mk({}); assert.equal(ok.status, 201, ok.text);
  const room = ok.json.room.room; const tok = ok.json.tokens;
  assert.deepEqual(Object.keys(tok).sort(), ['plan', 'rev', 'wri']); assert.equal(new Set(Object.values(tok)).size, 3);
  const pin = { repo: repo.id, base: repo.base, tree: repo.tree, candidate: null, candidateTree: null };
  const h0 = await head(s, room);
  const deny = [
    ['writer assigns', tok.wri, W.assignProposal(pin, 'd1'), 403],
    ['reviewer assigns', tok.rev, W.assignProposal(pin, 'd2'), 403],
    ['owner posts agent event', null, W.assignProposal(pin, 'd3'), 403],
    ['assignee is not the writer', tok.plan, { ...W.assignProposal(pin, 'd4'), payload: { assignee: 'rev', contract: W.CONTRACT } }, 409],
    ['wrong pin base', tok.plan, W.assignProposal({ ...pin, base: 'c'.repeat(40) }, 'd5'), 409],
    ['wrong pin repo', tok.plan, W.assignProposal({ ...pin, repo: 'repo_other' }, 'd6'), 409],
    ['wrong fence', tok.plan, W.assignProposal(pin, 'd7', { fence: 3 }), 409],
    ['artifact for unassigned task', tok.wri, { eventId: W.eid('art'), type: 'artifact.ready', taskId: 'nosuch', sessionId: null, causalId: null, fence: 0, pin: { ...pin, candidate: 'a'.repeat(40), candidateTree: 'b'.repeat(40) }, artifact: { digest: 'a'.repeat(64), length: 1 }, payload: { name: 'p', mediaType: 'text/x-diff' } }, 404],
  ];
  for (const [what, token, body, code] of deny) { const r = token ? await ev(s, room, token, body) : await s.req('POST', `/api/workroom/rooms/${room}/events`, body); assert.equal(r.status, code, `${what}: ${JSON.stringify(r.json)}`); }
  // wrong room: a second room's token cannot act on the first
  const other = await W.setupRoom(s, { repo });
  for (const p of [`/api/workroom/rooms/${room}`, `/api/workroom/rooms/${room}/events`]) assert.equal((await W.api(s, other.tokens.plan, 'GET', p)).status, 403);
  assert.equal((await ev(s, room, other.tokens.plan, W.assignProposal(pin, 'd8'))).status, 403);
  assert.equal((await W.api(s, 'wrt_' + room + '_' + '0'.repeat(64), 'GET', `/api/workroom/rooms/${room}`)).status, 401, 'unknown token');
  assert.equal(await head(s, room), h0, 'no denied request mutated the room');
  // linked OpenDuet task (existing Tasks UI): exact repo match required, visible in the room summary
  const s2 = await W.labServer();
  const ra = W.fixtureRepo(); ra.id = (await s2.repo({ cwd: ra.cwd, name: 'w02-link-a' })).id;
  assert.ok((await s2.say('?xin chào')).status < 300);
  const odTask = (await s2.state()).tasks.find((x) => x.repoId === ra.id); assert.ok(odTask, 'legacy task created as before');
  const linked = await W.setupRoom(s2, { repo: ra, odTaskId: odTask.id });
  const sum = await W.roomState(s2, linked.room);
  assert.equal(sum.odTask.id, odTask.id); assert.equal(sum.odTask.repoId, ra.id);
  const rb = W.fixtureRepo(); rb.id = (await s2.repo({ cwd: rb.cwd, name: 'w02-link-b' })).id;
  const cross = await s2.req('POST', '/api/workroom/rooms', { eventId: W.eid('room'), title: 'x', odTaskId: odTask.id, pin: { repo: rb.id, base: rb.base, tree: rb.tree }, members: [{ principal: 'plan', role: 'planner' }, { principal: 'wri', role: 'writer' }, { principal: 'rev', role: 'reviewer' }] });
  assert.equal(cross.status, 400); assert.equal(cross.json.code, 'task_link_mismatch');
  assert.equal((await s2.state()).tasks.length, 1, 'linking never creates or runs a task');
});

// ---------------- W03 + W13 core flow ----------------
async function flow(s, { forge = null } = {}) {
  const setup = await W.setupRoom(s);
  const { room, tokens, pin, repo } = setup;
  const writer = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd });
  const reviewer = W.agent(s, { room, role: 'reviewer', token: tokens.rev, repoCwd: repo.cwd, env: forge ? { WR_AGENT_FORGE: forge } : {} });
  await W.until(() => writer.log().some((l) => l.kind === 'hello') && reviewer.log().some((l) => l.kind === 'hello'), 'agents subscribed');
  const a = await ev(s, room, tokens.plan, W.assignProposal(pin, 't1'));
  assert.equal(a.status, 201, a.text);
  await waitOutcome(s, room, 't1');
  return { ...setup, writer, reviewer, assign: a.json };
}
function delays(log) { return log.filter((l) => l.kind === 'received').map((l) => l.receivedAt - l.commitAt); }
// commit -> consumer ACK persisted on the server (ms), per ACKed seq
function ackDelays(log) { const at = {}; for (const l of log) if (l.kind === 'received' && !(l.seq in at)) at[l.seq] = l.commitAt; return log.filter((l) => l.kind === 'ack' && l.status === 200).map((l) => l.ackedAt - at[l.seq]); }

test('W03 actual local stream: writer and reviewer react to push (no polling), exactly one assign/artifact/dispatch/verdict/outcome, actual bytes, measured delay, zero manual steps', LT, async (t) => {
  const s = await W.labServer();
  const f = await flow(s);
  const st = await W.roomState(s, f.room);
  assert.deepEqual(st.counts, { 'room.created': 1, 'task.assigned': 1, 'artifact.ready': 1, 'review.dispatched': 1, 'review.verdict': 1, 'task.outcome': 1 });
  assert.equal(st.tasks[0].status, 'VERIFIED');
  const events = await W.roomEvents(s, f.room);
  assert.deepEqual(events.map((e) => `${e.type}:${e.producer}`), ['room.created:owner', 'task.assigned:plan', 'artifact.ready:wri', 'review.dispatched:controller', 'review.verdict:rev', 'task.outcome:controller']);
  const art = events[2];
  const bytes = (await W.api(s, f.tokens.rev, 'GET', `/api/workroom/rooms/${f.room}/artifacts/${art.artifact.digest}`)).buf;
  assert.equal(W.sha256(bytes), art.artifact.digest); assert.equal(bytes.length, art.artifact.length);
  assert.match(bytes.toString('utf8'), /\+ {4}return "HOLD" {2}# wr0: reviewed fixture/);
  // every event reached both subscribers exactly once, in order, then was ACKed; no request other than stream/ACK/publish
  for (const a of [f.writer, f.reviewer]) {
    await W.until(() => a.log().filter((l) => l.kind === 'ack').length === 6, 'acks');
    const rec = a.log().filter((l) => l.kind === 'received').map((l) => l.seq);
    assert.deepEqual(rec, [1, 2, 3, 4, 5, 6]);
  }
  assert.equal(f.writer.log().filter((l) => l.kind === 'effect_start').length, 1);
  assert.equal(f.reviewer.log().filter((l) => l.kind === 'effect_start').length, 1);
  const d = [...delays(f.writer.log()), ...delays(f.reviewer.log())];
  const ackLag = f.writer.log().filter((l) => l.kind === 'ack').map((l) => l.ackedAt);
  t.diagnostic(`W03 raw: commit->receive ms writer=${JSON.stringify(delays(f.writer.log()))} reviewer=${JSON.stringify(delays(f.reviewer.log()))} max=${Math.max(...d)} acks=${ackLag.length} manualSteps=0 (test posted only task.assigned) provider=0 cost=0`);
  // owner sees the same stream; its cursor is independent of the agents'
  const owner = W.collect(s, f.room);
  await W.until(() => owner.records.length === 6, 'owner replay');
  assert.equal((await W.api(s, f.tokens.wri, 'GET', `/api/workroom/rooms/${f.room}`)).json.you.cursor, 6);
  assert.equal((await s.req('GET', `/api/workroom/rooms/${f.room}`)).json.you.cursor, 0, 'owner has not ACKed: independent cursor');
});

// ---------------- W04 ----------------
test('W04 identical retry and lost ACK across restart are idempotent; same id different bytes denied; agent crash never duplicates review dispatch', LOPT, async () => {
  let s = await W.labServer();
  const { room, tokens, pin, repo } = await W.setupRoom(s);
  const p = W.assignProposal(pin, 'r1');
  const a1 = await ev(s, room, tokens.plan, p); assert.equal(a1.status, 201);
  const a2 = await ev(s, room, tokens.plan, p); assert.equal(a2.status, 200); assert.equal(a2.json.status, 'duplicate'); assert.deepEqual(a2.json.receipt, a1.json.receipt);
  const a3 = await ev(s, room, tokens.plan, { ...p, sessionId: 'other' }); assert.equal(a3.status, 409); assert.equal(a3.json.code, 'event_id_conflict');
  // ACK (contiguous prefix 1..2), restart, ACK lost -> same ACK again is 'same'; a stale lower ACK is idempotent too
  const ev1 = (await W.roomEvents(s, room))[0].eventId;
  assert.equal((await W.api(s, tokens.plan, 'POST', `/api/workroom/rooms/${room}/ack`, { seq: 2, eventId: p.eventId })).json.status, 'recorded', 'ACK 2 while 1 is unprocessed does not advance');
  const k = await W.api(s, tokens.plan, 'POST', `/api/workroom/rooms/${room}/ack`, { seq: 1, eventId: ev1 }); assert.equal(k.json.status, 'advanced'); assert.equal(k.json.seq, 2);
  const { dir, port } = s; await s.kill(); s = await W.labServer({ dir, port });
  assert.equal((await ev(s, room, tokens.plan, p)).json.status, 'duplicate', 'durable dedupe survives restart (not a RAM window)');
  assert.equal((await W.api(s, tokens.plan, 'POST', `/api/workroom/rooms/${room}/ack`, { seq: 2, eventId: p.eventId })).json.status, 'same');
  assert.equal((await W.api(s, tokens.plan, 'POST', `/api/workroom/rooms/${room}/ack`, { seq: 1, eventId: ev1 })).json.status, 'same');
  // writer crashes AFTER its effect but BEFORE persisting: replay re-sends the same id + bytes -> duplicate, one artifact
  const writer = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, env: { WR_AGENT_CRASH: 'after_effect:task.assigned' } });
  // reviewer crashes AFTER persisting processed id but BEFORE ACK: replay skips it, no second verdict
  const reviewer = W.agent(s, { room, role: 'reviewer', token: tokens.rev, repoCwd: repo.cwd, env: { WR_AGENT_CRASH: 'before_ack:review.dispatched' } });
  const wd = await writer.done; assert.equal(wd.sig, 'SIGKILL');
  writer.restart({ WR_AGENT_CRASH: '' });
  const rd = await reviewer.done; assert.equal(rd.sig, 'SIGKILL');
  reviewer.restart({ WR_AGENT_CRASH: '' });
  assert.equal(await waitOutcome(s, room, 'r1'), 'VERIFIED');
  assert.equal((await writer.done).code, 0); assert.equal((await reviewer.done).code, 0); // both exit after seeing the outcome
  const st = await W.roomState(s, room);
  assert.equal(st.counts['artifact.ready'], 1); assert.equal(st.counts['review.dispatched'], 1); assert.equal(st.counts['review.verdict'], 1); assert.equal(st.counts['task.outcome'], 1);
  // R6: after the crash the writer rebuilds from the committed log, sees its own artifact.ready and skips: one publish, no second model step
  assert.equal(writer.log().filter((l) => l.kind === 'publish').map((l) => l.result).join(), 'committed', JSON.stringify(writer.log().map((l) => [l.kind, l.type, l.result, l.code, l.seq])));
  assert.equal(writer.log().filter((l) => l.kind === 'effect_start').length, 1, 'writer effect (model step) ran once');
  assert.ok(writer.log().some((l) => l.kind === 'skip_done'));
  assert.equal(reviewer.log().filter((l) => l.kind === 'effect_start').length, 1, 'reviewer effect ran once');
  assert.ok(reviewer.log().some((l) => l.kind === 'skip_done'), 'replayed event skipped because its committed effect is in the log');
  const m = (await s.req('GET', '/api/workroom/metrics')).json.metrics; assert.ok(m.duplicates >= 1);
});

// ---------------- W05 ----------------
test('W05 server crash before commit loses nothing committed and invents nothing; crash after fsync before publish is replayed and its reaction reconciled once', LOPT, async () => {
  let s = await W.labServer();
  const { room, tokens, pin } = await W.setupRoom(s);
  const { dir, port } = s; await s.kill();
  s = await W.labServer({ dir, port, env: { OPENDUET_WORKROOM_TEST_CRASH: 'in_tx:task.assigned' } });
  const sub = W.collect(s, room, { token: tokens.wri, lastEventId: 1 });
  await W.until(() => sub.hello, 'subscribed');
  await ev(s, room, tokens.plan, W.assignProposal(pin, 'c1')).catch(() => null);
  await W.until(() => s.exitCode !== null || sub.closed, 'server died', 10000);
  await s.kill();
  s = await W.labServer({ dir, port });
  assert.equal(await head(s, room), 1, 'crash inside the transaction: rolled back, no event');
  assert.deepEqual(sub.records, []);
  // crash right after the commit (fsync done) of artifact.ready, BEFORE the review dispatch and before any notify
  const a = await ev(s, room, tokens.plan, W.assignProposal(pin, 'c2')); assert.equal(a.status, 201);
  const patch = Buffer.from('diff --git a/x b/x\n'); await uploadPatch(s, room, tokens.wri, patch);
  assert.equal((await W.startOp(s, room, tokens.wri, a.json.receipt.eventId)).status, 201);
  await s.kill();
  s = await W.labServer({ dir, port, env: { OPENDUET_WORKROOM_TEST_CRASH: 'after_commit:artifact.ready' } });
  const sub2 = W.collect(s, room, { token: tokens.rev, lastEventId: 2 }); await W.until(() => sub2.hello, 'subscribed');
  const art = { eventId: W.eid('art'), type: 'artifact.ready', taskId: 'c2', sessionId: 'w', causalId: a.json.receipt.eventId, fence: 0, pin: { ...pin, candidate: 'a'.repeat(40), candidateTree: 'b'.repeat(40) }, artifact: { digest: W.sha256(patch), length: patch.length }, payload: { name: 'p', mediaType: 'text/x-diff' } };
  const resp = await ev(s, room, tokens.wri, art).catch((e) => ({ status: 'conn', e }));
  assert.equal(resp.status, 'conn', 'no answer: the process died between commit and publish');
  await W.until(() => s.exitCode !== null || sub2.closed, 'server died', 10000);
  assert.deepEqual(sub2.records, [], 'nothing was published before the crash');
  await s.kill();
  s = await W.labServer({ dir, port });
  const events = await W.roomEvents(s, room);
  assert.deepEqual(events.slice(2).map((e) => e.type), ['artifact.ready', 'review.dispatched'], 'committed event survived; its reaction reconciled exactly once');
  const sub3 = W.collect(s, room, { token: tokens.rev, lastEventId: 2 });
  await W.until(() => sub3.records.length === 2, 'replay after restart');
  assert.deepEqual(sub3.records.map((r) => r.seq), [3, 4]);
  // identical retry by the writer after the crash is a duplicate, not a second artifact
  assert.equal((await ev(s, room, tokens.wri, art)).json.status, 'duplicate');
  await s.kill(); s = await W.labServer({ dir, port });
  assert.equal((await W.roomState(s, room)).counts['review.dispatched'], 1, 'reopen does not dispatch again');
});

test('W05 R6: server dies inside the transaction (event + outbox intent + artifact reference written, before COMMIT): nothing published, no ACK, no reaction; after restart the transaction is rolled back and the record can be committed once; healthy commits continue', LOPT, async () => {
  let s = await W.labServer();
  const { room, tokens, pin } = await W.setupRoom(s);
  const patch = Buffer.from('diff --git a/q b/q\n');
  const up = await uploadPatch(s, room, tokens.wri, patch); assert.equal(up.r.status, 201);
  assert.equal((await W.api(s, tokens.rev, 'GET', `/api/workroom/rooms/${room}/artifacts/${up.digest}`)).json.code, 'artifact_not_committed', 'uploaded bytes are not visible before a committed artifact.ready');
  const a = await ev(s, room, tokens.plan, W.assignProposal(pin, 'p1')); assert.equal(a.status, 201);
  assert.equal((await W.startOp(s, room, tokens.wri, a.json.receipt.eventId)).status, 201);
  const { dir, port } = s; await s.kill();
  s = await W.labServer({ dir, port, env: { OPENDUET_WORKROOM_TEST_CRASH: 'in_tx:artifact.ready' } });
  const sub = W.collect(s, room, { token: tokens.rev, lastEventId: 2 }); await W.until(() => sub.hello, 'subscribed');
  const art = { eventId: W.eid('art'), type: 'artifact.ready', taskId: 'p1', sessionId: 'w', causalId: a.json.receipt.eventId, fence: 0, pin: { ...pin, candidate: 'a'.repeat(40), candidateTree: 'b'.repeat(40) }, artifact: { digest: up.digest, length: patch.length }, payload: { name: 'p', mediaType: 'text/x-diff' } };
  assert.equal((await ev(s, room, tokens.wri, art).catch(() => ({ status: 'conn' }))).status, 'conn');
  await W.until(() => s.exitCode !== null || sub.closed, 'server died', 10000);
  await s.kill();
  assert.deepEqual(sub.records, [], 'nothing delivered before COMMIT');
  // independent read-only connection (no store owner) to the durable DB after the crash: the hot journal is rolled back
  const { DatabaseSync } = require('node:sqlite');
  const peek = new DatabaseSync(path.join(dir, 'data', 'workroom', 'workroom.db'));
  try {
    assert.equal(peek.prepare('SELECT count(*) AS c FROM events WHERE room = ?').get(room).c, 2, 'the uncommitted event row is gone');
    assert.equal(peek.prepare('SELECT count(*) AS c FROM outbox WHERE room = ?').get(room).c, 0, 'its reaction intent is gone with it (same transaction)');
    assert.equal(Object.values(peek.prepare('PRAGMA integrity_check').get())[0], 'ok');
  } finally { peek.close(); }
  s = await W.labServer({ dir, port });
  assert.equal((await W.roomEvents(s, room)).length, 2, 'no reaction, nothing rolled forward');
  assert.equal((await W.api(s, tokens.rev, 'POST', `/api/workroom/rooms/${room}/ack`, { seq: 3, eventId: art.eventId })).json.code, 'ack_future');
  assert.equal((await W.api(s, tokens.rev, 'GET', `/api/workroom/rooms/${room}/artifacts/${up.digest}`)).json.code, 'artifact_not_committed', 'never served');
  // The rolled-back record never existed: the writer's identical resend (same id, same bytes, no new external effect)
  // commits it exactly once and the controller dispatches exactly once.
  const re = await ev(s, room, tokens.wri, art); assert.equal(re.status, 201); assert.equal(re.json.receipt.seq, 3);
  assert.equal((await ev(s, room, tokens.wri, art)).json.status, 'duplicate');
  const h = await ev(s, room, tokens.plan, W.assignProposal(pin, 'p2')); assert.equal(h.status, 201); assert.equal(h.json.receipt.seq, 5);
  await s.kill(); s = await W.labServer({ dir, port });
  const st = await W.roomState(s, room);
  assert.equal(st.counts['review.dispatched'], 1); assert.equal(st.counts['artifact.ready'], 1);
});

// ---------------- W06 ----------------
test('W06 offline consumer catches up from its cursor; replay+live race without gap/dup; independent cursors; invalid/future cursor and corrupt state fail closed', LOPT, async (t) => {
  let s = await W.labServer();
  const { room, tokens, pin } = await W.setupRoom(s);
  // consumer offline while 10 events commit
  for (let i = 0; i < 10; i++) assert.equal((await ev(s, room, tokens.plan, W.assignProposal(pin, `o${i}`))).status, 201);
  const c1 = W.collect(s, room, { token: tokens.wri });
  await W.until(() => c1.records.length === 11, 'catch-up from persisted cursor 0');
  // ACK up to 5; reconnect without Last-Event-ID resumes from the persisted cursor
  const recs = await W.roomEvents(s, room);
  for (let q = 1; q <= 5; q++) await W.api(s, tokens.wri, 'POST', `/api/workroom/rooms/${room}/ack`, { seq: q, eventId: recs[q - 1].eventId });
  c1.client.close();
  const c2 = W.collect(s, room, { token: tokens.wri });
  await W.until(() => c2.records.length === 6, 'resume after cursor 5'); assert.equal(c2.records[0].seq, 6);
  assert.equal((await W.api(s, tokens.rev, 'GET', `/api/workroom/rooms/${room}`)).json.you.cursor, 0, 'reviewer cursor independent');
  // register/live race: connect while a producer is committing continuously
  const producing = (async () => { for (let i = 0; i < 40; i++) await ev(s, room, tokens.plan, W.assignProposal(pin, `l${i}`)); })();
  const racers = [];
  for (let i = 0; i < 4; i++) { racers.push(W.collect(s, room, { token: tokens.rev, lastEventId: 0 })); await W.sleep(5); }
  await producing;
  const total = await head(s, room);
  for (const r of racers) {
    await W.until(() => r.records.length === total, 'racer complete');
    assert.deepEqual(r.records.map((x) => x.seq), Array.from({ length: total }, (_, i) => i + 1), 'no gap, no duplicate across replay/live');
    r.client.close();
  }
  t.diagnostic(`W06 raw: racers=4 events=${total} each received exactly ${total}`);
  // cursor validation
  const fut = W.collect(s, room, { token: tokens.rev, lastEventId: total + 5 }); await W.until(() => fut.refused, 'future refused'); assert.equal(fut.refused.status, 409);
  const bad = await W.api(s, tokens.rev, 'GET', `/api/workroom/rooms/${room}/stream`, undefined, { 'last-event-id': '-1' }); assert.equal(bad.status, 400);
  assert.equal((await W.api(s, tokens.rev, 'POST', `/api/workroom/rooms/${room}/ack`, { seq: total + 1, eventId: 'x-00000000' })).json.code, 'ack_future');
  // gapped state on disk -> fail closed after restart (no partial service)
  c2.client.close();
  const { dir, port } = s; await s.kill();
  tamper(dir, 'DELETE FROM events WHERE room = ? AND seq = 7', room); // gap in the durable log
  s = await W.labServer({ dir, port });
  for (const p of ['', '/events', '/stream']) { const r = await W.api(s, tokens.rev, 'GET', `/api/workroom/rooms/${room}${p}`); assert.ok(r.status >= 500, `${p}: ${r.status}`); }
  assert.ok((await ev(s, room, tokens.plan, W.assignProposal(pin, 'after-gap'))).status >= 500);
});

// ---------------- W07 ----------------
test('W07 stale lease and fence denied; STOP racing assign/review leaves no post-STOP authority; writer sees STOP at its safe boundary', LOPT, async () => {
  const s = await W.labServer();
  const { room, tokens, pin, repo } = await W.setupRoom(s);
  const a = await ev(s, room, tokens.plan, W.assignProposal(pin, 'k1'));
  const patch = Buffer.from('diff --git a/k b/k\n'); await uploadPatch(s, room, tokens.wri, patch);
  const art = (cause, fence = 0) => ({ eventId: W.eid('art'), type: 'artifact.ready', taskId: 'k1', sessionId: 'w', causalId: cause, fence, pin: { ...pin, candidate: 'a'.repeat(40), candidateTree: 'b'.repeat(40) }, artifact: { digest: W.sha256(patch), length: patch.length }, payload: { name: 'p', mediaType: 'text/x-diff' } });
  const roomCreated = (await W.roomEvents(s, room))[0].eventId;
  assert.equal((await ev(s, room, tokens.wri, art(roomCreated))).json.code, 'stale_lease', 'artifact must answer the current assignment');
  // STOP races 20 concurrent assigns: every assign either committed before STOP or was refused; nothing after STOP
  const racers = Array.from({ length: 20 }, (_, i) => ev(s, room, tokens.plan, W.assignProposal(pin, `s${i}`)));
  const stop = s.req('POST', `/api/workroom/rooms/${room}/stop`, { eventId: W.eid('stop'), reason: 'owner STOP' });
  const results = await Promise.all([...racers, stop]);
  const events = await W.roomEvents(s, room);
  const stopSeq = events.find((e) => e.type === 'room.stopped').seq;
  assert.ok(events.every((e) => e.seq <= stopSeq), 'no event after STOP');
  for (const r of results.slice(0, 20)) assert.ok(r.status === 201 || ['room_stopped', 'stale_fence'].includes(r.json.code), JSON.stringify(r.json));
  assert.equal((await ev(s, room, tokens.wri, art(a.json.receipt.eventId))).json.code, 'stale_fence', 'pre-STOP fence is stale');
  assert.equal((await ev(s, room, tokens.wri, art(a.json.receipt.eventId, 1))).json.code, 'room_stopped', 'current fence: still no authority after STOP');
  assert.equal((await W.api(s, tokens.wri, 'PUT', `/api/workroom/rooms/${room}/artifacts/${W.sha256(Buffer.from('z'))}`, Buffer.from('z'))).json.code, 'room_stopped');
  assert.equal((await W.api(s, tokens.plan, 'POST', `/api/workroom/rooms/${room}/notes`, { text: 'hi' })).json.code, 'room_stopped');
  // a writer process that starts now replays assign + STOP and performs no effect after the STOP (safe boundary)
  const writer = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'stopped' });
  await writer.done;
  const wl = writer.log();
  assert.ok(wl.every((l) => l.kind !== 'publish' || l.result !== 'committed'), 'no committed effect after STOP');
  assert.equal((await W.roomState(s, room)).counts['artifact.ready'], undefined);
  // global Stop all also fences the workroom (no new event while paused)
  const s2 = await W.labServer(); const r2 = await W.setupRoom(s2);
  assert.equal((await s2.req('POST', '/api/stop_all', {})).status, 200);
  assert.equal((await ev(s2, r2.room, r2.tokens.plan, W.assignProposal(r2.pin, 'p1'))).json.code, 'paused');
});

// ---------------- W08 ----------------
test('W08 no self-review; VERIFIED only from exact independent evidence; forged digest/tree/missing proof/altered bytes -> HOLD (red), honest -> VERIFIED (green)', LOPT, async (t) => {
  const s = await W.labServer();
  const honest = await flow(s); assert.equal(await outcomeOf(s, honest.room, 't1'), 'VERIFIED');
  const raw = {};
  for (const forge of ['wrong_digest', 'missing_proof', 'wrong_tree']) {
    const f = await flow(s, { forge });
    const st = await W.roomState(s, f.room);
    assert.equal(st.tasks[0].outcome.outcome, 'HOLD', forge); raw[forge] = st.tasks[0].outcome.reasons;
  }
  assert.ok(raw.wrong_digest.includes('digest_mismatch')); assert.ok(raw.missing_proof.includes('missing_proof')); assert.ok(raw.wrong_tree.includes('candidate_tree_mismatch'));
  // manual roles: writer cannot review its own artifact; forged outcome refused; altered stored bytes -> HOLD
  const { room, tokens, pin } = await W.setupRoom(s);
  const a = await ev(s, room, tokens.plan, W.assignProposal(pin, 'm1'));
  const patch = Buffer.from('diff --git a/m b/m\n'); const { digest } = await uploadPatch(s, room, tokens.wri, patch);
  const cand = { ...pin, candidate: 'a'.repeat(40), candidateTree: 'b'.repeat(40) };
  assert.equal((await W.startOp(s, room, tokens.wri, a.json.receipt.eventId)).status, 201);
  assert.equal((await ev(s, room, tokens.wri, { eventId: W.eid('art'), type: 'artifact.ready', taskId: 'm1', sessionId: 'w', causalId: a.json.receipt.eventId, fence: 0, pin: cand, artifact: { digest, length: patch.length }, payload: { name: 'p', mediaType: 'text/x-diff' } })).status, 201);
  const dispatch = (await W.roomEvents(s, room)).find((e) => e.type === 'review.dispatched');
  const verdict = (by, extra = {}) => ({ eventId: W.eid('rev'), type: 'review.verdict', taskId: 'm1', sessionId: by, causalId: dispatch.eventId, fence: 0, pin: cand, artifact: null, payload: { verdict: 'PASS', evidence: { artifactDigest: digest, artifactLength: patch.length, candidateTree: cand.candidateTree, checks: [{ name: 'digest', ok: true }, { name: 'apply', ok: true }, { name: 'expect', ok: true }] } }, ...extra });
  assert.equal((await ev(s, room, tokens.wri, verdict('w'))).status, 403, 'writer self-review refused');
  assert.equal((await ev(s, room, tokens.rev, verdict('r'))).json.code, 'no_start', 'R6.2: no verdict without a committed start of the review');
  assert.equal((await W.startOp(s, room, tokens.rev, dispatch.eventId)).status, 201);
  assert.equal((await ev(s, room, tokens.rev, { ...verdict('r'), type: 'task.outcome', payload: { outcome: 'VERIFIED', reasons: [] } })).status, 403, 'forged outcome refused');
  tamper(s.dir, 'UPDATE artifacts SET bytes = ? WHERE room = ? AND digest = ?', Buffer.from('diff --git a/m b/X\n'), room, digest); // altered stored bytes, same length
  assert.equal((await W.api(s, tokens.rev, 'GET', `/api/workroom/rooms/${room}/artifacts/${digest}`)).status, 409, 'altered bytes never served');
  assert.equal((await ev(s, room, tokens.rev, verdict('r'))).status, 201);
  const out = (await W.roomState(s, room)).tasks[0].outcome;
  assert.equal(out.outcome, 'HOLD'); assert.ok(out.reasons.includes('artifact_bytes_altered'));
  t.diagnostic(`W08 raw: honest=VERIFIED forged=${JSON.stringify(raw)} altered=${JSON.stringify(out)}`);
});

// ---------------- W09 ----------------
test('W09 cross-room privacy for ingest/read/stream/ACK/artifacts; caps on malformed/oversized input; no secrets; notes are ephemeral and never authority', LOPT, async () => {
  const s = await W.labServer();
  const A = await W.setupRoom(s, { title: 'room A' });
  const B = await W.setupRoom(s, { title: 'room B', repo: A.repo });
  const pA = await ev(s, A.room, A.tokens.plan, W.assignProposal(A.pin, 'a1'));
  const patch = Buffer.from('diff --git a/a b/a\n'); const { digest } = await uploadPatch(s, A.room, A.tokens.wri, patch);
  const base = `/api/workroom/rooms/${B.room}`;
  for (const [m, p, body] of [['GET', ''], ['GET', '/events'], ['GET', '/stream'], ['POST', '/ack', { seq: 1, eventId: pA.json.receipt.eventId }], ['POST', '/events', W.assignProposal(B.pin, 'x1')], ['POST', '/notes', { text: 'hi' }], ['GET', `/artifacts/${digest}`]]) {
    const r = await W.api(s, A.tokens.wri, m, base + p, body); assert.equal(r.status, 403, `${m} ${p}: ${r.status}`); assert.equal(r.json.code, 'wrong_room');
  }
  assert.equal((await W.api(s, B.tokens.rev, 'GET', `${base}/artifacts/${digest}`)).status, 404, 'room A artifact does not exist in room B');
  assert.equal((await W.api(s, A.tokens.plan, 'PUT', `/api/workroom/rooms/${A.room}/artifacts/${digest}`, patch)).status, 403, 'only the writer uploads');
  assert.equal((await W.api(s, A.tokens.wri, 'PUT', `/api/workroom/rooms/${A.room}/artifacts/${'0'.repeat(64)}`, patch)).json.code, 'digest_mismatch');
  assert.equal((await W.api(s, A.tokens.wri, 'GET', `/api/workroom/rooms/${A.room}/artifacts/..%2f..%2fstate.json`)).status, 404, 'no path traversal');
  assert.equal((await W.api(s, A.tokens.wri, 'PUT', `/api/workroom/rooms/${A.room}/artifacts/${'1'.repeat(64)}`, Buffer.alloc(65537, 1))).status, 413);
  assert.equal((await ev(s, A.room, A.tokens.plan, { ...W.assignProposal(A.pin, 'big'), payload: { assignee: 'wri', contract: { ...W.CONTRACT, title: 'x'.repeat(20000) } } })).status, 413);
  // owner stream of A never carries B's events or notes
  const oA = W.collect(s, A.room); await W.until(() => oA.records.length === 2, 'A replay');
  await ev(s, B.room, B.tokens.plan, W.assignProposal(B.pin, 'b1'));
  await W.api(s, B.tokens.plan, 'POST', `/api/workroom/rooms/${B.room}/notes`, { text: 'B progress' });
  const n = await W.api(s, A.tokens.wri, 'POST', `/api/workroom/rooms/${A.room}/notes`, { text: 'A progress 50%' }); assert.equal(n.status, 202); assert.equal(n.json.durable, false);
  await W.until(() => oA.notes.length === 1, 'A note');
  await W.sleep(200);
  assert.ok(oA.records.every((r) => r.room === A.room)); assert.equal(oA.records.length, 2); assert.equal(oA.notes[0].authority, 'NONE');
  assert.equal(await head(s, A.room), 2, 'a note is not an event: never folded, never ACKable');
  assert.equal((await W.api(s, A.tokens.wri, 'POST', `/api/workroom/rooms/${A.room}/notes`, { text: 'token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' })).json.code, 'secret_in_event');
  assert.equal((await W.api(s, A.tokens.wri, 'POST', `/api/workroom/rooms/${A.room}/notes`, { text: 'x', grant: 'all' })).status, 400);
  // subscriber cap (fixture 8) -> 429, no leak after close
  const subs = []; for (let i = 0; i < 8; i++) subs.push(W.collect(s, A.room, { token: A.tokens.rev }));
  await W.until(() => subs.filter((x) => x.hello).length >= 7, 'subs');
  const over = W.collect(s, A.room, { token: A.tokens.rev }); await W.until(() => over.refused, 'cap'); assert.equal(over.refused.status, 429);
  for (const x of subs) x.client.close(); oA.client.close();
  await W.until(async () => (await s.req('GET', '/api/workroom/metrics')).json.metrics.subscribersOpen === 0, 'no leaked subscriber');
  // no secret material in the log: token hashes only
  const all = JSON.stringify(await W.roomEvents(s, A.room)); for (const tk of Object.values(A.tokens)) assert.ok(!all.includes(tk.slice(-64)), 'raw token never stored');
});

// ---------------- W11 ----------------
// Kernel socket buffers on this host autotune to tens of MB (tcp_rmem max), so a paused TCP reader cannot be pushed past
// the cap deterministically in CI. The bound is therefore proven on the ACTUAL bus + store with a socket double whose
// write() pushes back; the e2e part proves abrupt disconnect cleanup and replay on the real server.
const { EventEmitter } = require('events');
function fakeSocket({ accept }) {
  const res = new EventEmitter(); res.writableLength = 0; res.frames = 0; res.destroyed = false; res.ended = false; res.maxHeld = 0;
  res.writeHead = () => {}; res.end = () => { res.ended = true; }; res.destroy = () => { res.destroyed = true; };
  res.write = (chunk) => { if (res.destroyed) throw new Error('destroyed'); if (accept) return true; res.writableLength += Buffer.byteLength(chunk); res.frames++; res.maxHeld = Math.max(res.maxHeld, res.writableLength); return res.writableLength < 1024; };
  return res;
}
test('W11 slow consumer: bounded per-subscriber buffer, disconnect instead of unbounded queue, replay resumes, no leaked subscriber', LOPT, async (t) => {
  const os = require('os');
  const { WorkroomBus } = require('../core/workroom-bus');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wr0-w11-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  require('../core/workroom-store').provision(path.join(dataDir, 'workroom'));
  const CAP = 8192; // fixture cap
  const bus = new WorkroomBus({ dataDir, cfg: { limits: { maxEventBytes: 16384, maxArtifactBytes: 65536, maxStreamBufferBytes: CAP, maxSubscribers: 4, maxDbBytes: 67108864, busyTimeoutMs: 1000 }, crash: null }, getRepo: () => ({ cwd: dataDir }), getTask: () => null, commitTree: () => ({ commit: 'a'.repeat(40), tree: 'b'.repeat(40) }), isPaused: () => false, epoch:()=>0, startupPaused:false, isOwner: () => true });
  t.after(() => bus.close());
  const created = bus.createRoom({ eventId: 'room-w11-000001', title: 'w11', odTaskId: null, pin: { repo: 'repo_w11', base: 'a'.repeat(40), tree: 'b'.repeat(40) }, members: [{ principal: 'plan', role: 'planner' }, { principal: 'wri', role: 'writer' }, { principal: 'rev', role: 'reviewer' }] });
  const room = bus.store.room(created.room.room);
  const pin = { repo: 'repo_w11', base: 'a'.repeat(40), tree: 'b'.repeat(40), candidate: null, candidateTree: null };
  const slow = fakeSocket({ accept: false }); const fast = fakeSocket({ accept: true });
  const req = () => Object.assign(new EventEmitter(), { headers: {} });
  bus.stream(req(), slow, room, { principal: 'rev', role: 'reviewer' }, new URLSearchParams());
  bus.stream(req(), fast, room, { principal: 'wri', role: 'writer' }, new URLSearchParams());
  for (let i = 0; i < 60; i++) { bus.commit(room, { ...W.assignProposal(pin, `f${i}`), payload: { assignee: 'wri', contract: { ...W.CONTRACT, find: 'f'.repeat(400) } } }, { principal: 'plan', role: 'planner' }); await new Promise((r) => setImmediate(r)); }
  await new Promise((r) => setImmediate(r));
  t.diagnostic(`W11 raw: cap=${CAP} slowMaxHeldBytes=${slow.maxHeld} slowFrames=${slow.frames} slowDestroyed=${slow.destroyed} fastDelivered=${bus.metrics.delivered} disconnects=${bus.metrics.backpressureDisconnects} open=${bus.metrics.subscribersOpen}`);
  assert.equal(slow.destroyed, true, 'slow consumer disconnected');
  assert.ok(slow.maxHeld <= CAP + 2048, 'server never held more than cap + one frame for the slow consumer');
  assert.equal(bus.metrics.backpressureDisconnects, 1);
  assert.equal(bus.metrics.subscribersOpen, 1, 'only the fast subscriber remains (no leak)');
  assert.equal(room.state.head.seq, 61, 'every event committed: nothing durable dropped');
  // the slow consumer reconnects from its cursor and replays everything
  const again = fakeSocket({ accept: true }); bus.stream(req(), again, room, { principal: 'rev', role: 'reviewer' }, new URLSearchParams([['after', '0']]));
  assert.equal(bus.metrics.subscribersOpen, 2);
  // e2e: abrupt client death on the real server leaves no subscriber behind; replay is complete afterwards
  const s = await W.labServer();
  const r = await W.setupRoom(s);
  for (let i = 0; i < 30; i++) await ev(s, r.room, r.tokens.plan, W.assignProposal(r.pin, `e${i}`));
  const socks = [];
  for (let i = 0; i < 4; i++) { const k = net.connect(s.port, '127.0.0.1'); k.on('error', () => {}); k.write(`GET /api/workroom/rooms/${r.room}/stream HTTP/1.1\r\nHost: x\r\nAuthorization: Workroom ${r.tokens.rev}\r\nLast-Event-ID: 0\r\n\r\n`); socks.push(k); }
  await W.until(async () => (await s.req('GET', '/api/workroom/metrics')).json.metrics.subscribersOpen === 4, 'open');
  for (const k of socks) k.destroy();
  await W.until(async () => (await s.req('GET', '/api/workroom/metrics')).json.metrics.subscribersOpen === 0, 'no leaked subscriber after abrupt close');
  const c = W.collect(s, r.room, { token: r.tokens.rev, lastEventId: 0 });
  await W.until(() => c.records.length === 31, 'replay');
});

// ---------------- W13 ----------------
test('W13 three real processes (server, writer, reviewer) offline: one bounded synthetic AIOS-style patch, server restart mid-flow, raw counts and delays; Timon integration NOT RUN', LOPT, async (t) => {
  let s = await W.labServer();
  const { room, tokens, pin, repo } = await W.setupRoom(s);
  const writer = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none' });
  const reviewer = W.agent(s, { room, role: 'reviewer', token: tokens.rev, repoCwd: repo.cwd, exitOn: 'none' });
  await W.until(() => writer.log().some((l) => l.kind === 'hello') && reviewer.log().some((l) => l.kind === 'hello'), 'subscribed');
  const t0 = Date.now();
  assert.equal((await ev(s, room, tokens.plan, W.assignProposal(pin, 'w13a'))).status, 201);
  assert.equal(await waitOutcome(s, room, 'w13a'), 'VERIFIED');
  const firstMs = Date.now() - t0;
  // restart the server between assignment and handoff: kill right after the assign commit answer
  const { dir, port } = s;
  const a2 = await ev(s, room, tokens.plan, W.assignProposal(pin, 'w13b')); assert.equal(a2.status, 201);
  s.hardKill(); await s.kill();
  const tr = Date.now();
  s = await W.labServer({ dir, port });
  assert.equal(await waitOutcome(s, room, 'w13b', 45000), 'VERIFIED');
  const restartMs = Date.now() - tr;
  const st = await W.roomState(s, room);
  const raw = { counts: st.counts, writerEffects: writer.log().filter((l) => l.kind === 'effect_start').length, reviewerEffects: reviewer.log().filter((l) => l.kind === 'effect_start').length, interrupted: [...writer.log(), ...reviewer.log()].filter((l) => l.kind === 'effect_interrupted').length, committedPublishes: [...writer.log(), ...reviewer.log()].filter((l) => l.kind === 'publish' && l.result === 'committed').length, duplicatePublishes: [...writer.log(), ...reviewer.log()].filter((l) => l.kind === 'publish' && l.result === 'duplicate').length, writerReconnects: writer.log().filter((l) => l.kind === 'hello').length, reviewerReconnects: reviewer.log().filter((l) => l.kind === 'hello').length, delayMs: { writer: delays(writer.log()), reviewer: delays(reviewer.log()) }, ackDelayMs: { writer: ackDelays(writer.log()), reviewer: ackDelays(reviewer.log()) }, firstTaskMs: firstMs, restartToVerifiedMs: restartMs, provider: 0, cost: 0, manualSteps: 0, timon: 'NOT RUN', aiosEdits: 0 };
  t.diagnostic(`W13 raw: ${JSON.stringify(raw)}`);
  assert.equal(st.counts['task.assigned'], 2); assert.equal(st.counts['artifact.ready'], 2); assert.equal(st.counts['review.dispatched'], 2); assert.equal(st.counts['review.verdict'], 2); assert.equal(st.counts['task.outcome'], 2);
  // R6: the model step runs exactly once per role per task (durable op record); a publish interrupted by the server
  // kill is re-sent with the SAME bytes after the rebuild (republish), never recomputed. Server side: committed once.
  assert.equal(raw.writerEffects + raw.reviewerEffects, 4, 'one model step per role per task, never re-invoked');
  assert.equal([...writer.log(), ...reviewer.log()].filter((l) => l.kind === 'effect_unknown').length, 0, 'no op left UNKNOWN in this run');
  assert.equal(raw.committedPublishes, 4, 'exactly 2 artifacts + 2 verdicts committed');
  assert.ok(raw.writerReconnects >= 2 && raw.reviewerReconnects >= 2, 'both subscribers reconnected after restart');
  if (process.env.WR0_RAW_OUT) fs.writeFileSync(process.env.WR0_RAW_OUT, JSON.stringify(raw, null, 2));
});

// ---------------- W14 (compat parts here; full regression is the existing suite) ----------------
test('W14 lab mode leaves legacy tasks, chat, ICM-off routes, STOP and idempotency behaviour unchanged', LOPT, async () => {
  const s = await W.labServer();
  const routes = (await s.req('GET', '/api/routes')).json;
  assert.ok(routes.writes.includes('POST /api/stop_all')); assert.ok(Array.isArray(routes.workroom));
  assert.equal((await s.req('POST', '/api/chat', { text: 'x' }, { 'idempotency-key': null })).status, 400, 'legacy writes still require Idempotency-Key');
  await s.repo({ cwd: makeRepo(), name: 'w14' });
  const r = await s.say('?xin chào'); assert.ok(r.status < 300, r.text);
  const st = await s.state(); assert.equal(st.workroom.production, 'HOLD'); assert.equal(st.workroom.authority, 'NONE');
  assert.equal((await s.req('POST', '/api/stop_all', {})).status, 200);
  assert.equal((await s.req('POST', '/api/resume_all', {})).status, 200);
});

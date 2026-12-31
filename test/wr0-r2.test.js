'use strict';
// WR0-R2 findings as adapter-neutral regression (R6 SQLite adapter):
//  F1 a record is never visible to another reader before it is durable (uncommitted transaction invisible to an
//     independent connection/process; a failed COMMIT never becomes visible); an artifact must be committed before
//     an event may reference it.
//  F2 concurrent ACKs for one principal never lower the cursor nor skip a gap.
//  F3 VERIFIED only from independent deterministic verification (actual WorkroomBus).
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const W = require('../testlib/workroom');
const D = require('../testlib/wr0-db');
const { sha256 } = D.S;
const { H40, PLAN, WRI, assign, setup, raw } = D;
const READ_EVENTS = (dir) => Number(spawnSync(process.execPath, ['--no-warnings', '-e', `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1],{readOnly:true,timeout:1000});process.stdout.write(String(d.prepare('SELECT count(*) AS c FROM events').get().c));`, path.join(dir, 'workroom.db')], { encoding: 'utf8' }).stdout);

test('R2-F1 probe: an uncommitted record is never visible (independent process reader during the transaction); a failed COMMIT never becomes visible', { skip: D.SKIP, timeout: 60000 }, (t) => {
  const { dir, create, room } = setup(t, 'r2f1');
  create().store.close();
  const seen = {};
  const r = room({ hooks: { in_tx: (rec) => { if (rec.taskId === 'x') seen.process = READ_EVENTS(dir); } } });
  r.propose(assign('x'), PLAN);
  assert.equal(seen.process, 1, 'another process saw only the committed room.created while the event was inside the transaction');
  assert.equal(READ_EVENTS(dir), 2, 'visible after COMMIT');
  r.store.close();
  const f = room({ hooks: { in_tx: (rec) => { if (rec.taskId === 'y') seen.during = READ_EVENTS(dir); } }, faults: { commit: (k, out) => (out.rec && out.rec.taskId === 'y' ? 'ioerr_rolled_back' : null) } });
  assert.throws(() => f.propose(assign('y'), PLAN), (e) => e.code === 'outcome_unknown');
  assert.equal(seen.during, 2); assert.equal(READ_EVENTS(dir), 2, 'a failed COMMIT is never visible');
  f.store.close();
  const re = room(); assert.throws(() => re.ack('wri', 3, 'asg-y-0000'), (e) => e.code === 'ack_future', 'no ACK for an uncommitted record');
});

test('R2-F1 artifact durability: an event may reference only artifact bytes committed in the same DB; refused otherwise, nothing partial', { skip: D.SKIP }, (t) => {
  const { dir, create } = setup(t, 'r2art');
  const r = create(); r.propose(assign('t1'), PLAN); D.startAs(r, WRI, 'asg-t1-0000');
  const bytes = Buffer.from('diff --git a/a.txt b/a.txt\n'); const digest = sha256(bytes);
  const art = { eventId: 'art-t1-00000', type: 'artifact.ready', taskId: 't1', sessionId: 'w', causalId: 'asg-t1-0000', fence: 0, pin: { ...D.PIN, candidate: H40('c'), candidateTree: H40('d') }, artifact: { digest, length: bytes.length }, payload: { name: 'p', mediaType: 'text/x-diff' } };
  assert.throws(() => r.propose(art, WRI), (e) => e.code === 'artifact_missing');
  assert.equal(raw(dir, (d) => d.prepare('SELECT count(*) AS c FROM events').get().c), 2, 'no partial event');
  assert.equal(r.putArtifact(digest, bytes), 'created'); assert.equal(r.putArtifact(digest, bytes), 'same');
  assert.equal(r.propose(art, WRI).status, 'committed');
  assert.equal(raw(dir, (d) => d.prepare("SELECT count(*) AS c FROM outbox WHERE kind = 'review.dispatched' AND done_seq IS NULL").get().c), 1, 'its reaction intent was committed in the same transaction');
});

test('R2-F2 probe (R3 semantics): concurrent ACKs for one principal (lower lands after higher, from another connection) never lower the cursor nor skip a gap', { skip: D.SKIP, timeout: 60000 }, (t) => {
  const { create, open, roomId, dir: D_dir } = setup(t, 'r2f2');
  const r = create(); for (const x of ['a', 'b', 'c']) r.propose(assign(x), PLAN);
  const ev = (seq) => r.record(seq).rec.eventId;
  r.ack('wri', 1, ev(1));
  assert.throws(() => open(), (e) => e.code === 'store_owned', 'R6.1: no second store instance (no second writer) while the owner is open');
  r.store.close();
  let inner = null;
  const slow = open({ hooks: { in_tx: (x) => { if (x.type === 'ack' && x.seq === 2 && !inner) inner = D.probeWrite(D_dir); } } }).room(roomId);
  const outer = slow.ack('wri', 2, ev(2));
  assert.equal(inner, 'store_busy', 'any other connection cannot commit inside the ACK transaction: busy, nothing written');
  assert.equal(outer.status, 'advanced'); assert.equal(outer.seq, 2);
  const late = slow.ack('wri', 3, ev(3)); assert.equal(late.seq, 3);
  assert.equal(slow.ack('wri', 2, ev(2)).status, 'same', 'stale lower ACK after the higher one: idempotent, cursor unchanged');
  const v = D.view(D_dir, roomId); assert.equal(v.cursor('wri'), 3, 'an independent read-only view agrees'); v.close();
});

// ---------- F3 on the ACTUAL WorkroomBus + store + a real git fixture repo ----------
function busWithRepo(t) {
  const { WorkroomBus } = require('../core/workroom-bus');
  const git = require('../core/git');
  const repo = W.fixtureRepo(); repo.id = 'repo_fixture1';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wr0-r2bus-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  require('../core/workroom-store').provision(path.join(dataDir, 'workroom'));
  const bus = new WorkroomBus({ dataDir, cfg: { limits: { maxEventBytes: 16384, maxArtifactBytes: 65536, maxStreamBufferBytes: 262144, maxSubscribers: 4, maxDbBytes: 67108864, busyTimeoutMs: 1000 }, crash: null }, getRepo: (id) => (id === repo.id ? { cwd: repo.cwd } : null), getTask: () => null, commitTree: git.commitTree, isPaused: () => false, epoch:()=>0, startupPaused:false, isOwner: () => true });
  t.after(() => bus.close());
  return { bus, repo };
}
let n = 0;
function caseRun(bus, repo, { bytes, candidate, candidateTree, verdict = 'PASS', checks, claimDigest, claimTree }) {
  n++;
  const c = bus.createRoom({ eventId: `room-f3-${String(n).padStart(6, '0')}`, title: `f3 ${n}`, odTaskId: null, pin: { repo: repo.id, base: repo.base, tree: repo.tree }, members: [{ principal: 'plan', role: 'planner' }, { principal: 'wri', role: 'writer' }, { principal: 'rev', role: 'reviewer' }] });
  const room = bus.store.room(c.room.room);
  const pin = { repo: repo.id, base: repo.base, tree: repo.tree, candidate: null, candidateTree: null };
  const a = bus.commit(room, W.assignProposal(pin, 'f3'), { principal: 'plan', role: 'planner' });
  const digest = sha256(bytes); room.putArtifact(digest, bytes);
  const cpin = { ...pin, candidate, candidateTree };
  D.startAs(room, { principal: 'wri', role: 'writer' }, a.rec.eventId);
  bus.commit(room, { eventId: `art-f3-${n}-0000`, type: 'artifact.ready', taskId: 'f3', sessionId: 'w', causalId: a.rec.eventId, fence: 0, pin: cpin, artifact: { digest, length: bytes.length }, payload: { name: 'patch.diff', mediaType: 'text/x-diff' } }, { principal: 'wri', role: 'writer' });
  const dispatch = room.state.tasks.f3.dispatchEventId;
  D.startAs(room, { principal: 'rev', role: 'reviewer' }, dispatch);
  bus.commit(room, { eventId: `rev-f3-${n}-0000`, type: 'review.verdict', taskId: 'f3', sessionId: 'r', causalId: dispatch, fence: 0, pin: cpin, artifact: null, payload: { verdict, evidence: { artifactDigest: claimDigest || digest, artifactLength: bytes.length, candidateTree: claimTree || candidateTree, checks: checks || [{ name: 'digest', ok: true }, { name: 'apply', ok: true }, { name: 'expect', ok: true }] } } }, { principal: 'rev', role: 'reviewer' });
  return room.state.tasks.f3.outcome;
}
// As root the engine's git reader (core/git -> sandbox) fails closed without a sandbox UID, by design, so the bus cannot
// pin a room; this probe runs as a normal account (CI `npm test` job), like the other root-skipped engine tests.
test('R2-F3 probe: VERIFIED needs independent deterministic verification; fabricated checks / non-patch / wrong property / wrong tree -> HOLD; honest -> VERIFIED', { skip: D.SKIP ? D.SKIP : (process.getuid && process.getuid() === 0) ? 'root: engine git reader fails closed without a sandbox UID; run as a normal account' : false, timeout: 60000 }, (t) => {
  const { bus, repo } = busWithRepo(t);
  const good = W.makePatch(repo);
  const wrongProp = W.makePatch(repo, W.CONTRACT, { replace: 'return "GO"' });
  const raw = {};
  raw.notAPatch = caseRun(bus, repo, { bytes: Buffer.from('not a diff or patch at all\n'), candidate: H40('c'), candidateTree: H40('d') });
  raw.wrongProperty = caseRun(bus, repo, { bytes: wrongProp.bytes, candidate: wrongProp.candidate, candidateTree: wrongProp.candidateTree });
  raw.wrongTree = caseRun(bus, repo, { bytes: good.bytes, candidate: H40('c'), candidateTree: H40('d') });
  raw.falseChecksHonestPatch = caseRun(bus, repo, { bytes: good.bytes, candidate: good.candidate, candidateTree: good.candidateTree, verdict: 'FAIL', checks: [{ name: 'digest', ok: true }, { name: 'apply', ok: false }, { name: 'expect', ok: true }] });
  raw.failOnBadPatch = caseRun(bus, repo, { bytes: wrongProp.bytes, candidate: wrongProp.candidate, candidateTree: wrongProp.candidateTree, verdict: 'FAIL', checks: [{ name: 'digest', ok: true }, { name: 'apply', ok: true }, { name: 'expect', ok: false }] });
  raw.honest = caseRun(bus, repo, { bytes: good.bytes, candidate: good.candidate, candidateTree: good.candidateTree });
  t.diagnostic(`R2-F3 raw: ${JSON.stringify(raw)}`);
  assert.equal(raw.notAPatch.outcome, 'HOLD'); assert.ok(raw.notAPatch.reasons.includes('review_claimed_only') && raw.notAPatch.reasons.includes('patch_not_applicable'));
  assert.equal(raw.wrongProperty.outcome, 'HOLD'); assert.ok(raw.wrongProperty.reasons.includes('unexpected_content'));
  assert.equal(raw.wrongTree.outcome, 'HOLD'); assert.ok(raw.wrongTree.reasons.includes('candidate_tree_mismatch_independent'));
  assert.equal(raw.falseChecksHonestPatch.outcome, 'HOLD'); assert.ok(raw.falseChecksHonestPatch.reasons.includes('review_disagrees_with_independent'));
  assert.equal(raw.failOnBadPatch.outcome, 'FIX_REQUIRED');
  assert.deepEqual(raw.honest, { outcome: 'VERIFIED', reasons: [] });
});
